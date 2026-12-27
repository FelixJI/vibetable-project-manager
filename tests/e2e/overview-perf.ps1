param(
  [Parameter(Mandatory=$true)][string]$Snapshot,
  [Parameter(Mandatory=$true)][string]$ReportsSeed,
  [Parameter(Mandatory=$true)][ValidateSet('baseline','candidate')][string]$Variant,
  [ValidateSet('native','detached-save','playwright','prewarm','readback')][string]$Driver='playwright',
  [string]$PlaywrightModule
)

$ErrorActionPreference='Stop'
# -Driver prewarm（#596 公开 WPF 验收入口）：预热候选包 + 预热宿主。Playwright 连接时主窗口与后台帧可能已存在（Q 自动恢复合成工作区），
# 证据不以 init script 为前提：后台预备以帧内冷启标准 performance.measure 为准，旁听如实标注覆盖范围；打开前先证明平台表页可交互且后台帧不抢焦点，
# 再从已有正常入口点“运行”，以精确点击时刻计时到总览可用（40 向量 / 0 重读 / 30 指标）。不跑 UIA 原生测量，也不做保存回执。
# 专项验收可选：运行前设置进程环境 PMVT_OVERVIEW_ACTIVE_TABLE=<总览来源实体键 | auto>，run.mjs 会先从正常工作区表选择入口
# 把该表选为当前表并证明切换成功，再进入插件计时；不设置时与基线口径完全一致。本脚本只透传该环境，不改工作区数据或启动参数。
$Variant=$Variant.ToLowerInvariant()
$Driver=$Driver.ToLowerInvariant()
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$runtime=Join-Path $repo '.ai-flow/runtime'
$platform=Join-Path $repo '.platform/vibetable'
. (Join-Path $PSScriptRoot 'platform-pin.ps1')
$pin=Get-FixedPlatformPin $repo
if((git -C $platform rev-parse HEAD).Trim() -ne $pin -or (git -C $platform status --porcelain)){
  throw 'Fixed platform checkout must be clean and match the required commit'
}
$exe=(Resolve-Path -LiteralPath (Join-Path $platform 'desktop/src/VibeTable.Desktop/bin/Release/net10.0-windows/VibeTable.Desktop.exe')).Path
$python=(Resolve-Path -LiteralPath (Join-Path $platform '.venv/Scripts/python.exe')).Path
if($Driver -ne 'native'){
  if(-not $PlaywrightModule){$PlaywrightModule=Join-Path $platform 'desktop/web-grid/node_modules/playwright-core'}
  $PlaywrightModule=(Resolve-Path -LiteralPath $PlaywrightModule).Path
}

