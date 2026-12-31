// GBS（ゲームボーイサウンド）ファイルの音源状態から、矩形波1・矩形波2・ウェーブの音符を抽出する。
//
// 方式は NSF（src/extract.mjs）と同じ「APU の実際の状態をフレーム末に観測する」方式。
//   - gbsplay（libgbs）を WebAssembly にビルドしたコア（src/gbs-core.mjs）でエミュレーションし、
//     1 フレーム（70224 サイクル = 59.7275Hz）ごとに 4ch の状態を取得する。
//   - 矩形波1・2: 発音中（running && DAC 有効 && 音量 > 0）、周期（div_tc）、実効レベル（0..15）
//   - ウェーブ: 発音中・周期・実効レベル（0/12/8/4 を 0..15 スケールとして扱う）。
//     波形 RAM が短いパターンを繰り返している場合は gbsplay の wave_scalefactor でオクターブ補正した周波数を使う。
//   - ノイズ（ch4）は NSF のノイズと同様に使わない。
//   - ノートオン・ノートオフの判定、後処理（下降スイープ除去・微小音符融合・ディレイ除去・ベース判定・テンポ推定）は
//     NSF と共通の関数（src/extract.mjs）を使う。
//   - 再トリガーは gbsplay の IO コールバックで NRx4（FF14 / FF19 / FF1E）の bit7 書き込みを検出して渡す。
import { readFileSync } from 'node:fs'
import { loadGbsCore } from './gbs-core.mjs'
import {
  detectNotesFromApu,
  finalizeDetectedNotes,
  estimateTuning,
  normalizeRiseSplitMode,
} from './extract.mjs'
import { detectLoopFromNotes, detectLoopFromEventSequence } from './loop-detect.mjs'

export const GBS_CPU_HZ = 4194304
export const GBS_FRAME_CYCLES = 70224
export const GBS_PLAY_HZ = GBS_CPU_HZ / GBS_FRAME_CYCLES

/** GBS のチャンネル定義（NSF の CHANNELS と同じ形） */
export const GBS_CHANNELS = [
  {
    id: 'pulse1',
    label: '矩形波1',
    kind: 'pulse',
    hand: 'right',
    retriggerAddrs: [0xff14],
  },
  {
    id: 'pulse2',
    label: '矩形波2',
    kind: 'pulse',
    hand: 'right',
    retriggerAddrs: [0xff19],
  },
  {
    id: 'wave',
    label: 'ウェーブ',
    kind: 'pulse',
    hand: 'left',
    retriggerAddrs: [0xff1e],
    fixedVelocity: 0.75,
  },
]

/** ヘッダの固定長文字列（NUL 終端、残りは空白埋め）を読む */
function readFixedString(buf, offset, length) {
  let end = offset
  const max = offset + length
  while (end < max && buf[end] !== 0) end++
  let s = ''
  for (let i = offset; i < end; i++) s += String.fromCharCode(buf[i])
  return s.trim()
}

/** GBS ヘッダを解析する（NSF の parseNsf の戻り値と互換の形にそろえる） */
export function parseGbsHeader(file) {
  const buf = file instanceof Uint8Array ? file : new Uint8Array(file)
  if (buf.length < 0x70) throw new Error('GBS ファイルが短すぎます。')
  if (String.fromCharCode(buf[0], buf[1], buf[2]) !== 'GBS') {
    throw new Error('GBS ヘッダではありません（先頭が "GBS" ではありません）。')
  }
  const version = buf[0x03]
  if (version !== 1) throw new Error(`未対応の GBS バージョンです: ${version}`)
  const songs = buf[0x04] || 1
  const startSong = Math.min(songs, Math.max(1, buf[0x05] || 1))
  const loadAddress = buf[0x06] | (buf[0x07] << 8)
  const initAddress = buf[0x08] | (buf[0x09] << 8)
  const playAddress = buf[0x0a] | (buf[0x0b] << 8)
  const stackPointer = buf[0x0c] | (buf[0x0d] << 8)
  return {
    format: 'gbs',
    version,
    songs,
    startSong,
    loadAddress,
    initAddress,
    playAddress,
    stackPointer,
    tma: buf[0x0e],
    tac: buf[0x0f],
    title: readFixedString(buf, 0x10, 32),
    artist: readFixedString(buf, 0x30, 32),
    copyright: readFixedString(buf, 0x50, 32),
    dataLength: Math.max(0, buf.length - 0x70),
    playHz: GBS_PLAY_HZ,
    region: 'Game Boy',
    expansion: [],
  }
}

