// NSF の音源チップの実際の状態から、矩形波1・矩形波2・三角波（＋拡張音源）の音符イベントを抽出する。
//
// 方針:
//   - @xromdev/nsf の NsfPlayer で NSF のドライバを 6502 上で実行し、@xromdev/apu の APU／拡張音源を
//     フレームごとに進める。従来のようにレジスタ書き込みの列を解釈するのではなく、チップの実際の状態
//     （スイープ後の周波数、ハードウェアエンベロープの減衰値、長さカウンタ／リニアカウンタによる
//     無音化など）をフレーム末に観測して音符を検出する。
//     DQ2〜4 のように「毎フレーム $4000 を書き換える」「同じフレーム内で $4003 の後に $4000 を書く」
//     「$4003 を書かずに音量でリトリガーする」「スイープを使う」ドライバでも正しく鳴る。
//   - 対応音源: 内蔵 APU（矩形波1・2、三角波）＋ NSF ヘッダの expansion に応じて
//       VRC6（コナミ: 矩形波2 + ノコギリ波）/ FDS（ディスクシステム: 波形1ch）/
//       N163（ナムコ 106: 最大8ch）/ MMC5（矩形波2）
//     VRC7・Sunsoft 5B は未対応（従来どおり内蔵 APU のみ抽出）。
//   - ノートオン:
//       ・無音 → 発音（チップが実際に音を出せる状態になった）
//       ・発音中に音程が半音以上の変化（半音未満の変化はピッチベンド相当なので音符を分割しない）
//       ・トーン系チャンネルで同じ周波数への再トリガー書き込み（APU $4003/$4007、MMC5 $5003/$5007、FDS $4083）
//       ・トーン系チャンネルで同じ周波数のまま音量が大きく上昇（書き込みなしのレベル再アタック。
//         VRC6 ノコギリ波・N163 など再トリガー用レジスタを特定しにくい音源もこれで拾う）
//         ※ nsf2midi の「レベル変化時検出」に相当。細かいトレモロ（上げ幅 3 程度）は拾わない
//   - ノートオフ: 無音化（長さカウンタ・リニアカウンタ・スイープミュート・$4015 無効化・音量 0 など）
//     または次のノートオン。
//   - ノイズ（$400C-$400F）、DPCM（$4010-$4013）、MMC5 PCM は使わない。
import { parseNsf, NsfPlayer } from '@xromdev/nsf'

export const CPU_HZ = 1789773
export const MIN_MIDI = 21
export const MAX_MIDI = 108
/**
 * OpenPiano に送る目標の最低音。これより低い音（Tetris の C1 など極端な低音）は演奏しない。
 * E1 = 28（約 41Hz）。抽出・ベース判定・テンポ推定には残したまま、送信直前に落とす。
 */
export const TARGET_MIN_MIDI = 28

/**
 * opNotes（OpenPiano 形式）と sourceNotes（抽出音符）は同じ並びなので、
 * 極端に低い音を同じ添字で一緒に取り除く。
 */
export function dropExtremeLowNotes(opNotes, sourceNotes, minMidi = TARGET_MIN_MIDI) {
  if (!Array.isArray(opNotes) || !opNotes.length) return { opNotes, sourceNotes, dropped: 0 }
  const keep = []
  for (let i = 0; i < opNotes.length; i++) {
    const midi = Number(sourceNotes?.[i]?.midi ?? opNotes[i].pitch)
    if (midi >= minMidi) keep.push(i)
  }
  if (keep.length === opNotes.length) return { opNotes, sourceNotes, dropped: 0 }
  return {
    opNotes: keep.map((i) => opNotes[i]),
    sourceNotes: Array.isArray(sourceNotes) ? keep.map((i) => sourceNotes[i]) : sourceNotes,
    dropped: opNotes.length - keep.length,
  }
}

/** APU 状態の観測用サンプルレート（音声は作らないのでループ検出と同じ粗さでよい） */
const ANALYSIS_SAMPLE_RATE = 8000
/** 1 フレーム分（8000Hz で約 133 サンプル）より十分大きい作業バッファ */
const ANALYSIS_BUFFER_SIZE = 1024

// retriggerAddrs: 同じ音程への再書き込みを再トリガーとみなすレジスタ（空ならレベル上昇と音程変化だけで判定）
// frequencyAddrs: 周波数下位レジスタ。同じ period のままここへ書き込みがあり、かつ音量が大きく上がった場合は
//   音量エンベロープの再アタック（同音の再発音）とみなす（例: Pooyan 曲3 は $4002 に同じ値を書いて音量を 3→7 に戻す）。
//   音量だけを更新するドライバは周波数レジスタを毎回書き直すことがあるため、上昇幅の条件（RETRIGGER_LEVEL_JUMP）を併用する
// fixedVelocity: 音量が一定のチャンネルの固定 velocity
export const CHANNELS = [
  {
    id: 'pulse1',
    label: '矩形波1',
    kind: 'pulse',
    hand: 'right',
    retriggerAddrs: [0x4003],
    frequencyAddrs: [0x4002],
  },
  {
    id: 'pulse2',
    label: '矩形波2',
    kind: 'pulse',
    hand: 'right',
    retriggerAddrs: [0x4007],
    frequencyAddrs: [0x4006],
  },
  {
    id: 'triangle',
    label: '三角波',
    kind: 'triangle',
    hand: 'left',
    retriggerAddrs: [],
    fixedVelocity: 0.75,
  },
]

/** NSF ヘッダの expansion 名 → 追加チャンネル定義（@xromdev/apu がエミュレーションできる音源） */
const EXPANSION_CHANNELS = {
  VRC6: [
    { id: 'vrc6_pulse1', label: 'VRC6 矩形波1', kind: 'pulse', hand: 'right', expansion: 'VRC6', retriggerAddrs: [] },
    { id: 'vrc6_pulse2', label: 'VRC6 矩形波2', kind: 'pulse', hand: 'right', expansion: 'VRC6', retriggerAddrs: [] },
    { id: 'vrc6_saw', label: 'VRC6 ノコギリ波', kind: 'pulse', hand: 'right', expansion: 'VRC6', retriggerAddrs: [] },
  ],
  MMC5: [
    { id: 'mmc5_pulse1', label: 'MMC5 矩形波1', kind: 'pulse', hand: 'right', expansion: 'MMC5', retriggerAddrs: [0x5003] },
    { id: 'mmc5_pulse2', label: 'MMC5 矩形波2', kind: 'pulse', hand: 'right', expansion: 'MMC5', retriggerAddrs: [0x5007] },
  ],
  FDS: [
    { id: 'fds', label: 'FDS', kind: 'pulse', hand: 'right', expansion: 'FDS', retriggerAddrs: [0x4083] },
  ],
  N163: Array.from({ length: 8 }, (_, i) => ({
    id: `n163_${i + 1}`,
    label: `N163-${i + 1}`,
    kind: 'pulse',
    hand: 'right',
    expansion: 'N163',
    slot: i,
    // N163 はアドレスポート($F800)経由の書き込みでスロットを onWrite のアドレスだけでは特定できないため、
    // レベル上昇と音程変化でノートオンを検出する
    retriggerAddrs: [],
  })),
}

/**
 * NSF が使う音源に応じたチャンネル一覧を返す（基本 3ch + 拡張音源）。
 * 順序は基本 3ch → VRC6 → MMC5 → FDS → N163 の 8 スロット。
 */
export function channelsFor(info) {
  const channels = [...CHANNELS]
  const expansion = info?.expansion ?? []
  for (const name of ['VRC6', 'MMC5', 'FDS', 'N163']) {
    if (expansion.includes(name)) channels.push(...EXPANSION_CHANNELS[name])
  }
  return channels
}

/** パルス波の周波数（Hz）。timer は 11bit */
export function pulseFrequency(timer) {
  return CPU_HZ / (16 * (timer + 1))
}

/** 三角波の周波数（Hz）。timer は 11bit */
export function triangleFrequency(timer) {
  return CPU_HZ / (32 * (timer + 1))
}

/** VRC6 矩形波の周波数（Hz）。period は 12bit、shift は $9003 の周波数シフト（0/4/8） */
export function vrc6PulseFrequency(period, shift = 0) {
  return CPU_HZ / (16 * ((period >> shift) + 1))
}

/** VRC6 ノコギリ波の周波数（Hz）。14 ステップで 1 周期 */
export function vrc6SawFrequency(period, shift = 0) {
  return CPU_HZ / (14 * ((period >> shift) + 1))
}

/** FDS 波形チャンネルの周波数（Hz）。frequency は 12bit */
export function fdsFrequency(frequency) {
  return (CPU_HZ * frequency) / 4194304
}

/** N163 の周波数（Hz）。frequency は 18bit、length は波形長、channels は有効チャンネル数 */
export function n163Frequency(frequency, length, channels) {
  return (CPU_HZ * frequency) / (15 * 65536 * channels * length)
}

/** MMC5 矩形波の周波数（Hz）。period は 11bit（2A03 パルスと同じ式） */
export function mmc5PulseFrequency(period) {
  return CPU_HZ / (16 * (period + 1))
}

