# Throws before any install when the process has no usable user input desktop.
# A GUI process handle alone is not this proof.
$ErrorActionPreference = 'Stop'
if (!$IsWindows -or ![Environment]::UserInteractive -or (Get-Process -Id $PID).SessionId -eq 0) {
    throw 'No interactive Windows user session. This host cannot prove the window opens.'
}
if (!('OslerQaDesktop' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class OslerQaDesktop {
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr GetProcessWindowStation();
  [DllImport("user32.dll", SetLastError=true)] static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError=true)] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32.dll", SetLastError=true, CharSet=CharSet.Unicode, ExactSpelling=true)] static extern bool GetUserObjectInformationW(IntPtr handle, int index, StringBuilder text, uint length, out uint needed);
  static string Name(IntPtr handle) {
    if (handle == IntPtr.Zero) return "";
    var text = new StringBuilder(260);
    uint needed;
    return GetUserObjectInformationW(handle, 2, text, (uint)text.Capacity * 2, out needed) ? text.ToString() : "";
  }
  public static bool Ready() {
    if (!String.Equals(Name(GetProcessWindowStation()), "WinSta0", StringComparison.OrdinalIgnoreCase)) return false;
    var desktop = OpenInputDesktop(0, false, 1); // DESKTOP_READOBJECTS, no switching
    try { return String.Equals(Name(desktop), "Default", StringComparison.OrdinalIgnoreCase); }
    finally { if (desktop != IntPtr.Zero) CloseDesktop(desktop); }
  }
}
'@
}
if (![OslerQaDesktop]::Ready()) { throw 'No unlocked WinSta0/Default input desktop. No install was attempted; GUI acceptance is unverified.' }
Write-Output 'PASS: active Windows WinSta0/Default input desktop.'
