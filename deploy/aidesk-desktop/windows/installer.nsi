Unicode true
RequestExecutionLevel user
!include "MUI2.nsh"
!include "LogicLib.nsh"
!include "Sections.nsh"
!include "FileFunc.nsh"
!include "WordFunc.nsh"
Name "${PRODUCT}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${PRODUCT}_${VERSION}"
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
!define MUI_ICON "../../../aidesk-desktop/assets/AIDesk.ico"
!define MUI_UNICON "${MUI_ICON}"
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
Var OldDir
Var Update
Var Retained
Var PreviousLogin
Var PreviousShortcut
!define JOURNAL "Software\${PRODUCT}\PendingUpdate"
!define RUNONCE "Software\Microsoft\Windows\CurrentVersion\RunOnce"

; 只清理注册表指向的上一次安装，不扫描其他版本或跟随目录联接。
Function FindPreviousInstall
  ReadRegStr $0 HKCU "${UNKEY}" "InstallLocation"
  StrCmp $0 "" done
  ${GetParent} "$0" $1
  StrCmp $1 "$LOCALAPPDATA\Programs" 0 done
  StrCmp $0 "$LOCALAPPDATA\Programs\${PRODUCT}" check
  StrCpy $1 "$LOCALAPPDATA\Programs\${PRODUCT}_$OldVersion"
  StrLen $2 $1
  StrCpy $3 $0 $2
  StrCmp $3 $1 0 done
  StrCpy $3 $0 1 $2
  StrCmp $3 "" check
  StrCmp $3 "_" 0 done
  check:
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1'
  IntOp $1 $1 & 0x400
  StrCmp $1 0 0 done
  IfFileExists "$0\resources\aidesk-release.json" 0 done
  IfFileExists "$0\AIDesk.exe" 0 done
  IfFileExists "$0\Uninstall.exe" 0 done
  StrCpy $OldDir $0
  done:
FunctionEnd

!macro StopDesktop Directory Prefix
  IfFileExists "${Directory}\AIDesk.exe" 0 ${Prefix}stopped
  ClearErrors
  FileOpen $2 "${Directory}\AIDesk.exe" a
  IfErrors ${Prefix}running
  FileClose $2
  Goto ${Prefix}checkExit
  ${Prefix}running:
  ExecWait '"${Directory}\AIDesk.exe" --quit' $0
  ${Prefix}checkExit:
  StrCpy $1 300
  ${Prefix}waitExit:
    ClearErrors
    FileOpen $2 "${Directory}\AIDesk.exe" a
    IfErrors ${Prefix}waiting
    FileClose $2
    ClearErrors
    FileOpen $2 "${Directory}\runtime\aidesk-runtime.exe" a
    IfErrors ${Prefix}waiting
    FileClose $2
    Goto ${Prefix}stopped
  ${Prefix}waiting:
    Sleep 150
    IntOp $1 $1 - 1
    IntCmp $1 0 0 0 ${Prefix}waitExit
    !ifdef __UNINSTALL__
      MessageBox MB_ICONSTOP "请退出正在使用安装目录的 AIDesk 和 Host 后重试。" /SD IDOK
      SetErrorLevel 2
      Abort
    !else
      StrCpy $Retained 1
    !endif
  ${Prefix}stopped:
!macroend

!macro RegisterInstall Directory Version
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "${PRODUCT}"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${Version}"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "${Directory}\AIDesk.exe"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "${Directory}"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"${Directory}\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
  CreateShortcut "$SMPROGRAMS\${PRODUCT}.lnk" "${Directory}\AIDesk.exe"
!macroend

Function ClearJournal
  DeleteRegValue HKCU "${RUNONCE}" "${PRODUCT}Recovery"
  DeleteRegKey HKCU "${JOURNAL}"
  ClearErrors
FunctionEnd

