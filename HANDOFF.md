# HANDOFF

## 【最終ゴール】
NSF（NES 音楽フォーマット）の矩形波1・矩形波2・三角波を抽出し、MCP で接続した OpenPiano に送って再生する中間アプリを動かす。ループ曲は自動検出して流しっぱなし再生できるようにする。NSF 一覧→NSF 選択→曲選択→再生を行う GUI アプリを提供する。矩形波2chで同じ旋律を遅らせて重ねるディレイ（エコー）は遅れて鳴る側の音符を自動除去して演奏しやすくする。

## 【完了したこと】
- `openpiano/` に qiao/openpiano を配置・セットアップ済み
- `nfs2midi/` に **NSF → OpenPiano 中間アプリ（CLI + GUI）** を作成済み
  - `nsf2openpiano.mjs` … メイン CLI（抽出 → MCP 接続 → `play_music`、`--loop` 常駐ウォッチャー）
  - `gui-server.mjs` … HTTP サーバー（既定 http://127.0.0.1:5180/）＋ API（`/api/state`, `/api/nsf`, `/api/play`, `/api/control`, `/api/dir`, `/api/favorites`, `/api/volumes`, `/api/threshold`, `/api/duration-scale`, `/api/reapply`）。MCP クライアント（stdio 子プロセス）常駐、ループウォッチャー内蔵
  - `public/` … ダークテーマ UI（NSF 一覧 → 曲選択 → 再生、シークバー、お気に入り、各スライダー）
  - `src/extract.mjs` … **チップ状態（APU＋拡張音源）ベースの音符抽出**
  - `src/loop-detect.mjs` … APU 書き込みのフレームシグネチャ（±1 フレーム許容・一致率 99.5%）からループ検出
  - `src/openpiano-mcp.mjs` … OpenPiano MCP クライアント（stdio / `--http`）
  - `src/extract-notes.mjs`, `src/dump-writes.mjs`, `src/inspect-nsf.mjs`, `src/lib/args.mjs`
- 既存の GUI 機能（過去の実装で検証済み）:
  - 再生操作は「▶ 再生／⏸ 一時停止」トグル 1 つ＋「⏹ 停止」のみ。停止は pause+seek(0)。曲シングルクリックで選択＋再生（450ms ガード）
  - シークバー（`/api/control` の `seek`）、ループ監視の再開、ループ終端でループ先頭へシーク
  - お気に入り（`favorites.json`、現在 100 件超。タブ切替・☆/★トグル）
  - 音量分離 `bassVolume` / `otherVolume`（0..1）、`durationScale`（0.1〜2）、`lengthThreshold`（0.5〜4 拍）。変更時は `/api/reapply` で再生中の曲へ即時適用
  - ベースパート判定 `detectBassPart`、テンポ推定 `estimateTempo`、レガートカット `toOpenPianoNotes`（2分音符相当以上は長さ倍率を掛けない）
  - ファイル一覧は 900ms ポーリングで自動更新
- **前回の変更: 抽出方式を「書き込み列の解釈」から「APU の実際の状態の観測」に刷新**
  - 原因: 旧実装は `$4003/$4007/$400B` 書き込みをフレーム単位で解釈していたため、Dragon Warrior II〜IV のドライバで誤変換が多発
    - 同じフレーム内の `$4003` → `$4000` の順序が反映されず、アタック音量を前フレームの低い音量（0x32 など）で評価 → velocity 0.33 の極小音符が大量発生、0.067 秒で切れる
    - ソフトウェアエンベロープの毎フレーム `$4000` 書き換え、同じ高さの再トリガー、`$4003` なしの音量再アタック、スイープ、`$4015` 多用を扱えない
  - 新方式（`src/extract.mjs`）:
    - `NsfPlayer`（@xromdev/nsf）を **8000Hz・oversample 1** で 1 フレームずつ進め（`target = Math.ceil((f+1)*framePeriod) - 1` で PLAY f を起こし次の PLAY を起こさない）、**フレーム末の APU 状態**を `player.apu.snapshot()` で取得
    - audible 判定: pulse は `enabled && !muted && length>0 && level>0`、triangle は `enabled && length>0 && linear>0 && period>=2`
    - ノートオン: ①無音→発音 ②音程が 0.5 半音以上変化 ③矩形波で同じ period への `$4003/$4007` 再書き込み（同じ音の連打） ④矩形波で同じ period のまま実効レベルが +6 以上上昇（`$4003` なしの音量再アタック。`nsf2midi` のレベル変化検出に相当。上げ幅 3 程度のトレモロは拾わない）
    - ノートオフ: APU が無音化したフレーム（長さカウンタ・リニアカウンタ・スイープミュート・`$4015` 無効化・レベル 0 など）または次のノートオン
    - velocity: ノートオン時の実効レベル 0..15 から `0.25 + 0.6 * level / 15`（ハードウェアエンベロープ減衰値・定音量の両方に同じ式）。三角波は 0.75 固定
    - 半音未満の変化はピッチベンド相当として音符を分割しない（OpenPiano はピッチベンド非対応）
    - `options.writes` は後方互換のため受け付けるが使わない（gui-server.mjs / nsf2openpiano.mjs からは削除）
  - 検証:
    - DQ2 song 1: 0.000s 0.400s A4/F4 → 0.400s 0.033s A4/F4 → 0.433s 0.233s A4/F4 → 0.667s G4/C4…、vel 0.85/0.77。三角波ベースは 30 秒抽出で 37 音、テンポ 125 BPM
    - DQ2 song 2: 三角波 23 音を含む 56 音/5s（旧実装は 66 音/10s で三角波 10 音・vel 不足）
    - DQ3 song 3: A4/F4 0.667s…（旧は vel 0.65 のまま。曲データのレベルを反映）
    - DQ3 song 13: p1 トレモロを分割せず、p2 と三角波の交互フレーズを 0.1 秒単位で検出
    - DQ4 song 2: 冒頭 1.567 秒のフェードイン音符が欠落せず、再トリガーも検出
    - DQ4 song 13: 0.083〜0.1 秒の細かいアルペジオ 64 音/3s
    - 全 326 NSF × 開始曲 × 3 秒スキャン: エラー 0、0 音は 3 件（Duck Hunt / Hototogisu / TMNT）で、いずれも APU 検証で対象 3ch が実際に無音（ノイズ・DPCM のみ／$4017 のみ）
    - DQ2 全 50 曲・DQ3 全 39 曲・DQ4 全 108 曲 × 3 秒: エラー 0、0 音は効果音系のみ（DQ2: 26-29,32,33,35,42,45,47,48 / DQ3: 33-38 / DQ4: 36,91,103）
    - ループ統合（CLI スクリプトで確認）: Dragon Quest song1 = 周期 31.982s / イントロ 10.133s / 243 音 / テンポ 120 BPM / ベース三角波、Madoola song1 = 周期 37.315s / イントロ 3.750s / 377 音 / テンポ 128.6 BPM。抽出は 33〜46ms
    - GUI サーバーを新コードで再起動（PID 55820、MCP 子プロセス 4177）。`/api/play` で DQ2 song1 を送信し 181 音 / 31.5 秒 / 125 BPM を確認（1.1 秒）。その後ユーザー操作で別曲に戻った模様
  - README.md を新方式に合わせて更新（抽出の仕組み、制限・注意点）
- **今回の変更: 拡張音源（VRC6 / FDS / N163 / MMC5）に対応**（`src/extract.mjs`）
  - NSF ヘッダの `info.expansion` に応じてチャンネルを自動追加（`channelsFor(info)`）:
    - VRC6: `vrc6_pulse1`, `vrc6_pulse2`, `vrc6_saw` / MMC5: `mmc5_pulse1`, `mmc5_pulse2` / FDS: `fds` / N163: `n163_1`〜`n163_8`（slot 0..7、音符のないスロットは stats.perChannel に載せない）
    - チャンネル順は 基本3ch → VRC6 → MMC5 → FDS → N163
  - `readChannelStates(snapshot, channels)` でフレーム末状態を `{ audible, period, freq, level }` に正規化し、全チャンネル共通の音符検出ロジックを使う
    - VRC6 pulse: `enabled && volume>0 && !halted`、freq=`vrc6PulseFrequency(period, shift)`、level=volume(0..15)
    - VRC6 saw: `saw.enabled && saw.rate>0 && !halted`、freq=`vrc6SawFrequency(period, shift)`、level=round(rate/63*15)
    - FDS: `!halted && frequency>0 && gain>0`、freq=`fdsFrequency(frequency)=CPU*frequency/4194304`、level=round(gain/32*15)。master は 0 が最大音量なので velocity には使わない
    - N163: active の各スロット、`volume>0 && frequency>0`、freq=`CPU*frequency/(15*65536*channels*length)`、level=volume
    - MMC5 pulse: `enabled && length>0 && volume>0`、freq=pulseFrequency(period)、level=volume
  - 再トリガー書き込みはチャンネル定義の `retriggerAddrs` に移動: pulse1 `0x4003` / pulse2 `0x4007` / mmc5_pulse1 `0x5003` / mmc5_pulse2 `0x5007` / fds `0x4083` / VRC6・N163 は空（レベル上昇 +6 と音程変化・無音化だけで検出）
  - ハンド: 拡張音源はベース判定（`detectBassPart`）で bass になったチャンネルを left、それ以外を right に設定（notes 作成後）。基本 3ch は従来どおり（三角波=left、矩形波=right）
  - `detectBassPart(notes, channels)`・`buildStats(..., channels)` にチャンネル一覧を渡すように変更（ベース判定は拡張チャンネルも対象）
  - velocity ピーク補正 `VELOCITY_PEAK_FRAMES = 4`: ノートオン直後 4 フレーム以内の実効レベル最大値で velocity を更新（MMC5 パルスの 3→8→10 の立ち上がり対策）。副作用として DQ2 song1 の p2 が 0.77→0.85 に（frame 1 で vol 15 になる実音に一致）
  - CLI 表示: `nsf2openpiano.mjs` のチャンネル内訳を perChannel 全件表示に変更。`extract-notes.mjs` の「最大同時発音数（全チャンネル合計）」
  - 検証:
    - Castlevania 3 JP (VRC6) song1 10s: pulse1 78 / pulse2 80 / vrc6_pulse1 81 / vrc6_pulse2 98 / vrc6_saw 58（bass=vrc6_saw→left）。saw の rate 41→25→22→19→14→9→5 の 7 フレーム周期を 0.116s のベース刻みとして検出
    - Ai Senshi Nicol (FDS) song1 10s: pulse1 70 / triangle 53 / fds 40（F3/F4 交互 7 フレーム周期、vel 0.77）
    - Namco Classic II (N163) song1 10s: n163_5 17 / n163_6 17（E4/C4 等）、Final Lap (N163) 5s: n163_5..8 が 12/12/12/6 音、pitchOutOfRange 88（超低周波のドラム用スロット 4）
    - Yakuman Tengoku (MMC5) song1 5s: mmc5_pulse1 10 / mmc5_pulse2 10、ピーク補正後 vel 0.65（補正前 0.37）
    - 拡張音源 33 ファイル・全 656 曲 × 3 秒: エラー 0。22 ファイルで拡張音符あり（FDS 10/22、VRC6 3/3、N163 3/5、MMC5 1/2）。Family Circuit '91・Dokuganryuu・Nobunaga's Ambition II は N163/MMC5 のデータ書き込みが 0 で拡張音符なし（ヘッダに音源名はあるが曲では未使用）
    - 全 326 NSF × 開始曲 × 3 秒: エラー 0、0 音は前回と同じ 3 件（Duck Hunt / Hototogisu / TMNT）
    - 回帰: DQ1 song1 20s = 123 音 (54/52/17)、Madoola song1 20s = 169 音 (19/85/65)、DQ2 song1 5s = 46 音（前回と一致）
    - 拡張音源のループ統合: MADARA (VRC6) 周期 53.315s / 1154 音 / bass=vrc6_saw、Ai Senshi Nicol (FDS) 27.982s / 1728 音、Megami Tensei II (N163) 6.383s、Tobidase Daisakusen (FDS) 42.648s / 3513 音 でループ検出・抽出 OK
    - Castlevania 3 JP song1・Namco Classic II song1・Yakuman Tengoku song1 は 120 秒プローブでループ未検出（30 秒ぶつ切り）
    - GUI サーバーを新コードで再起動（PID 56252、MCP 42776）。再起動前にユーザーは DQ2 Song 2 を再生中だった（再起動で中断）
  - README.md 更新（対応音源の表、検出条件、制限）
