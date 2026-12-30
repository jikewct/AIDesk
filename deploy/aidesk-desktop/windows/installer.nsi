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

!include "runtime.nsh"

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
    IfFileExists "${Directory}\runtime\aidesk-runtime.exe" 0 ${Prefix}fixed
    FileOpen $2 "${Directory}\runtime\aidesk-runtime.exe" a
    IfErrors ${Prefix}waiting
    FileClose $2
    ${Prefix}fixed:
    !if "${Prefix}" == "pending"
      ; 登录恢复时旧版可能已自启，等下一个 StopDesktop 请求它退出后再检查共享文件。
      Goto ${Prefix}stopped
    !endif
    IfFileExists "${RUNTIME}" 0 ${Prefix}stopped
    FileOpen $2 "${RUNTIME}" a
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
  ; 先移除恢复标志，再删除备份。提交失败时仍可完整回退。
  ClearErrors
  DeleteRegValue HKCU "${JOURNAL}" "Target"
  IfErrors failed
  DeleteRegValue HKCU "${RUNONCE}" "${PRODUCT}Recovery"
  DeleteRegKey HKCU "${JOURNAL}"
  Delete "$INSTDIR\.runtime-backup"
  ClearErrors
  failed:
FunctionEnd

Function BeginUpgrade
  ClearErrors
  WriteRegStr HKCU "${JOURNAL}" "Directory" "$OldDir"
  WriteRegStr HKCU "${JOURNAL}" "Version" "$OldVersion"
  WriteRegStr HKCU "${JOURNAL}" "Login" "$PreviousLogin"
  WriteRegStr HKCU "${JOURNAL}" "Shortcut" "$PreviousShortcut"
  WriteRegStr HKCU "${JOURNAL}" "RuntimeHash" "$PreviousHash"
  WriteRegStr HKCU "${RUNONCE}" "${PRODUCT}Recovery" '"$EXEPATH" /S /RECOVER'
  IfErrors failed
  WriteRegStr HKCU "${JOURNAL}" "Target" "$INSTDIR"
  IfErrors failed
  Return
  failed:
    DeleteRegValue HKCU "${RUNONCE}" "${PRODUCT}Recovery"
    DeleteRegKey HKCU "${JOURNAL}"
    SetErrors
FunctionEnd

; 试运行失败、切换入口失败和登录恢复共用同一条恢复路径。
Function RestorePrevious
  ReadRegStr $OldDir HKCU "${JOURNAL}" "Directory"
  ReadRegStr $OldVersion HKCU "${JOURNAL}" "Version"
  ReadRegStr $PreviousLogin HKCU "${JOURNAL}" "Login"
  ReadRegStr $PreviousShortcut HKCU "${JOURNAL}" "Shortcut"
  ReadRegStr $PreviousHash HKCU "${JOURNAL}" "RuntimeHash"
  StrCmp $Retained 1 retry
  Call RestoreRuntime
  IfErrors retry
  ClearErrors
  !insertmacro RegisterInstall "$OldDir" "$OldVersion"
  ${If} $PreviousShortcut == 1
    CreateShortcut "$DESKTOP\${PRODUCT}.lnk" "$OldDir\AIDesk.exe"
  ${ElseIf} ${FileExists} "$DESKTOP\${PRODUCT}.lnk"
    Delete "$DESKTOP\${PRODUCT}.lnk"
  ${EndIf}
  IfErrors retry
  !ifndef TEST_BUILD
    ${If} $PreviousLogin != ""
      WriteRegStr HKCU "${RUNKEY}" "${PRODUCT}" "$PreviousLogin"
    ${Else}
      ReadRegStr $0 HKCU "${RUNKEY}" "${PRODUCT}"
      ClearErrors
      ${If} $0 != ""
        DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
      ${EndIf}
    ${EndIf}
    IfErrors retry
  !endif
  Call ClearJournal
  IfErrors retry
  Return
  retry:
    WriteRegStr HKCU "${RUNONCE}" "${PRODUCT}Recovery" '"$EXEPATH" /S /RECOVER'
    MessageBox MB_ICONSTOP "暂时无法恢复旧版。已保留备份，请关闭占用程序后重新运行安装包或重新登录。" /SD IDOK
    SetErrorLevel 8
    Quit
FunctionEnd

Function RestartPrevious
  SetOutPath "$OldDir"
  ClearErrors
  Exec '"$OldDir\AIDesk.exe" --update-rolled-back'
  IfErrors 0 restarted
    SetErrorLevel 8
    Abort "旧版文件已保留，未能自动启动，请手动打开 AIDesk。"
  restarted:
  SetErrorLevel 6
  Abort "更新未完成，已恢复原版本。"