/** 周波数（Hz）→ MIDI ノート番号（小数） */
export function frequencyToMidi(freq) {
  return 69 + 12 * Math.log2(freq / 440)
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']

/** MIDI ノート番号 → 音名（例: 60 → "C4"） */
export function midiToName(midi) {
  return NOTE_NAMES[midi % 12] + String(Math.floor(midi / 12) - 1)
}

/**
 * 1 フレーム末の snapshot から、各チャンネルの状態を読む。
 * 状態: { audible（実際に発音しているか）, period（音程の生値）, freq（Hz）, level（実効音量 0..15） }
 */
function readChannelStates(s, channels) {
  const out = {}
  const vrc6 = s.vrc6
  const fds = s.fds
  const n163 = s.n163
  const mmc5 = s.mmc5
  const n163Slots = n163 ? new Map(n163.active.map((c) => [c.slot, c])) : null

  for (const ch of channels) {
    let audible = false
    let period = 0
    let freq = 0
    let level = 0
    switch (ch.id) {
      case 'pulse1':
      case 'pulse2': {
        const p = s.pulse[ch.id === 'pulse1' ? 0 : 1]
        period = p.period
        audible = p.enabled && !p.muted && p.length > 0 && p.level > 0
        if (audible) {
          freq = pulseFrequency(period)
          level = p.level
        }
        break
      }
      case 'triangle': {
        const t = s.triangle
        period = t.period
        audible = t.enabled && t.length > 0 && t.linear > 0 && t.period >= 2
        if (audible) {
          freq = triangleFrequency(period)
          level = 15
        }
        break
      }
      case 'vrc6_pulse1':
      case 'vrc6_pulse2': {
        if (!vrc6) break
        const p = vrc6.pulse[ch.id === 'vrc6_pulse1' ? 0 : 1]
        period = p.period
        audible = !vrc6.halted && p.enabled && p.volume > 0
        if (audible) {
          freq = vrc6PulseFrequency(period, vrc6.shift)
          level = p.volume
        }
        break
      }
      case 'vrc6_saw': {
        if (!vrc6) break
        const saw = vrc6.saw
        period = saw.period
        audible = !vrc6.halted && saw.enabled && saw.rate > 0
        if (audible) {
          freq = vrc6SawFrequency(period, vrc6.shift)
          // rate は 0..63 の音量（アキュムレータの増分）なので 0..15 に正規化する
          level = Math.round((saw.rate / 63) * 15)
        }
        break
      }
      case 'fds': {
        if (!fds) break
        period = fds.frequency
        audible = !fds.halted && fds.frequency > 0 && fds.gain > 0
        if (audible) {
          freq = fdsFrequency(period)
          // gain は 0..32 の音量エンベロープ値なので 0..15 に正規化する
          level = Math.round((fds.gain / 32) * 15)
        }
        break
      }
      case 'mmc5_pulse1':
      case 'mmc5_pulse2': {
        if (!mmc5) break
        const p = mmc5.pulse[ch.id === 'mmc5_pulse1' ? 0 : 1]
        period = p.period
        audible = p.enabled && p.length > 0 && p.volume > 0
        if (audible) {
          freq = mmc5PulseFrequency(period)
          level = p.volume
        }
        break
      }
      default: {
        // N163 の各スロット（ch.slot = 0..7）
        if (ch.expansion === 'N163' && n163 && n163.channels > 0) {
          const c = n163Slots.get(ch.slot)
          if (c) {
            period = c.frequency
            audible = c.volume > 0 && c.frequency > 0 && c.length > 0
            if (audible) {
              freq = n163Frequency(c.frequency, c.length, n163.channels)
              level = c.volume
            }
          }
        }
        break
      }
    }
    out[ch.id] = { audible, period, freq, level }
  }
  return out
}

/**
 * NsfPlayer を 1 フレームずつ進め、フレーム末の各チャンネルの状態
 * （聴感上の発音可否・実効周波数 Hz・実効レベル 0..15・生の period）を記録する。
 * 併せてチップへの書き込みを onWrite で収集する（同じ高さの再トリガー検出に使う）。
 */
/**
 * INIT / PLAY の 1 回の呼び出し（call）の実行上限。
 * @xromdev/nsf の既定は 1 回の call あたり 1000 万サイクル（約 5.6 秒分）で、
 * PLAY ルーチンが返らない NSF（例: Door Door）では 1 フレームごとに 1000 万サイクル走り、
 * 抽出が事実上ハングする（GUI サーバーのメインスレッドもブロックされる）。
 * PLAY は実機と同じく 1 フレーム分（CPU_HZ / playHz）で打ち切り、INIT は長めの初期化
 * （サンプルの最大は約 15 万サイクル）に対応するため 100 万サイクルまで許す。
 */
const INIT_CALL_CYCLES = 1_000_000
/** PLAY 1 回あたりの実行上限（1 フレーム分の何倍まで許すか）。正常なドライバは 1 フレーム以内に戻る */
const PLAY_CALL_FRAME_MULTIPLIER = 4
/** PLAY が上限に達した回数がこれ以上になったら「PLAY が戻らない曲（再生不可）」として中断する */
const CAPPED_PLAY_ERROR_COUNT = 3
/** NsfPlayer が call の戻り先として積む擬似リターンアドレス（player.js の SENTINEL と同じ値） */
const NSF_SENTINEL = 0x5ff5
/**
 * INIT / PLAY を呼ぶ前のスタックポインタ。@xromdev/nsf は $FD を設定するが、
 * 一部のドライバ（例: Flappy）は $01A0〜$01F7 を曲の状態に使っており、
 * $01FD 付近から伸びるスタックに入る JSR の戻り先と衝突して暴走する
 * （$01F7 を書き換えられ、RTS が 1 バイトずれた命令の途中へ飛ぶ）。
 * $01A0 より下をスタックに使えば衝突しない（1 フレームの PLAY に必要な深さは十分残る）。
 */
const NSF_STACK_POINTER = 0x9f

class FrameLimitedNsfPlayer extends NsfPlayer {
  constructor(file, options = {}) {
    super(file, options)
    // super() 内の INIT は playCallLimit を使わない（initAddress なので INIT_CALL_CYCLES が使われる）
    this.playCallCycles = Math.max(1, Math.ceil(CPU_HZ / this.info.playHz))
    this.playCallLimit = this.playCallCycles * PLAY_CALL_FRAME_MULTIPLIER
    this.cappedPlayCalls = 0
  }

  call(address, a, x, at) {
    // 低いスタックで再試行するときだけ、ドライバの状態領域（$01A0〜）と衝突しない位置から使う
    if (this.options.stackPointer != null) this.cpu.s = this.options.stackPointer
    const isInit = address === this.info.initAddress
    const prev = this.options.maxCallCycles
    this.options.maxCallCycles = isInit ? INIT_CALL_CYCLES : this.playCallLimit
    try {
      const result = super.call(address, a, x, at)
      // PLAY が上限で打ち切られた（戻らなかった）回数を数える
      if (!isInit && this.cpu.pc !== NSF_SENTINEL) this.cappedPlayCalls++
      return result
    } finally {
      this.options.maxCallCycles = prev
    }
  }
}

/** PLAY が 1 フレーム内に戻らない曲（例: Door Door）で出すエラー */
const PLAY_NOT_RETURNED_ERROR =
  'この曲は再生できません（ドライバの PLAY ルーチンが 1 フレーム内に戻らないため、抽出を中断しました）。'

function runApuTrace(file, song, maxFrame, channels, stopOnSilenceFrames, stackPointer) {
  const writes = []
  const options = {
    sampleRate: ANALYSIS_SAMPLE_RATE,
    oversample: 1,
    onWrite: (w) => writes.push(w),
  }
  // stackPointer が null のときは @xromdev/nsf 既定のスタック（$FD）のまま
  if (stackPointer != null) options.stackPointer = stackPointer
  const player = new FrameLimitedNsfPlayer(file, options)
  // start(song, true) で INIT の書き込みも onWrite に流す（time 0 として記録される）
  player.start(song, true)

  const buf = {
    pulse1: new Uint8Array(ANALYSIS_BUFFER_SIZE),
    pulse2: new Uint8Array(ANALYSIS_BUFFER_SIZE),
    triangle: new Uint8Array(ANALYSIS_BUFFER_SIZE),
    noise: new Float64Array(ANALYSIS_BUFFER_SIZE),
    dmc: new Uint8Array(ANALYSIS_BUFFER_SIZE),
  }

  const states = new Array(maxFrame + 1)
  const framePeriod = player.framePeriod
  // stopOnSilenceFrames > 0 のときは、全チャンネルが無音のフレームがこの数だけ続いたら
  // 曲は終わった（単発曲の末尾）とみなして、maxFrame まで待たずに打ち切る
  let lastFrame = maxFrame
  let silentRun = 0
  for (let f = 0; f <= maxFrame; f++) {
    // フレーム f の PLAY を起こし、その書き込みとフレームクロック（エンベロープ・長さ・スイープ）を
    // 適用した後の状態を取る。次のフレーム（f+1）の PLAY を起こさないよう、その直前で止める。
    const target = Math.ceil((f + 1) * framePeriod) - 1
    const count = Math.max(1, target - player.now)
    player.renderLevels(count, buf)

    // PLAY ルーチンが 1 フレーム内に戻らない曲（例: Door Door）は、実機の割り込みと異なり
    // エミュレーションが終わらないため、数フレームで諦めて中断する（ハング防止）
    if (player.cappedPlayCalls >= CAPPED_PLAY_ERROR_COUNT) {
      return { writes, states: states.slice(0, f), capCount: player.cappedPlayCalls, aborted: true }
    }

    const st = readChannelStates(player.apu.snapshot(), channels)
    states[f] = st
    if (stopOnSilenceFrames > 0) {
      const anyAudible = channels.some((ch) => st[ch.id] && st[ch.id].audible)
      if (anyAudible) {
        silentRun = 0
      } else if (++silentRun >= stopOnSilenceFrames) {
        lastFrame = f
        break
      }
    }
  }
  if (lastFrame < maxFrame) states.length = lastFrame + 1
  return { writes, states, capCount: player.cappedPlayCalls, aborted: false }
}

function traceApuFrames(file, song, maxFrame, channels, stopOnSilenceFrames = 0) {
  // 1) まず @xromdev/nsf 既定のスタック（$FD 付近から下へ）で抽出する。
  // 2) PLAY が 1 フレーム内に戻らないフレーム（capCount > 0）が出たら、ドライバの状態領域と
  //    スタックの衝突を疑い、$01A0 より下をスタックに使う NSF_STACK_POINTER で 1 回だけ再試行する。
  //    例: Flappy は $01A0〜$01F7 を 3 チャンネル分の状態に使い、既定スタックでは JSR の戻り先
  //    （$01F7）が状態の DEC で書き換えられて暴走し、最初の音しか鳴らなくなる。
  //    （無条件に下げると $0100〜$019E をデータに使う曲が壊れるため、暴走した曲だけ再試行する）
  const first = runApuTrace(file, song, maxFrame, channels, stopOnSilenceFrames, null)
  if (!first.aborted && first.capCount === 0) return { writes: first.writes, states: first.states }
  const retry = runApuTrace(file, song, maxFrame, channels, stopOnSilenceFrames, NSF_STACK_POINTER)
  // 再試行で暴走が減った／消えたなら再試行の結果を採用する
  if (!retry.aborted && (retry.capCount === 0 || retry.capCount < first.capCount)) {
    return { writes: retry.writes, states: retry.states }
  }
  if (!first.aborted) return { writes: first.writes, states: first.states }
  throw new Error(PLAY_NOT_RETURNED_ERROR)
}

/** 書き込みなしで音量だけで再アタックされたとみなす上昇幅（0..15 のレベル差。上げ幅 3 程度のトレモロは無視） */
const LEVEL_JUMP = 6
/**
 * 同じ period のまま周波数下位レジスタ（frequencyAddrs）が書き直され、かつ音量がこの幅以上上がったら
 * 音量エンベロープの再アタック（同音の再発音）とみなす上昇幅。
 * Pooyan 曲3 は $4002 に同じ値を書いて音量を 3→7（+4）に戻す。
 * Zelda 曲1 は音量更新のたびに $4002/$4006 を書き直すが上昇は +1 ずつなので、ここでは拾わない。
 */
const RETRIGGER_LEVEL_JUMP = 4
/** ノートオン直後のアタック音量を拾うフレーム数（エンベロープで数フレームかけて音量が上がる音の velocity 補正） */
const VELOCITY_PEAK_FRAMES = 4
/**
 * 音量の段階上昇（複数フレームかけての上げ直し）を同音の再アタックとみなす rise 分割の方式。
 *   A: 上昇中に 1 フレームでも +2 以上の上げ幅がある（ゆっくりした +1 中心のスウェルを除外）
 *   B: A かつ、上昇開始から 4 フレーム以内に累積 +LEVEL_JUMP へ到達
 *   C: A かつ、上昇開始から 3 フレーム以内に累積 +LEVEL_JUMP へ到達（FF1 の [1,2,1,2] も除外）
 * 例: Wataru Gaiden 曲2 の 3→5→7→9（+2,+2,+2 の 3 フレーム）は A/B/C すべてで分割する。
 *     Final Fantasy 1 の 4→5→…→11（+1 の 6 フレーム）は A で分割しない。
 */
export const RISE_SPLIT_MODES = ['A', 'B', 'C']
export const DEFAULT_RISE_SPLIT_MODE = 'C'
/** 方式ごとに許す上昇フレーム数（A は無制限） */
const RISE_SPLIT_MAX_FRAMES = { A: Infinity, B: 4, C: 3 }
/** 方式の表記ゆれ（小文字・未指定）を正規化する。不明な値は既定の C */
export function normalizeRiseSplitMode(value) {
  const mode = String(value ?? '').trim().toUpperCase()
  return RISE_SPLIT_MODES.includes(mode) ? mode : DEFAULT_RISE_SPLIT_MODE
}

// ---------------------------------------------------------------------------
// マスターピッチ（チューニング）の推定
// ---------------------------------------------------------------------------
/**
 * マスターピッチのずれがこの値（半音）以上なら「マスターピッチが大きくずれている曲」とみなす。
 * Ys II は A4 約 448Hz（+0.31 半音）で、半音の境界（.5）付近の音がノートオン時の 1 点で半音上に
 * 丸められやすい。A4=440Hz に近い曲（大多数）では最頻値補正を行わず、他の曲の音名を変えない。
 */
export const TUNING_LARGE_OFFSET = 0.25
/** チューニング推定に必要な最小サンプル数 */
const TUNING_MIN_SAMPLES = 60
/** 推定を信頼する最小の集中度（円周平均のベクトル長。0..1） */
const TUNING_MIN_CONCENTRATION = 0.5

/**
 * 曲全体のマスターピッチ（A4=440Hz からのずれ）を、発音中フレームの音程の小数部の円周平均から推定する。
 * 戻り値の offset は半音単位（+0.31 なら A4 = 440 × 2^(0.31/12) ≒ 448Hz）。
 */
export function estimateTuning(states, maxFrame, channels) {
  let sx = 0
  let sy = 0
  let samples = 0
  for (let f = 0; f <= maxFrame; f++) {
    const st = states[f]
    for (const ch of channels) {
      const c = st[ch.id]
      if (!c || !c.audible || !(c.freq > 0)) continue
      const m = frequencyToMidi(c.freq)
      const frac = m - Math.round(m)
      const angle = 2 * Math.PI * frac
      sx += Math.sin(angle)
      sy += Math.cos(angle)
      samples++
    }
  }
  if (samples < TUNING_MIN_SAMPLES) {
    return { offset: 0, cents: 0, a4Hz: 440, samples, concentration: 0, reliable: false, largeOffset: false }
  }
  const concentration = Math.hypot(sx, sy) / samples
  const raw = Math.atan2(sx, sy) / (2 * Math.PI)
  const offset = Math.round(raw * 10000) / 10000
  const reliable = concentration >= TUNING_MIN_CONCENTRATION
  const largeOffset = reliable && Math.abs(offset) >= TUNING_LARGE_OFFSET
  return {
    offset,
    cents: Math.round(offset * 100),
    a4Hz: Math.round(440 * 2 ** (offset / 12) * 100) / 100,
    samples,
    concentration: Math.round(concentration * 1000) / 1000,
    reliable,
    largeOffset,
  }
}

/**
 * チップ状態のフレーム系列から音符を検出する。
 *   - 無音 → 発音: 新規ノート
 *   - 発音中に音程が 0.5 半音以上変化: 新規ノート（前の音符はそのフレームで終了）
 *   - トーン系チャンネルで同じ period のまま:
 *       ・再トリガー書き込み（ch.retriggerAddrs）があった → 同じ高さの連打として新規ノート
 *       ・実効レベルが +LEVEL_JUMP 以上上昇 → 音量だけの再アタックとして新規ノート
 *     （周波数が毎回変わるビブラートはここに該当しないので分割されない）
 *   - 無音化: そのフレームで音符終了
 */
export function detectNotesFromApu(
  states,
  playHz,
  writes,
  maxFrame,
  dropped,
  channels,
  tuning,
  splitReattacks = true,
  splitRise = true,
  riseSplitMode = DEFAULT_RISE_SPLIT_MODE,
) {
  // マスターピッチが大きくずれている曲（例: Ys II）だけ、音符内の最頻値でアタック先頭の上ずりを補正する
  const useMajorityPitch = !!tuning && tuning.largeOffset
  /** rise 分割の方式（A/B/C）で許す上昇フレーム数 */
  const riseMaxFrames = RISE_SPLIT_MAX_FRAMES[normalizeRiseSplitMode(riseSplitMode)]
  const writesByFrame = new Map()
  for (const w of writes) {
    const f = Math.round(w.time * playHz)
    if (f < 0 || f > maxFrame) continue
    let set = writesByFrame.get(f)
    if (!set) writesByFrame.set(f, (set = new Set()))
    set.add(w.address)
  }

  const silent = { audible: false, period: 0, freq: 0, level: 0 }

  const notes = []
  const open = new Map()
  /** 音符内で観測した音程（midiF）を集計する */
  const recordPitch = (o, midiF) => {
    const m = Math.round(midiF)
    if (o.pitchFrames === 0) o.startRun = 1
    else if (o.startRun === o.pitchFrames && m === o.startMidi) o.startRun++
    o.pitchCounts.set(m, (o.pitchCounts.get(m) ?? 0) + 1)
    o.pitchSum += midiF
    o.pitchFrames++
  }
  /**
   * 音符の音程を確定する。ノートオン時の 1 点ではなく、音符内で最も多く観測された丸め値（最頻値）を使う。
   * 一部のドライバはアタックの先頭 1〜2 フレームだけ period を小さくし（ピッチを半音寄りに上げ）、
   * 直後に本来の period へ戻す（例: Ys II 曲1 の 8〜11 秒 Ch1 は A#3 のアタックが period 465 →
   * midiF 58.51 → B3 に丸められ、続く 5 フレームは 469 → 58.36 → A#3）。
   * ノートオン時の値だけで決めるとこの一瞬の上ずりを拾って半音上の音になってしまうため、
   * 音符内の最頻値で判定する。同数なら平均の丸めを使う。
   */
  const resolvePitch = (o) => {
    // マスターピッチが A4=440Hz に近い曲は、従来どおりノートオン時の音程を使う
    if (!useMajorityPitch) return o.startMidi
    let bestMidi = null
    let bestCount = 0
    let tie = false
    let minMidi = Infinity
    let maxMidi = -Infinity
    for (const [m, count] of o.pitchCounts) {
      if (m < minMidi) minMidi = m
      if (m > maxMidi) maxMidi = m
      if (count > bestCount) {
        bestMidi = m
        bestCount = count
        tie = false
      } else if (count === bestCount) {
        tie = true
      }
    }
    if (bestMidi == null) return o.startMidi
    // 1 半音を超えて音程が動く場合はグリッサンド等とみなし、開始時の音程を使う
    if (maxMidi - minMidi > 1) return o.startMidi
    // ノートオン時の音程が 2 フレーム以上続くなら一瞬の上ずりではない（例: スイープ音は
    // 音の間ずっと音程が動き続けるため、開始時の音程のままにする）
    if (o.startRun > 1) return o.startMidi
    // 最頻値が音符の過半数を占める場合のみ採用する。Ys II のアタック先頭 1 フレームだけ
    // 半音上に丸められる音は、2 フレーム目以降の本来の音程が過半数を占める
    if (bestCount * 2 < o.pitchFrames) return o.startMidi
    if (tie) return Math.round(o.pitchSum / o.pitchFrames)
    return bestMidi
  }
  // reason: 音符が終わった理由（'silent' = 無音化 / 'pitch' = 音程変化 / 'retrigger' = 再トリガー書き込み /
  // 'retriggerLevelJump' = 周波数下位レジスタ書き直し + レベル上昇 / 'levelJump' = 音量だけの再立ち上げ /
  // 'end' = 曲末尾）。startReason は音符が始まった理由（'audible' は無音からの発音）
  const close = (ch, frame, reason) => {
    const o = open.get(ch.id)
    if (!o) return
    open.delete(ch.id)
    const end = Math.min(frame, maxFrame)
    if (end - o.startFrame < 1) {
      dropped.tooShort++
      return
    }
    const midi = resolvePitch(o)
    if (midi < MIN_MIDI || midi > MAX_MIDI) {
      dropped.pitchOutOfRange++
      return
    }
    notes.push({
      ch: ch.id,
      hand: ch.hand,
      midi,
      pitch: midi,
      name: midiToName(midi),
      startFrame: o.startFrame,
      endFrame: end,
      velocity: Math.round(o.velocity * 100) / 100,
      startReason: o.startReason,
      endReason: reason,
    })
  }

  for (let f = 0; f <= maxFrame; f++) {
    const curSt = states[f]
    const prevSt = f > 0 ? states[f - 1] : null
    const written = writesByFrame.get(f)
    for (const ch of channels) {
      const cur = curSt[ch.id]
      const prev = prevSt ? prevSt[ch.id] : silent
      const curAudible = !!cur.audible
      const prevAudible = !!prev.audible

      const curMidiF = curAudible ? frequencyToMidi(cur.freq) : null
      const prevMidiF = prevAudible ? frequencyToMidi(prev.freq) : null

      let start = false
      /** 新しい音符が始まった理由（start が true のときだけ入る） */
      let startReason = null
      if (!prevAudible && curAudible) {
        start = true
        startReason = 'audible'
      } else if (prevAudible && curAudible) {
        if (Math.abs(curMidiF - prevMidiF) >= 0.5) {
          start = true
          startReason = 'pitch'
        } else if (ch.kind === 'pulse') {
          // 同じ高さ（半音未満の変化）のまま。
          // ・同じ周波数への再トリガー書き込み（同じ高さの連打）
          // ・周波数がわずかに揺れていても、再トリガー書き込みと同時に音量が上がっていれば
          //   新しい音符として分割する。一部のドライバは同音の再アタックで $4003/$4007 を
          //   書き直し（長さカウンタもリロード）、音量エンベロープを立ち上げ直す。
          //   例: The Legend of Zelda 曲1 の F4→F4 は再アタック時に period が 1 カウント揺れ、
          //   音量も 6→7→8→9 と +6 未満しか上がらないため、従来は 1 音に統合されていた。
          //   （Zelda は音量を上げるたびに $4006/$4002 も書き直すため、周波数レジスタの書き込み
          //    だけでは再アタックと判定できない。$4003/$4007 の書き込みで判定する）
          // ・同じ period のまま周波数下位レジスタが書き直され、かつ音量が大きく上がっていれば
          //   音量エンベロープの再アタックとして分割する（例: Pooyan 曲3 は $4002 に同じ値を
          //   書いて音量を 3→7 に戻し、同じ音を 2 回鳴らす）。
          // ・同じ周波数のままの大きな音量上昇（書き込みなしのレベル再アタック）
          // 音量が一定・減少のまま周波数が毎回変わるビブラートは分割しない。
          const retrigger =
            ch.retriggerAddrs.length > 0 && ch.retriggerAddrs.some((a) => written?.has(a))
          const samePeriod = cur.period === prev.period
          const levelJump = cur.level - prev.level >= LEVEL_JUMP
          const levelRise = cur.level > prev.level
          const freqWrite =
            ch.frequencyAddrs != null &&
            ch.frequencyAddrs.length > 0 &&
            ch.frequencyAddrs.some((a) => written?.has(a))
          // ノートオン直後のアタック中（VELOCITY_PEAK_FRAMES 以内）の音量上昇は、
          // 2→4→5→9 のような立ち上がりであって新しい音ではない（velocity 補正で拾う）
          const current = open.get(ch.id)
          const framesSinceStart = current ? f - current.startFrame : Infinity
          const retriggerLevelJump =
            samePeriod &&
            freqWrite &&
            cur.level - prev.level >= RETRIGGER_LEVEL_JUMP &&
            framesSinceStart > VELOCITY_PEAK_FRAMES
          // splitReattacks: false のときは同音の再アタック（再トリガー書き込み・周波数下位レジスタの
          // 書き直し・音量上昇）で音符を分割しない。音程が変わるとき（上の分岐）と無音からの発音は分割する
          if (splitReattacks) {
            if (retrigger && (samePeriod || levelRise)) {
              start = true
              startReason = 'retrigger'
            } else if (retriggerLevelJump) {
              start = true
              startReason = 'retriggerLevelJump'
            } else if (levelJump) {
              start = true
              startReason = 'levelJump'
            }
          }
        }
      }

      if (!curAudible && prevAudible) close(ch, f, 'silent')
      if (!curAudible) continue

      if (start) {
        close(ch, f, startReason)
        // 音量はノートオン時の実効レベル（0..15）から算出する。三角波など音量一定の
        // チャンネルは ch.fixedVelocity（0.75）を使う。
        const velocity = ch.fixedVelocity ?? 0.25 + 0.6 * (cur.level / 15)
        const o = {
          startFrame: f,
          startMidi: Math.round(curMidiF),
          velocity,
          startReason,
          peakUntil: f + VELOCITY_PEAK_FRAMES,
          pitchCounts: new Map(),
          pitchSum: 0,
          pitchFrames: 0,
          startRun: 0,
        }
        recordPitch(o, curMidiF)
        open.set(ch.id, o)
      } else {
        const o = open.get(ch.id)
        if (o) {
          // 同音の再アタック（複数フレームかけて音量が立ち上がる）の検出:
          // ノートオン直後（VELOCITY_PEAK_FRAMES 以内）のアタックの立ち上がりを除き、
          // 連続したレベル上昇の累積が LEVEL_JUMP 以上になったら、上昇が始まったフレームで音符を分割する。
          // 例: Majin Eiyuuden Wataru Gaiden 曲2 は $4003 を書かずに $4000 の音量を 3→5→7→9 と
          // 3 フレームで上げ直して同音を再アタックする（+2 以上/フレーム、3 フレームで +6 以上）。
          // 一方 Final Fantasy 1 は 4→5→…→11 と +1/フレームで 6 フレームかけて上げるスウェルがあり、
          // これを再アタックと誤認しないよう、方式（A/B/C）で上昇の仕方を条件付ける。
          // riseSplit（splitRise）が false のときは一切分割しない。
          let riseSplit = false
          if (splitRise && f - o.startFrame > VELOCITY_PEAK_FRAMES) {
            if (cur.level > prev.level) {
              const step = cur.level - prev.level
              if (!o.rise) {
                // 上昇開始: 前の音符を上昇開始時点で閉じるために、直前のフレームの状態を保存する
                o.rise = {
                  startFrame: f,
                  baseLevel: prev.level,
                  maxLevel: cur.level,
                  maxStep: step,
                  pitches: [curMidiF],
                  snapshot: {
                    pitchCounts: new Map(o.pitchCounts),
                    pitchSum: o.pitchSum,
                    pitchFrames: o.pitchFrames,
                    startRun: o.startRun,
                    velocity: o.velocity,
                  },
                }
              } else {
                o.rise.pitches.push(curMidiF)
                if (cur.level > o.rise.maxLevel) o.rise.maxLevel = cur.level
                if (step > o.rise.maxStep) o.rise.maxStep = step
              }
              // 方式 A: 1 フレームでも +2 以上の上げ幅がある（+1 中心のスウェルを除外）
              // 方式 B/C: さらに上昇開始から 4/3 フレーム以内に累積 +LEVEL_JUMP へ到達
              const riseFrames = f - o.rise.startFrame + 1
              if (
                o.rise.maxLevel - o.rise.baseLevel >= LEVEL_JUMP &&
                o.rise.maxStep >= 2 &&
                riseFrames <= riseMaxFrames
              ) {
                riseSplit = true
              }
            } else if (o.rise) {
              // 上昇が止まった（条件を満たさなかった）→ トレモロ等として破棄する
              o.rise = null
            }
          }
          if (riseSplit) {
            const rise = o.rise
            const riseStart = rise.startFrame
            // 前の音符を上昇開始時点の状態に戻して、そのフレームで閉じる
            o.pitchCounts = rise.snapshot.pitchCounts
            o.pitchSum = rise.snapshot.pitchSum
            o.pitchFrames = rise.snapshot.pitchFrames
            o.startRun = rise.snapshot.startRun
            o.velocity = rise.snapshot.velocity
            close(ch, riseStart, 'levelJump')
            // 新しい音符を上昇開始フレームから作り、上昇中のフレームを音程の集計に反映する
            const velocity = ch.fixedVelocity ?? 0.25 + 0.6 * (rise.maxLevel / 15)
            const no = {
              startFrame: riseStart,
              startMidi: Math.round(rise.pitches[0]),
              velocity,
              startReason: 'levelJump',
              peakUntil: f + VELOCITY_PEAK_FRAMES,
              pitchCounts: new Map(),
              pitchSum: 0,
              pitchFrames: 0,
              startRun: 0,
              rise: null,
            }
            for (const mf of rise.pitches) recordPitch(no, mf)
            open.set(ch.id, no)
          } else {
            // 音符が続いている間の音程を集計する（音名は close 時に最頻値で確定）
            recordPitch(o, curMidiF)
            // ノートオン直後の数フレームは、エンベロープで音量が立ち上がる途中の値を含めて
            // ピーク音量を拾い velocity を更新する（例: MMC5 パルスの 3→8→10 のようなアタック）
            if (ch.fixedVelocity == null && f <= o.peakUntil) {
              o.velocity = Math.max(o.velocity, 0.25 + 0.6 * (cur.level / 15))
            }
          }
        }
      }
    }
  }
  // 曲末尾まで開いている音符を閉じる
  for (const ch of channels) close(ch, maxFrame, 'end')
  notes.sort((a, b) => a.startFrame - b.startFrame)
  return notes
}

// ---------------------------------------------------------------------------
// ディレイ（エコー）音符の除去
// ---------------------------------------------------------------------------
// 矩形波 2ch のうち片方が、もう片方と同じ旋律を数フレーム遅らせて重ねて鳴らす
// 「ディレイ（エコー）」の曲がある（例: ゼルダの伝説 曲1、SDガンダム外伝 など）。
// 遅れて鳴っている側の音符は元の旋律と重複するため、OpenPiano では弾きにくく濁る。
// 同じ音程・同じ長さ・一定の遅延フレームで重なって鳴っている連続フレーズを
// ディレイとみなし、遅れて鳴っている側（ディレイ側）の音符を除去する。
/** ディレイ判定の既定値 */
export const DELAY_DEFAULTS = {
  /** 遅延の上限（フレーム。60Hz で 0.5 秒） */
  maxDelayFrames: 30,
  /** ディレイとみなす連続一致音符数の下限 */
  minRun: 4,
  /**
   * 対応する音符の長さの許容差（フレーム）。
   * 遅延側の音符はエンベロープの減衰で元より 2〜3 フレーム短く検出されることがある
   */
  durationTolerance: 3,
  /**
   * 遅延側の音符が元より短くなる許容差（フレーム）。
   * 拡張音源（N163 など）では遅延側がゲートで短く切られることがある（例: Mappy Kids は 12f → 8f）
   */
  durationShorterTolerance: 6,
  /**
   * 遅延（アタックの開始フレーム）の揺らぎの許容差（フレーム）。
   * 同じ旋律でも先頭や一部の音で 1〜2 フレーム遅延がずれる曲がある
   */
  delayJitterFrames: 2,
  /**
   * ランの中で「元の音符と遅れた音符が重なって鳴っている」音符を 1 音以上必要とする下限（フレーム）。
   * 音価が遅延より短いと個々の音符は重ならない（元の音符が終わってから遅れた音符が始まる）ため、
   * 音符ごとではなくラン全体で判定する。ラン全体で一度も重ならない完全な交互奏法（アルペジオ）を除外する
   */
  minOverlapFrames: 1,
  /** ラン内に必要な音程の種類（同音連打だけの偶然の一致を除外する） */
  minDistinctPitches: 2,
}

/** ディレイの対象にする矩形波チャンネルのペア（[元, ディレイ側の候補]）。拡張音源を対象にしないときの既定 */
export const DELAY_PAIRS = [
  ['pulse1', 'pulse2'],
  ['vrc6_pulse1', 'vrc6_pulse2'],
  ['mmc5_pulse1', 'mmc5_pulse2'],
]

/** ディレイの対象外にするチャンネル（低音・波形系。エコーで重ねる旋律には使わない） */
const DELAY_EXCLUDED_CHANNELS = new Set(['triangle', 'wave'])

/**
 * 拡張音源も含めたディレイ対象ペア（トーン系チャンネルの全組み合わせ）を作る。
 *   - 内蔵 APU: pulse1 / pulse2
 *   - VRC6: vrc6_pulse1 / vrc6_pulse2 / vrc6_saw
 *   - MMC5: mmc5_pulse1 / mmc5_pulse2
 *   - FDS: fds
 *   - N163: n163_1 〜 n163_8
 * 三角波（ベース）と GBS の wave は対象外。拡張音源と PSG の間（拡張がメイン・PSG がディレイ等）も
 * 同じペアとして調べる。
 * @param {Array<{id: string}>} [channels]
 * @returns {string[][]}
 */
export function delayPairsForChannels(channels = CHANNELS) {
  const ids = []
  for (const ch of channels || []) {
    if (!ch || !ch.id || DELAY_EXCLUDED_CHANNELS.has(ch.id)) continue
    if (!ids.includes(ch.id)) ids.push(ch.id)
  }
  const pairs = []
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) pairs.push([ids[i], ids[j]])
  }
  return pairs
}

