@echo off
"%~dp0..\..\target\debug\aidesk-runtime.exe" --server https://47.122.109.66 --no-proxy %*
exit /b %errorlevel%
