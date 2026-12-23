<#
  Builds the overlay sidecar and installs it where the plugin looks for it:
  <data>/plugin-data/opencode-rune-cua/opencode-rune-cua-overlay.exe

  The plugin never hardcodes a path: it asks the host for App:PluginDataDir().

  .\build.ps1                                              # official Rune profile (%APPDATA%\rune-opencode)
  .\build.ps1 -Data $env:TEMP\rune-check\dirs              # an isolated RUNE_DIRS_ROOT test profile
  .\build.ps1 -NoInstall                                   # build only, print the exe path
#>
param(
  [string]$Data = (Join-Path $env:APPDATA 'rune-opencode'),
  [switch]$NoInstall
)
$ErrorActionPreference = 'Stop'
$target = if ($env:CARGO_TARGET_DIR) { $env:CARGO_TARGET_DIR } else { Join-Path $PSScriptRoot 'target' }
$exe = Join-Path $target 'release\opencode-rune-cua-overlay.exe'

cargo build --release --manifest-path (Join-Path $PSScriptRoot 'Cargo.toml')
# A native command does not stop the script, and an older exe may still be there to copy.
if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE; nothing was installed." }
if ($NoInstall) {
  "built $exe"
  return
}
$dest = Join-Path (Join-Path $Data 'plugin-data') 'opencode-rune-cua'
New-Item -ItemType Directory -Force $dest | Out-Null
Copy-Item $exe (Join-Path $dest 'opencode-rune-cua-overlay.exe') -Force
"installed $(Join-Path $dest 'opencode-rune-cua-overlay.exe')"
