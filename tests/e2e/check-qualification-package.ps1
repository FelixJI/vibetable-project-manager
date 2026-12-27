param()
$ErrorActionPreference='Stop'
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$testRoot=Join-Path ([IO.Path]::GetTempPath()) ('pmvt-qualification-'+[Guid]::NewGuid().ToString('N'))
$source=Join-Path $testRoot 'source'
New-Item -ItemType Directory -Path $source -Force|Out-Null
$archive=Join-Path $testRoot 'case.vtplugin'
$manifest='{"pluginId":"pmvt.project-manager","version":"0.2.0","actions":[{"presentation":"application","entry":"index.html"}]}'
[IO.File]::WriteAllText((Join-Path $source 'manifest.json'),$manifest)
[IO.File]::WriteAllText((Join-Path $source 'index.html'),'<h1>synthetic asset</h1>')
function Make-Archive([string]$Fault){
  if(Test-Path -LiteralPath $archive){Remove-Item -LiteralPath $archive}
  $zip=[IO.Compression.ZipFile]::Open($archive,[IO.Compression.ZipArchiveMode]::Create)
  try {
    foreach($pair in @(@('manifest.json',$manifest),@('index.html','<h1>synthetic asset</h1>'),@('integrity.json','{"generated":"fixed packer; Host must inspect"}'))){
      $name=$pair[0];$text=$pair[1]
      if($Fault -eq 'asset' -and $name -eq 'index.html'){$text='changed package entry'}
      if($Fault -eq 'traversal' -and $name -eq 'index.html'){$name='../index.html'}
      $entry=$zip.CreateEntry($name);$writer=[IO.StreamWriter]::new($entry.Open(),[Text.UTF8Encoding]::new($false))
      try {$writer.Write($text)}finally{$writer.Dispose()}
    }
    if($Fault -eq 'duplicate'){$entry=$zip.CreateEntry('manifest.json');$entry.Open().Dispose()}
  }finally{$zip.Dispose()}
}
try {
  Make-Archive ''
  $value=& (Join-Path $PSScriptRoot 'inspect-qualification-package.ps1') -Source $source -Archive $archive|ConvertFrom-Json
  if($value.manifest.pluginId -ne 'pmvt.project-manager' -or $value.entries.Count -ne 3){throw 'Valid prepared package did not retain exact assets'}
  foreach($fault in @('asset','traversal','duplicate')){
    Make-Archive $fault
    $rejected=$false
    try {& (Join-Path $PSScriptRoot 'inspect-qualification-package.ps1') -Source $source -Archive $archive|Out-Null}catch{$rejected=$true}
    if(-not $rejected){throw "Unsafe package accepted: $fault"}
  }
  Write-Output 'Passed: prepared package/source asset equality, generated integrity metadata delegation, mutated entry, traversal and duplicate rejection'
}finally{
  # Only this exact fresh test's named files; no recursive or computed broad cleanup.
  foreach($file in @($archive,(Join-Path $source 'manifest.json'),(Join-Path $source 'index.html'))){if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}}
  Remove-Item -LiteralPath $source
  Remove-Item -LiteralPath $testRoot
}
