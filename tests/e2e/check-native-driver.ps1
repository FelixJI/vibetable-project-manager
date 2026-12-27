param()
$ErrorActionPreference='Stop'
$sourceFile=Join-Path $PSScriptRoot 'native.ps1'
$tokens=$null;$parseErrors=$null
$ast=[Management.Automation.Language.Parser]::ParseFile($sourceFile,[ref]$tokens,[ref]$parseErrors)
if($parseErrors.Count){throw 'Native driver does not parse'}
# The real failure came from a foreach overwriting the action's final button ID.
$assignments=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.AssignmentStatementAst] -and $node.Left -is [Management.Automation.Language.VariableExpressionAst] -and $node.Left.VariablePath.UserPath -eq 'buttonId'},$true))
if($assignments.Count -ne 1){throw 'Final native button ID must be assigned exactly once'}
$shadowing=@($ast.FindAll({param($node) $node -is [Management.Automation.Language.ForEachStatementAst] -and $node.Variable.VariablePath.UserPath -eq 'buttonId'},$true))
if($shadowing.Count){throw 'Mapping iteration overwrites the final button identity'}
foreach($Action in @('model-suggestion-preview','model-repair-preview')){
  $resolve=[scriptblock]::Create($assignments[0].Extent.Text+'; $buttonId')
  if((& $resolve) -ne 'plugin-model-preview'){throw 'Mapping/repair action resolves a non-preview button'}
}
$source=[IO.File]::ReadAllText($sourceFile)
if(-not $source.Contains('$buttons[0].Current.ControlType -ne [Windows.Automation.ControlType]::Button')){throw 'Final UIA action must reject non-button controls'}
Write-Output 'Native button regression passed: mapping/repair resolve plugin-model-preview; loop cannot shadow ID; non-button guard present'
