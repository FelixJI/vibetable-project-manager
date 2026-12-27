param([Parameter(Mandatory=$true)][string]$Source,[Parameter(Mandatory=$true)][string]$Archive)
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.IO.Compression.FileSystem
$sourceRoot=[IO.Path]::GetFullPath($Source)
$archiveFile=[IO.Path]::GetFullPath($Archive)
$zip=[IO.Compression.ZipFile]::OpenRead($archiveFile)
try {
  $names=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
  $manifest=$null
  foreach($entry in $zip.Entries){
    $name=$entry.FullName
    if($name.Contains('\') -or $name.StartsWith('/') -or $name -match '(^|/)\.\.(/|$)' -or -not $names.Add($name)){throw 'Unsafe or duplicate package entry'}
    if($name.EndsWith('/')){continue}
    if($name -eq 'integrity.json'){if($entry.Length -gt 1048576){throw 'Unbounded package integrity metadata'};continue}
    if((($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000){throw 'Symlink package member forbidden'}
    $target=[IO.Path]::GetFullPath((Join-Path $sourceRoot $name))
    if(-not $target.StartsWith($sourceRoot+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'Archive escaped prepared source'}
    $ancestor=$target
    while($ancestor -ne $sourceRoot){
      if((Get-Item -LiteralPath $ancestor).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Prepared source contains reparse points'}
      $ancestor=Split-Path $ancestor -Parent
    }
    $stream=$entry.Open();$memory=[IO.MemoryStream]::new()
    try {$stream.CopyTo($memory);$bytes=$memory.ToArray()} finally {$stream.Dispose();$memory.Dispose()}
    if([Convert]::ToBase64String($bytes) -cne [Convert]::ToBase64String([IO.File]::ReadAllBytes($target))){throw "Prepared package asset differs from its source: $name"}
    if($name -eq 'manifest.json'){$manifest=[Text.Encoding]::UTF8.GetString($bytes)|ConvertFrom-Json}
  }
  if(-not $manifest -or -not $names.Contains('integrity.json')){throw 'Package lacks manifest or fixed packer integrity metadata'}
  @{manifest=$manifest;entries=@($names|Sort-Object)}|ConvertTo-Json -Depth 100 -Compress
} finally {$zip.Dispose()}
