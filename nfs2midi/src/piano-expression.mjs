// piano-velocity（vendor/piano-velocity）を使って、OpenPiano に送る音符へ
// フレーズに沿ったベロシティとサスティンペダルを自動で付ける。
//
//   - ベロシティ: assignPianoVelocities() がフレーズの山・拍・音高・音価・跳躍・反復などから
//     1..127 のベロシティを決める（元の velocity は計算に使わない）。
//     結果（1..127）を 0..1 に変換し、マスター音量（0..1）を掛けて送る。ピアノ表現がオンの間は、
//     ベース／その他の倍率は掛けない（GUI ではベース音量・その他の音量スライダーを無効化する）。
//     オフのときは toOpenPianoNotes が付けた従来の velocity（音量倍率・マスター音量込み）をそのまま使う。
//   - サスティンペダル: assignSustainPedal() が全声部の音符から和声を推定し、CC64 イベント列を返す。
//     OpenPiano の play_music が受け取る pedals: [{ time, duration }]（秒）の区間へ変換する。
//     ペダルは既定で付けない（options.pedal === true のときだけ生成する。GUI の「ペダル」チェックは既定 OFF）。
//   - アタック揺らぎ（ヒューマナイズ）: ベース以外の音符の開始時刻を、現在位置から後ろ（+方向）へ
//     0〜+timingHumanizeMs（ms）の範囲で決定的にずらす（ベースは動かさない）。同時和音の各音のアタックが
//     人間らしい揺らぎが出るとともに、OpenPiano の「同時押しで手が届かない」判定も緩和される。
//   - 拍への変換にはテンポ推定の beatSeconds（4分音符の秒数）を使う。拍子は 4/4 固定。
import {
  assignPianoVelocities,
  assignSustainPedal,
  DYNAMIC_PRESETS,
} from '../vendor/piano-velocity/src/index.mjs'

export const PIANO_DYNAMICS = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff']
export const PEDAL_STYLES = ['dry', 'classical', 'romantic', 'wet']
export const DEFAULT_PIANO_DYNAMIC = 'mf'
export const DEFAULT_PEDAL_STYLE = 'classical'

// 強弱コントラスト（%）: 選んだ強弱（dynamic）の center を基準に、velocity の変化幅を
// (1 + contrast / 100) 倍する。マイナスで変化幅が小さく（平坦に）、プラスで大きく（メリハリを強く）。
// 0 = 標準（piano-velocity の出力そのまま）。-30〜+30。
export const PIANO_CONTRAST_MIN = -30
export const PIANO_CONTRAST_MAX = 30
export const DEFAULT_PIANO_CONTRAST = 0

/** 強弱コントラスト（%）を -30..+30 の整数に丸める（非数は fallback） */
export function clampPianoContrast(value, fallback = DEFAULT_PIANO_CONTRAST) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(PIANO_CONTRAST_MAX, Math.max(PIANO_CONTRAST_MIN, Math.round(n)))
}

// アタック揺らぎ（タイミングのヒューマナイズ、ms）。0 で無効、ベースは動かさない
export const DEFAULT_TIMING_HUMANIZE_MS = 10
export const MAX_TIMING_HUMANIZE_MS = 100
/** アタック揺らぎ用の固定シード（同じ曲・同じ設定なら毎回同じ揺らぎになる） */
const TIMING_HUMANIZE_SEED = 0x9e3779b9

/** アタック揺らぎ（ms）を 0〜100 の整数に丸める（非数は fallback） */
export function clampTimingHumanizeMs(value, fallback = DEFAULT_TIMING_HUMANIZE_MS) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(MAX_TIMING_HUMANIZE_MS, Math.max(0, Math.round(n)))
}

/** 決定論的な [0, 1) 乱数（mulberry32）。シード固定で同じ入力なら同じ結果になる */
function createTimingRandom(seed) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// キーの上下（トランスポーズ、半音）。-12〜+12 の整数、0 = 原調
export const KEY_TRANSPOSE_MIN = -12
export const KEY_TRANSPOSE_MAX = 12
export const DEFAULT_KEY_TRANSPOSE = 0
/** OpenPiano の play_music が受け付ける MIDI ピッチの範囲（A0〜C8） */
const OPENPIANO_MIN_PITCH = 21
const OPENPIANO_MAX_PITCH = 108

