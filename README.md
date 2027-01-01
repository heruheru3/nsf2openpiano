# nfs2openpiano — NSF / GBS → OpenPiano

NES・ゲームボーイの音楽フォーマット **NSF**（`.nsf`）と **GBS**（`.gbs`）から音符を抽出し、
MCP で接続した **OpenPiano** に送ってピアノで演奏させるアプリです。

**[▶ 最新リリース（GitHub Releases）](https://github.com/heruheru3/nsf2openpiano/releases/latest)**

## 起動方法

Windows は `nsf2openpiano-0.2.2-portable.exe` を実行。

Mac 等:

```bash
cd nfs2openpiano/nfs2midi
pnpm install      # Electron の macOS 版が入る
pnpm start        # = electron .
```

## 使い方

OpenPiano はアプリが自動で起動・接続します。

1. 左の「ファイル」欄のフォルダパスに、NSF / GBS ファイルのあるフォルダを入力して **Enter**（または「読込」ボタンでフォルダを選択）
   - ファイル一覧が表示されます（GBS は GBS タブに切り替え）
2. 一覧からファイルをクリック →「曲を選択」に曲番号が並ぶので、聴きたい曲をクリックすると **OpenPiano で演奏が始まります**
   - 再生パネルの **▶ / ⏸** で一時停止・再開、**■** で停止、前へ / 次へで曲送り
   - OpenPiano が見えないときは右上の **「🎬 OpenPiano を開く」**
