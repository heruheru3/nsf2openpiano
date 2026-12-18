@echo off
setlocal
cd /d "%~dp0"
title nsf2openpiano (Electron dev)

rem Launch the Electron app from source (no build needed).
rem   start-electron.bat          : normal launch (electron .)
rem   start-electron.bat --debug  : enable DevTools (main=9229, renderer=9222)
rem   start-electron.bat --check  : only syntax-check main.mjs / preload.cjs

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js was not found. Install Node.js 22+ and add it to PATH.
  pause
  exit /b 1
)

if /i "%~1"=="--check" (
  echo Checking syntax of electron\main.mjs and electron\preload.cjs ...
  node --check electron\main.mjs
  if errorlevel 1 (
    echo Syntax check failed: electron\main.mjs
    pause
    exit /b 1
  )
  node --check electron\preload.cjs
  if errorlevel 1 (
    echo Syntax check failed: electron\preload.cjs
    pause
    exit /b 1
  )
  echo OK.
  endlocal
  exit /b 0
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo Electron is not installed. Run "pnpm install" in this folder first.
  pause
  exit /b 1
)

rem Parse args: --debug enables DevTools; everything else is passed to Electron.
set "DEBUG_MODE="
set "EXTRA_ARGS="
:parse_args
if "%~1"=="" goto :parsed_args
if /i "%~1"=="--debug" (
  set "DEBUG_MODE=1"
) else (
  set "EXTRA_ARGS=%EXTRA_ARGS% %~1"
)
shift
goto :parse_args
:parsed_args

set "DEBUG_ARGS="
if defined DEBUG_MODE set "DEBUG_ARGS=--inspect=9229 --remote-debugging-port=9222"

echo Launching nsf2openpiano (Electron) from source ...
echo   main : electron\main.mjs
echo   UI   : the port chosen by gui-server (default 5180)
if defined DEBUG_MODE echo   debug: main process = 9229 / renderer = 9222
echo.
call "node_modules\.bin\electron.cmd" %DEBUG_ARGS% . %EXTRA_ARGS%
set "CODE=%ERRORLEVEL%"

if not "%CODE%"=="0" (
  echo.
  echo Electron exited with code %CODE%.
  pause
)
endlocal
exit /b 0
