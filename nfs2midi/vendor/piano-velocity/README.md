# piano-velocity

ピアノ旋律トラックのベロシティとサスティンペダルを、フレーズの山・拍・音高・
音価・跳躍・推定和声などから自動決定する、依存なしの Node.js ライブラリです。
ファミコン変換のような3声（旋律／和声／ベース）MIDIにも対応します。
仕様の詳細は [SPEC.md](./SPEC.md) を参照してください。

## 別プログラムへの組み込み

```js
import { assignPianoVelocities } from "./src/index.mjs";

const notes = [
  { pitch: 67, startBeat: 0, durationBeat: 1, velocity: 80 },
  { pitch: 72, startBeat: 1, durationBeat: 1, velocity: 80 },
  { pitch: 76, startBeat: 2, durationBeat: 2, velocity: 80 },
];

const result = assignPianoVelocities(notes, {
  dynamic: "f",          // ppp / pp / p / mp / mf / f / ff / fff
  timeSignature: [4, 4],
  seed: 1,               // 同じ seed では常に同じ結果
});

for (const note of result) {
  console.log(note.pitch, note.velocity, note.phraseIndex, note.components);
}
```

- 入力は変更されず、結果は入力順で返ります。
- Tick 形式（`startTick` / `durationTick` + `ppq`）も受け付けます。
- 曲全体で強弱を運ぶ場合は `sections` を指定します（SPEC.md §5）。
- 上流で分かる意図は `accent` / `expression` / `phraseId` /
  `role` などの注釈フィールドで渡せます（SPEC.md §3.3）。

## MIDI ファイル変換

```bash
node cli.mjs input.mid output.mid --dynamic f --report report.json
# ファミコン3声: 全声部ベロシティ + ペダル自動化
node cli.mjs famicom.mid piano.mid --dynamic f --all-tracks --pedal
node cli.mjs --help
```

ライブラリから使う場合:

```js
import { readFile, writeFile } from "node:fs/promises";
import { processMidiBuffer } from "./src/index.mjs";

const input = await readFile("input.mid");
const { buffer, report, trackIndex, pedal } = processMidiBuffer(input, {
  dynamic: "f",
  track: "auto", // ノート数が最も多いトラック。0 始まり番号も可
  // velocityTracks: "all",        // 3声すべてにベロシティ（和声/ベースは下げる）
  // pedal: { style: "classical" }, // 和声推定 + CC64 自動生成
});
await writeFile("output.mid", buffer);
```

対象トラックのノートオンベロシティだけを書き換え、
音高・タイミング・音価・他トラック・メタイベントは保持します。

ファミコン変換ファイルは、1トラックに全声部が入った形式0でも、
声部ごとに1トラックの形式1でも使えます。声部は（トラック ×
チャンネル）で切り分け、役割はトラック名（Square 1 / Square 2 /
Triangle 等）か中央音高から決めます。ノイズ／DPCM／チャンネル10の
ドラム声部は自動で除外され、ベロシティもペダルも触りません
（`--include-percussion` で含めることも可能）。判定結果は CLI 出力と
戻り値の `voiceRoles` / `excludedVoices` で確認できます。

## 動作確認

```bash
npm test       # テスト 24 件
npm run demo   # examples/sample-input.mid / sample-output.mid / sample-report.json を生成
node examples/famicom3-demo.mjs  # 3声サンプル（ベロシティ + ペダル）を生成
```

Node.js 18 以上。外部依存はありません。

## ペダルだけを使う場合

```js
import { assignSustainPedal } from "./src/index.mjs";

// 全声部の音符をまとめて渡す（track / channel / role があれば使う）
const { events, segments } = assignSustainPedal(allVoiceNotes, {
  tempoBpm: 150,
  style: "classical", // dry | classical | romantic | wet
});
// events: [{ beat, tick, value }]（CC64）
// segments: 推定コード・信頼度・ペダル深さ・特徴量
```

コード進行が分かっている場合は `chords` を渡すと推定を省略できます。
詳細は SPEC.md §11 を参照してください。
