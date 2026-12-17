# Runs on the disposable fixture desktop under Windows PowerShell so the
# built-in .NET Framework UI Automation assemblies are available.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$GuiPath, [string]$FixtureFolder, [switch]$AssertArabicOnly, [switch]$ProbeProjectPicker)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName UIAutomationClient
. (Join-Path $PSScriptRoot 'window-dump.ps1')
$exe = $GuiPath
function Wait-For([scriptblock]$Test, [string]$Reason, [int]$Seconds = 35) {
    $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
    do { $found = & $Test; if ($found) { return $found }; Start-Sleep -Milliseconds 200 }
    while ([DateTime]::UtcNow -lt $deadline)
    throw $Reason
}
function Running-Gui {
    Get-Process -Name 'osler-admin' -ErrorAction SilentlyContinue | Where-Object { $_.Path -ieq $exe -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1
}
function Old-Element([scriptblock]$Match, [string]$Purpose) {
    Wait-For {
        try {
            if (!($current = Running-Gui)) { return $null }
            $root = [Windows.Automation.AutomationElement]::FromHandle($current.MainWindowHandle)
            $items = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
            foreach ($item in $items) {
                if (& $Match $item) { return $item }
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
        $null
    } "Could not find $Purpose in the actual old GUI accessibility tree."
}
function Click-OldButton([string]$Pattern, [string]$Purpose) {
    $item = Old-Element {
        param($node)
        $node.Current.ControlType -eq [Windows.Automation.ControlType]::Button -and
            $node.Current.IsEnabled -and $node.Current.Name -match $Pattern
    } $Purpose
    $invoker = $item.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)
    $invoker.Invoke()
}
function Find-ProjectDialog {
    $kids = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition)
    foreach ($k in $kids) {
        try {
            if ($k.Current.Name -match 'Select the Osler project folder|اختر مجلد مشروع أوسلر') { return $k }
        } catch [Windows.Automation.ElementNotAvailableException] { }
    }
    $null
}
function Set-OldProjectRoot([string]$Folder) {
    # The click can land while the app is still busy with its startup checks, so
    # ask again rather than failing on one attempt.
    $dialog = $null
    for ($attempt = 1; $attempt -le 4 -and !$dialog; $attempt++) {
        Click-OldButton '^Change project root$|^تغيير جذر المشروع$' 'Change project root'
        $dialog = Wait-For { Find-ProjectDialog } "The real Windows folder picker did not open (attempt $attempt)." 12
    }
    if (!$dialog) { throw 'The real Windows folder picker did not open.' }
    $editId = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationIdProperty], '1148')
    $editType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.ControlTypeProperty], [Windows.Automation.ControlType]::Edit)
    $editCondition = [Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($editId, $editType))
    $edit = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, $editCondition)
    if (!$edit) {
        $editByName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Folder:')
        $edit = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, ([Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($editByName, $editType))))
    }
    if (!$edit) { throw 'Could not identify the native folder picker edit field.' }
    $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Folder)
    # The confirm button's label is localized, so take the dialog's default
    # button by id first and only then by either wording.
    $buttonType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.ControlTypeProperty], [Windows.Automation.ControlType]::Button)
    $buttonId = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationIdProperty], '1')
    $button = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, ([Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($buttonType, $buttonId))))
    if (!$button) {
        foreach ($label in @('Select Folder', 'تحديد المجلد', 'اختيار مجلد')) {
            $byName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $label)
            $button = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, ([Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($byName, $buttonType))))
            if ($button) { break }
        }
    }
    if (!$button) { throw 'Could not find the folder picker confirm button.' }
    $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    [void](Old-Element { param($node) $node.Current.Name -eq 'Second Fixture' } 'the selected Second Fixture project')
}

if ($AssertArabicOnly) {
    [void](Old-Element { param($node) $node.Current.Name -eq 'اضبط' } 'the Arabic old GUI after the rejected transition')
    return
}
Click-OldButton '^Configure$|^اضبط$' 'Configure'
Click-OldButton '^App settings$|^إعدادات التطبيق$' 'App settings'
Click-OldButton '^Light$|^فاتحة$' 'Light theme'
Click-OldButton '^Configure$|^اضبط$' 'Configure after changing the theme'
Click-OldButton '^App settings$|^إعدادات التطبيق$' 'App settings after changing the theme'
if ($ProbeProjectPicker) {
    if (!$FixtureFolder) { throw 'The picker probe needs -FixtureFolder to select.' }
    if (!(Test-Path -LiteralPath $FixtureFolder -PathType Container)) { throw 'The fixture project folder is missing.' }
    $before = @{}
    foreach ($line in Get-TopLevelWindowDump) { $before[$line] = $true }
    Set-OldProjectRoot $FixtureFolder
    foreach ($line in Get-TopLevelWindowDump) {
        if (!$before.ContainsKey($line)) { Write-Output ('PROBE NEW WINDOW pid|class|visible|title = ' + $line) }
    }
    Write-Output 'PASS: the old app selected the fixture project through its own folder picker.'
    return
}
if ($FixtureFolder) {
    if (!(Test-Path -LiteralPath $FixtureFolder -PathType Container)) { throw 'The fixture project folder is missing.' }
    Set-OldProjectRoot $FixtureFolder
    Click-OldButton '^Configure$|^اضبط$' 'Configure after selecting the project'
    Click-OldButton '^App settings$|^إعدادات التطبيق$' 'App settings after selecting the project'
}
Click-OldButton 'العربية|RTL' 'Arabic interface language'
[void](Old-Element { param($node) $node.Current.Name -eq 'اضبط' } 'the Arabic Configure label')
Write-Output 'PASS: selected Light theme and Arabic using the real old app controls.'
if ($FixtureFolder) { Write-Output 'PASS: selected the fixture project using the native old-app picker.' }