- **今回の変更: マスター音量・ループ検出の刷新（音符イベント列ベース）・10 周連結ループ**
  1. マスター音量（ベース／その他のバランスを保ったまま全体の velocity に掛ける）
     - `extract.mjs` の `toOpenPianoNotes` に `options.masterVolume`（0..1、既定 1）を追加。velocity = 元の velocity × bassVolume/otherVolume × masterVolume
     - GUI: 「マスター音量」スライダー（`#master-volume-slider` / `#master-volume-value`、0〜100%、既定 100%）を追加。`POST /api/volumes { masterVolume }`、`settings.json` の `masterVolume`、`/api/state.settings.masterVolume`、`/api/play` の `body.masterVolume`、GUI サーバー `--master-volume` に対応
     - CLI: `--master-volume V`（既定 1）を追加し、表示にもマスター音量を追加
     - 検証: API で master=0.5 / 0.25 / 1 を設定 → bass/other は不変、settings.json に保存、1.5 はエラー。velocity は master 0.5 で平均 0.504 倍（丸め誤差 ±0.022）
  2. ループ検出を刷新（`src/loop-detect.mjs` を全面的に書き換え）
     - 背景: 旧実装は 60Hz フレームごとの書き込み列シグネチャの一致（検証区間は末尾 40%・最大 60 秒、一致率 99.5%）で、DQ3 song13・DQ4 song13・Castlevania 3 JP などが未検出だった
     - 原因: (a) DQ3 はループ周期が 4058〜4064f と揺れ、固定フレーム長の書き込み比較では一致率 41% しか出ない（音符イベント列なら 100% 一致）。(b) 検証区間 60 秒では周期 49.85 秒の Castlevania 3 を 120 秒プローブで検出できない
     - 新方式（NSFPlay の AUTO_DETECT / DETECT_TIME=30 秒 / チャンネル別検出の考え方を音符イベント向けに調整。NSFPlay 本体のソースは `tool_sample/nsfplay/xgm/devices/Misc/detect.cpp`・`nes_detect.cpp`・`nsf.cpp`）:
       - フレームごとのオンセットグループ（そのフレームに鳴り始めた「チャンネル:音程」のソート済み文字列）の列を作る
       - 末尾 30 秒（`checkSeconds`）の検証区間の N グループが M グループ前と `minMatchRate`（既定 0.98）以上一致する最小の M を、M=4..T0 の全走査で探す
       - M はイベント数。周期フレームは複数周の平均（`cycles`）から算出
       - 1 グループずつ過去に遡り（`K[i-1] === K[i-1+M]`）、周期性が成り立つ限界をループ開始とする
       - ループなし曲（曲末で無音になるワンショット）は末尾 30 秒に音符がなく未検出になる
     - `detectNsfLoop` は `extractNsfNotes` を 1 回呼ぶだけで済むように（旧 `writes` ベースのエミュレーションは廃止）。戻り値から `writes` が消え、`periodEvents` / `tailGroups` / `misses` / `cycles` が増えた
     - 旧 `buildFrameSignatures` / `detectLoopFromSignatures` は削除
     - 検証（120 秒プローブ）: DQ1 song1 = 周期 31.999s / イントロ 9.633s / 100%、DQ3 song13 = 67.714s / 5.200s / 98.1%、DQ4 song13 = 53.898s / 3.067s / 100%、Castlevania 3 JP song1 = 49.853s / 0.815s / 100%、Madoola = 37.332s / 3.617s、MADARA = 53.331s / 0.266s、Ai Senshi Nicol = 27.999s / 0.000s、Gyruss = 46.665s / 12.200s、Tobidase Daisakusen = 42.665s / 2.733s、Megami Tensei II = 6.400s
  3. ループは送信前に 10 周連結（シークによるつなぎ目の切れを解消）
     - `buildLoopedNotes(notes, { loopStartFrame, periodFrames }, { repeats: 10, maxNotes: 20000 })` を追加: イントロ音符 + ループ本体（startFrame < loopStartFrame + periodFrames）を 10 周分シフトして連結。同じチャンネルの次のノートオンで endFrame をクリップ（周回・イントロ境界の重なり防止）。20,000 音を超えないよう周回数を自動調整（最低 1 周）
     - `extract.mjs` に `recalculateStats(notes, baseStats, playHz)` を追加し、連結後の音数・音域・長さを再計算（gui-server / CLI で使用）
     - GUI `buildScore` / CLI `--loop`: 連結後の譜面を送信。`loop` 情報に `repeats` / `introNotes` / `loopNotes` を追加
     - watcher を restart-on-end に統一: これまでの `seek`（ループ終端でループ先頭へ戻す）を廃止し、連結後の曲末で停止したら `control_playback(restart)` で先頭から再生し直す（10 周ごとに 1 回リピート）。GUI の `startWatcher({ title })` は常に `mode: 'restart-on-end'`、`LOOP_MARGIN` は削除。CLI の `runLoopWatcher` も restart-on-end 専用に
     - UI: 再生メッセージ「ループ検出: 周期 Xs（イントロ Ys）を N 周連結」、状態表示「周期 Xs（イントロ Ys）・N 周連結・リピート K 回」
     - 検証（CLI dry-run / スクリプト）: DQ1 song1 = イントロ 63 音 + ループ 178 音 × 10 = 1843 音 / 長さ 329.6s / 重なり 0 / 周回間隔均一。DQ3 song13 = 4587 音 / 682.3s。DQ4 song13 = 9874 音 / 542.0s。Castlevania 3 JP = 16480 音 / 498.5s（上限 20,000 内）。周回境界をまたぐ音符（DQ1 の 2 音）は次周先頭でクリップされることを確認
     - GUI 再起動後の API 確認: `POST /api/play { loop: true }`（DQ1 song1）→ ok, notes=1843, durationSeconds=331.1, loop.repeats=10, watcher={active:true, mode:'restart-on-end'}。OpenPiano 警告「The hands do not play 18 notes that share a key, are out of reach, or come too fast. The audio includes them.」（音は鳴る。連結で音数が増えたため）
     - 全 326 NSF × 開始曲 × 120 秒プローブ: 検出 209 / 未検出 117 / エラー 0。未検出のうち 93 件は曲が途中で終わって無音になるワンショット（Castlevania song1 は 6.4s でドライバ停止、Adventure Island は 24.4s、Tetris は 24.4s 以降無音、MMC5 Yakuman は 57.6s で停止、Namco Classic II は 11.6s で終了など）。残り 24 件は末尾に音符がある検出漏れ候補
     - 24 件の分析で 10 件（19 Neunzehn 68.3s、Maten Douji 102.7s、Daisenryaku 102.4s、Desert Commander 153.6s、Royal Blood 104.0s、Magic of Scheherazade 92.5s、Obocchama Kun 169.8s、Super Star Force 76.8s、Top Rider 46.8s、Ultraman Club 2 146.3s）は周期が長く 120 秒プローブでは届かないだけだった
     - 検出時の末尾を「プローブ末尾」から「最後の音符のフレーム」に変更（プローブ長より前に終わって無音になる曲でも、鳴っている末尾 30 秒を検証区間に使える）。これで Ys II が検出（周期 63.997s / 98.5% / miss 7/453）
     - 240 秒単独の全 326 曲スキャン: 検出 216 / 未検出 110 / エラー 0。ただし 120 秒では検出できていた Mad City・Ai Sensei no Oshiete-WNH・Shadow Gate が 240 秒では未検出になった（曲が 240 秒までに終わる/末尾の位相が変わるため）→ **未指定時は 120 秒 → 見つからなければ 240 秒の段階試行**に変更（`detectNsfLoop` の `probeLengths` 既定 `[120, 240]`、GUI `PROBE_LENGTHS`、CLI `probeLengths`。`--probe S` 指定時はその長さのみ）
     - 段階試行後の確認: Mad City（8.483s / intro 81.263s / 99.1%）、Ai Sensei no Oshiete-WNH（20.299s / 66.264s / 99.2%）、Shadow Gate（23.632s / 59.681s / 99.5%）は 120 秒で found。19 Neunzehn（68.264s / 34.682s / 100%）、Maten Douji（102.663s / 7.483s / 100%）は 240 秒で found。Ys II（63.997s / 0.450s / 98.5%）、DQ2 song1（30.774s / 9.450s / 100%）、DQ4 song13（53.898s / 3.067s / 100%）、Castlevania 3 JP（49.853s / 0.815s / 100%）は 120 秒で found。DQ1 song1（240 秒時 31.996s / 9.633s / 100%）。Marble Madness（最高一致率 95%）・Backgammon は未検出のまま
     - GUI 再起動（最終版）後、`POST /api/play { loop: true }` で 19 Neunzehn を再生確認: 約 2 秒で ok、notes=4405、durationSeconds=718.8、loop={periodSeconds:68.264, loopStartSeconds:34.665, repeats:10, introNotes:285, loopNotes:412}、watcher={active:true, mode:'restart-on-end'}
  - README 更新（マスター音量、ループ検出の仕組み、10 周連結、つなぎ目の制限、オプション表）
- **今回の変更: GUI のお気に入り階層表示・並び替え、曲番号表記の簡略化**（`public/index.html` / `public/app.js` / `public/style.css`、サーバー側変更なし）
  - お気に入りタブ: ソフト（NSF）ごとのグループ表示（`.fav-group` / `.fav-group-head` / `.fav-songs` / `.fav-song-item`）に変更。各曲は番号チップ（例: `03`、クリックで再生）＋★（解除）
  - 並び順切替「追加順」/「A-Z」を追加（`#fav-sort-added` / `#fav-sort-az`、`.fav-toolbar` / `.fav-sort-tabs`）。localStorage キー `nsf2openpiano.favSort`（既定 `added`）に保存
    - `buildFavoriteGroups(list, sort)`: `added` は favorites 配列の順（グループは最初に追加した曲の順、グループ内も追加順）、`az` はソフト名の `localeCompare('ja', { numeric: true, sensitivity: 'base' })` 順（グループ内は曲番号順）
  - ソフト名ヘッダのクリックで `openNsfFromFavorites(group)` → 「すべての曲」タブに切り替えて `selectNsf(path)`（曲は再生しない）。利用不可ならメッセージ表示
  - NSF 一覧クリック時: `renderFiles` のクリックハンドラで `ui.tab === 'favorites'` なら `ui.tab = 'all'; updateTabs()` してから `selectNsf`（`playFavorite` 経由の `selectNsf` はタブを変えない）
  - 曲一覧: 表記を `03` の番号のみに変更し、「開始曲」バッジと title の「（NSF の開始曲）」を削除。`.song-list` を `minmax(56px, 1fr)`・gap 4px、`.song-item` を padding 7px 4px・font-size 13px に詰めた（ボタン実測 約 61×31px、1 行 9 個）
  - レイアウト修正: `.layout` のメディアクエリを `minmax(0, 1fr)` に、`.panel { min-width: 0 }` を追加（曲パネルが横に広がるのを防止）。`.fav-group { flex: none }`（縦 flex の `.favorite-list` 内で `overflow: hidden` により高さ 4px に潰れるのを防止）、`.fav-group-titles` に `flex: 1 1 auto; overflow: hidden`
  - 検証（ブラウザで新規タブを開いて確認、テスト後タブは閉じた）:
    - すべての曲タブ: ボタンが「01」「02」…、バッジ 0、サイズ 約 61×31px。横スクロールなし（docScrollW 670 < viewport 686）
    - お気に入りタブ A-Z: 1943: The Battle of Midway → Adventure Island → Adventures of Lolo 3 → Amagon → Asmik Kun Land …（50 グループ・90 チップ）。追加順: Dragon Quest（02,04,05,01）→ Doraemon（02,05,07）→ Doraemon RPG → City Connection …
    - ソフト名ヘッダ「Dragon Quest」クリック → すべての曲タブに切替、NSF タイトル Dragon Quest、48 曲（01..）、ファイル一覧の active も該当 NSF
    - お気に入りタブ表示中に NSF 一覧の '89 Dennou Kyuusei Uranai をクリック → すべての曲タブに切替、16 曲表示
    - テスト後 localStorage は `added` に戻した。お気に入り件数はユーザー操作で 89→91 に増加していた
  - README 更新（お気に入りの階層・並び順・遷移、曲ボタンの番号表記）
- **今回の変更: piano-velocity を取り込み、自動ベロシティ・サスティンペダル（ピアノ表現）を追加**
  - `tool_sample/piano-velocity` の `src/*.mjs`・`src/index.d.ts`・README・SPEC を `nfs2midi/vendor/piano-velocity/` にコピーして vendor 化（元は `tool_sample` に残置。依存なし）
  - 新規 `src/piano-expression.mjs`:
    - `applyPianoExpression(opNotes, sourceNotes, options)`: opNotes（OpenPiano 形式・秒・velocity 0..1）と、同じ並びの抽出音符 sourceNotes（`bass` フラグ参照）を受け取る
    - 拍へ変換（`time / beatSeconds`、`duration / beatSeconds`、beatSeconds 未指定は 0.5）。入力 velocity は 80 固定（piano-velocity は元 velocity を計算に使わない）
    - `assignPianoVelocities(pvNotes, { dynamic, timeSignature: [4,4], seed: 1, humanize: 2 })`。ベース判定された音符だけ `role: 'bass'`、それ以外は同時発音の最高音を旋律とする推定に任せる
    - 結果の velocity（1..127）を `v/127` で 0..1 に変換してそのまま使う（0.01..1、小数 2 桁丸め）。音量倍率（bassVolume / otherVolume / masterVolume）は掛けない（下記の追加変更参照）
    - `assignSustainPedal(pvNotes, { tempoBpm: 60/beatSeconds, style: pedalStyle, timeSignature: [4,4] })` の CC64 events の `value > 0` 区間を OpenPiano の `pedals: [{ time, duration }]`（秒）に変換（閉じ忘れは最終音符＋リリースで閉じる）
    - `enabled: false` なら元の opNotes と `pedals: []` を返す
    - 性能: 1843 音 80ms / 4587 音 124ms / 16480 音 242ms / 4405 音 142ms（10 周連結後でも軽い）
  - OpenPiano 側の受け口を確認: `play_music` は `notes` に加えて任意の `pedals: [{ time, duration }]`（秒、最大 20,000 件、MAX_TIMELINE_SECONDS = 268,000）を受け付け、MIDI の CC64 としてペダルが付く（`openpiano/packages/agent/src/tools.ts`）
  - GUI サーバー: settings に `pianoExpression`（既定 true）/ `pianoDynamic`（既定 mf）/ `sustainPedal`（既定 true）/ `pedalStyle`（既定 classical）を追加。`POST /api/expression`（バリデーションあり）、`GET /api/state.settings`、`playback.expression`、`buildScore` で `toOpenPianoNotes` の後に `applyPianoExpression` を適用（ループ・非ループ・reapply すべて）、`play_music` に `pedals`（空なら付けない）
  - CLI `nsf2openpiano.mjs`: `--no-piano-expression` / `--piano-dynamic D` / `--no-pedal` / `--pedal-style S` を追加。表示に「ピアノ表現: 有効（強弱 mf / サスティンペダル classical（N 区間））」、`--json` に `pedals` を追加、`play_music` に `pedals` を渡す
  - GUI UI: 再生パネルに「ピアノ表現を自動調整（強弱・サスティンペダル）」チェック、強弱セレクト（ppp..fff）、ペダルチェック、スタイルセレクト（dry/classical/romantic/wet）を `.expr-row` として追加。状態カードに「ピアノ表現」行（`#st-expression`）を追加。`select` のスタイル追加。変更時は `POST /api/expression` → `/api/reapply` で即時適用
  - 検証:
    - CLI dry-run（DQ1 song1 15 秒）: 93 音、既定で「ピアノ表現: 有効（強弱 mf / サスティンペダル classical（19 区間））」、`--no-piano-expression` で無効表示、`--piano-dynamic f --pedal-style romantic` で反映
    - API: `/api/expression` で pianoDynamic f / xx（エラー）/ mf・sustainPedal false / true を確認、settings.json に保存。`/api/state.settings` に新キーが入る
    - 実送信: 再起動直後にユーザーが GUI で複数曲を再生しており、`Final Fantasy 3 - Song 2`（410.8 秒、plays true、`expression: {enabled:true, dynamic:'mf', pedal:true, pedalStyle:'classical', pedals:132}`、エラーなし）や `Flappy - Song 1`（3 区間）で **pedals 付きの play_music が成功**しているのを状態で確認（私からの追加送信はユーザー操作中のため「別の曲を送信中」で弾かれた）
    - ブラウザ UI（新規タブ）: コンソールエラーなし。チェック ON、強弱 mf、ペダル ON、スタイル classical、状態カード「強弱 mf / サスティンペダル classical（3 区間）」を確認。テストタブは閉じた
  - ユーザー設定（現在）: `settings.json` は `{"masterVolume":0.7,"bassVolume":0.7,"otherVolume":0.7,"durationScale":0.65,"lengthThreshold":0.75,"pianoExpression":true,"pianoDynamic":"mf","sustainPedal":true,"pedalStyle":"classical"}`
  - README 更新（ピアノ表現の説明、オプション表、ファイル構成、制限）
- **追加変更: ピアノ表現 ON のとき音量系スライダーを無効化（グレーアウト）**（最新コミットに含む）
  - ユーザー要望「ピアノ表現を自動調整を入れたら、ベース音量とマスター音量の項目はグレーアウトにしてください」への対応
  - UI（`public/app.js` の `applyExpressionControls`）: ピアノ表現 ON のとき `#master-volume-slider` / `#bass-volume-slider` / `#other-volume-slider` を `disabled` にし、ラベル（`closest('label')`）に `.disabled` クラスと title（理由）を付ける。CSS は `.options .vol.disabled { opacity: 0.4; cursor: not-allowed; }`
  - 計算（`src/piano-expression.mjs` の `applyPianoExpression`）: ピアノ表現 ON のときは音量倍率を掛けず、piano-velocity の 1..127 を 0..1（`v/127`）に変換してそのまま送る。音量は「強弱」プリセットで調整する。引数から `masterVolume` / `bassVolume` / `otherVolume` を削除（gui-server の `finalize`・CLI の `finalizeNotes` からも削除）
  - OFF にすると従来どおり `toOpenPianoNotes` の倍率込み velocity と 3 スライダーが有効
  - グレーアウト対象は音量系 3 本（マスター・ベース・その他）のみ。音の長さ（`durationScale`）・カット対象外の長さ（`lengthThreshold`）は duration の調整で独立しているため有効のまま
  - CLI 表示: ピアノ表現 ON の行に「※音量は強弱プリセットで決定（音量スライダーの倍率は使用しません）」を追加、OFF は「NSF の音量と上の音量倍率を使用」
  - README 更新（ピアノ表現 ON 時の音量スライダー無効化・倍率なし）
  - 注意: ピアノ表現 ON では音量倍率が掛からなくなったため、以前の 0.7×0.7 倍より約 2 倍大きくなる（mf の平均 68/127 ≈ 0.54、最大 0.79）。音量を下げたい場合は「強弱」を `p`〜`mp` に下げるか、ピアノ表現をオフにしてスライダーを使う
  - 検証: DQ1 song1 15 秒で OFF = velocity 0.37/0.415/0.42（最小/平均/最大、従来の 0.7×0.7 倍）、ON = 0.26/0.537/0.79（倍率なし・mf）。ブラウザ（新規タブ）でピアノ表現 ON のとき 3 スライダーが `disabled`・ラベル `.disabled`・opacity 0.4、音の長さとしきい値は有効のまま。`/api/expression` で一時的に OFF にするとスライダーが有効（opacity 1）に戻り、ON に戻すと再びグレーアウトすることを確認（設定は ON に戻済み）。コンソールエラーなし。テストタブは閉じた