$source=(Resolve-Path -LiteralPath $Snapshot).Path
$seedFile=(Resolve-Path -LiteralPath $ReportsSeed).Path
$seed=Get-Content -LiteralPath $seedFile -Raw -Encoding UTF8 | ConvertFrom-Json
$seedRoot=Split-Path -Parent $seedFile
if((Split-Path -Leaf $seedFile) -ne 'reports-seed.json' -or $seed.runId -notmatch '^[a-f0-9]{32}$' -or
   $seedRoot -notlike "*\.ai-flow\runtime\e2e\$($seed.runId)" -or -not $seed.ids.pkg){
  throw 'Only a reports qualification seed from an isolated E2E run is accepted'
}
if(-not $source.StartsWith($runtime+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase) -or
   (Split-Path -Leaf $source) -ne 'local-data'){
  throw 'Snapshot must be an isolated local-data directory in this checkout runtime'
}
function Assert-PlainDirectoryPath([string]$leaf){
  for($directory=$leaf; $directory -and $directory -ne $repo; $directory=Split-Path -Parent $directory){
    if((Test-Path -LiteralPath $directory) -and ((Get-Item -LiteralPath $directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)){
      throw "Reparse-point isolation boundary refused: $directory"
    }
  }
}
Assert-PlainDirectoryPath $source
$sourceShell=Join-Path $source 'shell'
$registryPath=Join-Path $sourceShell 'workspace-registry-v2.json'
Assert-PlainDirectoryPath $sourceShell
Assert-PlainDirectoryPath $registryPath
$registry=Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json
$workspace=@($registry.workspaces)
if($workspace.Count -ne 1 -or $workspace[0].displayName -ne "QA-QUAL-$($seed.runId.Substring(0,8))" -or
   $workspace[0].workspaceId -ne $seed.workspaceId -or $workspace[0].activityRoot){
  throw 'Snapshot is not the one owned synthetic qualification workspace'
}
$workspace=$workspace[0]
$relativeWorkspace="shell\workspaces\$($workspace.workspaceId)"
if($workspace.workspaceId -notmatch '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' -or
    $workspace.selectedRoot -ne (Join-Path $source $relativeWorkspace)){
  throw 'Source registry points outside the owned snapshot'
}
$sourceLock=Join-Path $source '.session.lock'
Assert-PlainDirectoryPath $sourceLock
$runId=[guid]::NewGuid().ToString('N')
$run=Join-Path $runtime "e2e\$runId"
Assert-PlainDirectoryPath $run
$controls=Join-Path $run 'controls'
$data=Join-Path $run 'local-data'
$lock=[IO.File]::Open($sourceLock,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::None)
try {
  if(Get-ChildItem -LiteralPath $sourceShell -Force -Recurse -Attributes ReparsePoint){throw 'Refusing a linked snapshot'}
  $identity=Get-Content -LiteralPath (Join-Path $workspace.selectedRoot '.vibetable/workspace.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  if($identity.workspaceId -ne $seed.workspaceId -or $identity.displayName -ne $workspace.displayName){
    throw 'Snapshot workspace metadata differs from the qualification seed'
  }
  New-Item -ItemType Directory -Path $controls,$data | Out-Null
  Copy-Item -LiteralPath $sourceShell -Destination $data -Recurse
  $workspace.selectedRoot=Join-Path $data $relativeWorkspace
  $registry | ConvertTo-Json -Depth 15 | Set-Content -LiteralPath (Join-Path $data 'shell/workspace-registry-v2.json') -Encoding UTF8
  Copy-Item -LiteralPath $seedFile -Destination (Join-Path $run 'reports-seed.json')
} finally {
  $lock.Dispose()
}
if($Driver -ne 'playwright'){
  & $python (Join-Path $PSScriptRoot 'overview-perf-receipt.py') $run $Variant
  if($LASTEXITCODE -ne 0){throw "Native package identity check failed. Evidence remains at $run"}
}

$port=0
if($Driver -ne 'native'){
  $listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
  $listener.Start()
  $port=$listener.LocalEndpoint.Port
  $listener.Stop()
}
$ownerFile=Join-Path $run 'owner.json'
$priorArguments=$env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$priorWebView=$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$priorPython=$env:VIBETABLE_PYTHON
$process=$null
$normalCloseConfirmed=$false
try {
  $env:VIBETABLE_PYTHON=$python
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=$null
  $env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=if($port){"--remote-debugging-port=$port"}else{$null}
  $hostArgs=@('--test-mode','--readiness-dir',('"'+$run+'"'),'--e2e-controls-dir',('"'+$controls+'"'))
  $process=Start-Process -FilePath $exe -ArgumentList $hostArgs -WorkingDirectory $platform -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $run 'stdout.log') -RedirectStandardError (Join-Path $run 'stderr.log')
  [ordered]@{
    runId=$runId; runRoot=$run; controls=$controls; dataRoot=$data; platform=$platform; pin=$pin
    exe=$exe; pid=$process.Id; startedAtUtc=$process.StartTime.ToUniversalTime().ToString('O')
    port=$port; phase='overview-perf'; variant=$Variant; workspaceId=$workspace.workspaceId; driver=$Driver
  } | ConvertTo-Json | Set-Content -LiteralPath $ownerFile -Encoding UTF8
  Write-Output "E2E evidence: $run"
  if($Driver -ne 'native'){
    & node (Join-Path $PSScriptRoot 'run.mjs') $ownerFile $PlaywrightModule
    if($LASTEXITCODE -ne 0){throw "Playwright failed. Evidence remains at $run"}
  }
  if($Driver -in @('native','detached-save')){
    & powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'overview-perf-native.ps1') -OwnerFile $ownerFile -WorkspaceName $workspace.displayName
    if($LASTEXITCODE -ne 0){throw "Native measurement failed. Evidence remains at $run"}
  }
} finally {
  $env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=$priorArguments
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=$priorWebView
  $env:VIBETABLE_PYTHON=$priorPython
  if($process -and -not $process.HasExited){
    & powershell.exe -NoProfile -File (Join-Path $PSScriptRoot 'native.ps1') -OwnerFile $ownerFile -Action verify
    if($LASTEXITCODE -ne 0){throw 'Ownership changed before the normal close control'}
    $closeRequest=Join-Path $controls 'host-normal-close.request'
    [IO.File]::WriteAllText($closeRequest,'')
    if(-not $process.WaitForExit(30000)){throw "Owned Host did not close normally. Evidence remains at $run"}
    $normalCloseConfirmed=-not (Test-Path -LiteralPath $closeRequest)
  }
}
if($Driver -eq 'detached-save'){
  if(-not $normalCloseConfirmed){throw 'Native save verification requires consumption of the owned Host normal close request'}
  & $python (Join-Path $PSScriptRoot 'overview-perf-receipt.py') $run
  if($LASTEXITCODE -ne 0){throw "Closed Host receipt verification failed. Evidence remains at $run"}
}
