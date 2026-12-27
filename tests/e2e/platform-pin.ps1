function Get-FixedPlatformPin([string]$Repo) {
  $pins=@()
  foreach($name in @('fetch-platform.mjs','vt.mjs')){
    $text=[IO.File]::ReadAllText((Join-Path $Repo "scripts/$name"))
    $matches=[regex]::Matches($text,'(?m)^const PINNED_SHA = "([a-f0-9]{40})";\r?$')
    if($matches.Count -ne 1){throw 'Expected exactly one concrete committed-source platform pin'}
    $pins+=$matches[0].Groups[1].Value
  }
  if($pins[0] -ne $pins[1]){throw 'SDK/CLI fixed pins differ'}
  return $pins[0]
}