- **今回の変更: 矩形波2chのディレイ（遅延重複）音符を自動除去**（コミット `ccdc3b4`）
  - 背景: ユーザー要望「矩形波2chを使い、一つの旋律を微妙にずらしてディレイを出している曲がある。この曲は OpenPiano で上手く弾けない。このような音楽の場合はディレイチャンネルを消して演奏に変換して欲しい」。具体例として The Legend of Zelda 曲1、SD Gundam - Gachapon Senshi 3 曲20 が挙げられた
  - 実データ分析:
    - Zelda 曲1: pulse2 の冒頭旋律（A#4 F4 A#4 G#4 F#4 G#4 A#4 F#4 A#4 A4 G4 A4 の 12 音）を pulse1 が 5 フレーム（0.0833s）遅れて同じ音量でなぞる。pulse1 の残りの音（640f 以降の F3/A#2 などの低音パート）はディレイではないので残す必要がある → チャンネル丸ごとではなく **ディレイになっている音符（フレーズ）だけを除去**する方式にした
    - SD Gundam 3 曲20: pulse1 の旋律を pulse2 が 5 フレーム遅れ・小さめの音量でなぞる（曲の冒頭フレーズとループ後半の合計 114 音/30s）。その後 pulse2 は別パートに戻る
  - 実装（`src/extract.mjs`）:
    - `DELAY_DEFAULTS = { maxDelayFrames: 30, minRun: 4, durationTolerance: 2, minOverlapFrames: 1, minDistinctPitches: 2 }`、`DELAY_PAIRS = [['pulse1','pulse2'], ['vrc6_pulse1','vrc6_pulse2'], ['mmc5_pulse1','mmc5_pulse2']]`
    - `detectDelayNotes(notes, options)` / `removeDelayNotes(notes, options)`: 各ペアの両方向（A→B, B→A）を調べ、遅延 d=1..30f ごとに「dst の音符 b が src の音符 a と同音程・`b.startFrame === a.startFrame + d`・長さの差 ±2f 以内・重なり（`min(a.endFrame,b.endFrame) - b.startFrame >= 1f`）」を判定。dst の音符列でこれが連続するランを求め、`minRun` 音以上かつユニーク音程 `minDistinctPitches` 種類以上のランだけを有効とする。有効ランの音符数が最大の d を採用（同数なら小さい d）。有効ランに含まれる dst 音符だけを除去
    - 交互奏法（FF1 プレリュード等のアルペジオ受け渡し）は重なり条件で除外。同音連打だけの偶然一致（Nantettatte!! Baseball '91 の C5×4）は 2 音程条件で除外
    - `extractNsfNotes(file, options)` に `options.removeDelay`（既定 true）と `options.delayOptions` を追加。`detectNotesFromApu` の直後・`detectBassPart` / `estimateTempo` の前に除去を適用（統計・ベース・テンポ・ループ検出すべて除去後の音符で計算される）。戻り値と `stats.delay` に `{ enabled, detectedNotes, removedNotes, segments: [{ source, target, delayFrames, delaySeconds, fromFrame, toFrame, fromSeconds, toSeconds, notes, distinctPitches }] }` を追加。旧 `options.writes` は従来どおり無視
    - `src/loop-detect.mjs`: `detectNsfLoop` が `options.removeDelay` / `options.delayOptions` を `extractNsfNotes` に渡すように変更（`recalculateStats` は baseStats の delay を引き継ぐ）
  - CLI（`nsf2openpiano.mjs`）: `--no-remove-delay` を追加（既定は除去する）。抽出表示に「ディレイ除去: 有効 — 矩形波2 → 矩形波1（遅延 5f = 0.083s、12 音・1 区間） の遅延音符を除去（検出 646 音 → 634 音）」等を追加。`--json` に `delay` を追加。ヘルプ更新
  - GUI サーバー（`gui-server.mjs`）:
    - settings に `removeDelay`（既定 true、`--no-remove-delay` で起動時のみ false）を追加。`POST /api/delay { removeDelay: boolean }` を追加（`handleDelay`、バリデーションあり、settings.json に保存）
    - `buildScore` の引数に `removeDelay` を追加し、`detectNsfLoop` / `extractNsfNotes` へ渡す。`result.delay` を返す。`playback.delay` に `{ enabled, removedNotes, detectedNotes, segments（sourceLabel/targetLabel 付き）}` を保存し、`/api/play` の戻り値・`/api/state.playback.delay` に含める
    - 起動ログと `--help` にディレイ除去を追加
  - GUI UI（`public/index.html` / `public/app.js`）:
    - 再生パネルのオプションにチェック `#remove-delay-check`「矩形波2chのディレイ（遅延重複）を除去」（既定 ON）を追加
    - 状態カードに「ディレイ除去」行 `#st-delay` を追加。`delaySummary(dl)` で「63 音を除去 — 矩形波1 → 矩形波2（遅延 5f = 0.083s、63 音・1 区間）」形式に表示（再生完了メッセージにも同内容を追加）
    - `applyDelayControls()` / `setRemoveDelay(value)`: 変更時に `POST /api/delay` → `POST /api/reapply` で再生中の曲へ即時適用。`applyState` で `settings.removeDelay` を同期
  - README 更新（GUI のチェック、オプション表、抽出の仕組み「ディレイ（エコー）音符の除去」、制限・注意点）
  - 検証:
    - Zelda 曲1 30 秒: OFF 223 音 → ON 211 音（pulse2→pulse1, d=5f=0.0833s, 12 音・1 区間 0.083s〜10.533s）。消えたのは pulse1 の冒頭ディレイ 12 音（pulse1@5 A#4 / @105 F4 / @145 A#4 / @165 G#4 / @175 F#4 / @185 G#4 / @325 A#4 / @425 F#4 / @465 A#4 / @485 A4 / @495 G4 / @505 A4）だけ。pulse1 の後半低音パート（640f 以降）と pulse2 の原旋律は残る。テンポ confidence 0.81→0.91
    - SD Gundam 3 曲20 30 秒: OFF 513 音 → ON 399 音（pulse1→pulse2, d=5f, 114 音・2 区間 [0.1〜10.6s, 21.4〜29.9s]）。テンポ confidence 0.51→0.78
    - ループ検出（120 秒プローブ）: Zelda 曲1 = 周期 79.997s / イントロ 0 / 一致率 100% / 632 音/周 × 10 周 = 6320 音（ON。OFF は 646 音/周）。SD Gundam 3 曲20 = 周期 21.332s / イントロ 0.017s / 100% / 294 音/周 × 10 = 2940 音（ON。OFF は 359 音/周）。どちらも ON/OFF で周期は同じ
    - 回帰: Dragon Warrior（DQ1）song1 15 秒は ON 93 音（除去 0）で OFF と notes が完全一致。構文チェック（extract.mjs / loop-detect.mjs / gui-server.mjs / nsf2openpiano.mjs / app.js）すべて OK
    - CLI dry-run: Zelda 曲1 30s = 211 音（矩形波1 76 / 矩形波2 35 / 三角波 100）、`--no-remove-delay` = 223 音（88/35/100）、SD Gundam 3 曲20 30s = 399 音（181/61/157）、Zelda 曲1 `--loop --dry-run` = 6320 音・「ディレイ除去: 検出 646 音 → 634 音」
    - GUI サーバー再起動（PID 57224、`node gui-server.mjs --dir Z:\Music\nsf_all`）。`/api/state.settings` に removeDelay:true、`/api/delay` の不正値（文字列・未指定）はエラー、false→true で settings.json に保存（既存のユーザー設定値は不変、removeDelay:true が追記）
    - `/api/play` Zelda 曲1 loop:true → ok, notes=6100, durationSeconds=801.5, loop={periodSeconds:79.997, repeats:10, loopNotes:632}, delay.removedNotes=12, warnings 0。SD Gundam 3 曲20 loop:true → ok, notes=2940, durationSeconds=214.7, loop={periodSeconds:21.332, repeats:10, loopNotes:294}, delay.removedNotes=63
    - `/api/reapply`（SD Gundam 3 曲20 で確認）: removeDelay false→ notes=3570・delay.removedNotes=0、true→ notes=2940・delay.removedNotes=63。設定は true に戻済み
    - ブラウザ（新規タブ→テスト後閉じる）: チェック ON、ラベル表示、状態カード「ディレイ除去: 63 音を除去 — 矩形波1 → 矩形波2（遅延 5f = 0.083s、63 音・1 区間）」、UI から OFF→「オフ」・「ディレイ除去を無効に設定しました。再生中の曲に適用しました。」、ON→「63 音を除去 — …」・「…有効に設定しました。再生中の曲に適用しました。」、コンソールエラーなし、再生パネルのレイアウト崩れなし（横はみ出しなし）
    - サンプル 326 ファイル（nsffile_sample）の開始曲 15 秒スキャン（最終条件）: ヒット 14 ファイル・エラー 0・18.6 秒。内訳: Bonks Adventure JP（d=16, 4 音）/ Final Fantasy III 曲1（d=10, 6 音）/ Gemfire (Royal Blood)（d=3, 130 音）/ Gyruss FDS（d=3, 5 音）/ Hi no Tori Houou-hen（d=6, 24 音）/ Namco Classic II（d=6, 38 音）/ Nekketsu Kakutou Densetsu 曲33（d=9, 10 音）/ SD Gundam Gaiden（d=5, 16 音）/ STED（d=12, 12 音）/ Shanghai（d=4, 20 音）/ Wai Wai World（d=1, 10 音）/ Warpman（d=5, 8 音）/ What's Michael FDS（d=3, 16 音）/ Zunou Senkan Galg（d=2, 37 音）
    - **Z:\Music\nsf_all 全体（1577 ファイル）のスキャンは 17 分以上完了せず中断**（タイムアウト付きの抽出が未実装で、極端に重い NSF がある模様）。Z 側は Zelda 曲1 と SD Gundam 3 曲20 の個別検証のみ
- **今回の変更: 音量エンベロープによる同音再アタックの分割（Zelda 曲1 F4→F4、Pooyan 曲3 など）**
  - 背景: ユーザー指摘「Legend of Zelda, The ...nsf 1曲目、2 秒付近は FFG# となるはずが F〜G# になってしまう。おそらくボリュームエンベロープを調整することで音符を分割している。2 つの音に分割できるか」＋「Pooyan (1985-09-20)(Konami)(Hudson)(Hudson).nsf 3曲目も同じ」
  - 原因（APU 状態のダンプで確認）:
    - **Zelda 曲1**: pulse2 の F4 は 100 フレームで開始し、120 フレームで `$4007<=09`（再トリガー書き込み）＋ `$4006<=40` を書いて音量を 6→7→8→9 と上げ直す（140 フレームで A#4 に変化）。再アタック時に period が 319→320 と 1 カウント揺れるため旧条件 `cur.period === prev.period` を満たさず、音量上昇も +1 ずつで LEVEL_JUMP=6 に届かないため、100-140 の 1 音に統合されていた。pulse1 側（5 フレーム遅れのディレイ）も同様
    - **Pooyan 曲3**: pulse1 の D5 (10-32) が正しくは 10-21 D5 + 21-32 D5、E5 (53-74) が 53-64 E5 + 64-74 E5、D5 (96-128) が 96-106 + 106-117 + 117-128。再アタック時に `$4002<=同じ値` と `$4000`（音量 7）を書いて音量を 3→7（+4）に戻す。`$4003` は書かず LEVEL_JUMP=6 未満なので 1 音に統合されていた
  - 実装（`src/extract.mjs` の `detectNotesFromApu`）:
    - 再トリガー書き込み（`retriggerAddrs`: pulse1 `$4003` / pulse2 `$4007` / MMC5 `$5003`,`$5007` / FDS `$4083`）がある場合、`samePeriod` でなくても同じ半音（半音未満の変化）のまま音量が上がっていれば（`cur.level > prev.level`、+1 でも）新規ノートにする → Zelda の 6→7 を拾う
    - `CHANNELS` に `frequencyAddrs` を追加（pulse1 `[0x4002]` / pulse2 `[0x4006]`。周波数下位レジスタのみ）。同じ period のままこのレジスタが書き直され、音量が `RETRIGGER_LEVEL_JUMP = 4` 以上上昇したら再アタックとみなす → Pooyan の 3→7（+4）を拾う。ただしノートオンから `VELOCITY_PEAK_FRAMES = 4` フレーム以内のアタック立ち上がり（2→4→5→9 など）は分割しない
    - `LEVEL_JUMP` は 6 のまま（トレモロ対策を維持）。判定は `(retrigger && (samePeriod || levelRise)) || (samePeriod && freqWrite && level - prevLevel >= 4 && framesSinceStart > 4) || levelJump`
    - 途中の試行錯誤（ハマり）:
      1. LEVEL_JUMP を 6→4 に下げるだけ → DQ3 開始曲（song 3）のアタック立ち上がり 10→15（+5、`$4000` のみの書き込み）を細切れに拾い、62 音→124 音に増えた（A4 が 0-1, 1-23, 23-24, 24-26, 26-27, 27-40 のように分裂）。撤回
      2. frequencyAddrs に `$4002` と `$4006` を入れて「書き込み + 音量上昇（幅不問）」にすると、Zelda は音量更新のたびに `$4004/$4005/$4006/$4000/$4002/$4001` を全部書き直すため、+1 の音量上昇でも分割され、Zelda 曲1 が 229 音→613 音に細切れ化（100-102, 102-104, 104-120…）。`RETRIGGER_LEVEL_JUMP=4` と `$4002`/`$4006` のみに絞って解決
      3. アタック中の上昇（Tetsuwan Atom pulse2 の 2→4→5→9、Double Moon Densetsu、Castle Quest）を分割してしまう問題 → `framesSinceStart > VELOCITY_PEAK_FRAMES` で除外。Tetsuwan Atom の pulse2 は 0-6 C5, 6-12 G4, 12-18 E4… の 6 フレームアルペジオに戻った
  - 検証:
    - Zelda 曲1 30 秒: OFF 229 音 / ON 215 音、ディレイ除去 14 音（冒頭の F4 が 2 音になったため 12→14）。2 秒付近の pulse2 = `100-120:F4 120-140:F4 140-160:A#4 160-170:G#4 170-180:F#4 180-307:G#4`。pulse1 も `105-125:F4 125-145:F4` に分割されディレイ除去される。テンポ ON 90 BPM / confidence 0.92（OFF 0.81）
    - Pooyan 曲3 15 秒: 159 音（pulse1 93 / pulse2 0 / triangle 66）。pulse1 先頭: `0-10:F#5 10-21:D5 21-32:D5 32-37:E5 37-42:F#5 42-53:G5 53-64:E5 64-74:E5 74-85:A5 85-96:F#5 96-106:D5 106-117:D5 117-128:D5 128-133:E5 …`（同音再アタックが 2〜3 音に分割、ディレイ除去なし）。ループ検出 = 周期 11.383s / イントロ 0 / 一致率 100% / 120 音/周 × 10 周 = 1200 音、テンポ 84.5 BPM
    - Zelda 曲1 ループ検出（120 秒プローブ）: 周期 79.997s / イントロ 0 / 一致率 100% / 670 音/周 × 10 周 = 6680 音（前回 634 音/周から増加）、delayRemoved=14、テンポ 90 BPM / confidence 0.85
    - 回帰: DQ3 開始曲（song 3）の 6 秒抽出は pulse1 `0-23:A4 23-26:A4 26-40:A4 40-53:G4 …` の従来の `$4003` 再トリガー分割のみで、LEVEL_JUMP=4 のときの細切れは解消（15 秒で 62 音のまま）。SD Gundam 3 曲20 は OFF 513 / ON 399 / delay 114 で不変。DQ1 は 15 秒の音符数が修正前と一致（326 ファイルの差分リストに現れない）
    - 326 ファイル（nsffile_sample）開始曲 15 秒・removeDelay OFF の修正前後: **60 ファイルで音符数が増加（減少 0）、合計 +519 音**。主な増加: L'Empereur 92→224（+132、同音連打 E4 E4 E4 / D4 D4 D4 等の分割。pulse1 先頭 `3-15:E4 15-19:E4 19-27:E4 27-35:D4 35-43:D4 43-59:D4 …` で 4〜16 フレームの自然な連打）/ Honoo no Toukyuuji 367→408（+41）/ Napoleon Senki 178→213（+35）/ Keroppi 315→334（+19）/ TMNT II 301→318（+17）/ 悪魔城伝説 JP 517→531（+14）/ Pooyan 523→530（+7）
    - GUI サーバー再起動（PID 75736、MCP 子 PID 62628、`--dir Z:\Music\nsf_all`）。`/api/play` Zelda 曲1 loop:true → ok, notes=6460, durationSeconds=801.4, loop={periodSeconds:79.997, repeats:10, loopNotes:668}, delay.removedNotes=14, tempo confidence 0.85, warnings 0。Pooyan 曲3 loop:true → ok, notes=1200, durationSeconds=115.3, loop={periodSeconds:11.383, repeats:10, loopNotes:120}, delay 0, tempo 84.5 BPM, warnings 18 件（「The hands do not play 18 notes that share a key, are out of reach, or come too fast. The audio includes them.」= 同音連打を OpenPiano の手が届かない音として警告。音は鳴る）。最後に Zelda 曲1 を再送信してロード済み
  - README 更新（ノートオン検出の同音再アタック条件、制限・注意点）
