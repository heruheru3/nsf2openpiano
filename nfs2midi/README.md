# nfs2openpiano — NSF → OpenPiano 中間アプリ

NES の音楽フォーマット **NSF** から、**矩形波1・矩形波2・三角波** の 3 チャンネルの音符を抽出し、
MCP で接続した **OpenPiano** に送ってピアノで演奏させる中間アプリです。

- ノイズ（$400C-$400F）と DPCM（$4010-$4013）は使いません。
- 抽出した音符は OpenPiano の `play_music` ツールに `notes` タイムライン（JSON）として渡します。
- MCP サーバーは既定で **stdio** モードで子プロセス起動します（OpenPiano の `packages/mcp/src/cli.ts`）。
  `--http` を指定すると、既に起動している OpenPiano MCP Streamable HTTP サーバーに接続します。

## GUI アプリ（NSF 一覧 → 選択 → 再生）

ブラウザで開くローカル GUI アプリも用意しています（Node サーバー + Web UI）。

```powershell
cd E:\jupy_work\qwen_sample_game\nsf2openpiano\nfs2midi
pnpm gui
```

- 起動すると **http://127.0.0.1:5180/** で GUI が開けます。
- 画面右上の「OpenPiano を開く」から OpenPiano（`http://127.0.0.1:5173/`）を開いておくと自動で接続します。
- 使い方: **1. NSF ファイルを選択 → 2. 曲を選択 → 3. ▶ 再生**
  - 曲を**シングルクリックで選択＋再生**できます（「▶ 再生」ボタンでも可）。
  - 曲タイル右上の **☆** をクリックするとお気に入りに登録（**★**）、もう一度押すと解除します。
  - 曲パネル上部のタブ **「すべての曲」⇔「★ お気に入り」**（件数バッジ付き）でリストを切り替えられます。
    お気に入りリストの曲をクリックすると再生します（左の NSF 選択もその NSF に同期）。★で解除。
    お気に入りは `nfs2midi/favorites.json` に保存され、サーバー再起動後も保持されます。
    現在のディレクトリにない NSF のお気に入りは薄く表示され、再生できません。
  - 上部の「ディレクトリ」欄にパスを入れて「読込」で、NSF を探すディレクトリを変更できます
    （既定: `nsffile_sample/`。相対パスは `nfs2midi/` 基準、絶対パスも可）。
  - 「ループ再生（自動検出）」が ON なら、ループ検出して流しっぱなし再生します
    （OFF なら「長さ」秒を 1 回再生）。
  - 再生中は「一時停止」「再開」「先頭へ」「停止」と、OpenPiano の接続状態・曲名・再生位置・ループ回数を表示します。
  - 再生パネルの**シークバー**（0:00〜曲長）をドラッグすると、任意の位置へシークできます
    （`/api/control` の `seek` アクション。ループ再生中にループ終端以降へシークすると、
    ループ監視がループ先頭へ戻します。「一時停止」中はその位置で停止したまま、「停止」後は
    「再開」「先頭へ」でループ監視も再開します）。
  - 「音量（エクスポート時）」スライダー（0〜100%、既定 50%）で、OpenPiano に送る譜面の
    velocity に掛ける倍率を変更できます（音割れ対策）。変更は次に再生する曲から反映され、
    `nfs2midi/settings.json` に保存されて再起動後も保持されます。
  - 「音の長さ（倍率）」スライダー（50〜150%、**既定 95%**）で、各音符の duration に掛ける
    倍率を変更できます（95% なら元の長さの 95% = わずかに短く、100% 超でレガート寄り）。
    こちらも次に再生する曲から反映され、`settings.json` に保存されます。
    ※ 以前は 1 秒未満の音符が 1 秒に伸びてしまう不具合があり、全ての音がつながって聞こえていました（修正済み）。
- サーバーは MCP クライアント（stdio）を常駐させ、`/api/state` で状態を返します。
- 主なオプション:

| オプション | 説明 |
|---|---|
| `--dir PATH` | NSF を探すディレクトリ（既定: `nsffile_sample`） |
| `--port N` | GUI サーバーのポート（既定: 5180） |
| `--openpiano DIR` | OpenPiano リポジトリのパス（既定: `../openpiano`） |
| `--openpiano-url U` | 「OpenPiano を開く」の URL（既定: `http://127.0.0.1:5173/`） |
| `--seconds S` | ループ OFF 時に抽出する長さ（既定: 30） |
| `--probe S` | ループ検出に使うエミュレーション長（既定: 120） |
| `--volume V` | エクスポート音量 0〜1（velocity に掛ける倍率。既定: 0.5 = 50%） |
| `--duration-scale V` | 音の長さ倍率 0.1〜3（duration に掛ける倍率。既定: 0.95 = 95%） |

```powershell
# 例: ディレクトリとポートを指定して起動
node gui-server.mjs --dir nsffile_sample --port 5180
```

## 前提

- Node.js 22+ / pnpm
- OpenPiano リポジトリがこのフォルダの隣（`../openpiano`）にあること
  - 別の場所にある場合は `--openpiano <パス>` を指定
