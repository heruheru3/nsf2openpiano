@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title NSF - OpenPiano GUI Server

where node >nul 2>&1
if errorlevel 1 (
  echo Node.js が見つかりません。Node.js 22 以上をインストールして PATH に通してください。
  pause
  exit /b 1
)

echo NSF → OpenPiano GUI サーバーを起動します...
echo   GUI : http://127.0.0.1:5180/  （終了するには Ctrl+C）
echo   起動後に OpenPiano の URL を既定のブラウザで開きます（設定の「OpenPiano と接続する URL」）。
echo.

if not "%~1"=="" goto :run_with_args

rem 引数なしの場合: 環境変数 NSF_DIR → Z:\Music\nsf_all（存在すれば）→ gui-server の既定（nsffile_sample）
if defined NSF_DIR (
  echo   NSF : %NSF_DIR%
  echo.
  node gui-server.mjs --open-browser --dir "%NSF_DIR%"
  goto :after
)
if exist "Z:\Music\nsf_all\" (
  echo   NSF : Z:\Music\nsf_all
  echo.
  node gui-server.mjs --open-browser --dir "Z:\Music\nsf_all"
  goto :after
)
echo   NSF : 既定（nsffile_sample。変更するには NSF_DIR 環境変数か引数 --dir PATH を指定）
echo.
node gui-server.mjs --open-browser
goto :after

:run_with_args
node gui-server.mjs --open-browser %*
goto :after

:after
if errorlevel 1 if not errorlevel 2 (
  echo.
  echo サーバーがエラーで終了しました（終了コード %ERRORLEVEL%）。
  pause
)
endlocal
exit /b 0
