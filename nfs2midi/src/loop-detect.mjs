// NSF の曲が「イントロ + ループ本体」で繰り返す周期性を、抽出した音符のオンセット列から検出する。
//
// 方式（NSFPlay のループ検出の考え方を音符イベント向けに調整）:
//   - 各フレームに開始する音符（チャンネル + 音程）の組を 1 グループとする。
//     NSFPlay は音声レジスタへの書き込みストリームを一定時間（DETECT_TIME、既定 30 秒）比較するが、
//     DQ2〜4 のように音量エンベロープを毎フレーム書き換えるドライバでは書き込み列が一致しにくく、
//     フレーム境界の丸め揺らぎやテンポの微小な揺らぎにも弱い。音符のオンセット列
//     （何の音がいつ鳴り始めたか）ならそれらの影響を受けにくい。
//   - 末尾 checkSeconds（既定 30 秒）の検証区間の N グループが M グループ前と一致する最小の M を探す。
//     一致率は minMatchRate（既定 0.98。ドライバによってまれに音符が欠けるため数%許容）以上。
//   - 周期 M が決まったら 1 グループずつ過去に遡り、周期性が成り立つ限界をループ開始とする。
//   - ループ長（フレーム）は周回の平均から求める（周期が数フレーム揺れるドライバ対策）。
import { parseNsf } from '@xromdev/nsf'
import { extractNsfNotes } from './extract.mjs'

/** ループ再生用に連結する周回数の既定値（N 周 + フェードアウト用の 1 周） */
export const LOOP_REPEATS = 3
/** OpenPiano の 1 回の play_music に送れる音符数の上限 */
export const MAX_LOOPED_NOTES = 20000

function emptyLoop() {
  return {
    found: false,
    periodFrames: null,
    loopStartFrame: null,
    periodSeconds: null,
    loopStartSeconds: null,
    matchRate: null,
  }
}

/**
 * 音符のオンセット列からループ周期とイントロ終端を検出する。
 *
 * @param {Array<{ch: string, midi: number, startFrame: number}>} notes 抽出済みの音符
 * @param {number} playHz フレームレート
 * @param {number} maxFrame 解析対象の最終フレーム
 * @param {{
 *   checkSeconds?: number,     // 検証区間の長さ（秒。NSFPlay の DETECT_TIME 相当。既定 30）
 *   minMatchRate?: number,     // 検証区間の一致率の下限（既定 0.98）
 *   minTailGroups?: number,    // 検証区間に必要な最小グループ数（既定 16）
 *   minPeriodSeconds?: number, // ループ周期の下限（秒。既定 1）
 *   minPeriodEvents?: number,  // 1 周期あたりの最小イベント数（既定 4）
 * }} [options]
 */
export function detectLoopFromNotes(notes, playHz, maxFrame, options = {}) {
  const checkSeconds = options.checkSeconds ?? 30
  const minMatchRate = options.minMatchRate ?? 0.98
  const minTailGroups = options.minTailGroups ?? 16
  const minPeriodSeconds = options.minPeriodSeconds ?? 1
  const minPeriodEvents = options.minPeriodEvents ?? 4

  // フレームごとのオンセットグループ（チャンネル + 音程の組をソートして文字列化）
  const byFrame = new Map()
  for (const n of notes) {
    let a = byFrame.get(n.startFrame)
    if (!a) byFrame.set(n.startFrame, (a = []))
    a.push(`${n.ch}:${n.midi}`)
  }
  const F = [...byFrame.keys()].sort((a, b) => a - b)
  const K = F.map((f) => byFrame.get(f).sort().join(','))
  const G = F.length
  if (G < minTailGroups * 2) return emptyLoop()

  // 検証区間: 曲の末尾 checkSeconds 秒に始まるグループ。
  // 曲がプローブ長より前に終わって無音になる場合も拾えるよう、末尾はプローブ末尾ではなく
  // 「最後の音符のフレーム」を基準にする（プローブ末尾の無音を無視する）。
  const lastFrame = Math.min(F[G - 1], maxFrame)
  const tailStartFrame = lastFrame - Math.round(checkSeconds * playHz)
  let T0 = 0
  while (T0 < G && F[T0] < tailStartFrame) T0++
  const N = G - T0
  if (N < minTailGroups) return emptyLoop()

  // 検証区間 N グループに対して許容できるミス数
  const allowedMiss = Math.floor(N * (1 - minMatchRate) + 1e-9)

  // 検証区間の N グループが M グループ前と一致する最小の M を探す
  let best = null
  for (let M = minPeriodEvents; M <= T0; M++) {
    let miss = 0
    let failed = false
    for (let k = 0; k < N; k++) {
      if (K[T0 + k - M] !== K[T0 + k]) {
        miss++
        if (miss > allowedMiss) {
          failed = true
          break
        }
      }
    }
    if (failed) continue
    if (F[T0] - F[T0 - M] < minPeriodSeconds * playHz) continue
    best = { M, miss, rate: (N - miss) / N }
    break
  }
  if (!best) return emptyLoop()

  const M = best.M
  // 1 グループずつ過去に遡り、周期性が成り立つ限界（ループ開始）を求める
  let iStart = T0 - M
  while (iStart - 1 >= 0 && K[iStart - 1] === K[iStart - 1 + M]) iStart--

  // ループ長は複数周の平均から求める（周期が数フレーム揺れるドライバ対策）
  const cycles = Math.max(1, Math.floor((T0 - iStart) / M))
  const periodFramesExact = (F[iStart + cycles * M] - F[iStart]) / cycles
  const loopStartFrame = F[iStart]
  return {
    found: true,
    periodFrames: Math.round(periodFramesExact),
    loopStartFrame,
    periodSeconds: periodFramesExact / playHz,
    loopStartSeconds: loopStartFrame / playHz,
    matchRate: best.rate,
    periodEvents: M,
    tailGroups: N,
    misses: best.miss,
    cycles,
  }
}

