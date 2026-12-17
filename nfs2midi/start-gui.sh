#!/bin/sh
# NSF → OpenPiano GUI サーバー起動スクリプト
# 使い方:
#   ./start-gui.sh                         （NSF ディレクトリは gui-server の既定: nsffile_sample）
#   NSF_DIR=/path/to/nsf ./start-gui.sh    （NSF ディレクトリを指定。例: WSL なら /mnt/z/Music/nsf_all）
#   ./start-gui.sh --dir /path/to/nsf --port 5180   （gui-server.mjs への引数はそのまま渡されます）
set -eu
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js が見つかりません。Node.js 22 以上をインストールして PATH に通してください。" >&2
  exit 1
fi

echo "NSF → OpenPiano GUI サーバーを起動します... (終了: Ctrl+C)"
echo "  GUI : http://127.0.0.1:5180/"
echo "  起動後に OpenPiano の URL を既定のブラウザで開きます（xdg-open / open）"
echo

if [ "$#" -eq 0 ] && [ -n "${NSF_DIR:-}" ]; then
  exec node gui-server.mjs --open-browser --dir "$NSF_DIR"
fi
exec node gui-server.mjs --open-browser "$@"
