@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title nsf2openpiano Build

rem 開発中のビルドを速くするため、7z の圧縮レベルを既定 1（高速・やや大きめ）にする。
rem   0 = 無圧縮（最速 0.7 秒・約 373MB）、1 = 高速（約 2 秒・約 131MB）、9 = 最小（約 4 分・約 107MB）
rem 配布用に小さくしたい場合は、事前に set ELECTRON_BUILDER_COMPRESSION_LEVEL=9 を設定してから実行する。
if not defined ELECTRON_BUILDER_COMPRESSION_LEVEL set ELECTRON_BUILDER_COMPRESSION_LEVEL=1

rem Electron スタンドアロン版（NSIS インストーラ + portable exe）をビルドするバッチ。
rem   - ダブルクリックで実行（またはコマンドラインから build-win.bat）
rem   - 引数は electron-builder にそのまま渡される（例: build-win.bat --win portable）
rem   - 出力先: dist-electron\

where pnpm >nul 2>&1
if errorlevel 1 (
  echo pnpm が見つかりません。Node.js 22 以上と pnpm をインストールして PATH に通してください。
  pause
  exit /b 1
)

if not exist "node_modules\electron\dist\electron.exe" (
  echo 依存関係をインストールします（pnpm install）...
  call pnpm install
  if errorlevel 1 (
    echo pnpm install に失敗しました。
    pause
    exit /b 1
  )
  if not exist "node_modules\electron\dist\electron.exe" (
    echo Electron のバイナリを取得します...
    node node_modules\electron\install.js
    if errorlevel 1 (
      echo Electron のバイナリ取得に失敗しました。
      pause
      exit /b 1
    )
  )
)

if not exist "build\icon.ico" (
  echo アイコン（build\icon.ico）がありません。python build\make_icon.py で生成してください。
  pause
  exit /b 1
)

echo.
echo nsf2openpiano をビルドします（NSIS インストーラ + portable exe）...
echo 出力先: dist-electron\
echo ビルドには数分かかります（portable の圧縮が長め）。
echo.
call pnpm run build:win %*
if errorlevel 1 (
  echo.
  echo ビルドに失敗しました。
  pause
  exit /b 1
)

echo.
echo ビルドが完了しました:
for %%f in ("dist-electron\*.exe") do echo   %%~nxf
echo.
rundll32 user32.dll,MessageBeep
pause
endlocal
exit /b 0
