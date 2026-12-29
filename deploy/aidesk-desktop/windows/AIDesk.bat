@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
set "AIDESK_MANAGED_HOST=1"
if defined AIDESK_LAUNCH_DIR goto waitReady
runtime\aidesk-runtime.exe host-info >nul 2>&1
if "%ERRORLEVEL%"=="0" goto desktop

rem Only the left side owns the input pipe of this specific Host.
set "AIDESK_LAUNCH_DIR=%TEMP%\AIDesk-%RANDOM%-%RANDOM%"
mkdir "%AIDESK_LAUNCH_DIR%" || exit /b 1
.\AIDesk.bat %* | runtime\aidesk-runtime.exe host --managed >"%AIDESK_LAUNCH_DIR%\ready"
set "RESULT=%ERRORLEVEL%"
if not exist "%AIDESK_LAUNCH_DIR%\ok" set "RESULT=1"
del /q "%AIDESK_LAUNCH_DIR%\ready" "%AIDESK_LAUNCH_DIR%\ok" 2>nul
rmdir "%AIDESK_LAUNCH_DIR%"
popd
exit /b %RESULT%

:waitReady
for /l %%i in (1,1,30) do (
  rem Runtime emits LF only. FINDSTR /x expects CRLF on Windows.
  findstr /b /l /c:"@host-ready" "%AIDESK_LAUNCH_DIR%\ready" >nul 2>&1 && goto desktop
  ping -n 2 127.0.0.1 >nul
)
echo AIDesk Host startup timed out. Check the Runtime log. >&2
exit /b 1

:desktop
setlocal
set "AIDESK_LAUNCH_DIR="
start "" /wait ".\desktop\AIDesk.exe" %* 1>&2
endlocal & set "RESULT=%ERRORLEVEL%"
if defined AIDESK_LAUNCH_DIR if "%RESULT%"=="0" type nul >"%AIDESK_LAUNCH_DIR%\ok"
popd
exit /b %RESULT%