- ブラウザで OpenPiano（例: `http://127.0.0.1:5173/`、OpenPiano 側で `pnpm dev`）を開いておくこと
  - ブリッジ `ws://127.0.0.1:4177/ws` に自動接続します
  - dev サーバーが無い場合は、`pnpm build` 済みなら `pnpm mcp:http` が配信する `http://127.0.0.1:4177/` を開けます

## セットアップ

```powershell
cd E:\jupy_work\qwen_sample_game\nsf2openpiano\nfs2midi
pnpm install
```

## 使い方

`nsffile_sample/` に置いてある NSF を自動で使います（引数省略時は最初の `.nsf`）。

```powershell
# 曲1（ドラゴンクエスト オープニング）を 30 秒分抽出して OpenPiano で再生
pnpm play --song 1 --seconds 30

# 曲2 を 12 秒分
node nsf2openpiano.mjs --song 2 --seconds 12

# 抽出結果だけ確認（MCP に接続しない）
node nsf2openpiano.mjs --song 1 --seconds 30 --dry-run

# NSF のループを自動検出して流しっぱなし再生（MCP 接続を維持、Ctrl+C で終了）
node nsf2openpiano.mjs --song 1 --loop
node nsf2openpiano.mjs --song 6 --loop --probe 120   # 検出用エミュレーション長を指定

# NSF を明示して指定
node nsf2openpiano.mjs "nsffile_sample/Dragon Warrior [Dragon Quest] (1986-05-27)(Chunsoft)(Enix).nsf" --song 1

# 既に起動している OpenPiano MCP HTTP サーバーに接続する
# （OpenPiano 側で先に `pnpm mcp:http` を実行しておく）
node nsf2openpiano.mjs --song 1 --seconds 30 --http http://127.0.0.1:4177/mcp
```

### オプション

| オプション | 説明 |
|---|---|
| `--song N` | 曲番号（1 始まり）。既定は NSF ヘッダの開始曲（この NSF は 1） |
| `--seconds S` | 抽出する長さ（秒）。既定 30（`--loop` 時は未使用） |
| `--volume V` | エクスポート音量 0〜1（velocity に掛ける倍率）。既定 0.5（50%） |
| `--duration-scale V` | 音の長さ倍率 0.1〜3（duration に掛ける倍率）。既定 0.95（95%） |
| `--loop` | NSF のループを自動検出して流しっぱなし再生する（MCP 接続を維持） |
| `--probe S` | `--loop` のループ検出に使うエミュレーション長（秒）。既定 120 |
| `--title T` | OpenPiano に表示するタイトル。既定 `"<NSFタイトル> - Song N"` |
| `--list` | NSF の曲数一覧を表示して終了 |
| `--no-autoplay` | ロードのみ（自動再生しない） |
| `--dry-run` | 抽出結果だけ表示し、MCP には接続しない |
| `--json FILE` | 抽出結果（`notes` と OpenPiano 用 `openpianoNotes`）を JSON に保存 |
| `--openpiano DIR` | OpenPiano リポジトリのパス。既定 `../openpiano` |
| `--port N` | MCP ブリッジのポート（stdio モードで子プロセスに渡す） |
| `--http URL` | 既存の OpenPiano MCP HTTP サーバーに接続（例: `http://127.0.0.1:4177/mcp`） |
| `--wait S` | ブラウザタブの接続を待つ秒数。既定 8 |

## ループ検出と流しっぱなし再生（`--loop`）

NSF の曲は通常ループしますが、OpenPiano 自体にはループ再生機能がありません（曲末に達すると停止します）。
`--loop` を付けると、中間アプリが NSF のループ周期を自動検出し、MCP 接続を維持したまま
`control_playback(seek)` でループ開始点に戻し続けます。

### ループ検出の仕組み（`src/loop-detect.mjs`）

1. `--probe` 秒（既定 120 秒）をエミュレーションし、APU 書き込みを記録する（高速化のため 8000Hz で実行）
2. 60Hz フレームごとの書き込み列をシグネチャとし、末尾の検証区間（最大 60 秒、全体の 40% まで）で
   非空フレームの 99.5% 以上が `L` フレーム前と一致する最小の `L` をループ周期とする
   - フレーム呼び出しのサンプル境界による ±1 フレームの揺らぎは許容する（完全一致だと失敗するため）
3. 周期性が成り立つ限界まで 1 フレームずつ遡り、その位置をループ開始点（イントロ終端）とする
4. 「イントロ + ループ 1 周分」の音符を `play_music` で送信する
5. 常駐ウォッチャーが 50ms ごとに `get_player_state` を取得し、再生位置がループ終端の 50ms 前に
   達したら `control_playback({ action: 'seek', seconds: ループ開始秒 })` を送る
6. 別の曲がロードされたら終了する。Ctrl+C でも終了する

ループが検出できなかった場合は、曲末で停止したのを検知して `control_playback(restart)` で先頭から
再生し直すモードに自動で切り替わります。

