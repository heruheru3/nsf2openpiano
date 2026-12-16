# ピアノ旋律ベロシティ／サスティンペダル自動決定 ― 実装仕様 v0.3.1

## 1. 目的

単一のピアノ旋律トラック（原則モノフォニック、一部和音可）に対して、
平坦なベロシティを、フレーズとして気持ちよく聞こえる強弱へ変換する。

- 対象はピアノ。pp〜ff の全域を使ってよい。
- ただし全フレーズを全開にしない。曲・セクション全体で全域を使い、
  フレーズごとの頂点に階層を作る。
- ランダムなヒューマナイズは主役にしない。音楽的な形をルールで作り、
  最後に ±2 程度の決定的な揺らぎを加える。
- 同じ入力・同じオプション・同じ seed では、常に同じ結果を返す。
- 外部依存なし。Node.js 18 以上、ES Modules。

## 2. 成果物と入口

| ファイル | 役割 |
|---|---|
| `src/velocity.mjs` | ベロシティ中核アルゴリズム。プレーンな音符配列を処理する |
| `src/pedal.mjs` | 和声推定とサスティンペダル（CC64）生成。ファミコン3声対応 |
| `src/midi.mjs` | 依存なしの Standard MIDI File 読み書きと変換 |
| `src/index.mjs` | 公開 API の再輸出 |
| `src/index.d.ts` | TypeScript 型定義 |
| `cli.mjs` | MIDI ファイル変換 CLI |
| `examples/demo.mjs` | サンプル生成 |
| `test/*.test.mjs` | `node --test` 用テスト |

公開 API:

```js
import {
  assignPianoVelocities, // 音符配列 -> ベロシティ付き音符配列
  assignSustainPedal,    // 全声部の音符配列 -> { events, segments }
  processMidiBuffer,     // MIDI Buffer/Uint8Array -> { buffer, report, pedal, ... }
  parseMidi,
  writeMidi,
  createMidiFile,        // デモ/テスト用の簡易 MIDI 生成
  DYNAMIC_PRESETS,
  DEFAULT_OPTIONS,
} from "./src/index.mjs";
```

別プログラムへ組み込む場合は、原則として `assignPianoVelocities()` を使う。
MIDI ファイルしか持たない場合は `processMidiBuffer()` または CLI を使う。

## 3. 入力データモデル

### 3.1 推奨形式（正規形）

```js
const notes = [
  { pitch: 67, startBeat: 0, durationBeat: 1, velocity: 80 },
  { pitch: 72, startBeat: 1, durationBeat: 1, velocity: 80 },
  { pitch: 76, startBeat: 2, durationBeat: 2, velocity: 80 },
];
```

- `pitch`: MIDI ノート番号 0〜127。
- `startBeat`: 四分音符を 1 とする開始位置。曲頭の小節線を 0 とする。
- `durationBeat`: 四分音符単位の音価。
- `velocity`: 元の値。計算には使わず、結果の `originalVelocity` に残す。

### 3.2 受け付ける別名

統合先のデータ形式に合わせ、次も受け付ける。

- 音高: `pitch` / `midi` / `noteNumber` / `note`
- 開始: `startBeat` / `beat` / `startTick` / `tick` / `startTicks` /
  `start` / `time`
- 音価: `durationBeat` / `durationBeats` / `durationTick` /
  `durationTicks` / `duration` / `length` / `endBeat` / `endTick`

`start` / `duration` の単位は `options.timeUnit`（`"beat"` 既定、
または `"tick"`）で決める。Tick 形式では `options.ppq`（既定 480）で
拍へ換算する。明示的な `*Beat` / `*Tick` フィールドが優先される。

### 3.3 任意の注釈フィールド

上流プログラムが音楽的意図を知っている場合は、次を渡せる。
知らない場合は省略してよい。推定で補う。

| フィールド | 意味 |
|---|---|
| `role: "melody" \| "inner" \| "bass"` | 和音内の役割。省略時は同時発音の最高音を旋律とする |
| `phraseId` | フレーズ境界の明示。値が変わる場所で分割する |
| `accent: true \| 0..1` | アクセント。最大 +14 |
| `expression: -1..1` | 個別の強弱意図。最大 ±18 |
| `importance: -1..1` | 個別の重要度。最大 ±6 |
| `ornament` / `grace` / `graceNote: true` | 装飾音・前打音として弱める |
| `channel`, `track`, `id` | そのまま保持される識別情報 |

