# Acceptance for the first-install Windows installer, on a clean disposable
# Windows user. It installs, reads back what the app and the updater read,
# launches the installed window, uninstalls, and then proves the refusal path:
# a machine carrying the v0.5.0 Tauri app must not receive a second copy.
#
# It runs a candidate built by build-installer.ps1. It never signs, uploads or
# tags anything.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$CandidateSetup,
    [Parameter(Mandatory=$true)][string]$NativeExeSha256,
    [Parameter(Mandatory=$true)][ValidatePattern('^\d+\.\d+\.\d+$')][string]$Version,
    [Parameter(Mandatory=$true)][switch]$DisposableWindowsVm
)
$ErrorActionPreference = 'Stop'
if (!$DisposableWindowsVm -or !$IsWindows) { throw 'Use a disposable Windows VM with PowerShell 7.' }

$uninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Osler Instance Manager'
$appKey = 'HKCU:\Software\Osler\Instance Manager'
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\Osler Instance Manager'
$exe = Join-Path $installDir 'osler-instance-manager.exe'
$uninstaller = Join-Path $installDir 'uninstall.exe'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Osler Instance Manager\Osler Instance Manager.lnk'

function Assert-CleanMachine {
    if (Test-Path $uninstallKey) { throw 'This rehearsal needs a user with no Osler uninstall entry.' }
    if (Test-Path $appKey) { throw 'This rehearsal needs a user with no Osler app entry.' }
    if (Test-Path -LiteralPath $installDir) { throw 'This rehearsal needs a user with no existing Osler install folder.' }
}

function Invoke-Setup([string]$path) {
    $p = Start-Process -FilePath $path -ArgumentList '/S' -PassThru -Wait
    return $p.ExitCode
}

function Read-Registration {
    if (!(Test-Path $uninstallKey)) { throw 'The installer wrote no uninstall entry.' }
    $row = Get-ItemProperty -Path $uninstallKey
    [pscustomobject]@{
        DisplayName = $row.DisplayName
        DisplayVersion = $row.DisplayVersion
        InstallLocation = $row.InstallLocation
        MainBinaryName = $row.MainBinaryName
        UninstallString = $row.UninstallString
        Publisher = $row.Publisher
    }
}

Assert-CleanMachine
if (!(Test-Path -LiteralPath $CandidateSetup)) { throw 'The candidate setup is missing.' }

# 1. It installs on a machine with nothing on it.
if ((Invoke-Setup $CandidateSetup) -ne 0) { throw 'The first-install setup did not finish successfully on a clean machine.' }
Write-Output 'PASS: the first-install setup installed on a machine with no Osler on it.'

# 2. What it put there is what the rest of the app reads back.
$registration = Read-Registration
if ($registration.DisplayName -ne 'Osler Instance Manager') { throw "Unexpected DisplayName: $($registration.DisplayName)" }
if ($registration.DisplayVersion -ne $Version) { throw "Unexpected DisplayVersion: $($registration.DisplayVersion)" }
if ($registration.MainBinaryName -ne 'osler-instance-manager.exe') { throw "Unexpected MainBinaryName: $($registration.MainBinaryName)" }
if ($registration.Publisher -ne 'Osler') { throw "Unexpected Publisher: $($registration.Publisher)" }
if (!(Test-Path -LiteralPath $exe)) { throw 'The installed executable is missing.' }
$installed = [IO.Path]::GetFullPath($registration.InstallLocation).TrimEnd('\')
if ($installed -ne [IO.Path]::GetFullPath($installDir).TrimEnd('\')) { throw "InstallLocation points at $installed, not the install folder." }
if (!(Test-Path -LiteralPath $uninstaller)) { throw 'The uninstaller is missing.' }
if (!(Test-Path -LiteralPath $shortcut)) { throw 'The Start Menu shortcut is missing.' }
$sha = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sha -ne $NativeExeSha256.ToLowerInvariant()) { throw 'The installed executable is not the one that was built.' }
Write-Output ('PASS: registered DisplayVersion ' + $registration.DisplayVersion + ', MainBinaryName ' + $registration.MainBinaryName + ', InstallLocation ' + $installed + ', an uninstaller and a shortcut, and the installed bytes match the build.')

# 3. The installed executable starts from where it was installed.
#
# A CI runner has no GPU and often no interactive desktop, so a window handle is
# not something this step can require: the app has to start, stay up and not
# exit with an error, and a window is asserted when the desktop gives one. The
# window itself is proven by the native preview runs and the Linux renders.
$app = Start-Process -FilePath $exe -PassThru
$window = $false
for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 1
    $app.Refresh()
    if ($app.HasExited) { throw "The installed app exited on start with code $($app.ExitCode)." }
    if ($app.MainWindowHandle -ne 0) { $window = $true; break }
}
if ($window) {
    Write-Output 'PASS: the installed app opened a window from its installed path.'
    $app.CloseMainWindow() | Out-Null
} else {
    Write-Output 'PASS: the installed app started from its installed path and stayed running; this desktop gave it no window handle, so the window itself is not asserted here.'
}
if (!$app.WaitForExit(20000)) { $app.Kill() }

# 4. The uninstaller removes every trace of it.
$u = Start-Process -FilePath $uninstaller -ArgumentList '/S' -PassThru -Wait
if ($u.ExitCode -ne 0) { throw 'The uninstaller did not finish successfully.' }
Start-Sleep -Seconds 2
if (Test-Path -LiteralPath $exe) { throw 'The uninstaller left the executable behind.' }
if (Test-Path $uninstallKey) { throw 'The uninstaller left the uninstall entry behind.' }
if (Test-Path $appKey) { throw 'The uninstaller left the app entry behind.' }
if (Test-Path -LiteralPath $shortcut) { throw 'The uninstaller left the shortcut behind.' }
Write-Output 'PASS: the uninstaller removed the files, the registry entries and the shortcut.'

# 5. The refusal path, deliberately: a machine that already carries v0.5.0
#    must not receive a second copy. Seed the legacy row the transition reads,
#    run the same setup, and require that nothing was installed.
New-Item -Path $uninstallKey -Force | Out-Null
Set-ItemProperty -Path $uninstallKey -Name 'DisplayName' -Value 'Osler Instance Manager'
Set-ItemProperty -Path $uninstallKey -Name 'DisplayVersion' -Value '0.5.0'
Set-ItemProperty -Path $uninstallKey -Name 'MainBinaryName' -Value 'osler-admin.exe'
Set-ItemProperty -Path $uninstallKey -Name 'InstallLocation' -Value (Join-Path $env:LOCALAPPDATA 'Osler Instance Manager')
$refused = Invoke-Setup $CandidateSetup
if ($refused -eq 0) { throw 'The first-install setup installed over a machine that already has v0.5.0.' }
if (Test-Path -LiteralPath $exe) { throw 'The refused run still created the native executable.' }
$still = Read-Registration
if ($still.DisplayVersion -ne '0.5.0' -or $still.MainBinaryName -ne 'osler-admin.exe') { throw 'The refused run changed the legacy registration.' }
Write-Output ('PASS: with v0.5.0 registered the first-install setup refused (exit ' + $refused + '), created no native files and left the legacy row unchanged.')
Remove-Item -Path $uninstallKey -Recurse -Force
if (Test-Path -LiteralPath $installDir) { Remove-Item -LiteralPath $installDir -Recurse -Force }

Write-Output 'PASS: first-install acceptance complete.'
