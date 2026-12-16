// NSF の APU レジスタ書き込みから、矩形波1・矩形波2・三角波の音符イベントを抽出する。
//
// 方針:
//   - @xromdev/nsf が NSF のドライバを 6502 上で実行し、APU への全書き込みを時刻付きで返す。
//   - それを 60Hz のフレームに丸め、チャンネルごとに「ノートオン（$4003/$4007/$400B 書き込み）」を検出し、
//     次ノートオンや消音条件までの長さをフレーム数で算出する。
//   - ノイズ（$400C-$400F, $4015 bit3）と DPCM（$4010-$4013, bit4）は使わない。
import { parseNsf, renderNsf } from '@xromdev/nsf'

export const CPU_HZ = 1789773
export const MIN_MIDI = 21
export const MAX_MIDI = 108

// NES APU の長さカウンタテーブル（$4003/$4007/$400B の上位5bit → フレーム数）
const LENGTH_TABLE = [
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14, 12, 16, 24, 18, 48, 20, 96, 22,
  192, 24, 72, 26, 16, 28, 32, 30,
]

export const CHANNELS = [
  { id: 'pulse1', label: '矩形波1', kind: 'pulse', base: 0x4000, enableBit: 0x01, hand: 'right' },
  { id: 'pulse2', label: '矩形波2', kind: 'pulse', base: 0x4004, enableBit: 0x02, hand: 'right' },
  { id: 'triangle', label: '三角波', kind: 'triangle', base: 0x4008, enableBit: 0x04, hand: 'left' },
]

/** パルス波の周波数（Hz）。timer は 11bit */
export function pulseFrequency(timer) {
  return CPU_HZ / (16 * (timer + 1))
}