入力配列と入力オブジェクトは変更しない。結果は入力順で返す。

## 4. 出力

`assignPianoVelocities()` は入力オブジェクトの複製に次を加えて返す。

```js
{
  ...元のフィールド,
  velocity: 95,            // 最終ベロシティ 1..127
  computedVelocity: 95,    // 同上
  originalVelocity: 80,
  phraseIndex: 0,
  sectionIndex: 0,
  isMelody: true,
  phrasePosition: 0.42,    // フレーズ内位置 0..1
  rawVelocity: 93.7,       // 平滑化・丸め前の値
  components: {            // 旋律音のみ。和音の内声は null
    phraseArch, metric, pitch, register, duration,
    leap, repetition, run, cadence, resonance,
    accent, expression, noteImportance
  }
}
```

`components` は「なぜその強さになったか」を別プログラムや人間が
検証・調整するための診断情報である。

## 5. 強弱プリセット

`dynamic` はセクションの中心と、柔らかい下限・上限を決める。
上限は「そのセクションで最も重要なフレーズの頂点」の目標でもある。

| dynamic | center | floor | ceiling |
|---|---:|---:|---:|
| ppp | 28 | 18 | 44 |
| pp | 38 | 24 | 60 |
| p | 50 | 32 | 72 |
| mp | 63 | 42 | 86 |
| mf | 76 | 50 | 100 |
| f | 89 | 60 | 112 |
| ff | 102 | 70 | 122 |
| fff | 112 | 80 | 127 |

既定は `mf`。1 旋律でピアノフォルテいっぱいに振りたい場合は
`dynamic: "f"` 以上、または `floor` / `ceiling` の明示指定を使う。

`baseVelocity` で center、`floor` / `ceiling` で下限・上限を上書きできる。
floor / ceiling は硬い壁ではなく、超えた分を 0.3 倍に圧縮する
ソフトリミットである。最終値は
`[max(minVelocity, floor-6), min(maxVelocity, ceiling+4)]` に収める。
`minVelocity` / `maxVelocity` の既定は 1 / 127。

### セクション指定

曲全体で pp から ff へ運ぶ場合は `sections` を使う。

```js
assignPianoVelocities(notes, {
  sections: [
    { startBeat: 0,  endBeat: 32, dynamic: "pp" },
    { startBeat: 32, endBeat: 64, dynamic: "mf" },
    { startBeat: 64, endBeat: 96, dynamic: "ff", importance: 1 },
  ],
});
```

セクションごとに `dynamic` / `baseVelocity` / `floor` / `ceiling` /
`importance` を指定できる。名前付き dynamic を指定したセクションは、
トップレベルの既定値に上書きされない。

## 6. アルゴリズム

処理は次の順序で行う。

### 6.1 同時発音のグループ化

開始位置が `chordToleranceBeats`（既定 0.03 拍）以内の音を
1 つの発音グループとする。グループの代表音（旋律音）は
`role: "melody"` の音、なければ最高音。
強弱計算は代表音に対して行い、和音の他音は §6.9 で下げる。

### 6.2 フレーズ分割

次のいずれかで新しいフレーズを開始する。

1. `phraseId` が変わった。
2. セクションが変わった。
3. 無音区間が `restGapBeats`（既定 0.75 拍）以上、かつ
   発音間隔が `minOnsetGapForRestBeats`（既定 1.5 拍）以上。
   スタッカートの四分音符列を 1 音ずつ分割しないための条件。
4. フレーズ長が `maxPhraseBeats`（既定 16 拍 = 4/4 で 4 小節）に
   達し、次の音が小節線にある。
5. フレーズ長が `maxPhraseBeats * 1.5` に達した（無条件分割）。
6. 2 拍以上の長い音で終わる 6 拍以上のフレーズの直後、
   次の音が小節線にある（終止の呼吸）。

拍子は `timeSignature: [分子, 分母]`（既定 `[4, 4]`）、
または `timeSignatureSegments: [{ startBeat, numerator, denominator }]`
で与える。MIDI 変換時は拍子メタイベントから自動取得する。

弱起（アウフタクト）で始まる場合は `barOffsetBeats` に
「拍 0 の時点で小節内の何拍目か」を与える。
例: 4/4 で 1 拍の弱起が拍 0 にあるなら `barOffsetBeats: 3`。

