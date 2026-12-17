# Builds a candidate only. This script has no GitHub credentials and never
# uploads, signs, tags, or edits an installed copy.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory=$true)][string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$native = Join-Path $repo 'native-instance-manager'
$tauri = Join-Path $repo 'tauri-admin'
$tool = (Get-Command makensis.exe -ErrorAction Stop).Source
$platform = 'x86_64-pc-windows-msvc'
[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory)) | Out-Null
$output = Join-Path ([IO.Path]::GetFullPath($OutputDirectory)) "osler-native-$Version-windows-x64-setup.exe"
if (Test-Path -LiteralPath $output) { throw 'Output already exists. Choose a fresh directory.' }
if ([version]$Version -le [version]'0.5.0') { throw 'Transition candidate version must be newer than the installed v0.5.0.' }
$env:OSLER_DESKTOP_VERSION = $Version
Push-Location $native
try {
    cargo build --release --locked --target $platform --bin osler-instance-manager
    if ($LASTEXITCODE -ne 0) { throw 'Building the native GUI failed.' }
} finally { Pop-Location }
Push-Location $tauri
try {
    cargo build --release --locked --target $platform --features profile-bridge --bin osler-profile-bridge
    if ($LASTEXITCODE -ne 0) { throw 'Building the legacy profile reader failed.' }
} finally { Pop-Location }
$gui = Join-Path $native "target/$platform/release/osler-instance-manager.exe"
$bridge = Join-Path $tauri "target/$platform/release/osler-profile-bridge.exe"
$env:OSLER_TRANSITION_GUI_SHA256 = (Get-FileHash -LiteralPath $gui -Algorithm SHA256).Hash.ToLowerInvariant()
$env:OSLER_TRANSITION_BRIDGE_SHA256 = (Get-FileHash -LiteralPath $bridge -Algorithm SHA256).Hash.ToLowerInvariant()
$env:OSLER_TRANSITION_VERSION = $Version
Push-Location $native
try {
    cargo build --release --locked --target $platform --bin osler-windows-transition
    if ($LASTEXITCODE -ne 0) { throw 'Building the transition controller failed.' }
} finally { Pop-Location }
$controller = Join-Path $native "target/$platform/release/osler-windows-transition.exe"
& $tool "/DCANDIDATE_GUI=$gui" "/DPROFILE_BRIDGE=$bridge" "/DTRANSITION_CONTROLLER=$controller" "/DCANDIDATE_OUTPUT=$output" (Join-Path $PSScriptRoot 'transition.nsi')
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $output)) { throw 'Packaging the transition failed.' }
[pscustomobject]@{ Setup = $output; SetupSha256 = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash; NativeExeSha256 = $env:OSLER_TRANSITION_GUI_SHA256; Version = $Version }
