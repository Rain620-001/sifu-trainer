<#
  Builds the ready-to-run Sifu Trainer package from source.

  Output:
    build\Sifu Trainer\        the portable trainer folder (run "Sifu Trainer.vbs")
    dist\SifuTrainer.zip       the same folder zipped, ready to share

  What it does:
    1. Downloads the official Python embeddable package (python.org) and the
       Frida wheel (pypi.org), and checks their SHA-256 hashes.
    2. Lays them out as  runtime\  (python.exe + DLLs\ + frida\).
    3. Copies the trainer source from src\ into place and zips the result.

  Usage (PowerShell, from this folder):
    powershell -ExecutionPolicy Bypass -File .\build.ps1
  or double-click build.cmd.
#>
param(
    [string]$PythonVersion = '3.13.14',
    [string]$PythonSha256  = '90b4e5b9898b72d744650524bff92377c367f44bd5fbd09e3148656c080ad907',
    [string]$FridaVersion  = '17.16.4',
    [string]$FridaSha256   = '1afbc4dc22e36a863ffd97bc1d3e28ba0c8a58d634cabb4a3498a82efbf3b8fe'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is very slow with the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$root    = $PSScriptRoot
$src     = Join-Path $root 'src'
$cache   = Join-Path $root 'build\cache'
$out     = Join-Path $root 'build\Sifu Trainer'
$runtime = Join-Path $out 'runtime'
$dist    = Join-Path $root 'dist'

function Get-Checked([string]$url, [string]$file, [string]$sha256) {
    if (-not (Test-Path $file)) {
        Write-Host "Downloading $url"
        Invoke-WebRequest -Uri $url -OutFile "$file.part" -UseBasicParsing
        Move-Item "$file.part" $file -Force
    }
    $actual = (Get-FileHash $file -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $sha256.ToLowerInvariant()) {
        Remove-Item $file -Force
        throw "SHA-256 mismatch for $file`n  expected $sha256`n  got      $actual"
    }
    Write-Host "OK  $(Split-Path $file -Leaf)"
}

# ---- clean output ----------------------------------------------------------
New-Item -ItemType Directory -Force $cache | Out-Null
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
New-Item -ItemType Directory -Force $runtime | Out-Null

# ---- 1. Python embeddable --------------------------------------------------
$pyZip = Join-Path $cache "python-$PythonVersion-embed-amd64.zip"
Get-Checked "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-embed-amd64.zip" $pyZip $PythonSha256
Expand-Archive $pyZip -DestinationPath $runtime -Force

# keep the runtime folder tidy: extension modules and their DLLs go in runtime\DLLs
$core = @('python3.dll', "python$($PythonVersion.Split('.')[0..1] -join '').dll", 'vcruntime140.dll', 'vcruntime140_1.dll')
$dlls = Join-Path $runtime 'DLLs'
New-Item -ItemType Directory -Force $dlls | Out-Null
Get-ChildItem $runtime -File | Where-Object {
    $_.Extension -eq '.pyd' -or ($_.Extension -eq '.dll' -and $core -notcontains $_.Name)
} | Move-Item -Destination $dlls
Remove-Item (Join-Path $runtime 'pythonw.exe'), (Join-Path $runtime 'python.cat') -ErrorAction SilentlyContinue
$tag = $PythonVersion.Split('.')[0..1] -join ''
Set-Content -Path (Join-Path $runtime "python$tag._pth") -Value "python$tag.zip`r`nDLLs`r`n." -Encoding ASCII -NoNewline

# ---- 2. Frida ---------------------------------------------------------------
$whl = Join-Path $cache "frida-$FridaVersion-cp37-abi3-win_amd64.whl"
if (-not (Test-Path $whl)) {
    $info = Invoke-RestMethod "https://pypi.org/pypi/frida/$FridaVersion/json"
    $url = ($info.urls | Where-Object { $_.filename -eq (Split-Path $whl -Leaf) }).url
    if (-not $url) { throw "Frida $FridaVersion has no win_amd64 wheel on PyPI" }
} else { $url = '' }
Get-Checked $url $whl $FridaSha256
$whlDir = Join-Path $cache "frida-$FridaVersion"
if (Test-Path $whlDir) { Remove-Item $whlDir -Recurse -Force }
Copy-Item $whl "$whlDir.zip" -Force          # Expand-Archive only accepts .zip
Expand-Archive "$whlDir.zip" -DestinationPath $whlDir -Force
Remove-Item "$whlDir.zip"
Copy-Item (Join-Path $whlDir 'frida') (Join-Path $runtime 'frida') -Recurse
New-Item -ItemType Directory -Force (Join-Path $runtime 'licenses') | Out-Null
Copy-Item (Join-Path $whlDir "frida-$FridaVersion.dist-info\METADATA") (Join-Path $runtime 'licenses\METADATA')

# ---- 3. Trainer source -------------------------------------------------------
foreach ($f in 'sifu_lite.py', 'trainer_host.py', 'defense_agent.js') {
    Copy-Item (Join-Path $src $f) $runtime
}
Copy-Item (Join-Path $src 'Sifu Trainer.vbs') $out
Copy-Item (Join-Path $src 'README.txt') $out

# quick self-check: the bundled Python can load Frida and parse the trainer
& (Join-Path $runtime 'python.exe') -I -c "import frida, ast; ast.parse(open(r'$runtime\sifu_lite.py', encoding='utf-8').read()); ast.parse(open(r'$runtime\trainer_host.py', encoding='utf-8').read()); print('Self-check OK: frida', frida.__version__)"
if ($LASTEXITCODE -ne 0) { throw 'Self-check failed' }

# ---- 4. Zip -------------------------------------------------------------------
New-Item -ItemType Directory -Force $dist | Out-Null
$zip = Join-Path $dist 'SifuTrainer.zip'
if (Test-Path $zip) { Remove-Item $zip -Force }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::CreateFromDirectory($out, $zip, [IO.Compression.CompressionLevel]::Optimal, $true)

Write-Host ""
Write-Host "Done."
Write-Host "  Trainer folder: $out"
Write-Host "  Zip:            $zip"
