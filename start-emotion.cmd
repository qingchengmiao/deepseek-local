@echo off
setlocal
cd /d "%~dp0"
set "KEEP_PASSIVE=1"
set "HOTLINE_FOOTER_PASSIVE=1"
set "LOGDIR=D:\Backup\Documents\deepseek-harness\default-workspace\corpus-2026\emotion"
set "NODE=C:\Program Files\nodejs\node.exe"
curl -s -m 2 http://127.0.0.1:8789/health | findstr /C:"\"ok\":true" >nul 2>&1
if not errorlevel 1 exit /b 0
start "" /min cmd /c ""%NODE%" emotion-http.mjs 1>>"%LOGDIR%\_app8789_out.log" 2>>"%LOGDIR%\_app8789_err.log""
exit /b 0