- **今回の変更: マスターピッチの推定と音名補正（Ys II 曲1 8〜11 秒 Ch1 の半音ズレ）**
  - 背景: ユーザー指摘「Ys II 1曲目 8秒付近 ピッチで音を半音上げているっぽくて、実際にピアノに渡る音がズレてしまっている。このパターンを修正できる？ ピッチのしきい値で音を上げるか上げないかを判別することになると思う」→ 追加情報「ch1 8〜11秒付近 G#2 A#2 B2 D3 が正解」「オクターブはズレているかもしれない」「Ys2 はマスターピッチ（440Hz）がズレている可能性」「他の曲は問題なく鳴っている。1曲目の8〜11秒のCh1のみがズレているようだ」
  - 原因（APU 状態のダンプで確認）:
    - Ys II のマスターピッチは **A4 ≈ 448Hz（+31 セント）**。曲1 +0.309 / 曲2 +0.311 / 曲3 +0.330 半音
    - Ys II 曲1 の 8〜11 秒 Ch1（pulse1）は、各音のアタック先頭 1 フレームだけ period が 4 カウント小さく、midiF がちょうど .5 を超えて半音上に丸められる。直後から本来の period に戻る（末尾 2 フレームも上ずる）。例: 588f の音は period 465 → midiF 58.51 → round 59 (B3)、589〜593f は 469 → 58.36 → A#3、594〜595f は 465 に戻る。ノートオン時の 1 点だけで音名を決めていたため、8〜11 秒が B3, C4, D#4, F#4, G4… になっていた（本来 A#3, B3, D4, F4, F#4, G#4…。オクターブはさらに上で、ユーザーの正解 G#2 A#2 B2 D3 とは 1 オクターブ差）
    - 8 秒付近の pulse1 の 16 分アルペジオ（B4 D5 F5 D5 B4 F#5 D5 B4、opNotes 7.75〜8.28 秒）は APU の音名どおりで問題なし。ズレていたのは 8.55 秒以降の Ch1（G#3, A#3, B3, D4 …）
  - 実装（`src/extract.mjs`）:
    - `estimateTuning(states, maxFrame, channels)`: 発音中フレームの midiF の小数部を全チャンネル分集め、円周平均（`atan2(Σsin, Σcos)/(2π)`）で A4=440Hz からのずれを推定。戻り値 `{ offset, cents, a4Hz, samples, concentration, reliable, largeOffset }`。`TUNING_LARGE_OFFSET = 0.25` 半音（25 セント）以上・集中度 0.5 以上・サンプル 60 以上で `largeOffset: true`
    - `detectNotesFromApu(..., tuning)`: `tuning.largeOffset` の曲だけ、音符の音程をノートオン時の 1 点ではなく **音符内で観測した丸め値の最頻値** で確定（`recordPitch` で毎フレーム集計し、`close` の `resolvePitch` で確定）。条件: 音程の広がりが 1 半音以内、ノートオン時の音程の連続が 1 フレーム（`startRun <= 1`）、最頻値が音符の過半数（同数なら平均の丸め）。条件外（A4=440Hz に近い曲、グリッサンド・スイープ音、開始音程が 2 フレーム以上続く音）は従来どおり開始時の音程
    - 途中の試行錯誤: 最頻値補正をチューニング条件なしで全曲に適用すると 10 ファイル 187 音が変化（Napoleon Senki のスイープ低音 C#2→D2 が 59 音、Thunder & Lightning 48 音、Kart Fighter 29 音、Pooyan 7 音など）。当初の「1 半音以内」だけの条件では Bayou Billy の C4→E4 などグリッサンド音も変わった。`startRun <= 1`・過半数・1 半音以内の条件に絞ったうえで、`largeOffset`（|offset| >= 25 セント）の曲だけに適用して影響を最小化した
    - `extractNsfNotes`: tuning を推定して `detectNotesFromApu` に渡し、戻り値と `stats` に `tuning` を追加
    - CLI（`nsf2openpiano.mjs`）: `largeOffset` のとき「チューニング: A4 = 447.9 Hz（+31 セント）— マスターピッチがずれているため、音符内で最も長く続いた音程で音名を補正」を表示。`--json` に `tuning` を追加
  - 検証:
    - Ys II 曲1 30 秒: 651 音（pulse1 155）、音名変化は 14 音のみ（pulse1@588 B3→A#3 / @596 C4→B3 / @604 D#4→D4 / @652 F#4→F4 / @660 G4→F#4 …）。tuning = offset +0.3086（+31 セント、A4 447.91Hz、samples 2174、concentration 0.794、reliable true、largeOffset true）
    - Ys II 曲1 の 8〜11 秒 Ch1（opNotes time）: 8.550 G#3, 9.350 A#3, 9.483 B3, 9.616 D4, 10.416 F4, 10.550 F#4, 10.683 G#4, 10.816 F#4, 10.950 F4, 11.083 F#4, 11.216 G#4, 11.350 A#4, 11.483 B4, 11.616 D5, 11.750 F5 …（ユーザーの正解 G#2 A#2 B2 D3 とオクターブを除いて一致）
    - Ys II 曲2・曲3（15 秒）: 音符数・音名とも変化なし（曲2 182 音、曲3 120 音）。tuning は曲2 +0.3112（A4 447.98Hz）、曲3 +0.3304（A4 448.48Hz）
    - Ys II 曲1 ループ検出: 周期 63.997s / イントロ 0.450s / 一致率 98.5%（120 秒プローブ）、曲3: 周期 76.797s / イントロ 0.850s / 100.0%、曲2 は未検出（従来どおり）
    - 回帰: Zelda 曲1（215 音、2 秒の F4×2 分割、ディレイ除去 14 音）、Pooyan 曲3（159 音、同音再アタック分割）、DQ3 曲3（62 音）、SD Gundam 3 曲20（399 音、ディレイ 114 音）で音名・音数の変化なし
    - 326 ファイル（nsffile_sample）開始曲 15 秒の修正前後比較: 音名が変わるのは **2 ファイル・15 音** のみ。Ys II 14 音（上記）と Obocchama-kun 1 音（pulse1@594 A4→A#4。Obocchama-kun は offset -0.276 半音 = A4 433Hz の低めチューニング）
    - 326 ファイルのチューニング推定（15 秒）: |offset| >= 0.15 半音は 35 ファイル（Back to the Future +0.375、Last Armageddon +0.355、Time Twist -0.352、Banana -0.343、Niji no Silk Road +0.336、Seirei Gari +0.314、Ys II +0.309、Nekketsu Kakutou Densetsu -0.305 など）。`largeOffset`（>= 0.25 半音）の曲だけ最頻値補正を適用
    - GUI サーバー再起動（PID 25760、MCP 子 PID 49792、`--dir Z:\Music\nsf_all`）。`/api/play` Ys II 曲1 loop:true → ok, notes=14300, durationSeconds=641.6, loop={periodSeconds:63.997, loopStartSeconds:0, matchRate:0.9845, repeats:10, loopNotes:1448}, tempo=112.5 BPM, bass=triangle, delay.removedNotes=0, warnings 60 件（「The hands do not play 60 notes ...」= 1 フレームの低音や高速アルペジオで OpenPiano の手が届かない音。音声には含まれる）。プレイヤーのタイトルは「Ys 2 - Song 1」
  - README 更新（マスターピッチの推定と音名の補正、制限・注意点）
- **今回の変更: ファイル一覧の ABC インデックスにサイコロ（ランダム選択）ボタンを追加**（`public/app.js` / `public/index.html` / `public/style.css`、サーバー側変更なし）
  - 要望: 「ファイル一覧のA-ZフィルタのZの隣に、サイコロアイコンでランダムなタイトルの選択を入れて」
  - `renderFileIndex(files)`: 27 個の文字ボタン（`#` A-Z）の後（Z の隣）に `.file-index-random` ボタンを追加。5 の目サイコロのインライン SVG（12×12、`currentColor`）。`disabled = files.length === 0`、title「表示中のファイル（N 件）からランダムにタイトルを選ぶ」、aria-label「ランダムなタイトルを選択」
  - `pickRandomFile()`: `filteredFiles()`（現在の検索絞り込み結果。未検索なら全件）からランダムに 1 件選ぶ。選択中のファイル（`ui.selectedPath`）は 2 件以上あるとき除外。お気に入りタブを開いていれば「すべての曲」へ切り替えて `selectNsf(pick.path)`（ファイル一覧クリックと同じ。曲の再生はしない）。`selectNsf` 後、選んだ項目が見えない位置なら一覧を中央付近へスクロール。サイコロボタンは `.flash` で一瞬ハイライト（`selectNsf` が一覧を作り直すので新しいボタンに付け直す）
  - CSS: `.file-index-random { display: grid; place-items: center }`、`.file-index-random svg { display: block; pointer-events: none }`。300px 幅のファイルパネルでも 28 個（27 + サイコロ）が 2 段（14 + 14）に収まる
  - 検証（新規タブ→テスト後閉じる、コンソールエラーなし）:
    - ボタン 28 個、文字列 `#ABCDEFGHIJKLMNOPQRSTUVWXYZ`、サイコロは Z の右隣（Z x=205 / サイコロ x=223、同じ行 y=319）、2 段（offsetTop 297, 319）、横はみ出しなし（idxWidth 307、overflowX -15）
    - 1577 件で 4 回クリック → Rackets & Rivals → Pinball Quest → Romance of the Three Kingdoms II → Double Dragon III と毎回変わり、一覧が選んだ項目へスクロール（itemVisible true）、`#nsf-info` も更新
    - 検索「dragon quest」→「5 / 1577 件」・サイコロ title「表示中のファイル（5 件）から…」・クリックで Dragon Warrior [Dragon Quest] を選択（検索は維持）。0 件「zzzznotfound」→ サイコロ disabled・title「選べるファイルがありません」。× でクリアすると全 1577 件に戻る
    - お気に入りタブでサイコロ → 「すべての曲」タブに切り替わり Rollergames を選択
  - README 更新（ABC インデックスの項にサイコロボタンの説明を追加）
  - 補足: ブラウザ確認の初回、GUI サーバー（PID 25760）が `/api/state` に応答しなくなっていた（タイムアウト・CPU 消費大・stderr なし）ため、MCP 子プロセスと一緒に停止して再起動（PID 43972）。ブラウザ確認は再起動後に実施
- **今回の変更: GUI サーバーが応答しなくなる問題の対策（MCP 接続タイムアウト）**（`src/openpiano-mcp.mjs`）
  - 症状: ユーザー報告「http://127.0.0.1:5180/ が応答無いぞ」。GUI サーバー（PID 43972）が静的ファイル（`/style.css`）も `/api/state` も返さず、CPU を消費（372 秒）・stderr なし。Z ドライブは正常（readdir 1577 件 113ms）。再起動で復旧。同様の停止は PID 25760 でも起きており今回で 2 回目
  - 原因（推定）: `connectOpenPiano`（`src/openpiano-mcp.mjs`）の `client.connect(transport)` にタイムアウトがなく、MCP 子プロセスの起動・initialize がハングすると `ensureMcp()` の `mcpConnecting` が永遠に pending になり、`/api/state` などの MCP 呼び出しがすべて待ち続ける。ブラウザの 900ms ポーリングでリクエストが積み重なり、サーバーが応答しなくなる
  - 対策: `withTimeout(promise, ms, label)` ヘルパーと `DEFAULT_CONNECT_TIMEOUT_MS = 10000` を追加。`connectOpenPiano` の HTTP / stdio 両モードの `client.connect` を 10 秒でタイムアウトさせ、タイムアウト時は `transport.close()` で起動途中の子プロセスを止めてエラーを投げる（`options.timeoutMs` で変更可）。GUI サーバーの `ensureMcp()` は失敗時に `mcpConnecting = null` に戻るので、次のリクエストで再接続を再試行する
  - 検証:
    - 新コードで GUI サーバー再起動（PID 64852、MCP 子 PID 67000、`--dir Z:\Music\nsf_all`）。`/style.css` 28ms、`/app.js` 4ms、`/api/nsf` 2ms、`/api/state` 49ms
    - MCP 子プロセスを kill する復旧テスト: t+1s に `/api/state` が 512ms で応答（`connected:false`）、t+2s に新しい子プロセスで `connected:true`・`player: Commando - Song 3` に自動復旧（state 27ms）。並行して `/style.css` 3ms。固まらず復旧することを確認
    - テスト後、ユーザーは「Commando - Song 3」を再生したまま（OpenPiano タブは WS ブリッジ 4177 に自動再接続）