/**
 * NSF ファイルを指定曲についてエミュレーション・音符抽出し、ループ周期を検出する。
 * 既定では 120 秒 → 240 秒の順に試し、最初に検出できた結果を返す:
 *   - 周期が短い曲は 120 秒で速く検出できる
 *   - 周期 100 秒超の長いループは 240 秒で拾う（目安: プローブ秒 − 30 秒まで）
 *   - 240 秒までに曲が終わって無音になる曲は、120 秒の時点なら末尾に音符があるので検出できる
 * options.seconds を指定した場合はその長さだけで試す。
 *
 * @param {Uint8Array} file
 * @param {{ song?: number, seconds?: number, probeLengths?: number[] } & Record<string, unknown>} [options]
 */
export function detectNsfLoop(file, options = {}) {
  const info = parseNsf(file)
  const song = options.song ?? info.startSong
  const lengths =
    options.seconds != null
      ? [Number(options.seconds)]
      : Array.isArray(options.probeLengths) && options.probeLengths.length
        ? options.probeLengths
        : [120, 240]
  const playHz = info.playHz
  let result = null
  for (const seconds of lengths) {
    const maxFrame = Math.ceil(seconds * playHz)
    const extracted = extractNsfNotes(file, {
      song,
      seconds,
      removeDelay: options.removeDelay,
      removeDelayExpansion: options.removeDelayExpansion,
      removeDecayEcho: options.removeDecayEcho,
      removeTomSweeps: options.removeTomSweeps,
      mergeMicroNotes: options.mergeMicroNotes,
      splitReattacks: options.splitReattacks,
      splitRise: options.splitRise,
      riseSplitMode: options.riseSplitMode,
      stopOnSilenceFrames: options.stopOnSilenceFrames,
      delayOptions: options.delayOptions,
      skipTempo: true,
    })
    // 無音が続いて早期に打ち切った場合は、実際に観測した最後のフレームでループを探す
    const effectiveMaxFrame = Number.isFinite(extracted.frames) ? extracted.frames : maxFrame
    const loop = detectLoopFromNotes(extracted.notes, playHz, effectiveMaxFrame, options)
    result = { info, song, seconds, playHz, maxFrame: effectiveMaxFrame, ...loop, extracted }
    if (loop.found) return result
  }
  return result
}


/**
 * 音符の「イベント列（チャンネル:音程 を開始順に並べたもの）」からループを検出する（GBS 向け）。
 * detectLoopFromNotes はフレームごとのオンセットグループを完全一致で比べるため、
 * GB のドライバでループ周期がフレーム境界からずれて音符の開始フレームが ±1 揺れると
 * グループが分裂して一致しなくなる。イベント列なら開始フレームの揺れに影響されにくい。
 * 周期はイベント数 M で探し、フレーム長は一致したイベントの frame 差から求める。
 */
