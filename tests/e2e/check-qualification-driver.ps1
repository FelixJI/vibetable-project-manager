param()
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
foreach($name in @('scripts/run-e2e.ps1','tests/e2e/native.ps1','tests/e2e/platform-pin.ps1','tests/e2e/qualification-model-plan.ps1','tests/e2e/inspect-qualification-package.ps1')){
  $tokens=$null;$parseErrors=$null
  [Management.Automation.Language.Parser]::ParseFile((Join-Path $repo $name),[ref]$tokens,[ref]$parseErrors)|Out-Null
  if($parseErrors.Count){throw "PowerShell parse failed: $name"}
}
. (Join-Path $PSScriptRoot 'platform-pin.ps1')
$pin=Get-FixedPlatformPin $repo
if($pin -notmatch '^[a-f0-9]{40}$'){throw 'Expected a concrete consistent pin'}
. (Join-Path $PSScriptRoot 'qualification-model-plan.ps1')
$model=(Get-Content -LiteralPath (Join-Path $repo 'plugin/manifest.json') -Raw -Encoding utf8|ConvertFrom-Json).permissions.model
$expected=@{kind='model';pluginId='pmvt.project-manager';exactModel=$true;model=$model;previousBindings=@{}}
$lines=@()
foreach($entity in $model.entities){
  $fields=@{}
  $lines+="$($entity.label) → tbl_$($entity.key)"
  $names=@($entity.operations|ForEach-Object {switch($_){'read'{'读取'}'query'{'查询'}'create'{'新增记录'}'update'{'修改记录'}'delete'{'删除记录'}}})
  $lines+='允许操作：'+($names -join '、')
  foreach($field in $entity.fields){
    $type=[string]$field.type
    if($field.precision){$type+=if($field.precision -eq 'integer'){'（整数）'}else{'（64 位浮点）'}}
    if($field.type -eq 'file'){$type+='（签发归档，限 1 份，最多 33554432 字节，application/vnd.openxmlformats-officedocument.spreadsheetml.sheet）'}
    if($field.relation){$type+=" → $($field.relation.entity).$($field.relation.field)（$($field.relation.cardinality)）"}
    $fields[$field.key]="fld_$($entity.key)_$($field.key)"
    $lines+="  $($field.label) · $type → $($fields[$field.key])"
  }
  $expected.previousBindings[$entity.key]=@{tableId="tbl_$($entity.key)";fields=$fields}
}
$actual=Get-QualificationModelPlan $expected $lines
if($actual.bindings.Count -ne $model.entities.Count){throw 'Not all real declared tables were parsed'}
function Must-Reject([scriptblock]$Action){
  try {& $Action|Out-Null}catch{return}
  throw 'Malformed qualification unexpectedly accepted'
}
$wrong=$lines.Clone();$wrong[0]=$wrong[0].Replace('tbl_parties','tbl_replacement')
Must-Reject {Get-QualificationModelPlan $expected $wrong}
$wrong=$lines.Clone();$wrong[2]=$wrong[2].Replace(' · text',' · number')
Must-Reject {Get-QualificationModelPlan $expected $wrong}
Must-Reject {Get-QualificationModelPlan $expected ($lines|Where-Object {$_ -notmatch 'fld_projects_owner$'})}
$wrong=$lines+@($lines[2])
Must-Reject {Get-QualificationModelPlan $expected $wrong}
Write-Output 'Passed: script parse, concrete matching pins, full native table/field/type/relation/operation plan, canonical mismatch and missing/duplicate-field rejection'

