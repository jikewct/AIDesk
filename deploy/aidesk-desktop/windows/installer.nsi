Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "Sections.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
Name "${PRODUCT}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}"
!ifdef TEST_BUILD
SetCompressor zlib
!else
SetCompressor /SOLID lzma
SetCompressorDictSize 32
!endif
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${PRODUCT}"
VIAddVersionKey "FileDescription" "${PRODUCT} 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "AIDesk"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PRODUCT}"
!define RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define MUI_ABORTWARNING
!define MUI_COMPONENTSPAGE_SMALLDESC
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\AIDesk.exe"
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Var OldVersion
Var Stage
Var Backup
Var Update

!macro StopDesktop
  IfFileExists "$INSTDIR\AIDesk.exe" 0 stopped
  ClearErrors
  FileOpen $2 "$INSTDIR\AIDesk.exe" a
  IfErrors running
  FileClose $2
  Goto checkExit
  running:
  ExecWait '"$INSTDIR\AIDesk.exe" --quit' $0
  checkExit:
  StrCpy $1 300
  waitExit:
    ClearErrors
    FileOpen $2 "$INSTDIR\AIDesk.exe" a
    IfErrors waiting
    FileClose $2
    ClearErrors
    FileOpen $2 "$INSTDIR\runtime\aidesk-runtime.exe" a
    IfErrors waiting
    FileClose $2
    Goto stopped
  waiting:
    Sleep 150
    IntOp $1 $1 - 1
    IntCmp $1 0 0 0 waitExit
    MessageBox MB_ICONSTOP "请退出正在使用安装目录的 AIDesk 和 Host 后重试。" /SD IDOK
    !ifndef __UNINSTALL__
      StrCmp $Stage "" +2
      RMDir /r "$Stage"
    !endif
    SetErrorLevel 2
    Abort
  stopped:
!macroend

Section "${PRODUCT} 主程序（必选）" Main
  SectionIn RO
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}"
  StrCpy $Stage "$INSTDIR.new"
  StrCpy $Backup "$INSTDIR.previous"
  IfFileExists "$Stage\*.*" conflict
  IfFileExists "$Backup\*.*" conflict
  IfFileExists "$INSTDIR\*.*" 0 prepare
  IfFileExists "$INSTDIR\resources\aidesk-release.json" prepare
  conflict:
    MessageBox MB_ICONSTOP "安装目录已有未知文件或上次更新没有完成，请检查 $INSTDIR 及其相邻目录。" /SD IDOK
    SetErrorLevel 3
    Abort
  prepare:
  SetOutPath "$Stage"
  SetOverwrite on
  File /r "${BUNDLE}\*.*"
  SetOutPath "$Stage\resources"
  File /oname=aidesk-release.json "${WORK}\release.json"
  WriteUninstaller "$Stage\Uninstall.exe"
  SetOutPath "$TEMP"
  !insertmacro StopDesktop
  ClearErrors
  IfFileExists "$INSTDIR\*.*" 0 activate
  Rename "$INSTDIR" "$Backup"
  IfErrors failed
  activate:
  Rename "$Stage" "$INSTDIR"
  IfErrors 0 activated
  Rename "$Backup" "$INSTDIR"
  failed:
    RMDir /r "$Stage"
    SetErrorLevel 4
    Abort "无法替换程序，请关闭 AIDesk 后重试。"
  activated:
  IfFileExists "$Backup\resources\aidesk-release.json" 0 +2
  RMDir /r "$Backup"
  SetOutPath "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\AIDesk.exe"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "$INSTDIR\AIDesk.exe"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  !ifndef TEST_BUILD
    DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
  !endif
SectionEnd

Section "创建桌面快捷方式" Shortcut
  CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\AIDesk.exe"
SectionEnd
Section /o "登录 Windows 时在后台启动" Login
  !ifndef TEST_BUILD
    WriteRegStr HKCU "${RUNKEY}" "${PRODUCT}" '"$INSTDIR\AIDesk.exe" --background'
  !endif
