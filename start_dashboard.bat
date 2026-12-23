@echo off
setlocal
cd /d "%~dp0"
title Agent Hub
set "CSC=%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
set "TRAY=tray\AgentHubTray.exe"
if /i "%~1"=="--console" goto :console

rem Build the tray program the first time, and again when its source is newer.
set "NEWEST="
for /f "delims=" %%F in ('dir /b /o:d tray\AgentHubTray.* 2^>nul') do set "NEWEST=%%F"
if /i "%NEWEST%"=="AgentHubTray.cs" if exist "%CSC%" (
  echo Preparing the Agent Hub tray icon...
  "%CSC%" /nologo /optimize /target:winexe /out:"%TRAY%" /r:System.Drawing.dll /r:System.Windows.Forms.dll tray\AgentHubTray.cs
)
if not exist "%TRAY%" goto :console
start "" "%TRAY%" %*
exit /b 0

:console
title Agent Hub Dashboard - keep this window open
echo Keep this window open. Closing it stops Agent Hub and cancels any agent that is still answering.
echo.
set "ELECTRON_RUN_AS_NODE=1"
set "AGY_EXE=%LOCALAPPDATA%\Programs\antigravity\Antigravity.exe"
start "" http://127.0.0.1:8790
if exist "%AGY_EXE%" ("%AGY_EXE%" "%~dp0src\http_server.mjs") else (node "%~dp0src\http_server.mjs")
endlocal
