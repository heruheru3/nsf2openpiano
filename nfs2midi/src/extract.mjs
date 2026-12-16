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

class FrameLimitedNsfPlayer extends NsfPlayer {
  constructor(file, options = {}) {
    super(file, options)
    // super() 内の INIT は playCallLimit を使わない（initAddress なので INIT_CALL_CYCLES が使われる）
    this.playCallCycles = Math.max(1, Math.ceil(CPU_HZ / this.info.playHz))
    this.playCallLimit = this.playCallCycles * PLAY_CALL_FRAME_MULTIPLIER
    this.cappedPlayCalls = 0
  }

  call(address, a, x, at) {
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

function traceApuFrames(file, song, maxFrame, channels) {
  const writes = []
  const player = new FrameLimitedNsfPlayer(file, {
    sampleRate: ANALYSIS_SAMPLE_RATE,
    oversample: 1,
    onWrite: (w) => writes.push(w),
  })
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
  for (let f = 0; f <= maxFrame; f++) {
    // フレーム f の PLAY を起こし、その書き込みとフレームクロック（エンベロープ・長さ・スイープ）を
    // 適用した後の状態を取る。次のフレーム（f+1）の PLAY を起こさないよう、その直前で止める。
    const target = Math.ceil((f + 1) * framePeriod) - 1
    const count = Math.max(1, target - player.now)
    player.renderLevels(count, buf)

    // PLAY ルーチンが 1 フレーム内に戻らない曲（例: Door Door）は、実機の割り込みと異なり
    // エミュレーションが終わらないため、数フレームで諦めてエラーにする（ハング防止）
    if (player.cappedPlayCalls >= CAPPED_PLAY_ERROR_COUNT) {
      throw new Error(
        'この曲は再生できません（ドライバの PLAY ルーチンが 1 フレーム内に戻らないため、抽出を中断しました）。',
      )
    }

    states[f] = readChannelStates(player.apu.snapshot(), channels)
  }
  return { writes, states }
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
function detectNotesFromApu(states, playHz, writes, maxFrame, dropped, channels, tuning) {
  // マスターピッチが大きくずれている曲（例: Ys II）だけ、音符内の最頻値でアタック先頭の上ずりを補正する
  const useMajorityPitch = !!tuning && tuning.largeOffset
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
  const close = (ch, frame) => {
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
      if (!prevAudible && curAudible) {
        start = true
      } else if (prevAudible && curAudible) {
        if (Math.abs(curMidiF - prevMidiF) >= 0.5) {
          start = true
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
          if (
            (retrigger && (samePeriod || levelRise)) ||
            retriggerLevelJump ||
            levelJump
          ) {
            start = true
          }
        }
      }

      if (!curAudible && prevAudible) close(ch, f)
      if (!curAudible) continue

      if (start) {
        close(ch, f)
        // 音量はノートオン時の実効レベル（0..15）から算出する。三角波など音量一定の
        // チャンネルは ch.fixedVelocity（0.75）を使う。
        const velocity = ch.fixedVelocity ?? 0.25 + 0.6 * (cur.level / 15)
        const o = {
          startFrame: f,
          startMidi: Math.round(curMidiF),
          velocity,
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
  // 曲末尾まで開いている音符を閉じる
  for (const ch of channels) close(ch, maxFrame)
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
  /** 対応する音符の長さの許容差（フレーム） */
  durationTolerance: 2,
  /** 元の音符と遅れた音符が重なって鳴っている最小フレーム数（交互奏法を除外する） */
  minOverlapFrames: 1,
  /** ラン内に必要な音程の種類（同音連打だけの偶然の一致を除外する） */
  minDistinctPitches: 2,
}

/** ディレイの対象にする矩形波チャンネルのペア（[元, ディレイ側の候補]） */
export const DELAY_PAIRS = [
  ['pulse1', 'pulse2'],
  ['vrc6_pulse1', 'vrc6_pulse2'],
  ['mmc5_pulse1', 'mmc5_pulse2'],
]

/**
 * 音符列からディレイ音符を検出する（音符は変更しない）。
 * 各ペアについて両方向（A→B、B→A）を調べ、遅れて鳴っている側の音符を返す。
 *
 * @param {Array} notes 抽出済みの音符
 * @param {{ playHz?: number, maxDelayFrames?: number, minRun?: number, durationTolerance?: number,
 *           minOverlapFrames?: number, minDistinctPitches?: number, pairs?: string[][] }} [options]
 * @returns {{ removed: Set<object>, segments: Array<object> }}
 */
export function detectDelayNotes(notes, options = {}) {
  const playHz = options.playHz
  const maxDelayFrames = options.maxDelayFrames ?? DELAY_DEFAULTS.maxDelayFrames
  const minRun = options.minRun ?? DELAY_DEFAULTS.minRun
  const durationTolerance = options.durationTolerance ?? DELAY_DEFAULTS.durationTolerance
  const minOverlapFrames = options.minOverlapFrames ?? DELAY_DEFAULTS.minOverlapFrames
  const minDistinctPitches = options.minDistinctPitches ?? DELAY_DEFAULTS.minDistinctPitches

  const removed = new Set()
  const segments = []
  // 同じ矩形波ファミリーの中でのみ、両方向（pulse1→pulse2 と pulse2→pulse1）を調べる
  const pairList = []
  for (const [a, b] of options.pairs ?? DELAY_PAIRS) {
    pairList.push([a, b], [b, a])
  }

  for (const [srcId, dstId] of pairList) {
    const src = notes.filter((n) => n.ch === srcId)
    const dst = notes.filter((n) => n.ch === dstId)
    if (src.length < minRun || dst.length < minRun) continue

    let best = null
    for (let d = 1; d <= maxDelayFrames; d++) {
      // src を (開始フレーム + d, 音程) で引ける索引にする
      const index = new Map()
      for (const a of src) {
        const key = `${a.startFrame + d}:${a.midi}`
        let arr = index.get(key)
        if (!arr) index.set(key, (arr = []))
        arr.push(a)
      }
      // dst の各音符が、src の対応する音符と同音程・同程度の長さで重なっているか
      const hit = new Array(dst.length).fill(false)
      for (let i = 0; i < dst.length; i++) {
        const b = dst[i]
        const arr = index.get(`${b.startFrame}:${b.midi}`)
        if (!arr) continue
        const matched = arr.some(
          (a) =>
            Math.abs(a.endFrame - a.startFrame - (b.endFrame - b.startFrame)) <= durationTolerance &&
            Math.min(a.endFrame, b.endFrame) - b.startFrame >= minOverlapFrames,
        )
        if (matched) hit[i] = true
      }
      // 一致が連続するランを求め、条件を満たすランだけで評価する
      const runs = []
      let validCount = 0
      let i = 0
      while (i < dst.length) {
        if (!hit[i]) {
          i++
          continue
        }
        let j = i
        while (j < dst.length && hit[j]) j++
        if (j - i >= minRun) {
          const run = dst.slice(i, j)
          const distinct = new Set(run.map((n) => n.midi)).size
          if (distinct >= minDistinctPitches) {
            runs.push(run)
            validCount += run.length
          }
        }
        i = j
      }
      // 有効なランの音符数が最大の遅延を採用（同数なら小さい遅延を優先）
      if (validCount > 0 && (!best || validCount > best.validCount)) {
        best = { d, runs, validCount }
      }
    }
    if (!best) continue

    for (const run of best.runs) {
      const fromFrame = run[0].startFrame
      const toFrame = run[run.length - 1].endFrame
      segments.push({
        source: srcId,
        target: dstId,
        delayFrames: best.d,
        delaySeconds: playHz ? Math.round((best.d / playHz) * 10000) / 10000 : null,
        fromFrame,
        toFrame,
        fromSeconds: playHz ? Math.round((fromFrame / playHz) * 1000) / 1000 : null,
        toSeconds: playHz ? Math.round((toFrame / playHz) * 1000) / 1000 : null,
        notes: run.length,
        distinctPitches: new Set(run.map((n) => n.midi)).size,
      })
      for (const n of run) removed.add(n)
    }
  }
  segments.sort((a, b) => a.fromFrame - b.fromFrame)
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

/**
 * NSF ファイルから指定曲の音符を抽出する。
 * 対象は矩形波1・2・三角波に加え、NSF ヘッダの expansion に応じて
 * VRC6 / FDS / N163 / MMC5 のチャンネル（channelsFor を参照）。
 * 音符はチップの実際の状態（NsfPlayer で 1 フレームずつ進めたフレーム末の状態）から検出する。
 * 矩形波 2ch で同じ旋律を遅らせて重ねるディレイ（エコー）は、遅れて鳴っている側の音符を
 * 自動で除去する（options.removeDelay: false で無効）。
 *
 * @param {Uint8Array} file NSF ファイルのバイト列
 * @param {{ song?: number, seconds?: number, removeDelay?: boolean, delayOptions?: object }} [options] song は 1 始まり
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

  const { states, writes } = traceApuFrames(file, song, maxFrame, channels)
  const dropped = { pitchOutOfRange: 0, tooShort: 0 }
  const tuning = estimateTuning(states, maxFrame, channels)
  const detectedNotes = detectNotesFromApu(states, playHz, writes, maxFrame, dropped, channels, tuning)

  // 矩形波 2ch のディレイ（エコー）音符を除去する
  const delayEnabled = options.removeDelay !== false
  const delay = {
    enabled: delayEnabled,
    detectedNotes: detectedNotes.length,
    removedNotes: 0,
    segments: [],
  }
  let notes = detectedNotes
  if (delayEnabled) {
    const delayResult = removeDelayNotes(detectedNotes, {
      playHz,
      ...(options.delayOptions ?? {}),
    })
    if (delayResult.removedNotes > 0) {
      notes = delayResult.notes
      delay.removedNotes = delayResult.removedNotes
      delay.segments = delayResult.segments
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
  // テンポ（4分音符の長さ）を推定
  const tempo = estimateTempo(notes, playHz)

  const stats = buildStats(
    notes,
    playHz,
    dropped,
    { totalWrites: writes.length, frames: maxFrame, delay, tuning },
    channels,
  )

  return { info, song, seconds, playHz, notes, stats, bass, tempo, delay, tuning }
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
      (Math.abs(s.lowRatio - best.lowRatio) <= 1e-9 && ch.id === 'triangle')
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
export function estimateTempo(notes, playHz) {
  const starts = [...new Set(notes.map((n) => n.startFrame))].sort((a, b) => a - b)
  if (starts.length < 8) {
    return { bpm: null, beatSeconds: null, quarterFrames: null, confidence: 0 }
  }

  let best = null
  for (let Q = 19; Q <= 55.5001; Q += 0.1) {
    const g = Q / 4
    let fit = 0
    for (let oi = 0; oi < 8; oi++) {
      const off = (g * oi) / 8
      let s = 0
      for (const t of starts) {
        const m = (((t - off) % g) + g) % g
        const r = Math.min(m, g - m)
        s += Math.exp(-((r / 1.2) ** 2))
      }
      s /= starts.length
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

function buildStats(notes, playHz, dropped, extra = {}, channels = CHANNELS) {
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
    }
  })
}
