// piano-velocity（vendor/piano-velocity）を使って、OpenPiano に送る音符へ
// フレーズに沿ったベロシティとサスティンペダルを自動で付ける。
//
//   - ベロシティ: assignPianoVelocities() がフレーズの山・拍・音高・音価・跳躍・反復などから
//     1..127 のベロシティを決める（元の velocity は計算に使わない）。
//     ユーザーの音量設定（ベース／その他の倍率・マスター音量）は、その結果に掛ける。
//   - サスティンペダル: assignSustainPedal() が全声部の音符から和声を推定し、CC64 イベント列を返す。
//     OpenPiano の play_music が受け取る pedals: [{ time, duration }]（秒）の区間へ変換する。
//   - 拍への変換にはテンポ推定の beatSeconds（4分音符の秒数）を使う。拍子は 4/4 固定。
import { assignPianoVelocities, assignSustainPedal } from '../vendor/piano-velocity/src/index.mjs'

export const PIANO_DYNAMICS = ['ppp', 'pp', 'p', 'mp', 'mf', 'f', 'ff', 'fff']
export const PEDAL_STYLES = ['dry', 'classical', 'romantic', 'wet']
export const DEFAULT_PIANO_DYNAMIC = 'mf'
export const DEFAULT_PEDAL_STYLE = 'classical'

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
 *   pedal?: boolean,         // サスティンペダルを付けるか（既定 true）
 *   pedalStyle?: string,     // dry | classical | romantic | wet（既定 classical）
 *   beatSeconds?: number,    // 4分音符の秒数（テンポ推定の値。既定 0.5 = 120 BPM）
 *   masterVolume?: number,   // マスター音量（0..1）
 *   bassVolume?: number,     // ベースの倍率（0..1）
 *   otherVolume?: number,    // ベース以外の倍率（0..1）
 * }} [options]
 * @returns {{ notes: Array, pedals: Array<{ time: number, duration: number }> }}
 */
export function applyPianoExpression(opNotes, sourceNotes, options = {}) {
  if (!Array.isArray(opNotes) || !opNotes.length) return { notes: opNotes ?? [], pedals: [] }
  if (options.enabled === false) return { notes: opNotes, pedals: [] }

  const beatSeconds =
    Number.isFinite(options.beatSeconds) && options.beatSeconds > 0 ? options.beatSeconds : 0.5
  const clamp01 = (v) => Math.min(1, Math.max(0, v))
  const fallbackVolume = Number.isFinite(options.volume) ? clamp01(options.volume) : 1
  const bassVolume = Number.isFinite(options.bassVolume)
    ? clamp01(options.bassVolume)
    : fallbackVolume
  const otherVolume = Number.isFinite(options.otherVolume)
    ? clamp01(options.otherVolume)
    : fallbackVolume
  const masterVolume = Number.isFinite(options.masterVolume) ? clamp01(options.masterVolume) : 1
  const dynamic = PIANO_DYNAMICS.includes(options.dynamic) ? options.dynamic : DEFAULT_PIANO_DYNAMIC
  const pedalStyle = PEDAL_STYLES.includes(options.pedalStyle)
    ? options.pedalStyle
    : DEFAULT_PEDAL_STYLE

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

  // ベロシティ（1..127）→ 0..1 に戻し、ユーザーの音量設定（ベース／その他・マスター）を掛ける
  const withVelocity = assignPianoVelocities(pvNotes, {
    dynamic,
    timeSignature: [4, 4],
    seed: 1,
    humanize: 2,
  })
  const notes = opNotes.map((n, i) => {
    const bass = !!sourceNotes?.[i]?.bass
    const volume = bass ? bassVolume : otherVolume
    const velocity = (withVelocity[i].velocity / 127) * volume * masterVolume
    return {
      ...n,
      velocity: Math.round(Math.min(1, Math.max(0.01, velocity)) * 100) / 100,
    }
  })

  // サスティンペダル: CC64 イベント列（on/off）を OpenPiano の pedals（秒）へ変換する
  let pedals = []
  if (options.pedal !== false) {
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

  return { notes, pedals }
}
