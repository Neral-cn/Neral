Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID lzma
SetOverwrite on

!include "MUI2.nsh"
!include "x64.nsh"
!include "${PAYLOAD_MANIFEST}"

!define UNINSTALL_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Neral"

Name "Neral v${APP_VERSION} NetworkUI"
OutFile "${SETUP_PATH}"
InstallDir "$LOCALAPPDATA\Programs\Neral"
InstallDirRegKey HKCU "${UNINSTALL_KEY}" "InstallLocation"

Icon "${NERAL_ICON}"
UninstallIcon "${NERAL_ICON}"
!define MUI_ICON "${NERAL_ICON}"
!define MUI_UNICON "${NERAL_ICON}"

VIProductVersion "${APP_VERSION_QUAD}"
VIAddVersionKey "ProductName" "Neral"
VIAddVersionKey "FileDescription" "Neral v${APP_VERSION} Setup"
VIAddVersionKey "FileVersion" "${APP_VERSION}"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "LegalCopyright" "Neral"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

!macro CheckNeralClosed
  ${If} ${FileExists} "$INSTDIR\Neral.exe"
    System::Call 'kernel32::CreateFileW(w "$INSTDIR\Neral.exe", i 0x40000000, i 7, p 0, i 3, i 0x80, p 0) p.r0'
    ${If} $0 == -1
      MessageBox MB_OK|MB_ICONSTOP "请先关闭 Neral，再继续安装或卸载。" /SD IDOK
      SetErrorLevel 1
      Abort
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

Function .onInit
  SetShellVarContext current
  ${IfNot} ${RunningX64}
    MessageBox MB_OK|MB_ICONSTOP "Neral requires 64-bit Windows."
    Abort
  ${EndIf}
FunctionEnd

Section "Neral"
  SetShellVarContext current
  !insertmacro CheckNeralClosed
  ClearErrors
  SetOutPath "$INSTDIR"
  IfErrors filesFailed
  File /r "${PAYLOAD_ROOT}\*"
  IfErrors filesFailed
  ClearErrors
  !insertmacro RemovePreviousFrontendAssets
  ClearErrors

  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors registrationFailed

  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayName" "Neral"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayVersion" "${APP_VERSION}"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "Publisher" "Neral"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "DisplayIcon" "$INSTDIR\Neral.exe,0"
  WriteRegStr HKCU "${UNINSTALL_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "NoRepair" 1
  WriteRegDWORD HKCU "${UNINSTALL_KEY}" "EstimatedSize" ${PAYLOAD_KIB}
  IfErrors registrationFailed

  SetOutPath "$INSTDIR"
  CreateShortCut "$DESKTOP\Neral.lnk" "$INSTDIR\Neral.exe" "" "$INSTDIR\Neral.exe" 0
  IfErrors shortcutFailed

  ; 注册产品自身的 neral: 邀请链接处理程序（当前用户，无需管理员权限）。
  WriteRegStr HKCU "Software\Classes\neral" "" "URL:Neral invite"
  WriteRegStr HKCU "Software\Classes\neral" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\neral\DefaultIcon" "" "$INSTDIR\Neral.exe,0"
  WriteRegStr HKCU "Software\Classes\neral\shell\open\command" "" '"$INSTDIR\Neral.exe" "%1"'
  IfErrors registrationFailed
  Goto installDone

  filesFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法写入 Neral 程序文件。请关闭 Neral 后重试。" /SD IDOK
    SetErrorLevel 10
    Abort
  registrationFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法写入 Neral 的安装信息。" /SD IDOK
    SetErrorLevel 11
    Abort
  shortcutFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法创建 Neral 桌面快捷方式。" /SD IDOK
    SetErrorLevel 12
    Abort
  installDone:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !insertmacro CheckNeralClosed
  !insertmacro RemoveNeralPayload
  IfFileExists "$INSTDIR\Neral.exe" uninstallFailed
  Delete "$DESKTOP\Neral.lnk"
  ; 只删除本产品写入的 neral: 注册；如果已被其他程序改写则保留。
  ReadRegStr $0 HKCU "Software\Classes\neral\shell\open\command" ""
  StrCmp $0 '"$INSTDIR\Neral.exe" "%1"' 0 neralProtocolKept
  DeleteRegKey HKCU "Software\Classes\neral"
  neralProtocolKept:
  DeleteRegKey HKCU "${UNINSTALL_KEY}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  Goto uninstallDone

  uninstallFailed:
    MessageBox MB_OK|MB_ICONSTOP "无法卸载正在运行的 Neral。请关闭 Neral 后重试。" /SD IDOK
    SetErrorLevel 1
    Abort
  uninstallDone:
SectionEnd