/** キーの上下（半音）を -12..12 の整数に丸める（非数は fallback） */
export function clampKeyTranspose(value, fallback = DEFAULT_KEY_TRANSPOSE) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(KEY_TRANSPOSE_MAX, Math.max(KEY_TRANSPOSE_MIN, Math.round(n)))
}

/**
 * OpenPiano に送る音符のピッチを一律に半音シフトする（キーの上下）。
 * 強弱・ペダルは元のキーで計算済みの音符に対して、送信直前にピッチだけを変える。
 * シフト後に OpenPiano の有効範囲（21..108）を外れる音符は送れないため除外する。
 */
export function transposeOpenPianoNotes(opNotes, semitones) {
  const shift = clampKeyTranspose(semitones)
  if (!shift || !Array.isArray(opNotes)) return opNotes
  const out = []
  for (const note of opNotes) {
    const pitch = note.pitch + shift
    if (pitch >= OPENPIANO_MIN_PITCH && pitch <= OPENPIANO_MAX_PITCH) {
      out.push({ ...note, pitch })
    }
  }
  return out
}

const round = (value, digits) => {
  const k = 10 ** digits
  return Math.round(value * k) / k
}

/**
 * OpenPiano 用の音符（秒・velocity 0..1）に、ピアノ向けの強弱とサスティンペダルを付ける。
 *
 * @param {Array<{ pitch: number, time: number, duration: number, velocity: number, hand: string }>} opNotes
 *   toOpenPianoNotes() の出力
 * @param {Array<{ bass?: boolean }>} sourceNotes
 *   opNotes と同じ並び・同じ数の抽出音符（bass フラグでベース声部を piano-velocity に伝える）
 * @param {{
 *   enabled?: boolean,       // false なら何も変更しない（従来の velocity のまま、ペダルなし）
 *   dynamic?: string,        // ppp..fff（既定 mf）
 *   contrast?: number,       // 強弱コントラスト（%、-30..+30、既定 0）。dynamic の center を基準に velocity の変化幅を (1 + contrast/100) 倍する
 *   pedal?: boolean,         // サスティンペダルを付けるか（既定 false = 付けない。付けるときは true）
 *   pedalStyle?: string,     // dry | classical | romantic | wet（既定 classical）
 *   beatSeconds?: number,    // 4分音符の秒数（テンポ推定の値。既定 0.5 = 120 BPM）
 *   masterVolume?: number,   // マスター音量（0..1、既定 1）。ピアノ表現の velocity にも掛ける
 *   timingHumanizeMs?: number, // アタック揺らぎ（ms、0〜100、既定 10）。ベース以外の音符の開始時刻を後ろに 0〜+この範囲でずらす
 * }} [options]
 * @returns {{ notes: Array, pedals: Array<{ time: number, duration: number }> }}
 */
