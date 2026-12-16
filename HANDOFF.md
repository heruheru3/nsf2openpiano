# HANDOFF

## 【最終ゴール】
NSF（NES 音楽フォーマット）の矩形波1・矩形波2・三角波を抽出し、MCP で接続した OpenPiano に送って再生する中間アプリを動かす。ループ曲は自動検出して流しっぱなし再生できるようにする。NSF 一覧→NSF 選択→曲選択→再生を行う GUI アプリを提供する。

## 【完了したこと】
- `openpiano/` に qiao/openpiano を配置・セットアップ済み（Node v24.14.0 / pnpm 10.8.0）
- `nfs2midi/` に **NSF → OpenPiano 中間アプリ（CLI）** を作成
  - `nsf2openpiano.mjs` … メイン CLI（抽出 → MCP 接続 → `play_music`、`--loop` 常駐ウォッチャー）
  - `src/extract.mjs` … APU 書き込み → 矩形波1・2・三角波の音符抽出
  - `src/loop-detect.mjs` … フレームシグネチャ（±1 フレーム許容・一致率 99.5%）からループ周期・イントロ終端を検出
  - `src/openpiano-mcp.mjs` … OpenPiano MCP クライアント（stdio 子プロセス起動 / `--http`）
  - `src/extract-notes.mjs`, `src/dump-writes.mjs`, `src/inspect-nsf.mjs`, `src/lib/args.mjs`
- `nfs2midi/` に **GUI アプリ** を作成
  - `gui-server.mjs` … HTTP サーバー（既定 http://127.0.0.1:5180/）＋ API（`/api/state`, `/api/nsf`, `/api/play`, `/api/control`, `/api/dir`）。MCP クライアント（stdio 子プロセス）常駐、ループウォッチャー内蔵
  - `public/index.html`, `public/style.css`, `public/app.js` … ダークテーマ UI（NSF 一覧 → 曲選択 → 再生 / ループ設定 / ディレクトリ変更 / 一時停止・再開・先頭へ・停止 / **シークバー** / 接続・再生状態表示）
  - `/api/control` は `pause` / `play` / `restart` / `stop` に加えて **`seek`（`seconds` 指定）** に対応。シークバー操作はこの API を呼ぶ
  - お気に入り機能: `favorites.json`（nfs2midi 直下、.gitignore 済み）に `{ version, favorites: [{ path, song, nsfTitle, artist, addedAt }] }` を保存。API は `POST /api/favorites` `{ path, song, favorite }`（追加/解除）→ `{ ok, favorites }`、`/api/state` の `favorites` に `name` と `available`（現在のディレクトリに存在するか）を付けて返す
  - 曲パネルにタブ「すべての曲」/「★ お気に入り <件数>」、曲タイルに ☆/★ トグル（`.song-cell` 内の `.fav-btn`、クリック委譲で処理）、お気に入りリスト（`.fav-row`）を追加
  - 曲リストは**シングルクリックで選択＋再生**（`song-list` へのイベント委譲。ダブルクリックの2回目のクリックは 450ms ガードで二重送信を防止）
  - ユーザーが途中で追加した「ローカル／オンライン接続先切替（`/api/target`・`--target`・`.target-switch`/`.seg-btn`・`applyTargetUi`/`setTarget`）」は「戻したつもりだったので消してよい」との指示で全削除済み。`/api/state` は `openpianoUrl` のみ（既定 http://127.0.0.1:5173/、`--openpiano-url` で変更可）
  - エクスポート音量（音割れ対策）: `toOpenPianoNotes(notes, playHz, { volume })` が velocity に倍率を掛ける。既定 0.5（50%）。GUI は再生パネルのスライダー（`#volume-slider`、0〜100%、step 5）で設定し、`POST /api/volume` `{ volume: 0..1 }` → `settings.json` に保存（.gitignore 済み）。`/api/state` の `settings.volume` で返す。`/api/play` は `body.volume` があれば設定を更新して使用。GUI サーバーは `--volume V` でも上書き可（`settings.json` より優先）。CLI `nsf2openpiano.mjs` も `--volume`（既定 0.5）対応
  - 音の長さ倍率（レガート調整）: `toOpenPianoNotes(notes, playHz, { durationScale })` が duration に倍率を掛ける。既定 0.95（95%）。GUI は再生パネルのスライダー（`#duration-slider`、50〜150%、step 5）で設定し、`POST /api/duration` `{ durationScale: 0.1..3 }` → `settings.json` に保存。`/api/state` の `settings.durationScale`、`/api/play` の `body.durationScale` 対応。GUI サーバーは `--duration-scale V`、CLI は `--duration-scale`（既定 0.95）対応
  - **バグ修正**: `toOpenPianoNotes` の duration 下限が `Math.max(1, 秒)` になっていて 1 秒未満の音符が全て 1 秒に伸びていた（「全部レガート/ペダル的」の直接原因）。下限を 1 フレーム（`1/playHz` ≈ 0.0167s）に修正。抽出時の長さ 0.383s/0.100s → 100% で 0.383/0.100、95% で 0.364/0.095、50% で 0.192/0.050 を確認
  - ユーザーの設定: `settings.json` は `{"volume":0.7,"durationScale":0.95}`（音量 70% はユーザーが設定、長さ倍率は初期値 95%）
  - 停止後の「再開」「先頭へ」ではループ監視（`playback.loopMode`）を自動で再開する
  - 起動: `cd nfs2midi; pnpm gui`（`node gui-server.mjs`）。既定 NSF ディレクトリは `nfs2midi/nsffile_sample`（`--dir` で変更可、UI からも変更可）
  - ファイル一覧は 900ms ポーリングで自動更新（ディレクトリに NSF を追加すると自動で一覧に現れる）
