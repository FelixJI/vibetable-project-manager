param()
$ErrorActionPreference='Stop'
$repo=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$tokens=$null;$errors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile((Join-Path $repo 'scripts/run-e2e.ps1'),[ref]$tokens,[ref]$errors)
if($errors.Count){throw 'run-e2e PowerShell parse failed'}
$parameter=(Get-Command (Join-Path $repo 'scripts/run-e2e.ps1')).Parameters['QualificationPhase']
$allowed=@(($parameter.Attributes|Where-Object {$_ -is [Management.Automation.ValidateSetAttribute]}).ValidValues)
$phases=@('invoice-hot','invoice-cold','invoice-allocation-hot','invoice-allocation-cold','invoice-correction-hot','invoice-correction-cold','invoice-visual')
foreach($phase in $phases){if($allowed -notcontains $phase){throw "Missing invoice phase: $phase"}}
$predecessorAst=$ast.Find({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left.Extent.Text -eq '$predecessor'},$true)
if(-not $predecessorAst){throw 'Missing real predecessor expression'}
$setPredecessor=[scriptblock]::Create($predecessorAst.Extent.Text)
foreach($initial in @('fresh-cold','upgrade-cold')){
  $previous=@{phase='qualification-'+$initial}
  foreach($phase in $phases|Where-Object {$_ -ne 'invoice-visual'}){
    $QualificationPhase=$phase
    . $setPredecessor
    if('qualification-'+$predecessor -ne $previous.phase){throw "Wrong predecessor for $phase"}
    $previous.phase='qualification-'+$phase
  }
}
function Must-Reject([scriptblock]$action){try{& $action|Out-Null}catch{return};throw 'Malformed invoice ownership was accepted'}
foreach($phase in $phases){Must-Reject {& (Join-Path $repo 'scripts/run-e2e.ps1') -QualificationPhase $phase}}
# Exercise the actual resume guard with in-memory result JSON, without launching or writing a Host fixture.
$gate=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq "`$QualificationPhase -eq 'delivery-visual'"},$true)
$guard=[scriptblock]::Create($gate.Extent.Text)
$Qualification='owned-input';$runId='owned-run';$run='unused-fixture-path'
function Get-Content {param($LiteralPath,[switch]$Raw,$Encoding) return ($script:fixture|ConvertTo-Json)}
foreach($initial in @('fresh-cold','upgrade-cold')){
  $previous=@{phase='qualification-'+$initial;qualificationFile=$Qualification}
  foreach($phase in $phases){
    $QualificationPhase=$phase
    $script:fixture=@{runId=$runId;phase=$previous.phase;status=$(if($previous.phase.StartsWith('qualification-invoice-')){'passed-'+$previous.phase.Replace('qualification-','')}else{'passed-'+$previous.phase})}
    . $guard
    $script:fixture.runId='wrong';Must-Reject {. $guard};$script:fixture.runId=$runId
    $script:fixture.status='failed';Must-Reject {. $guard}
    $script:fixture.status='passed-another-phase';Must-Reject {. $guard}
    $script:fixture.status=if($previous.phase.StartsWith('qualification-invoice-')){'passed-'+$previous.phase.Replace('qualification-','')}else{'passed-'+$previous.phase}
    $previous.qualificationFile='wrong';Must-Reject {. $guard};$previous.qualificationFile=$Qualification
    $previous.phase='qualification-'+$phase
  }
}
Write-Output 'Passed: invoice phases, exact owned predecessor/result/input, fail-closed failure/wrong-run/wrong-phase checks; no Host launched'
# Invoice visual returns the original owner only after its exact process has exited.
$restore=$ast.Find({param($node) $node -is [Management.Automation.Language.IfStatementAst] -and $node.Clauses[0].Item1.Extent.Text -eq "`$QualificationPhase -eq 'invoice-visual' -and `$process -and `$process.HasExited"},$true)
if(-not $restore){throw 'Missing invoice visual ownership restoration'}
$restoreOwner=[scriptblock]::Create($restore.Extent.Text)
$QualificationPhase='invoice-visual';$owner=@{pid=2;startedAtUtc='visual'};$ownerFile='owner';$previousOwnerFile='original-owner'
$script:fixture=@{pid=2;startedAtUtc='visual'};$script:copies=@()
function Copy-Item {param($LiteralPath,$Destination) $script:copies+=@{source=$LiteralPath;target=$Destination}}
$process=@{HasExited=$false};. $restoreOwner
if($script:copies.Count){throw 'Live invoice visual owner was overwritten'}
$process.HasExited=$true;. $restoreOwner
if($script:copies.Count -ne 2 -or $script:copies[1].source -ne $previousOwnerFile -or $script:copies[1].target -ne $ownerFile){throw 'Original invoice owner did not return after exit'}
$script:fixture.pid=3;Must-Reject {. $restoreOwner}
if($script:copies.Count -ne 2){throw 'Changed invoice owner was overwritten'}
Write-Output 'Passed: invoice visual metadata restoration requires the same exited owner; no files written'
