# Offline acceptance gate. Only run on a clean disposable Windows VM with
# an interactive desktop. It installs and updates the actual old program.
# The real legacy in-app discovery is a separate live-release gate.
[CmdletBinding()]
param(
    [string]$CandidateSetup,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$NativeExeSha256,
    [switch]$LegacyOnly,
    [switch]$LegacyProbe,
    [switch]$RefuseProbe,
    [Parameter(Mandatory=$true)][switch]$DisposableWindowsVm
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'window-dump.ps1')
if (!$DisposableWindowsVm -or !$IsWindows) { throw 'Use a disposable Windows VM with an interactive desktop and PowerShell 7.' }
if (![Environment]::UserInteractive) { throw 'An interactive Windows desktop is required to verify both GUI launches.' }
& (Join-Path $PSScriptRoot "test-input-desktop.ps1")
if ($LegacyProbe -and ($LegacyOnly -or $RefuseProbe -or $CandidateSetup -or $NativeExeSha256)) { throw 'The legacy probe is a diagnostic on its own; it takes no candidate and no other mode.' }
if ($RefuseProbe -and ($LegacyOnly -or $CandidateSetup -or $NativeExeSha256)) { throw 'The refusal probe takes no candidate digest and no other mode.' }
if (!$LegacyOnly -and !$LegacyProbe -and !$RefuseProbe -and (!$CandidateSetup -or !$NativeExeSha256)) { throw 'The full rehearsal needs the candidate setup and its native executable digest.' }
if (!$LegacyOnly -and !$LegacyProbe -and !$RefuseProbe) { $candidate = (Resolve-Path -LiteralPath $CandidateSetup).Path }
$key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Osler Instance Manager'
$config = Join-Path $env:APPDATA 'com.osler.admin'
$local = Join-Path $env:LOCALAPPDATA 'com.osler.admin'
if ((Test-Path $key) -or (Test-Path $config) -or (Test-Path $local)) { throw 'This acceptance script needs a clean fixture user with no existing Osler install or profile.' }
$work = Join-Path ([IO.Path]::GetTempPath()) ('osler-transition-qa-' + [Guid]::NewGuid().ToString('n'))
[IO.Directory]::CreateDirectory($work) | Out-Null
$published = Join-Path $work 'published-v0.5.0-setup.exe'
$legacyExeHash = '013ee389b7c6f91f8ca48c0a611f9dbd0369fb0abc100f8dd043ff810917d639'
$legacySetupHash = '2d07757bb2e7eb14dfb787f02244af1b6e5c8bc92028b8846fadb769c3562c9f'
$publishedUrl = 'https://github.com/eyad-elghareeb/osler/releases/download/admin-v0.5.0/Osler.Instance.Manager_0.5.0_x64-setup.exe'
function Check-Sha([string]$File, [string]$Expected) {
    if ((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ine $Expected) { throw "Unexpected bytes in $File" }
}
function Wait-For([scriptblock]$Test, [string]$Reason, [int]$Seconds = 35) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do {
        $match = & $Test
        if ($match) { return $match }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    throw $Reason
}
function Invoke-Setup([string]$File) {
    $p = Start-Process -FilePath $File -ArgumentList '/S' -PassThru
    if (!$p.WaitForExit(200000)) { throw 'Installer did not finish. Save VM state and evidence; do not claim success.' }
    $p.ExitCode
}
function Running-Gui {
    Get-Process -Name 'osler-admin' -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
function Close-FixtureGui {
    if ($running = Running-Gui) {
        [void]$running.CloseMainWindow()
        if (!$running.WaitForExit(20000)) { throw 'Fixture app did not close normally.' }
    }
}
function Stop-FixtureGui([int]$Seconds = 20) {
    if ($running = Running-Gui) {
        [void]$running.CloseMainWindow()
        if (!$running.WaitForExit($Seconds * 1000)) {
            Write-Output 'NOTE: the old app closed its window but its process stayed; the fixture stopped it so the next step can start.'
            Stop-Process -Id $running.Id -Force
        }
    }
}
function Measure-OldAppClose([string]$Label, [int]$Seconds = 60) {
    $running = Running-Gui
    if (!$running) {
        Write-Output "PROBE ($Label): no old app with a window is running."
        return
    }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    [void]$running.CloseMainWindow()
    while ($watch.Elapsed.TotalSeconds -lt $Seconds) {
        if ($running.HasExited) {
            Write-Output ("PROBE ({0}): the old app exited {1:N1}s after its window was closed." -f $Label, $watch.Elapsed.TotalSeconds)
            return
        }
        Start-Sleep -Milliseconds 200
        $running.Refresh()
    }
    Write-Output ("PROBE ({0}): the old app was still running {1}s after its window was closed." -f $Label, $Seconds)
    Show-OslerWindowState "close probe: $Label"
}
function Show-TransitionError {
    $file = Join-Path $config 'last-transition-error.txt'
    if (Test-Path -LiteralPath $file) {
        Write-Output ('TRANSITION ERROR: ' + ([string](Get-Content -Raw -LiteralPath $file)).Trim())
    } else {
        Write-Output 'TRANSITION ERROR: the controller left no reason file.'
    }
    foreach ($pair in @(@('PROBE LOG', 'probe.log'), @('BRIDGE LOG', 'profile-bridge.log'))) {
        $log = Join-Path $config $pair[1]
        if (Test-Path -LiteralPath $log) {
            $said = ([string](Get-Content -Raw -LiteralPath $log)).Trim()
            if ($said) { Write-Output ($pair[0] + ': ' + $said) } else { Write-Output ($pair[0] + ': empty, the app printed nothing before it stopped.') }
        }
    }
}
function Show-ProcessTree([int]$Id, [string]$Indent, [int]$Depth = 0) {
    # Windows reuses process ids, so a parent id can point at an unrelated
    # process that has nothing to do with the app, and following that walks the
    # whole machine and loops. Depth, a visited set and the helpers we stop at
    # keep this to the app's own work.
    if ($Depth -ge 3) { return }
    foreach ($child in @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$Id" -ErrorAction SilentlyContinue)) {
        $childId = [int]$child.ProcessId
        if ($script:treeSeen.ContainsKey($childId)) { continue }
        $script:treeSeen[$childId] = $true
        Write-Output ("{0}child id={1} name='{2}' cmd='{3}'" -f $Indent, $childId, $child.Name, $child.CommandLine)
        if ($child.Name -notmatch '^(?i)(msedgewebview2|conhost|OpenConsole|WerFault)\.exe$') {
            Show-ProcessTree -Id $childId -Indent ($Indent + '  ') -Depth ($Depth + 1)
        }
    }
}
function Show-OslerWindowState([string]$Label) {
    $script:treeSeen = @{}
    Write-Output "STATE ($Label): the old app's processes and every top-level window on this desktop"
    $any = $false
    foreach ($p in @(Get-Process -Name 'osler-admin' -ErrorAction SilentlyContinue)) {
        $any = $true
        $path = '<unavailable>'
        $started = '<unavailable>'
        try { $path = $p.Path } catch { }
        try { $started = $p.StartTime } catch { }
        Write-Output ("  process id={0} path='{1}' window=0x{2:x} title='{3}' started={4}" -f $p.Id, $path, [int64]$p.MainWindowHandle, $p.MainWindowTitle, $started)
        Show-ProcessTree -Id $p.Id -Indent '  '
    }
    if (!$any) { Write-Output '  no osler-admin process is running' }
    foreach ($line in Get-TopLevelWindowDump) { Write-Output ('  window ' + $line) }
}
# The old app asks the network who it is signed in as when it starts, through
# `cmd /C npx wrangler whoami`. On a machine with a Cloudflare login that answers
# in a second; on a clean fixture it never answers and keeps a child process
# alive, which the transition rightly reads as a job still running. This puts a
# stub npx first on the fixture app's path so the check finishes the way it does
# on the owner's machine. It changes nothing about the app or the transition.
function New-FixturePath {
    $bin = Join-Path $work 'fixture-bin'
    [IO.Directory]::CreateDirectory($bin) | Out-Null
    $npx = Join-Path $bin 'npx.cmd'
    Set-Content -LiteralPath $npx -Encoding ascii -Value @(
        '@echo off',
        'echo 4.157.0',
        'exit /b 0'
    )
    $wrangler = Join-Path $bin 'wrangler.cmd'
    Set-Content -LiteralPath $wrangler -Encoding ascii -Value @(
        '@echo off',
        'echo 4.157.0',
        'exit /b 0'
    )
    $bin
}
function Fixture-Environment {
    # The old app asks the network who it is signed in as when it starts, through
    # `cmd /C npx wrangler whoami`. On a machine with a Cloudflare login that
    # answers in a second; on a clean fixture it waits on the registry forever and
    # keeps a child process alive, which the transition rightly reads as a job
    # still running. A stub npx on the path does not win, because the app uses the
    # node it detected, so the real npx is told to work offline against an empty
    # cache and fail at once instead. That is how the check ends on a machine that
    # answers quickly, and it changes nothing about the app or the transition.
    $cache = Join-Path $work 'fixture-npm-cache'
    [IO.Directory]::CreateDirectory($cache) | Out-Null
    @{
        PATH = "$(New-FixturePath);$env:PATH"
        npm_config_offline = 'true'
        npm_config_cache = $cache
        npm_config_fetch_retries = '0'
        npm_config_fetch_timeout = '2000'
        npm_config_audit = 'false'
        npm_config_fund = 'false'
        npm_config_yes = 'true'
    }
}
function Seed-LegacyWindow([switch]$ProbePicker, [string]$ProbeFolder) {
    Stop-FixtureGui
    $oldApp = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru -Environment (Fixture-Environment)
    [void](Wait-For {
        if ($oldApp.HasExited) { throw "Pinned old app exited with $($oldApp.ExitCode) before opening its window." }
        Running-Gui
    } 'The exact old GUI did not show its window.')
    Write-Output 'PASS: exact old GUI has a visible main window handle.'
    $seed = @('-NoProfile', '-STA', '-File', (Join-Path $PSScriptRoot 'seed-legacy-ui.ps1'), '-GuiPath', $exe)
    if ($ProbePicker) { $seed += @('-ProbeProjectPicker', '-FixtureFolder', $ProbeFolder) }
    & powershell.exe @seed
    if ($LASTEXITCODE -ne 0) { throw 'The real old GUI could not be populated through its normal controls.' }
}

if ($RefuseProbe) {
    # The transition installer must only ever act on the exact published v0.5.0
    # install it was built for. Everything here runs without a window, so it can
    # be proven on a runner with no graphics stack.
    $installDir = Join-Path $env:LOCALAPPDATA 'Osler Instance Manager'
    $candidateSetup = if ($env:CANDIDATE_SETUP) { (Resolve-Path -LiteralPath $env:CANDIDATE_SETUP).Path } else { (Resolve-Path -LiteralPath (Join-Path $env:RUNNER_TEMP 'osler-transition-candidate/osler-native-0.5.1-windows-x64-setup.exe')).Path }
    $code = Invoke-Setup $candidateSetup
    if ($code -eq 0) { throw 'The transition accepted a machine with nothing installed.' }
    if (Test-Path -LiteralPath $key) { throw 'The transition registered an install on a machine that had none.' }
    if (Test-Path -LiteralPath $installDir) { throw 'The transition created an install folder on a machine that had none.' }
    if (Test-Path -LiteralPath $config) { throw 'The transition created settings on a machine that had none.' }
    Write-Output ('PASS: with nothing installed the transition refused (exit ' + $code + ') and created no install, no registry entry and no settings.')

    Invoke-WebRequest -Uri $publishedUrl -OutFile $published
    Check-Sha $published $legacySetupHash
    if ((Invoke-Setup $published) -ne 0) { throw 'The published legacy setup did not install.' }
    $registration = Get-ItemProperty -LiteralPath $key
    $install = $registration.InstallLocation.Trim('"')
    $exe = Join-Path $install 'osler-admin.exe'
    Check-Sha $exe $legacyExeHash

    # A different Osler version must be refused outright.
    Set-ItemProperty -LiteralPath $key -Name 'DisplayVersion' -Value '0.6.0'
    $code = Invoke-Setup $candidateSetup
    Set-ItemProperty -LiteralPath $key -Name 'DisplayVersion' -Value '0.5.0'
    if ($code -eq 0) { throw 'The transition accepted an Osler version it does not support.' }
    Check-Sha $exe $legacyExeHash
    Write-Output ('PASS: a 0.6.0 registration was refused (exit ' + $code + ') and the installed v0.5.0 bytes were unchanged.')
    Write-Output 'DIAGNOSTIC: refusal probe finished. It proves the installer refuses machines it was not built for; it says nothing about a successful swap.'
    return
}

Invoke-WebRequest -Uri $publishedUrl -OutFile $published
Check-Sha $published $legacySetupHash
if ((Invoke-Setup $published) -ne 0) { throw 'The published legacy setup did not install.' }
$registration = Get-ItemProperty -LiteralPath $key
if ($registration.DisplayVersion -ne '0.5.0' -or $registration.MainBinaryName -ne 'osler-admin.exe') { throw 'Legacy setup registered an unexpected version or entry.' }
$install = $registration.InstallLocation.Trim('"')
$exe = Join-Path $install 'osler-admin.exe'
$cli = Join-Path $install 'osler.exe'
Check-Sha $exe $legacyExeHash
Write-Output 'PASS: digest-pinned v0.5.0 setup installed and its registered GUI bytes match.'
$cliHash = (Get-FileHash -LiteralPath $cli -Algorithm SHA256).Hash
$uninstaller = Join-Path $install 'uninstall.exe'
$uninstallHash = (Get-FileHash -LiteralPath $uninstaller -Algorithm SHA256).Hash

$instances = @()
$siteFiles = @()
foreach ($name in @('First Fixture', 'Second Fixture')) {
    $root = Join-Path $work $name
    [IO.Directory]::CreateDirectory((Join-Path $root 'public')) | Out-Null
    $package = Join-Path $root 'package.json'
    $site = Join-Path $root 'public\osler.config.json'
    Set-Content -LiteralPath $package -Encoding utf8 -NoNewline '{"name":"osler-fixture"}'
    Set-Content -LiteralPath $site -Encoding utf8 -NoNewline ('{"name":"' + $name + '"}')
    $siteFiles += $package, $site
    $instances += @{ path = $root; name = $name; added_at = 100; repo = 'fixture/osler'; branch = 'dev' }
}
[IO.Directory]::CreateDirectory($config) | Out-Null
$registry = Join-Path $config 'instances.json'
@{instances = $instances} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $registry -Encoding utf8
$registryHash = (Get-FileHash -LiteralPath $registry -Algorithm SHA256).Hash
$siteHashes = @{}
foreach ($file in $siteFiles) { $siteHashes[$file] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
if ($LegacyProbe) {
    # Diagnostic only. Three questions the migration gate cannot answer from a
    # failed run: does the pinned old app exit when its window is closed at all,
    # does it still exit after the fixture has driven its real controls, and
    # what does its project-root folder picker actually do on this desktop.
    $plain = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru -Environment (Fixture-Environment)
    [void](Wait-For { Running-Gui } 'The exact old GUI did not show its window.')
    Measure-OldAppClose 'plain launch, no automation'
    if (!$plain.HasExited) { Stop-Process -Id $plain.Id -Force }
    Seed-LegacyWindow
    Show-OslerWindowState 'legacy probe: app seeded and still open'
    Measure-OldAppClose 'after the fixture drove the real controls'
    Stop-FixtureGui
    Seed-LegacyWindow -ProbePicker -ProbeFolder (Join-Path $work 'Second Fixture')
    Stop-FixtureGui
    Write-Output 'DIAGNOSTIC: legacy probe finished. Nothing here proves a migration, a project root or a native setting.'
    return
}
Seed-LegacyWindow
if ($LegacyOnly) {
    Close-FixtureGui
    Write-Output 'PASS: active Windows desktop, exact v0.5.0 launch and real legacy settings UI. No candidate was run.'
    return
}

# Deliberately invalid *native* settings fixture. The old app does not use
# this file. The candidate must refuse it after reading the actual legacy
# profile, keep the old executable/settings/registry, and reopen the old GUI.
$nativeSettings = Join-Path $config 'app-settings.json'
if (Test-Path -LiteralPath $nativeSettings) { throw 'Unexpected existing native settings in the clean fixture.' }
Set-Content -LiteralPath $nativeSettings -Encoding utf8 -NoNewline '{"tauriProfileImported":999}'
$invalidHash = (Get-FileHash -LiteralPath $nativeSettings -Algorithm SHA256).Hash
if ((Invoke-Setup $candidate) -eq 0) { throw 'Transition accepted an unsupported native profile fixture.' }
Check-Sha $nativeSettings $invalidHash
Check-Sha $exe $legacyExeHash
Check-Sha $registry $registryHash
Show-OslerWindowState 'right after the refused candidate installer exited'
Show-TransitionError
try {
    [void](Wait-For { Running-Gui } 'The rejected transition did not leave the old app launchable.' 90)
} catch {
    Show-OslerWindowState 'after waiting for the relaunched old app'
    Show-TransitionError
    throw
}
& powershell.exe -NoProfile -STA -File (Join-Path $PSScriptRoot 'seed-legacy-ui.ps1') -GuiPath $exe -AssertArabicOnly
if ($LASTEXITCODE -ne 0) { throw 'The rejected transition did not reopen the Arabic legacy GUI.' }
Remove-Item -LiteralPath $nativeSettings
Write-Output 'PASS: rejected transition reopened the actual v0.5.0 GUI and preserved the original settings and registry.'

# The transition reopened the old app itself, and an app started by the
# transition inherits the installer's environment rather than the fixture's, so
# its own startup check waits on the network again and the next run would refuse
# on that. Put the app back the way the fixture starts it, which is the state the
# owner's machine is in when he presses update.
Stop-FixtureGui
Seed-LegacyWindow
$second = Invoke-Setup $candidate
if ($second -ne 0) {
    Write-Output ('The candidate installer exited with ' + $second + ' instead of finishing the transition.')
    Show-TransitionError
    Show-OslerWindowState 'after the candidate installer exited without finishing'
    # A transition that fails has to leave what he had. Check that here rather
    # than only reporting that the installer failed.
    Check-Sha $exe $legacyExeHash
    Check-Sha $cli $cliHash
    Check-Sha $uninstaller $uninstallHash
    Check-Sha $registry $registryHash
    foreach ($file in $siteFiles) { Check-Sha $file $siteHashes[$file] }
    Stop-FixtureGui
    $relaunch = Start-Process -FilePath $exe -WorkingDirectory $install -PassThru -Environment (Fixture-Environment)
    [void](Wait-For { Running-Gui } 'The failed transition did not leave the old app launchable.')
    & powershell.exe -NoProfile -STA -File (Join-Path $PSScriptRoot 'seed-legacy-ui.ps1') -GuiPath $exe -AssertArabicOnly
    if ($LASTEXITCODE -ne 0) { throw 'The failed transition left an old GUI that is not the one that was there.' }
    Write-Output 'PASS: the failed transition left the old executable, CLI, uninstaller, registry and instance bytes as they were, and the old app opens with its Arabic settings.'
    throw 'Candidate did not finish the offline transition.'
}
Check-Sha $exe $NativeExeSha256
Check-Sha $cli $cliHash
Check-Sha $uninstaller $uninstallHash
Check-Sha $registry $registryHash
foreach ($file in $siteFiles) { Check-Sha $file $siteHashes[$file] }
$after = Get-ItemProperty -LiteralPath $key
if ($registration.UninstallString -ne $after.UninstallString -or $registration.InstallLocation -ne $after.InstallLocation) { throw 'The upgrade changed the existing uninstall/install entry.' }
$settings = Get-Content -Raw -LiteralPath (Join-Path $config 'app-settings.json') | ConvertFrom-Json
if ($settings.tauriProfileImported -ne 1 -or $settings.lang -ne 'ar' -or $settings.theme -ne 'light' -or
    $null -ne $settings.projectRoot) {
    throw 'Native settings do not match the actual legacy WebView profile.'
}
if (Test-Path -LiteralPath (Join-Path $install '.osler-native-transition')) { throw 'Verified migration left its transition journal behind.' }
[void](Wait-For { Running-Gui } 'The newly installed native app did not show its window.')
$help = (& $cli --help | Out-String)
if ($LASTEXITCODE -ne 0 -or $help -notmatch 'Commands:') { throw 'The existing osler CLI no longer responds.' }
Close-FixtureGui
Start-Process -FilePath $exe | Out-Null
[void](Wait-For { Running-Gui } 'Native did not relaunch from the existing entry point.')
Write-Output 'PASS: exact old Windows install, refused transition leaves old GUI open, candidate in-place migration, actual native launch and relaunch, same CLI and uninstall entry, Arabic and Light preserved, no project root invented, registry and instance bytes unchanged. A populated project root and old live release discovery are separate checks.'
