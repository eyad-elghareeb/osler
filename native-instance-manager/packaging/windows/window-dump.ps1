# Shared fixture helper. Lists every top-level window on this desktop, including
# hidden ones, so a window that opened but stayed out of the accessibility tree
# is still visible as evidence instead of looking like nothing happened.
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
