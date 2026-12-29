@echo off
setlocal
set "AIDESK_SERVICE_RUNTIME=%~dp0runtime\aidesk-runtime.exe"
if not exist "%AIDESK_SERVICE_RUNTIME%" exit /b 1
powershell.exe -NoProfile -Command "$p = Start-Process -FilePath $env:AIDESK_SERVICE_RUNTIME -ArgumentList 'windows-service','uninstall' -Verb RunAs -Wait -PassThru -ErrorAction Stop; exit $p.ExitCode"
exit /b %ERRORLEVEL%
