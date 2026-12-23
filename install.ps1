<#
  Installs opencode-rune-cua into an OpenCode (Rune) profile: the plugin folder and the prebuilt
  overlay sidecar. No Rust, no cargo, no build.

  .\install.ps1                      # official profile (%APPDATA%\rune-opencode)
  .\install.ps1 -Data <rune-data>    # another data root, such as an isolated build
  .\install.ps1 -Version v0.1.0      # pin a release instead of the latest
  .\install.ps1 -FromSource          # build the sidecar from this checkout instead of downloading

  Releases before v0.10.0 publish no SHA-256 for the plugin bundle. Installing one of those takes
  -AllowUnverifiedBundle.
#>
param(
  [string]$Data = (Join-Path $env:APPDATA 'rune-opencode'),
  [string]$Version = 'latest',
  [switch]$FromSource,
  [switch]$AllowUnverifiedBundle
)
$ErrorActionPreference = 'Stop'
$repo = 'anak1n-twelf/opencode-rune-cua'
$id = 'opencode-rune-cua'

$plugins = Join-Path $Data 'plugins'
$pluginDir = Join-Path $plugins $id
$dataDir = Join-Path (Join-Path $Data 'plugin-data') $id
New-Item -ItemType Directory -Force $plugins | Out-Null
New-Item -ItemType Directory -Force $dataDir | Out-Null

$base = if ($Version -eq 'latest') {
  "https://github.com/$repo/releases/latest/download"
} else {
  "https://github.com/$repo/releases/download/$Version"
}

function Get-File([string]$url, [string]$path, [string]$what) {
  try {
    Invoke-WebRequest -Uri $url -OutFile $path -UseBasicParsing
  } catch {
    throw "Could not download $what from $url`n$($_.Exception.Message)"
  }
}

# Checks a download against the SHA-256 published beside it. No checksum means no way to tell a good
# download from a hijacked one, so that is fatal. It comes from the same release: it catches a broken
# or swapped download, not a compromised release.
function Test-Download([string]$name, [string]$path, [string]$what, [string]$hint = '') {
  try {
    $raw = (Invoke-WebRequest -Uri "$base/$name.sha256" -UseBasicParsing).Content
  } catch {
    throw "Could not download the SHA-256 for $what from $base/$name.sha256; refusing to install it unverified.$hint`n$($_.Exception.Message)"
  }
  # Windows PowerShell hands back a byte[] for an octet-stream asset; PowerShell 7 gives a string.
  $expected = if ($raw -is [byte[]]) { [Text.Encoding]::UTF8.GetString($raw) } else { [string]$raw }
  # Trim() does not remove a UTF-8 byte order mark, so strip it explicitly.
  $expected = $expected.TrimStart([char]0xFEFF).Trim()
  if (-not $expected) { throw "The SHA-256 published for $what is empty; refusing to install it unverified." }
  $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
  if ($expected -ne $actual) { throw "SHA-256 mismatch for ${what}: expected $expected, got $actual" }
  Write-Host "SHA-256 verified: $what"
}

# Removing a junction with Remove-Item -Recurse can walk into the folder it points at, which would
# delete the checkout. rmdir only drops the link.
function Remove-Target([string]$path) {
  if (-not (Test-Path $path)) { return }
  $item = Get-Item $path -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    cmd /c rmdir "$path" | Out-Null
  } else {
    Remove-Item $path -Recurse -Force
  }
}

# Running through `irm | iex` leaves $PSScriptRoot empty; only a real checkout has plugin.toml next to us.
$checkout = $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'plugin.toml'))

# Everything is downloaded, checked and unpacked here first; the installed files are only replaced
# once all of it is good. Same drive as the plugin folder, so each replacement is a rename.
$exePath = Join-Path $dataDir 'opencode-rune-cua-overlay.exe'
$stage = Join-Path $dataDir "install-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Force $stage | Out-Null
try {
  # 1. The sidecar.
  if ($FromSource) {
    if (-not $checkout) { throw '-FromSource needs the repository, not the release script.' }
    $build = Join-Path $PSScriptRoot 'native/build.ps1'
    if (-not (Test-Path $build)) { throw '-FromSource needs the repository, not the release bundle.' }
    & $build -Data $Data
  } else {
    $exe = Join-Path $stage 'overlay.exe'
    Write-Host "Downloading the overlay from $base"
    Get-File "$base/opencode-rune-cua-overlay.exe" $exe 'the overlay'
    Test-Download 'opencode-rune-cua-overlay.exe' $exe 'the overlay'
  }

  # 2. The plugin folder: link this checkout when there is one, otherwise use the release bundle.
  $new = Join-Path $stage 'plugin'
  if (-not $checkout) {
    $zip = Join-Path $stage 'bundle.zip'
    Get-File "$base/opencode-rune-cua-bundle.zip" $zip 'the plugin bundle'
    if ($AllowUnverifiedBundle) {
      Write-Warning 'The plugin bundle is not verified (-AllowUnverifiedBundle).'
    } else {
      Test-Download 'opencode-rune-cua-bundle.zip' $zip 'the plugin bundle' ' Releases before v0.10.0 have none: use -AllowUnverifiedBundle for those.'
    }
    Expand-Archive -Path $zip -DestinationPath $new
    if (-not (Test-Path (Join-Path $new 'plugin.toml'))) {
      throw 'The bundle did not contain plugin.toml; nothing was changed.'
    }
  }

  # 3. Replace what is installed.
  if (-not $FromSource) { Move-Item $exe $exePath -Force }
  if ($checkout) {
    Remove-Target $pluginDir
    cmd /c mklink /J "$pluginDir" "$PSScriptRoot" | Out-Null
  } else {
    $old = Join-Path $stage 'previous'
    $isLink = (Test-Path $pluginDir) -and ((Get-Item $pluginDir -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint)
    if ($isLink) {
      Remove-Target $pluginDir
    } elseif (Test-Path $pluginDir) {
      Move-Item $pluginDir $old
    }
    try {
      Move-Item $new $pluginDir
    } catch {
      if (Test-Path $old) { Move-Item $old $pluginDir }
      throw
    }
  }
} finally {
  # Never leave an unverified or partial download behind.
  Remove-Item $stage -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
Write-Host 'opencode-rune-cua is installed'
Write-Host "  plugin   $pluginDir"
Write-Host "  sidecar  $exePath"
Write-Host ''
$proxy = Join-Path $pluginDir 'mcp/proxy.mjs'
if (Test-Path -LiteralPath $proxy) {
  Write-Host "  optional MCP command: node `"$proxy`" mcp"
}
Write-Host 'Next: restart OpenCode (Rune), then Settings -> Extensions -> Plugins -> Cua halo -> Enable.'