/**
 * 音符列からディレイ音符を検出する（音符は変更しない）。
 * 各ペアについて両方向（A→B、B→A）を調べ、遅れて鳴っている側の音符を返す。
 *
 * 遅延（遅れている側の音符の開始 − 元の音符の開始）は、元の音符と遅れた音符が同じ音程で
 * 1 対 1 に連続して対応しているかで判定する。
 *   - 同じチャンネルの音符列のうち、遅れている側の連続する音符 dst[i..] が、元の側の連続する音符
 *     src[j..] に同じ順序で 1 対 1 に対応すること（和声の偶然の一致や、同じ音程の反復を拾わない）
 *   - 長さの差は durationTolerance（遅延側が長い場合）/ durationShorterTolerance（遅延側が短い場合）まで許す
 *   - 遅延の揺らぎは ±delayJitterFrames まで許す（同じ旋律でも一部の音で遅延がずれる曲がある）
 *   - 同じ開始フレーム・同じ音程の音符（同時ユニゾン）はディレイ側とみなさない
 *   - 個々の音符は重ならなくてもよい（音価が遅延より短いと、元の音符が終わってから遅れた音符が始まる）。
 *     ただし、ラン全体で 1 音以上は重なって鳴っていること（完全な交互奏法・アルペジオを除外する）
 *   - 同じ音程の対応が minRun 音以上連続し、minDistinctPitches 種類以上の音程を含むランだけをディレイとみなす
 *   - 曲の一部だけディレイで、残りが別の旋律（対旋律）の曲では、対応が切れた区間は除去されない
 *   - 1 つのペアに遅延の異なる区間が複数あっても、それぞれの区間を別々のランとして検出する
 *   - 同じペアの逆方向や別ペアの候補と衝突する（元の音符を消してしまう）場合は、
 *     元の側が遅延側より大きい音量（velAdvantage）・先に鳴り始めたチャンネル・短い遅延・長いランの順で優先する
 *
 * @param {Array} notes 抽出済みの音符
 * @param {{ playHz?: number, maxDelayFrames?: number, minRun?: number, durationTolerance?: number,
 *           durationShorterTolerance?: number, delayJitterFrames?: number, minOverlapFrames?: number,
 *           minDistinctPitches?: number, pairs?: string[][] }} [options]
 * @returns {{ removed: Set<object>, segments: Array<object> }}
 */
