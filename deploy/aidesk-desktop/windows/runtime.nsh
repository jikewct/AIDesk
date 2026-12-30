!define RUNTIME_DIR "$LOCALAPPDATA\Programs\${PRODUCT}-Runtime"
!define RUNTIME "${RUNTIME_DIR}\aidesk-runtime.exe"
Var PreviousHash

; 通过环境变量传递路径，避免把用户目录名当作 PowerShell 代码执行。
Function RuntimeHash
  Pop $0
  System::Call 'kernel32::SetEnvironmentVariableW(w "AIDESK_HASH_FILE", w r0)i.r1'
  StrCmp $1 0 failed
  nsExec::ExecToStack /TIMEOUT=30000 `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "[Console]::Write((Get-FileHash -LiteralPath $$env:AIDESK_HASH_FILE -Algorithm SHA256 -ErrorAction Stop).Hash)"`
  Pop $0
  Pop $1
  StrCmp $0 0 0 failed
  StrLen $0 $1
  StrCmp $0 64 0 failed
  Push $1
  Return
  failed:
    Push ""
FunctionEnd

; 不重命名目录。写入前检查目标，备份到本次新建的版本目录，备份校验成功才登记恢复信息。
Function PrepareRuntime
  ClearErrors
  CreateDirectory "${RUNTIME_DIR}"
  IfErrors failed
  StrCpy $0 "${RUNTIME_DIR}"
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1'
  IntOp $1 $1 & 0x400
  StrCmp $1 0 0 failed
  Push "$INSTDIR\runtime\aidesk-runtime.exe"
  Call RuntimeHash
  Pop $0
  StrCmp $0 "${RUNTIME_HASH}" 0 failed
  StrCpy $PreviousHash "absent"
  StrCpy $0 "${RUNTIME}"
  System::Call 'kernel32::GetFileAttributesW(w r0)i.r1 ?e'
  Pop $2
  ${If} $1 == -1
    StrCmp $2 2 ready failed
  ${EndIf}
  IntOp $1 $1 & 0x400
  StrCmp $1 0 0 failed
  Push "${RUNTIME}"
  Call RuntimeHash
  Pop $PreviousHash
  StrCmp $PreviousHash "" failed
  StrCpy $0 "${RUNTIME}"
  StrCpy $1 "$INSTDIR\.runtime-backup"
  System::Call 'kernel32::CopyFileW(w r0,w r1,i 1)i.r2'
  StrCmp $2 0 failed
  Push "$INSTDIR\.runtime-backup"
  Call RuntimeHash
  Pop $0
  StrCmp $0 $PreviousHash 0 failed
  ready:
    ClearErrors
    Return
  failed:
    SetErrors
FunctionEnd

; 覆盖失败可能已截断目标文件。回滚和断电恢复都要先验证备份，再覆盖、回读校验。
Function RestoreRuntime
  StrCmp $PreviousHash "" restored ; 兼容只有启动入口的旧恢复记录
  StrCmp $PreviousHash "absent" remove
  Push "${RUNTIME}"
  Call RuntimeHash
  Pop $0
  StrCmp $0 $PreviousHash restored
  StrCpy $3 "$INSTDIR\.runtime-backup"
  Push $3
  Call RuntimeHash
  Pop $0
  StrCmp $0 $PreviousHash copy
  ; 备份损坏时只接受与升级前摘要完全相同的旧版随包文件。
  StrCpy $3 "$OldDir\runtime\aidesk-runtime.exe"
  Push $3
  Call RuntimeHash
  Pop $0
  StrCmp $0 $PreviousHash 0 failed
  copy:
  StrCpy $0 $3
  StrCpy $1 "${RUNTIME}"
  System::Call 'kernel32::CopyFileW(w r0,w r1,i 0)i.r2'
  StrCmp $2 0 failed
  Push "${RUNTIME}"
  Call RuntimeHash
  Pop $0
  StrCmp $0 $PreviousHash restored failed
  remove:
    ClearErrors
    Delete "${RUNTIME}"
    IfErrors failed
    RMDir "${RUNTIME_DIR}"
  restored:
    ClearErrors
    Return
  failed:
    SetErrors
FunctionEnd

Function InstallRuntime
  StrCmp $PreviousHash "${RUNTIME_HASH}" installed
  StrCpy $0 "$INSTDIR\runtime\aidesk-runtime.exe"
  StrCpy $1 "${RUNTIME}"
  System::Call 'kernel32::CopyFileW(w r0,w r1,i 0)i.r2'
  StrCmp $2 0 failed
  Push "${RUNTIME}"
  Call RuntimeHash
  Pop $0
  StrCmp $0 "${RUNTIME_HASH}" 0 failed
  installed:
    ClearErrors
    Return
  failed:
    SetErrors
FunctionEnd