/** GBS ヘッダをキャッシュ付きで読むための薄いラッパー（ファイルパスから） */
export function readGbsInfo(filePath) {
  const file = new Uint8Array(readFileSync(filePath))
  return { file, info: parseGbsHeader(file) }
}

const RAW_STATE_SIZE = 8

/** コアから読んだ double[4*8] を NSF と同じ状態オブジェクト形式に変換する */
function convertState(raw) {
  const out = {}
  for (let i = 0; i < GBS_CHANNELS.length; i++) {
    const ch = GBS_CHANNELS[i]
    const base = i * RAW_STATE_SIZE
    const audible = raw[base] > 0.5
    out[ch.id] = {
      audible,
      period: raw[base + 6] | 0,
      freq: audible ? raw[base + 2] : 0,
      level: raw[base + 1],
      retrigger: raw[base + 3] > 0.5,
    }
  }
  return out
}

/**
 * GBS を 1 フレームずつエミュレーションし、フレーム末の各チャンネル状態とトリガー書き込みを記録する。
 * 状態: { pulse1, pulse2, wave } の { audible, period, freq, level, retrigger }
 * initial を渡すと前回の続き（states の末尾の次のフレームから）エミュレーションを再開する。
 * 無音・CPU 停止で打ち切った場合は finished = true を返し、それ以上は進めない。
 */
function traceGbsFrames(file, song, maxFrame, stopOnSilenceFrames = 0, initial = null) {
  let core, states, writes, startFrame, lastFrame, silentRun, finished
  if (initial) {
    core = initial.core
    states = initial.states
    writes = initial.writes
    finished = initial.finished
    startFrame = finished ? states.length : states.length
    lastFrame = maxFrame
    silentRun = initial.silentRun ?? 0
  } else {
    core = loadGbsCore()
    const rc = core.open(file)
    if (rc !== 0) {
      throw new Error(`GBS ファイルを読み込めませんでした（エラーコード ${rc}）。`)
    }
    if (!core.init(song - 1)) {
      throw new Error(`曲番号 ${song} を初期化できませんでした（全 ${core.songCount()} 曲）。`)
    }
    states = []
    writes = []
    startFrame = 0
    lastFrame = maxFrame
    silentRun = 0
    finished = false
  }
  if (!finished) {
    for (let f = startFrame; f <= maxFrame; f++) {
      const ok = core.advance((f + 1) * GBS_FRAME_CYCLES)
      const st = convertState(core.readState())
      states[f] = st
      for (const ch of GBS_CHANNELS) {
        if (st[ch.id].retrigger) {
          writes.push({ time: f / GBS_PLAY_HZ, address: ch.retriggerAddrs[0] })
        }
      }
      if (!ok) {
        finished = true
        lastFrame = f
        break
      }
      if (stopOnSilenceFrames > 0) {
        const anyAudible = GBS_CHANNELS.some((ch) => st[ch.id].audible)
        if (anyAudible) {
          silentRun = 0
        } else if (++silentRun >= stopOnSilenceFrames) {
          finished = true
          lastFrame = f
          break
        }
      }
    }
    if (lastFrame < maxFrame) states.length = lastFrame + 1
  }
  return { core, states, writes, lastFrame: states.length - 1, silentRun, finished }
}

function validateGbsSong(info, song) {
  if (!Number.isInteger(song) || song < 1 || song > 255) {
    throw new Error(`曲番号は 1〜255 の整数で指定してください（指定値: ${song}）`)
  }
  if (song > info.songs) {
    throw new Error(`曲番号 ${song} は範囲外です（この GBS は全 ${info.songs} 曲）。`)
  }
}

