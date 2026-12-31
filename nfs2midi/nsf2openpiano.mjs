#!/usr/bin/env node
// NSF / GBS → OpenPiano 中間アプリ
// NSF（NES 音楽）の矩形波1・矩形波2・三角波、GBS（ゲームボーイ音楽）の矩形波1・矩形波2・ウェーブを抽出し、
// MCP 経由で OpenPiano に送って再生する。
//
// --loop を付けると、曲のループ周期を自動検出して、MCP 接続を維持したまま流しっぱなし再生する。
//
// 使い方:
//   node nsf2openpiano.mjs [NSF/GBSファイル] [オプション]
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseCliArgs, resolveNsfPath } from './src/lib/args.mjs'
import {
  extractNsfNotes,
  toOpenPianoNotes,
  recalculateStats,
  dropExtremeLowNotes,
  DEFAULT_RISE_SPLIT_MODE,
  normalizeRiseSplitMode,
} from './src/extract.mjs'
import { detectNsfLoop, buildLoopedNotes, LOOP_REPEATS } from './src/loop-detect.mjs'
import { parseGbsHeader, extractGbsNotes, detectGbsLoop } from './src/gbs-extract.mjs'
import { parseNsf } from '@xromdev/nsf'
import {
  applyPianoExpression,
  PIANO_DYNAMICS,
  PEDAL_STYLES,
  DEFAULT_PIANO_DYNAMIC,
  DEFAULT_PIANO_CONTRAST,
  clampPianoContrast,
  DEFAULT_PEDAL_STYLE,
  DEFAULT_TIMING_HUMANIZE_MS,
  clampTimingHumanizeMs,
  clampKeyTranspose,
  transposeOpenPianoNotes,
} from './src/piano-expression.mjs'
import { connectOpenPiano, DEFAULT_OPENPIANO_DIR } from './src/openpiano-mcp.mjs'

const BOOLEAN_KEYS = [
  'no-autoplay',
  'dry-run',
  'help',
  'list',
  'loop',
  'no-piano-expression',
  'pedal',
  'no-pedal',
  'no-remove-delay',
  'no-remove-delay-expansion',
  'no-remove-decay-echo',
  'no-remove-tom-sweeps',
  'no-merge-micro-notes',
  'no-split-reattacks',
  'no-rise-split',
  'npx-openpiano',
]
const opts = parseCliArgs(process.argv.slice(2), BOOLEAN_KEYS)

