# nfs2openpiano — NSF / GBS → OpenPiano

NES・ゲームボーイの音楽フォーマット **NSF**（`.nsf`）と **GBS**（`.gbs`）から音符を抽出し、
MCP で接続した **OpenPiano** に送ってピアノで演奏させるアプリです。

## 起動方法

Windows は `nsf2openpiano-0.2.2-portable.exe` を実行。

Mac 等:

```bash
cd nfs2openpiano/nfs2midi
pnpm install      # Electron の macOS 版が入る
pnpm start        # = electron .
```
