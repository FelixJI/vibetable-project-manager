param(
  [Parameter(Mandatory=$true)][string]$OwnerFile,
  [Parameter(Mandatory=$true)][string]$WorkspaceName
)
$ErrorActionPreference='Stop'
$owner=Get-Content -LiteralPath $OwnerFile -Raw -Encoding UTF8 | ConvertFrom-Json
& powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'native.ps1') -OwnerFile $OwnerFile -Action verify | Out-Null
if($LASTEXITCODE -ne 0 -or $owner.driver -notin @('native','detached-save') -or $owner.phase -ne 'overview-perf' -or $WorkspaceName -notmatch '^QA-QUAL-[a-f0-9]{8}$'){
  throw 'Native measurements require a verified isolated Host'
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$uia=[Windows.Automation.AutomationElement]
$scope=[Windows.Automation.TreeScope]
$detached=$owner.driver -eq 'detached-save'
if($detached -ne ($owner.port -gt 0)){throw 'Host port does not match the selected measurement driver'}
$process=Get-Process -Id $owner.pid
$started=[DateTime]::Parse($owner.startedAtUtc).ToUniversalTime()

function Assert-OwnedProcess {
  $process.Refresh()
  if($process.HasExited -or $process.Path -ne $owner.exe -or $process.StartTime.ToUniversalTime() -ne $started){
    throw 'Owned Host exited or changed during UI automation'
  }
}
function Get-Control($property,[string]$value,[switch]$Button){
  Assert-OwnedProcess
  if(-not $process.MainWindowHandle){return}
  try {
    $window=$uia::FromHandle($process.MainWindowHandle)
    $condition=[Windows.Automation.PropertyCondition]::new($property,$value)
    if($Button){
      $type=[Windows.Automation.PropertyCondition]::new($uia::ControlTypeProperty,[Windows.Automation.ControlType]::Button)
      $condition=[Windows.Automation.AndCondition]::new($condition,$type)
    }
    $matches=$window.FindAll($scope::Descendants,$condition)
    if($matches.Count -gt 1){throw "The owned window has ambiguous controls: $value"}
    if($matches.Count -eq 1){return $matches[0]}
  } catch [Windows.Automation.ElementNotAvailableException] {}
}
function Wait-Button([string]$name,[int]$seconds=60){
  $deadline=[DateTime]::UtcNow.AddSeconds($seconds)
  do {
    $button=Get-Control $uia::NameProperty $name -Button
    if($button -and $button.Current.IsEnabled){return $button}
    Start-Sleep -Milliseconds 100
  }while([DateTime]::UtcNow -lt $deadline)
  throw "Enabled UIA button is missing: $name"
}
function Invoke-Button($button){
  Assert-OwnedProcess
  $name=$button.Current.Name
  if(-not $button.Current.IsEnabled){throw "Owned UIA control is disabled: $name"}
  $pattern=$null
  if($button.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern,[ref]$pattern)){
    $clicked=[DateTimeOffset]::UtcNow
    try{([Windows.Automation.InvokePattern]$pattern).Invoke()}catch{throw "UIA Invoke failed for $name / $($button.Current.AutomationId): $($_.Exception.Message)"}
    return $clicked
  }
  if(-not $button.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern)){
    throw "Owned UIA button exposes no supported action: $($button.Current.Name)"
  }
  # WebView2 exposes the overview tab's aria-pressed button as a toggle.
  $clicked=[DateTimeOffset]::UtcNow
  ([Windows.Automation.TogglePattern]$pattern).Toggle()
  return $clicked
}
function Get-Text([string]$id){
  $item=Get-Control $uia::AutomationIdProperty $id
  if(-not $item){return ''}
  try {
    if($item.Current.Name){return $item.Current.Name}
    $textPattern=$null
    if($item.TryGetCurrentPattern([Windows.Automation.TextPattern]::Pattern,[ref]$textPattern)){
      return $textPattern.DocumentRange.GetText(-1)
    }
    return ($item.FindAll($scope::Children,[Windows.Automation.Condition]::TrueCondition) | ForEach-Object {$_.Current.Name}) -join ' '
  } catch [Windows.Automation.ElementNotAvailableException] {return ''}
}
function Find-Text([string]$id,[string]$pattern){
  $text=Get-Text $id
  if($text -match $pattern){return $text}
  $window=$uia::FromHandle($process.MainWindowHandle)
  $textType=[Windows.Automation.PropertyCondition]::new($uia::ControlTypeProperty,[Windows.Automation.ControlType]::Text)
  $matches=@(foreach($element in $window.FindAll($scope::Descendants,$textType)){
    try {
      if($element.Current.Name -match $pattern){$element.Current.Name}
    } catch [Windows.Automation.ElementNotAvailableException] {}
  }) | Select-Object -Unique
  if(@($matches).Count -gt 1){throw "Owned window showed ambiguous text: $id"}
  return $matches
}
function Wait-Text([string]$id,[string]$pattern,[int]$seconds=30){
  $until=[DateTimeOffset]::UtcNow.AddSeconds($seconds)
  do{
    $text=Find-Text $id $pattern
    if($text){return $text}
    Start-Sleep -Milliseconds 200
  }while([DateTimeOffset]::UtcNow -lt $until)
  throw "Owned window text was missing: $id / $pattern"
}
function Assert-Detached {
  Assert-OwnedProcess
  $listeners=@(Get-NetTCPConnection -ErrorAction Stop | Where-Object LocalPort -eq $owner.port)
  $bound=@($listeners | Where-Object State -eq Listen)
  if(-not $bound.Count -or @($bound | Where-Object {$_.LocalAddress -notin @('127.0.0.1','::1') -or $_.OwningProcess -notin $children.ProcessId}).Count -or
      @($listeners | Where-Object State -eq Established).Count){
    throw 'Expected an owned WebView2 loopback listener with no attached CDP client'
  }
  return @{observedAt=[DateTimeOffset]::UtcNow.ToString('O');port=$owner.port;established=0}
}
function Confirm-Native([string]$action,[string]$expected){
  $reply=& powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'native.ps1') -OwnerFile $OwnerFile -Action $action -ExpectedFile $expected
  if($LASTEXITCODE -ne 0){throw "Native approval failed: $action"}
  return $reply | ConvertFrom-Json
}
function Measure-Read($button,[int]$number,[DateTimeOffset]$since=[DateTimeOffset]::MinValue){
  # #596 预热包：应用被打开时可能已自行进入“项目总览”（read-1 早于本脚本切换页面的点击，甚至尚未开始），再点一次只是空操作，
  # 等不到新的 read-1 会一直等到超时。先看该页是否已选中：已选中 → 不再点击，trigger=auto-landing；否则照常点击，trigger=toggle。
  # $since = 打开应用的点击时刻：自动读取必须不早于它（陈旧保护不变）。
  $pattern=$null
  $selected=($button.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern,[ref]$pattern) -and
    ([Windows.Automation.TogglePattern]$pattern).Current.ToggleState -eq [Windows.Automation.ToggleState]::On)
  if($selected){
    $trigger='auto-landing'
    $clicked=if($since -ne [DateTimeOffset]::MinValue){$since}else{[DateTimeOffset]::UtcNow}
  }else{
    $trigger='toggle'
    $clicked=Invoke-Button $button
  }
  $deadline=[DateTimeOffset]::UtcNow.AddSeconds(180)
  do {
    $detail=Get-Text 'ov-feedback'
    if(-not $detail){
      $window=$uia::FromHandle($process.MainWindowHandle)
      $textType=[Windows.Automation.PropertyCondition]::new($uia::ControlTypeProperty,[Windows.Automation.ControlType]::Text)
      foreach($element in $window.FindAll($scope::Descendants,$textType)){
        try {
          if($element.Current.Name -like "第 $number 次读取：*"){$detail=$element.Current.Name;break}
        } catch [Windows.Automation.ElementNotAvailableException] {}
      }
    }
    if($detail -match "第 $number 次读取：(\d+) 个来源（([^）]+)）"){
      $count=[int]$Matches[1]
      $finished=[DateTimeOffset]::Parse($Matches[2])
      if($count -ne 40 -or $finished -lt $clicked){throw "Wrong source count or stale read: $detail"}
      $refresh=Get-Control $uia::NameProperty '刷新（读取新版本）' -Button
      if($refresh -and $refresh.Current.IsEnabled){
        return [ordered]@{
          version="read-$number"; sourceCount=$count; trigger=$trigger; clickedAt=$clicked.ToString('O')
          readAt=$finished.ToString('O'); readMs=($finished-$clicked).TotalMilliseconds
          observedUsableMs=([DateTimeOffset]::UtcNow-$clicked).TotalMilliseconds
        }
      }
    }
    Start-Sleep -Milliseconds 200
  }while([DateTimeOffset]::UtcNow -lt $deadline)
  throw "Complete read-$number or enabled refresh was not observed. Last status: $detail"
}