if (opts.help) {
  printHelp()
  process.exit(0)
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
let stopping = false
process.on('SIGINT', () => {
  stopping = true
})
process.on('SIGTERM', () => {
  stopping = true
})

// ---- 1. NSF を読み込んで音符を抽出 ----
let nsfPath
try {
  nsfPath = resolveNsfPath(opts)
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}
const file = new Uint8Array(readFileSync(nsfPath))
// 拡張子でフォーマットを判定する（NSF / GBS。将来 GBS 以外も増やす場合はここに追加）
const isGbs = nsfPath.toLowerCase().endsWith('.gbs')
const formatApi = isGbs
  ? { id: 'gbs', label: 'GBS', parseFile: parseGbsHeader, extract: extractGbsNotes, detectLoop: detectGbsLoop }
  : { id: 'nsf', label: 'NSF', parseFile: parseNsf, extract: extractNsfNotes, detectLoop: detectNsfLoop }
const song = opts.song != null ? Number(opts.song) : undefined
const seconds = opts.seconds != null ? Number(opts.seconds) : 30
const loopMode = Boolean(opts.loop)
// ループ検出のプローブ長。--probe 指定時はその長さのみ、未指定時は 120 秒 → 240 秒の順に試す
const probeLengths = opts.probe != null ? [Number(opts.probe)] : [120, 240]
// --loop 時に連結する周回数（1〜20。既定 3 周 + フェードアウト用の余分）
const loopRepeats =
  opts['loop-repeats'] != null
    ? Math.max(1, Math.min(20, Math.round(Number(opts['loop-repeats'])) || LOOP_REPEATS))
    : LOOP_REPEATS
// エクスポート音量（velocity に掛ける倍率）。既定はベース・その他とも 50%（音割れ対策）
const clamp01 = (v, fallback = 0.5) =>
  Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback
const legacyVolume = opts.volume != null ? clamp01(Number(opts.volume)) : null
const bassVolume =
  opts['bass-volume'] != null ? clamp01(Number(opts['bass-volume'])) : (legacyVolume ?? 0.5)
const otherVolume =
  opts['other-volume'] != null ? clamp01(Number(opts['other-volume'])) : (legacyVolume ?? 0.5)
// マスター音量（0..1）。ベース／その他のバランスを保ったまま全体に掛ける。既定 100%
const masterVolume =
  opts['master-volume'] != null ? clamp01(Number(opts['master-volume']), 1) : 1
// 音の長さ倍率（duration に掛ける倍率。10〜200%）。既定は 65%
const rawDurationScale = opts['duration-scale'] != null ? Number(opts['duration-scale']) : 0.65
const durationScale = Number.isFinite(rawDurationScale)
  ? Math.min(2, Math.max(0.1, rawDurationScale))
  : 0.65
// レガートカット対象外のしきい値（4分音符 = 1 とした拍。既定 0.75 = 付点八分音符相当）
const rawThreshold = opts['length-threshold'] != null ? Number(opts['length-threshold']) : 0.75
const lengthThreshold = Number.isFinite(rawThreshold)
  ? Math.min(4, Math.max(0.5, rawThreshold))
  : 0.75
// ピアノ表現（piano-velocity による自動強弱・サスティンペダル）。既定は有効（強弱 mf / ペダルなし）。
// ペダルは --pedal を付けたときだけ付ける（--no-pedal は --pedal より優先・互換用）
const pianoExpression = !opts['no-piano-expression']
const pianoDynamic =
  typeof opts['piano-dynamic'] === 'string' && PIANO_DYNAMICS.includes(opts['piano-dynamic'])
    ? opts['piano-dynamic']
    : DEFAULT_PIANO_DYNAMIC
// 強弱コントラスト（%、-30..+30）。選んだ強弱（dynamic）を基準に変化幅を (1 + contrast/100) 倍する（0 = 標準）
const pianoContrast =
  opts['piano-contrast'] != null
    ? clampPianoContrast(opts['piano-contrast'])
    : DEFAULT_PIANO_CONTRAST
const sustainPedal = Boolean(opts.pedal) && !opts['no-pedal']
const pedalStyle =
  typeof opts['pedal-style'] === 'string' && PEDAL_STYLES.includes(opts['pedal-style'])
    ? opts['pedal-style']
    : DEFAULT_PEDAL_STYLE
  // アタック揺らぎ（ヒューマナイズ、ms 0..100）。ベース以外の音符の開始時刻を、現在位置から後ろへ 0〜+この範囲でずらす
const timingHumanizeMs =
  opts['timing-humanize'] != null
    ? clampTimingHumanizeMs(opts['timing-humanize'])
    : DEFAULT_TIMING_HUMANIZE_MS
// 2chのディレイ（同じ旋律を遅らせて重ねるエコー）音符を除去するか。既定は除去する
const removeDelay = !opts['no-remove-delay']
// 拡張音源が関わる2chディレイ（拡張同士・拡張とPSGの間）も除去するか。既定は除去する
const removeDelayExpansion = !opts['no-remove-delay-expansion']
// 同一チャンネル内の減衰ディレイ（同じ音をより小さい音量で弾き直す音符）を除去するか。既定は除去する
const removeDecayEcho = !opts['no-remove-decay-echo']
// 矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音）を除去するか。既定は除去する
const removeTomSweeps = !opts['no-remove-tom-sweeps']
// 微小な同音ノート（前後どちらか 5 フレーム以下の levelJump 同音継続）を 1 音に融合するか。既定は融合する
const mergeMicroNotes = !opts['no-merge-micro-notes']
// 同音の再アタック（再トリガー書き込み・音量上昇など。例: Zelda の同音連打）を別の音符に分割するか。既定は分割する
const splitReattacks = !opts['no-split-reattacks']
// 音量の段階上昇（複数フレームかけての上げ直し。例: Final Fantasy 1 のスウェル）による同音分割。既定は有効・方式 C
const splitRise = !opts['no-rise-split']
const riseSplitMode =
  opts['rise-split-mode'] != null ? normalizeRiseSplitMode(opts['rise-split-mode']) : DEFAULT_RISE_SPLIT_MODE
// キーの上下（半音、-12〜12。0 = 原調）。送信直前に全音符の pitch を一律シフトする
const keyTranspose = opts.key != null ? clampKeyTranspose(opts.key) : 0

if (opts.list) {
  const info = formatApi.parseFile(file)
  console.log(`${formatApi.label}: ${info.title} / ${info.artist}（全 ${info.songs} 曲、開始曲 ${info.startSong}）`)
  for (let s = 1; s <= info.songs; s++) console.log(`  song ${s}`)
  process.exit(0)
}

let extracted
let opNotes
/** 検出したループ情報（--loop で見つかった場合のみ） */
let loop = null
/** ピアノ表現（piano-velocity）が生成したサスティンペダル区間 */
let pedals = []

/** OpenPiano 形式の音符にピアノ表現（自動強弱・サスティンペダル）を付ける */
function finalizeNotes(notesForOpenPiano, sourceNotes, tempo) {
  // 極端に低い音（ピアノで意味のある音にならない）は送信しない
  const low = dropExtremeLowNotes(notesForOpenPiano, sourceNotes)
  notesForOpenPiano = low.opNotes
  sourceNotes = low.sourceNotes
  // ピアノ表現がオンのときは piano-velocity の強弱（1..127→0..1）にマスター音量を掛ける。
  // ベース／その他の音量（bassVolume / otherVolume）はオフのときだけ有効
  const expr = applyPianoExpression(notesForOpenPiano, sourceNotes, {
    enabled: pianoExpression,
    dynamic: pianoDynamic,
    contrast: pianoContrast,
    pedal: sustainPedal,
    pedalStyle,
    beatSeconds: tempo?.beatSeconds ?? 0.5,
    masterVolume,
    timingHumanizeMs,
  })
  pedals = expr.pedals
  // キーの上下は強弱・ペダルを元のキーで計算した後に pitch だけをシフトする
  return transposeOpenPianoNotes(expr.notes, keyTranspose)
}

if (loopMode) {
  console.log(
    `ループ検出中（${opts.probe != null ? `${probeLengths[0]} 秒` : '120〜240 秒'}エミュレーション）...`,
  )
  let probe
  try {
    probe = formatApi.detectLoop(file, {
      song,
      probeLengths,
      removeDelay,
      removeDelayExpansion,
      removeDecayEcho,
      removeTomSweeps,
      mergeMicroNotes,
      splitReattacks,
      splitRise,
      riseSplitMode,
    })
  } catch (err) {
    console.error(`${formatApi.label} の解析に失敗しました:`, err instanceof Error ? err.message : err)
    process.exit(1)
  }
  if (probe.found) {
    const loopStartFrame = probe.loopStartFrame
    const loopEndFrame = probe.loopStartFrame + probe.periodFrames
    const endSeconds = Math.min(probe.seconds, (loopEndFrame + 1) / probe.playHz)
    // 検出したループに合わせて、イントロ + ループ 1 周分の音符を取り出す
    const raw = formatApi.extract(file, {
      song: probe.song,
      seconds: endSeconds,
      removeDelay,
      removeDelayExpansion,
      removeDecayEcho,
      removeTomSweeps,
      mergeMicroNotes,
      splitReattacks,
      splitRise,
      riseSplitMode,
    })
    // 送信前に「イントロ + ループ本体 × loopRepeats 周」を連結しておく
    // （OpenPiano 側ではシークなしで、つなぎ目もそのまま弾ける）
    const looped = buildLoopedNotes(
      raw.notes,
      { loopStartFrame, periodFrames: probe.periodFrames },
      { repeats: loopRepeats, maxNotes: 20000 },
    )
    const firstFrame = raw.notes.length ? raw.notes[0].startFrame : 0
    loop = {
      periodSeconds: probe.periodFrames / probe.playHz,
      loopStartSeconds: Math.max(0, (loopStartFrame - firstFrame) / probe.playHz),
      loopEndSeconds: (loopEndFrame - firstFrame) / probe.playHz,
      periodFrames: probe.periodFrames,
      loopStartFrame,
      matchRate: probe.matchRate,
      repeats: looped.repeats,
      introNotes: looped.introCount,
      loopNotes: looped.loopCount,
    }
    extracted = {
      ...raw,
      notes: looped.notes,
      stats: recalculateStats(looped.notes, raw.stats, raw.playHz),
    }
    opNotes = finalizeNotes(
      toOpenPianoNotes(looped.notes, raw.playHz, {
        masterVolume,
        bassVolume,
        otherVolume,
        durationScale,
        lengthThreshold,
        beatSeconds: raw.tempo?.beatSeconds,
      }),
      looped.notes,
      raw.tempo,
    )
  } else {
    console.log('ループを検出できませんでした。先頭から曲末まで再生し、終わったら最初から繰り返します。')
    extracted = formatApi.extract(file, {
      song,
      seconds,
      removeDelay,
      removeDelayExpansion,
      removeDecayEcho,
      removeTomSweeps,
      mergeMicroNotes,
      splitReattacks,
      splitRise,
      riseSplitMode,
    })
    opNotes = finalizeNotes(
      toOpenPianoNotes(extracted.notes, extracted.playHz, {
        masterVolume,
        bassVolume,
        otherVolume,
        durationScale,
        lengthThreshold,
        beatSeconds: extracted.tempo?.beatSeconds,
      }),
      extracted.notes,
      extracted.tempo,
    )
  }
} else {
  try {
    extracted = formatApi.extract(file, {
      song,
      seconds,
      removeDelay,
      removeDelayExpansion,
      removeDecayEcho,
      removeTomSweeps,
      mergeMicroNotes,
      splitReattacks,
      splitRise,
      riseSplitMode,
    })
  } catch (err) {
    console.error(`${formatApi.label} の抽出に失敗しました:`, err instanceof Error ? err.message : err)
    process.exit(1)
  }
  opNotes = finalizeNotes(
    toOpenPianoNotes(extracted.notes, extracted.playHz, {
      masterVolume,
      bassVolume,
      otherVolume,
      durationScale,
      lengthThreshold,
      beatSeconds: extracted.tempo?.beatSeconds,
    }),
    extracted.notes,
    extracted.tempo,
  )
}

const { info, playHz, stats } = extracted

console.log(`${formatApi.label}: ${nsfPath}`)
console.log(`曲: ${info.title} / ${info.artist} / song ${extracted.song}（全 ${info.songs} 曲）`)
console.log(
  `テンポ: ${extracted.tempo?.bpm != null ? `${extracted.tempo.bpm} BPM（4分音符 ${extracted.tempo.beatSeconds}s）` : '不明'}` +
    ` / ベース: ${extracted.bass?.channel ? `${extracted.bass.label}（G3 以下の音 ${Math.round((extracted.bass.lowRatio ?? 0) * 100)}%）` : 'なし'}`,
)
console.log(
  `音量: マスター ${Math.round(masterVolume * 100)}% / ベース ${Math.round(bassVolume * 100)}% / その他 ${Math.round(otherVolume * 100)}%  /  音の長さ倍率: ${Math.round(durationScale * 100)}%（しきい値 ${lengthThreshold}拍 以上は対象外）`,
)
console.log(
  `キー: ${keyTranspose === 0 ? '原調（0 半音）' : `${keyTranspose > 0 ? '+' : ''}${keyTranspose} 半音（送信音符の音高を一律シフト）`}`,
)
if (pianoExpression) {
  console.log(
    `ピアノ表現: 有効（強弱 ${pianoDynamic} / コントラスト ${pianoContrast > 0 ? '+' : ''}${pianoContrast}% / サスティンペダル ${sustainPedal ? `${pedalStyle}（${pedals.length} 区間）` : 'なし'} / アタック揺らぎ +0〜${timingHumanizeMs}ms）  ※強弱はピアノ表現、全体音量はマスター音量を使用（ベース／その他の倍率は使用しません）`,
  )
} else {
  console.log(`ピアノ表現: 無効（${formatApi.label} の音量と上の音量倍率を使用）`)
}
if (loop) {
  console.log(
    `ループ: 周期 ${loop.periodSeconds.toFixed(3)}s / イントロ ${loop.loopStartSeconds.toFixed(3)}s` +
      `（一致率 ${(loop.matchRate * 100).toFixed(1)}%）`,
  )
  console.log(
    `連結: イントロ ${loop.introNotes} 音 + ループ ${loop.loopNotes} 音 × ${loop.repeats} 周 = ${stats.totalNotes} 音（送信前に連結済み）`,
  )
}
const channelBreakdown = Object.values(stats.perChannel)
  .map((s) => `${s.label} ${s.notes}`)
  .join(' / ')
const extractPrefix = loop
  ? `抽出: ${extracted.seconds.toFixed(2)}s（1 周分） → 連結後 ${stats.totalNotes} 音`
  : `抽出: ${extracted.seconds.toFixed(2)}s  →  ${stats.totalNotes} 音`
console.log(
  `${extractPrefix}  ` +
    `（${channelBreakdown}）  ` +
    `長さ約 ${Math.round((stats.musicEndSeconds - stats.firstNoteSeconds) * 10) / 10}s`,
)
for (const [id, s] of Object.entries(stats.perChannel)) {
  if (!s.notes) continue
  console.log(`  ${s.label}: ${s.notes} 音（${s.minMidiName}〜${s.maxMidiName}）`)
}
if (extracted.tuning && extracted.tuning.largeOffset) {
  const t = extracted.tuning
  console.log(
    `チューニング: A4 = ${t.a4Hz} Hz（${t.cents >= 0 ? '+' : ''}${t.cents} セント）— マスターピッチがずれているため、音符内で最も長く続いた音程で音名を補正`,
  )
}
console.log(
  `同音再アタックの分割: ${extracted.splitReattacks === false ? '無効（同音の再トリガー・単発の音量上昇では分割しない）' : '有効（ゼルダ等の同音連打を別の音符に分割）'}`,
)
if (extracted.tomSweeps) {
  const ts = extracted.tomSweeps
  console.log(
    `下降スイープの除去  : ${!ts.enabled ? '無効（タム等の下降スイープも音符として残す）' : ts.removedNotes ? `${ts.removedNotes} 音を除去（${ts.removedRuns} 列の下降スイープ）` : '有効（対象なし）'}`,
  )
}
console.log(
  `音量上昇の同音分割  : ${splitRise ? `有効（方式 ${riseSplitMode}: ${riseSplitMode === 'A' ? '+2 以上の上昇を含む' : riseSplitMode === 'B' ? 'A かつ 4 フレーム以内に +6 到達' : 'A かつ 3 フレーム以内に +6 到達'}）` : '無効（段階的な音量上昇では分割しない）'}`,
)
if (extracted.microMerge) {
  const mm = extracted.microMerge
  if (!mm.enabled) {
    console.log('微小音符の融合: 無効（微小な同音ノートもそのまま演奏）')
  } else if (!mm.mergedNotes) {
    console.log(`微小音符の融合: 有効（対象なし、前後どちらか ${mm.maxFrames} フレーム以下の同音）`)
  } else {
    console.log(
      `微小音符の融合: ${mm.mergedNotes} 音を前の同音に融合（前後どちらか ${mm.maxFrames} フレーム以下の同音継続）`,
    )
  }
}
if (extracted.delay) {
  const dl = extracted.delay
  if (!dl.enabled) {
    console.log('ディレイ除去: 無効（2chの遅延重複もそのまま演奏）')
  } else if (!dl.removedNotes) {
    console.log(`ディレイ除去: 有効${removeDelayExpansion ? '' : '（拡張音源は対象外）'}（ディレイ音符なし）`)
  } else {
    const labelOf = (id) => stats.perChannel[id]?.label ?? id
    const groups = new Map()
    for (const s of dl.segments) {
      const key = `${s.source}->${s.target}:${s.delayFrames}`
      const g = groups.get(key)
      if (g) {
        g.notes += s.notes
        g.segments++
      } else {
        groups.set(key, { ...s, segments: 1 })
      }
    }
    const parts = [...groups.values()].map(
      (g) =>
        `${labelOf(g.source)} → ${labelOf(g.target)}（遅延 ${g.delayFrames}f = ${g.delaySeconds != null ? `${g.delaySeconds.toFixed(3)}s` : '?'}、${g.notes} 音・${g.segments} 区間）`,
    )
    console.log(
      `ディレイ除去: 有効${removeDelayExpansion ? '' : '（拡張音源は対象外）'} — ${parts.join(' / ')} の遅延音符を除去（検出 ${dl.detectedNotes} 音 → ${dl.detectedNotes - dl.removedNotes} 音）`,
    )
  }
}
if (extracted.decayEcho) {
  const de = extracted.decayEcho
  if (!de.enabled) {
    console.log('減衰ディレイ除去: 無効（同一チャンネル内の弱い弾き直しもそのまま演奏）')
  } else if (!de.removedNotes) {
    console.log('減衰ディレイ除去: 有効（対象なし）')
  } else {
    const labelOf = (id) => stats.perChannel[id]?.label ?? id
    const groups = new Map()
    for (const e of de.entries) {
      const key = `${e.ch}:${e.delayFrames}`
      groups.set(key, (groups.get(key) ?? 0) + 1)
    }
    const parts = [...groups.entries()].map(([k, n]) => {
      const i = k.lastIndexOf(':')
      return `${labelOf(k.slice(0, i))}（遅延 ${k.slice(i + 1)}f、${n} 音）`
    })
    console.log(
      `減衰ディレイ除去: 有効 — 同一チャンネル内の弱い弾き直し ${de.removedNotes} 音を除去（${de.mergedNotes} 音は元の音符へ連結。${parts.join(' / ')}）`,
    )
  }
}

if (!opNotes.length) {
  console.error(
    'この曲には演奏できる音符がありません（効果音トラックの可能性があります）。',
  )
  process.exit(1)
}
if (opNotes.length > 20000) {
  console.error(
    `音符が多すぎます（${opNotes.length} 音、OpenPiano の上限は 20,000 音）。--seconds を短くしてください。`,
  )
  process.exit(1)
}

if (opts.json) {
  const outPath = resolve(String(opts.json))
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        format: formatApi.id,
        source: nsfPath,
        title: info.title,
        artist: info.artist,
        copyright: info.copyright,
        song: extracted.song,
        seconds: extracted.seconds,
        playHz,
        loop,
        keyTranspose,
        timingHumanizeMs,
        delay: extracted.delay,
        decayEcho: extracted.decayEcho,
        tuning: extracted.tuning,
        stats,
        notes: extracted.notes,
        openpianoNotes: opNotes,
        pedals,
      },
      null,
      2,
    ),
  )
  console.log(`JSON を保存しました: ${outPath}`)
}

