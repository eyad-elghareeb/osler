# Runs on the disposable fixture desktop under Windows PowerShell so the
# built-in .NET Framework UI Automation assemblies are available.
[CmdletBinding()]
param([Parameter(Mandatory=$true)][string]$GuiPath, [string]$FixtureFolder, [switch]$AssertArabicOnly, [switch]$ProbeProjectPicker)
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
# Every top-level window on this desktop, including hidden ones, so a picker
# that opened but stayed off the accessibility tree is still visible as evidence.
function Get-TopLevelWindowDump {
    if (!('OslerProbeWindows' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class OslerProbeWindows {
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    public static string[] Dump() {
        var list = new List<string>();
        EnumWindows((h, l) => {
            var title = new StringBuilder(512); GetWindowTextW(h, title, 512);
            var cls = new StringBuilder(256); GetClassNameW(h, cls, 256);
            uint pid; GetWindowThreadProcessId(h, out pid);
            list.Add(pid.ToString() + "|" + cls.ToString() + "|" + IsWindowVisible(h).ToString() + "|" + title.ToString());
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
}
'@
    }
    [OslerProbeWindows]::Dump()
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
if ($ProbeProjectPicker) {
    $before = @{}
    foreach ($line in Get-TopLevelWindowDump) { $before[$line] = $true }
    Click-OldButton '^Change project root$' 'Change project root'
    Write-Output 'PROBE: clicked Change project root on the real old App settings page; watching every top-level window for 60s.'
    $seen = @{}
    $deadline = [DateTime]::UtcNow.AddSeconds(60)
    do {
        foreach ($line in Get-TopLevelWindowDump) {
            if (!$before.ContainsKey($line) -and !$seen.ContainsKey($line)) {
                $seen[$line] = $true
                Write-Output ('PROBE NEW WINDOW pid|class|visible|title = ' + $line)
            }
        }
        Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($current = Running-Gui) {
        try {
            $root = [Windows.Automation.AutomationElement]::FromHandle($current.MainWindowHandle)
            $items = $root.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)
            foreach ($item in $items) {
                try {
                    $name = $item.Current.Name
                    if ($name -and ($name -match '(?i)error|fail|could not|denied|refus|تعذر|خطأ')) {
                        Write-Output ('PROBE APP TEXT: ' + $name)
                    }
                } catch [Windows.Automation.ElementNotAvailableException] { }
            }
        } catch [Windows.Automation.ElementNotAvailableException] { }
    } else {
        Write-Output 'PROBE APP TEXT: the old GUI no longer has a window handle.'
    }
    Write-Output ('PROBE: {0} new top-level window(s) appeared in 60s.' -f $seen.Count)
    return
}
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