### 6.3 フレーズの重要度と頂点階層

各フレーズに重要度を付ける。

- フレーズ長（最大 +2）
- 音域の広さ
- 最高音の高さ（曲全体の中央値との差）
- セクションの `importance`
- 後半のフレーズほどやや重要（最大 +0.6）。最終フレーズは -0.35
  （`finalAccent: true` の場合は引かない）
- 直前フレーズとリズム・音程列が 85% 以上一致する反復は
  「こだま」とみなし重要度 -2、頂点目標も直前より 10 以上下げる。
  移調反復で音高が上がる場合は +1、下がる場合は -0.8。

セクション内で重要度順に、頂点目標を
`ceiling`, `ceiling-7`, `ceiling-12`, `ceiling-16` と割り当てる。
これにより、全フレーズが同じ最大値に張り付くことを防ぐ。

### 6.4 音ごとの補正項

代表音ごとに次の補正項を計算する。単位はベロシティ点。

| 項 | 規則 | 範囲の目安 |
|---|---|---:|
| phraseArch | フレーズ位置 x に対し `-9 + 22*sin(pi*x^1.35)`。頂点は x≈0.61 | -9〜+13 |
| metric | 小節頭 +9、4/4 の 3 拍目 +5、複合拍子の副拍 +5、他拍 +1〜+2、8 分裏 -4、16 分位置 -7。拍・小節を跨ぐシンコペーションは +2〜+5。弱起は -6 以下 | -7〜+9 |
| pitch | フレーズ中央音高との差（12 半音で正規化）×7。最高音の初出 +5、再出 +2、局所的頂点 +3、谷 -2 | -9〜+12 |
| register | MIDI 48 未満は低音の響き分を最大 -8、84 超は減衰補償で最大 +6 | -8〜+6 |
| duration | `6*log2(音価/フレーズ中央音価)` を ±9 に制限。短くても小節頭・跳躍到着の構造音は補償して下限を上げる | -9〜+9 |
| leap | 前音からの跳躍: 3〜4 半音 +2、5〜7 +5、8〜11 +7、12 以上 +9。フレーズ冒頭・下降終止では半減。大きな跳躍の直前音 +2 | 0〜+11 |
| repetition | 同音反復ごとに -4、-6、-8…（最大 -9）。小節頭では半減 | -9〜0 |
| run | 16 分以下の速い連なり（3 音以上）: 先頭 +3、中間 -3、末尾 +2 | -3〜+3 |
| cadence | フレーズ最後の音 -4〜-7（長い音ほど引く）。その直前の高い長い音 +3 | -7〜+3 |
| resonance | 前音が重なって鳴り続けている場合 -3（ペダル残響。`pedalResonance: false` で無効） | -3〜0 |
| accent / expression / noteImportance | 注釈フィールド由来。§3.3 | 合計 ±38 |

速い音符が密集する場所（前後の発音間隔が 0.3 拍以下）では
metric / pitch / duration を 0.75 倍にし、細部の暴れを抑える。

各項は `options.weights` で倍率調整できる:
`phraseArch`, `metric`, `pitch`, `duration`, `leap`,
`repetition`, `register`, `run`, `cadence`（既定すべて 1）。

### 6.5 合成

```text
widthScale = clamp((ceiling - floor) / 50, 0.65, 1.25)
raw = center
    + widthScale * (音楽的補正項の合計)
    + accent + expression + noteImportance
```

pp のような狭い強弱では補正も比例して小さくし、
ff では大きく振る。その後 floor / ceiling のソフトリミットをかける。

### 6.6 フレーズ頂点の校正

`peakCalibration`（既定 true）の場合、各フレーズの最大値を
§6.3 の頂点目標へ近づけるよう、フレーズ全体を平行移動する。

- 移動量 = `(頂点目標 - 現在の最大値) * peakCalibrationStrength`
  （既定 0.75）
- 移動量は `peakCalibrationMaxShift`（既定 ±12）で制限する。
- 装飾音は最大値の判定から除く。

### 6.7 傾斜制限（平滑化）

隣り合う発音の差を制限する。

- 通常: `maxDelta`（既定 22）以内
- 小節頭・大きな跳躍・アクセント音への到着: `accentMaxDelta`（既定 30）
- フレーズ境界: 36 まで許容（強弱のリセット）