- **今回の変更: Door Door など PLAY が 1 フレーム内に戻らない NSF で GUI サーバーがハングする問題を修正**（`src/extract.mjs`）
  - 経緯: ユーザー報告「http://127.0.0.1:5180/ に音楽が送られない」「Door Door (1985-07-18)(Chunsoft)(Enix).nsf を確認してみてくれ。これ再生するとハングアップで止まってないか？」。GUI サーバーが再起動直後から数分でメインスレッド CPU 100%・HTTP 無応答になる症状が再発し、`--inspect=127.0.0.1:9229` + `%TEMP%\gui_watchdog.mjs`（4 秒ごとに監視、3 回失敗で `Debugger.pause` → スタックを `%TEMP%\gui-stuck-stack.txt` に保存 → GUI 自動再起動）でスタックを取得: `renderLevels → traceApuFrames → extractNsfNotes → detectNsfLoop → buildScore → handlePlay`。`/api/play` のループ検出（NSF エミュレーション）がメインスレッドを塞いでいた
  - 原因: `@xromdev/nsf` の `NsfPlayer.call()` の実行上限は既定 1000 万サイクル（約 5.6 秒分）。Door Door の PLAY ルーチンは戻らず、`traceApuFrames` が 1 フレームごとに 1000 万サイクル走るため、5 秒抽出でも終わらない（20 秒タイムアウトで未完了）。Z:\Music\nsf_all 全体のスキャンが 17 分超で終わらなかったのも同じ原因
  - 実装: `FrameLimitedNsfPlayer extends NsfPlayer` を追加し、`call()` の上限を INIT は `INIT_CALL_CYCLES = 1_000_000`、PLAY は 1 フレーム分（`ceil(CPU_HZ / playHz)`）× `PLAY_CALL_FRAME_MULTIPLIER = 4` に制限。PLAY が上限で打ち切られた回数（`cpu.pc !== 0x5ff5`）を `cappedPlayCalls` で数え、`CAPPED_PLAY_ERROR_COUNT = 3` 回に達したら `traceApuFrames` が例外「この曲は再生できません（ドライバの PLAY ルーチンが 1 フレーム内に戻らないため、抽出を中断しました）。」を投げる
  - ユーザー方針「再生できないものは、エラーダイアログで止めてもいい。ハングアップを防ぐほうが大事」に従い、Door Door はエラーで止める（GUI は既存のエラーメッセージ表示）。1 フレーム×1 上限だと Arctic の正当に長い PLAY（最大 43,977 サイクル）が打ち切られて 0 音になったため、×4 上限＋3 回でエラーにした（Arctic は 190 音で復活）
  - 検証:
    - Door Door 曲1: 5 秒抽出が 28ms で上記エラー。GUI の `/api/play` は 50ms で `{ ok:false, error:... }` を返し、`playback.error` に設定。その後も GUI サーバーは応答し続け、別の曲（1943 曲1）が正常に再生できた（2.1 秒、2970 音、364.1 秒、loop 周期 36.0s×10、warnings 0）。OpenPiano のロード曲は「1943: The Battle of Midway - Song 1」
    - Arctic.nsf: 15 秒抽出 68ms・190 音（従来どおり）
    - 326 ファイル（nsffile_sample）開始曲 15 秒の修正前後比較: 変化 0 ファイル（全曲で音符・音名・タイミング同一）
    - GUI サーバーは調査用の `--inspect` / watchdog を止め、通常の `node gui-server.mjs --dir Z:\Music\nsf_all` で起動し直した（PID は HANDOFF に残さない）
  - README 更新（PLAY が 1 フレーム内に戻らない曲はエラーになる旨を制限・注意点に追記）
- **今回の変更: 曲の切り替え・停止時のフェードアウト**（`gui-server.mjs` / `public/app.js` / `public/index.html`）
  - ユーザー要望「曲の切り替えや停止時に、フェードアウトできる？ MCPで相手側のヴォリューム直接操作できたりしないかな」
  - OpenPiano の MCP ツール `configure_player({ volume: 0..1 })` が使えることを確認（`instrument.setVolume` は `setTargetAtTime(level, now, 0.009)` で即時反映）。GUI サーバーに `fadeOutPlayerVolume()`（現在の音量から 0 まで 8 段階・二乗カーブ、既定 300ms）と `restorePlayerVolume()` を追加
  - 呼び出し箇所: `handlePlay` の `play_music` 送信直前（reapply 時は除く、`finally` で音量復帰）。`handleControl` の `stop` はフェードアウト→pause→seek(0)→音量復帰。一時停止・シーク・再開・watcher のリピートではフェードしない
  - 設定: `settings.json` の `fadeOut`（既定 true）/ `fadeOutMs`（既定 300、0〜2000）。`POST /api/fade { fadeOut?, fadeOutMs? }`、GUI 再生パネルの「曲の切り替え・停止時にフェードアウト」チェックと ms 入力（変更は次の切り替え・停止から反映）。GUI 起動オプション `--no-fade-out` / `--fade-out-ms N`
  - `collectState` の改善: `playback.sending` 中は MCP の `get_player_state` を呼ばず、前回取得したプレイヤー状態（`lastPlayer`）を返すようにした（MCP はリクエストを直列処理するため、送信中の割り込みでタイムアウト → `dropMcp()` となり進行中の play_music を壊すのを防ぐ）
  - 検証（設定は fadeOut true / 300ms に戻済み）:
    - 停止: volume 1 → 0.77 → 0.06 → 0 と下がってから playing false（約 600ms）、停止後に volume 1 へ復帰・位置 0
    - 曲の切り替え（Mississippi → Zelda 曲1 → 元の曲）: フェードアウト付きで成功（6460 音 / 801.4 秒、復元 321 音 / 31.5 秒）
    - フェードアウト無効: 停止は約 85ms で即停止し、音量は不変
    - 注意: フェードアウト有効で再生中の 1943 → Ys II 曲1（14,480 音）の切り替えを 2 回試したところ、`play_music` の時点で「No OpenPiano browser tab is connected to the MCP bridge」になった（同じ切り替えをフェードアウト無効で試すと成功、3.7 秒）。フェードアウトの連続 `configure_player` と大きな譜面送信の組み合わせが原因の可能性があるが未調査。再現時は元の曲が再生されたままになる
  - ユーザーは動作確認済み（「もう出来てる。さっさと次行くぞ。厳密に作る必要はない」）
  - README 更新（フェードアウトの説明、オプション表、制限・注意点）
- **今回の変更: 画面右上の設定ボタン＋設定ダイアログ（OpenPiano を開く URL・MCP 接続設定）**
  - 背景: ユーザー質問「ローカルに立てずとも https://openpiano.net/ を開いた状態のブラウザでの演奏の接続は可能？」→ 調査結果:
    - 公開サイトは `https://openpiano.net/?mcp=4177`（`?mcp=<ポート>`。`?mcp=1` は現行の公開サイトではポート 1 扱いで失敗）でローカル MCP ブリッジ `ws://127.0.0.1:4177/ws` に接続できる（`openpiano/packages/agent/src/bridge.ts` の `resolveBridgeUrl`、`bridge-hub.ts` の `DEFAULT_REMOTE_ORIGINS = ['https://openpiano.net', 'https://www.openpiano.net']` が既定で許可。`--local-only` で無効化）。`?mcp=` なしの素の URL では接続しない。Chrome 158 では公開サイト→ローカル接続に Local Network Access の許可が必要（下記の追加検証参照）
    - MCP サーバー/ブリッジ自体はローカルに必要。`https://openpiano.net/mcp` は read-only のカタログ検索のみ（`find_pieces` / `get_piece` / `list_composers` / `list_player_tools`）で `play_music` 等は無い（`openpiano/api/mcp.js` の `REMOTE_TOOLS`）
    - → ユーザー要望「利用のURLを変えられるように。画面右上に設定ボタンを置き、そこでMCP接続系の設定を行う」
  - `gui-server.mjs`:
    - `settings.json` に `openpianoUrl` / `mcpMode`（`stdio`|`http`）/ `openpianoDir` / `mcpPort`（数値 or null）/ `mcpHttpUrl` を追加（`loadSettings`・`settingsPayload`）。起動時の優先順: CLI（`--openpiano-url` / `--openpiano`）→ settings.json → 既定（`http://127.0.0.1:5173/` / `stdio` / `../openpiano` / `null`(4177) / `http://127.0.0.1:4177/mcp`）
    - `ensureMcp` を可変化（`mcpConnectOptions()`: stdio は `{ openpianoDir, port? }`、http は `{ httpUrl }`）＋ `mcpGeneration` による世代管理（接続待ち中に設定が変わったら古い接続を閉じて破棄）。`restartMcp()` で旧接続を await で閉じて再接続
    - `POST /api/mcp`（`handleMcpSettings`）: `openpianoUrl`（http/https のみ）/ `mcpMode` / `openpianoDir`（`packages/mcp/src/cli.ts` の存在確認・絶対パス化）/ `mcpPort`（1〜65535 の整数 or null）/ `mcpHttpUrl`（http/https のみ）、`reconnect: true`、`reset: true`。MCP 設定が変わった（または `reconnect: true`）ときだけ再接続し、失敗時は `reconnectError` を返す（設定自体は保存済み）。変更なしはエラー
    - `/api/state` に `mcpConfig: { mode, openpianoDir, port, httpUrl }` と `defaults`（openpianoUrl / mcpMode / openpianoDir / mcpPort / mcpHttpUrl）を追加。起動ログ・`--help` 更新
  - `src/openpiano-mcp.mjs`: HTTP 接続失敗メッセージに `npx -y openpiano mcp --http` を追記
  - `public/index.html` / `app.js` / `style.css`:
    - `top-actions` の一番右に **「⚙ 設定」** ボタン（`#settings-button`）を追加
    - 設定 `<dialog id="settings-popup">`: OpenPiano を開く URL 入力＋プリセット（ローカル `http://127.0.0.1:5173/` / 公開サイト `https://openpiano.net/?mcp=4177`）、MCP 接続方式ラジオ（stdio / http）、stdio 用フィールド（リポジトリパス・ブリッジポート、空欄で 4177）、http 用フィールド（MCP HTTP URL）、モード別ヒント、現在の接続状態（`#settings-mcp-status`: 接続済み（モード・タブ数）/ タブ未接続 / 未接続）、メッセージ欄、`既定に戻す` / `保存して適用`
    - `app.js`: `fillSettingsForm` / `updateSettingsModeFields` / `renderSettingsStatus` / `submitMcpSettings` / `saveMcpSettings` / `resetMcpSettings` を追加。`applyState` で `data.mcpConfig` を同期し `renderSettingsStatus(data)` を呼ぶ（900ms ポーリングで状態表示が更新される。入力欄はダイアログを開いたときだけ埋める）
  - 検証:
    - 構文チェック（gui-server.mjs / public/app.js / src/openpiano-mcp.mjs）OK
    - API（別ポート 5199、settings.json をバックアップ後に実施）: 不正 URL / 不正 mode / 存在しない dir / 範囲外 port / 変更なし → すべて `ok:false`。URL 変更（`https://openpiano.net/?mcp=1`）→ `reconnect:false`・settings 保存・state 反映。mcpPort 4178 → `reconnect:true`、`http://127.0.0.1:4178/health` が `ws://127.0.0.1:4178/ws` を返す。http 到達不能 URL → `reconnectError` あり・設定は保存。stdio 4177 に戻す → `connected:true`。http `http://127.0.0.1:4177/mcp`（既存ハブ）→ `connected:true`。`reset:true` → 既定に復帰
    - ブラウザ（Playwright + システム Chrome `C:\Program Files\Google\Chrome\Application\chrome.exe`、別ポート 5199）: 設定ボタンは右上（x=1297, right=1374、topbarRight=1400）。ダイアログ初期値・状態「接続済み（stdio・OpenPiano タブ 1）」、公開サイトプリセット → 保存で `#openpiano-link` の href が `https://openpiano.net/?mcp=1`、http ラジオで stdio 欄非表示・http 欄表示・ヒント切替、不正 URL で `.error` 表示（ダイアログは開いたまま・リンク不変）、既定に戻すで local 復帰、✕ で閉じる、コンソールエラー 0。スクリーンショットで見た目確認済み
    - テスト後 `settings.json` を元の値＋新キー（既定値）に復元。本番 GUI サーバーを新コードで再起動（PID 74548、MCP 子 PID 79800、`--dir Z:\Music\nsf_all`）。`/api/state` で `connected:true`・`tabs:1`（ブラウザタブは自動再接続）、`openpianoUrl` = local、`mcpConfig` = stdio を確認
    - テスト用の Playwright スクリプトは `%TEMP%\opencode\test-mcp-settings.mjs` / `test-settings-ui.mjs` / `test-settings-debug.mjs`（settings.json バックアップは `%TEMP%\opencode\settings.json.bak`）
  - README 更新（設定ダイアログの説明、`--openpiano` / `--openpiano-url` の優先順、`POST /api/mcp`、公開サイト `?mcp=4177` の前提）
- **追加修正: 公開サイトの `?mcp=1` が接続できない問題（プリセットを `?mcp=4177` に変更）**
  - ユーザー報告「URL https://openpiano.net/?mcp=1、方式 stdio にしたが、ローカルの方のピアノが鳴る」
  - 調査結果:
    - ブリッジ `/health` の接続タブは `http://127.0.0.1:5173/`（ローカル）の 1 つだけだった → 公開サイトのタブが 4177 に接続できていなかった
    - ヘッドレス Chrome 158 + Playwright で `https://openpiano.net/?mcp=1` を開くと、公開サイトの現行ビルドは `ws://127.0.0.1:1/ws` に接続しようとして `ERR_UNSAFE_PORT`（`?mcp=1` を true ではなくポート 1 として解釈）。ローカルリポジトリのソース（`resolveBridgeUrl`）は `1` を既定ポート扱いするが、公開サイトのデプロイは古い実装
    - `https://openpiano.net/?mcp=4177` にすると `ws://127.0.0.1:4177/ws` に接続しようとするが、Chrome 158 の Local Network Access チェックで `ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS`。`--disable-features=LocalNetworkAccessChecks` で起動したヘッドレス Chrome では接続成功し、`/health` の tabs に `https://openpiano.net/?mcp=4177` が追加された（connectedTabs 2）
    - 原因まとめ: (1) 公開サイトは `?mcp=1` では繋がらない → `?mcp=4177` を使う、(2) Chrome のローカルネットワークアクセス許可が必要な場合がある、(3) ローカルの 5173 タブと両方繋がっているとブリッジが focused / visible なタブを選ぶためローカルが鳴ることがある
    - 途中、ユーザーが設定を http モードにしていたため 4177 ハブが止まり未接続になっていた → API で stdio に戻して復旧（http モードは `npx -y openpiano mcp --http` 等の別プロセスが必要）
  - 修正:
    - `public/app.js` の `PUBLIC_OPENPIANO_URL` と `public/index.html` の設定ダイアログのプリセット・プレースホルダー・ヒントを `https://openpiano.net/?mcp=4177` に変更（`?mcp=1` はポート 1 扱いになる旨と、Chrome のローカルネットワークアクセス許可の案内を追記）。stdio ヒントも `?mcp=${port}` に変更
    - ユーザーの設定 `openpianoUrl` を `https://openpiano.net/?mcp=4177` に更新（mcpMode は stdio のまま。URL 変更のみなので再接続なし）
    - README / HANDOFF の `?mcp=1` 記述を `?mcp=4177` に修正
  - 検証: 構文チェック OK、設定 API で openpianoUrl 更新確認（reconnect false、stdio 継続）。公開サイトの接続は LNA チェック無効のヘッドレス Chrome で確認（2 タブ接続）。GUI サーバーは再起動不要（public はリクエストごとに読み込み）