export function detectDelayNotes(notes, options = {}) {
  const playHz = options.playHz
  const maxDelayFrames = options.maxDelayFrames ?? DELAY_DEFAULTS.maxDelayFrames
  const minRun = options.minRun ?? DELAY_DEFAULTS.minRun
  const durationTolerance = options.durationTolerance ?? DELAY_DEFAULTS.durationTolerance
  const durationShorterTolerance = Math.max(
    durationTolerance,
    options.durationShorterTolerance ?? DELAY_DEFAULTS.durationShorterTolerance,
  )
  const delayJitterFrames = Math.max(
    0,
    options.delayJitterFrames ?? DELAY_DEFAULTS.delayJitterFrames,
  )
  const minOverlapFrames = options.minOverlapFrames ?? DELAY_DEFAULTS.minOverlapFrames
  const minDistinctPitches = options.minDistinctPitches ?? DELAY_DEFAULTS.minDistinctPitches

  // 音符の添字（候補の重複・衝突判定に使う）と、チャンネルごとの最初の音符のフレーム
  // （先に鳴り始めたチャンネルを元の旋律側とみなす手がかり）
  const noteIndex = new Map()
  for (let i = 0; i < notes.length; i++) noteIndex.set(notes[i], i)
  const firstFrameByCh = new Map()
  for (const n of notes) {
    const cur = firstFrameByCh.get(n.ch)
    if (cur == null || n.startFrame < cur) firstFrameByCh.set(n.ch, n.startFrame)
  }

  const pairList = []
  for (const [a, b] of options.pairs ?? DELAY_PAIRS) {
    pairList.push([a, b], [b, a])
  }

  /** @type {Array<object>} */
  const candidates = []

  for (const [srcId, dstId] of pairList) {
    const src = notes.filter((n) => n.ch === srcId)
    const dst = notes.filter((n) => n.ch === dstId)
    if (src.length < minRun || dst.length < minRun) continue

    // 同じ開始フレームに同じ音程の音符がある場合（同時ユニゾン）は、遅れて重ねるディレイではなく
    // 2ch が同時に同じ音を鳴らしているだけなので、ディレイ側の音符（dst）とはみなさない。
    const srcAtFrame = new Map()
    for (const a of src) {
      let set = srcAtFrame.get(a.startFrame)
      if (!set) srcAtFrame.set(a.startFrame, (set = new Set()))
      set.add(a.midi)
    }
    // src を (開始フレーム, 音程) で引ける索引（遅延 d ごとに作り直さない）
    const srcByKey = new Map()
    for (let j = 0; j < src.length; j++) {
      const a = src[j]
      const key = `${a.startFrame}:${a.midi}`
      let arr = srcByKey.get(key)
      if (!arr) srcByKey.set(key, (arr = []))
      arr.push(j)
    }

    /** 同じ dst ラン（と対応する src の開始位置）の候補は、代表遅延 d が実際の遅延に最も近いものだけ残す */
    const bestRuns = new Map()
    for (let d = 1; d <= maxDelayFrames; d++) {
      // dst の各音符 i について、対応する src の音符の添字 j を探す。
      // 遅延は ±delayJitterFrames 揺れることがあるので、b.startFrame - d + jj の位置も見る
      /** 対応する src の添字。対応なしは -1 */
      const matchJ = new Array(dst.length).fill(-1)
      /** 対応したときの実際の遅延（フレーム） */
      const matchDelay = new Array(dst.length).fill(0)
      for (let i = 0; i < dst.length; i++) {
        const b = dst[i]
        // 同時ユニゾンの音符はディレイ側ではない（同じ音程の反復を遅延と誤判定しない）
        if (srcAtFrame.get(b.startFrame)?.has(b.midi)) continue
        let bestJ = -1
        let bestDiff = Infinity
        for (let jj = -delayJitterFrames; jj <= delayJitterFrames; jj++) {
          const arr = srcByKey.get(`${b.startFrame - d + jj}:${b.midi}`)
          if (!arr) continue
          for (const j of arr) {
            const a = src[j]
            const actualDelay = b.startFrame - a.startFrame
            if (actualDelay < 1 || actualDelay > maxDelayFrames) continue
            const diffDur =
              b.endFrame - b.startFrame - (a.endFrame - a.startFrame)
            if (diffDur > durationTolerance || -diffDur > durationShorterTolerance) continue
            // 同じ音符に複数候補があるときは、代表遅延 d に最も近いものを選ぶ
            const diff = Math.abs(actualDelay - d)
            if (diff < bestDiff) {
              bestDiff = diff
              bestJ = j
              matchDelay[i] = actualDelay
            }
          }
        }
        matchJ[i] = bestJ
      }
      // 1 対 1 の連続対応（dst[i + k] が src[j + k] に対応）が続くランを求め、
      // 条件を満たすランだけで評価する。添字のずれ（j - i）はランの中で一定
      // （曲の途中に別の旋律が挟まって 2ch の音符数がずれても、その後のディレイ区間はランごとに拾える）。
      // ずれが一定でない対応（和声の偶然の一致や、同じ音程の反復）はランにならない
      let i = 0
      while (i < dst.length) {
        if (matchJ[i] < 0) {
          i++
          continue
        }
        let j = i + 1
        while (j < dst.length && matchJ[j] >= 0 && matchJ[j] === matchJ[i] + (j - i)) j++
        const len = j - i
        if (len >= minRun) {
          const distinct = new Set()
          let hasOverlap = false
          let deviation = 0
          const delays = []
          for (let k = i; k < j; k++) {
            const a = src[matchJ[k]]
            const b = dst[k]
            distinct.add(b.midi)
            delays.push(matchDelay[k])
            deviation += Math.abs(matchDelay[k] - d)
            if (Math.min(a.endFrame, b.endFrame) - b.startFrame >= minOverlapFrames) {
              hasOverlap = true
            }
          }
          if (distinct.size >= minDistinctPitches && hasOverlap) {
            // 同じ dst 音符列・同じ対応位置の候補は 1 つに絞る
            const key = `${matchJ[i]}:${noteIndex.get(dst[i])}:${noteIndex.get(dst[j - 1])}`
            const prev = bestRuns.get(key)
            if (!prev || deviation < prev.deviation || (deviation === prev.deviation && d < prev.d)) {
              bestRuns.set(key, { srcStart: matchJ[i], dstI: i, dstJ: j, d, delays, deviation })
            }
          }
        }
        i = j
      }
    }

    for (const r of bestRuns.values()) {
      const run = dst.slice(r.dstI, r.dstJ)
      const srcRun = []
      for (let k = 0; k < run.length; k++) srcRun.push(src[r.srcStart + k])
      // セグメントの遅延は、ランの音符で最も多かった実際の遅延（同数なら先に現れた方）
      const counts = new Map()
      let delayFrames = r.d
      let maxCount = 0
      for (const v of r.delays) {
        const c = (counts.get(v) ?? 0) + 1
        counts.set(v, c)
        if (c > maxCount) {
          maxCount = c
          delayFrames = v
        }
      }
      const meanVel = (arr) => arr.reduce((s, n) => s + (Number(n.velocity) || 0), 0) / arr.length
      candidates.push({
        srcId,
        dstId,
        run,
        srcRun,
        delayFrames,
        fromFrame: run[0].startFrame,
        toFrame: run[run.length - 1].endFrame,
        notes: run.length,
        distinctPitches: new Set(run.map((n) => n.midi)).size,
        velAdvantage: meanVel(srcRun) - meanVel(run),
        srcFirst: firstFrameByCh.get(srcId) ?? Infinity,
        dstFirst: firstFrameByCh.get(dstId) ?? Infinity,
      })
    }
  }

  // 候補の優先順位:
  //   1. 元の側が遅延側より大きい音量（遅延側がエコーで小さい） … 差が小さいときは同点扱い
  //   2. 先に鳴り始めたチャンネルが元の側（同じ旋律を先に弾いている側が元）
  //   3. 遅延が短い
  //   4. ランの音符数が多い
  //   5. 区間の開始が早い
  const velClass = (c) => (c.velAdvantage > 0.03 ? 1 : c.velAdvantage < -0.03 ? -1 : 0)
  candidates.sort((a, b) => {
    const va = velClass(a)
    const vb = velClass(b)
    if (va !== vb) return vb - va
    const am = a.srcFirst <= a.dstFirst ? 1 : 0
    const bm = b.srcFirst <= b.dstFirst ? 1 : 0
    if (am !== bm) return bm - am
    if (a.delayFrames !== b.delayFrames) return a.delayFrames - b.delayFrames
    if (a.notes !== b.notes) return b.notes - a.notes
    return a.fromFrame - b.fromFrame
  })

  // 衝突する候補（すでに除去する音符・元の音符として確保した音符を共有するもの）は採用しない。
  // これにより、同じ区間で両方向のランが立って両チャンネルの音符が消えるのを防ぐ。
  const removed = new Set()
  const protectedSources = new Set()
  const segments = []
  for (const c of candidates) {
    if (c.run.some((n) => removed.has(n))) continue
    if (c.srcRun.some((n) => removed.has(n))) continue
    if (c.run.some((n) => protectedSources.has(n))) continue
    for (const n of c.run) removed.add(n)
    for (const n of c.srcRun) protectedSources.add(n)
    segments.push({
      source: c.srcId,
      target: c.dstId,
      delayFrames: c.delayFrames,
      delaySeconds: playHz ? Math.round((c.delayFrames / playHz) * 10000) / 10000 : null,
      fromFrame: c.fromFrame,
      toFrame: c.toFrame,
      fromSeconds: playHz ? Math.round((c.fromFrame / playHz) * 1000) / 1000 : null,
      toSeconds: playHz ? Math.round((c.toFrame / playHz) * 1000) / 1000 : null,
      notes: c.notes,
      distinctPitches: c.distinctPitches,
    })
  }
  segments.sort((a, b) => a.fromFrame - b.fromFrame || a.source.localeCompare(b.source))
  return { removed, segments }
}

