@echo off
setlocal
cd /d "%~dp0"
set "KEEP_PASSIVE=1"
set "HOTLINE_FOOTER_PASSIVE=1"
rem 2026-11-30: 8789 reads the 352-card pool. Delete this line to fall back to the shipped 171 cards.
set "EMOTION_CARDS_FILE=D:\Backup\Documents\deepseek-harness\default-workspace\corpus-2026\emotion\cards_v3.jsonl"
set "LOGDIR=D:\Backup\Documents\deepseek-harness\default-workspace\corpus-2026\emotion"
set "NODE=C:\Program Files\nodejs\node.exe"
curl -s -m 2 http://127.0.0.1:8789/health | findstr /C:"\"ok\":true" >nul 2>&1
if not errorlevel 1 exit /b 0
start "" /min cmd /c ""%NODE%" emotion-http.mjs 1>>"%LOGDIR%\_app8789_out.log" 2>>"%LOGDIR%\_app8789_err.log""
exit /b 0