- **今回の変更: stdio に npx 起動モードを追加（OpenPiano リポジトリの clone 不要で nfs2midi 単体動作）**
  - 背景: ユーザー質問「openpiano.net 利用時は nfs2midi 単体で動作する？ openpiano の clone パス以下のモノは無くても大丈夫？」→ 調査: 現状の stdio は `../openpiano/packages/mcp/src/cli.ts` 固定で clone が必須。公開サイト利用時も MCP サーバー/ブリッジはローカル必須だが、npm 公開の `openpiano@1.1.1`（bin: `dist/cli.js`、依存 `ws` と `@modelcontextprotocol/sdk`、Node >= 22.12）で代替できる（`npx -y openpiano mcp --http --port 4180` → `/health` が `openpiano-mcp 1.1.1` / `ws://127.0.0.1:4180/ws` を返すことを確認）→ ユーザー「2 かな。単体で完結させます」（npx 起動モードを追加）
  - `src/openpiano-mcp.mjs`:
    - `NPX_OPENPIANO_PACKAGE = 'openpiano'`、`buildNpxOpenPianoLaunch({ port })`: Windows は `cmd.exe /d /s /c "npx -y openpiano [--port N]"`（npx.cmd を直接 spawn できないため）、それ以外は `npx -y openpiano [--port N]` を直接起動
    - `connectOpenPiano({ launch: 'repo' | 'npx', ... })` を追加（既定 `repo`）。npx の接続タイムアウト既定は 90 秒（`DEFAULT_NPX_CONNECT_TIMEOUT_MS`、初回ダウンロード用。`timeoutMs` で上書き可）。handle に `launch`（`'repo'` | `'npx'` | `'http'`）を追加。npx 起動失敗時のメッセージに Node.js 22.12+ / npx / 初回ダウンロードの案内を追加
  - `gui-server.mjs`:
    - 設定 `mcpLaunch`（`'npx'` | `'repo'`）を追加。既定は **npx**（`DEFAULT_MCP_LAUNCH = 'npx'`）。優先順: `--mcp-launch` → `--openpiano` 指定時は `repo` → settings.json → 既定 `npx`
    - `mcpConnectOptions()`: http は `{ httpUrl }`、npx は `{ launch: 'npx', port? }`、repo は `{ openpianoDir, port? }`
    - `handleMcpSettings`: `mcpLaunch` バリデーション。`openpianoDir` の検証は repo のときだけ（npx では空・存在しないパスでもエラーにしない。指定があれば絶対パス化して保持）。stdio + repo で保存するときは `packages/mcp/src/cli.ts` の存在を最終確認。`mcpChanged` に `mcpLaunch` を含める
    - `collectState`: `mcp` に `launch`・`connecting` を追加。`mcpConnecting && !mcp` の間（npx 初回ダウンロードなど）は `/api/state` を待たせず未接続（`connecting: true`、`error: null`）として返す
    - 起動ログ・`--help` 更新（`--mcp-launch`、`--openpiano` の説明）
  - `nsf2openpiano.mjs`: `--npx-openpiano` を追加。stdio は既定で npx（`--openpiano DIR` 指定時は repo）、接続モード表示を `stdio（npx -y openpiano）` に
  - UI（`public/index.html` / `app.js` / `style.css`）:
    - 設定ダイアログの stdio 欄に「起動方法（stdio）」セレクト（`#settings-mcp-launch`: `npx` = `npx -y openpiano（clone 不要・初回のみダウンロード）` / `repo` = `OpenPiano リポジトリの MCP サーバー（packages/mcp/src/cli.ts）`）。npx のときはリポジトリパス欄（`#settings-openpiano-dir-field`）を非表示。ヒント文を npx / repo / http で切替
    - 状態表示: `stdio (npx)` / `stdio (リポジトリ)` / `HTTP`。接続中は状態カードを「接続中...（MCP サーバーを起動しています）」（`.conn.warn`）、設定ダイアログを「MCP サーバーを起動中...（npx の初回ダウンロードは時間がかかることがあります）」
    - `.settings-field select` の full width スタイル、`.conn.warn` を追加。stdio ラジオの説明文を「MCP サーバーを子プロセスで起動する（起動方法は下で npx / リポジトリを選択）」に変更
  - 検証:
    - 構文チェック（gui-server.mjs / nsf2openpiano.mjs / src/openpiano-mcp.mjs / public/app.js）OK
    - `connectOpenPiano({ launch: 'npx' })` 単体: 接続 3.1 秒（キャッシュ済み）、`mode=stdio`・`launch=npx`、`get_player_state` が ok/connected true/tabs 1、close OK
    - 別ポート 5199（settings.json を `bak2` にバックアップ後）: 既定 npx で起動し `mcp.launch = npx`・connected true・tabs 1。API: 不正 launch → エラー、repo + 存在しない dir → エラー、repo + 空 dir → エラー、repo 切替 → `reconnect: true`・`launch: repo`・connected true、npx 切替（空 dir）→ `reconnect: true`・`launch: npx`・openpianoDir は既存値保持、reset → `launch: npx`・openpianoUrl 既定
    - ブラウザ（Playwright + Chrome、5199）: 初期 launch `npx`・リポジトリパス欄非表示・状態「接続済み（stdio (npx)・OpenPiano タブ 1）」・ヒントに「clone 不要」、repo 選択でパス欄表示・ヒント切替、repo で保存 → 「設定を保存しました（MCP に再接続しました）」・状態「stdio (リポジトリ)」、npx に戻して保存 → 状態「stdio (npx)」、http ラジオで stdio 欄非表示、コンソールエラー 0。スクリーンショットで見た目確認済み
    - テスト後 `settings.json` を `bak2` ＋ `mcpLaunch: 'npx'` で復元（ユーザーの `openpianoUrl: https://openpiano.net/?mcp=4177`、`keyTranspose: -2` などは維持）。本番 GUI サーバーを新コードで再起動（PID 77480）。プロセスツリーは `cmd.exe /d /s /c "npx -y openpiano"` → `npx-cli.js` → `openpiano/dist/cli.js`（4177 listen）。`/api/state` は `launch: npx`・`connected: true`・`tabs: 1`、`/health` の tabs は `https://openpiano.net/?mcp=4177`（公開サイトのタブが自動再接続）
  - README 更新（npx 既定・repo 切替・OpenPiano リポジトリ不要化・`--mcp-launch` / `--npx-openpiano`）
- **追加: GUI サーバー起動用の `start-gui.bat` / `start-gui.sh` を追加**（`nfs2midi/` 直下）
  - `start-gui.bat`（CRLF・UTF-8 BOM なし、`chcp 65001`）: 自身のディレクトリへ `cd /d "%~dp0"`、`node` の存在確認、引数なしなら `NSF_DIR` 環境変数 → `Z:\Music\nsf_all`（存在すれば）→ 既定（`nsffile_sample`）の順で `--dir` を決めて `node gui-server.mjs` を起動。引数ありなら `node gui-server.mjs %*`（例: `start-gui.bat --dir C:\nsf --port 5180`）。エラー終了時（errorlevel 1）のみ pause
  - `start-gui.sh`（LF）: `#!/bin/sh`、`cd "$(dirname "$0")"`、`node` の存在確認、引数なし＋`NSF_DIR` があれば `--dir "$NSF_DIR"` を付けて `exec node gui-server.mjs "$@"`。`bash -n` 構文チェック OK、WSL で実行して node 未検出メッセージの分岐を確認（WSL には node が無いため起動は未確認）
  - あわせて `gui-server.mjs` の TDZ バグを修正: `--help` が `printHelp()` 内で `DEFAULT_OPENPIANO_URL` 等を参照する前に呼ばれて `ReferenceError: Cannot access 'DEFAULT_OPENPIANO_URL' before initialization` で落ちていた → `opts.help` の判定を既定値定数の宣言後（`DEFAULT_SECONDS` の後）へ移動
  - 検証: `cmd /c "start-gui.bat --help"` をファイル経由（UTF-8）で確認し、起動メッセージ・ヘルプが文字化けなく表示されること（PowerShell のパイプ表示は従来どおり化ける）。`cmd /c start-gui.bat --port 5198` で別ポート起動 → 5198 が listen、`/api/state` が `launch: npx`・connected true・tabs 1、停止後に 5198 が閉じることを確認（本番 5180 / 4177 は無影響）
- **今回の変更: サーバー再起動直後の「前の曲が残って再生中のまま」と GUI 再生ボタンの不具合を修正**
  - ユーザー報告「初回、自動再生されないのと、1943がセットされてしまう」
  - 原因: サーバーを再起動しても公開サイトのタブは開いたままなので、前回の曲（1943 など）がロードされたまま（再生中のこともある）。GUI の再生ボタンは `player.playing` だけを見て「⏸ 一時停止」になり、`togglePlayback` も再生中なら無条件に一時停止していた。そのため起動後の初回に再生ボタンを押しても選択中の曲が再生されず、状態カードには前の曲（1943）が表示されたままだった（テスト用 5199 サーバー起動直後の GUI で、OpenPiano 側の曲が「再生中」表示・再生ボタンが「⏸ 一時停止」になることを再現）
  - 修正:
    - `gui-server.mjs` `collectState`: `stalePlayerPaused` フラグを追加。`!playback.title`（このサーバーがまだ何も送っていない）かつ `st.playing` のとき、`control_playback({ action: 'pause' })` を一度だけ送り、成功したら `st.playing = false` として扱う（起動直後に残っている管理外の再生を停止。以後は何もしない）
    - `public/app.js`: `selectedPlayTitle()` を追加し、`updatePlayButton` は「選択中の曲がロード済みで再生中のときだけ ⏸ 一時停止」、別の曲が再生中でも「▶ 再生」を表示するように変更（`ui.playerTitle` を `renderStatus` で保持）。`togglePlayback` も選択中の曲が再生中のときだけ一時停止し、別の曲がロードされていれば `playSelected()` で選択中の曲を再生するように変更
  - 検証（テスト専用: `OPENPIANO_MCP_PORT=4180` で 5199 サーバーを起動し、LNA チェック無効のヘッドレス Chrome で公開サイト `https://openpiano.net/?mcp=4180` を開いて実施。本番 4177 / 5180 には触れていない）:
    - GUI 初期状態: 選択は `'89 Dennou Kyuusei Uranai` 曲 01、再生ボタンは「▶ 再生」、クリックで再生開始
    - サーバー停止→再起動（公開サイトのタブは開いたまま）→ GUI リロード: 状態カードは前の曲（`'89 Dennou Kyuusei Uranai - Song 1`）が「停止中」、再生ボタンは「▶ 再生」、クリックで選択中の曲が再生され `playing: true`・状態カードも選択曲に更新
  - 注意: 本番の GUI サーバー（bat で起動中の PID 79692）は修正前のコードのまま動いている。`gui-server.mjs` の修正を反映するには bat のウィンドウで Ctrl+C → もう一度 `start-gui.bat` で起動し直す必要がある（`public/app.js` は GUI タブのリロードで反映）
- **今回の変更: `start-gui.bat` / `start-gui.sh` 起動時に OpenPiano をブラウザで自動で開く**
  - 背景: ユーザー指摘「start-gui.bat 実行時に openpiano がブラウザで開かれてないとダメじゃない？」（MCP ブリッジにタブが接続されていないと演奏できないため）
  - `gui-server.mjs`:
    - `--open-browser`（真偽オプション。パーサーの boolean キー一覧に追加）を追加。`--help` に追記
    - `openInBrowser(url)`: Windows は `cmd.exe /d /s /c start "" "<url>"` を `detached: true, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true` で spawn（**`windowsVerbatimArguments: true` が必須**。これがないと Node が引数内の `"` を `\"` にエスケープし、cmd.exe が解釈できず `cmd.exe /d /s /c "start \"\" ..."` が残る）。macOS は `open`、その他は `xdg-open`。`child.on('error')` を握りつぶして開けなくても続行
    - `openOpenPianoOnStartup()`: `ensureMcp()` の完了（成功・失敗問わず）を待ってから `openpianoUrl` を `openInBrowser` で開き、ログに「OpenPiano をブラウザで開きます: <url>」を出す。listen コールバックで `opts['open-browser'] === true` のとき実行
  - `start-gui.bat`（CRLF 維持）/ `start-gui.sh`（LF 維持）: `node gui-server.mjs --open-browser ...` で起動するように変更。起動メッセージに「起動後に OpenPiano の URL を既定のブラウザで開きます」を追記。`--help` 指定時は gui-server 側で help が優先され、ブラウザは開かない
  - 検証:
    - 構文チェック OK、`node gui-server.mjs --help` に `--open-browser` 表示、bat は CRLF 50 / LF only 0、sh は CR 0
    - 5199 で `--open-browser` 付き起動 → ログ「OpenPiano をブラウザで開きます: https://openpiano.net/?mcp=4177」、既定ブラウザ（Edge、http の UserChoice は MSEdgeHTM）が開いて 4177 ブリッジに接続（`/health` tabs=1、URL は `/piece/041-fur-elise?mcp=4177` にリダイレクト）。`cmd.exe ... start "" ...` の残存プロセスなしを確認
    - テスト後 5199 停止。確認時点で 4177 / 5180 は停止中（ユーザーが bat を止めた状態）。テストで Edge に openpiano.net のタブが 1 つ開いたまま
- **今回の変更: 初回再生で音が出ない原因（ブラウザの自動再生制限による音声保留）の検知と案内表示**
  - ユーザー報告「やっぱり初回の自動再生が出来ない。手動で再生すると2回目からは再生できる」→ 質問で確認: 「▶再生を1回押しても鳴らない（ロードはされるが音が出ない。OpenPiano の画面で手動で再生すると鳴り、2回目からは GUI からでも鳴る）」＝ ブラウザの自動再生ポリシーで確定
  - 原因: 公開サイト（openpiano.net）のタブを開いた直後は、ユーザーがそのページを操作していないため AudioContext が suspended。`play_music` はスコアをロードするが `port.play()` が false を返し、`playing: false` / `sound: "The browser holds the sound until the user clicks the page..."` になる。公開サイトの画面で手動再生（クリック）すると解除され、以降は GUI からの自動曲送りでも鳴る。GUI 側のクリックでは解除できない（ブラウザの仕様）
  - 修正:
    - `gui-server.mjs`: `playback.soundHeld` を追加。`handlePlay` で `res.sound` があれば `soundHeld = true`（reapply で再開できなかった場合も true）。`handleControl` で `res.playing === true` なら false、`play`/`restart` で `playing === false` なら true。`collectState` で `st.playing` なら `soundHeld = false`、`playback.soundHeld` を state に返す
    - `public/index.html` / `app.js` / `style.css`: 状態カードの接続行の下に案内バナー `#sound-held`（`.sound-held`、金色の警告枠）を追加。`pb.soundHeld && !(player && player.playing)` のとき「音声が保留されています（ブラウザの自動再生制限）。OpenPiano のタブを一度クリックするか、画面の ▶ 再生ボタンを押すと音が出ます。以降は自動で再生できます。」を表示。`res.sound` の再生メッセージも同じ文言に変更
  - 検証（テスト専用: `OPENPIANO_MCP_PORT=4180` の 5199 サーバー＋ヘッドレス Chrome に `--autoplay-policy=document-user-activation-required` を付けて再現。本番 4177 / 5180 には触れていない）:
    - 公開サイトのタブをクリックせずに GUI の ▶ 再生 → `player.playing: false`、`playback.soundHeld: true`、メッセージに「音声が保留されました…」、`#sound-held` バナー表示（`hidden` 解除）、再生ボタンは「▶ 再生」
    - 公開サイトのタブをクリック → GUI の ▶ 再生 → `player.playing: true`、`soundHeld: false`、バナー非表示、再生ボタン「⏸ 一時停止」、位置が進むことを確認。スクリーンショット `%TEMP%\opencode\gui-sound-held.png`
  - README 更新（自動再生制限の説明、OpenPiano タブのクリック／画面の ▶、Edge・Chrome の自動再生許可設定、`#sound-held` / `playback.soundHeld`）
  - 注意: 初回からクリックなしで鳴らすことはブラウザのセキュリティ仕様上できない（GUI からの操作では解除不可）。回避は (1) 公開サイトのタブを一度クリック／画面の ▶ を押す、(2) ブラウザ設定で `openpiano.net` の自動再生（サウンド）を許可、(3) `--autoplay-policy=no-user-gesture-required` 付きで起動したブラウザ（非推奨）。起動中の本番サーバーには gui-server.mjs の修正が未反映のため再起動が必要