SectionEnd
Section /o "安装 Windows 桌面服务（需要管理员权限）" Helper
  !ifndef TEST_BUILD
    ClearErrors
    ExecWait '"$SYSDIR\cmd.exe" /d /c ""$INSTDIR\Install-Service.cmd""' $0
    IfErrors serviceFailed
    StrCmp $0 0 done
    serviceFailed:
      MessageBox MB_ICONEXCLAMATION "主程序已安装，服务未更新。可稍后在设置中重试。" /SD IDOK
    done:
  !endif
SectionEnd

!insertmacro MUI_FUNCTION_DESCRIPTION_BEGIN
!insertmacro MUI_DESCRIPTION_TEXT ${Main} "当前用户安装。升级会关闭 AIDesk 并保留账号、设备身份、项目和设置。"
!insertmacro MUI_DESCRIPTION_TEXT ${Shortcut} "在当前用户桌面创建快捷方式。"
!insertmacro MUI_DESCRIPTION_TEXT ${Login} "登录后只启动托盘和后台 Host，不打开主窗口。"
!insertmacro MUI_DESCRIPTION_TEXT ${Helper} "支持锁屏、UAC 和管理员窗口控制。取消授权不影响主程序。未勾选时保留现有服务。"
!insertmacro MUI_FUNCTION_DESCRIPTION_END

Function .onInit
  System::Call 'kernel32::CreateMutexW(p0,i0,w "Local\${PRODUCT}Installer")p.r0 ?e'
  Pop $1
  StrCmp $1 183 0 +2
  Abort
  ReadRegStr $OldVersion HKCU "${UNKEY}" "DisplayVersion"
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  IfErrors +2
  StrCpy $Update 1
  ${If} $OldVersion != ""
    ${VersionCompare} "$OldVersion" "${VERSION}" $0
    ${If} $0 == 1
      MessageBox MB_ICONSTOP "已安装更高版本，已取消降级。" /SD IDOK
      SetErrorLevel 5
      Abort
    ${EndIf}
    ${IfNot} ${FileExists} "$DESKTOP\${PRODUCT}.lnk"
      !insertmacro UnselectSection ${Shortcut}
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 HKCU "${RUNKEY}" "${PRODUCT}"
  ${If} $0 != ""
    !insertmacro SelectSection ${Login}
  ${EndIf}
  !ifdef TEST_BUILD
    SectionSetFlags ${Helper} ${SF_RO}
    SectionSetFlags ${Login} ${SF_RO}
  !else
    ReadRegStr $0 HKLM "SYSTEM\CurrentControlSet\Services\AIDeskDesktop" "ImagePath"
    ${If} $0 != ""
      SectionSetText ${Helper} "更新已安装的 Windows 桌面服务（需管理员权限）"
      nsExec::ExecToStack `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "if ((Get-FileHash -LiteralPath ([IO.Path]::Combine([Environment]::GetEnvironmentVariable('ProgramW6432'),'AIDesk Desktop Service','aidesk-runtime.exe'))).Hash -eq '${RUNTIME_HASH}') {exit 0};exit 1"`
      Pop $0
      Pop $1
      ${If} $0 == 0
        SectionSetText ${Helper} "Windows 桌面服务（已是随包版本）"
        SectionSetFlags ${Helper} ${SF_RO}
      ${EndIf}
    ${EndIf}
  !endif
FunctionEnd

Function .onInstSuccess
  ${If} $Update == 1
    Exec '"$INSTDIR\AIDesk.exe"'
  ${EndIf}
FunctionEnd

Section "Uninstall"
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}"
  IfFileExists "$INSTDIR\resources\aidesk-release.json" +2
  Abort
  !insertmacro StopDesktop
  SetOutPath "$TEMP"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  !ifndef TEST_BUILD
    DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
  !endif
  DeleteRegKey HKCU "${UNKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
