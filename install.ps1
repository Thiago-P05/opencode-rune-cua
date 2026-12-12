<#
  Installs opencode-rune-cua into an OpenCode (Rune) profile: the plugin folder and the prebuilt
  overlay sidecar. No Rust, no cargo, no build.

  .\install.ps1                      # official profile (%APPDATA%\rune-opencode)
  .\install.ps1 -Data <rune-data>    # another data root, such as an isolated build
  .\install.ps1 -Version v0.1.0      # pin a release instead of the latest
  .\install.ps1 -FromSource          # build the sidecar from this checkout instead of downloading
#>
param(
  [string]$Data = (Join-Path $env:APPDATA 'rune-opencode'),
  [string]$Version = 'latest',
  [switch]$FromSource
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

# 1. The sidecar.
$exePath = Join-Path $dataDir 'opencode-rune-cua-overlay.exe'
if ($FromSource) {
  if (-not $checkout) { throw '-FromSource needs the repository, not the release script.' }
  $build = Join-Path $PSScriptRoot 'native/build.ps1'
  if (-not (Test-Path $build)) { throw '-FromSource needs the repository, not the release bundle.' }
  & $build -Data $Data
} else {
  $tmp = Join-Path $env:TEMP "opencode-rune-cua-$([guid]::NewGuid().ToString('N')).exe"
  Write-Host "Downloading the overlay from $base"
  try {
    Get-File "$base/opencode-rune-cua-overlay.exe" $tmp 'the overlay'
    # No checksum means no way to tell a good download from a hijacked one, so that is fatal.
    try {
      $raw = (Invoke-WebRequest -Uri "$base/opencode-rune-cua-overlay.exe.sha256" -UseBasicParsing).Content
    } catch {
      throw "Could not download the SHA-256 for the overlay from $base/opencode-rune-cua-overlay.exe.sha256; refusing to install an unverified overlay.`n$($_.Exception.Message)"
    }
    # Windows PowerShell hands back a byte[] for an octet-stream asset; PowerShell 7 gives a string.
    $expected = if ($raw -is [byte[]]) { [Text.Encoding]::UTF8.GetString($raw) } else { [string]$raw }
    # Trim() does not remove a UTF-8 byte order mark, so strip it explicitly.
    $expected = ($expected -replace '^﻿', '').Trim()
    if (-not $expected) { throw "The SHA-256 published for this release is empty; refusing to install an unverified overlay." }
    $actual = (Get-FileHash $tmp -Algorithm SHA256).Hash
    if ($expected -ne $actual) { throw "SHA-256 mismatch: expected $expected, got $actual" }
    Write-Host 'SHA-256 verified'
    Move-Item $tmp $exePath -Force
  } finally {
    # Never leave an unverified or partial download behind in %TEMP%.
    if (Test-Path $tmp) { Remove-Item $tmp -Force }
  }
}

# 2. The plugin folder: link this checkout when there is one, otherwise use the release bundle.
if ($checkout) {
  Remove-Target $pluginDir
  cmd /c mklink /J "$pluginDir" "$PSScriptRoot" | Out-Null
} else {
  $zip = Join-Path $env:TEMP "opencode-rune-cua-$([guid]::NewGuid().ToString('N')).zip"
  Get-File "$base/opencode-rune-cua-bundle.zip" $zip 'the plugin bundle'
  Remove-Target $pluginDir
  Expand-Archive -Path $zip -DestinationPath $pluginDir
  Remove-Item $zip -Force
  if (-not (Test-Path (Join-Path $pluginDir 'plugin.toml'))) {
    throw "The bundle did not contain plugin.toml; $pluginDir is incomplete."
  }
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
