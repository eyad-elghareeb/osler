# Builds the first-install Windows installer for the native Instance Manager.
# Candidate only: no GitHub credentials, and it never signs, uploads, tags or
# touches an installed copy.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory=$true)][string]$OutputDirectory
)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '../../..')).Path
$native = Join-Path $repo 'native-instance-manager'
$tool = (Get-Command makensis.exe -ErrorAction Stop).Source
$platform = 'x86_64-pc-windows-msvc'
[IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($OutputDirectory)) | Out-Null
$output = Join-Path ([IO.Path]::GetFullPath($OutputDirectory)) "osler-native-$Version-windows-x64-setup.exe"
if (Test-Path -LiteralPath $output) { throw 'Output already exists. Choose a fresh directory.' }
$commit = (git -C $repo rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $commit.Length -ne 40) { throw 'The build has no commit to record.' }
Push-Location $native
try {
    cargo build --release --locked --target $platform --bin osler-instance-manager --bin osler
    if ($LASTEXITCODE -ne 0) { throw 'Building the native GUI and the command line failed.' }
} finally { Pop-Location }
$gui = Join-Path $native "target/$platform/release/osler-instance-manager.exe"
$cli = Join-Path $native "target/$platform/release/osler.exe"
if (!(Test-Path -LiteralPath $gui)) { throw 'The native GUI was not built.' }
& $tool "/DVERSION=$Version" "/DCANDIDATE_GUI=$gui" "/DCANDIDATE_CLI=$cli" "/DCANDIDATE_OUTPUT=$output" "/DBUILD_COMMIT=$commit" (Join-Path $PSScriptRoot 'install.nsi')
if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $output)) { throw 'Packaging the installer failed.' }
[pscustomobject]@{
    Setup = $output
    SetupSha256 = (Get-FileHash -LiteralPath $output -Algorithm SHA256).Hash.ToLowerInvariant()
    NativeExeSha256 = (Get-FileHash -LiteralPath $gui -Algorithm SHA256).Hash.ToLowerInvariant()
    CliExeSha256 = (Get-FileHash -LiteralPath $cli -Algorithm SHA256).Hash.ToLowerInvariant()
    Version = $Version
    Commit = $commit
}