$result=[ordered]@{
  status='running'; mode=$(if($detached){'windows-uia-after-cdp-disconnect'}else{'windows-uia-no-cdp'}); variant=$owner.variant; pin=$owner.pin
  runId=$owner.runId; workspaceId=$owner.workspaceId; startedAt=[DateTimeOffset]::UtcNow.ToString('O')
}
try {
  $result.activePackage=Get-Content -LiteralPath (Join-Path $owner.runRoot 'overview-perf-package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if($result.activePackage.variant -ne $owner.variant -or $result.activePackage.workspaceId -ne $owner.workspaceId){
    throw 'Registered Host package differs from the expected run variant'
  }
  $since=[DateTime]::UtcNow.AddSeconds(70)
  do {
    Assert-OwnedProcess
    $readyPath=Join-Path $owner.runRoot 'vibetable-readiness.json'
    if(Test-Path -LiteralPath $readyPath){
      $ready=Get-Content -LiteralPath $readyPath -Raw -Encoding UTF8 | ConvertFrom-Json
      if($ready.ready -and $ready.rendererReady){break}
    }
    Start-Sleep -Milliseconds 100
  }while([DateTime]::UtcNow -lt $since)
  if(-not $ready.ready -or -not $ready.rendererReady){throw 'Owned renderer was not ready before the deadline'}
  $children=@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($owner.pid)" | Where-Object Name -eq 'msedgewebview2.exe')
  if(-not $children.Count){throw 'Cannot identify the owned WebView2'}
  $result.webviewPids=@($children.ProcessId)
  if($detached){
    $boot=Get-Content -LiteralPath (Join-Path $owner.runRoot 'overview-perf-result.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $prepared=Get-Content -LiteralPath (Join-Path $owner.runRoot 'overview-perf-detached-prepared.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if($boot.status -ne 'prepared-overview-save' -or $boot.runId -ne $owner.runId -or $prepared.runId -ne $owner.runId -or
        $prepared.beforeSave.version -notmatch '^read-[1-9][0-9]*$' -or $prepared.requestId -notmatch '^[A-Za-z0-9_-]{20,40}$'){
      throw 'Detached measurement requires this run completed Playwright preparation'
    }
    $result.beforeSave=$prepared.beforeSave
    $requestId=Wait-Text 'transaction-identity' ('^' + [regex]::Escape($prepared.requestId) + '$')
    if($requestId -cne $prepared.requestId){throw 'Prepared request changed after Playwright disconnected'}
    $result.save=[ordered]@{requestId=$requestId; operation='clear-acceptance'}
    $result.cdpDisconnectBefore=Assert-Detached
    $null=Invoke-Button (Wait-Button '确认保存')
    $approval=Confirm-Native 'transaction-approve' (Join-Path $owner.runRoot 'overview-perf-transaction.json')
    $approved=[DateTimeOffset]::Parse($approval.invokedAt)
    $result.save.approvedAt=$approved.ToString('O')
    $applied=Wait-Text 'status' '^保存已应用。' 180
    if($applied -match '刷新失败'){throw "Saved but refresh failed: $applied"}
    $result.save.appliedStatus=$applied
    $result.save.observedAppliedMs=([DateTimeOffset]::UtcNow-$approved).TotalMilliseconds
    $overview=Wait-Button '项目总览' 180
    $result.save.observedUsableMs=([DateTimeOffset]::UtcNow-$approved).TotalMilliseconds
    $status=Wait-Text 'status' '^保存已应用。'
    if($status -match '刷新失败'){throw "Saved but refresh failed: $status"}
    $result.save.finalStatus=$status
    $result.cdpDisconnectAfter=Assert-Detached
    $null=Wait-Text 'transaction-state' '^没有待处理事务$'
    # Settings hides the overview in the accessibility tree; returning starts its next read.
    # 保存后应用自行刷新一次，从设置返回再读一次：期望 = 保存前读取序号 + 2。
    $result.save.review=Measure-Read $overview ([int]($prepared.beforeSave.version -replace '^read-','') + 2)
    $result.status='pending-overview-save-verification'
    return
  }
  if(@($children | Where-Object CommandLine -match '--remote-debugging-(port|pipe)').Count){
    throw 'Owned WebView2 started with a debugging endpoint'
  }
  $appName='打开项目履约管理'
  $workspaceButtonName="打开工作区 $WorkspaceName"
  $since=[DateTime]::UtcNow.AddSeconds(70)
  do {
    $app=Get-Control $uia::NameProperty $appName -Button
    if($app -and $app.Current.IsEnabled){break}
    $open=Get-Control $uia::NameProperty $workspaceButtonName -Button
    if($open -and $open.Current.IsEnabled){
      $null=Invoke-Button $open
      $app=Wait-Button $appName
      break
    }
    Start-Sleep -Milliseconds 100
  }while([DateTime]::UtcNow -lt $since)
  if(-not $app){throw 'Unable to open the owned synthetic workspace plugin'}
  # #596 预热包：应用打开后可能自行进入“项目总览”并完成 read-1（早于本脚本切换页面的点击）；以打开应用的点击时刻为起点，Measure-Read 自行判断落地方式。
  $appClicked=Invoke-Button $app
  $overview=Wait-Button '项目总览' 90
  $result.open=Measure-Read $overview 1 $appClicked
  $result.refresh=Measure-Read (Wait-Button '刷新（读取新版本）') 2
  $result.status='passed-overview-read-perf'
} catch {
  $result.status='failed'
  $result.error=$_.Exception.Message
  $result.stack=$_.ScriptStackTrace
  throw
} finally {
  $result.finishedAt=[DateTimeOffset]::UtcNow.ToString('O')
  $result | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $owner.runRoot 'overview-perf-native-result.json') -Encoding UTF8
}