export function applyPianoExpression(opNotes, sourceNotes, options = {}) {
  if (!Array.isArray(opNotes) || !opNotes.length) return { notes: opNotes ?? [], pedals: [] }
  if (options.enabled === false) return { notes: opNotes, pedals: [] }

  const beatSeconds =
    Number.isFinite(options.beatSeconds) && options.beatSeconds > 0 ? options.beatSeconds : 0.5
  const dynamic = PIANO_DYNAMICS.includes(options.dynamic) ? options.dynamic : DEFAULT_PIANO_DYNAMIC
  const pedalStyle = PEDAL_STYLES.includes(options.pedalStyle)
    ? options.pedalStyle
    : DEFAULT_PEDAL_STYLE
  // マスター音量はピアノ表現がオンの間も（自動強弱の結果に）掛ける
  const masterVolume = Number.isFinite(options.masterVolume)
    ? Math.min(1, Math.max(0, options.masterVolume))
    : 1
  // アタック揺らぎ（タイミングのヒューマナイズ、ms）
  const timingHumanizeMs = clampTimingHumanizeMs(options.timingHumanizeMs)
  // 強弱コントラスト（%）。0 なら piano-velocity の出力そのまま
  const contrast = clampPianoContrast(options.contrast)

  // piano-velocity の入力（拍単位）。ベース声部だけ role: 'bass' を明示し、
  // それ以外は同時発音の最高音を旋律とする推定に任せる。
  const pvNotes = opNotes.map((n, i) => {
    const note = {
      pitch: n.pitch,
      startBeat: n.time / beatSeconds,
      durationBeat: Math.max(0.02, n.duration / beatSeconds),
      velocity: 80,
    }
    if (sourceNotes?.[i]?.bass) note.role = 'bass'
    return note
  })

  // ベロシティ（1..127）→ 0..1 に変換し、マスター音量を掛ける
  // （ピアノ表現がオンの間は、ベース／その他の倍率は掛けない）
  const withVelocity = assignPianoVelocities(pvNotes, {
    dynamic,
    timeSignature: [4, 4],
    seed: 1,
    humanize: 2,
  })
  // 強弱コントラスト: 選んだ強弱（dynamic）の center を基準に、velocity の変化幅を
  // (1 + contrast/100) 倍する（マイナスで変化幅が小さく、プラスで大きく）。
  // 0 のときは piano-velocity の出力そのまま（従来と同じ）。
  let adjustedVelocities = withVelocity.map((n) => n.velocity)
  if (contrast !== 0) {
    const center = DYNAMIC_PRESETS[dynamic]?.center ?? DYNAMIC_PRESETS[DEFAULT_PIANO_DYNAMIC].center
    const factor = 1 + contrast / 100
    adjustedVelocities = withVelocity.map((n) => {
      const v = center + (Number(n.velocity) - center) * factor
      return Math.min(127, Math.max(1, Math.round(v)))
    })
  }
  const notes = opNotes.map((n, i) => {
    const velocity = (adjustedVelocities[i] / 127) * masterVolume
    return {
      ...n,
      velocity: Math.round(Math.min(1, Math.max(0.01, velocity)) * 100) / 100,
    }
  })

  // サスティンペダル: CC64 イベント列（on/off）を OpenPiano の pedals（秒）へ変換する。
  // ペダルは既定で付けない（options.pedal === true のときだけ生成する）
  let pedals = []
  if (options.pedal === true) {
    const { events } = assignSustainPedal(pvNotes, {
      tempoBpm: 60 / beatSeconds,
      style: pedalStyle,
      timeSignature: [4, 4],
    })
    let downBeat = null
    for (const ev of events) {
      if (ev.value > 0) {
        if (downBeat == null) downBeat = ev.beat
      } else if (downBeat != null) {
        const start = downBeat * beatSeconds
        const duration = (ev.beat - downBeat) * beatSeconds
        if (duration > 0.01 && start >= 0) {
          pedals.push({ time: round(start, 4), duration: round(duration, 4) })
        }
        downBeat = null
      }
    }
    // 念のため、最後に閉じられていない区間があれば最後の音符の終わり＋リリース時間で閉じる
    if (downBeat != null) {
      const lastEnd = opNotes.reduce((m, n) => Math.max(m, n.time + n.duration), 0)
      const releaseSeconds =
        { dry: 0.12, classical: 0.2, romantic: 0.35, wet: 0.5 }[pedalStyle] ?? 0.2
      const start = downBeat * beatSeconds
      const duration = Math.max(0.05, lastEnd + releaseSeconds - start)
      if (start >= 0) pedals.push({ time: round(start, 4), duration: round(duration, 4) })
    }
  }

  // アタックのヒューマナイズ: ベース以外の音符の開始時刻を、現在位置から後ろ（+方向）へ 0〜+timingHumanizeMs の範囲で
  // 決定的にずらす（後ろ方向のみ）。ベース音符は動かさない。
  // 和音の各音がわずかに後ろへずれることで OpenPiano の同時押し判定も緩和される。
  let outNotes = notes
  if (timingHumanizeMs > 0) {
    const random = createTimingRandom(TIMING_HUMANIZE_SEED)
    const range = timingHumanizeMs / 1000
    outNotes = notes.map((note, i) => {
      if (sourceNotes?.[i]?.bass) return note
      const shift = random() * range
      return { ...note, time: round(Math.max(0, note.time + shift), 4) }
    })
  }

  return { notes: outNotes, pedals }
}
