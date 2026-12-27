@echo off
"%~dp0..\..\target\debug\aidesk-runtime.exe" --server http://47.122.109.66:8080 --no-proxy %*
exit /b %errorlevel%
