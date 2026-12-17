# public/vendor

## html-midi-player.js

`html-midi-player@1.6.0`（https://github.com/cifkao/html-midi-player、BSD-2-Clause）の
`dist/esm/index.js` を esbuild で 1 ファイルにバンドルしたもの（ピアノロール表示用）。
バンドルには以下の依存ライブラリのコードも含まれます。

- html-midi-player 1.6.0 — BSD-2-Clause（`html-midi-player.LICENSE`）
- @magenta/music — Apache-2.0
- Tone.js — MIT

再生成する場合（`nfs2midi/` で実行）:

```powershell
pnpm install
pnpm run build:pianoroll
```
