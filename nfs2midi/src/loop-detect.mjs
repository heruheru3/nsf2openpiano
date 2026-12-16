// NSF の曲が「イントロ + ループ本体」で繰り返す周期性を、APU 書き込みの列から検出する。
//
// 方法:
//   - 各 60Hz フレームの APU 書き込み（アドレス:値; の列）を 1 フレームのシグネチャとする。
//   - 末尾の検証区間で、非空フレームの 99.5% 以上が L フレーム前（±1 フレーム許容）と一致する
//     最小の L をループ周期とする。
//     ※ NSF プレイヤーのフレーム呼び出しはサンプル境界の影響で 1 フレーム揺らぐことがあるため許容する。
//   - 周期性が成り立つ限界まで 1 フレームずつ遡り、その位置をループ開始点（イントロ終端）とする。
import { parseNsf, renderNsf } from '@xromdev/nsf'

/** writes をフレームごとのシグネチャ文字列の配列にする */
export function buildFrameSignatures(writes, playHz, maxFrame) {
  const sigs = new Array(maxFrame).fill('')
  for (const w of writes) {
    const f = Math.round(w.time * playHz)
    if (f < 0 || f >= maxFrame) continue
    sigs[f] += w.address.toString(16) + ':' + w.value.toString(16) + ';'
  }
  return sigs
}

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

/** sigs[f]（非空）が sigs[f + offset] と ±tol フレーム以内のずれで一致するか */
function tolerantMatch(sigs, f, offset, tol) {
  const s = sigs[f]
  if (!s) return true // 書き込みのないフレームは何とも一致し得る（無音）
  for (let d = -tol; d <= tol; d++) {
    const j = f + offset + d
    if (j >= 0 && j < sigs.length && sigs[j] === s) return true
  }
  return false
}

/**
 * フレームシグネチャ列からループ周期と開始位置を検出する。
 * @param {string[]} sigs
 * @param {number} playHz
 * @param {{
 *   minPeriodFrames?: number,
 *   maxCheckFrames?: number,
 *   toleranceFrames?: number,
 *   minMatchRate?: number,
 * }} [options]
 */
export function detectLoopFromSignatures(sigs, playHz, options = {}) {
  const maxFrame = sigs.length
  if (maxFrame < 240) return emptyLoop()

  const minPeriodFrames = options.minPeriodFrames ?? 60 // 1 秒未満の周期は対象外
  const maxCheckFrames = options.maxCheckFrames ?? 3600 // 最大 60 秒分で検証
  const tol = options.toleranceFrames ?? 1
  const threshold = options.minMatchRate ?? 0.995

  const checkFrames = Math.min(maxCheckFrames, Math.floor(maxFrame * 0.4))
  if (checkFrames < 60) return emptyLoop()
  const tailStart = maxFrame - checkFrames
  const maxPeriod = maxFrame - checkFrames
  if (maxPeriod < minPeriodFrames) return emptyLoop()

  let totalNonEmpty = 0
  for (let f = tailStart; f < maxFrame; f++) if (sigs[f]) totalNonEmpty++
  if (totalNonEmpty < 10) return emptyLoop()
  const allowedMiss = Math.floor(totalNonEmpty * (1 - threshold))

  // 最小の周期 L を探す
  let periodFrames = null
  let matched = 0
  for (let L = minPeriodFrames; L <= maxPeriod; L++) {
    let miss = 0
    for (let f = tailStart; f < maxFrame; f++) {
      if (!sigs[f]) continue
      if (!tolerantMatch(sigs, f, -L, tol)) {
        miss++
        if (miss > allowedMiss) break
      }
    }
    if (miss <= allowedMiss) {
      periodFrames = L
      matched = totalNonEmpty - miss
      break
    }
  }
  if (periodFrames == null) return emptyLoop()

  // 周期性が成り立つ限界まで 1 フレームずつ遡る（イントロ終端を求める）
  let loopStartFrame = maxFrame - periodFrames
  while (loopStartFrame > 0) {
    const f = loopStartFrame - 1
    if (!sigs[f]) {
      loopStartFrame--
      continue
    }
    if (!tolerantMatch(sigs, f, periodFrames, tol)) break
    loopStartFrame--
  }

  return {
    found: true,
    periodFrames,
    loopStartFrame,
    periodSeconds: periodFrames / playHz,
    loopStartSeconds: loopStartFrame / playHz,
    matchRate: totalNonEmpty ? matched / totalNonEmpty : 0,
  }
}

/**
 * NSF ファイルを指定曲についてエミュレーションし、ループ周期を検出する。
 * 返り値の writes は抽出に再利用できる。
 * @param {Uint8Array} file
 * @param {{ song?: number, seconds?: number, sampleRate?: number, oversample?: number } & Record<string, unknown>} [options]
 */
export function detectNsfLoop(file, options = {}) {
  const info = parseNsf(file)
  const song = options.song ?? info.startSong
  const seconds = options.seconds ?? 120
  const playHz = info.playHz
  const maxFrame = Math.ceil(seconds * playHz)
  const { writes } = renderNsf(file, song, seconds, {
    sampleRate: options.sampleRate ?? 8000,
    oversample: options.oversample ?? 1,
  })
  const sigs = buildFrameSignatures(writes, playHz, maxFrame)
  const loop = detectLoopFromSignatures(sigs, playHz, options)
  return { info, song, seconds, playHz, maxFrame, writes, ...loop }
}
