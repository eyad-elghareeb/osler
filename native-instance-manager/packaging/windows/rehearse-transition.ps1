# Offline acceptance gate. Only run on a clean disposable Windows VM with
# an interactive desktop. It installs and updates the actual old program.
# The real legacy in-app discovery is a separate live-release gate.
[CmdletBinding()]
param(
    [string]$CandidateSetup,
    [ValidatePattern('^[0-9a-fA-F]{64}$')][string]$NativeExeSha256,
    [switch]$LegacyOnly,
    [Parameter(Mandatory=$true)][switch]$DisposableWindowsVm
)
$ErrorActionPreference = 'Stop'
if (!$DisposableWindowsVm -or !$IsWindows) { throw 'Use a disposable Windows VM with an interactive desktop and PowerShell 7.' }
if (![Environment]::UserInteractive) { throw 'An interactive Windows desktop is required to verify both GUI launches.' }
& (Join-Path $PSScriptRoot "test-input-desktop.ps1")
if (!$LegacyOnly -and (!$CandidateSetup -or !$NativeExeSha256)) { throw 'The full rehearsal needs the candidate setup and its native executable digest.' }
if (!$LegacyOnly) { $candidate = (Resolve-Path -LiteralPath $CandidateSetup).Path }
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
function Seed-LegacyWindow([hashtable]$Settings) {
    $l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
    $l.Start()
    $port = ([Net.IPEndPoint]$l.LocalEndpoint).Port
    $l.Stop()
    Close-FixtureGui
    $launch = [Diagnostics.ProcessStartInfo]::new($exe)
    $launch.WorkingDirectory = $install
    $launch.UseShellExecute = $false
    $launch.Environment['WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS'] = "--remote-debugging-address=127.0.0.1 --remote-debugging-port=$port"
    $oldApp = [Diagnostics.Process]::Start($launch)
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    $page = $null
    $browserEndpoint = $false
    $origins = [Collections.Generic.HashSet[string]]::new()
    $sawWindow = $false
    do {
        if ($oldApp.HasExited) { throw "Pinned old app exited before the WebView fixture; exit $($oldApp.ExitCode)." }
        if (!$sawWindow -and (Running-Gui)) { $sawWindow = $true; Write-Output 'PASS: exact old GUI has a visible main window handle on the active desktop.' }
        try {
            $version = Invoke-RestMethod "http://127.0.0.1:$port/json/version" -TimeoutSec 1
            $browserEndpoint = [bool]$version.Browser
            $targets = Invoke-RestMethod "http://127.0.0.1:$port/json/list" -TimeoutSec 1
            foreach ($entry in @($targets)) {
                if ($entry.type -ne 'page') { continue }
                $origin = $null
                if ([Uri]::TryCreate([string]$entry.url, [UriKind]::Absolute, [ref]$origin)) {
                    $kind = if ($origin.Host -eq 'tauri.localhost') { "$($origin.Scheme)://tauri.localhost" } else { 'other-page' }
                    [void]$origins.Add($kind)
                }
                if ($entry.url -like 'http://tauri.localhost/*' -and $entry.webSocketDebuggerUrl) { $page = $entry; break }
            }
        } catch { }
        if (!$page) { Start-Sleep -Milliseconds 200 }
    } until ($page -or [DateTime]::UtcNow -ge $deadline)
    if (!$page) {
        $webviewStarted = @(Get-Process -Name 'msedgewebview2' -ErrorAction SilentlyContinue).Count -gt 0
        $legacyUdf = Test-Path -LiteralPath (Join-Path $local 'EBWebView')
        $legacyLocalStorage = Test-Path -LiteralPath (Join-Path $local 'EBWebView\Default\Local Storage\leveldb')
        $debugOrigins = if ($origins.Count -eq 0) { 'none' } else { ($origins | Sort-Object) -join ', ' }
        throw "Legacy fixture not ready. Main GUI=$sawWindow; WebView2 process=$webviewStarted; local profile=$legacyUdf; local storage=$legacyLocalStorage; loopback debugger=$browserEndpoint; page origins=$debugOrigins. No candidate was run."
    }
    $target = [Uri]$page.webSocketDebuggerUrl
    if ($target.Scheme -ne 'ws' -or !$target.IsLoopback -or $target.Port -ne $port) { throw 'Unexpected fixture debugger endpoint.' }
    $settingsJson = ConvertTo-Json -Compress -InputObject $Settings
    $expression = "(() => { const s=$settingsJson; for(const [k,v] of Object.entries(s)){localStorage.setItem(k,v);} return Object.entries(s).every(([k,v])=>localStorage.getItem(k)===v); })()"
    $payload = ConvertTo-Json -Compress -Depth 5 -InputObject @{ id = 1; method = 'Runtime.evaluate'; params = @{expression = $expression; returnByValue = $true} }
    $ws = [Net.WebSockets.ClientWebSocket]::new()
    $cts = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(12))
    try {
        $ws.ConnectAsync($target, $cts.Token).GetAwaiter().GetResult()
        $message = [System.ArraySegment[byte]]::new([Text.Encoding]::UTF8.GetBytes($payload))
        $ws.SendAsync($message, [Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()
        $buffer = [byte[]]::new(16384)
        $read = $ws.ReceiveAsync([System.ArraySegment[byte]]::new($buffer), $cts.Token).GetAwaiter().GetResult()
        if (!$read.EndOfMessage) { throw 'Incomplete fixture debugger response.' }
        $reply = [Text.Encoding]::UTF8.GetString($buffer, 0, $read.Count) | ConvertFrom-Json
        if ($reply.id -ne 1 -or $reply.result.result.value -ne $true) { throw 'Fixture WebView preferences were not verified.' }
        [void](Wait-For { Running-Gui } 'The old app did not show its window.')
    } finally { $ws.Dispose(); $cts.Dispose() }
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
$valid = @{
    'osler-admin-theme' = 'light'; 'osler-admin-lang' = 'ar';
    'osler-admin-project-root' = $instances[1].path;
    'osler-admin-console-base' = 'http://localhost:3000';
    'osler-actions-repo' = 'fixture/osler'; 'osler-actions-ref' = 'dev';
    'osler-actions-instance' = $instances[0].path;
    'osler-admin-migrate-repo' = 'fixture/osler'; 'osler-admin-migrate-ref' = 'dev';
}
if ($LegacyOnly) {
    Seed-LegacyWindow $valid
    Close-FixtureGui
    Write-Output 'PASS: active Windows desktop, exact v0.5.0 GUI launch, and real WebView2 localStorage fixture read-back. No candidate was run.'
    return
}
$invalid = $valid.Clone()
$invalid['osler-admin-theme'] = 'invalid-fixture-theme'
Seed-LegacyWindow $invalid
if ((Invoke-Setup $candidate) -eq 0) { throw 'Transition accepted a deliberately invalid legacy profile.' }
Check-Sha $exe $legacyExeHash
Check-Sha $registry $registryHash
if (Test-Path -LiteralPath (Join-Path $config 'app-settings.json')) { throw 'Rejected transition wrote native settings.' }
[void](Wait-For { Running-Gui } 'The rejected transition did not leave the old app launchable.')
Close-FixtureGui

Seed-LegacyWindow $valid
if ((Invoke-Setup $candidate) -ne 0) { throw 'Candidate did not finish the offline transition.' }
Check-Sha $exe $NativeExeSha256
Check-Sha $cli $cliHash
Check-Sha $uninstaller $uninstallHash
Check-Sha $registry $registryHash
foreach ($file in $siteFiles) { Check-Sha $file $siteHashes[$file] }
$after = Get-ItemProperty -LiteralPath $key
if ($registration.UninstallString -ne $after.UninstallString -or $registration.InstallLocation -ne $after.InstallLocation) { throw 'The upgrade changed the existing uninstall/install entry.' }
$settings = Get-Content -Raw -LiteralPath (Join-Path $config 'app-settings.json') | ConvertFrom-Json
if ($settings.tauriProfileImported -ne 1 -or $settings.lang -ne 'ar' -or $settings.theme -ne 'light' -or
    $settings.projectRoot -ne $instances[1].path -or $settings.actionsInstance -ne $instances[0].path -or
    $settings.adminConsoleBase -ne 'http://localhost:3000' -or $settings.migrateRef -ne 'dev') {
    throw 'Native settings do not match the actual legacy WebView profile.'
}
if (Test-Path -LiteralPath (Join-Path $install '.osler-native-transition')) { throw 'Verified migration left its transition journal behind.' }
[void](Wait-For { Running-Gui } 'The newly installed native app did not show its window.')
$help = (& $cli --help | Out-String)
if ($LASTEXITCODE -ne 0 -or $help -notmatch 'Commands:') { throw 'The existing osler CLI no longer responds.' }
Close-FixtureGui
Start-Process -FilePath $exe | Out-Null
[void](Wait-For { Running-Gui } 'Native did not relaunch from the existing entry point.')
Write-Output 'PASS: exact old Windows install, refused transition leaves old GUI open, candidate in-place migration, actual native launch and relaunch, same CLI and uninstall entry, settings transferred, registry and instance bytes unchanged. Does not prove old live release discovery.'