/**
 * ディレイ音符を除去した新しい音符列を返す（入力の notes は変更しない）。
 * @param {Array} notes
 * @param {Parameters<typeof detectDelayNotes>[1]} [options]
 */
export function removeDelayNotes(notes, options = {}) {
  const { removed, segments } = detectDelayNotes(notes, options)
  if (!removed.size) {
    return { notes: notes.slice(), removedNotes: 0, detectedNotes: notes.length, segments: [] }
  }
  return {
    notes: notes.filter((n) => !removed.has(n)),
    removedNotes: removed.size,
    detectedNotes: notes.length,
    segments,
  }
}

// ---------------------------------------------------------------------------
// 同一チャンネル内の減衰ディレイ（弾き直し）の除去
// ---------------------------------------------------------------------------
// 同じチャンネルで、ある音符の一定フレーム後に同じ音程がより小さい音量で弾き直されることがある。
// 例: Dragon Quest IV 曲4（矩形波1・2）は 9 フレーム後に同じ音を約半分の音量で再アタックする。
// Natsume 系（Dora Dora Dora の 18 フレーム、Shatterhand、Toukon Club など）や
// Moon Crystal / Magic of Scheherazade の 1ch 内エコーもこの形で現れる。
//
// 2ch ディレイ（別チャンネルに遅れて重なる）と違い、同じチャンネルでは 1 音ずつしか鳴らないため、
// 遅れて鳴る側は「元の音符より音量が小さい同音の再発音」として現れる。
// 単なる同音連打・強弱の刻み（音量が同じか上がる、遅延が短すぎる）や、
// 1 フレームの短いスパイクを誤検出しないよう、次の条件で判定する:
//   - 同じチャンネル内で、d（minDelayFrames〜maxDelayFrames）フレーム前に同じ音程の音符がある
//   - 遅れて鳴る側は元より minVelocityDrop 以上小さく、かつ元の maxVelocityRatio 倍以下
//   - 元・遅れて鳴る側とも minNoteFrames 以上鳴っている
//   - 同じ遅延 d のペアがチャンネル内で minRepeat 回以上ある（偶然の一致を除外）
// 採用された遅れて鳴る側の音符を除去する。元の音符と遅れて鳴る側が連続している（無音を挟まない）場合は、
// 元の音符の終了を遅れて鳴る側の終了まで伸ばす（原曲で 1 音が減衰しながら続いているため）。
export const DECAY_ECHO_DEFAULTS = {
  /** 同じ音程の元音符を探す最大遅延（フレーム。60Hz で 0.75 秒） */
  maxDelayFrames: 45,
  /** これより短い遅延は意図した連打・装飾音とみなして対象外（フレーム） */
  minDelayFrames: 3,
  /** 遅れて鳴る側をディレイとみなす音量差の下限（velocity 0..1） */
  minVelocityDrop: 0.07,
  /** 遅れて鳴る側の音量が元のこの割合以下であること */
  maxVelocityRatio: 0.9,
  /** 同じ遅延のペアがチャンネル内でこの回数以上あればディレイとみなす */
  minRepeat: 2,
  /** 元音符・遅れて鳴る側の最小の長さ（フレーム。1〜2f のスパイクを除く） */
  minNoteFrames: 2,
  /** 対象外にするチャンネル（低音・波形系） */
  excludedChannels: ['triangle', 'wave'],
}