頂点へ一気に跳ぶ場合は、頂点を下げるのではなく直前の音を
持ち上げて助走の坂を作る。フレーズ内での急落も緩やかにする。
ただしフレーズ最後の音と装飾音への落下は制限しない。

### 6.8 ヒューマナイズと装飾音

- `humanize`（既定 2）の幅で一様乱数を加える。
  乱数は seed 付き決定的 PRNG（mulberry32、`seed` 既定 1）。
- 装飾音（明示指定、または音価 0.14 拍以下で直後に長い主音が続く音）は、
  主音より 24 以上弱く、かつ `floor + 14` 以下に抑える。

### 6.9 和音の内声

代表音以外の同時発音は代表音から下げる。

- `role: "bass"`: -6
- `role: "inner"`: -14
- 指定なし: `-(10 + min(10, 音高差 * 0.35))`

### 6.10 丸め

最終値を整数化し、§5 の範囲に収める。結果は必ず 1〜127。

## 7. MIDI ファイル変換

`processMidiBuffer(input, options)`:

- Standard MIDI File format 0 / 1、PPQ 分解能に対応。
  SMPTE 分解能はエラーにする。
- 対象トラックは `options.track`:
  `"auto"`（既定、ノートオンが最も多いトラック）または 0 始まり番号。
- `options.channel`（0〜15）で対象チャンネルを絞れる。
  CLI の `--channel` は 1〜16 表記。
- 拍子メタイベント（0x58）を読み、拍位置計算に使う。
- 対象トラックのノートオン（velocity > 0）のベロシティだけを書き換える。
  音高・開始・音価・チャンネル、他トラック、メタイベント、SysEx、
  ペダル等のコントローラは保持する。
- ランニングステータスは書き出し時に明示ステータスへ展開する
  （意味は同一）。
- 戻り値は `{ buffer, report, trackIndex, ppq, format }`。
  `report` は音ごとの旧/新ベロシティ、フレーズ番号、補正項内訳。

CLI:

```bash
node cli.mjs input.mid output.mid --dynamic f --report report.json
node cli.mjs input.mid output.mid --dynamic pp --track 1 --channel 1
node cli.mjs --help
```

## 8. 調整の指針

- 全体が弱い/強い: `dynamic` を 1 段動かすか `baseVelocity` を調整。
  補正項の相対関係は保たれる。
- 頂点が刺さる: `ceiling` を下げる、または
  `weights: { pitch: 0.7, leap: 0.7 }`。
- フレーズのうねりが足りない: `weights: { phraseArch: 1.4 }`。
- 拍感が強すぎる: `weights: { metric: 0.6 }`。
- 機械感が残る: `humanize` を 3〜4 へ。ただし 5 以上は演奏の乱れに聞こえる。
- 音源ごとの差: ピアノ音源によって同じベロシティの音量・音色は大きく違う。
  まず同一音を 30 / 50 / 70 / 90 / 110 で鳴らし、
  その音源の pp / mf / ff がどの値かを確認して
  `floor` / `baseVelocity` / `ceiling` を合わせること。

## 9. 既知の限界

- 和声（コード）情報は使わない。非和声音・掛留音の緊張による
  アクセントは、`accent` / `expression` 注釈で上流から与える。
- タイミングの揺らぎ・音価の伸縮は変更しない。
  ベロシティとペダルだけでは演奏感のすべては作れない。
  特にフレーズ終止の間（タイミング）は別途の処理が有効。
- フレーズ分割は推定である。意図と違う場合は `phraseId` を明示する。
- 左手伴奏を含むピアノ全体のバランスは対象外。
  旋律トラック単体、または旋律+和音の 1 トラックを想定する。

## 10. 検証

```bash
npm test       # node --test、24 件
node examples/famicom3-demo.mjs  # ファミコン3声サンプル生成
npm run demo   # examples/ にサンプル MIDI とレポートを生成
```

サンプル（8 小節、入力ベロシティ一律 80、`dynamic: "f"`）では
出力は 68〜112、4 フレーズに分割され、クライマックスの最高音が
112 に到達する。同じ入力を CLI で各 dynamic に変換した範囲:

| dynamic | 出力範囲 |
|---|---:|
| pp | 21〜60 |
| p | 31〜72 |
| mp | 43〜86 |
| mf | 56〜101 |
| f | 68〜113 |
| ff | 80〜123 |


