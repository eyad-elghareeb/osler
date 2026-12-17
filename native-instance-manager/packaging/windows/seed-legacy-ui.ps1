# Runs on the disposable fixture desktop under Windows PowerShell so the
# built-in .NET Framework UI Automation assemblies are available.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$GuiPath, [string]$FixtureFolder, [switch]$AssertArabicOnly)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName UIAutomationClient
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
function Set-OldProjectRoot([string]$Folder) {
    Click-OldButton '^Change project root$' 'Change project root'
    $dialogTitle = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Select the Osler project folder')
    $dialog = Wait-For {
        [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, $dialogTitle)
    } 'The real Windows folder picker did not open.'
    $editId = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::AutomationIdProperty, '1148')
    $editType = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Edit)
    $editCondition = [Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($editId, $editType))
    $edit = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, $editCondition)
    if (!$edit) {
        $editByName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Folder:')
        $edit = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, ([Windows.Automation.AndCondition]::new([Windows.Automation.Condition[]]@($editByName, $editType))))
    }
    if (!$edit) { throw 'Could not identify the native folder picker edit field.' }
    $edit.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Folder)
    $select = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Select Folder')
    $button = $dialog.FindFirst([Windows.Automation.TreeScope]::Descendants, $select)
    if (!$button) { throw 'Could not find Select Folder in the actual picker.' }
    $button.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    [void](Old-Element { param($node) $node.Current.Name -eq 'Second Fixture' } 'the selected Second Fixture project')
}

if ($AssertArabicOnly) {
    [void](Old-Element { param($node) $node.Current.Name -eq 'اضبط' } 'the Arabic old GUI after the rejected transition')
    return
}
Click-OldButton '^Configure$' 'Configure'
Click-OldButton '^App settings$' 'App settings'
Click-OldButton '^Light$' 'Light theme'
Click-OldButton '^Configure$' 'Configure after changing the theme'
Click-OldButton '^App settings$' 'App settings after changing the theme'
if ($FixtureFolder) {
    if (!(Test-Path -LiteralPath $FixtureFolder -PathType Container)) { throw 'The fixture project folder is missing.' }
    Set-OldProjectRoot $FixtureFolder
    Click-OldButton '^Configure$' 'Configure after selecting the project'
    Click-OldButton '^App settings$' 'App settings after selecting the project'
}
Click-OldButton 'العربية|RTL' 'Arabic interface language'
[void](Old-Element { param($node) $node.Current.Name -eq 'اضبط' } 'the Arabic Configure label')
Write-Output 'PASS: selected Light theme and Arabic using the real old app controls.'
if ($FixtureFolder) { Write-Output 'PASS: selected the fixture project using the native old-app picker.' }