/**
 * 同一チャンネル内の減衰ディレイ（弾き直し）音符を検出する（音符は変更しない）。
 * @param {Array} notes
 * @param {object} [options]
 * @returns {{ removed: Set, entries: Array<{ ch: string, note: object, source: object, delayFrames: number, drop: number, repeat: number }> }}
 */
export function detectDecayEchoNotes(notes, options = {}) {
  const o = { ...DECAY_ECHO_DEFAULTS, ...options }
  const excluded = new Set(o.excludedChannels ?? [])
  const byCh = new Map()
  for (const n of notes) {
    if (excluded.has(n.ch)) continue
    let list = byCh.get(n.ch)
    if (!list) byCh.set(n.ch, (list = []))
    list.push(n)
  }
  const removed = new Set()
  const entries = []
  for (const [ch, list] of byCh) {
    list.sort((a, b) => a.startFrame - b.startFrame)
    const pairs = []
    for (let i = 0; i < list.length; i++) {
      const e = list[i]
      const eLen = e.endFrame - e.startFrame
      if (eLen < o.minNoteFrames) continue
      for (let j = i - 1; j >= 0; j--) {
        const s = list[j]
        const d = e.startFrame - s.startFrame
        if (d > o.maxDelayFrames) break
        if (d < o.minDelayFrames) continue
        if (s.midi !== e.midi) continue
        if (s.endFrame - s.startFrame < o.minNoteFrames) continue
        const drop = s.velocity - e.velocity
        if (drop < o.minVelocityDrop) continue
        if (e.velocity > s.velocity * o.maxVelocityRatio + 1e-9) continue
        pairs.push({ ch, note: e, source: s, delayFrames: d, drop })
      }
    }
    // 遅延 d ごとの支持数。支持数の多い d から採用し、同じ音符を二重に数えない
    const byD = new Map()
    for (const p of pairs) {
      let arr = byD.get(p.delayFrames)
      if (!arr) byD.set(p.delayFrames, (arr = []))
      arr.push(p)
    }
    const echoSet = new Set()
    for (const [d, arr] of [...byD.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0])) {
      if (arr.length < o.minRepeat) continue
      for (const p of arr) {
        if (echoSet.has(p.note)) continue
        echoSet.add(p.note)
        removed.add(p.note)
        entries.push({ ch, note: p.note, source: p.source, delayFrames: d, drop: p.drop, repeat: arr.length })
      }
    }
  }
  entries.sort((a, b) => a.note.startFrame - b.note.startFrame)
  return { removed, entries }
}

/**
 * 同一チャンネル内の減衰ディレイ音符を除去した新しい音符列を返す（入力の notes は変更しない）。
 * 元の音符と遅れて鳴る側が連続している場合は、元の音符の終了を遅れて鳴る側の終了まで伸ばす。
 * @param {Array} notes
 * @param {Parameters<typeof detectDecayEchoNotes>[1]} [options]
 */
export function removeDecayEchoNotes(notes, options = {}) {
  const { removed, entries } = detectDecayEchoNotes(notes, options)
  if (!removed.size) {
    return { notes: notes.slice(), removedNotes: 0, mergedNotes: 0, detectedNotes: notes.length, entries: [] }
  }
  const out = []
  const lastByCh = new Map()
  let mergedNotes = 0
  for (const n of notes) {
    if (!removed.has(n)) {
      out.push(n)
      lastByCh.set(n.ch, n)
      continue
    }
    // 直前の同音音符が無音を挟まずに続いているなら、その音符をこの音符の終了まで伸ばす
    const prev = lastByCh.get(n.ch)
    if (prev && prev.midi === n.midi && n.startFrame - prev.endFrame <= 1 && n.endFrame > prev.endFrame) {
      const extended = { ...prev, endFrame: n.endFrame }
      const idx = out.lastIndexOf(prev)
      if (idx >= 0) out[idx] = extended
      lastByCh.set(n.ch, extended)
      mergedNotes++
    }
  }
  return {
    notes: out,
    removedNotes: removed.size,
    mergedNotes,
    detectedNotes: notes.length,
    entries,
  }
}

// ---------------------------------------------------------------------------
// 下降スイープ（タム・バスドラ等のドラム／効果音）の除去
// ---------------------------------------------------------------------------
/**
 * 下降スイープとみなす対象チャンネル（矩形波1・2 と三角波）。
 * 三角波はベースにも使われるため、必ず条件（連続する短い下降列）を満たすものだけを除去する。
 * 例: World Champ 曲1 は三角波で A#2→E2 の 6 音×1 フレームの下降をバスドラとして 0.6 秒ごとに鳴らす。
 */
const TOM_SWEEP_CHANNELS = ['pulse1', 'pulse2', 'triangle']
/** 1 音あたりの最大フレーム数（60Hz で 2 フレーム = 約 33ms） */
export const TOM_SWEEP_MAX_NOTE_FRAMES = 2
/** 1 段の下降として許す半音数（1〜2 半音） */
const TOM_SWEEP_MIN_STEP = 1
const TOM_SWEEP_MAX_STEP = 2
/** 除去する下降列の最小音数（3 音以上） */
const TOM_SWEEP_MIN_RUN = 3
/** 除去する下降列の最大音数（長すぎる旋律的な下降グリッサンドは対象外） */
const TOM_SWEEP_MAX_RUN = 16
/** 音量がこれ以上上がったら別ヒットの切れ目とみなす（FF3 の連続タムヒット対策） */
const TOM_SWEEP_VELOCITY_JUMP = 0.08

/**
 * 矩形波1・2・三角波の「下降スイープ」音符（タム・バスドラなどのドラム／効果音）を除去した新しい音符列を返す
 * （入力の notes は変更しない）。
 *
 * 一部のドライバは、ドラムのヒットを「1〜2 フレーム刻みで半音ずつ下降する 5〜6 音の連続」として鳴らす。
 * - ハードウェアスイープ: Final Fantasy III 曲33/41 は `$4005=0x85` で APU に周期を増加させ、
 *   1 フレームごとに音程が下がる（`$4007` のトリガーはヒット先頭のみ）
 * - ソフトウェアスイープ: River City Ransom・Super Dodge Ball・Nintendo World Cup などは
 *   `$4002`/`$4006` を 1〜2 フレームごとに書き換えて下降させる（リトリガーなし）
 * - 三角波のバスドラ: World Champ 曲1 は三角波の `$400A`/`$400B` を毎フレーム書き換えて
 *   A#2→E2 の 6 音×1 フレームで下降させる
 *
 * どちらも音符検出では「1〜2 フレームの下降音列」になるため、次の条件をすべて満たす連続列を除去する:
 *   - 同じチャンネル（pulse1 / pulse2 / triangle）
 *   - 前の音符の終了フレーム = 次の開始フレーム（隙間なし）
 *   - 各音符の長さが TOM_SWEEP_MAX_NOTE_FRAMES（2 フレーム）以下
 *   - 1 段あたり TOM_SWEEP_MIN_STEP〜TOM_SWEEP_MAX_STEP（1〜2 半音）の厳密な下降
 *   - 連続音数が TOM_SWEEP_MIN_RUN（3）以上、TOM_SWEEP_MAX_RUN（16）以下
 *   - 音量が TOM_SWEEP_VELOCITY_JUMP 以上上がったら別ヒットの切れ目として連続を区切る
 *     （FF3 は次のヒットが音量最大に戻るため、下降が続いてもヒットごとに分かれる）
 *
 * 対象外の例: 往復アルペジオ（下降と上昇が混在）、上昇スイープ、17 音以上の長い下降グリッサンド、
 * 1〜2 半音を超える急な下降（例: Target Renegade の三角波 45→40→35→30→25 は -5 半音刻みなので対象外）。
 * 三角波の実際のベース音（下降しない音・長い音）も対象外。
 *
 * @param {Array} notes detectNotesFromApu の出力
 * @returns {{ notes: Array, removedNotes: number, removedRuns: number, segments: Array<{ ch: string, startFrame: number, endFrame: number, notes: number, fromMidi: number, toMidi: number }> }}
 */
export function removeTomSweepNotes(notes) {
  const removed = new Set()
  const segments = []
  for (const chId of TOM_SWEEP_CHANNELS) {
    const list = notes
      .filter((n) => n.ch === chId)
      .sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame)
    let chain = []
    const flush = () => {
      if (chain.length >= TOM_SWEEP_MIN_RUN && chain.length <= TOM_SWEEP_MAX_RUN) {
        for (const n of chain) removed.add(n)
        segments.push({
          ch: chId,
          startFrame: chain[0].startFrame,
          endFrame: chain[chain.length - 1].endFrame,
          notes: chain.length,
          fromMidi: chain[0].midi,
          toMidi: chain[chain.length - 1].midi,
        })
      }
      chain = []
    }
    for (const n of list) {
      const prev = chain[chain.length - 1]
      const dur = n.endFrame - n.startFrame
      const prevDur = prev ? prev.endFrame - prev.startFrame : Infinity
      const step = prev ? prev.midi - n.midi : 0
      const velocityJump = prev ? n.velocity - prev.velocity >= TOM_SWEEP_VELOCITY_JUMP : false
      const continues =
        prev &&
        dur <= TOM_SWEEP_MAX_NOTE_FRAMES &&
        prevDur <= TOM_SWEEP_MAX_NOTE_FRAMES &&
        n.startFrame === prev.endFrame &&
        step >= TOM_SWEEP_MIN_STEP &&
        step <= TOM_SWEEP_MAX_STEP &&
        !velocityJump
      if (continues) {
        chain.push(n)
      } else {
        flush()
        if (dur <= TOM_SWEEP_MAX_NOTE_FRAMES) chain.push(n)
      }
    }
    flush()
  }
  const out = removed.size ? notes.filter((n) => !removed.has(n)) : notes.slice()
  segments.sort((a, b) => a.startFrame - b.startFrame)
  return { notes: out, removedNotes: removed.size, removedRuns: segments.length, segments }
}

// ---------------------------------------------------------------------------
// 微小な同音ノートの融合（疑似エンベロープ対策）
// ---------------------------------------------------------------------------
/** 微小音符とみなす最大の長さ（フレーム数）。前後のどちらかがこれ以下なら融合する */
export const DEFAULT_MERGE_MICRO_MAX_FRAMES = 5
/** 融合対象にする最大フレーム数の上限（設定ミス対策） */
export const MAX_MERGE_MICRO_MAX_FRAMES = 30

/**
 * 微小な同音ノートを直前の同音ノートへ融合する（入力の notes は変更しない）。
 *
 * 一部のドライバ（例: Yoshi's Cookie 曲1）は、1 つの音符を「短い頭（3〜5 フレーム）＋本体」に分け、
 * 頭の終わりで再トリガー書き込み（$4003/$4007 等）をせずに $4000/$400C の音量だけを上げ直して
 * 本体を鳴らす。detectNotesFromApu はこれを「音量だけの再アタック（startReason: 'levelJump'）」として
 * 2 音に分割するため、前後のどちらかが微小（maxFrames 以下）な levelJump 同音ペアは 1 音に融合する。
 *
 *   - 対象: 同じチャンネル・同じ音高・隙間 0 フレーム（prev.endFrame === cur.startFrame）で、
 *     次の音符の開始理由が 'levelJump' のもの
 *   - 次の音符が再トリガー書き込みで始まる同音連打（startReason: 'retrigger'、例: The Legend of Zelda）や、
 *     周波数下位レジスタの書き直しを伴う再発音（'retriggerLevelJump'、例: Pooyan）は融合しない
 *   - 前後とも maxFrames より長い同音連続（意図的な連打や刻み）も融合しない
 *   - 融合後は前の音符の startFrame と velocity（最初のアタック）を維持し、endFrame を次の音符の終端まで伸ばす
 *   - 融合後の音符がさらに次の音符と融合することもある（ペアごとに直前の元音符の長さで判定）
 *
 * @param {Array} notes detectNotesFromApu の出力
 * @param {{ maxFrames?: number }} [options]
 * @returns {{ notes: Array, mergedNotes: number }} mergedNotes は融合した回数（音符の減少数）
 */