; 试启动通过后才改写入口。切换期间断电时，由下次登录的同一安装器恢复旧入口。
Function RestorePrevious
  ReadRegStr $OldDir HKCU "${JOURNAL}" "Directory"
  ReadRegStr $OldVersion HKCU "${JOURNAL}" "Version"
  ReadRegStr $PreviousLogin HKCU "${JOURNAL}" "Login"
  ReadRegStr $PreviousShortcut HKCU "${JOURNAL}" "Shortcut"
  ClearErrors
  !insertmacro RegisterInstall "$OldDir" "$OldVersion"
  ${If} $PreviousShortcut == 1
    CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$OldDir\AIDesk.exe"
  ${EndIf}
  !ifndef TEST_BUILD
    ${If} $PreviousLogin != ""
      WriteRegStr HKCU "${RUNKEY}" "${PRODUCT}" "$PreviousLogin"
    ${EndIf}
  !endif
  IfErrors +2
    Call ClearJournal
FunctionEnd

Function Rollback
  !insertmacro StopDesktop "$INSTDIR" trial
  Call RestorePrevious
  SetOutPath "$OldDir"
  Exec '"$OldDir\AIDesk.exe" --update-rolled-back'
  SetErrorLevel 6
  Abort
FunctionEnd

Function TrialLaunch
  SetOutPath "$INSTDIR"
  ClearErrors
  Exec '"$INSTDIR\AIDesk.exe" --update-trial'
  IfErrors failed
  StrCpy $1 600
  waitReady:
    IfFileExists "$INSTDIR\.update-ready" ready
    Sleep 100
    IntOp $1 $1 - 1
    IntCmp $1 0 failed failed waitReady
  ready:
    Delete "$INSTDIR\.update-ready"
    ClearErrors
    WriteRegStr HKCU "${JOURNAL}" "Directory" "$OldDir"
    WriteRegStr HKCU "${JOURNAL}" "Version" "$OldVersion"
    WriteRegStr HKCU "${JOURNAL}" "Login" "$PreviousLogin"
    WriteRegStr HKCU "${JOURNAL}" "Shortcut" "$PreviousShortcut"
    WriteRegStr HKCU "${JOURNAL}" "Target" "$INSTDIR"
    WriteRegStr HKCU "${RUNONCE}" "${PRODUCT}Recovery" '"$EXEPATH" /S /RECOVER'
    IfErrors failed
    Return
  failed:
    !insertmacro StopDesktop "$INSTDIR" failedTrial
    Call ClearJournal
    SetOutPath "$OldDir"
    Exec '"$OldDir\AIDesk.exe" --update-rolled-back'
    SetErrorLevel 6
    Abort
FunctionEnd

Section "${PRODUCT} 主程序（必选）" Main
  SectionIn RO
  Call FindPreviousInstall
  ${If} $Update == 1
  ${AndIf} $OldDir == ""
    SetErrorLevel 7
    Abort
  ${EndIf}
  ; 直接创建独立目录，同版本重装也不覆盖已有文件。
  CreateDirectory "$LOCALAPPDATA\Programs"
  StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}_${VERSION}"
  StrCpy $1 1
  reserve:
    StrCpy $0 "$INSTDIR"
    System::Call 'kernel32::CreateDirectoryW(w r0,p0)i.r2 ?e'
    Pop $3
    StrCmp $2 0 0 prepare
    StrCmp $3 183 0 createFailed
    IntOp $1 $1 + 1
    StrCpy $INSTDIR "$LOCALAPPDATA\Programs\${PRODUCT}_${VERSION}_$1"
    Goto reserve
  createFailed:
    MessageBox MB_ICONSTOP "创建安装目录失败 (Win32 $3)：$INSTDIR" /SD IDOK
    SetErrorLevel 3
    Abort
  prepare:
  ClearErrors
  SetOutPath "$INSTDIR"
  File /r "${BUNDLE}\*.*"
  SetOutPath "$INSTDIR\resources"
  File /oname=aidesk-release.json "${WORK}\release.json"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  IfErrors 0 installed
    SetOutPath "$TEMP"
    RMDir /r "$INSTDIR"
    SetErrorLevel 4
    Abort "新版文件写入失败，未切换启动入口。"
  installed:
  ${If} $OldDir != ""
    !insertmacro StopDesktop "$OldDir" old
  ${EndIf}
  SetOutPath "$INSTDIR"
  ClearErrors
  ${If} $Update == 1
    Call TrialLaunch
  ${EndIf}
  ClearErrors
  !insertmacro RegisterInstall "$INSTDIR" "${VERSION}"
  IfErrors 0 registered
    ${If} $Update == 1
      Call Rollback
    ${EndIf}
    SetErrorLevel 4
    Abort "写入安装信息或开始菜单失败，已保留旧版。"
  registered:
SectionEnd

Section "创建桌面快捷方式" Shortcut
SectionEnd
Section /o "登录 Windows 时在后台启动" Login
SectionEnd

Section -SwitchLaunchers
  ClearErrors
  ${If} ${SectionIsSelected} ${Shortcut}
    CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$INSTDIR\AIDesk.exe"
  ${Else}
    Delete "$DESKTOP\${PRODUCT}.lnk"
  ${EndIf}
  IfErrors switchFailed
  !ifndef TEST_BUILD
    ${If} ${SectionIsSelected} ${Login}
      WriteRegStr HKCU "${RUNKEY}" "${PRODUCT}" '"$INSTDIR\AIDesk.exe" --background'
    ${Else}
      ReadRegStr $0 HKCU "${RUNKEY}" "${PRODUCT}"
      ${If} $0 != ""
        ClearErrors
        DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
        IfErrors switchFailed
      ${EndIf}
      ClearErrors
    ${EndIf}
    IfErrors switchFailed
  !endif
  Goto switched
  switchFailed:
    ${If} $Update == 1
      Call Rollback
    ${EndIf}
    SetErrorLevel 4
    Abort "更新启动入口失败，已保留旧版。"
  switched:
    ${If} $Update == 1
      Call ClearJournal
    ${EndIf}
SectionEnd

Section /o "安装 Windows 桌面服务（需要管理员权限）" Helper
  !ifndef TEST_BUILD
    StrCmp $Update 1 done
    ClearErrors
    ExecWait '"$SYSDIR\cmd.exe" /d /c ""$INSTDIR\Install-Service.cmd""' $0
    IfErrors serviceFailed
    StrCmp $0 0 done
    serviceFailed:
      MessageBox MB_ICONEXCLAMATION "主程序已安装，服务未更新。可稍后在设置中重试。" /SD IDOK
    done:
  !endif
SectionEnd

Section -CleanupPreviousInstall
  ; 启动入口已经切换，旧目录清理失败不影响安装结果。
  ${If} $OldDir != ""
  ${AndIf} $Retained != 1
    ClearErrors
    RMDir /r "$OldDir"
    ${If} ${Errors}
    ${OrIf} ${FileExists} "$OldDir\*.*"
      StrCpy $Retained 1
    ${EndIf}
  ${EndIf}
  ClearErrors
  SetErrorLevel 0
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
  ${GetOptions} $0 "/RECOVER" $1
  IfErrors normal
    ReadRegStr $2 HKCU "${JOURNAL}" "Directory"
    ReadRegStr $3 HKCU "${JOURNAL}" "Target"
    ReadRegStr $4 HKCU "${UNKEY}" "InstallLocation"
    StrCmp $2 "" finishRecovery
    StrCmp $4 $3 recover
    StrCmp $4 $2 0 finishRecovery
    recover:
      IfFileExists "$2\AIDesk.exe" 0 finishRecovery
      Call RestorePrevious
    finishRecovery:
      SetErrorLevel 0
      Quit
  normal:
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
    ${Else}
      StrCpy $PreviousShortcut 1
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 HKCU "${RUNKEY}" "${PRODUCT}"
  ${If} $0 != ""
    StrCpy $PreviousLogin $0
    !insertmacro SelectSection ${Login}
  ${EndIf}
  ${If} $Update == 1
    SectionSetFlags ${Helper} ${SF_RO}
    Return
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

Section "Uninstall"
  ; 残留版本的卸载器不能移除当前版本的启动入口。
  ReadRegStr $0 HKCU "${UNKEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" +2
  Abort "此版本已不是当前安装版本。"
  IfFileExists "$INSTDIR\resources\aidesk-release.json" +2
  Abort
  !insertmacro StopDesktop "$INSTDIR" uninstall
  SetOutPath "$TEMP"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  !ifndef TEST_BUILD
    DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
  !endif
  DeleteRegKey HKCU "${UNKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