### 動作確認結果（この NSF、`--probe 120`）

| 曲 | 周期 | イントロ | 一致率 |
|---|---|---|---|
| song 1 | 31.982s | 10.12s | 100.0% |
| song 2 | 30.465s | 0.02s | 100.0% |
| song 3 | 15.349s | 0.02s | 100.0% |
| song 4 | 25.032s | 0.02s | 100.0% |
| song 5 | 17.049s | 0.02s | 100.0% |
| song 6 | 13.699s | 0.02s | 100.0% |
| song 7〜15, 24 | 14〜27s | 0.02〜2.3s | 100.0% |
| song 16, 17 | ループ未検出（曲末リピートにフォールバック） | — | — |

実際に song 6（周期 13.7 秒）で `--loop` を実行し、シークが 4 回発生して
ブラウザが "Agent playing" のまま再生を継続することを確認済みです。

### ループのつなぎ目について（制限）

- OpenPiano の `control_playback(seek)` は `player.seek(seconds, smooth=true)` を呼ぶため、
  シークのたびに 800ms のカメラ・手のトランジションが入ります。
- シーク先は Web Audio のスケジューリングで 25ms 後に発音開始するため、
  ループのつなぎ目にごく短い間（数十 ms）が入る可能性があります（完全なギャップレスではありません）。
- よりシームレスにするには OpenPiano 本体にループ再生機能を追加するのが確実です。

## 抽出の仕組み

1. [`@xromdev/nsf`](https://www.npmjs.com/package/@xromdev/nsf) が NSF の音楽ドライバを 6502 上で実行し、
   APU レジスタ（$4000〜$4017）への全書き込みを時刻付きで記録します。
2. 書き込みを 60Hz のフレームに丸め、チャンネルごとに状態を追跡して音符イベントを作ります（`src/extract.mjs`）。

### ノートオン検出

| チャンネル | レジスタ | ノートオン条件 |
|---|---|---|
| 矩形波1 | `$4000-$4003` | `$4003` 書き込み（タイマー上位 + 長さカウンタロード）かつ発音可能な音量 |
| 矩形波2 | `$4004-$4007` | `$4007` 書き込み |
| 三角波 | `$4008-$400B` | `$400B` 書き込み（`$4008` の reload 値が 0 でない） |

### 音符の長さ

次のいずれかの最小値で打ち切ります。

- 同じチャンネルの次のノートオン
- 矩形波: エンベロープ減衰が 0 になるまで `15 × (period + 1) / 4` フレーム、
  または長さカウンタ（`$4003` 上位5bit、halt フラグが 0 のとき）
- 三角波: `$4008` bit7 が 1 なら長さカウンタ、0 なら reload 値フレーム
- 定音量 0 の書き込み（`$4000/$4004` 下位4bit = 0）、`$4015` のチャンネル無効化

### 左右手・音量

- 矩形波1・矩形波2 → 右手（`hand: "right"`）
- 三角波 → 左手（`hand: "left"`）
- velocity はドライバの音量設定から推定（定音量は `0.25 + 0.6×vol/15`、エンベロープは 0.70〜0.85、三角波は 0.75）
- 曲の先頭音符が 0 秒になるよう正規化

## ファイル構成

```
nfs2midi/
├── nsf2openpiano.mjs         NSF → OpenPiano メイン CLI（--loop で流しっぱなし）
├── gui-server.mjs            GUI アプリのサーバー（API + MCP 常駐 + ループウォッチャー）
├── public/                   GUI アプリの UI（index.html / style.css / app.js）
├── src/
│   ├── extract.mjs           NSF の APU 書き込み → 音符抽出
│   ├── loop-detect.mjs       NSF のループ周期・開始位置の検出
│   ├── openpiano-mcp.mjs     OpenPiano MCP クライアント（stdio / HTTP）
│   ├── extract-notes.mjs     抽出結果の表示・JSON 保存
│   ├── dump-writes.mjs       APU 書き込みのダンプ（解析用）
│   ├── inspect-nsf.mjs       NSF ヘッダ表示
│   └── lib/args.mjs          CLI 引数パーサー・パス解決
└── nsffile_sample/           NSF ファイル置き場（サンプル）
```

## 制限・注意点

- `--loop` なしの場合、抽出は指定した `--seconds` 秒分のぶつ切りです（既定 30 秒）。
  ループさせたい場合は `--loop` を使ってください
  （OpenPiano の上限は 20,000 音）。
- スイープ（`$4001/$4005`）によるピッチ変化は追跡していません（今回の NSF はスイープ無効 `0x08` 固定です）。
- DPCM（`$4011` 直接書き込みによる PCM 再生）とノイズは無視します。
- 曲 27 以降の多くは効果音などの短いトラックで、抽出できる音符が 0〜数音のものがあります。
- OpenPiano が `playing: false` と `sound` メッセージを返した場合、ブラウザの自動再生制限により
  OpenPiano 画面の再生ボタン（▶）をクリックする必要があります。
