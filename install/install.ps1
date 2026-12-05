# Installs errilo-cli, the Errilo CLI, on Windows: a standalone binary, no Node.js needed.
#
#   irm https://github.com/geterrilo/cli/releases/latest/download/install.ps1 | iex
#
# Environment:
#   ERRILO_CLI_VERSION       version to install, e.g. 0.1.0 (default: the latest release)
#   INSTALL_DIR              where to put errilo-cli.exe (default: %LOCALAPPDATA%\errilo-cli\bin)
#   ERRILO_CLI_DOWNLOAD_URL  base URL of the release files (default: GitHub Releases)
#
# The binary is installed only if its SHA-256 matches SHA256SUMS of the same release. The script
# writes only to a temporary folder and the installation folder: it does not change PATH.

$ErrorActionPreference = 'Stop'

function Stop-Install([string] $Message) {
  Write-Error "errilo-cli install: $Message" -ErrorAction Continue
  exit 1
}

$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture
if ($arch -ne [System.Runtime.InteropServices.Architecture]::X64) {
  Stop-Install "unsupported architecture: $arch (Windows x64 only)."
}

$asset = 'errilo-cli-windows-x64.exe'
$version = "$env:ERRILO_CLI_VERSION".TrimStart('v')
if ($env:ERRILO_CLI_DOWNLOAD_URL) {
  $base = $env:ERRILO_CLI_DOWNLOAD_URL.TrimEnd('/')
} elseif ($version) {
  $base = "https://github.com/geterrilo/cli/releases/download/v$version"
} else {
  $base = 'https://github.com/geterrilo/cli/releases/latest/download'
}
$dir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'errilo-cli\bin' }

$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("errilo-cli-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  Write-Host "Downloading $asset $version..."
  try {
    Invoke-WebRequest -UseBasicParsing -Uri "$base/$asset" -OutFile (Join-Path $tmp $asset)
    Invoke-WebRequest -UseBasicParsing -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp 'SHA256SUMS')
  } catch {
    Stop-Install "cannot download from ${base}: $($_.Exception.Message)"
  }

  $expected = $null
  foreach ($line in Get-Content (Join-Path $tmp 'SHA256SUMS')) {
    $parts = $line -split '\s+', 2
    if ($parts.Count -eq 2 -and $parts[1].TrimStart('*') -eq $asset) { $expected = $parts[0].ToLowerInvariant() }
  }
  if (-not $expected) { Stop-Install "$asset is not listed in SHA256SUMS: nothing was installed." }
  $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $tmp $asset)).Hash.ToLowerInvariant()
  if ($actual -ne $expected) {
    Stop-Install "checksum mismatch for $asset (expected $expected, got $actual): nothing was installed."
  }

  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $target = Join-Path $dir 'errilo-cli.exe'
  Move-Item -Force -Path (Join-Path $tmp $asset) -Destination $target

  $installed = (& $target --version)
  if ($version -and $installed -ne "errilo-cli $version") { Stop-Install "installed $installed instead of $version." }
  Write-Host "Installed $installed in $target"
  if (-not (($env:PATH -split ';') -contains $dir)) {
    Write-Host "Add $dir to your PATH to run errilo-cli."
  }
} finally {
  Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue
}