FunctionEnd

Function Rollback
  ${If} $OldDir != ""
    !insertmacro StopDesktop "$INSTDIR" trial
    Call RestorePrevious
    Call RestartPrevious
  ${Else}
    Call RestoreRuntime
    SetErrorLevel 4
    Abort "安装失败，请检查文件占用和写入权限。"
  ${EndIf}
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
    Return
  failed:
    Call Rollback
FunctionEnd

Section "${PRODUCT} 主程序（必选）" Main
  SectionIn RO
  Call FindPreviousInstall
  ${If} $OldDir == ""
    ${If} $Update == 1
    ${OrIf} $OldVersion != ""
      SetErrorLevel 7
      Abort "未能确认原安装目录，已停止升级。"
    ${EndIf}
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
    ${If} $Retained == 1
      Call RestartPrevious
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"
  Call PrepareRuntime
  IfErrors prepareFailed
  ${If} $OldDir != ""
    Call BeginUpgrade
    IfErrors prepareFailed
  ${EndIf}
  Call InstallRuntime
  IfErrors rollback
  ${If} $OldDir != ""
    Call TrialLaunch
  ${EndIf}
  ClearErrors
  !insertmacro RegisterInstall "$INSTDIR" "${VERSION}"
  IfErrors rollback registered
  prepareFailed:
    ${If} $OldDir != ""
      Call RestartPrevious
    ${EndIf}
    SetErrorLevel 4
    Abort "Runtime 校验或备份失败，未覆盖原文件。"
  rollback:
    Call Rollback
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
    Call Rollback
  switched:
    ${If} $OldDir != ""
      Call ClearJournal
      IfErrors switchFailed
    ${Else}
      Delete "$INSTDIR\.runtime-backup"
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
  ; 登录恢复或下次手动安装时，先处理未提交的升级，禁止覆盖尚未恢复的备份。
  ReadRegStr $3 HKCU "${JOURNAL}" "Target"
  ${If} $3 != ""
    ReadRegStr $2 HKCU "${JOURNAL}" "Directory"
    ReadRegStr $4 HKCU "${UNKEY}" "InstallLocation"
    StrCmp $2 "" invalidRecovery
    StrCmp $4 $3 recover
    StrCmp $4 $2 0 invalidRecovery
    recover:
      IfFileExists "$2\AIDesk.exe" 0 invalidRecovery
      StrCpy $INSTDIR $3
      StrCpy $OldDir $2
      !insertmacro StopDesktop "$INSTDIR" pending
      !insertmacro StopDesktop "$OldDir" previous
      Call RestorePrevious
      StrCpy $Retained ""
      StrCpy $OldDir ""
      Goto recovered
    invalidRecovery:
      SetErrorLevel 8
      Quit
  ${EndIf}
  recovered:
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/RECOVER" $1
  IfErrors normal
    SetErrorLevel 0
    Quit
  normal:
  StrCpy $PreviousLogin ""
  StrCpy $PreviousShortcut ""
  ReadRegStr $OldVersion HKCU "${UNKEY}" "DisplayVersion"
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

Function un.onInit
  System::Call 'kernel32::CreateMutexW(p0,i0,w "Local\${PRODUCT}Installer")p.r0 ?e'
  Pop $1
  StrCmp $1 183 0 +2
  Abort
FunctionEnd

Section "Uninstall"
  ; 残留版本的卸载器不能移除当前版本的启动入口。
  ReadRegStr $0 HKCU "${UNKEY}" "InstallLocation"
  StrCmp $0 "$INSTDIR" +2
  Abort "此版本已不是当前安装版本。"
  IfFileExists "$INSTDIR\resources\aidesk-release.json" +2
  Abort
  ReadRegStr $0 HKCU "${JOURNAL}" "Target"
  StrCmp $0 "" +2
  Abort "请先重新运行安装程序完成升级恢复。"
  !insertmacro StopDesktop "$INSTDIR" uninstall
  ClearErrors
  Delete "${RUNTIME}"
  IfErrors 0 +2
  Abort "无法移除 Runtime，请关闭占用程序后重试。"
  RMDir "${RUNTIME_DIR}"
  SetOutPath "$TEMP"
  Delete "$SMPROGRAMS\${PRODUCT}.lnk"
  Delete "$DESKTOP\${PRODUCT}.lnk"
  !ifndef TEST_BUILD
    DeleteRegValue HKCU "${RUNKEY}" "${PRODUCT}"
  !endif
  DeleteRegKey HKCU "${UNKEY}"
  RMDir /r "$INSTDIR"
SectionEnd