export function detectLoopFromEventSequence(notes, playHz, maxFrame, options = {}) {
  const checkSeconds = options.checkSeconds ?? 30
  const minMatchRate = options.minMatchRate ?? 0.98
  const minTailEvents = options.minTailEvents ?? 24
  const minPeriodSeconds = options.minPeriodSeconds ?? 1
  const minPeriodEvents = options.minPeriodEvents ?? 8

  const events = notes
    .map((n, i) => ({ frame: n.startFrame, key: `${n.ch}:${n.midi}`, i }))
    .sort((a, b) => a.frame - b.frame || a.i - b.i)
  const E = events.length
  if (E < minTailEvents * 2) return emptyLoop()
  const keys = events.map((e) => e.key)
  const frames = events.map((e) => e.frame)

  const lastFrame = Math.min(frames[E - 1], maxFrame)
  const tailStartFrame = lastFrame - Math.round(checkSeconds * playHz)
  let T0 = 0
  while (T0 < E && frames[T0] < tailStartFrame) T0++
  const N = E - T0
  if (N < minTailEvents) return emptyLoop()
  const allowedMiss = Math.floor(N * (1 - minMatchRate) + 1e-9)

  let best = null
  for (let M = minPeriodEvents; M <= T0; M++) {
    let miss = 0
    let failed = false
    for (let i = T0; i < E; i++) {
      if (keys[i] !== keys[i - M]) {
        miss++
        if (miss > allowedMiss) {
          failed = true
          break
        }
      }
    }
    if (failed) continue
    let sum = 0
    let cnt = 0
    for (let i = T0; i < E; i++) {
      if (keys[i] === keys[i - M]) {
        sum += frames[i] - frames[i - M]
        cnt++
      }
    }
    if (!cnt) continue
    const periodAvg = sum / cnt
    if (periodAvg < minPeriodSeconds * playHz) continue
    best = { M, miss, rate: (N - miss) / N }
    break
  }
  if (!best) return emptyLoop()

  const M = best.M
  let iStart = T0 - M
  while (iStart - 1 >= 0 && keys[iStart - 1] === keys[iStart - 1 + M]) iStart--
  const cycles = Math.max(1, Math.floor((T0 - iStart) / M))
  const periodFramesExact = (frames[iStart + cycles * M] - frames[iStart]) / cycles
  const loopStartFrame = frames[iStart]
  return {
    found: true,
    periodFrames: Math.round(periodFramesExact),
    loopStartFrame,
    periodSeconds: periodFramesExact / playHz,
    loopStartSeconds: loopStartFrame / playHz,
    matchRate: best.rate,
    periodEvents: M,
    tailGroups: N,
    misses: best.miss,
    cycles,
  }
}

/**
 * ループ検出の結果から「イントロ + ループ本体 × repeats 周」の連結譜面を組み立てる。
 * 送信前に連結しておくことで、OpenPiano 側ではシークなしでループのつなぎ目をそのまま弾ける。
 * 周回・イントロ境界で同じチャンネルの前の音符が次の音符と重なる場合は、次の音符の開始で終端をクリップする。
 *
 * @param {Array} notes extractNsfNotes の notes（トリム前。startFrame < loopStartFrame + periodFrames を使う）
 * @param {{ loopStartFrame: number, periodFrames: number }} loop
 * @param {{ repeats?: number, maxNotes?: number }} [options]
 */
export function buildLoopedNotes(notes, loop, options = {}) {
  const repeatsWanted = options.repeats ?? LOOP_REPEATS
  const maxNotes = options.maxNotes ?? MAX_LOOPED_NOTES
  const periodFrames = Math.round(loop.periodFrames)
  const loopStartFrame = loop.loopStartFrame
  const loopEndFrame = loopStartFrame + periodFrames

  const intro = notes.filter((n) => n.startFrame < loopStartFrame)
  const body = notes.filter((n) => n.startFrame >= loopStartFrame && n.startFrame < loopEndFrame)
  const base = { loopStartFrame, loopEndFrame, periodFrames, introCount: intro.length, loopCount: body.length }

  if (!body.length || periodFrames <= 0) {
    return { ...base, notes: notes.map((n) => ({ ...n })), repeats: 1, totalFrames: periodFrames }
  }
  // OpenPiano の音符数上限を超えないように周回数を調整する（最低 1 周）
  const repeats = Math.max(1, Math.min(repeatsWanted, Math.floor((maxNotes - intro.length) / body.length)))

  const out = []
  for (const n of intro) out.push({ ...n })
  for (let k = 0; k < repeats; k++) {
    const shift = k * periodFrames
    for (const n of body) out.push({ ...n, startFrame: n.startFrame + shift, endFrame: n.endFrame + shift })
  }

  // 同じチャンネルの次のノートオンで終端をクリップ（周回・イントロ境界の重なりを防ぐ）
  const byCh = new Map()
  for (const n of out) {
    let a = byCh.get(n.ch)
    if (!a) byCh.set(n.ch, (a = []))
    a.push(n)
  }
  for (const list of byCh.values()) {
    list.sort((a, b) => a.startFrame - b.startFrame)
    for (let i = 0; i < list.length - 1; i++) {
      if (list[i].endFrame > list[i + 1].startFrame) list[i].endFrame = list[i + 1].startFrame
    }
  }
  const filtered = out.filter((n) => n.endFrame > n.startFrame)
  filtered.sort((a, b) => a.startFrame - b.startFrame)

  return {
    ...base,
    notes: filtered,
    repeats,
    totalFrames: loopStartFrame + periodFrames * repeats,
  }
}