/** 三角波の周波数（Hz）。timer は 11bit */
export function triangleFrequency(timer) {
  return CPU_HZ / (32 * (timer + 1))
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

// 音量設定から velocity（0..1）を推定する
function pulseVelocity(state) {
  if (state.constVol) {
    // 定音量: volume 0..15 を 0.25..0.85 にマップ（0 は無音なので呼ばれない想定）
    return 0.25 + 0.6 * (state.volParam / 15)
  }
  // エンベロープ: 初期音量は常に 15。減衰が遅いほどやや大きめにする
  return 0.7 + 0.15 * Math.min(1, state.volParam / 7)
}

function clampInt(v, lo, hi) {
  return Math.min(hi, Math.max(lo, Math.round(v)))
}

/**
 * NSF ファイルから指定曲の 3 チャンネル（矩形波1・2、三角波）の音符を抽出する。
 *
 * @param {Uint8Array} file NSF ファイルのバイト列
 * @param {{ song?: number, seconds?: number }} [options] song は 1 始まり
 * @returns {{
 *   info: import('@xromdev/nsf').NsfInfo,
 *   song: number,
 *   seconds: number,
 *   playHz: number,
 *   notes: Array<{ ch: string, hand: string, midi: number, pitch: number, name: string, startFrame: number, endFrame: number, velocity: number }>,
 *   stats: Record<string, unknown>,
 * }}
 */
export function extractNsfNotes(file, options = {}) {
  const info = parseNsf(file)
  const song = options.song ?? info.startSong
  const seconds = options.seconds ?? 30
  if (!Number.isInteger(song) || song < 1 || song > 255) {
    throw new Error(`曲番号は 1〜255 の整数で指定してください（指定値: ${song}）`)
  }
  // options.writes を渡すと、既にエミュレーション済みの書き込みを再利用できる（ループ検出と共用）
  const writes = options.writes ?? renderNsf(file, song, seconds).writes
  const playHz = info.playHz
  const maxFrame = Math.ceil(seconds * playHz)

  // 書き込みをフレーム単位にまとめる（フレーム内の順序は保持）
  const writesByFrame = new Map()
  let writesInRange = 0
  for (const w of writes) {
    const f = Math.round(w.time * playHz)
    if (f < 0 || f > maxFrame) continue
    writesInRange++
    let list = writesByFrame.get(f)
    if (!list) writesByFrame.set(f, (list = []))
    list.push(w)
  }

  // チャンネルごとの状態
  const states = new Map()
  for (const ch of CHANNELS) {
    states.set(ch.id, {
      ch,
      enabled: true,
      timerLow: 0,
      timerHigh: 0,
      open: null, // 現在鳴っている（開いている）音符
      // pulse
      duty: 0,
      halt: false,
      constVol: false,
      volParam: 0,
      // triangle
      control: false,
      linearReload: 0,
    })
  }

  const notes = []
  const dropped = { pitchOutOfRange: 0, tooShort: 0 }

  const finish = (state, endFrame) => {
    const open = state.open
    if (!open) return
    state.open = null
    const end = Math.min(endFrame, open.maxEndFrame)
    if (end - open.startFrame < 1) {
      dropped.tooShort++
      return
    }
    notes.push({
      ch: state.ch.id,
      hand: state.ch.hand,
      midi: open.midi,
      pitch: open.midi,
      name: midiToName(open.midi),
      startFrame: open.startFrame,
      endFrame: end,
      velocity: Math.round(open.velocity * 100) / 100,
    })
  }

  const openPulseNote = (state, frame, value) => {
    finish(state, frame) // 同じフレームで前の音符が残っていれば閉じる
    const timer = (state.timerHigh << 8) | state.timerLow
    if (timer <= 0) return
    const freq = pulseFrequency(timer)
    const midi = Math.round(frequencyToMidi(freq))
    if (midi < MIN_MIDI || midi > MAX_MIDI) {
      dropped.pitchOutOfRange++
      return
    }
    // 発音できる音量か
    const initialVolume = state.constVol ? state.volParam : 15
    if (initialVolume <= 0) return

    // 持続フレーム数の上限
    const lengthIdx = (value >> 3) & 0x1f
    const lengthFrames = state.halt ? Infinity : LENGTH_TABLE[lengthIdx]
    // エンベロープの減衰間隔: (period + 1) クォーターフレーム。240Hz = 1フレームあたり4クォーター
    const decayFrames = state.constVol
      ? Infinity
      : Math.max(1, Math.ceil((15 * (state.volParam + 1)) / 4))
    const sustain = Math.max(1, Math.min(lengthFrames, decayFrames))

    state.open = {
      startFrame: frame,
      maxEndFrame: frame + sustain,
      midi,
      velocity: pulseVelocity(state),
    }
  }

  const openTriangleNote = (state, frame, value) => {
    finish(state, frame)
    const timer = (state.timerHigh << 8) | state.timerLow
    if (timer <= 0) return
    if (state.linearReload <= 0) return // linear counter が 0 のままなら無音
    const freq = triangleFrequency(timer)
    const midi = Math.round(frequencyToMidi(freq))
    if (midi < MIN_MIDI || midi > MAX_MIDI) {
      dropped.pitchOutOfRange++
      return
    }
    // control=1: 長さカウンタで持続。control=0: linear counter の残量（reload 値）フレームで減衰
    const lengthIdx = (value >> 3) & 0x1f
    const lengthFrames = state.control ? LENGTH_TABLE[lengthIdx] : state.linearReload
    const sustain = Math.max(1, lengthFrames)
    state.open = {
      startFrame: frame,
      maxEndFrame: frame + sustain,
      midi,
      velocity: 0.75,
    }
  }

  for (let frame = 0; frame <= maxFrame; frame++) {
    // フレーム経過による自動終了（持続上限に達した音符を閉じる）
    for (const state of states.values()) {
      if (state.open && frame >= state.open.maxEndFrame) finish(state, state.open.maxEndFrame)
    }

    const list = writesByFrame.get(frame)
    if (!list) continue

    for (const w of list) {
      const addr = w.address
      const value = w.value

      if (addr === 0x4015) {
        for (const state of states.values()) {
          const on = (value & state.ch.enableBit) !== 0
          if (!on && state.open) finish(state, frame)
          state.enabled = on
        }
        continue
      }

      // 対象は $4000-$400B のみ（ノイズ $400C-$400F、DPCM $4010-$4013 は無視）
      const state = [...states.values()].find(
        (s) => addr >= s.ch.base && addr <= s.ch.base + 3,
      )
      if (!state) continue
      const offset = addr - state.ch.base

      if (state.ch.kind === 'pulse') {
        if (offset === 0) {
          // $4000/$4004: duty, length halt, constant volume / envelope period, volume
          state.duty = (value >> 6) & 3
          state.halt = (value & 0x20) !== 0
          state.constVol = (value & 0x10) !== 0
          state.volParam = value & 0x0f
          if (state.constVol && state.volParam === 0 && state.open) {
            // 定音量 0 は即無音（ドライバが $4000=$30 などでゲートを閉じる）
            finish(state, frame)
          }
        } else if (offset === 1) {
          // sweep は未使用（初期化で 0x08 が書かれるのみ）。将来のため保持だけする
        } else if (offset === 2) {
          state.timerLow = value
        } else if (offset === 3) {
          state.timerHigh = value & 0x07
          if (state.enabled) openPulseNote(state, frame, value)
        }
      } else {
        // triangle ($4008-$400B)
        if (offset === 0) {
          state.control = (value & 0x80) !== 0
          state.linearReload = value & 0x7f
          if (state.linearReload === 0 && state.open) finish(state, frame)
        } else if (offset === 2) {
          state.timerLow = value
        } else if (offset === 3) {
          state.timerHigh = value & 0x07
          if (state.enabled) openTriangleNote(state, frame, value)
        }
      }
    }
  }

  // 曲末尾まで開いている音符を閉じる
  for (const state of states.values()) {
    if (state.open) finish(state, maxFrame)
  }

  // 時系列順に整列
  notes.sort((a, b) => a.startFrame - b.startFrame)

  // ベースパート（低音域担当チャンネル）を判定し、各音符に bass フラグを付ける
  const bass = detectBassPart(notes)
  // テンポ（4分音符の長さ）を推定
  const tempo = estimateTempo(notes, playHz)

  const stats = buildStats(notes, playHz, dropped, {
    totalWrites: writesInRange,
    frames: maxFrame,
  })

  return { info, song, seconds, playHz, notes, stats, bass, tempo }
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
 *   - 各チャンネルの G3（MIDI 55）以下の音符の割合を比べる
 *   - 最も割合が高いチャンネルをベースとする。同率なら三角波を優先
 *   - 最大割合が 15% 未満ならベースなし
 */
export function detectBassPart(notes) {
  const perChannel = {}
  for (const ch of CHANNELS) {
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
  for (const ch of CHANNELS) {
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

function buildStats(notes, playHz, dropped, extra = {}) {
  const perChannel = {}
  for (const ch of CHANNELS) {
    const list = notes.filter((n) => n.ch === ch.id)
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
 * OpenPiano の play_music(notes) に渡せる形へ変換する。
 * 先頭音符の開始時刻を 0 秒に正規化する。
 *   options.bassVolume    … ベース音符（n.bass）の velocity に掛ける倍率（0..1）
 *   options.otherVolume   … ベース以外の velocity に掛ける倍率（0..1）
 *   options.volume        … 旧来の一括倍率（bassVolume / otherVolume 未指定時の既定）
 *   options.durationScale … duration に掛ける倍率（例: 0.95 = 抽出時の長さの 95%）
 *   options.beatSeconds   … 4分音符の秒数。指定時、2分音符以上（4分音符2個分以上）の
 *                           長い音には durationScale を掛けない（レガートカット対象外）
 */
export function toOpenPianoNotes(notes, playHz, options = {}) {
  if (!notes.length) return []
  const clamp01 = (v) => Math.min(1, Math.max(0, v))
  const fallbackVolume = Number.isFinite(options.volume) ? clamp01(options.volume) : 1
  const bassVolume = Number.isFinite(options.bassVolume) ? clamp01(options.bassVolume) : fallbackVolume
  const otherVolume = Number.isFinite(options.otherVolume) ? clamp01(options.otherVolume) : fallbackVolume
  const lengthScale = Number.isFinite(options.durationScale)
    ? Math.min(3, Math.max(0.1, options.durationScale))
    : 1
  const beatSeconds =
    Number.isFinite(options.beatSeconds) && options.beatSeconds > 0 ? options.beatSeconds : 0
  const offset = notes[0].startFrame
  // 下限は 1 フレーム（以前は秒の 1 を下限にしていたため 1 秒未満の音が 1 秒に伸びていた）
  const minDuration = Math.round((1 / playHz) * 10000) / 10000
  return notes.map((n) => {
    const rawSeconds = (n.endFrame - n.startFrame) / playHz
    // 2分音符相当（4分音符 2 個分）以上か。1 フレームの丸め誤差を許容する
    const isLong = beatSeconds > 0 && rawSeconds + 1 / playHz >= 2 * beatSeconds
    const seconds = rawSeconds * (isLong ? 1 : lengthScale)
    const volume = n.bass ? bassVolume : otherVolume
    return {
      pitch: n.midi,
      time: Math.round(((n.startFrame - offset) / playHz) * 10000) / 10000,
      duration: Math.max(minDuration, Math.round(seconds * 10000) / 10000),
      velocity: Math.round(Math.min(1, Math.max(0.01, n.velocity * volume)) * 100) / 100,
      hand: n.hand,
    }
  })
}
