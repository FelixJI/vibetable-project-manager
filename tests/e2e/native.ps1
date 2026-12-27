param([Parameter(Mandatory=$true)][string]$OwnerFile,[Parameter(Mandatory=$true)][ValidateSet('verify','verify-cdp','model-confirm','model-cancel','model-map-preview','model-suggestion-preview','model-repair-preview','model-repair-cancel','model-blocked-cancel','model-picker-stale-cancel','rules-approve','transaction-approve','transaction-reject','report-save','report-cancel','report-archive-approve','report-archive-reject')][string]$Action,[string]$ExpectedFile)
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
. (Join-Path $repo 'tests/e2e/platform-pin.ps1')
$owner=Get-Content -LiteralPath $OwnerFile -Raw -Encoding utf8 | ConvertFrom-Json
function Verify-Owner {
  $root=[IO.Path]::GetFullPath($owner.runRoot)
  if($root -ne [IO.Path]::GetFullPath((Join-Path $repo ".ai-flow/runtime/e2e/$($owner.runId)"))){throw 'Run root is outside this checkout'}
  if([IO.Path]::GetFullPath($owner.platform) -ne (Join-Path $repo '.platform/vibetable') -or [IO.Path]::GetFullPath($OwnerFile) -ne (Join-Path $root 'owner.json')){throw 'Owner metadata is outside this checkout/run'}
  $ancestor=$root;while($ancestor -and $ancestor -ne $repo){if((Get-Item -LiteralPath $ancestor).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Reparse-point isolation boundary refused'};$ancestor=Split-Path $ancestor -Parent}
  if((Split-Path $root -Leaf) -ne $owner.runId -or $root -notmatch '[\\/]\.ai-flow[\\/]runtime[\\/]e2e[\\/][a-f0-9]{32}$'){throw 'Not an owned isolated run root'}
  if([IO.Path]::GetFullPath($owner.controls) -ne (Join-Path $root 'controls') -or [IO.Path]::GetFullPath($owner.dataRoot) -ne (Join-Path $root 'local-data')){throw 'Isolation paths mismatch'}
  $p=Get-Process -Id $owner.pid
  if($p.Path -ne $owner.exe -or $p.StartTime.ToUniversalTime().Ticks -ne [DateTime]::Parse($owner.startedAtUtc).ToUniversalTime().Ticks){throw 'PID/executable/creation-time mismatch'}
  $cim=Get-CimInstance Win32_Process -Filter "ProcessId=$($owner.pid)"
  $required = @('--test-mode','--readiness-dir',('"'+$root+'"'))
  if($owner.phase -in @('qualification-reports-hot','qualification-reports-cold')){
    if($cim.CommandLine.Contains('--e2e-controls-dir')){throw 'Report qualification requires the native product dialog'}
  }else{$required += @('--e2e-controls-dir',('"'+$owner.controls+'"'))}
  foreach($value in $required){if(-not $cim.CommandLine.Contains($value)){throw 'Host command line no longer matches owned launch'}}
  $fixed=Join-Path $owner.platform 'desktop/src/VibeTable.Desktop/bin/Release/net10.0-windows/VibeTable.Desktop.exe'
  if([IO.Path]::GetFullPath($fixed) -ne $owner.exe -or (git -C $owner.platform rev-parse HEAD).Trim() -ne $owner.pin -or $owner.pin -ne (Get-FixedPlatformPin $repo)){throw 'Fixed platform identity mismatch'}
  if($Action -eq 'verify-cdp'){
  $listeners=@(Get-NetTCPConnection -ErrorAction Stop|Where-Object {$_.LocalPort -eq [int]$owner.port -and $_.RemotePort -eq 0})
  $listenerIds=@($listeners.OwningProcess|Select-Object -Unique)
  if($listenerIds.Count -ne 1 -or @($listeners|Where-Object {$_.LocalAddress -notin @('127.0.0.1','::1')}).Count){throw 'Unexpected CDP listener boundary'}
  $child=Get-CimInstance Win32_Process -Filter "ProcessId=$($listenerIds[0])"
  $portPattern='(?:^|\s)--remote-debugging-port='+[regex]::Escape([string]$owner.port)+'(?:\s|$)'
  $userDataPattern='--user-data-dir="'+[regex]::Escape((Join-Path $owner.dataRoot 'webview2-user-data'))+'(?:[\\/][^"]*)?"'
  if(-not $child -or $child.Name -ne 'msedgewebview2.exe' -or $child.CommandLine -notmatch $portPattern -or $child.CommandLine -notmatch $userDataPattern){throw 'CDP is not the owned isolated WebView2'}
  $chain=@();$socketEvidence=@($listeners|ForEach-Object {@{localAddress=$_.LocalAddress;localPort=$_.LocalPort;remotePort=$_.RemotePort;providerState=$_.CimInstanceProperties['State'].Value;owningProcess=$_.OwningProcess}})
  for($depth=0;$depth -lt 12 -and $child.ProcessId -ne $owner.pid;$depth++){
    $chain+=@{pid=$child.ProcessId;parentPid=$child.ParentProcessId;createdAt=$child.CreationDate.ToUniversalTime().ToString('O');commandLine=$child.CommandLine}
    if($child.CreationDate.ToUniversalTime() -lt $p.StartTime.ToUniversalTime()){throw 'CDP ancestor predates owned Host'}
    $child=Get-CimInstance Win32_Process -Filter "ProcessId=$($child.ParentProcessId)"
    if(-not $child){throw 'CDP ancestor missing'}
  }
  if($child.ProcessId -ne $owner.pid){throw 'CDP listener is outside owned Host process tree'}
  @{socket=$socketEvidence;ancestors=$chain;hostPid=$owner.pid;observedAt=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json -Depth 20|Set-Content -LiteralPath (Join-Path $owner.runRoot 'cdp-ownership.json') -Encoding utf8
  }
  return $p
}
$null=Verify-Owner
function Verify-BoundProcess {
  $current=Get-Process -Id $owner.pid
  if($current.Path -ne $owner.exe -or $current.StartTime.ToUniversalTime().Ticks -ne [DateTime]::Parse($owner.startedAtUtc).ToUniversalTime().Ticks){throw 'Bound Host identity changed during native interaction'}
}
if($Action -in @('verify','verify-cdp')){Write-Output '{"verified":true}';exit 0}
if(-not $ExpectedFile -or -not ([IO.Path]::GetFullPath($ExpectedFile).StartsWith([IO.Path]::GetFullPath($owner.runRoot)+[IO.Path]::DirectorySeparatorChar))){throw 'Expectation must belong to this run'}
$expected=Get-Content -LiteralPath $ExpectedFile -Raw -Encoding utf8 | ConvertFrom-Json
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @"
using System;using System.Collections.Generic;using System.Text;using System.Runtime.InteropServices;
public static class OwnedNativeWindows {
 public delegate bool Callback(IntPtr h,IntPtr p);
 [DllImport("user32.dll")] static extern bool EnumWindows(Callback c,IntPtr p);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint p);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h,int cmd);
 [DllImport("user32.dll")] static extern bool IsChild(IntPtr parent, IntPtr child);
 [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr h);
 [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr SendText(IntPtr h,uint message,IntPtr length,string text,uint flags,uint timeout,out IntPtr result);
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr ReadText(IntPtr h,uint message,IntPtr length,StringBuilder text,uint flags,uint timeout,out IntPtr result);
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW")] static extern IntPtr Click(IntPtr h,uint message,IntPtr w,IntPtr l,uint flags,uint timeout,out IntPtr result);
 static void VerifyControl(IntPtr parent,IntPtr child,uint pid,string type,int id) {
   uint process;
   var name=new StringBuilder(64);
   GetWindowThreadProcessId(child,out process);
   GetClassName(child,name,name.Capacity);
   if(process!=pid || !IsChild(parent,child) || !IsWindowVisible(child) || !IsWindowEnabled(child) || GetDlgCtrlID(child)!=id || name.ToString()!=type)
     throw new InvalidOperationException("Native report control ownership or identity changed");
 }
 public static void SetReportPath(IntPtr dialog,IntPtr field,uint pid,int id,string target) {
   VerifyControl(dialog,field,pid,"Edit",id);
   IntPtr result;
   if(SendText(field,0x000C,IntPtr.Zero,target,2,5000,out result)==IntPtr.Zero || result==IntPtr.Zero)
     throw new InvalidOperationException("Native filename edit rejected the owned target");
   var actual=new StringBuilder(target.Length+2);
   if(ReadText(field,0x000D,(IntPtr)actual.Capacity,actual,2,5000,out result)==IntPtr.Zero || actual.ToString()!=target)
     throw new InvalidOperationException("Native filename differs from the owned target");
 }
 public static void ClickReportButton(IntPtr dialog,IntPtr button,uint pid,int id) {
   VerifyControl(dialog,button,pid,"Button",id);
   IntPtr result;
   if(Click(button,0x00F5,IntPtr.Zero,IntPtr.Zero,2,5000,out result)==IntPtr.Zero)
     throw new InvalidOperationException("Native report button did not respond");
 }
 public sealed class Item { public long Hwnd; public uint Pid; public string Name; public string ClassName; public bool Visible; }
 public static Item[] List(uint expected) {var items=new List<Item>();EnumWindows((h,p)=>{uint pid;GetWindowThreadProcessId(h,out pid);if(pid==expected){var title=new StringBuilder(1024);GetWindowText(h,title,title.Capacity);var name=new StringBuilder(256);GetClassName(h,name,name.Capacity);items.Add(new Item{Hwnd=h.ToInt64(),Pid=pid,Name=title.ToString(),ClassName=name.ToString(),Visible=IsWindowVisible(h)});}return true;},IntPtr.Zero);return items.ToArray();}
}
"@
$uia=[Windows.Automation.AutomationElement]
$scope=[Windows.Automation.TreeScope]
$model=$Action.StartsWith('model-')
$reportPhase=$owner.phase -in @('qualification-reports-hot','qualification-reports-cold')
$title=if($Action -in @('report-save','report-cancel')){'保存托管附件'}elseif($Action -in @('model-map-preview','model-suggestion-preview','model-repair-preview','model-picker-stale-cancel')){'映射插件数据模型'}elseif($model){'确认插件数据模型精确计划'}else{'VibeTable 插件确认'}
$buttonId=switch($Action){'model-confirm'{'plugin-model-confirm'}'model-cancel'{'plugin-model-cancel'}'model-map-preview'{'plugin-model-preview'}'model-suggestion-preview'{'plugin-model-preview'}'model-repair-preview'{'plugin-model-preview'}'model-repair-cancel'{'plugin-model-cancel'}'model-blocked-cancel'{'plugin-model-cancel'}'model-picker-stale-cancel'{'plugin-model-cancel'}'rules-approve'{'plugin-confirm-approve'}'transaction-approve'{'plugin-confirm-approve'}'transaction-reject'{'plugin-confirm-reject'}'report-save'{'1'}'report-cancel'{'2'}'report-archive-approve'{'plugin-confirm-approve'}'report-archive-reject'{'plugin-confirm-reject'}}
$deadline=[DateTime]::UtcNow.AddSeconds(25)
do {
  $null=Verify-Owner
  $windows=[OwnedNativeWindows]::List([uint32]$owner.pid)
  $matches=@($windows | Where-Object {$_.Name -eq $title})
  if($matches.Count -eq 1){break};if($matches.Count -gt 1){throw 'Ambiguous native confirmation windows'}
  Start-Sleep -Milliseconds 100
}while([DateTime]::UtcNow -lt $deadline)
if($matches.Count -ne 1){$windows|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $owner.runRoot 'native-missing-window.json') -Encoding utf8;throw "Missing owned native window: $title"}
$bound=$matches[0]
$null=Verify-Owner
if(-not $bound.Visible){[OwnedNativeWindows]::ShowWindow([IntPtr]$bound.Hwnd,9)|Out-Null}
$window=$uia::FromHandle([IntPtr]$bound.Hwnd)
if($window.Current.ProcessId -ne $owner.pid){throw 'Window HWND/PID mismatch'}
if($model -and $window.Current.AutomationId -ne 'PluginModelWindow'){throw 'Wrong native model window'}
$nodes=$window.FindAll($scope::Descendants,[Windows.Automation.Condition]::TrueCondition)
# WPF can publish the dialog HWND before its first automation child exists.
while($nodes.Count -eq 0 -and [DateTime]::UtcNow -lt $deadline){
  Start-Sleep -Milliseconds 100
  Verify-BoundProcess
  $live=@([OwnedNativeWindows]::List([uint32]$owner.pid) | Where-Object {$_.Name -eq $title})
  if($live.Count -ne 1 -or $live[0].Hwnd -ne $bound.Hwnd){throw 'Native dialog changed before its controls appeared'}
  $nodes=$window.FindAll($scope::Descendants,[Windows.Automation.Condition]::TrueCondition)
}
if($Action -in @('report-save','report-cancel')){
  if(-not $reportPhase -or $expected.kind -ne 'report-file'){throw 'Not an owned report save expectation'}
  $names=if($owner.phase -eq 'qualification-reports-hot'){@('qa7-original.xlsx','qa8-one-line.xlsx','qa8-two-lines.xlsx')}else{@('qa7-reprint.xlsx','qa7-regenerated.xlsx')}
  if($expected.name -cnotin $names -or ($Action -eq 'report-cancel' -and $owner.phase -ne 'qualification-reports-hot')){throw 'Report picker target outside the closed run scope'}
  $target=[IO.Path]::GetFullPath((Join-Path $owner.controls $expected.name))
  if((Split-Path -Parent $target) -ne [IO.Path]::GetFullPath($owner.controls) -or (Get-Item -LiteralPath $target -Force -ErrorAction SilentlyContinue)){throw 'Report picker requires a new file in the owned controls directory'}
  if((Get-Item -LiteralPath $owner.controls).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Report picker controls directory is a reparse point'}
  if(-not $bound.Visible -or $bound.ClassName -ne '#32770'){throw 'Expected an owned native common save dialog'}
  # The common dialog may expose native Edit and Button HWNDs as UIA panes.
  $nameHost=@($nodes|Where-Object {$_.Current.ProcessId -eq $owner.pid -and $_.Current.AutomationId -eq 'FileNameControlHost'})
  $filename=@(if($nameHost.Count -eq 1){$nameHost[0].FindAll($scope::Descendants,[Windows.Automation.Condition]::TrueCondition)|Where-Object {$_.Current.ProcessId -eq $owner.pid -and $_.Current.ClassName -eq 'Edit' -and $_.Current.AutomationId -in @('1148','1001') -and $_.Current.NativeWindowHandle}})
  $buttons=@($nodes|Where-Object {$_.Current.ProcessId -eq $owner.pid -and $_.Current.ClassName -eq 'Button' -and $_.Current.AutomationId -eq $buttonId -and $_.Current.NativeWindowHandle})
  if($buttons.Count -ne 1 -or ($Action -eq 'report-save' -and $filename.Count -ne 1)){throw 'Expected unique owned filename and save/cancel controls'}
  $null=Verify-Owner
  if($Action -eq 'report-save'){
    [OwnedNativeWindows]::SetReportPath([IntPtr]$bound.Hwnd,[IntPtr]$filename[0].Current.NativeWindowHandle,[uint32]$owner.pid,[int]$filename[0].Current.AutomationId,$target)
  }
  $null=Verify-Owner
  $live=@([OwnedNativeWindows]::List([uint32]$owner.pid)|Where-Object {$_.Visible -and $_.Hwnd -eq $bound.Hwnd -and $_.Name -eq $title -and $_.ClassName -eq '#32770'})
  if($live.Count -ne 1 -or $window.Current.ProcessId -ne $owner.pid){throw 'Native save dialog ownership changed'}
  [OwnedNativeWindows]::ClickReportButton([IntPtr]$bound.Hwnd,[IntPtr]$buttons[0].Current.NativeWindowHandle,[uint32]$owner.pid,[int]$buttonId)
  @{action=$Action;pid=$owner.pid;windowHwnd=$bound.Hwnd;expectedName=$expected.name;observedAt=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $owner.runRoot "native-$Action-$([DateTime]::UtcNow.Ticks).json") -Encoding utf8
  Write-Output '{"invoked":true}'
  exit 0
}
$texts=@($nodes | ForEach-Object {if($_.Current.ControlType -eq [Windows.Automation.ControlType]::Edit){$v=$null;if($_.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$v)){$v.Current.Value}}else{$_.Current.Name}})
@{action=$Action;pid=$owner.pid;window=$title;texts=$texts;observedAt=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json -Depth 50|Set-Content -LiteralPath (Join-Path $owner.runRoot 'native-last-observation.json') -Encoding utf8
if($model){
  if($expected.kind -ne 'model'){throw 'Wrong model expectation'}
  $joined=$texts -join "`n"
  foreach($entity in $expected.model.entities){if(-not $joined.Contains($entity.label)){throw "Model plan missing entity $($entity.key)"};foreach($field in $entity.fields){if(-not $joined.Contains($field.label)){throw "Model plan missing field $($entity.key).$($field.key)"}}}
  $blocked=$joined.Contains('拒绝：')
  if($Action -eq 'model-blocked-cancel'){
    if(-not $blocked -or -not $expected.diagnostic){throw 'Expected a field-level blocked repair plan'}
    $visible=@($texts|Where-Object {$_ -and $_.Contains([string]$expected.diagnostic.text) -and ($_.Contains([string]$expected.diagnostic.path) -or $_.Contains([string]$expected.diagnostic.fieldLabel))})
    if(-not $visible.Count){throw 'Blocked plan does not identify the field and reason together'}
    if(@($nodes|Where-Object {$_.Current.AutomationId -eq 'plugin-model-confirm' -and $_.Current.IsEnabled}).Count){throw 'Blocked repair offers approval'}
  }elseif($blocked){throw 'Native model plan contains blocking diagnostics'}
  if($expected.change -and $title -eq '确认插件数据模型精确计划'){
    $change=$expected.change;$exactChange="$($change.path)：$($change.oldTableId)/$($change.oldFieldId) → $($change.newTableId)/$($change.newFieldId)"
    if(-not $joined.Contains($exactChange)){throw 'Repair plan does not show old and new canonical identities together'}
  }

  if($expected.exactModel){
    . (Join-Path $repo 'tests/e2e/qualification-model-plan.ps1')
    $exactPlan=Get-QualificationModelPlan $expected $texts
    $exactPlan|ConvertTo-Json -Depth 100|Set-Content -LiteralPath (Join-Path $owner.runRoot 'qualification-model-plan.json') -Encoding utf8
  }
  if($Action -eq 'model-confirm' -and $expected.bindings){
    foreach($entity in $expected.model.entities){
      $binding=$expected.bindings.($entity.key)
      if(-not $joined.Contains("$($entity.label) → $($binding.tableId)")){throw 'Native exact mapping table differs from owned expected binding'}
      foreach($field in $entity.fields){$pattern='(?m)^\s*'+[regex]::Escape($field.label)+'[^\r\n]* → '+[regex]::Escape([string]$binding.fields.($field.key))+'\s*$';if($joined -notmatch $pattern){throw "Native exact mapping field differs: $($entity.key).$($field.key)"}}
    }
  }
  if($Action -eq 'model-picker-stale-cancel'){
    $diagnostic=$expected.pickerDiagnostic
    if($expected.pluginId -notin @('pmvt.project-manager') -or $diagnostic.path -ne 'projects.owner' -or $diagnostic.controlId -ne 'PluginModelField_projects_owner' -or $diagnostic.tableControlId -ne 'PluginModelTable_projects'){throw 'Picker inspection is outside the closed repair fixture'}
    $line=@()
    if($Action -eq 'model-picker-stale-cancel'){
    $line=@($texts|Where-Object {$_ -and $_.Contains('原绑定失效') -and $_.Contains([string]$diagnostic.path) -and $_.Contains([string]$diagnostic.oldTableId) -and $_.Contains([string]$diagnostic.oldFieldId) -and $_.Contains([string]$diagnostic.reason)})
    if($line.Count -ne 1){throw 'Picker must show the stale path, old canonical target and reason in one visible diagnostic'}
    }
    $pickerControls=@($nodes|Where-Object {$_.Current.AutomationId -eq $diagnostic.controlId -and $_.Current.ProcessId -eq $owner.pid})
    $tableControls=@($nodes|Where-Object {$_.Current.AutomationId -eq $diagnostic.tableControlId -and $_.Current.ProcessId -eq $owner.pid})
    if($pickerControls.Count -ne 1 -or $tableControls.Count -ne 1){throw 'Missing unique owned repair picker control'}
    $pickerControl=$pickerControls[0];$loadUntil=[DateTime]::UtcNow.AddSeconds(15)
    while(-not $tableControls[0].Current.IsEnabled -and [DateTime]::UtcNow -lt $loadUntil){Verify-BoundProcess;Start-Sleep -Milliseconds 100}
    if(-not $tableControls[0].Current.IsEnabled -or -not $pickerControl.Current.IsEnabled){throw 'Repair field candidates did not finish loading'}
    $scroll=$null;if($pickerControl.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)){$scroll.ScrollIntoView()}
    $expand=[Windows.Automation.ExpandCollapsePattern]$pickerControl.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern);$expand.Expand()
    $container=$null
    if(-not $pickerControl.TryGetCurrentPattern([Windows.Automation.ItemContainerPattern]::Pattern,[ref]$container)){throw 'Cannot inspect the complete native candidate collection; no partial-list fallback'}
    $excluded=$container.FindItemByProperty($null,$uia::NameProperty,[string]$diagnostic.excluded.label)
    if($excluded){throw 'Incompatible old canonical target remains selectable'}
    $available=@()
    foreach($candidate in $diagnostic.included){
      Verify-BoundProcess
      $choice=$container.FindItemByProperty($null,$uia::NameProperty,[string]$candidate.label)
      if(-not $choice -or $choice.Current.ProcessId -ne $owner.pid){throw 'A compatible replacement is not available in the actual picker'}
      $available+=@{canonicalId=$candidate.id;label=$choice.Current.Name}
    }
    if(-not $available.Count -or ($Action -eq 'model-picker-stale-cancel' -and $diagnostic.excluded.id -ne $diagnostic.oldFieldId)){throw 'No canonical evidence for excluded/compatible targets'}
    $selected=@(([Windows.Automation.SelectionPattern]$pickerControl.GetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern)).Current.GetSelection())
    if(@($selected|Where-Object {$_.Current.Name -eq $diagnostic.excluded.label}).Count){throw 'Old incompatible target is still selected'}
    $evidenceName='repair-picker-stale-options.json'
    @{observedAt=[DateTime]::UtcNow.ToString('O');pid=$owner.pid;windowHwnd=$bound.Hwnd;diagnostic=$line;controlId=$diagnostic.controlId;excludedCanonical=$diagnostic.excluded.id;excludedLabel=$diagnostic.excluded.label;excludedFound=$false;compatible=$available;selection=@($selected|ForEach-Object {$_.Current.Name});fullCandidateSearch='UIAutomation ItemContainerPattern.FindItemByProperty';noSelectionChanged=$true}|ConvertTo-Json -Depth 15|Set-Content -LiteralPath (Join-Path $owner.runRoot $evidenceName) -Encoding utf8
    if($pickerControl.Current.IsEnabled -and $expand.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Expanded){$expand.Collapse()}
  }
  if($Action -eq 'model-suggestion-preview'){
    if($expected.holdSeconds -ne 130 -or $owner.suggestionHoldSeconds -ne 130){throw 'Not the closed mixed suggestion scenario'}
    $manual=@('PluginModelTable_packages','PluginModelField_packages_code','PluginModelField_materials_name')
    if((@($expected.manualIds|Sort-Object) -join ',') -ne (@($manual|Sort-Object) -join ',')){throw 'Manual mapping scope changed'}
    $mappingControls=@{}
    foreach($node in $nodes){$nodeId=$node.Current.AutomationId;if($nodeId -match '^PluginModel(Table|Field)_'){
      if($mappingControls.ContainsKey($nodeId)){throw 'Duplicate owned mapping control'}
      $mappingControls[$nodeId]=$node
    }}
    if($mappingControls.Count -ne 184 -or @($expected.targets.PSObject.Properties).Count -ne 184){throw 'Expected exactly 16 table and 168 field controls'}
    function Snapshot-Selections {
      foreach($target in $expected.targets.PSObject.Properties){
        $control=$mappingControls[$target.Name]
        if(-not $control -or $control.Current.ProcessId -ne $owner.pid){throw 'Selection observation outside the owned mapping window'}
        Verify-BoundProcess
        $selected=@(([Windows.Automation.SelectionPattern]$control.GetCurrentPattern([Windows.Automation.SelectionPattern]::Pattern)).Current.GetSelection())
        if($selected.Count -gt 1){throw 'Ambiguous selected native target'}
        $label=$null;$canonical=$null
        if($selected.Count -eq 1){
          if($selected[0].Current.ProcessId -ne $owner.pid){throw 'Selection belongs to another process'}
          $label=$selected[0].Current.Name
          # WPF exposes the selected label, not Choice.Id. Resolve only a unique
          # label in this run's Host-read canonical table/field catalog; ambiguity fails.
          $matches=@($target.Value.candidates|Where-Object {$_.label -ceq $label})
          if($matches.Count -ne 1){throw "Selected label cannot identify a unique real canonical target: $($target.Name)"}
          $canonical=$matches[0].id
          if($canonical -ne $target.Value.expectedId){throw "Wrong preselected canonical target: $($target.Name)"}
        }
        @{controlId=$target.Name;label=$label;canonicalId=$canonical;expectedId=$target.Value.expectedId;enabled=$control.Current.IsEnabled}
      }
    }
    function Save-Snapshot([string]$name,$snapshot){
      @{observedAt=[DateTime]::UtcNow.ToString('O');pid=$owner.pid;windowHwnd=$bound.Hwnd;selections=@($snapshot)}|ConvertTo-Json -Depth 20|Set-Content -LiteralPath (Join-Path $owner.runRoot "$name.json") -Encoding utf8
    }
    function Select-Manual([string]$controlId){
      if($controlId -notin $manual){throw 'Only three explicitly scoped controls may be changed'}
      $control=$mappingControls[$controlId];$target=$expected.targets.$controlId
      $choice=@($target.candidates|Where-Object id -eq $target.expectedId)
      if($choice.Count -ne 1 -or -not $control.Current.IsEnabled){throw 'Manual target unavailable or ambiguous'}
      Verify-BoundProcess
      $scroll=$null;if($control.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)){$scroll.ScrollIntoView()}
      ([Windows.Automation.ExpandCollapsePattern]$control.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
      $container=$null;$item=$null
      if($control.TryGetCurrentPattern([Windows.Automation.ItemContainerPattern]::Pattern,[ref]$container)){$item=$container.FindItemByProperty($null,$uia::NameProperty,[string]$choice[0].label)}
      $choices=if($item){@($item)}else{@($control.FindAll($scope::Descendants,[Windows.Automation.PropertyCondition]::new($uia::NameProperty,[string]$choice[0].label)))}
      if($choices.Count -ne 1 -or $choices[0].Current.ProcessId -ne $owner.pid){throw 'Manual native choice missing or ambiguous'}
      $realize=$null;if($choices[0].TryGetCurrentPattern([Windows.Automation.VirtualizedItemPattern]::Pattern,[ref]$realize)){$realize.Realize()}
      ([Windows.Automation.SelectionItemPattern]$choices[0].GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    }
    $readyUntil=[DateTime]::UtcNow.AddSeconds(25)
    do {
      $snapshot=@(Snapshot-Selections)
      $pendingTables=@($snapshot|Where-Object {$_.controlId -like 'PluginModelTable_*' -and $_.controlId -notin $manual -and (-not $_.canonicalId -or -not $_.enabled)})
      if(-not $pendingTables.Count){break};Start-Sleep -Milliseconds 100
    }while([DateTime]::UtcNow -lt $readyUntil)
    if($pendingTables.Count){throw 'Automatic table suggestions never became ready'}
    if(@($snapshot|Where-Object canonicalId).Count -lt 16){throw 'No meaningful native suggestion prefill'}
    foreach($manualId in $manual){if(($snapshot|Where-Object controlId -eq $manualId).canonicalId){throw 'Alias fixture unexpectedly preselected a manual target'}}
    Save-Snapshot 'suggestion-initial' $snapshot
    $openedAt=[DateTime]::UtcNow
    do {
      Verify-BoundProcess
      $still=@([OwnedNativeWindows]::List([uint32]$owner.pid)|Where-Object {$_.Hwnd -eq $bound.Hwnd -and $_.Name -eq $title -and $_.Visible})
      if($still.Count -ne 1){throw 'Mapping dialog expired before the user could continue after 125 seconds'}
      Start-Sleep -Milliseconds 500
    }while(([DateTime]::UtcNow-$openedAt).TotalSeconds -lt 130)
    $heldAt=[DateTime]::UtcNow
    $held=@(Snapshot-Selections);Save-Snapshot 'suggestion-held' $held
    foreach($selected in $snapshot|Where-Object canonicalId){if(($held|Where-Object controlId -eq $selected.controlId).canonicalId -ne $selected.canonicalId){throw 'Prefill changed during user consideration'}}
    $null=Verify-Owner
    Select-Manual 'PluginModelTable_packages'
    $readyUntil=[DateTime]::UtcNow.AddSeconds(20)
    do {
      $snapshot=@(Snapshot-Selections)
      $missing=@($snapshot|Where-Object {$_.controlId -notin $manual[1..2] -and (-not $_.canonicalId -or -not $_.enabled)})
      if(-not $missing.Count){break};Start-Sleep -Milliseconds 100
    }while([DateTime]::UtcNow -lt $readyUntil)
    if($missing.Count){throw 'Native suggestions did not fill the remaining exact-name fields after the one manual table choice'}
    Save-Snapshot 'suggestion-before-manual-fields' $snapshot
    foreach($manualId in $manual[1..2]){if(($snapshot|Where-Object controlId -eq $manualId).canonicalId){throw 'Alias field unexpectedly preselected'};Select-Manual $manualId}
    $final=@(Snapshot-Selections)
    if(@($final|Where-Object {-not $_.canonicalId}).Count){throw 'Not all 184 real canonical targets are selected'}
    Save-Snapshot 'suggestion-final' $final
    @{startedAt=$openedAt.ToString('O');endedAt=[DateTime]::UtcNow.ToString('O');holdEndedAt=$heldAt.ToString('O');waitElapsedSeconds=($heldAt-$openedAt).TotalSeconds;totalElapsedSeconds=([DateTime]::UtcNow-$openedAt).TotalSeconds;holdSeconds=130;manualControls=$manual;automaticControls=181;windowStillUsable=$true;canonicalCheck='unique Host catalog projection + exact native plan checked next'}|ConvertTo-Json -Depth 10|Set-Content -LiteralPath (Join-Path $owner.runRoot 'suggestion-wait-result.json') -Encoding utf8
  }
  if($Action -in @('model-map-preview','model-repair-preview')){
    # Mapping changes Items, not Combo instances; cache the owned tree once instead of rescanning it per field.
    $mappingControls=@{}
    foreach($node in $nodes){$nodeId=$node.Current.AutomationId;if($nodeId -match '^PluginModel(Table|Field)_'){
      if($mappingControls.ContainsKey($nodeId)){throw 'Duplicate owned mapping control'}
      $mappingControls[$nodeId]=$node
    }}
    if($Action -eq 'model-repair-preview'){
      if($expected.change.path -notin @('projects.owner','projects.code') -or $expected.change.oldTableId -ne $expected.change.newTableId -or $expected.change.newTableId -ne $expected.bindings.projects.tableId){throw 'Repair selection outside the closed formal test fields'}
      $projected=$expected.previousBindings|ConvertTo-Json -Depth 40|ConvertFrom-Json
      $changedKey=([string]$expected.change.path).Split('.')[1]
      $projected.projects.fields.$changedKey=$expected.change.newFieldId
      if((ConvertTo-Json -InputObject $projected -Depth 40 -Compress) -ne (ConvertTo-Json -InputObject $expected.bindings -Depth 40 -Compress)){throw 'Repair changes more than the single approved target'}
    }
    foreach($entity in $expected.model.entities){
      if($Action -eq 'model-repair-preview' -and $entity.key -ne 'projects'){continue}
      $selection=$expected.selections.($entity.key)
      if(-not $selection -or @($selection.fields.PSObject.Properties).Count -ne $entity.fields.Count){throw 'Incomplete exact mapping expectation'}
      $keys=if($Action -eq 'model-repair-preview'){@($changedKey)}else{@('table')+@($entity.fields|ForEach-Object {$_.key})}
      foreach($key in $keys){
        @{entity=$entity.key;field=$key;observedAt=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $owner.runRoot 'mapping-progress.json') -Encoding utf8
        $controlId=if($key -eq 'table'){"PluginModelTable_$($entity.key)"}else{"PluginModelField_$($entity.key)_$key"}
        $label=if($key -eq 'table'){$selection.table}else{$selection.fields.$key}
        $control=$mappingControls[$controlId]
        if(-not $control -or $control.Current.ProcessId -ne $owner.pid){throw 'Missing owned mapping control'}
        Verify-BoundProcess
        $scroll=$null;if($control.TryGetCurrentPattern([Windows.Automation.ScrollItemPattern]::Pattern,[ref]$scroll)){$scroll.ScrollIntoView()}
        if(-not $control.Current.IsEnabled){throw "Mapping control disabled: $controlId"}
        ([Windows.Automation.ExpandCollapsePattern]$control.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
        $container=$null;$virtualChoice=$null
        if($control.TryGetCurrentPattern([Windows.Automation.ItemContainerPattern]::Pattern,[ref]$container)){$virtualChoice=$container.FindItemByProperty($null,$uia::NameProperty,[string]$label)}
        $choiceDeadline=[DateTime]::UtcNow.AddSeconds(3)
        do{
          $choices=if($virtualChoice){@($virtualChoice)}else{$control.FindAll($scope::Descendants,[Windows.Automation.PropertyCondition]::new($uia::NameProperty,[string]$label))}
          if($choices.Count -gt 0){break};Start-Sleep -Milliseconds 50
        }while([DateTime]::UtcNow -lt $choiceDeadline)
        if($choices.Count -ne 1){$control.FindAll($scope::Descendants,[Windows.Automation.Condition]::TrueCondition)|ForEach-Object {@{name=$_.Current.Name;type=$_.Current.ControlType.ProgrammaticName;id=$_.Current.AutomationId}}|ConvertTo-Json -Depth 10|Set-Content -LiteralPath (Join-Path $owner.runRoot 'mapping-control-observation.json') -Encoding utf8}
        if($choices.Count -ne 1){throw "Mapping label missing/ambiguous: $controlId / $label"}
        $realize=$null;if($choices[0].TryGetCurrentPattern([Windows.Automation.VirtualizedItemPattern]::Pattern,[ref]$realize)){$realize.Realize()}
        if($choices[0].Current.ProcessId -ne $owner.pid){throw 'Mapping choice belongs to a different process'}
        ([Windows.Automation.SelectionItemPattern]$choices[0].GetCurrentPattern([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
        if($key -eq 'table'){$until=[DateTime]::UtcNow.AddSeconds(15);do{Start-Sleep -Milliseconds 50}while(-not $control.Current.IsEnabled -and [DateTime]::UtcNow -lt $until);if(-not $control.Current.IsEnabled){throw 'Mapping field catalog did not load'}}
        Verify-BoundProcess
        $expanded=[Windows.Automation.ExpandCollapsePattern]$control.GetCurrentPattern([Windows.Automation.ExpandCollapsePattern]::Pattern)
        if($control.Current.IsEnabled -and $expanded.Current.ExpandCollapseState -eq [Windows.Automation.ExpandCollapseState]::Expanded){$expanded.Collapse()}
      }
    }
  }
}else{
  if(-not (($texts -join "`n").Contains('pmvt.project-manager'))){throw 'Untrusted plugin identity'}
  $arrays=@($texts | Where-Object {$_ -and $_.TrimStart().StartsWith('[')})
  if($arrays.Count -ne 1){throw 'Native plan must expose exactly one complete detail array'}
  try {$details=ConvertFrom-Json -InputObject $arrays[0]}catch{throw 'Malformed actual native detail array'}
  if($Action -eq 'rules-approve'){
    if($expected.kind -ne 'rules' -or $details.Count -ne ($expected.declaration.rules.Count+$expected.declaration.decimals.Count)){throw "Rule plan size mismatch: actual=$($details.Count), expected=$($expected.declaration.rules.Count+$expected.declaration.decimals.Count), kind=$($expected.kind)"}
    foreach($rule in $expected.declaration.rules){
      $matching=@($details|Where-Object {$_.id -eq $rule.id -and $_.kind -eq $rule.kind -and $_.entity -eq $rule.entity})
      if($matching.Count -ne 1){throw 'Native rule identity mismatch'}
      foreach($property in $rule.PSObject.Properties){
        $actualValue=ConvertTo-Json -InputObject $matching[0].($property.Name) -Depth 50 -Compress
        $expectedValue=ConvertTo-Json -InputObject $property.Value -Depth 50 -Compress
        if($actualValue -ne $expectedValue){throw "Native rule property mismatch: $($rule.id).$($property.Name)"}
      }
    }
    foreach($decimal in $expected.declaration.decimals){if(@($details|Where-Object {$_.entity -eq $decimal.entity -and $_.field -eq $decimal.field -and $_.storage -eq $decimal.storage -and $_.scale -eq $decimal.scale -and $_.digits -eq $decimal.digits -and $_.sign -eq $decimal.sign -and [bool]$_.nullable -eq [bool]$decimal.nullable}).Count -ne 1){throw 'Native decimal plan mismatch'}}
  }elseif($Action -in @('report-archive-approve','report-archive-reject')){
    $operations=@($details)
    if($owner.phase -ne 'qualification-reports-hot' -or $expected.kind -ne 'report-archive' -or $operations.Count -ne 1){throw 'Wrong report archive expectation'}
    $operation=$operations[0]
    $expectedCollection=@{collection=$expected.tableId}|ConvertTo-Json -Compress
    # PluginSurfaceApi.Outputs builds a setAttachments plan with one staged upload and an explicit empty ID list.
    $keys=($operation.PSObject.Properties.Name | Sort-Object) -join ','
    if($keys -cne 'expectedDigest,fieldId,kind,primaryKey,removeAttachmentIds,uploadHandles' -or
      $operation.kind -cne 'setAttachments' -or $operation.primaryKey -cne $expected.recordId -or $operation.fieldId -cne $expected.fieldId -or
      -not (($texts -join ' ').Contains($expectedCollection)) -or $operation.uploadHandles -isnot [array] -or $operation.uploadHandles.Count -ne 1 -or
      $operation.uploadHandles[0] -cnotmatch '^plugin-output-upload-[a-f0-9]{32}$' -or
      $operation.removeAttachmentIds -isnot [array] -or $operation.removeAttachmentIds.Count -ne 0 -or
      -not $expected.digest -or $operation.expectedDigest -cne $expected.digest){throw 'Native archive plan differs from the single exact attachment target and its fresh guard'}
  }else{
    if($expected.kind -ne 'transaction'){throw 'Wrong transaction expectation'}
    $actual=@($details|ForEach-Object {"$($_.tableId):$($_.recordId):$($_.operation)"}|Sort-Object)
    if(($actual -join "`n") -ne (@($expected.effects|Sort-Object) -join "`n")){throw 'Native transaction effects mismatch'}
  }
}
$buttons=@($nodes|Where-Object {$_.Current.AutomationId -eq $buttonId -and $_.Current.ProcessId -eq $owner.pid})
if($buttons.Count -ne 1 -or $buttons[0].Current.ControlType -ne [Windows.Automation.ControlType]::Button -or -not $buttons[0].Current.IsEnabled -or $buttons[0].Current.IsOffscreen){throw 'Expected button unavailable/ambiguous/offscreen'}
@{action=$Action;pid=$owner.pid;window=$title;texts=$texts;button=$buttonId;observedAt=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json -Depth 50|Set-Content -LiteralPath (Join-Path $owner.runRoot "native-$Action-$([DateTime]::UtcNow.Ticks).json") -Encoding utf8
$null=Verify-Owner
if($window.Current.ProcessId -ne $owner.pid){throw 'Native window ownership changed'}
$invoke = [Windows.Automation.InvokePattern]$buttons[0].GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
$invokedAt = [DateTime]::UtcNow.ToString('O')
$invoke.Invoke()
if($owner.phase -eq 'overview-perf' -and $Action -eq 'transaction-approve'){
  @{invoked=$true;invokedAt=$invokedAt}|ConvertTo-Json -Compress
}else{Write-Output '{"invoked":true}'}