- **追加: 音声保留（初回の自動再生制限）を操作を促すポップアップで案内**
  - ユーザー要望「初回にポップアップで操作を促して」
  - `public/index.html`: `<dialog id="sound-held-popup" class="notice-popup">` を追加（タイトル「音声を有効にしてください」、本文「ブラウザの自動再生制限により、初回は音が出ません。OpenPiano のタブ（openpiano.net）を一度クリックするか、OpenPiano 画面の ▶ 再生ボタンを押すと音が出ます。以降は GUI からの自動再生で鳴ります。」、OK ボタン `#sound-held-popup-close`）
  - `public/app.js`: `ui.soundHeldNotified` を追加。`renderStatus` で `soundHeld` が true になった最初のポーリングで `openSoundHeldPopup()`（`showModal`）を呼び、OK・背景クリック・Esc で閉じる。同じ保留状態では一度閉じれば再表示しない。`soundHeld` が false になったら `soundHeldNotified` をリセットし、解除後に再び保留になったら（公開サイトのリロードなど）再表示する。`#sound-held` の状態カード内バナーは併用
  - `public/style.css`: `.notice-popup`（`<dialog>`、幅 min(92vw, 470px)、`::backdrop`、ヘッダ・本文・フッタ）を追加
  - 検証（独立テスト: `OPENPIANO_MCP_PORT=4180` の 5199 サーバー＋ヘッドレス Chrome `--autoplay-policy=document-user-activation-required`。本番 4177 / 5180 には触れていない）:
    - 初回再生 → `soundHeld: true`、`#sound-held-popup` が開く（タイトル「音声を有効にしてください」）、バナーも表示。スクリーンショット `%TEMP%\opencode\gui-sound-held-popup.png` で見た目確認
    - OK で閉じる → 3 秒待っても（ポーリングが回っても）再表示されない
    - 公開サイトのタブをクリック → GUI の再生 → `playing: true`・`soundHeld: false`・バナー非表示・ボタン「⏸ 一時停止」
    - GUI で停止 → 公開サイトをリロード（未操作状態に戻す）→ 曲 02 を再生 → `soundHeld: true`・ポップアップ再表示・バナー表示
  - 注意: 起動中の本番サーバー（bat）には `gui-server.mjs` の `soundHeld` 修正が未反映のため、bat を再起動して GUI タブをリロードする必要がある（`public/` はリロードで反映）

## 【未完了のタスク（次に実行するステップ）】
- **ユーザーに start-gui.bat で起動してもらう**: bat を実行すると GUI サーバーが起動し、MCP ブリッジ（npx -y openpiano）の起動後に既定ブラウザ（Edge）で `https://openpiano.net/?mcp=4177` が自動で開く。GUI タブ（http://127.0.0.1:5180/）は別途開いてリロードする（必要なら bat で GUI も開くように拡張可能）。OpenPiano を既定ブラウザではなく Chrome で開きたい場合は、Edge ではなく Chrome 側で `https://openpiano.net/?mcp=4177` を開くか、設定の URL を使う
- **ユーザーに確認してもらう（今回の修正）**: 起動中の GUI サーバー（bat）を Ctrl+C で止め、`start-gui.bat` で起動し直す → GUI タブをリロード → 再生ボタンが「▶ 再生」になっていること、押すと選択中の曲（'89 Dennou 曲 01）が再生され、状態カードの曲名が選択曲に変わることを確認。前の曲（1943 など）が OpenPiano 画面に残っていても、起動直後に一度だけ停止され、再生ボタンから選択曲を再生できる。状態カードの曲名は新しい曲を再生するまで前の曲のまま（OpenPiano にアンロード機能がないため）
- **ユーザーに確認してもらう**: GUI タブ（http://127.0.0.1:5180/）をリロード → 「⚙ 設定」に「起動方法（stdio）」が追加され `npx -y openpiano` が選ばれていること（リポジトリパス欄は非表示）。状態カードが「接続済み（OpenPiano タブ 1）」なら公開サイトのまま演奏可能。`openpiano` の clone ディレクトリは nfs2midi の動作には不要（ローカルの Vite dev サーバー `http://127.0.0.1:5173/` を使わないなら `pnpm dev` プロセスも停止してよい）
- npx 起動の注意: 初回は npm から `openpiano@1.1.1` をダウンロードするためネットワーク接続が必要（2 回目以降は `%LOCALAPPDATA%\npm-cache\_npx\...` のキャッシュを使用）。オフライン環境や npx が使えない環境では repo 起動に切り替える。Windows では `cmd.exe` 経由の起動になる
- **ユーザーに公開サイトでの演奏を確認してもらう**:
  1. GUI タブ（http://127.0.0.1:5180/）をリロード（右上の「⚙ 設定」が表示される）
  2. 設定で「OpenPiano を開く URL」が `https://openpiano.net/?mcp=4177`・方式 stdio になっているのを確認（既に設定済み）
  3. Chrome のアドレスバー左のサイト設定（スライダーアイコン）→「ローカル ネットワーク上のデバイス」を確認し、許可されていなければ許可する（公開サイト `openpiano.net` を開いたときに許可プロンプトが出たら許可）
  4. ローカルの OpenPiano タブ（`http://127.0.0.1:5173/`）を閉じる（両方開いていると focused / visible なタブが選ばれる）
  5. ヘッダーの「OpenPiano を開く」で `https://openpiano.net/?mcp=4177` を開き、GUI の状態カードが「接続済み（OpenPiano タブ 1）」になることを確認して再生
- もし LNA を許可しても公開サイトが繋がらない場合は、Chrome の `chrome://flags` の Local Network Access 関連フラグや、`npx -y openpiano app`（スタンドアロン Chrome アプリ）・`http` モード（`npx -y openpiano mcp --http`）を検討する。公開サイトの `?mcp=1` 対応は上流のデプロイ待ち（リポジトリのソースは対応済み）
- フェードアウトの大きな譜面（Ys II 曲1 等）への切り替え時の接続断（上記の注意）は原因未調査。必要になったら、フェードアウトのステップ数削減・間隔調整、または大きな譜面ではフェードアウトを省略するなどの対策を検討
- フェードアウトの GUI コントロール（チェックと ms 入力）のブラウザ確認は未実施（API と停止・切り替え動作は確認済み。ユーザーは動作確認済み）
- **解決済み: GUI サーバーが曲の再生時にハングする問題**（原因は Door Door など PLAY が 1 フレーム内に戻らない NSF の抽出。`FrameLimitedNsfPlayer` で 1 フレーム×4 上限＋3 回でエラー中断に修正。`--inspect` + watchdog は停止し通常起動に戻した。`%TEMP%\gui_watchdog.mjs` と `%TEMP%\gui-stuck-stack.txt` は調査用の残骸）
- マスターピッチ補正の既知の制限: 補正（音符内の最頻値による音名確定）は |offset| >= 25 セントかつ集中度 0.5 以上の曲に限定。25 セント未満の曲はノートオン時の 1 点のままなので、同様のアタック上ずりがあっても補正されない（326 ファイルでは Ys II 14 音と Obocchama-kun 1 音だけが変化）。チューニング推定は曲の開始 15〜240 秒の音程分布から行う。Ys II 曲1 の OpenPiano 送信時は 1 フレームの低音・高速アルペジオにより warnings 60 件（音は鳴る）
- 同音再アタック分割の既知の制限: 条件は「再トリガー書き込み + 音量上昇（+1 でも）」「同じ period + 周波数下位レジスタ書き込み + 音量 +4 以上（ノートオン直後 4 フレーム以内は除外）」「同じ period + 音量 +6 以上」。音量エンベロープだけで +1〜+3 の上げ幅かつ書き込みなしの再アタックは 1 音のまま残る。326 ファイルでは 60 ファイル +519 音（減少 0）の変化。全曲での見た目の確認は未実施
- ディレイ除去の既知の制限: 同音程・同程度の長さ・1 フレーム以上の重なり・4 音以上連続・2 音程以上という条件の自動判定。オクターブ違いのディレイ、遅延 30 フレーム（0.5 秒）超、3 音以下のディレイは対象外。意図的な 2ch ユニゾンや同じ伴奏パターンを 2ch でずらす曲は誤って除去される可能性があるため、その場合は GUI のチェックを OFF か `--no-remove-delay` にする。d=1〜3 フレーム（17〜50ms）の短い重複（Wai Wai World, Zunou Senkan Galg, Gemfire 等）も除去対象になる
- Z:\Music\nsf_all 全体（1577 ファイル）のディレイ検出スキャンは 17 分以上完了せず中断した。全曲での誤検出分布を確認したい場合は、ファイルごとに時間制限（例: 一部の重い NSF をスキップ）を付けて再実行する
- **今回の変更: マスター音量のピアノ表現適用・ファイル一覧の検索＋ABC インデックス・読込ボタンのフォルダ選択**（最新コミットに含む）
  1. **マスター音量だけはピアノ表現（自動強弱）にも掛かるように変更**
     - `src/piano-expression.mjs` の `applyPianoExpression` に `masterVolume` オプション（0..1、既定 1）を追加。
       `velocity = (assignPianoVelocities の値 / 127) × masterVolume` を 0.01..1・小数 2 桁丸めで送る。
       `masterVolume` が指定されない場合の既定は 1（既存の呼び出し互換）。
     - `gui-server.mjs` の `buildScore` 内 `finalize` と `nsf2openpiano.mjs` の `finalizeNotes` から `masterVolume` を渡す。
     - `public/app.js` の `applyExpressionControls`: ピアノ表現 ON で無効化（`.disabled`・`disabled`）するのは
       `#bass-volume-slider` と `#other-volume-slider` のみ。`#master-volume-slider` は常に有効（明示的に disabled=false・ラベル .disabled 除去）。
       OFF では 3 本とも有効（従来どおり `toOpenPianoNotes` の倍率込み velocity）。
     - CLI 表示: ピアノ表現 ON の行を「※強弱はピアノ表現、全体音量はマスター音量を使用（ベース／その他の倍率は使用しません）」に変更。
     - 検証: DQ1 song1 15 秒 mf で master 1.0 = 0.26/0.537/0.79（最小/平均/最大）、
       master 0.5 = 0.13/0.269/0.39（master 1.0×0.5 との差は丸めで最大 0.005、ペダル 19 区間は同一）、
       master 0 = 0.01 固定。CLI `--master-volume 0.5` の `--json` でも 1843 音・velocity 0.12/0.251/0.40・pedals 269 区間。
     - ブラウザ確認（新規タブ、テスト後閉じた）: ピアノ表現 ON で master = 有効（opacity 1）、bass/other = 無効（opacity 0.4）、コンソールエラーなし。
     - README 更新（マスター音量は ON でも有効・自動強弱に乗算、グレーアウトはベース／その他のみ）
  2. **ファイル一覧の文字列検索＋ABC インデックス＋クリアボタン**
     - `public/index.html`: `#file-search`（type=search、placeholder「ファイル名で検索（例: dragon）」）、
       `#file-search-clear`（× ボタン、`hidden` で文字があるときだけ表示）、`#file-filter-count`、`#file-index` を追加。
     - `public/app.js`: `ui.fileSearch` を追加。`filteredFiles()` は小文字化したファイル名への部分一致（空白区切りの複数語は AND）。
       `renderFiles({ resetScroll })` は絞り込み結果を描画し、件数（`全 N 件` / `該当 / 全 件`）、空メッセージ
       「検索に一致する NSF ファイルがありません。」、クリアボタンの表示切替、スクロール位置の保持/リセットを行う。
       `renderFileIndex(files)` は `#`（数字・記号）＋A〜Z の 27 ボタンを生成し、該当ファイルがない文字は `disabled`。
       `jumpToFileLetter(letter)` は該当文字で始まる最初の `li[data-letter]` まで `#file-list` を即スクロール（一瞬 `.flash`）。
       `#file-search` の `input`/`search` で絞り込み、`Esc` と × ボタンでクリアして検索欄へフォーカス。
       ディレクトリ変更時（`applyDirChange`）は検索欄をクリアして全件表示。
     - `public/style.css`: `.file-tools` / `.file-search-row` / `.file-search-clear` / `.file-filter-count` / `.file-index` / `.file-index-btn` と
       `input[type='search']` の共通スタイル（ブラウザ標準の × は `::-webkit-search-cancel-button` で非表示）。
       `.file-index` は gap 2px、`.file-index-btn` は 16×20px・padding 0・font-size 10px に詰め、300px 幅のファイルパネル（内側 266px）で
       27 個が 2 段（14 + 13）に収まる（実測: 2 段・横はみ出しなし。広い画面では 1 段に並ぶ）。
     - 検証（新規タブ→閉じる）: 初期 `全 326 件`・ファイル 326・インデックスは `#ABCDEFGHIJKLMNOPQRSTUVWXYZ`（27 個、
       Q は該当なしで無効）。`dragon` → `11 / 326 件`・11 件すべて一致・有効インデックス `DHL`。`dragon quest` → 4 件（DQ1〜4）。
       `zzzznotfound` → `0 / 326 件`・一覧 0・空メッセージ表示・有効インデックス 0。
       `Esc` でクリア → `全 326 件`・326 件。M クリック → MADARA.NSF が先頭に来る位置（scrollTop 6790、オフセット 0）へ移動。
       # クリック → 先頭（'89 Dennou…）へ移動。× ボタン: `dragon` 入力中のみ表示、クリックで値クリア・326 件・`全 326 件`・検索欄にフォーカス。コンソールエラーなし。
     - README 更新（検索・ABC インデックス・クリアボタンの説明）
  3. **「読込」ボタンでフォルダ選択ダイアログ（エクスプローラー風）を開く**
     - `gui-server.mjs`: `child_process.spawn` を追加。`PICK_DIR_SCRIPT`（PowerShell の `System.Windows.Forms.FolderBrowserDialog` を
       UTF-16LE の `-EncodedCommand` で実行、`-NoProfile -STA -OutputFormat Text`、初期位置は環境変数 `NSF2OP_PICK_INITIAL` = 現在の BASE_DIR、
       TopMost・透明のオーナーフォーム付き、OK なら選択パスを UTF-8 で stdout へ、エラーは stderr へ出して exit 1）。
     - `pickDirectoryOnWindows(initialDir)` が子プロセスを管理（`dirPickerChild`、shutdown 時に kill）。
       `handlePickDir()` は多重起動を拒否、Windows 以外はエラーメッセージを返す。選択結果がディレクトリなら `BASE_DIR` を更新して
       `{ ok: true, baseDir, files }` を返す（キャンセルは `{ ok: true, canceled: true }`）。
     - ルーティング: `POST /api/dir/pick` を追加（`/api/dir` は従来どおりパス直接指定）。
     - `public/app.js`: `#dir-button` のクリックを `pickDir()` に変更（`/api/dir/pick` を呼び、待機中はボタンを「選択中...」で無効化、
       キャンセル時は何もしない、成功時は `applyDirChange(res)` で従来のディレクトリ変更と同じ反映）。
       `dir-input` で Enter は従来どおり `changeDir()`（パス直接入力）。
     - 検証: API スモークテストで実際に PowerShell のダイアログウィンドウ（クラス `#32770`、可視）が開くことを確認。
       `WM_COMMAND IDOK` 送信 → `{ ok: true, baseDir: 現在のディレクトリ, files: 326 }`。`WM_CLOSE` 送信（キャンセル）→ `{ ok: true, canceled: true }`、
       BASE_DIR は不変・サーバー生存・MCP 接続維持。子プロセス残存なし。
       ※ UI の読込ボタンのクリック自体は実ダイアログが開くためブラウザ自動テストでは未実施（コード確認と構文チェックのみ）。
     - README 更新（読込ボタン・`/api/dir/pick` の説明）
- **コミット済み変更まとめ**（8aed97e 以降、最新コミット）: 音量スライダーのグレーアウト（前回）、favorites.json v2 相対パス移行（前回）、
  上記 3 点＋クリアボタン（今回）。`settings.json` はユーザー設定のため未変更（確認時点: `masterVolume:0.8` / `bassVolume:0.7` / `otherVolume:0.7` / `durationScale:0.5` / `lengthThreshold:1` / `pianoExpression:true` / `pianoDynamic:"mf"` / `sustainPedal:true` / `pedalStyle:"dry"`。値はユーザーが GUI から随時変更する）。