## 11. サスティンペダル自動化（v0.2）

### 11.1 想定入力: ファミコン変換の3声

矩形波（旋律）・矩形波（和声／対旋律）・三角波（ベース）の3声を
想定する。明示的なコードトラックはなくても、

- ベース声部がルートを強く示す
- アルペジオが時間方向にコードトーンを綴る
- 残りの声部が第3音・第5音を補う

ため、和声は推定可能である。逆に注意すべきファミコン特有の書法は
次のとおりで、本実装はこれらを前提に調整してある。

- **アルペジオ**: 1声がコードトーンを高速に循環する。音が変わるたびに
  コードが変わるわけではない。ペダルで保持して初めてピアノ上で
  コードとして鳴るため、踏む利益が大きい。
- **ベースのルート／5度交替**: C–G–C–G はコード変化ではない。
  ベース音の変化だけで踏み替えない。
- **エコー（遅延反復）**: 第2矩形波が旋律を遅れて弱く反復する書法。
  和声推定では通常の和声音として扱う。
- **短いゲート**: 音価が短くても発音自体が和声の証拠になる。
  推定では音価だけでなく発音の有無にも重みを与える。
- **速いテンポ**: ゲーム音楽は速いことが多く、フルペダルは濁りやすい。
  既定スタイル `classical` ではハーフペダル中心になる。

ノイズ／DPCM の打楽器声部は和声推定・ペダル判定には使わない。
v0.3 からは入力に含まれていても自動で除外する（§11.5）。
`assignSustainPedal` へ直接渡す場合も、チャンネル10（0始まり9）や
`role: "noise"` 等の音は、音高を持つ声部が残る限り自動で外れる。

### 11.2 和声推定

`chords` オプションが与えられればそれを使い、なければ推定する。

1. `gridBeats`（既定 0.5 拍 = 8分音符）ごとに窓を切る。
2. 窓内の各音に重みを与える: 発音の有無、音価、拍頭かどうか、
   ベロシティ、ベース声部（`role: "bass"` または MIDI 55 未満）は 1.8 倍。
3. 12 ルート × 12 種（major / minor / 7 / maj7 / m7 / 6 / m6 /
   sus4 / sus2 / dim / aug / power）の候補コードを採点する。
   コードトーンは加点、非コードトーンは 1.4 倍の減点、
   ベースがルートなら加点、5度なら小加点、コード外なら減点。
4. 窓ごとに上位16候補を残し、動的計画法で系列を選ぶ。
   コード変更には `chordChangePenalty`（既定 1.0）に基づく罰則があり、
   経過音でコードがパタパタ切り替わることを防ぐ。
   休符を挟む場合は変更が無料になる。
5. 同じルート・同系統（major/6/maj7/sus 系、minor/m6/m7 系）の
   隣接区間は1つのペダル区間に統合する。C→C6 や F→Fsus2→Fmaj7 で
   踏み替えないためである。C→Cm のような同主調の変化は統合しない。

推定結果は `segments` に、コード名・ルート・種別・信頼度
（0〜1）付きで返る。信頼度が低い区間が多い曲は、推定が不安定な
サインである。その場合は上流から `chords` を渡すこと。

### 11.3 ペダル区間と深さの判別

コード区間をペダル区間の土台とし、次を適用する。

- スタイルごとの最大保持時間（dry 1.2秒 / classical 2.0秒 /
  romantic 3.0秒 / wet 4.0秒）を超える区間は、小節線付近で
  短く上げて踏み直す（フラッター）。短い端切れ区間は作らない。
- 全声部が休む実休符の前では、無音へ向けて上げる。

深さは区間ごとの特徴スコアで決める。

| 特徴 | 方向 |
|---|---|
| スタイル基礎値 dry 0.25 / classical 0.55 / romantic 0.80 / wet 1.00 | 基礎 |
| 音密度 8音/秒超 −0.25、12音/秒超 −0.40 | 浅く |
| 平均音高 55 未満 −0.20、低音（48未満）比率 0.4 超 −0.15 | 浅く |
| スタッカート率 0.4 超 −0.15、0.6 超 −0.30 | 浅く |
| テンポ 160 超 −0.15、190 超 −0.25 | 浅く |
| 非コードトーン比率 0.25 超 −0.25 | 浅く |
| アルペジオ検出 +0.20 | 深く |