if (opts['dry-run']) {
  console.log('--dry-run のため MCP には接続しません。')
  process.exit(0)
}

// ---- 2. OpenPiano の MCP サーバーに接続 ----
const title = typeof opts.title === 'string' ? opts.title : `${info.title} - Song ${extracted.song}`
const autoplay = !opts['no-autoplay']

let mcp
try {
  console.log('\nOpenPiano MCP サーバーに接続中...')
  // stdio は既定で npx -y openpiano（clone 不要）。--openpiano DIR を指定した場合だけリポジトリ起動にする
  const useNpxOpenPiano = opts['npx-openpiano'] === true || typeof opts.openpiano !== 'string'
  mcp = await connectOpenPiano({
    launch: useNpxOpenPiano ? 'npx' : 'repo',
    openpianoDir: typeof opts.openpiano === 'string' ? opts.openpiano : undefined,
    httpUrl: typeof opts.http === 'string' ? opts.http : undefined,
    port: typeof opts.port === 'string' ? opts.port : undefined,
  })
  console.log(
    `接続モード: ${
      mcp.mode === 'stdio'
        ? useNpxOpenPiano
          ? 'stdio（npx -y openpiano）'
          : `stdio（${typeof opts.openpiano === 'string' ? opts.openpiano : DEFAULT_OPENPIANO_DIR}）`
        : `http（${opts.http}）`
    }`,
  )
} catch (err) {
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
}

