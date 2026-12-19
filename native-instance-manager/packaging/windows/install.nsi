!include "LogicLib.nsh"
; First-install, current-user installer for the native Osler Instance Manager.
;
; It is the shape the published v0.5.0 setup used - per user, no elevation, one
; entry under HKCU's uninstall key - so a machine that has the Tauri app is
; recognised and left alone. This installer does not perform an in-place
; transition. The old app must be uninstalled before first install.
;
; It writes what the rest of the app reads: InstallLocation (the folder the
; instance registry and the updater work from), DisplayVersion, MainBinaryName,
; and an uninstaller that removes all of it.
Unicode true
Name "Osler Instance Manager"
BrandingText "Osler Instance Manager ${VERSION}"
OutFile "${CANDIDATE_OUTPUT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails hide
ShowUninstDetails hide

!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Osler Instance Manager"
!define APP_KEY "Software\Osler\Instance Manager"

InstallDir "$LOCALAPPDATA\Programs\Osler Instance Manager"
InstallDirRegKey HKCU "${APP_KEY}" "InstallLocation"

Var ExistingVersion
Var ExistingProgram

Page instfiles
UninstPage uninstConfirm
UninstPage instfiles

Section "Install"
  ; A machine that already runs the Tauri app is not a fresh install. Copying
  ; the native app beside it would leave two windows, two uninstall entries and
  ; two answers to which one owns the instances, so this refuses and says which
  ; way that machine upgrades.
  ReadRegStr $ExistingVersion HKCU "${UNINST_KEY}" "DisplayVersion"
  ReadRegStr $ExistingProgram HKCU "${UNINST_KEY}" "MainBinaryName"
  ${If} $ExistingProgram == "osler-admin.exe"
  ${OrIf} $ExistingVersion == "0.5.0"
    ; A silent run must not wait for a dialog nobody is there to close: the
    ; exit code carries the refusal, and the rehearsal asserts on it.
    IfSilent +2
    MessageBox MB_OK|MB_ICONEXCLAMATION "The older Osler Instance Manager is installed. Close it, back up instances.json, then uninstall the old app from Windows Settings > Apps and run this installer again. Keep app data if asked. This installer did not remove or migrate anything."
    SetErrorLevel 2
    Quit
  ${EndIf}

  SetOutPath "$INSTDIR"
  File "/oname=osler-instance-manager.exe" "${CANDIDATE_GUI}"
  ; The command line ships with the window: one program to install, and the
  ; same `osler` a script already calls. It is not put on PATH - the Tauri
  ; install never was either, and a setup that silently edits PATH is a change
  ; nobody asked for.
  File "/oname=osler.exe" "${CANDIDATE_CLI}"
  FileOpen $0 "$INSTDIR\BUILD-COMMIT.txt" w
  FileWrite $0 "${BUILD_COMMIT}$\r$\n"
  FileClose $0

  CreateDirectory "$SMPROGRAMS\Osler Instance Manager"
  CreateShortCut "$SMPROGRAMS\Osler Instance Manager\Osler Instance Manager.lnk" "$INSTDIR\osler-instance-manager.exe"
  CreateShortCut "$DESKTOP\Osler Instance Manager.lnk" "$INSTDIR\osler-instance-manager.exe"

  WriteUninstaller "$INSTDIR\uninstall.exe"

  ; The row Windows shows in Apps, and the row the app, the transition and the
  ; update check read back. InstallLocation is written unquoted: this installer
  ; is the one that wrote it, so nothing has to unquote it.
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "Osler Instance Manager"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "Osler"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\osler-instance-manager.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "MainBinaryName" "osler-instance-manager.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\uninstall.exe"'
  WriteRegStr HKCU "${UNINST_KEY}" "QuietUninstallString" '"$INSTDIR\uninstall.exe" /S'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
  WriteRegStr HKCU "${APP_KEY}" "InstallLocation" "$INSTDIR"

SectionEnd

Section "Uninstall"
  Delete "$INSTDIR\osler-instance-manager.exe"
  Delete "$INSTDIR\osler.exe"
  Delete "$INSTDIR\BUILD-COMMIT.txt"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  Delete "$SMPROGRAMS\Osler Instance Manager\Osler Instance Manager.lnk"
  RMDir "$SMPROGRAMS\Osler Instance Manager"
  Delete "$DESKTOP\Osler Instance Manager.lnk"
  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "${APP_KEY}"
SectionEnd