/** 記録済みのフレーム状態から音符検出・後処理・左右の手の割り当てを行う */
function finalizeGbsExtraction(info, song, seconds, states, writes, options) {
  const playHz = GBS_PLAY_HZ
  const channels = GBS_CHANNELS
  const frames = states.length - 1
  const dropped = { pitchOutOfRange: 0, tooShort: 0 }
  const tuning = estimateTuning(states, frames, channels)
  const splitReattacks = options.splitReattacks !== false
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

  // ベース判定に従って左手／右手を割り当てる:
  // ベースに判定されたチャンネルを左手、それ以外を右手。ベースなしならウェーブを左手、矩形波を右手
  const bassChannel = finalized.bass?.channel ?? null
  for (const n of finalized.notes) {
    if (bassChannel) n.hand = n.ch === bassChannel ? 'left' : 'right'
    else n.hand = n.ch === 'wave' ? 'left' : 'right'
  }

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
 * GBS ファイルから音符を抽出する（NSF の extractNsfNotes と同じ戻り値形式）。
 * 曲番号 song は 1 始まり。
 */
export function extractGbsNotes(file, options = {}) {
  const info = parseGbsHeader(file)
  const song = options.song ?? info.startSong
  validateGbsSong(info, song)
  const seconds = options.seconds ?? 30
  const maxFrame = Math.ceil(seconds * GBS_PLAY_HZ)
  const stopOnSilenceFrames = Number.isFinite(options.stopOnSilenceFrames)
    ? Math.max(0, Math.round(options.stopOnSilenceFrames))
    : 0
  const trace = traceGbsFrames(file, song, maxFrame, stopOnSilenceFrames)
  return finalizeGbsExtraction(info, song, seconds, trace.states, trace.writes, options)
}

/** GBS のループ検出（NSF の detectNsfLoop と同様にプローブ長を段階的に試す） */
export function detectGbsLoop(file, options = {}) {
  const info = parseGbsHeader(file)
  const song = options.song ?? info.startSong
  validateGbsSong(info, song)
  const lengths =
    options.seconds != null
      ? [Number(options.seconds)]
      : Array.isArray(options.probeLengths) && options.probeLengths.length
        ? options.probeLengths
        : [120, 240]
  const playHz = info.playHz
  const stopOnSilenceFrames = Number.isFinite(options.stopOnSilenceFrames)
    ? Math.max(0, Math.round(options.stopOnSilenceFrames))
    : 0
  const extractOptions = {
    removeDelay: options.removeDelay,
    removeDelayExpansion: options.removeDelayExpansion,
    removeDecayEcho: options.removeDecayEcho,
    removeTomSweeps: options.removeTomSweeps,
    mergeMicroNotes: options.mergeMicroNotes,
    splitReattacks: options.splitReattacks,
    splitRise: options.splitRise,
    riseSplitMode: options.riseSplitMode,
    delayOptions: options.delayOptions,
    // ループ検出にテンポは不要（fallback の演奏用抽出で改めて計算する）
    skipTempo: true,
  }
  let trace = null
  let result = null
  for (const seconds of lengths) {
    const maxFrame = Math.ceil(seconds * playHz)
    // 前のプローブの続きからエミュレーションを再開する（120 秒 → 240 秒のとき先頭 120 秒を二重に回さない）
    trace = traceGbsFrames(file, song, maxFrame, stopOnSilenceFrames, trace)
    const extracted = finalizeGbsExtraction(info, song, seconds, trace.states, trace.writes, extractOptions)
    const effectiveMaxFrame = Number.isFinite(extracted.frames) ? extracted.frames : maxFrame
    // まず NSF と同じフレームグループ比較で探し、見つからなければイベント列比較で探す
    let loop = detectLoopFromNotes(extracted.notes, playHz, effectiveMaxFrame, options)
    if (!loop.found) {
      loop = detectLoopFromEventSequence(extracted.notes, playHz, effectiveMaxFrame, options)
    }
    result = { info, song, seconds, playHz, maxFrame: effectiveMaxFrame, ...loop, extracted }
    if (loop.found) return result
    // 曲が無音・停止で終わっている場合は、これ以上プローブを延ばしても同じなので打ち切る
    if (trace.finished) break
  }
  return result
}