try {
  // ---- 3. ブラウザタブの接続を待つ ----
  const waitSeconds = opts.wait != null ? Number(opts.wait) : 8
  const deadline = Date.now() + waitSeconds * 1000
  let state
  for (;;) {
    try {
      state = await mcp.callTool('get_player_state', {})
    } catch (err) {
      state = { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
    if (state.ok !== false && state.connected !== false) break
    if (Date.now() >= deadline) break
    await sleep(400)
  }

  if (state.ok === false) {
    console.error('プレイヤー状態の取得に失敗しました:', state.error ?? JSON.stringify(state))
    process.exitCode = 1
  } else if (state.connected === false) {
    console.error('\nOpenPiano のブラウザタブがまだ接続されていません。')
    if (state.hint) console.error('  ' + state.hint)
    console.error('  OpenPiano の Web ページ（例: http://127.0.0.1:5173/）をブラウザで開くと、')
    console.error(`  自動的にブリッジ ${state.bridge_url ?? 'ws://127.0.0.1:4177/ws'} に接続します。`)
    process.exitCode = 1
  } else {
    // ---- 4. play_music でスコアを送信して再生 ----
    console.log(`\nplay_music を送信中: 「${title}」 ${opNotes.length} 音 ...`)
    const playInput = { title, notes: opNotes, autoplay }
    // サスティンペダル（piano-velocity が生成した区間）は OpenPiano の pedals として渡す
    if (pedals.length) playInput.pedals = pedals
    const res = await mcp.callTool('play_music', playInput)
    if (!res.ok) {
      console.error('OpenPiano がエラーを返しました:', res.error ?? JSON.stringify(res))
      process.exitCode = 1
    } else {
      console.log('送信完了:')
      console.log(`  曲名      : ${res.title}`)
      console.log(`  音符数    : ${res.notes}`)
      console.log(`  長さ      : ${res.duration_seconds} 秒`)
      console.log(`  再生中    : ${res.playing ? 'はい' : 'いいえ'}`)
      if (Array.isArray(res.warnings) && res.warnings.length) {
        console.log(`  警告      : ${res.warnings.length} 件`)
        for (const w of res.warnings) console.log(`    - ${w}`)
      }
      if (res.sound) {
        console.log(`\n注意: ${res.sound}`)
        console.log('  → ブラウザの OpenPiano 画面で再生ボタン（▶）をクリックすると音が鳴ります。')
      }
      if (!autoplay) console.log('  （--no-autoplay のため停止状態でロードしました）')

      // ---- 5. --loop なら常駐して繰り返し再生を維持する ----
      // ループは送信前に連結済みなので、曲末（連結したループの終わり）で先頭から再生し直す
      if (loopMode) {
        await runLoopWatcher(mcp, { title })
      }
    }
  }
} finally {
  await mcp.close()
}

/**
 * 繰り返し再生を維持する常駐ウォッチャー。
 * ループ曲は送信前に「イントロ + ループ本体 × LOOP_REPEATS 周」を連結してあるので、
 * シークは使わず（seek の 800ms トランジションでつなぎ目が切れるのを避ける）、
 * 曲末（連結したループの終わり）で停止したのを検知したら control_playback(restart) で先頭から再生し直す。
 * 別の曲がロードされたら終了する。Ctrl+C（SIGINT/SIGTERM）でも終了する。
 */
async function runLoopWatcher(mcp, { title, pollMs = 50 }) {
  let restarts = 0
  let lastDisconnectedNotice = 0

  console.log('')
  console.log('繰り返し再生を開始しました（連結したループの終わり＝曲末で先頭に戻ります）。終了は Ctrl+C。')

  while (!stopping) {
    let state
    try {
      state = await mcp.callTool('get_player_state', {})
    } catch (err) {
      if (!stopping) console.error('状態取得に失敗しました:', err instanceof Error ? err.message : err)
      await sleep(500)
      continue
    }

    if (state.connected === false) {
      if (Date.now() - lastDisconnectedNotice > 5000) {
        console.error(
          'ブラウザタブが未接続です。OpenPiano のページを開いて再接続を待っています...',
        )
        lastDisconnectedNotice = Date.now()
      }
      await sleep(1000)
      continue
    }
    if (state.ok === false) {
      console.error('プレイヤー状態の取得に失敗しました:', state.error ?? JSON.stringify(state))
      await sleep(1000)
      continue
    }
    if (state.title !== title) {
      console.log(`別の曲（「${state.title}」）がロードされたため、繰り返し再生を終了します。`)
      return
    }

    // 曲末（duration 付近）で停止したら先頭から再生し直す
    const atEnd = state.position_seconds >= state.duration_seconds - 0.5
    if (!state.playing && atEnd) {
      const res = await mcp.callTool('control_playback', { action: 'restart' })
      if (res.ok) {
        restarts++
        console.log(`↻ リピート #${restarts}: 曲末 → 先頭`)
      } else {
        console.error('restart に失敗しました:', res.error ?? JSON.stringify(res))
      }
      await sleep(500)
      continue
    }
    await sleep(pollMs)
  }
  console.log('\n繰り返し再生を終了します。')
}

function printHelp() {
  console.log(`NSF / GBS → OpenPiano 中間アプリ

使い方:
  node nsf2openpiano.mjs [NSF/GBSファイル] [オプション]

オプション:
  --song N         曲番号（1 始まり。既定: ヘッダの開始曲）
  --seconds S      抽出する長さ（秒。既定: 30。--loop 時は未使用）
  --master-volume V  マスター音量 0〜1（ベース・その他のバランスを保ったまま全体の velocity に掛ける。既定: 1 = 100%）
  --bass-volume V  ベース音量 0〜1（velocity に掛ける倍率。既定: 0.5 = 50%）
  --other-volume V ベース以外の音量 0〜1（velocity に掛ける倍率。既定: 0.5 = 50%）
  --volume V       旧オプション: ベース・その他の両方に同じ音量を設定
  --duration-scale V  音の長さ倍率 0.1〜2（duration に掛ける倍率。既定: 0.65 = 65%）
  --length-threshold V  レガートカット対象外のしきい値 0.5〜4（4分音符 = 1。既定: 0.75 = 付点八分音符相当）
  --no-piano-expression  ピアノ表現（piano-velocity による自動強弱・サスティンペダル）を無効にして NSF の音量をそのまま使う
  --piano-dynamic D  ピアノ表現の強弱 ppp/pp/p/mp/mf/f/ff/fff（既定: mf）
  --piano-contrast V  強弱コントラスト（%、-30〜+30。既定: 0）。選んだ強弱を基準に変化幅を (1 + V/100) 倍する（マイナスで小さく、プラスで大きく）
  --pedal          サスティンペダルを付ける（既定: 付けない）
  --no-pedal       --pedal より優先してサスティンペダルを付けない（既定でもペダルなし）
  --pedal-style S  サスティンペダルのスタイル dry/classical/romantic/wet（既定: classical）
  --timing-humanize MS  アタック揺らぎ（ヒューマナイズ、ms 0〜100。既定: 10。ベース以外の音符の開始時刻を後ろに 0〜+MS 揺らす。0 で無効）
  --key N          キーの上下（半音、-12〜12 の整数。既定: 0 = 原調。送信音符の音高を一律シフト）
  --no-remove-delay  2chのディレイ（同じ旋律を遅らせて重ねるエコー）音符を除去しない（既定: 除去する）
  --no-remove-delay-expansion  拡張音源が関わる2chディレイ（拡張同士・拡張とPSGの間）の除去を行わない（矩形波系のペアだけ除去する。既定: 除去する）
  --no-remove-decay-echo  同一チャンネル内の減衰ディレイ（少し後に同じ音をより小さい音量で弾き直す音符。例: DQ4 曲4）を除去しない（既定: 除去する）
  --no-remove-tom-sweeps  矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音。1〜2 フレーム刻みで下降する短い連続音）を音符から除去しない（既定: 除去する）
  --no-merge-micro-notes  微小な同音ノート（前後どちらか 5 フレーム以下で、再トリガー書き込みなしの音量再立ち上げにより分割された同音継続）を 1 音に融合しない（既定: 融合する）
  --no-split-reattacks    同音の再アタック（再トリガー書き込み・周波数下位レジスタの書き直し・単発の音量ジャンプ。例: ゼルダの同音連打）で音符を分割しない（既定: 分割する）
  --no-rise-split         音量の段階上昇（複数フレームかけての上げ直し。例: Final Fantasy 1 のスウェル）による同音分割を行わない（既定: 行う）
  --rise-split-mode M     音量上昇による同音分割の方式 A/B/C（既定: C。A=+2 以上の上昇を含む / B=A かつ 4 フレーム以内 / C=A かつ 3 フレーム以内に +6 到達）
  --loop           NSF / GBS のループを自動検出し、イントロ + ループ 3 周を連結して流しっぱなし再生（MCP 接続を維持）
  --loop-repeats N --loop 時に連結する周回数（1〜20。既定: 3）
  --probe S        --loop のループ検出に使うエミュレーション長（秒）。未指定時は 120 秒 → 見つからなければ 240 秒
  --title T        OpenPiano に表示するタイトル（既定: "<タイトル> - Song N"）
  --list           曲数を一覧表示して終了
  --no-autoplay    ロードのみ（自動再生しない）
  --dry-run        抽出結果だけ表示し、MCP には接続しない
  --json FILE      抽出結果（notes と OpenPiano 用 notes）を JSON に保存
  --openpiano DIR  OpenPiano リポジトリのパス（指定した場合は stdio をリポジトリ起動にする。既定: ${DEFAULT_OPENPIANO_DIR}）
  --npx-openpiano  stdio で npx -y openpiano を子プロセス起動する（OpenPiano リポジトリ不要。既定）
  --port N         OpenPiano MCP ブリッジのポート（stdio モードで子プロセスに渡す）
  --http URL       既存の OpenPiano MCP HTTP サーバーに接続（例: http://127.0.0.1:4177/mcp）
  --wait S         ブラウザタブの接続を待つ秒数（既定: 8）
  -h, --help       このヘルプを表示
`)
}
