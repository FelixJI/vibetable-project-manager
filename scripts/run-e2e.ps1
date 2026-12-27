param([string]$PlaywrightModule,[int]$Port=0,[string]$ResumeRun,[switch]$MappingFixture,[ValidateSet('repair','drift','drift-verify')][string]$ModelScenario,[switch]$VerifySavedRows,[switch]$RefreshPackage,[switch]$ModelUpgrade,[string]$Qualification,[ValidateSet('fresh','fresh-cold','upgrade','upgrade-cold','planning-hot','planning-cold','delivery-hot','delivery-cold','delivery-visual','invoice-hot','invoice-cold','invoice-allocation-hot','invoice-allocation-cold','invoice-correction-hot','invoice-correction-cold','invoice-visual','reports-hot','reports-cold','overview-hot','overview-cold')][string]$QualificationPhase,[string]$QualificationRunId,[ValidateSet('binding','interrupt','recover','draft')][string]$Proof)
$ErrorActionPreference='Stop'
function Get-OverviewPhases([string]$kind) {
  if($kind -eq 'fresh'){
    'planning-hot','planning-cold','delivery-hot','delivery-cold','invoice-hot','invoice-cold','invoice-allocation-hot','invoice-allocation-cold','invoice-correction-hot','invoice-correction-cold'
  }
  'reports-hot','reports-cold','overview-hot','overview-cold'
}
if($ModelUpgrade){
  if(-not $Qualification -or $ResumeRun -or $QualificationPhase -or $QualificationRunId -or $ModelScenario -or $Proof -or $MappingFixture -or $VerifySavedRows -or $RefreshPackage){throw 'ModelUpgrade requires only its owned qualification input'}
  if(-not $PlaywrightModule){$PlaywrightModule=Join-Path $PSScriptRoot '../.platform/vibetable/desktop/web-grid/node_modules/playwright-core'}
  $inputFile=(Resolve-Path -LiteralPath $Qualification).Path
  & node (Join-Path $PSScriptRoot '../tests/e2e/qualification.mjs') $inputFile
  if($LASTEXITCODE -ne 0){throw 'Qualification input/source/package validation failed'}
  $qualificationInput=Get-Content -LiteralPath $inputFile -Raw -Encoding utf8|ConvertFrom-Json
  foreach($kind in @('fresh','upgrade')){
    $id=[Guid]::NewGuid().ToString('N')
    & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase $kind -QualificationRunId $id -PlaywrightModule $PlaywrightModule
    if($LASTEXITCODE -ne 0){throw "Qualification $kind failed; keep its owned run $id"}
    & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase "$kind-cold" -ResumeRun $id -PlaywrightModule $PlaywrightModule
    if($LASTEXITCODE -ne 0){throw "Qualification cold reopen failed; keep its owned run $id"}
    if($qualificationInput.profile -eq 'delivery'){
      foreach($deliveryPhase in @('delivery-hot','delivery-cold')){
        & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase $deliveryPhase -ResumeRun $id -PlaywrightModule $PlaywrightModule
        if($LASTEXITCODE -ne 0){throw "Qualification $deliveryPhase failed; keep its owned run $id"}
      }
    }
    if($qualificationInput.profile -eq 'invoice'){
      foreach($invoicePhase in @('invoice-hot','invoice-cold','invoice-allocation-hot','invoice-allocation-cold','invoice-correction-hot','invoice-correction-cold')){
        & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase $invoicePhase -ResumeRun $id -PlaywrightModule $PlaywrightModule
        if($LASTEXITCODE -ne 0){throw "Qualification $invoicePhase failed; keep its owned run $id"}
      }
    }
    if($qualificationInput.profile -eq 'overview'){
      foreach($stage in (Get-OverviewPhases $kind)){
        & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase $stage -ResumeRun $id -PlaywrightModule $PlaywrightModule
        if($LASTEXITCODE -ne 0){throw "Qualification $stage failed; keep its owned run $id"}
      }
    }
    if($qualificationInput.profile -eq 'reports'){
      foreach($reportsPhase in @('reports-hot','reports-cold')){
        & powershell.exe -NoProfile -File $PSCommandPath -Qualification $inputFile -QualificationPhase $reportsPhase -ResumeRun $id -PlaywrightModule $PlaywrightModule
        if($LASTEXITCODE -ne 0){throw "Qualification $reportsPhase failed; keep its owned run $id"}
      }
    }
  }
  exit 0
}
if($QualificationPhase){
  if(-not $Qualification -or $ModelScenario -or $Proof -or $MappingFixture -or $VerifySavedRows -or $RefreshPackage){throw 'Qualification phases are isolated from legacy proof modes'}
  if(($QualificationPhase.EndsWith('-cold') -or $QualificationPhase -in @('planning-hot','delivery-hot','delivery-visual','invoice-hot','invoice-allocation-hot','invoice-correction-hot','invoice-visual','reports-hot','overview-hot')) -ne [bool]$ResumeRun){throw 'Cold and visual qualification must resume their exact owned run; initial qualification must be blank'}
  if($QualificationRunId -and ($ResumeRun -or $QualificationRunId -notmatch '^[a-f0-9]{32}$')){throw 'Invalid qualification seed identity'}
  $Qualification=(Resolve-Path -LiteralPath $Qualification).Path
  $profileName=(Get-Content -LiteralPath $Qualification -Raw -Encoding utf8|ConvertFrom-Json).profile
  if($QualificationPhase.StartsWith('reports-') -and $profileName -notin @('reports','overview')){throw 'Report qualification phase requires a report-capable profile'}
  if($QualificationPhase.StartsWith('overview-') -and $profileName -ne 'overview'){throw 'Overview phase requires the overview profile'}
  & node (Join-Path $PSScriptRoot '../tests/e2e/qualification.mjs') $Qualification
  if($LASTEXITCODE -ne 0){throw 'Qualification input changed or failed validation'}
}elseif($Qualification -or $QualificationRunId){throw 'Qualification input requires ModelUpgrade or an exact qualification phase'}
if($ModelScenario -and ($MappingFixture -or $VerifySavedRows -or $RefreshPackage -or $Proof)){throw 'Choose one isolated model scenario'}
if($ModelScenario -in @('repair','drift') -and $ResumeRun){throw 'Model repair and drift seed require a new blank run'}
if($ModelScenario -eq 'drift-verify' -and -not $ResumeRun){throw 'Offline drift verification requires its exact seeded run'}
if($MappingFixture -and $VerifySavedRows){throw 'Mapping and saved-row verification are distinct scenarios'}
if($VerifySavedRows -and -not $ResumeRun){throw 'VerifySavedRows requires a previous isolated run'}
if($RefreshPackage -and -not $ResumeRun){throw 'RefreshPackage requires a previous isolated run'}
if($Proof -and -not $ResumeRun){throw 'Proof requires a previous isolated run'}
if($Proof -and ($MappingFixture -or $VerifySavedRows)){throw 'Choose one proof scenario'}
if($Proof -eq 'recover' -and $RefreshPackage){throw 'Recover the original request before changing the package revision'}
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$platform=Join-Path $repo '.platform/vibetable'
$pin=(git -C $platform rev-parse HEAD).Trim()
. (Join-Path $repo 'tests/e2e/platform-pin.ps1')
if($pin -ne (Get-FixedPlatformPin $repo)){throw 'Platform pin mismatch'}
if((git -C $platform status --porcelain).Length){throw 'Fixed platform checkout is dirty'}
$exe=(Resolve-Path (Join-Path $platform 'desktop/src/VibeTable.Desktop/bin/Release/net10.0-windows/VibeTable.Desktop.exe')).Path
if(-not $PlaywrightModule){$PlaywrightModule=Join-Path $platform 'desktop/web-grid/node_modules/playwright-core'}
if(-not (Test-Path -LiteralPath $PlaywrightModule)){throw 'Pass an installed Playwright module directory'}
$runId=if($ResumeRun){$ResumeRun}elseif($QualificationRunId){$QualificationRunId}else{[Guid]::NewGuid().ToString('N')}
if($runId -notmatch '^[a-f0-9]{32}$'){throw 'Invalid run ID'}
$run=Join-Path $repo ".ai-flow/runtime/e2e/$runId"
$controls=Join-Path $run 'controls'
$ancestor=$run
while($ancestor -and $ancestor -ne $repo){if((Test-Path -LiteralPath $ancestor) -and ((Get-Item -LiteralPath $ancestor).Attributes -band [IO.FileAttributes]::ReparsePoint)){throw 'Refusing a reparse-point run boundary'};$ancestor=Split-Path $ancestor -Parent}
if($ResumeRun){
  $previous=Get-Content -LiteralPath (Join-Path $run 'owner.json') -Raw -Encoding utf8|ConvertFrom-Json
  if($previous.runRoot -ne $run -or $previous.dataRoot -ne (Join-Path $run 'local-data') -or $previous.exe -ne $exe -or $previous.pin -ne $pin -or $previous.platform -ne $platform){throw 'Resume ownership mismatch'}
  if($ModelScenario -eq 'drift-verify' -and ($previous.phase -notin @('model-drift-seed','model-drift-verify') -or -not (Test-Path -LiteralPath (Join-Path $run 'model-drift-injection.json')))){throw 'No owned formal drift seed/injection to resume'}
  if($QualificationPhase){
    if($profileName -eq 'overview'){
      $kind=if(Test-Path -LiteralPath (Join-Path $run 'qualification-fresh-result.json')){'fresh'}else{'upgrade'}
      $stages=@($kind, "$kind-cold") + @(Get-OverviewPhases $kind)
      $position=[Array]::IndexOf($stages,$QualificationPhase)
      if($position -lt 1){throw 'Unexpected overview qualification stage'}
      $priorStage=$stages[$position-1]
      $priorPhase='qualification-'+$priorStage
      $expected=if($position -le 2){'passed-'+$priorPhase}elseif($priorStage -eq 'delivery-hot'){'passed-delivery-hot-awaiting-cold-recovery'}else{'passed-'+$priorStage}
      if($previous.qualificationFile -ne $Qualification){throw 'Overview qualification input mismatch'}
      $result=Get-Content -LiteralPath (Join-Path $run ($priorPhase+'-result.json')) -Raw -Encoding utf8|ConvertFrom-Json
      if($result.runId -ne $runId -or $result.phase -ne $priorPhase -or $result.status -ne $expected){throw 'Overview predecessor did not pass in the same workspace'}
      if($previous.phase -ne $priorPhase){
        # A failed read-only overview check can reopen the same qualified workspace.
        # A partially executed business scenario must start from a fresh workspace.
        if($QualificationPhase -ne 'overview-hot' -or $previous.phase -ne 'qualification-overview-hot'){throw 'Overview qualification predecessor mismatch'}
        $failedPath=Join-Path $run 'qualification-overview-hot-result.json'
        $failed=Get-Content -LiteralPath $failedPath -Raw -Encoding utf8 | ConvertFrom-Json
        $readChecks='^(同一工作区、期间、项目及包件下两入口共享指标和来源$|AC3 定位可办理业务入口：|AC1·T0[456] )'
        if($failed.runId -ne $runId -or $failed.phase -ne $previous.phase -or $failed.status -ne 'failed' -or $failed.currentCheck -notmatch $readChecks){throw 'Overview retry requires a failed read-only check'}
        if(@($failed.checks | Where-Object {$_.status -ne 'passed' -or $_.name -notmatch $readChecks}).Count){throw 'Overview attempt already entered a business scenario'}
        $started=[DateTimeOffset]::Parse($failed.startedAt).UtcDateTime
        if($started -lt [DateTimeOffset]::Parse($result.finishedAt).UtcDateTime){throw 'Overview failure predates its verified predecessor'}
        if(@(Get-ChildItem -LiteralPath $run -File -Filter 'native-transaction-*' | Where-Object {$_.LastWriteTimeUtc -ge $started}).Count -or (Test-Path -LiteralPath (Join-Path $run 'overview-gac.json')) -or (Test-Path -LiteralPath (Join-Path $run 'overview-seed.json'))){throw 'Cannot repeat an overview attempt with transaction or business evidence'}
        $archive=Join-Path $run ('failed-read-'+[DateTime]::UtcNow.Ticks)
        New-Item -ItemType Directory -Path $archive -ErrorAction Stop | Out-Null
        foreach($name in @('qualification-overview-hot-result.json','qualification-overview-hot-trace.zip','failure.png')){
          $evidence=Join-Path $run $name
          if(Test-Path -LiteralPath $evidence){Copy-Item -LiteralPath $evidence -Destination $archive -ErrorAction Stop}
        }
      }
    } elseif($QualificationPhase -eq 'delivery-visual'){
      # 只读重开只要求原阶段已结束；目标行和无未决请求由真实 UI 检查，不认证业务已通过。
      $visualPrevious=@('qualification-delivery-hot','qualification-delivery-cold','qualification-delivery-visual')
      if($visualPrevious -notcontains $previous.phase -or $previous.qualificationFile -ne $Qualification){throw 'Delivery visual reopen requires an owned delivery-hot/cold/visual run of the same qualification input'}
      $phaseResult=Get-Content -LiteralPath (Join-Path $run ($previous.phase+'-result.json')) -Raw -Encoding utf8|ConvertFrom-Json
      if($phaseResult.runId -ne $runId -or $phaseResult.phase -ne $previous.phase){throw 'Previous qualification phase result must belong to this run and phase'}
      if($phaseResult.status -ne 'failed' -and $phaseResult.status -ne ('passed-'+$previous.phase.Replace('qualification-',''))){throw 'Delivery visual reopen requires a terminal predecessor result'}
    } elseif($QualificationPhase -eq 'invoice-visual'){
      if($previous.phase -notin @('qualification-invoice-correction-cold','qualification-invoice-visual') -or $previous.qualificationFile -ne $Qualification){throw 'Invoice visual requires the completed owned recovery chain and same input'}
      $phaseResult=Get-Content -LiteralPath (Join-Path $run ($previous.phase+'-result.json')) -Raw -Encoding utf8|ConvertFrom-Json
      if($phaseResult.runId -ne $runId -or $phaseResult.phase -ne $previous.phase -or $phaseResult.status -ne ('passed-'+$previous.phase.Replace('qualification-',''))){throw 'Invoice visual predecessor must have passed in the exact owned run'}
    } else {
    $predecessor=switch($QualificationPhase){'reports-hot'{if($previous.phase -eq 'qualification-upgrade-cold'){'upgrade-cold'}else{'fresh-cold'}} 'reports-cold'{'reports-hot'} 'invoice-hot'{if($previous.phase -eq 'qualification-upgrade-cold'){'upgrade-cold'}else{'fresh-cold'}} 'invoice-cold'{'invoice-hot'} 'invoice-allocation-hot'{'invoice-cold'} 'invoice-allocation-cold'{'invoice-allocation-hot'} 'invoice-correction-hot'{'invoice-allocation-cold'} 'invoice-correction-cold'{'invoice-correction-hot'} 'planning-hot'{if($previous.phase -eq 'qualification-upgrade-cold'){'upgrade-cold'}else{'fresh-cold'}} 'planning-cold'{'planning-hot'} 'delivery-hot'{if($previous.phase -eq 'qualification-upgrade-cold'){'upgrade-cold'}else{'fresh-cold'}} 'delivery-cold'{'delivery-hot'} default{$QualificationPhase.Replace('-cold','')}}
    $previousPhase='qualification-'+$predecessor
    $recheck=$QualificationPhase.EndsWith('-cold') -and  $QualificationPhase -ne 'delivery-cold' -and -not $QualificationPhase.StartsWith('invoice-') -and -not $QualificationPhase.StartsWith('reports-') -and $previous.phase -eq ('qualification-'+$QualificationPhase)
    if(($previous.phase -ne $previousPhase -and -not $recheck) -or $previous.qualificationFile -ne $Qualification){throw 'Qualification does not match the owned predecessor and input'}
    $phaseResult=Get-Content -LiteralPath (Join-Path $run ($previousPhase+'-result.json')) -Raw -Encoding utf8|ConvertFrom-Json
    if($phaseResult.runId -ne $runId -or $phaseResult.status -notlike 'passed-*'){throw 'Previous qualification phase must have passed in this run'}
    $expectedPreviousStatus=if($predecessor.StartsWith('invoice-') -or $predecessor.StartsWith('reports-')){'passed-'+$predecessor}else{'passed-'+$previousPhase}
    if(($QualificationPhase.StartsWith('invoice-') -or $QualificationPhase.StartsWith('reports-')) -and ($phaseResult.phase -ne $previousPhase -or $phaseResult.status -ne $expectedPreviousStatus)){throw 'Qualification predecessor phase and exact passed status must match'}
    }
  }
  if(Get-Process -Id $previous.pid -ErrorAction SilentlyContinue){throw 'Previous PID still exists; refusing resume'}
  $previousOwnerFile=Join-Path $run "owner-previous-$([DateTime]::UtcNow.Ticks).json"
  Copy-Item -LiteralPath (Join-Path $run 'owner.json') -Destination $previousOwnerFile
}else{
  if(Test-Path -LiteralPath $run){throw 'Run directory must be new'}
  New-Item -ItemType Directory -Path $controls -Force | Out-Null
  if(-not $QualificationPhase){
    # The mapping and receipt scenarios exercise the released model-v1 contract from Task 3.
    $legacyArchive=Join-Path $run 'task3-source.zip'
    $baseline = & node --input-type=module -e "import {pathToFileURL} from 'node:url'; const mod = await import(pathToFileURL(process.argv[1])); console.log(JSON.stringify(mod.historicalSource('0.2.0')))" (Join-Path $repo 'tests/helpers/baselines.mjs')
    if($LASTEXITCODE -ne 0){throw 'Missing or invalid 0.2.0 source. Check PMVT_LEGACY_CONFIG.'}
    $legacy = $baseline | ConvertFrom-Json
    & git -C $legacy.repo archive --format=zip "--output=$legacyArchive" ($legacy.commit + ':plugin')
    if($LASTEXITCODE -ne 0){throw 'Could not export the committed Task 3 plugin source'}
    $legacySource=Join-Path $run 'task3-source'
    Expand-Archive -LiteralPath $legacyArchive -DestinationPath $legacySource
    & node (Join-Path $repo 'scripts/vt.mjs') build $legacySource
    if($LASTEXITCODE -ne 0){throw 'Task 3 plugin build failed'}
    & node (Join-Path $repo 'scripts/vt.mjs') pack $legacySource --output (Join-Path $run 'task3.vtplugin')
    if($LASTEXITCODE -ne 0){throw 'Task 3 plugin pack failed'}
  }
  if(-not $ModelScenario -and -not $QualificationPhase){
    # Same source/model, version-only baseline: package compatibility, not schema migration.
    $baseline=Join-Path $run 'baseline-source'
    Copy-Item -LiteralPath $legacySource -Destination $baseline -Recurse
    $baselineManifest=Join-Path $baseline 'manifest.json'
    $source=[IO.File]::ReadAllText($baselineManifest)
    if($source -notmatch '"version": "0.2.0"'){throw 'Expected final package version 0.2.0'}
    [IO.File]::WriteAllText($baselineManifest,$source.Replace('"version": "0.2.0"','"version": "0.1.0"'))
    & node (Join-Path $repo 'scripts/vt.mjs') build $baseline
    if($LASTEXITCODE -ne 0){throw 'Baseline build failed'}
    & node (Join-Path $repo 'scripts/vt.mjs') pack $baseline --output (Join-Path $run 'baseline.vtplugin')
    if($LASTEXITCODE -ne 0){throw 'Baseline pack failed'}
    if($MappingFixture){
      $fixture=Get-Content -LiteralPath (Join-Path $legacySource 'manifest.json') -Raw -Encoding utf8|ConvertFrom-Json
      $fixture.pluginId='pmvt.qa-mapping-fixture'
      $fixture.displayName.'zh-CN'='QA映射种子'
      # Mixed fixture: 181 unique-name suggestions and only three explicit manual targets.
      ($fixture.permissions.model.entities|Where-Object key -eq 'packages').label='QA人工包件表'
      (($fixture.permissions.model.entities|Where-Object key -eq 'packages').fields|Where-Object key -eq 'code').label='QA人工包件编号'
      (($fixture.permissions.model.entities|Where-Object key -eq 'materials').fields|Where-Object key -eq 'name').label='QA人工物料名称'
      $fixtureJson=$fixture|ConvertTo-Json -Depth 100
      [IO.File]::WriteAllText($baselineManifest,$fixtureJson)
      & node (Join-Path $repo 'scripts/vt.mjs') build $baseline
      if($LASTEXITCODE -ne 0){throw 'Mapping seed build failed'}
      & node (Join-Path $repo 'scripts/vt.mjs') pack $baseline --output (Join-Path $run 'mapping-seed.vtplugin')
      if($LASTEXITCODE -ne 0){throw 'Mapping seed pack failed'}
    }
  }
}
foreach($stale in @('vibetable-readiness.json','controls/host-normal-close.request')){ $target=Join-Path $run $stale;if(Test-Path -LiteralPath $target){Remove-Item -LiteralPath $target} }
if($Port -eq 0){$listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0);$listener.Start();$Port=$listener.LocalEndpoint.Port;$listener.Stop()}
$prior=$env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$priorPython=$env:VIBETABLE_PYTHON
$env:VIBETABLE_PYTHON=(Resolve-Path (Join-Path $platform '.venv/Scripts/python.exe')).Path
$env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=$Port"
$process=$null
try {
  $reportDialogs = $QualificationPhase -in @('reports-hot','reports-cold')
  $hostArgs = @('--test-mode','--readiness-dir',('"'+$run+'"'))
  # 报表阶段沿用已安装的合成工作区，通过产品的真实文件选择器保存。
  if(-not $reportDialogs){$hostArgs += @('--e2e-controls-dir',('"'+$controls+'"'))}
  $process=Start-Process -FilePath $exe -ArgumentList $hostArgs -WorkingDirectory $platform -PassThru -WindowStyle Hidden -RedirectStandardOutput (Join-Path $run 'stdout.log') -RedirectStandardError (Join-Path $run 'stderr.log')
  $owner=[ordered]@{runId=$runId;pid=$process.Id;startedAtUtc=$process.StartTime.ToUniversalTime().ToString('O');exe=$exe;platform=$platform;pin=$pin;runRoot=$run;controls=$controls;dataRoot=(Join-Path $run 'local-data');port=$Port;resumed=[bool]$ResumeRun;suggestionHoldSeconds=130;refreshPackage=[bool]$RefreshPackage;qualificationFile=$Qualification;phase=$(if($QualificationPhase){'qualification-'+$QualificationPhase}elseif($ModelScenario){if($ModelScenario -eq 'drift'){'model-drift-seed'}elseif($ModelScenario -eq 'drift-verify'){'model-drift-verify'}else{'model-repair'}}elseif($Proof){'proof-'+$Proof}elseif($MappingFixture){'mapping'}elseif($VerifySavedRows){'verify-preserved'}elseif($ResumeRun){'reopen'}else{'main'})}
  $ownerFile=Join-Path $run 'owner.json'
  $owner | ConvertTo-Json | Set-Content -LiteralPath $ownerFile -Encoding utf8
  Write-Output "E2E evidence: $run"
  & node (Join-Path $repo 'tests/e2e/run.mjs') $ownerFile ([IO.Path]::GetFullPath($PlaywrightModule))
  $result=$LASTEXITCODE
} finally {
  $env:VIBETABLE_WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=$prior
  $env:VIBETABLE_PYTHON=$priorPython
  if($process -and -not $process.HasExited){
    # The same guard used before native input must pass before normal shutdown.
    & powershell.exe -NoProfile -File (Join-Path $repo 'tests/e2e/native.ps1') -OwnerFile $ownerFile -Action verify
    if($LASTEXITCODE -ne 0){throw 'Ownership changed; refusing even the close control'}
    if($reportDialogs){
      if(-not $process.CloseMainWindow()){throw 'Owned report Host did not accept normal window close'}
    }else{[IO.File]::WriteAllText((Join-Path $controls 'host-normal-close.request'),'')}
    if(-not $process.WaitForExit(30000)){throw "Owned Host did not close normally; retained evidence at $run"}
  }
  if($QualificationPhase -eq 'delivery-visual' -and $process -and $process.HasExited){
    $currentOwner=Get-Content -LiteralPath $ownerFile -Raw -Encoding utf8|ConvertFrom-Json
    if($currentOwner.pid -ne $owner.pid -or $currentOwner.startedAtUtc -ne $owner.startedAtUtc){throw 'Visual ownership changed; refusing metadata restoration'}
    Copy-Item -LiteralPath $ownerFile -Destination (Join-Path $run "owner-visual-$([DateTime]::UtcNow.Ticks).json")
    Copy-Item -LiteralPath $previousOwnerFile -Destination $ownerFile
  }
  if($QualificationPhase -eq 'invoice-visual' -and $process -and $process.HasExited){
    $currentOwner=Get-Content -LiteralPath $ownerFile -Raw -Encoding utf8|ConvertFrom-Json
    if($currentOwner.pid -ne $owner.pid -or $currentOwner.startedAtUtc -ne $owner.startedAtUtc){throw 'Invoice visual ownership changed; preserve metadata'}
    Copy-Item -LiteralPath $ownerFile -Destination (Join-Path $run "owner-invoice-visual-$([DateTime]::UtcNow.Ticks).json")
    Copy-Item -LiteralPath $previousOwnerFile -Destination $ownerFile
  }
}
if($ModelScenario -eq 'drift' -and $result -eq 0){
  $seed=Get-Content -LiteralPath (Join-Path $run 'model-drift-seed.json') -Raw -Encoding utf8|ConvertFrom-Json
  if($owner.runRoot -ne $run -or $owner.pin -ne $pin -or $owner.platform -ne $platform -or $seed.runId -ne $runId -or $seed.pin -ne $pin -or $seed.pluginId -ne 'pmvt.project-manager'){throw 'Offline seed ownership changed'}
  if(Get-Process -Id $owner.pid -ErrorAction SilentlyContinue){throw 'Seed Host must have exited before injection'}
  $remaining=@(Get-CimInstance Win32_Process|Where-Object {$_.CommandLine -and $_.CommandLine.Contains($run)})
  if($remaining.Count){throw 'A run-owned process remains; offline injection forbidden'}
  $workspace=[IO.Path]::GetFullPath($seed.workspaceRoot)
  if(-not $workspace.StartsWith(([IO.Path]::GetFullPath($owner.dataRoot)+[IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase)){throw 'Workspace escaped this run'}
  $ancestor=$workspace
  while($ancestor -and $ancestor -ne $repo){if((Get-Item -LiteralPath $ancestor).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Reparse boundary refused'};$ancestor=Split-Path $ancestor -Parent}
  if($ancestor -ne $repo){throw 'Not this checkout workspace'}
  @{status='passed';runId=$runId;pin=$pin;pid=$owner.pid;startedAtUtc=$owner.startedAtUtc;hostExited=$true;remainingRunProcesses=0;approvedRoot=$run;workspaceRoot=$workspace;workspaceId=$seed.workspaceId;checkedAtUtc=[DateTime]::UtcNow.ToString('O')}|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $run 'model-drift-exited-lifecycle.json') -Encoding utf8
  & (Join-Path $platform '.venv/Scripts/python.exe') (Join-Path $repo 'tests/e2e/offline-model-hidden.py') --repo $repo --run-id $runId
  if($LASTEXITCODE -ne 0){throw 'Offline input rejected: preserve evidence; no integrity bypass or second mutation'}
  & powershell.exe -NoProfile -File $PSCommandPath -PlaywrightModule $PlaywrightModule -ResumeRun $runId -ModelScenario drift-verify
  $result=$LASTEXITCODE
}
exit $result