$phaseParameter=(Get-Command (Join-Path $repo 'scripts/run-e2e.ps1')).Parameters['QualificationPhase']
$allowed=@(($phaseParameter.Attributes|Where-Object {$_ -is [Management.Automation.ValidateSetAttribute]}).ValidValues)
foreach($phase in @('fresh','fresh-cold','upgrade','upgrade-cold','planning-hot','planning-cold','delivery-hot','delivery-cold','delivery-visual')){if($allowed -notcontains $phase){throw "Missing qualification phase: $phase"}}
Must-Reject {& (Join-Path $repo 'scripts/run-e2e.ps1') -QualificationPhase delivery-hot}
Must-Reject {& (Join-Path $repo 'scripts/run-e2e.ps1') -QualificationPhase delivery-cold}
Must-Reject {& (Join-Path $repo 'scripts/run-e2e.ps1') -QualificationPhase delivery-visual}
Write-Output 'Passed: legacy/delivery phase entry points and missing-owned-input rejection before any Host launch'
$tokens=$null;$parseErrors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $repo 'scripts/run-e2e.ps1'),[ref]$tokens,[ref]$parseErrors)
$gate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq "`$QualificationPhase -eq 'delivery-visual'"},$true)
if(-not $gate){throw 'Missing real visual phase guard'}
$guard=[scriptblock]::Create($gate.Extent.Text)
$run=Join-Path $repo '.ai-flow/runtime/qualification-driver-guards'
New-Item -ItemType Directory -Path $run -Force|Out-Null
$Qualification='owned-input.json';$runId='fixture-run';$QualificationPhase='delivery-visual'
$previous=@{phase='qualification-delivery-hot';qualificationFile=$Qualification}
$phaseResult=@{runId=$runId;phase=$previous.phase;status='failed';checks=@()}
function Save-GuardFixture { $phaseResult|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $run ($previous.phase+'-result.json')) -Encoding utf8 }
Save-GuardFixture
& $guard
$phaseResult.status='running';Save-GuardFixture
Must-Reject {& $guard}
$phaseResult.status='passed-delivery-cold';Save-GuardFixture
Must-Reject {& $guard}
$phaseResult.status='passed-delivery-hot';Save-GuardFixture
& $guard
$phaseResult.runId='another-run';Save-GuardFixture
Must-Reject {& $guard}
$phaseResult.runId=$runId;$phaseResult.phase='qualification-delivery-cold';Save-GuardFixture
Must-Reject {& $guard}
$phaseResult.phase=$previous.phase;Save-GuardFixture
$previous.qualificationFile='another-input.json'
Must-Reject {& $guard}
$previous.qualificationFile=$Qualification;$previous.phase='qualification-planning-hot'
Must-Reject {& $guard}
$previous.phase='qualification-delivery-hot';$phaseResult.status='failed';Save-GuardFixture
$QualificationPhase='delivery-cold'
Must-Reject {& $guard}
Write-Output 'Passed: real phase guard accepts terminal owned visual reads, rejects running/wrong run/phase/input, and preserves failed-hot cold rejection'
$restore=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq "`$QualificationPhase -eq 'delivery-visual' -and `$process -and `$process.HasExited"},$true)
if(-not $restore){throw 'Missing visual ownership restoration guard'}
$restoreOwner=[scriptblock]::Create($restore.Extent.Text)
$QualificationPhase='delivery-visual';$ownerFile=Join-Path $run 'owner.json';$previousOwnerFile=Join-Path $run 'owner-before.json'
$owner=@{pid=2;startedAtUtc='visual-owner';phase='qualification-delivery-visual'}
$originalOwner=@{pid=1;startedAtUtc='hot-owner';phase='qualification-delivery-hot'}
$originalOwner|ConvertTo-Json|Set-Content -LiteralPath $previousOwnerFile -Encoding utf8
$owner|ConvertTo-Json|Set-Content -LiteralPath $ownerFile -Encoding utf8
$process=@{HasExited=$false}
& $restoreOwner
if((Get-Content -LiteralPath $ownerFile -Raw|ConvertFrom-Json).pid -ne 2){throw 'Live visual owner was overwritten'}
$process.HasExited=$true
& $restoreOwner
$restored=Get-Content -LiteralPath $ownerFile -Raw|ConvertFrom-Json
if($restored.pid -ne 1 -or $restored.phase -ne 'qualification-delivery-hot'){throw 'Exited visual did not return the hot owner'}
$changed=@{pid=3;startedAtUtc='another-owner'}
$changed|ConvertTo-Json|Set-Content -LiteralPath $ownerFile -Encoding utf8
Must-Reject {& $restoreOwner}
if((Get-Content -LiteralPath $ownerFile -Raw|ConvertFrom-Json).pid -ne 3){throw 'Changed owner was overwritten'}
Write-Output 'Passed: visual owner returns only after exit; live or changed ownership preserves the current metadata'