export function mergeMicroNotes(notes, options = {}) {
  const rawMax = Number.isFinite(options.maxFrames) ? options.maxFrames : DEFAULT_MERGE_MICRO_MAX_FRAMES
  const maxFrames = Math.min(MAX_MERGE_MICRO_MAX_FRAMES, Math.max(0, Math.round(rawMax)))
  const out = []
  /** チャンネルごとの直前の音符（融合済みの塊）と、最後に取り込んだ元音符の長さ */
  const lastByCh = new Map()
  let mergedNotes = 0
  for (const n of notes) {
    const prev = lastByCh.get(n.ch)
    if (
      prev &&
      maxFrames > 0 &&
      n.startReason === 'levelJump' &&
      prev.note.midi === n.midi &&
      prev.note.endFrame === n.startFrame &&
      Math.min(prev.segFrames, n.endFrame - n.startFrame) <= maxFrames
    ) {
      prev.note.endFrame = n.endFrame
      prev.note.endReason = n.endReason
      prev.segFrames = n.endFrame - n.startFrame
      mergedNotes++
      continue
    }
    const note = { ...n }
    out.push(note)
    lastByCh.set(n.ch, { note, segFrames: n.endFrame - n.startFrame })
  }
  return { notes: out, mergedNotes }
}

/**
 * NSF ファイルから指定曲の音符を抽出する。
 * 対象は矩形波1・2・三角波に加え、NSF ヘッダの expansion に応じて
 * VRC6 / FDS / N163 / MMC5 のチャンネル（channelsFor を参照）。
 * 音符はチップの実際の状態（NsfPlayer で 1 フレームずつ進めたフレーム末の状態）から検出する。
 * 2ch で同じ旋律を遅らせて重ねるディレイ（エコー）は、遅れて鳴っている側の音符を
 * 自動で除去する（options.removeDelay: false で無効）。拡張音源を含む全トーン系チャンネルの
 * ペア（拡張同士・拡張と PSG の間）が対象（options.removeDelayExpansion: false で従来の矩形波系ペアだけ）。
 * 矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音。1〜2 フレーム刻みで 1〜2 半音ずつ下降する 3〜16 音の連続）は
 * options.removeTomSweeps（既定 true）で除去する。
 * 微小な同音ノート（再トリガー書き込みなしの音量再立ち上げで分割されたもの）は
 * 1 音に融合する（options.mergeMicroNotes: false で無効、options.mergeMicroMaxFrames: 最大フレーム数）。
 * 同音の再アタック（再トリガー書き込み・周波数下位レジスタの書き直し・単発の音量ジャンプ。例: Zelda の同音連打）による
 * 音符の分割は options.splitReattacks: false で無効にできる（音程の変化や無音からの発音では分割する）。
 * 複数フレームかけての音量上昇（スウェル／段階的な再アタック）による分割は options.splitRise（既定 true）と
 * options.riseSplitMode（'A' | 'B' | 'C'、既定 'C'）で切り替える。splitReattacks とは独立。
 * options.stopOnSilenceFrames を指定すると、全チャンネルが無音のフレームがその数だけ続いた時点で
 * 抽出を打ち切る（単発曲の末尾を seconds より手前で見つける。ループ曲や無音にならない曲では効果がない）。
 *
 * @param {Uint8Array} file NSF ファイルのバイト列
 * @param {{ song?: number, seconds?: number, removeDelay?: boolean, removeDelayExpansion?: boolean, delayOptions?: object, removeTomSweeps?: boolean, mergeMicroNotes?: boolean, mergeMicroMaxFrames?: number, splitReattacks?: boolean, splitRise?: boolean, riseSplitMode?: 'A' | 'B' | 'C', stopOnSilenceFrames?: number }} [options] song は 1 始まり
 *   （旧 options.writes は後方互換のため受け付けるが、チップ状態が必要なため使わない）
 * @returns {{
 *   info: import('@xromdev/nsf').NsfInfo,
 *   song: number,
 *   seconds: number,
 *   playHz: number,
 *   notes: Array<{ ch: string, hand: string, midi: number, pitch: number, name: string, startFrame: number, endFrame: number, velocity: number, bass: boolean }>,
 *   stats: Record<string, unknown>,
 *   bass: Record<string, unknown>,
 *   tempo: Record<string, unknown>,
 *   delay: { enabled: boolean, detectedNotes: number, removedNotes: number, segments: Array<object> },
 *   microMerge: { enabled: boolean, maxFrames: number, mergedNotes: number },
 * }}
 */
export function extractNsfNotes(file, options = {}) {
  const info = parseNsf(file)
  const song = options.song ?? info.startSong
  const seconds = options.seconds ?? 30
  if (!Number.isInteger(song) || song < 1 || song > 255) {
    throw new Error(`曲番号は 1〜255 の整数で指定してください（指定値: ${song}）`)
  }
  const playHz = info.playHz
  const maxFrame = Math.ceil(seconds * playHz)
  const channels = channelsFor(info)

  const stopOnSilenceFrames = Number.isFinite(options.stopOnSilenceFrames)
    ? Math.max(0, Math.round(options.stopOnSilenceFrames))
    : 0
  const { states, writes } = traceApuFrames(file, song, maxFrame, channels, stopOnSilenceFrames)
  // 無音が続いて早期に打ち切った場合は、実際に観測した最後のフレームを使う
  const frames = states.length - 1
  const dropped = { pitchOutOfRange: 0, tooShort: 0 }
  const tuning = estimateTuning(states, frames, channels)
  const splitReattacks = options.splitReattacks !== false
  // 複数フレームかけての音量上昇による同音分割（rise 分割）。既定は有効・方式 C
  const splitRise = options.splitRise !== false
  const riseSplitMode = normalizeRiseSplitMode(options.riseSplitMode)
  const detectedNotes = detectNotesFromApu(
    states,
    playHz,
    writes,
    frames,
    dropped,
    channels,
    tuning,
    splitReattacks,
    splitRise,
    riseSplitMode,
  )

  const finalized = finalizeDetectedNotes(detectedNotes, playHz, channels, {
    dropped,
    frames,
    totalWrites: writes.length,
    splitReattacks,
    splitRise,
    riseSplitMode,
    tuning,
    options,
  })

  return {
    info,
    song,
    seconds,
    frames,
    playHz,
    ...finalized,
    splitReattacks,
    splitRise,
    riseSplitMode,
    tuning,
  }
}

/**
 * 検出済みの音符列へ共通の後処理を適用する（NSF / GBS 共用）。
 * 下降スイープ除去 → 微小音符の融合 → ディレイ除去（拡張音源も対象可）→ ベース判定 → テンポ推定 → 統計作成。
 */
export function finalizeDetectedNotes(detectedNotes, playHz, channels, params = {}) {
  const { dropped, frames, totalWrites, splitReattacks, splitRise, riseSplitMode, tuning } = params
  const options = params.options ?? {}
  // 矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音）を除去する。
  // 音符列を整理してから後段（微小音符の融合・ディレイ除去・ベース判定）へ渡す
  let notes = detectedNotes
  const tomSweeps = {
    enabled: options.removeTomSweeps !== false,
    removedNotes: 0,
    removedRuns: 0,
    segments: [],
  }
  if (tomSweeps.enabled) {
    const sweepResult = removeTomSweepNotes(detectedNotes)
    if (sweepResult.removedNotes > 0) {
      notes = sweepResult.notes
      tomSweeps.removedNotes = sweepResult.removedNotes
      tomSweeps.removedRuns = sweepResult.removedRuns
      tomSweeps.segments = sweepResult.segments
    }
  }

  // 微小な同音ノート（疑似エンベロープの音量再立ち上げで分割されたもの）を融合する。
  const mergeEnabled = options.mergeMicroNotes !== false
  const rawMaxFrames = Number.isFinite(options.mergeMicroMaxFrames)
    ? Math.round(options.mergeMicroMaxFrames)
    : DEFAULT_MERGE_MICRO_MAX_FRAMES
  const microMerge = {
    enabled: mergeEnabled,
    maxFrames: Math.min(MAX_MERGE_MICRO_MAX_FRAMES, Math.max(0, rawMaxFrames)),
    mergedNotes: 0,
  }
  if (mergeEnabled) {
    const mergeResult = mergeMicroNotes(notes, { maxFrames: microMerge.maxFrames })
    if (mergeResult.mergedNotes > 0) {
      notes = mergeResult.notes
      microMerge.mergedNotes = mergeResult.mergedNotes
    }
  }

  // 2ch ディレイ（エコー）音符を除去する。
  // options.removeDelayExpansion が true（既定）なら、拡張音源を含む全トーン系チャンネルのペア
  // （拡張同士・拡張と PSG の間）も対象にする。false なら従来の矩形波系の同一ペア（DELAY_PAIRS）だけ。
  const delayEnabled = options.removeDelay !== false
  const delayExpansionEnabled = options.removeDelayExpansion !== false
  const delay = {
    enabled: delayEnabled,
    detectedNotes: notes.length,
    removedNotes: 0,
    segments: [],
  }
  if (delayEnabled) {
    const delayOptions = { playHz, ...(options.delayOptions ?? {}) }
    if (!delayOptions.pairs) {
      delayOptions.pairs = delayExpansionEnabled
        ? delayPairsForChannels(channels)
        : DELAY_PAIRS
    }
    const delayResult = removeDelayNotes(notes, delayOptions)
    if (delayResult.removedNotes > 0) {
      notes = delayResult.notes
      delay.removedNotes = delayResult.removedNotes
      delay.segments = delayResult.segments
    }
  }

  // 同一チャンネル内の減衰ディレイ（同じ音をより小さい音量で弾き直す音符）を除去する。
  // 2ch ディレイの除去後に実行し、2ch ディレイで消えた音符は元音符として使わない。
  const decayEchoEnabled = options.removeDecayEcho !== false
  const decayEcho = {
    enabled: decayEchoEnabled,
    detectedNotes: notes.length,
    removedNotes: 0,
    mergedNotes: 0,
    entries: [],
  }
  if (decayEchoEnabled) {
    const decayEchoOptions = { ...(options.decayEchoOptions ?? {}) }
    const decayEchoResult = removeDecayEchoNotes(notes, decayEchoOptions)
    if (decayEchoResult.removedNotes > 0) {
      notes = decayEchoResult.notes
      decayEcho.removedNotes = decayEchoResult.removedNotes
      decayEcho.mergedNotes = decayEchoResult.mergedNotes
      decayEcho.entries = decayEchoResult.entries
    }
  }

  // ベースパート（低音域担当チャンネル）を判定し、各音符に bass フラグを付ける
  const bass = detectBassPart(notes, channels)
  // 拡張音源のチャンネルは、ベースに判定されたものを左手、それ以外を右手にする
  // （内蔵 APU の 矩形波=右 / 三角波=左 は従来どおり）
  const expansionIds = new Set(channels.filter((ch) => ch.expansion).map((ch) => ch.id))
  for (const n of notes) {
    if (expansionIds.has(n.ch)) n.hand = n.bass ? 'left' : 'right'
  }
  // テンポ（4分音符の長さ）を推定（ループ検出のプローブでは不要なので skipTempo で省略できる）
  const tempo = options.skipTempo
    ? { bpm: null, beatSeconds: null, quarterFrames: null, confidence: 0 }
    : estimateTempo(notes, playHz)

  const stats = buildStats(
    notes,
    playHz,
    dropped,
    { totalWrites, frames, delay, decayEcho, microMerge, tomSweeps, splitReattacks, splitRise, riseSplitMode, tuning },
    channels,
  )

  return { notes, stats, bass, tempo, delay, decayEcho, microMerge, tomSweeps }
}