- **ユーザーに GUI タブをリロードして今回の変更（マスター音量の有効化、検索・×・ABC インデックス、読込ボタンのフォルダ選択）を確認してもらう**（GUI サーバーは再起動済み PID 24748）
- **前回の変更: お気に入りの保存形式を v2（BASE_DIR からの相対パス）に変更**（最新コミットに含む）
  - お気に入りは従来からサーバー側の `nfs2midi/favorites.json` で管理していたが、インデックスが絶対パス（`favorites[].path`）だったため、
    NSF ディレクトリを移動・変更すると一致しなくなっていた
  - v2 形式: `{ version: 2, index: "relative", favorites: [{ file, song, nsfTitle, artist, addedAt }] }`。
    `file` は BASE_DIR からの相対パス（`/` 区切り。直下の NSF はファイル名のみ）
  - `loadFavorites()` は v2 と v1 の両方を読み込み、v1 の絶対パスは「BASE_DIR 内なら相対パス、BASE_DIR 外ならファイル名」に移行。
    移行時は `favorites.json.v1.bak` に旧ファイルをバックアップ（存在しない場合のみ作成）して v2 で保存し直す
  - `favoritesForClient(files)` は現在の BASE_DIR のファイルと相対パスで照合し、クライアント向けには従来どおり絶対パスの `path` と `name`・`available` を付けて返す（クライアント側は変更なし）
  - `handleFavorite` は `toRelativeFile(abs)` を保存。重複判定も `file + song`。`toRelativeFile` / `toAbsoluteFile` を追加
  - `.gitignore` に `nfs2midi/favorites.json.*.bak` を追加
  - 移行検証: 移行前 135 件（すべて `nsffile_sample` 内の絶対パス、72 種類）→ 移行後 135 件（version 2・index relative・すべて `file` はファイル名・`path` キーなし）、
    全エントリの file/song/nsfTitle/artist/addedAt が一致（mismatches 0）、バックアップ `favorites.json.v1.bak` は移行前と同一内容（135 件・version 1）。
    `/api/state` の favorites は 135 件すべて available、クライアント向け `path` は絶対パスで存在
  - 追加→解除テスト: 未登録曲を追加 → 136 件、追加エントリは相対パス（絶対パスなし）で保存、解除 → 135 件に戻り内容が完全一致
  - ブラウザ確認: お気に入りタブで 74 グループ・137 チップ・unavailable 0（ユーザーが移行後に 2 件追加）、最初のグループ「Dragon Quest」クリックで「すべての曲」に切り替わり 48 曲表示、コンソールエラーなし（テストタブは閉じた）
  - 現在 `favorites.json` は 137 件（version 2）。バックアップは移行時点の 135 件のまま
- **ユーザーに GUI タブをリロードしてピアノ表現（強弱・ペダル）と、ON 時の音量スライダーのグレーアウトを確認してもらう**（GUI サーバーは再起動済み。設定 UI は UI の「ピアノ表現を自動調整」＋強弱＋ペダル＋スタイル。ピアノ表現 ON では音量 3 スライダーが無効になり倍率も掛からない）
- ピアノ表現の既知の制限: 拍子は 4/4 固定、テンポは推定値で一定とみなす、`dynamic` は曲全体で 1 つ（`sections` 未使用）、ペダルは `pedals` の区間として扱いハーフペダルの深さは区別されない。適用時は NSF の音量エンベロープ由来の velocity は使わない（OFF で従来どおり）
- お気に入り曲チップのクリック再生は既存の `playFavorite` をそのまま使用（ブラウザ確認では再生クリックは実施せず、DOM と遷移のみ確認）
- **ユーザーに今回の 3 点（マスター音量・ループ検出の改善・10 周連結ループ）を確認してもらう**（GUI タブをリロード。マスター音量スライダー、DQ3 song13・DQ4 song13・悪魔城伝説 JP などのループ検出、ループ曲のつなぎ目）
- ループ検出が未検出のままの曲が一部ある（段階試行後の全曲スキャンは未実施だが、240 秒スキャンで未検出 110 件の多くは曲末無音のワンショット）。一致率が 98% に届かず未検出の曲: Marble Madness（最高 95%）、Mendel Palace（92.7%）、Napoleon Senki（89%）、Silva Saga（89.7%）、Backgammon、Deep Dungeon III、Hiryuu no Ken 2、Startropics など
  - 原因は未調査。音符抽出の周回ごとの揺れ（欠落・余分）か、ドライバの装飾音・テンポ変化の可能性。必要なら一致率の閾値調整（95% など）や、ミスの多いイベントを無視する比較（音程だけ／チャンネル別）を検討
- ワンショット曲の抽出は `--seconds`（既定 30 秒）ぶん取るため、曲が 6〜25 秒で終わる曲（Castlevania song1・Adventure Island・Tetris など）は後半が無音のまま送信され、restart までの待ちが長い。必要なら「最後の音符から一定時間（例: 2 秒）無音が続いたら抽出を打ち切る」改善を検討
- ループ検出の周期上限はプローブ秒 − 30 秒（最大 240 秒なら約 210 秒）。それを超える曲は `--probe` を増やす
- テストで 19 Neunzehn song1（4405 音・718.8 秒・10 周連結・120→240 秒の段階試行）を OpenPiano に送信済み。ユーザーが GUI で操作すると切り替わる
- 拡張音源の未対応チップ: VRC7（FM 6ch。snapshot に fnum/block/key/sounding/volume はあるがエンベロープ減衰値がなく、サンプル NSF も 0 本）、Sunsoft 5B（Gimmick の 1 本。@xromdev/apu 未対応で別エミュレーションが必要）
- 拡張音源の注意点: 同時発音数が増えるので音数が多くなる（悪魔城伝説 song1 は 10 秒で約 400 音、Tobidase Daisakusen loop は 3513 音）。OpenPiano の上限 20,000 音に注意
- 拡張候補（従来どおり）:
  - OpenPiano 本体にループ再生機能を追加して完全シームレスなループにする
  - 各 NSF の曲名情報の表示（NSF には曲名がないため現在は曲番号のみ）
  - 抽出で音量エンベロープの減衰を MIDI/OpenPiano の表現にどこまで反映するか（現状はノートオン時の実効レベル 1 点）

## 【重要な決定事項・ハマりポイント・制約】
- サンプル NSF ディレクトリは `nfs2midi/nsffile_sample/`（326 ファイル）
- **ユーザー設定**: `settings.json` は現在 `{"masterVolume":0.9,"bassVolume":0.7,"otherVolume":0.7,"durationScale":0.5,"lengthThreshold":0.75,"pianoExpression":true,"pianoDynamic":"mf","sustainPedal":false,"pedalStyle":"dry","timingHumanizeMs":5,"removeDelay":true,"removeTomSweeps":true,"mergeMicroNotes":true,"splitReattacks":true,"riseSplit":true,"riseSplitMode":"C","autoAdvance":true,"shufflePlay":false,"skipShortTracks":true,"autoLoopRepeats":"auto","fadeOut":true,"fadeOutMs":800,"keyTranspose":-2,"openpianoUrl":"https://openpiano.net/?mcp=4177","mcpMode":"stdio","mcpLaunch":"npx","openpianoDir":"E:\\jupy_work\\qwen_sample_game\\nsf2openpiano\\openpiano","mcpPort":null,"mcpHttpUrl":"http://127.0.0.1:4177/mcp"}`（ユーザーが GUI で変更した他の値は触らないこと）
- npx 起動の要点: 既定の stdio は `npx -y openpiano`（npm 公開の `openpiano@1.1.1`、MCP サーバー＋WS ブリッジのみ。ブラウザ用アセットは含まないので公開サイト `https://openpiano.net/?mcp=4177` と組み合わせる）。OpenPiano リポジトリ（clone）は nfs2midi の動作には不要。Windows では `cmd.exe /d /s /c "npx -y openpiano [--port N]"` で起動（`src/openpiano-mcp.mjs` の `buildNpxOpenPianoLaunch`）。npx の接続タイムアウトは 90 秒。GUI サーバー停止時は stdio パイプの切断で npx 側も終了する
- 公開サイト接続の要点: 公開サイトの現行ビルドは `?mcp=1` をポート 1 と解釈して `ws://127.0.0.1:1/ws` に行く（ERR_UNSAFE_PORT）。`https://openpiano.net/?mcp=4177` のようにポート番号を指定すると `ws://127.0.0.1:4177/ws` に接続する（ポートを変えた場合は `?mcp=<ポート>`）。Chrome 158（Local Network Access）では public HTTPS サイト → `ws://127.0.0.1` が `ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS` でブロックされることがある（ヘッドレスで確認。`--disable-features=LocalNetworkAccessChecks` を付けると接続成功）。通常の Chrome では許可プロンプト/サイト設定で「ローカル ネットワーク上のデバイス」を許可する。MCP サーバー/ブリッジはローカルに必要（stdio なら GUI サーバーが子プロセスとして自動起動するので別途起動は不要。別途 `npx -y openpiano mcp --http` を立てる場合は設定を http モードにして `http://127.0.0.1:4177/mcp` に接続）。`https://openpiano.net/mcp` のリモート MCP は read-only カタログ検索のみで演奏ツールは無い。ブラウザの自動再生制限により、タブ上で一度クリックして音声を許可する必要がある。ローカルの 5173 タブと公開サイトのタブを両方開いていると、ブリッジの `pickActiveTab` が focused / visible なタブを選ぶので、公開サイトだけで鳴らしたいならローカルのタブを閉じる。接続タブは `http://127.0.0.1:4177/health` の `tabs` で確認できる
- ループ検出・連結の実装メモ:
  - `detectLoopFromNotes(notes, playHz, maxFrame, options)`: 既定 `checkSeconds=30`、`minMatchRate=0.98`、`minTailGroups=16`、`minPeriodSeconds=1`、`minPeriodEvents=4`
  - 検証区間の末尾は `min(最後の音符のフレーム, maxFrame)` を基準にする（プローブ末尾の無音を無視。曲がプローブ長より前に終わる場合も、鳴っている末尾 30 秒を使う）
  - `T0` は末尾 30 秒の最初のグループのインデックス、`N = G - T0`、`allowedMiss = floor(N*(1-minMatchRate))`。M=4..T0 を全走査し、最初に合格した最小 M を採用（一致率の高さより最小周期を優先）
  - ループ開始は `iStart = T0 - M` から 1 グループずつ遡る（`K[i-1] === K[i-1+M]` の限り）。周期は `cycles = max(1, floor((T0-iStart)/M))`、`periodFrames = (F[iStart+cycles*M]-F[iStart])/cycles`
  - `detectNsfLoop(file, { song, probeLengths: [120, 240] })` は各プローブ長で `extractNsfNotes` → `detectLoopFromNotes` を試し、最初に found した結果を返す（`options.seconds` 指定時は 1 回だけ）。返り値の `seconds` は実際に使ったプローブ長。旧 writes プローブは廃止し、`probe.writes` は返さない
  - `buildLoopedNotes`: `repeats = min(10, floor((20000 - intro.length)/body.length))`、`startFrame` が `loopEndFrame = loopStartFrame + round(periodFrames)` 未満の音符がループ本体。同じチャンネルの次音符 startFrame で endFrame をクリップし、`endFrame > startFrame` の音符だけ残す
  - GUI/CLI の watcher はすべて restart-on-end。ループのシークは行わない。`watcher.seeks` はリピート回数として流用
  - 既知の注意: 連結後に `recalculateStats` を忘れると stats が 1 周分のままになる（今回修正済み）
- 抽出方式の実装メモ:
  - NsfPlayer はコンストラクタで自動 start するので、`player.start(song, true)` で目的の曲を開始し直す（`onWrite` は options で渡す。`report=true` で INIT 書き込みも time 0 で流れる）
  - フレーム進行は `target = Math.ceil((f+1)*player.framePeriod) - 1`。`Math.ceil(nextPlay)+1` 方式だと PLAY が 1 フレーム遅れる／交互に空回りするので注意
  - 8000Hz で 1 フレーム ≒ 133 サンプル、`renderLevels(count, buf)` の buf は pulse1/pulse2/triangle (Uint8Array)、noise (Float64Array)、dmc (Uint8Array) が必要。フレーム末時点の状態なので、フレーム内の瞬間的な 1 フレーム未満の音は取りこぼす
  - `apu.snapshot()` の pulse は `level`（constant ? volume : env.decay）、`muted`（スイープ）、`length`、`enabled`。triangle は `linear` も見る
  - 再トリガー判定の書き込みは `onWrite` の time を `Math.round(time * playHz)` でフレームに丸めて使う。書き込みの `$4003/$4007` は同じフレームのスナップショットに反映される（フレーム末まで進めるため）
- 拡張音源の実装メモ（@xromdev/apu の snapshot。フィールド名は `expansion.js` / `vrc7.js` を参照）:
  - `s.vrc6`: `{ pulse: [{period, volume, duty, constant, enabled}], saw: {period, rate, enabled}, halted, shift }`。周波数式は `expansion.js` の export と同じ（`CPU/(16*((period>>shift)+1))`、saw は `/14`）
  - `s.fds`: `{ frequency, gain(0..32), master(0..3、0が最大音量), wave, halted, modGain, modFrequency }`。周波数は `CPU*frequency/4194304`。$4023（出力ゲート）は @xromdev/apu が処理しない（NsfMachine.write が $4023 を捨てる）が、サンプル 22 本に $4023 を書く NSF は無かった
  - `s.n163`: `{ channels(1..8), active: [{slot, frequency, length, waveAddress, volume, wave}] }`。周波数は `CPU*frequency/(15*65536*channels*length)`。active はスロット 8-n..7 のみ。disabled なら active 空
  - `s.mmc5`: `{ pulse: [{period, volume, duty, constant, halt, length, enabled}], pcm }`。snapshot.volume は既に無音時 0。周波数は 2A03 パルスと同じ
  - `s.vrc7`: `{ channels: [{fnum, block, key, sustain, instrument, volume, sounding}], custom, silenced }`。今回は未使用
  - `info.expansion` に入る名前: `'VRC6'`, `'FDS'`, `'N163'`, `'MMC5'`, `'VRC7'`, `'Sunsoft 5B'`。@xromdev/apu 0.6.1 は Sunsoft 5B 未対応（NsfPlayer の newApu も filter で除外している）
- NSF 抽出の制約:
  - スイープは APU エミュレーション側で適用される（スイープ後の period とミュートを使用）。ただし半音未満の滑らかなピッチ変化はピッチベンドとして再現しない
  - ノイズ・DPCM・MMC5 PCM は無視（従来どおり）
  - 対応拡張音源は VRC6 / FDS / N163 / MMC5。VRC7 と Sunsoft 5B は対象外
- GUI API 概要:
  - GET `/api/state` → baseDir, files, mcp, player, playback, watcher, settings（favorites も含むので CLI 確認時は必要フィールドだけ抜く）
  - GET `/api/nsf?path=...` → NSF ヘッダ情報（path は baseDir 内のみ）
  - POST `/api/play` `{ path, song, loop, seconds }`
  - POST `/api/control` `{ action: pause|play|restart|stop|seek, seconds? }`
  - POST `/api/dir` `{ dir }`（パス直接指定）、`POST /api/dir/pick`（フォルダ選択ダイアログ。応答 `{ ok, baseDir, files }` または `{ ok: true, canceled: true }`）、`POST /api/favorites` `{ path, song, favorite }`、`POST /api/reapply`
- 参考資材: `nfs2midi/tool_sample/nsfplay`（NSFPlay C++ ソース。APU エミュレーションの挙動確認用）、`nfs2midi/tool_sample/n2m`（nsf2midi.exe Ver0.14 と readme。ノートオン検出は「周波数変化検出」「レベル変化時検出（相対閾値付き）」、ピッチベンド、ベロシティ制御という方針）、`tool_sample/piano-velocity`。ツール自体は実行しておらず、readme とソースの方式を参考にした
- 注意: PowerShell で日本語出力がパイプ・Get-Content 経由だと文字化けするが、アプリ動作には無関係（UTF-8 出力）。`Invoke-RestMethod /api/state` は favorites が多く出力が巨大になるので必要な項目だけ表示すること
