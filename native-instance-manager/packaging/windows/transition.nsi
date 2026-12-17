!include "LogicLib.nsh"
; One-shot, current-user transition. No unrelated install entries, no new
; destination and no changes to an unrecognized installation. The existing
; registered app, CLI, shortcuts and uninstaller keep their original paths.
Unicode true
Name "Osler Instance Manager Update"
OutFile "${CANDIDATE_OUTPUT}"
RequestExecutionLevel user
SetCompressor /SOLID lzma
ShowInstDetails hide
AutoCloseWindow true

Page instfiles

Section
  InitPluginsDir
  SetOutPath "$PLUGINSDIR"
  File /oname=candidate.exe "${CANDIDATE_GUI}"
  File /oname=osler-profile-bridge.exe "${PROFILE_BRIDGE}"
  File /oname=osler-windows-transition.exe "${TRANSITION_CONTROLLER}"
  nsExec::ExecToStack /TIMEOUT=160000 '"$PLUGINSDIR\osler-windows-transition.exe"'
  Pop $0
  Pop $1
  ${If} $0 != "0"
    IfSilent +2
    MessageBox MB_OK|MB_ICONEXCLAMATION "Osler could not complete the update. $1"
    SetErrorLevel 1
    Quit
  ${EndIf}
  SetErrorLevel 0
SectionEnd
