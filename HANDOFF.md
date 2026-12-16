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
  - エクスポート音量: 旧来の単一 `volume` を廃止し、**ベース音量 `bassVolume` とその他の音量 `otherVolume`** に分離（各 0..1、既定 0.5）。`toOpenPianoNotes(notes, playHz, { bassVolume, otherVolume, durationScale, beatSeconds })` が `n.bass` に応じて velocity に倍率を掛ける。旧 `volume` は両方の初期値として移行。GUI は 2 本のスライダー（`#bass-volume-slider` / `#other-volume-slider`、0〜100%）で設定し、`POST /api/volumes` `{ bassVolume?, otherVolume? }` → `settings.json` に保存。旧 `POST /api/volume { volume }` は両方に適用の互換 API として存続。`/api/state` の `settings` は `{ bassVolume, otherVolume, durationScale }`
  - ベースパート特定 (`detectBassPart` in `src/extract.mjs`): 各チャンネルの G3（MIDI 55）以下の音符の割合を比較し最大のチャンネルをベースとする（同率なら三角波優先、最大割合 15% 未満ならベースなし＝`channel:null`）。各音符に `bass` フラグを付与。抽出結果に `bass: { channel, label, lowRatio, lowNotes, notes, perChannel }` を追加
  - テンポ推定 (`estimateTempo` in `src/extract.mjs`): 全チャンネルのユニークな音符開始フレームから 4分音符 Q フレームを 19〜55.5（BPM 約 65〜190、0.1 刻み）走査。16分グリッド（Q/4、8 通りの位相オフセット、±1.2f ガウス）への当てはまり `fit` と、Q フレーム後の開始一致率 `beatStrength` を `fit × (0.55 + 0.45 × beat) × prior` で合算。prior は 70〜150 BPM を 1.0 として外側で減点（2倍・半分テンポ対策）。抽出結果に `tempo: { bpm, beatSeconds, quarterFrames, confidence }` を追加
  - レガートカット例外: `toOpenPianoNotes` で、抽出時の長さ `rawSeconds + 1/playHz >= 2 × beatSeconds`（2分音符相当以上）の音符は `durationScale` を掛けず元の長さのままにする
  - GUI の状態カードに「テンポ」「ベース」行を追加（`playback.tempo` / `playback.bass` を `/api/state` が返す）。再生結果メッセージにもテンポ・ベースを表示
  - CLI `nsf2openpiano.mjs`: `--bass-volume` / `--other-volume`（既定 0.5）、旧 `--volume` は両方に適用。出力にテンポ・ベース・音量を表示。GUI サーバーも `--bass-volume` / `--other-volume` 対応
  - テスト結果（Dragon Quest、40秒抽出）: song 1 120BPM/三角波、2 125.9/三角波、3 125/三角波、4 115/三角波、5 112.5/ベースなし、6 105/ベースなし、7 100/ベースなし、10 84.9/矩形波1、13 140.1/矩形波1、14 120/三角波、15 80/三角波、24 120/三角波。曲1 の 1.6s 音は 0.95 倍でも 1.600 のまま、0.383s 音は 0.364 に短縮。GUI でスライダー 3 本（ベース 50%、その他 50%、長さ 95%）と状態表示（120 BPM・三角波 95%）を確認
  - GUI の再生操作を整理: 大きなトグルボタン 1 つ（`#play-button`、再生中は「⏸ 一時停止」/停止中は「▶ 再生」）＋「⏹ 停止」ボタン（`#stop-button`）のみに変更。「⏸ 一時停止」「▶ 再開」「⏮ 先頭へ」の小ボタンは削除。`togglePlayback()` がプレイヤー状態を見て、再生中→`pause`、停止中→選択中の曲がロード済みなら `play`（曲末なら `restart`）、違う曲なら `playSelected()` を実行
  - サーバーの `handleControl stop` を「`pause` → `seek(0)`」に変更（停止で先頭へ戻る。以前は pause のみで位置を保持していた）
  - 設定の即時適用: `POST /api/reapply` → `handleReapply()` が `get_player_state` で現在曲・位置・再生状態を確認し、ロード中の曲が `playback.title` と一致すれば `handlePlay({ reapply: true, position, wasPlaying })` を実行。`handlePlay` は reapply 時に `play_music autoplay:false` → `control_playback seek(position)` → wasPlaying なら `control_playback play`。ループ時はウォッチャーも再開。フロントはスライダーの `change` 後に `reapplySettings()` を呼ぶ。実測: 再生中の曲へ再適用して約 1 秒（981ms）で現在位置付近から再生継続
  - テスト: GUI ボタンが `play-button` と `stop-button` の 2 つだけであることを確認。曲クリック→「⏸ 一時停止」表示、再生ボタンで一時停止→「▶ 再生」表示、停止で `pause`+`seek(0)`、停止後の再生で先頭から（テスト中はユーザー操作と重なったため、最終確認はサーバー状態・API で実施）
  - 注意: テンポ推定は抽出区間の音符から行うため、区間が短いと揺れる（曲1 は 10 秒抽出で 125 BPM、ループ再生時の約 42 秒抽出で 120 BPM）
  - **バグ修正**: `toOpenPianoNotes` の duration 下限が `Math.max(1, 秒)` になっていて 1 秒未満の音符が全て 1 秒に伸びていた（「全部レガート/ペダル的」の直接原因）。下限を 1 フレーム（`1/playHz` ≈ 0.0167s）に修正。抽出時の長さ 0.383s/0.100s → 100% で 0.383/0.100、95% で 0.364/0.095、50% で 0.192/0.050 を確認
  - ユーザーの設定（移行後）: `settings.json` は `{"bassVolume":0.5,"otherVolume":0.5,"durationScale":0.95}`（旧 `{"volume":0.5,"durationScale":0.95}` から移行）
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
  - お気に入り機能を確認: 星クリックで追加（件数バッジ・★更新）、タブ切替で一覧表示、お気に入り行クリックで再生、★で解除、空表示メッセージ、`favorites.json` への永続化。ユーザー自身もお気に入りを多数登録して使用中（52 件）
  - エクスポート音量を確認: velocity スケール（平均 0.828 → 50% で 0.419 → 30% で 0.249）。GUI スライダー初期値 50%、30% へ変更→メッセージ表示、50% に戻して `settings.json` に `{"volume":0.5}` 保存。ブラウザでスライダー表示・動作確認済み
  - ユーザーにより `nsffile_sample` に NSF が追加され、現在 **326 件** が一覧に表示される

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