スコアから深さへ: 0.18 未満 = 0（踏まない）、0.42 未満 = 48
（ハーフ）、0.68 未満 = 80、それ以上 = 112（wet は 127）。
ハーフペダルに対応しないピアノ音源では `binaryPedal: true` とし、
スコア 0.35 未満は 0、それ以外は 127 にする。

### 11.4 踏み替えタイミング（レガートペダル）

- 上げる: コード切替の `liftLeadMs`（既定 30ms）前
- 踏む: 新しい和声の最初の発音から `pressDelayMs`（既定 60ms）後
- 最終区間: 最後の音の終わりからスタイル別のリリース時間
  （dry 120ms / classical 200ms / romantic 350ms / wet 500ms）後に上げる

ms から拍への換算には `tempoBpm` を使う。MIDI 変換時は
テンポメタイベントから自動取得する（テンポ変化がある場合は
最初のテンポで近似する）。

### 11.5 API と MIDI への組み込み

```js
import { assignSustainPedal } from "./src/index.mjs";

const { events, segments } = assignSustainPedal(allVoiceNotes, {
  tempoBpm: 150,
  style: "classical", // dry | classical | romantic | wet
  // chords: [{ startBeat, endBeat, root, quality }], // あれば推定を省略
});
// events: [{ beat, tick, value }]  CC64 イベント列
```

MIDI ファイル変換では `pedal` オプションで有効化する。

```js
processMidiBuffer(input, {
  dynamic: "f",
  velocityTracks: "all", // 全声部にベロシティ。和声 −14、ベース −8 で声部バランス
  pedal: { style: "classical" },
});
```

- 声部は（トラック × チャンネル）単位で切り分ける。1トラックに
  全声部が入った形式0のファイルでも、チャンネルごとに旋律／和声／
  ベースへ分けてベロシティと声部バランスを適用できる。
- 声部の役割は、まずトラック名で判定する（`Square 1` / `Pulse 1` /
  `Lead` = melody、`Square 2` / `Harmony` = harmony、
  `Triangle` / `Bass` = bass。トラック名はそのトラックが単一
  チャンネルのときだけ使う）。名前で決まらない声部は中央音高から
  推定する: 最低 = bass、残りの最高 = melody、他 = harmony。
  結果の `voiceRoles`（声部ごと）と `trackRoles`（トラックごと、
  複数声部なら `"mixed"`）で確認できる。
- ノイズ／DPCM／ドラム声部（トラック名に `Noise` `DPCM` `Drum` 等を
  含む、またはチャンネル10）は自動で除外し、ベロシティも CC64 も
  触らない。和声推定にも使わない。除外した声部は結果の
  `excludedVoices` と CLI 出力に理由付きで出る。全部が打楽器声部の
  場合は除外しない。意図的に含める場合は
  `excludePercussionVoices: false`（CLI `--include-percussion`）。
- CC64 は音高を持つ全声部（トラック・チャンネル）へ挿入する。
  既存の CC64 は置き換える（`replaceExisting: false` で保持）。
- ベロシティ処理を1トラックに限った場合でも、ペダル推定には
  全声部を使う。

CLI:

```bash
node cli.mjs famicom.mid piano.mid --dynamic f --all-tracks --pedal
node cli.mjs famicom.mid piano.mid --all-tracks --pedal --pedal-style romantic
node cli.mjs famicom.mid piano.mid --all-tracks --pedal --binary-pedal
```

### 11.6 サンプルでの結果

`examples/famicom3-demo.mjs`（C 2小節 → F 2小節、150BPM、
入力ベロシティ一律80、ペダルなし）では、和声は C / F と推定され、
classical スタイルで深さ48のハーフペダルが小節ごとに踏み替えられる。

```text
CC64: 0.15:48  3.92:0  4.15:48  7.92:0  8.15:48  11.93:0  12.15:48  16.50:0
```

8.15拍の踏み直しが C→F の切替に対応する。


### 11.7 入力前提の整理（v0.3.1）

想定する実入力では、ノイズ／DPCM声部は上流アプリ側で既に除去され、
残った3トラックにはベースとそれ以外のラベル付けが済んでいる。
そのため本実装の打楽器声部自動除外は、通常は発動しない安全装置である。
ラベル（トラック名、または音符の `role` フィールド）があればそれを
最優先し、中央音高による推定はラベルがない場合の補助に回る。