- 動作確認済み:
  - CLI: 曲1・曲2 の再生、`--loop` で曲6 のループシーク 4 回確認
  - GUI: ブラウザで NSF 選択（Dragon Quest 48曲 / Madoola 32曲）→ 曲選択 → 再生。Madoola Song 1（357 音 / 43.4 秒、ループ周期 37.32s・イントロ 3.75s）が再生開始し、GUI にループ情報・再生位置・接続状態が表示されることを確認
  - GUI シーク: 停止中に 20s へシーク → position 20、再生 → 22.2s、再生中に 5s へシーク → 6.2s で再生継続、シークバー UI で 15s へ → 「シークしました: 0:15」表示・0:15 位置
  - ループとシークの相互作用: ループ再生中にループ終端 1 秒前（40.1s）へシーク → 約 1 秒後にループ監視がループ先頭（3.75s）へ戻し、ループ回数 1 を確認
  - 停止 → 再開でループ監視が再開されることを確認（watcherActive true）
  - 曲のシングルクリック再生を確認（クリックした曲が再生開始する。ダブルクリックの2回目は 450ms ガードで無視）
  - お気に入り機能を確認: 星クリックで追加（件数バッジ・★更新）、タブ切替で一覧表示、お気に入り行クリックで再生、★で解除、空表示メッセージ、`favorites.json` への永続化。ユーザー自身もお気に入りを多数登録して使用中（43 件）
  - エクスポート音量を確認: velocity スケール（平均 0.828 → 50% で 0.419 → 30% で 0.249）。GUI スライダー初期値 50%、30% へ変更→メッセージ表示、50% に戻して `settings.json` に `{"volume":0.5}` 保存。ブラウザでスライダー表示・動作確認済み
  - ユーザーにより `nsffile_sample` に NSF が追加され、現在 **324 件** が一覧に表示される

## 【未完了のタスク（次に実行するステップ）】
- ユーザーの次の指示待ち
- 拡張候補:
  - OpenPiano 本体にループ再生機能を追加して完全シームレスなループにする
  - 各 NSF の曲数・曲名情報の表示（NSF には曲名がないため現状は曲番号のみ）
  - GUI からのカメラ・音量・速度変更、設定の永続化

## 【重要な決定事項・ハマりポイント・制約】
- サンプル NSF ディレクトリは `nfs2midi/nsffile_sample/`。現在 **322 ファイル**がユーザーによって配置されている（例: Dragon Warrior [Dragon Quest]、Madoola no Tsubasa、'89 Dennou Kyuusei Uranai など）
- 現在起動中のプロセス（ユーザーがそのまま使える）:
  - dev サーバー: http://127.0.0.1:5173/（OpenPiano）
  - GUI サーバー: http://127.0.0.1:5180/（`node gui-server.mjs`、バックグラウンド）
  - GUI サーバーが起動した OpenPiano MCP サーバー（stdio 子プロセス、WS ブリッジ 4177）
  - ブラウザに GUI タブと OpenPiano タブが開いて接続済み（GUI はユーザー操作で一時停止状態のことがある）
- OpenPiano の MCP 接続仕様: GUI サーバー起動時に `connectOpenPiano()` で MCP サーバー子プロセスを起動。OpenPiano タブ（5173 など）は ws://127.0.0.1:4177/ws に自動接続。タブ未接続時は `/api/play` がエラーを返し UI に案内を表示
- OpenPiano はループ再生機能なし（曲末で停止）。現状は MCP `control_playback(seek)` を 50ms ポーリングで送る方式（800ms トランジション + 25ms 発音開始遅延で完全ギャップレスではない）
- ループ検出は APU 書き込みの完全一致ではなく **±1 フレーム許容・一致率 99.5% 以上**（フレーム呼び出しの揺らぎ対策）。`--probe` 秒（既定 120、8000Hz で高速エミュレーション）で検出し、見つからなければ曲末リピート（restart）にフォールバック
- NSF 抽出の制約: スイープ未追跡（今回の Dragon Quest はスイープ無効）、ノイズ・DPCM 無視、DPCM 以外は汎用抽出
- GUI API 概要:
  - GET `/api/state` → baseDir, files, mcp, player, playback, watcher
  - GET `/api/nsf?path=...` → NSF ヘッダ情報（path は baseDir 内のみ）
  - POST `/api/play` `{ path, song, loop, seconds }`
  - POST `/api/control` `{ action: pause|play|restart|stop }`
  - POST `/api/dir` `{ dir }`
- 注意: PowerShell で日本語出力がパイプ・Get-Content 経由だと文字化けするが、アプリ動作には無関係（UTF-8 出力）