// ---------------------------------------------------------------------------
// ベースパートの判定
// ---------------------------------------------------------------------------
/** ベースとみなす上限の MIDI ノート番号（G3 = 55） */
export const BASS_MAX_MIDI = 55
/** ベース判定に必要な低音域の割合 */
const BASS_MIN_LOW_RATIO = 0.15

/**
 * ベースパートを特定し、notes の各要素に bass（boolean）を付ける。
 *   - 各チャンネル（拡張音源を含む）の G3（MIDI 55）以下の音符の割合を比べる
 *   - 最も割合が高いチャンネルをベースとする。同率なら三角波を優先
 *   - 最大割合が 15% 未満ならベースなし
 */
export function detectBassPart(notes, channels = CHANNELS) {
  const perChannel = {}
  for (const ch of channels) {
    const list = notes.filter((n) => n.ch === ch.id)
    if (!list.length) continue
    const low = list.filter((n) => n.midi <= BASS_MAX_MIDI).length
    perChannel[ch.id] = {
      channel: ch.id,
      label: ch.label,
      notes: list.length,
      lowNotes: low,
      lowRatio: low / list.length,
    }
  }

  let best = null
  for (const ch of channels) {
    const s = perChannel[ch.id]
    if (!s) continue
    if (
      !best ||
      s.lowRatio > best.lowRatio + 1e-9 ||
      (Math.abs(s.lowRatio - best.lowRatio) <= 1e-9 && (ch.id === 'triangle' || ch.id === 'wave'))
    ) {
      best = s
    }
  }

  const chosen = best && best.lowRatio >= BASS_MIN_LOW_RATIO ? best : null
  for (const n of notes) {
    n.bass = !!chosen && n.ch === chosen.channel
  }
  return {
    channel: chosen ? chosen.channel : null,
    label: chosen ? chosen.label : null,
    lowRatio: best ? Math.round(best.lowRatio * 100) / 100 : 0,
    lowNotes: chosen ? chosen.lowNotes : 0,
    notes: chosen ? chosen.notes : 0,
    perChannel,
  }
}

// ---------------------------------------------------------------------------
// テンポ推定
// ---------------------------------------------------------------------------
/** 開始時刻の列 starts が Q フレーム後にどれだけ繰り返すか（±1.2 フレーム許容） */
function beatStrength(starts, Q) {
  let hit = 0
  let total = 0
  let j = 0
  for (const t of starts) {
    const target = t + Q
    if (t + Q > starts[starts.length - 1] + 2) break
    total++
    while (j < starts.length && starts[j] < target - 1.2) j++
    if (j < starts.length && starts[j] <= target + 1.2) hit++
  }
  return total ? hit / total : 0
}

/**
 * 音符の開始時刻からテンポ（4分音符の長さ = BPM）を推定する。
 *   - 4分音符 Q フレームを 19〜55.5（BPM 約 65〜190）で走査し、
 *     16分音符グリッド（Q/4）への当てはまり具合と、拍の自己相関（Q 後の開始一致率）を合算する
 *   - 70〜150 BPM を中心とする事前分布で、2倍・半分テンポの曖昧さを抑える
 */
/** テンポ推定の重み exp(-(r/1.2)^2) のルックアップテーブル（0.02 フレーム刻み）。Math.exp の呼び出しを避ける */
const TEMPO_WEIGHT_STEP = 0.02
const TEMPO_WEIGHT_TABLE = (() => {
  const n = Math.round(10 / TEMPO_WEIGHT_STEP)
  const t = new Float64Array(n + 1)
  for (let i = 0; i <= n; i++) {
    const r = i * TEMPO_WEIGHT_STEP
    t[i] = Math.exp(-((r / 1.2) ** 2))
  }
  return t
})()
const TEMPO_WEIGHT_MAX_INDEX = TEMPO_WEIGHT_TABLE.length - 1
const TEMPO_WEIGHT_SCALE = 1 / TEMPO_WEIGHT_STEP

export function estimateTempo(notes, playHz) {
  const starts = [...new Set(notes.map((n) => n.startFrame))].sort((a, b) => a - b)
  if (starts.length < 8) {
    return { bpm: null, beatSeconds: null, quarterFrames: null, confidence: 0 }
  }
  const weights = TEMPO_WEIGHT_TABLE
  const maxIndex = TEMPO_WEIGHT_MAX_INDEX
  const scale = TEMPO_WEIGHT_SCALE
  const nStarts = starts.length

  let best = null
  for (let Q = 19; Q <= 55.5001; Q += 0.1) {
    const g = Q / 4
    let fit = 0
    for (let oi = 0; oi < 8; oi++) {
      const off = (g * oi) / 8
      let s = 0
      for (let i = 0; i < nStarts; i++) {
        let m = (starts[i] - off) % g
        if (m < 0) m += g
        const r = m < g - m ? m : g - m
        let wi = (r * scale) | 0
        if (wi > maxIndex) wi = maxIndex
        s += weights[wi]
      }
      s /= nStarts
      if (s > fit) fit = s
    }
    const beat = beatStrength(starts, Q)
    const bpmRaw = (60 * playHz) / Q
    let prior = 1
    if (bpmRaw < 70) prior = Math.max(0.35, 1 - (70 - bpmRaw) / 45)
    if (bpmRaw > 150) prior = Math.max(0.35, 1 - (bpmRaw - 150) / 45)
    const score = fit * (0.55 + 0.45 * beat) * prior
    if (!best || score > best.score) best = { Q, bpmRaw, fit, beat, score }
  }

  return {
    bpm: Math.round(best.bpmRaw * 10) / 10,
    beatSeconds: Math.round((best.Q / playHz) * 10000) / 10000,
    quarterFrames: Math.round(best.Q * 10) / 10,
    confidence: Math.round(best.score * 100) / 100,
  }
}

export function buildStats(notes, playHz, dropped, extra = {}, channels = CHANNELS) {
  const perChannel = {}
  for (const ch of channels) {
    const list = notes.filter((n) => n.ch === ch.id)
    // 拡張音源のチャンネルは、音符が 1 つもなければ stats に載せない（N163 の未使用スロット対策）
    if (ch.expansion && list.length === 0) continue
    const midis = list.map((n) => n.midi)
    perChannel[ch.id] = {
      label: ch.label,
      notes: list.length,
      minMidi: midis.length ? Math.min(...midis) : null,
      maxMidi: midis.length ? Math.max(...midis) : null,
      maxMidiName: midis.length ? midiToName(Math.max(...midis)) : null,
      minMidiName: midis.length ? midiToName(Math.min(...midis)) : null,
    }
  }
  const lastEnd = notes.reduce((m, n) => Math.max(m, n.endFrame), 0)
  return {
    totalNotes: notes.length,
    perChannel,
    firstNoteSeconds: notes.length ? Math.round((notes[0].startFrame / playHz) * 1000) / 1000 : null,
    musicEndSeconds: Math.round((lastEnd / playHz) * 1000) / 1000,
    dropped,
    ...extra,
  }
}

/**
 * 音符配列を別のものに差し替えた後（ループ連結など）の統計を作り直す。
 * 音数・音域・先頭/末尾時刻は notes から再計算し、dropped / totalWrites / frames などは
 * baseStats から引き継ぐ。perChannel は baseStats.perChannel のチャンネル構成を維持する。
 */
export function recalculateStats(notes, baseStats, playHz) {
  const perChannel = {}
  for (const [id, s] of Object.entries(baseStats.perChannel ?? {})) {
    const list = notes.filter((n) => n.ch === id)
    if (!list.length) {
      perChannel[id] = { ...s, notes: 0, minMidi: null, maxMidi: null, minMidiName: null, maxMidiName: null }
      continue
    }
    const midis = list.map((n) => n.midi)
    const minMidi = Math.min(...midis)
    const maxMidi = Math.max(...midis)
    perChannel[id] = {
      ...s,
      notes: list.length,
      minMidi,
      maxMidi,
      minMidiName: midiToName(minMidi),
      maxMidiName: midiToName(maxMidi),
    }
  }
  const lastEnd = notes.reduce((m, n) => Math.max(m, n.endFrame), 0)
  return {
    ...baseStats,
    totalNotes: notes.length,
    perChannel,
    firstNoteSeconds: notes.length ? Math.round((notes[0].startFrame / playHz) * 1000) / 1000 : null,
    musicEndSeconds: Math.round((lastEnd / playHz) * 1000) / 1000,
  }
}

/**
 * OpenPiano の play_music(notes) に渡せる形へ変換する。
 * 先頭音符の開始時刻を 0 秒に正規化する。
 *   options.bassVolume    … ベース音符（n.bass）の velocity に掛ける倍率（0..1）
 *   options.otherVolume   … ベース以外の velocity に掛ける倍率（0..1）
 *   options.masterVolume  … マスター音量（0..1、既定 1）。bassVolume / otherVolume のバランスを保ったまま
 *                           全体の velocity に掛ける
 *   options.volume        … 旧来の一括倍率（bassVolume / otherVolume 未指定時の既定）
 *   options.durationScale … duration に掛ける倍率（0.1〜2。例: 0.65 = 抽出時の長さの 65%）
 *   options.beatSeconds   … 4分音符の秒数
 *   options.lengthThreshold … レガートカット対象外にする長さのしきい値。
 *                           4分音符 = 1 とした拍の値（0.5 = 八分音符、2 = 2分音符、4 = 全音符。既定 0.75）。
 *                           抽出時の長さがしきい値以上（1 フレーム許容）の音には durationScale を掛けない
 *   各音符には OpenPiano 用の pitch / time / duration / velocity / hand に加えて、
 *   元の NSF チャンネル ID（ch）を付ける（MIDI エクスポートのチャンネル分離に使用。OpenPiano 側では無視される）
 */
export function toOpenPianoNotes(notes, playHz, options = {}) {
  if (!notes.length) return []
  const clamp01 = (v) => Math.min(1, Math.max(0, v))
  const fallbackVolume = Number.isFinite(options.volume) ? clamp01(options.volume) : 1
  const bassVolume = Number.isFinite(options.bassVolume) ? clamp01(options.bassVolume) : fallbackVolume
  const otherVolume = Number.isFinite(options.otherVolume) ? clamp01(options.otherVolume) : fallbackVolume
  const masterVolume = Number.isFinite(options.masterVolume) ? clamp01(options.masterVolume) : 1
  const lengthScale = Number.isFinite(options.durationScale)
    ? Math.min(2, Math.max(0.1, options.durationScale))
    : 1
  const beatSeconds =
    Number.isFinite(options.beatSeconds) && options.beatSeconds > 0 ? options.beatSeconds : 0
  const lengthThreshold = Number.isFinite(options.lengthThreshold)
    ? Math.min(4, Math.max(0.5, options.lengthThreshold))
    : 0.75
  const offset = notes[0].startFrame
  // 下限は 1 フレーム（以前は秒の 1 を下限にしていたため 1 秒未満の音が 1 秒に伸びていた）
  const minDuration = Math.round((1 / playHz) * 10000) / 10000
  return notes.map((n) => {
    const rawSeconds = (n.endFrame - n.startFrame) / playHz
    // しきい値（拍）以上ならレガートカット対象外。1 フレームの丸め誤差を許容する
    const isLong = beatSeconds > 0 && rawSeconds + 1 / playHz >= lengthThreshold * beatSeconds
    const seconds = rawSeconds * (isLong ? 1 : lengthScale)
    const volume = n.bass ? bassVolume : otherVolume
    return {
      pitch: n.midi,
      time: Math.round(((n.startFrame - offset) / playHz) * 10000) / 10000,
      duration: Math.max(minDuration, Math.round(seconds * 10000) / 10000),
      velocity: Math.round(Math.min(1, Math.max(0.01, n.velocity * volume * masterVolume)) * 100) / 100,
      hand: n.hand,
      // 元の NSF チャンネル ID（MIDI エクスポートでチャンネルを分離するために引き継ぐ）
      ch: n.ch,
    }
  })
}
