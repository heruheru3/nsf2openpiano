#!/usr/bin/env node
// NSF → OpenPiano GUI サーバー
//   - ブラウザ UI（public/）を配信
//   - 指定ディレクトリの NSF 一覧・NSF ヘッダ・曲リストを API で提供
//   - 再生リクエストで NSF を抽出し、OpenPiano の MCP サーバー経由で play_music を送信
//   - ループ再生時は常駐ウォッチャーが control_playback(seek) でループさせる
//   - MCP クライアント（stdio 子プロセス）は起動時に接続し、サーバー終了まで維持する
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseNsf, NsfPlayer } from '@xromdev/nsf'
import { parseCliArgs, ROOT_DIR } from './src/lib/args.mjs'
import {
  extractNsfNotes,
  toOpenPianoNotes,
  recalculateStats,
  estimateTempo,
  RISE_SPLIT_MODES,
  DEFAULT_RISE_SPLIT_MODE,
  normalizeRiseSplitMode,
} from './src/extract.mjs'
import {
  applyPianoExpression,
  PIANO_DYNAMICS,
  PEDAL_STYLES,
  DEFAULT_PIANO_DYNAMIC,
  DEFAULT_PIANO_CONTRAST,
  PIANO_CONTRAST_MIN,
  PIANO_CONTRAST_MAX,
  clampPianoContrast,
  DEFAULT_TIMING_HUMANIZE_MS,
  MAX_TIMING_HUMANIZE_MS,
  clampTimingHumanizeMs,
  DEFAULT_KEY_TRANSPOSE,
  clampKeyTranspose,
  transposeOpenPianoNotes,
} from './src/piano-expression.mjs'
import { detectNsfLoop, buildLoopedNotes } from './src/loop-detect.mjs'
import { extractGbsNotes, detectGbsLoop, parseGbsHeader } from './src/gbs-extract.mjs'
import { loadGbsCore } from './src/gbs-core.mjs'
import { buildMidiFile, midiExportChannelOrder } from './src/midi-export.mjs'
import { connectOpenPiano, DEFAULT_OPENPIANO_DIR } from './src/openpiano-mcp.mjs'

const PUBLIC_DIR = join(ROOT_DIR, 'public')
const opts = parseCliArgs(process.argv.slice(2), [
  'help',
  'export-favorites-midi',
  'no-remove-delay',
  'no-remove-delay-expansion',
  'no-remove-decay-echo',
  'no-remove-tom-sweeps',
  'no-merge-micro-notes',
  'no-split-reattacks',
  'no-rise-split',
  'no-fade-out',
  'open-browser',
])

const GUI_HOST = '127.0.0.1'
const GUI_PORT = opts.port != null ? Number(opts.port) : 5180
/** Electron デスクトップアプリ（NSF2OP_DESKTOP=1）として起動されているか */
const DESKTOP_MODE = process.env.NSF2OP_DESKTOP === '1'
/** 既定の OpenPiano Web アプリ URL（通常版はローカル開発サーバー、デスクトップ版は公開サイト） */
const DEFAULT_OPENPIANO_URL = DESKTOP_MODE ? 'https://openpiano.net/?mcp=4177' : 'http://127.0.0.1:5173/'
/** 既定の MCP 接続方式（stdio = リポジトリの MCP サーバーを子プロセス起動、http = 既存の HTTP サーバーへ接続） */
const DEFAULT_MCP_MODE = 'stdio'
/**
 * 既定の stdio 起動方法。
 * npx = `npx -y openpiano` を子プロセス起動（clone 不要）、
 * embedded = 同梱の openpiano（node_modules/openpiano/dist/cli.js）を起動、
 * repo = OpenPiano リポジトリの cli.ts。
 * Electron デスクトップ版は同梱の openpiano を使う（Node.js / npx 不要）
 */
const DEFAULT_MCP_LAUNCH = DESKTOP_MODE ? 'embedded' : 'npx'
/** 既定の MCP Streamable HTTP エンドポイント（npx -y openpiano mcp --http などで起動） */
const DEFAULT_MCP_HTTP_URL = 'http://127.0.0.1:4177/mcp'
/** stdio モードで --port 未指定時に MCP サーバーが使うブリッジポート */
const DEFAULT_MCP_BRIDGE_PORT = 4177
/** 起動オプションで明示された場合の上書き（settings.json より優先） */
const CLI_OPENPIANO_DIR = typeof opts.openpiano === 'string' ? resolve(String(opts.openpiano)) : null
const CLI_OPENPIANO_URL =
  typeof opts['openpiano-url'] === 'string' ? String(opts['openpiano-url']).trim() : null
const DEFAULT_SECONDS = opts.seconds != null ? Number(opts.seconds) : 30

// ヘルプは既定値の定数宣言後に表示する（printHelp が DEFAULT_* を参照するため）
if (opts.help) {
  printHelp()
  process.exit(0)
}

/** 既定のブラウザで URL を開く（Windows: start / macOS: open / その他: xdg-open）。開けなくても続行する */
function openInBrowser(url) {
  const safeUrl = String(url).replace(/"/g, '%22')
  try {
    let child
    if (process.platform === 'win32') {
      // start "" "URL"（最初の "" はウィンドウタイトル。cmd.exe 経由で開く）。
      // windowsVerbatimArguments: true がないと Node が引数内の " を \" にエスケープし、cmd.exe が解釈できない
      child = spawn(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', `start "" "${safeUrl}"`],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          windowsVerbatimArguments: true,
        },
      )
    } else if (process.platform === 'darwin') {
      child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore' })
    } else {
      child = spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore' })
    }
    child.on('error', () => {})
    child.unref()
  } catch (err) {
    console.error('ブラウザを開けませんでした:', err instanceof Error ? err.message : err)
  }
}

/**
 * --open-browser: MCP サーバー（WS ブリッジ）の起動を待ってから OpenPiano の URL を既定のブラウザで開く。
 * npx の初回ダウンロードで時間がかかっても、ブリッジが立ち上がってから開くのでタブがすぐ接続できる。
 */
async function openOpenPianoOnStartup() {
  try {
    await ensureMcp()
  } catch {
    // MCP に接続できなくてもページ自体は開く
  }
  console.log(`OpenPiano をブラウザで開きます: ${openpianoUrl}`)
  openInBrowser(openpianoUrl)
}

// ループ検出に使うプローブ長。--probe 指定時はその長さのみ、未指定時は 120 秒 → 240 秒の順に試す
// （短い周期は 120 秒で速く、長いループ（周期 100 秒超）は 240 秒で拾う）
const PROBE_LENGTHS = opts.probe != null ? [Number(opts.probe)] : [120, 240]
const PROBE_SECONDS = Math.max(...PROBE_LENGTHS)
const MAX_NOTES = 20000

/** NSF を探すディレクトリ（--dir で変更可能。既定は nfs2midi/nsffile_sample） */
// ---------------------------------------------------------------------------
// 対応フォーマット（NSF / GBS。将来追加するときは FORMATS に 1 項目足す）
//   一覧の拡張子・ヘッダ解析・音符抽出・ループ検出・既定ディレクトリをフォーマットごとに持つ。
//   一覧・曲選択・再生・ループ・お気に入り・MIDI 書き出しなどはフォーマット共通のルートを使う。
// ---------------------------------------------------------------------------
const DEFAULT_GBS_DIR = 'Z:\\Music\\Gameboy'
const FORMAT_DEFS = [
  {
    id: 'nsf',
    label: 'NSF',
    ext: '.nsf',
    defaultDir: () => resolve(ROOT_DIR, typeof opts.dir === 'string' ? opts.dir : 'nsffile_sample'),
    parseFile: (file) => parseNsf(file),
    extract: extractNsfNotes,
    detectLoop: detectNsfLoop,
  },
  {
    id: 'gbs',
    label: 'GBS',
    ext: '.gbs',
    defaultDir: () =>
      typeof opts['gbs-dir'] === 'string'
        ? resolve(String(opts['gbs-dir']))
        : existsSync(DEFAULT_GBS_DIR)
          ? DEFAULT_GBS_DIR
          : resolve(ROOT_DIR, 'gbsfile_sample'),
    parseFile: (file) => parseGbsHeader(file),
    extract: extractGbsNotes,
    detectLoop: detectGbsLoop,
  },
]
const FORMATS = Object.fromEntries(FORMAT_DEFS.map((f) => [f.id, f]))
const FORMAT_LIST = FORMAT_DEFS.map((f) => ({ id: f.id, label: f.label, ext: f.ext }))
const DEFAULT_FORMAT = 'nsf'

/** フォーマット ID を正規化する（未指定・不明なら既定 = NSF） */
function normalizeFormat(value) {
  const id = String(value ?? '').trim().toLowerCase()
  return FORMATS[id] ? id : DEFAULT_FORMAT
}

/** パスの拡張子からフォーマットを推定する（該当なしなら fallback） */
function formatFromPath(filePath, fallback = DEFAULT_FORMAT) {
  const ext = extname(String(filePath ?? '')).toLowerCase()
  const found = FORMAT_DEFS.find((f) => f.ext === ext)
  return found ? found.id : fallback
}

/** フォーマット別に NSF / GBS などを探すディレクトリ */
const BASE_DIRS = Object.fromEntries(FORMAT_DEFS.map((f) => [f.id, f.defaultDir()]))

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// 設定（settings.json に永続化）
// ---------------------------------------------------------------------------
/**
 * 設定・お気に入りの保存先。
 * Electron デスクトップ版はユーザーデータディレクトリ（環境変数 NSF2OP_DATA_DIR）、通常版は nfs2midi/ 直下。
 * インストール先（Program Files など）は書き込めないため、デスクトップ版では DATA_DIR を分ける。
 */
const DATA_DIR = process.env.NSF2OP_DATA_DIR ? resolve(process.env.NSF2OP_DATA_DIR) : ROOT_DIR
try {
  mkdirSync(DATA_DIR, { recursive: true })
} catch {
  // 作れない場合は保存時にエラーを表示する
}
const SETTINGS_FILE = join(DATA_DIR, 'settings.json')
/** エクスポート音量の既定値（velocity に掛ける倍率。ベース／その他とも 70%） */
const DEFAULT_VOLUME = 0.7
/** 原曲（NSF の音）の音量の既定値（80%） */
const DEFAULT_ORIGINAL_VOLUME = 0.8
/** マスター音量の既定値（ベース音量・その他の音量のバランスを保ったまま全体に掛ける倍率。80%） */
const DEFAULT_MASTER_VOLUME = 0.8
/** 音の長さ倍率の既定値（duration に掛ける倍率。50% = 音の区切りを付ける） */
const DEFAULT_DURATION_SCALE = 0.5
/** レガートカット対象外にする長さのしきい値の既定値（4分音符 = 1 とした拍。0.75 = 付点八分音符相当） */
const DEFAULT_LENGTH_THRESHOLD = 0.75
/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の既定値 */
const DEFAULT_PIANO_EXPRESSION = true
const DEFAULT_SUSTAIN_PEDAL = false
/** サスティンペダルのスタイルの GUI 既定値（配布時の初期状態は dry） */
const DEFAULT_PEDAL_STYLE = 'dry'
/** 2ch のディレイ（エコー）音符を自動除去するかどうかの既定値 */
const DEFAULT_REMOVE_DELAY = true
/** 拡張音源が関わる 2ch ディレイ（拡張同士・拡張と PSG の間）も自動除去するかどうかの既定値 */
const DEFAULT_REMOVE_DELAY_EXPANSION = true
/** 同一チャンネル内の減衰ディレイ（同じ音をより小さい音量で弾き直す音符）を自動除去するかどうかの既定値 */
const DEFAULT_REMOVE_DECAY_ECHO = true
/** 矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音）を自動除去するかどうかの既定値 */
const DEFAULT_REMOVE_TOM_SWEEPS = true
/** 微小な同音ノート（再トリガー書き込みなしの音量再立ち上げで分割されたもの）を 1 音に融合するかどうかの既定値 */
const DEFAULT_MERGE_MICRO_NOTES = true
/** 同音の再アタック（再トリガー書き込み・音量上昇など。例: Zelda の同音連打）を別の音符に分割するかどうかの既定値 */
const DEFAULT_SPLIT_REATTACKS = true
/** 音量の段階上昇（複数フレームかけての上げ直し）による同音分割（rise 分割）の既定値。方式は DEFAULT_RISE_SPLIT_MODE（C） */
const DEFAULT_RISE_SPLIT = true
/** 曲の切り替え・停止時にフェードアウトするかどうかと、その長さ（ms）の既定値 */
const DEFAULT_FADE_OUT = true
const DEFAULT_FADE_OUT_MS = 800
const MAX_FADE_OUT_MS = 2000
/** 自動曲送り（曲が終わったら次を再生）の既定値 */
const DEFAULT_AUTO_ADVANCE = false
/** 自動曲送り時のシャッフル再生の既定値 */
const DEFAULT_SHUFFLE_PLAY = false
/** 自動曲送りで効果音系（10 秒以下）を除くかどうかの既定値 */
const DEFAULT_SKIP_SHORT_TRACKS = true
/** 自動曲送りで効果音系とみなす曲の長さの上限（秒） */
const SHORT_TRACK_MAX_SECONDS = 10
/**
 * 自動曲送りで、設定したループ回数（N 周）を再生した後に続けて再生してからフェードアウトを始めるまでの秒数。
 * 例: 2 ループなら、2 周した後、3 周目の 3 秒後にフェードアウトして次の曲へ進む
 */
const AUTO_ADVANCE_FADE_LEAD_SECONDS = 3
/**
 * ループが見つからない単発曲で、曲の終わり（全チャンネルが無音になるまで）を取るときの抽出上限（秒）。
 * 以前は 30 秒（既定の抽出秒数）で切れていたため、31 秒を超える単発曲が途中で終わっていた
 */
const AUTO_LOOPLESS_MAX_SECONDS = 600
/** 全チャンネルが無音のフレームがこの秒数だけ続いたら、曲は終わったとみなして抽出を打ち切る */
const SILENCE_STOP_SECONDS = 8
/** 効果音判定のための抽出秒数（10 秒より少し長く見て、音符が 10 秒を超えて続くか判定する） */
const SHORT_TRACK_CHECK_SECONDS = 12
/**
 * ループ回数の既定値。通常のループ再生でも自動曲送りでも同じ回数を使い、
 * 選んだ N 周を再生した後、N+1 周目の冒頭からフェードアウトする
 * （自動曲送りは次の曲へ、通常のループ再生は停止）。
 */
const DEFAULT_LOOP_REPEATS = 3
const LOOP_REPEATS_MIN = 1
const LOOP_REPEATS_MAX = 20

/** ループ回数（1..20 の整数）を正規化する。無効なら null */
function normalizeLoopRepeats(value) {
  if (value == null || value === '') return null
  const n = Number(value)
  if (!Number.isInteger(n) || n < LOOP_REPEATS_MIN || n > LOOP_REPEATS_MAX) return null
  return n
}

function clampFadeOutMs(v, fallback = DEFAULT_FADE_OUT_MS) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(MAX_FADE_OUT_MS, Math.max(0, Math.round(n)))
}

function clampVolume(v, fallback = DEFAULT_VOLUME) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(1, Math.max(0, n))
}

function clampLengthThreshold(v, fallback = DEFAULT_LENGTH_THRESHOLD) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(4, Math.max(0.5, Math.round(n * 100) / 100))
}

function clampDurationScale(v, fallback = DEFAULT_DURATION_SCALE) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.min(2, Math.max(0.1, Math.round(n * 1000) / 1000))
}

/** http:// または https:// の URL として妥当か */
function isValidHttpUrl(value) {
  try {
    const u = new URL(String(value).trim())
    return u.protocol === 'http:' || u.protocol === 'https:'
  } catch {
    return false
  }
}

/** 1〜65535 の整数ポートか（null は既定ポート扱いで許可） */
function normalizePort(value) {
  if (value == null || value === '') return { ok: true, port: null }
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { ok: false }
  return { ok: true, port: n }
}

/** settings.json のフォーマット別設定（フラットな旧形式も同じ関数で読む）を正規化して読み込む */
function parseFormatSettings(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object') return out
  // 旧形式（volume 1 本）は bassVolume / otherVolume の初期値として移行
  if (Number.isFinite(raw.volume)) out.legacyVolume = clampVolume(raw.volume)
  if (Number.isFinite(raw.masterVolume)) out.masterVolume = clampVolume(raw.masterVolume)
  if (Number.isFinite(raw.bassVolume)) out.bassVolume = clampVolume(raw.bassVolume)
  if (Number.isFinite(raw.otherVolume)) out.otherVolume = clampVolume(raw.otherVolume)
  if (Number.isFinite(raw.durationScale)) out.durationScale = clampDurationScale(raw.durationScale)
  if (Number.isFinite(raw.lengthThreshold)) {
    out.lengthThreshold = clampLengthThreshold(raw.lengthThreshold)
  }
  if (typeof raw.pianoExpression === 'boolean') out.pianoExpression = raw.pianoExpression
  if (PIANO_DYNAMICS.includes(raw.pianoDynamic)) out.pianoDynamic = raw.pianoDynamic
  if (Number.isFinite(raw.pianoContrast)) out.pianoContrast = clampPianoContrast(raw.pianoContrast)
  if (typeof raw.sustainPedal === 'boolean') out.sustainPedal = raw.sustainPedal
  if (PEDAL_STYLES.includes(raw.pedalStyle)) out.pedalStyle = raw.pedalStyle
  if (Number.isFinite(raw.timingHumanizeMs)) {
    out.timingHumanizeMs = clampTimingHumanizeMs(raw.timingHumanizeMs)
  }
  if (typeof raw.removeDelay === 'boolean') out.removeDelay = raw.removeDelay
  if (typeof raw.removeDelayExpansion === 'boolean') {
    out.removeDelayExpansion = raw.removeDelayExpansion
  }
  if (typeof raw.removeDecayEcho === 'boolean') out.removeDecayEcho = raw.removeDecayEcho
  if (typeof raw.removeTomSweeps === 'boolean') out.removeTomSweeps = raw.removeTomSweeps
  if (typeof raw.mergeMicroNotes === 'boolean') out.mergeMicroNotes = raw.mergeMicroNotes
  if (typeof raw.splitReattacks === 'boolean') out.splitReattacks = raw.splitReattacks
  if (typeof raw.riseSplit === 'boolean') out.riseSplit = raw.riseSplit
  if (typeof raw.riseSplitMode === 'string' && RISE_SPLIT_MODES.includes(raw.riseSplitMode.toUpperCase())) {
    out.riseSplitMode = raw.riseSplitMode.toUpperCase()
  }
  if (typeof raw.autoAdvance === 'boolean') out.autoAdvance = raw.autoAdvance
  if (typeof raw.shufflePlay === 'boolean') out.shufflePlay = raw.shufflePlay
  if (typeof raw.skipShortTracks === 'boolean') out.skipShortTracks = raw.skipShortTracks
  // ループ回数。旧設定の autoLoopRepeats は数値のときだけ引き継ぐ（'auto' は既定値へ）
  if (raw.loopRepeats != null) {
    const v = normalizeLoopRepeats(raw.loopRepeats)
    if (v != null) out.loopRepeats = v
  } else if (raw.autoLoopRepeats != null) {
    const v = normalizeLoopRepeats(raw.autoLoopRepeats)
    if (v != null) out.loopRepeats = v
  }
  if (typeof raw.fadeOut === 'boolean') out.fadeOut = raw.fadeOut
  if (Number.isFinite(raw.fadeOutMs)) out.fadeOutMs = clampFadeOutMs(raw.fadeOutMs)
  if (Number.isFinite(raw.originalVolume)) out.originalVolume = clampVolume(raw.originalVolume)
  if (Number.isFinite(raw.keyTranspose)) out.keyTranspose = clampKeyTranspose(raw.keyTranspose)
  return out
}

/**
 * settings.json を読み込む。
 * フォーマット別の再生設定は `formats.<id>`（NSF / GBS ...）に分けて保存する。
 * 旧形式（フラットに再生設定が並ぶ形）は NSF の設定として読み込み、まだ無いフォーマットには
 * 初回だけ同じ値をコピーして引き継ぐ。接続設定（OpenPiano URL / MCP）は全フォーマット共通。
 */
function loadSettings() {
  try {
    if (!existsSync(SETTINGS_FILE)) return {}
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    const out = {}
    const formats = {}
    if (raw && raw.formats && typeof raw.formats === 'object') {
      for (const f of FORMAT_DEFS) {
        if (raw.formats[f.id] && typeof raw.formats[f.id] === 'object') {
          formats[f.id] = parseFormatSettings(raw.formats[f.id])
        }
      }
    } else if (raw) {
      formats.nsf = parseFormatSettings(raw)
    }
    const base = formats.nsf ?? {}
    for (const f of FORMAT_DEFS) {
      if (!formats[f.id]) formats[f.id] = { ...base }
    }
    out.formats = formats
    // OpenPiano の URL・MCP 接続設定（共通）
    if (raw && typeof raw.openpianoUrl === 'string' && isValidHttpUrl(raw.openpianoUrl)) {
      out.openpianoUrl = raw.openpianoUrl.trim()
    }
    if (raw && (raw.mcpMode === 'stdio' || raw.mcpMode === 'http')) out.mcpMode = raw.mcpMode
    if (raw && (raw.mcpLaunch === 'repo' || raw.mcpLaunch === 'npx' || raw.mcpLaunch === 'embedded')) {
      out.mcpLaunch = raw.mcpLaunch
    }
    if (raw && typeof raw.openpianoDir === 'string' && raw.openpianoDir.trim()) {
      out.openpianoDir = raw.openpianoDir.trim()
    }
    const savedPort = raw && raw.mcpPort != null ? normalizePort(raw.mcpPort) : { ok: false }
    if (savedPort.ok && savedPort.port != null) out.mcpPort = savedPort.port
    if (raw && typeof raw.mcpHttpUrl === 'string' && isValidHttpUrl(raw.mcpHttpUrl)) {
      out.mcpHttpUrl = raw.mcpHttpUrl.trim()
    }
    // MIDI 出力（midi💾）ボタンを表示するか（共通・既定は非表示）
    if (raw && typeof raw.midiOut === 'boolean') out.midiOut = raw.midiOut
    return out
  } catch {
    return {}
  }
}

const savedSettings = loadSettings()
const optVolume =
  opts.volume != null && Number.isFinite(Number(opts.volume)) ? clampVolume(opts.volume) : null

/** フォーマット別設定の既定値（settings.json の formats.<id> と同じキー） */
function defaultFormatSettings() {
  return {
    masterVolume: DEFAULT_MASTER_VOLUME,
    bassVolume: DEFAULT_VOLUME,
    otherVolume: DEFAULT_VOLUME,
    durationScale: DEFAULT_DURATION_SCALE,
    lengthThreshold: DEFAULT_LENGTH_THRESHOLD,
    pianoExpression: DEFAULT_PIANO_EXPRESSION,
    pianoDynamic: DEFAULT_PIANO_DYNAMIC,
    pianoContrast: DEFAULT_PIANO_CONTRAST,
    sustainPedal: DEFAULT_SUSTAIN_PEDAL,
    pedalStyle: DEFAULT_PEDAL_STYLE,
    timingHumanizeMs: DEFAULT_TIMING_HUMANIZE_MS,
    removeDelay: DEFAULT_REMOVE_DELAY,
    removeDelayExpansion: DEFAULT_REMOVE_DELAY_EXPANSION,
    removeDecayEcho: DEFAULT_REMOVE_DECAY_ECHO,
    removeTomSweeps: DEFAULT_REMOVE_TOM_SWEEPS,
    mergeMicroNotes: DEFAULT_MERGE_MICRO_NOTES,
    splitReattacks: DEFAULT_SPLIT_REATTACKS,
    riseSplit: DEFAULT_RISE_SPLIT,
    riseSplitMode: DEFAULT_RISE_SPLIT_MODE,
    autoAdvance: DEFAULT_AUTO_ADVANCE,
    shufflePlay: DEFAULT_SHUFFLE_PLAY,
    skipShortTracks: DEFAULT_SKIP_SHORT_TRACKS,
    loopRepeats: DEFAULT_LOOP_REPEATS,
    fadeOut: DEFAULT_FADE_OUT,
    fadeOutMs: DEFAULT_FADE_OUT_MS,
    keyTranspose: DEFAULT_KEY_TRANSPOSE,
    originalVolume: DEFAULT_ORIGINAL_VOLUME,
  }
}

/**
 * フォーマット別の再生・音設定（NSF / GBS で別々に保存する）。
 * 各項目は settingsPayload() の同名キーと対応する。
 * グローバル変数（export...）は操作中のフォーマットの設定を保持する作業用コピーで、
 * 操作の冒頭で loadFormatSettings(formatId) を呼んで読み込む。
 */
const formatSettings = {}
for (const f of FORMAT_DEFS) {
  const saved = savedSettings.formats?.[f.id] ?? {}
  const defaults = defaultFormatSettings()
  formatSettings[f.id] = {
    masterVolume: saved.masterVolume ?? defaults.masterVolume,
    bassVolume: saved.bassVolume ?? optVolume ?? saved.legacyVolume ?? defaults.bassVolume,
    otherVolume: saved.otherVolume ?? optVolume ?? saved.legacyVolume ?? defaults.otherVolume,
    durationScale: saved.durationScale ?? defaults.durationScale,
    lengthThreshold: saved.lengthThreshold ?? defaults.lengthThreshold,
    pianoExpression: saved.pianoExpression ?? defaults.pianoExpression,
    pianoDynamic: saved.pianoDynamic ?? defaults.pianoDynamic,
    pianoContrast: clampPianoContrast(saved.pianoContrast ?? defaults.pianoContrast),
    sustainPedal: saved.sustainPedal ?? defaults.sustainPedal,
    pedalStyle: saved.pedalStyle ?? defaults.pedalStyle,
    timingHumanizeMs: saved.timingHumanizeMs ?? defaults.timingHumanizeMs,
    removeDelay: saved.removeDelay ?? defaults.removeDelay,
    removeDelayExpansion: saved.removeDelayExpansion ?? defaults.removeDelayExpansion,
    removeDecayEcho: saved.removeDecayEcho ?? defaults.removeDecayEcho,
    removeTomSweeps: saved.removeTomSweeps ?? defaults.removeTomSweeps,
    mergeMicroNotes: saved.mergeMicroNotes ?? defaults.mergeMicroNotes,
    splitReattacks: saved.splitReattacks ?? defaults.splitReattacks,
    riseSplit: saved.riseSplit ?? defaults.riseSplit,
    riseSplitMode: normalizeRiseSplitMode(saved.riseSplitMode ?? defaults.riseSplitMode),
    autoAdvance: saved.autoAdvance ?? defaults.autoAdvance,
    shufflePlay: saved.shufflePlay ?? defaults.shufflePlay,
    skipShortTracks: saved.skipShortTracks ?? defaults.skipShortTracks,
    loopRepeats: normalizeLoopRepeats(saved.loopRepeats) ?? defaults.loopRepeats,
    fadeOut: saved.fadeOut ?? defaults.fadeOut,
    fadeOutMs: saved.fadeOutMs ?? defaults.fadeOutMs,
    keyTranspose: saved.keyTranspose ?? defaults.keyTranspose,
    originalVolume: clampVolume(saved.originalVolume ?? defaults.originalVolume),
  }
}
// 起動オプションの上書きは全フォーマットに適用する（セッション起動時の指定）
const cliFormatOverrides = {
  masterVolume:
    opts['master-volume'] != null && Number.isFinite(Number(opts['master-volume']))
      ? clampVolume(opts['master-volume'])
      : null,
  bassVolume:
    opts['bass-volume'] != null && Number.isFinite(Number(opts['bass-volume']))
      ? clampVolume(opts['bass-volume'])
      : null,
  otherVolume:
    opts['other-volume'] != null && Number.isFinite(Number(opts['other-volume']))
      ? clampVolume(opts['other-volume'])
      : null,
  durationScale:
    opts['duration-scale'] != null && Number.isFinite(Number(opts['duration-scale']))
      ? clampDurationScale(opts['duration-scale'])
      : null,
  lengthThreshold:
    opts['length-threshold'] != null && Number.isFinite(Number(opts['length-threshold']))
      ? clampLengthThreshold(opts['length-threshold'])
      : null,
  timingHumanizeMs:
    opts['timing-humanize'] != null && Number.isFinite(Number(opts['timing-humanize']))
      ? clampTimingHumanizeMs(opts['timing-humanize'])
      : null,
  riseSplitMode: opts['rise-split-mode'] != null ? normalizeRiseSplitMode(opts['rise-split-mode']) : null,
  fadeOutMs:
    opts['fade-out-ms'] != null && Number.isFinite(Number(opts['fade-out-ms']))
      ? clampFadeOutMs(opts['fade-out-ms'])
      : null,
  keyTranspose:
    opts.key != null && Number.isFinite(Number(opts.key)) ? clampKeyTranspose(opts.key) : null,
  removeDelay: opts['no-remove-delay'] === true ? false : null,
  removeDelayExpansion: opts['no-remove-delay-expansion'] === true ? false : null,
  removeDecayEcho: opts['no-remove-decay-echo'] === true ? false : null,
  removeTomSweeps: opts['no-remove-tom-sweeps'] === true ? false : null,
  mergeMicroNotes: opts['no-merge-micro-notes'] === true ? false : null,
  splitReattacks: opts['no-split-reattacks'] === true ? false : null,
  riseSplit: opts['no-rise-split'] === true ? false : null,
  fadeOut: opts['no-fade-out'] === true ? false : null,
}
for (const f of FORMAT_DEFS) {
  const fs = formatSettings[f.id]
  if (opts.volume != null && Number.isFinite(Number(opts.volume))) {
    fs.bassVolume = optVolume
    fs.otherVolume = optVolume
  }
  for (const [k, v] of Object.entries(cliFormatOverrides)) {
    if (v != null) fs[k] = v
  }
}
let activeFormat = DEFAULT_FORMAT

// 作業用コピー（操作中のフォーマットの設定）。初期値は既定フォーマット（NSF）の設定
let exportMasterVolume = formatSettings[DEFAULT_FORMAT].masterVolume
let exportBassVolume = formatSettings[DEFAULT_FORMAT].bassVolume
let exportOtherVolume = formatSettings[DEFAULT_FORMAT].otherVolume
let exportDurationScale = formatSettings[DEFAULT_FORMAT].durationScale
let exportLengthThreshold = formatSettings[DEFAULT_FORMAT].lengthThreshold
let exportPianoExpression = formatSettings[DEFAULT_FORMAT].pianoExpression
let exportPianoDynamic = formatSettings[DEFAULT_FORMAT].pianoDynamic
let exportPianoContrast = formatSettings[DEFAULT_FORMAT].pianoContrast
let exportSustainPedal = formatSettings[DEFAULT_FORMAT].sustainPedal
let exportPedalStyle = formatSettings[DEFAULT_FORMAT].pedalStyle
let exportTimingHumanizeMs = formatSettings[DEFAULT_FORMAT].timingHumanizeMs
let exportRemoveDelay = formatSettings[DEFAULT_FORMAT].removeDelay
let exportRemoveDelayExpansion = formatSettings[DEFAULT_FORMAT].removeDelayExpansion
let exportRemoveDecayEcho = formatSettings[DEFAULT_FORMAT].removeDecayEcho
let exportRemoveTomSweeps = formatSettings[DEFAULT_FORMAT].removeTomSweeps
let exportMergeMicroNotes = formatSettings[DEFAULT_FORMAT].mergeMicroNotes
let exportSplitReattacks = formatSettings[DEFAULT_FORMAT].splitReattacks
let exportRiseSplit = formatSettings[DEFAULT_FORMAT].riseSplit
let exportRiseSplitMode = formatSettings[DEFAULT_FORMAT].riseSplitMode
let exportFadeOut = formatSettings[DEFAULT_FORMAT].fadeOut
let exportFadeOutMs = formatSettings[DEFAULT_FORMAT].fadeOutMs
let exportOriginalVolume = formatSettings[DEFAULT_FORMAT].originalVolume
let exportKeyTranspose = formatSettings[DEFAULT_FORMAT].keyTranspose
let exportAutoAdvance = formatSettings[DEFAULT_FORMAT].autoAdvance
let exportShufflePlay = formatSettings[DEFAULT_FORMAT].shufflePlay
let exportSkipShortTracks = formatSettings[DEFAULT_FORMAT].skipShortTracks
let exportLoopRepeats = formatSettings[DEFAULT_FORMAT].loopRepeats

/**
 * 指定フォーマットの設定をグローバル作業変数に読み込む。
 * セッション・再生・MIDI 書き出しなど、設定を読む処理の冒頭で対象フォーマットを指定して呼ぶ。
 */
function loadFormatSettings(formatId) {
  const id = normalizeFormat(formatId)
  const fs = formatSettings[id]
  exportMasterVolume = fs.masterVolume
  exportBassVolume = fs.bassVolume
  exportOtherVolume = fs.otherVolume
  exportDurationScale = fs.durationScale
  exportLengthThreshold = fs.lengthThreshold
  exportPianoExpression = fs.pianoExpression
  exportPianoDynamic = fs.pianoDynamic
  exportPianoContrast = fs.pianoContrast
  exportSustainPedal = fs.sustainPedal
  exportPedalStyle = fs.pedalStyle
  exportTimingHumanizeMs = fs.timingHumanizeMs
  exportRemoveDelay = fs.removeDelay
  exportRemoveDelayExpansion = fs.removeDelayExpansion
  exportRemoveDecayEcho = fs.removeDecayEcho
  exportRemoveTomSweeps = fs.removeTomSweeps
  exportMergeMicroNotes = fs.mergeMicroNotes
  exportSplitReattacks = fs.splitReattacks
  exportRiseSplit = fs.riseSplit
  exportRiseSplitMode = fs.riseSplitMode
  exportFadeOut = fs.fadeOut
  exportFadeOutMs = fs.fadeOutMs
  exportOriginalVolume = fs.originalVolume
  exportKeyTranspose = fs.keyTranspose
  exportAutoAdvance = fs.autoAdvance
  exportShufflePlay = fs.shufflePlay
  exportSkipShortTracks = fs.skipShortTracks
  exportLoopRepeats = fs.loopRepeats
  activeFormat = id
  return fs
}

/** グローバル作業変数の内容を、指定フォーマットの設定へ書き戻す */
function captureFormatSettings(formatId = activeFormat) {
  const id = normalizeFormat(formatId)
  const fs = formatSettings[id]
  fs.masterVolume = exportMasterVolume
  fs.bassVolume = exportBassVolume
  fs.otherVolume = exportOtherVolume
  fs.durationScale = exportDurationScale
  fs.lengthThreshold = exportLengthThreshold
  fs.pianoExpression = exportPianoExpression
  fs.pianoDynamic = exportPianoDynamic
  fs.pianoContrast = exportPianoContrast
  fs.sustainPedal = exportSustainPedal
  fs.pedalStyle = exportPedalStyle
  fs.timingHumanizeMs = exportTimingHumanizeMs
  fs.removeDelay = exportRemoveDelay
  fs.removeDelayExpansion = exportRemoveDelayExpansion
  fs.removeDecayEcho = exportRemoveDecayEcho
  fs.removeTomSweeps = exportRemoveTomSweeps
  fs.mergeMicroNotes = exportMergeMicroNotes
  fs.splitReattacks = exportSplitReattacks
  fs.riseSplit = exportRiseSplit
  fs.riseSplitMode = exportRiseSplitMode
  fs.fadeOut = exportFadeOut
  fs.fadeOutMs = exportFadeOutMs
  fs.originalVolume = exportOriginalVolume
  fs.keyTranspose = exportKeyTranspose
  fs.autoAdvance = exportAutoAdvance
  fs.shufflePlay = exportShufflePlay
  fs.skipShortTracks = exportSkipShortTracks
  fs.loopRepeats = exportLoopRepeats
  return fs
}

/** 変更したフォーマットの設定を作業変数から書き戻して settings.json に保存する */
function saveFormatSettings(formatId = activeFormat) {
  captureFormatSettings(formatId)
  saveSettings()
}

/** OpenPiano と接続する URL。`--openpiano-url` → settings.json → 既定（http://127.0.0.1:5173/） */
let openpianoUrl = CLI_OPENPIANO_URL ?? savedSettings.openpianoUrl ?? DEFAULT_OPENPIANO_URL
/** MCP 接続方式（'stdio' | 'http'）。settings.json → 既定（stdio） */
let mcpMode = savedSettings.mcpMode ?? DEFAULT_MCP_MODE
/**
 * stdio の起動方法。'npx' = `npx -y openpiano` を子プロセス起動（OpenPiano リポジトリ不要）、
 * 'embedded' = 同梱の openpiano（node_modules/openpiano/dist/cli.js）を起動（Node.js・npx 不要）、
 * 'repo' = OpenPiano リポジトリの packages/mcp/src/cli.ts を子プロセス起動。
 * `--mcp-launch` → `--openpiano` 指定時は repo → settings.json → 既定（デスクトップ版は embedded、通常版は npx）
 */
const cliMcpLaunch =
  typeof opts['mcp-launch'] === 'string' ? String(opts['mcp-launch']).trim().toLowerCase() : null
let mcpLaunch =
  cliMcpLaunch === 'repo' || cliMcpLaunch === 'npx' || cliMcpLaunch === 'embedded'
    ? cliMcpLaunch
    : CLI_OPENPIANO_DIR != null
      ? 'repo'
      : (savedSettings.mcpLaunch ?? DEFAULT_MCP_LAUNCH)
/** stdio モードで使う OpenPiano リポジトリのパス。`--openpiano` → settings.json → 既定（../openpiano） */
let openpianoDir =
  CLI_OPENPIANO_DIR ??
  (savedSettings.openpianoDir ? resolve(savedSettings.openpianoDir) : DEFAULT_OPENPIANO_DIR)
/** stdio モードで MCP サーバー（WS ブリッジ）に使うポート。NSF2OP_MCP_PORT → settings.json → 既定（4177） */
const envMcpPort = normalizePort(process.env.NSF2OP_MCP_PORT)
let mcpPort =
  envMcpPort.ok && envMcpPort.port != null ? envMcpPort.port : (savedSettings.mcpPort ?? null)
/** http モードで接続する MCP Streamable HTTP の URL */
let mcpHttpUrl = savedSettings.mcpHttpUrl ?? DEFAULT_MCP_HTTP_URL
/** MIDI 出力（midi💾）ボタンを表示するか（settings.json の midiOut。共通設定・既定は false） */
let midiOutEnabled = savedSettings.midiOut === true

/** rise 分割の方式を表示用のラベルにする */
function riseSplitModeLabel(mode) {
  switch (mode) {
    case 'A':
      return 'A: 上昇中に +2 以上の上げ幅を含む'
    case 'B':
      return 'B: A かつ 4 フレーム以内に +6 到達'
    default:
      return 'C: A かつ 3 フレーム以内に +6 到達'
  }
}

/**
 * クライアントへ返す設定。指定フォーマット（省略時は activeFormat）の再生設定と、
 * 全フォーマット共通の接続設定をまとめて返す。
 */
function settingsPayload(formatId = activeFormat) {
  const fs = formatSettings[normalizeFormat(formatId)] ?? formatSettings[DEFAULT_FORMAT]
  return {
    ...fs,
    openpianoUrl,
    mcpMode,
    mcpLaunch,
    openpianoDir,
    mcpPort,
    mcpHttpUrl,
    midiOut: midiOutEnabled,
  }
}

/** 画面の設定ダイアログに渡す MCP 接続設定 */
function mcpConfigPayload() {
  return { mode: mcpMode, launch: mcpLaunch, openpianoDir, port: mcpPort, httpUrl: mcpHttpUrl }
}

function defaultsPayload() {
  return {
    seconds: DEFAULT_SECONDS,
    probeSeconds: PROBE_SECONDS,
    openpianoUrl: DEFAULT_OPENPIANO_URL,
    mcpMode: DEFAULT_MCP_MODE,
    mcpLaunch: DEFAULT_MCP_LAUNCH,
    openpianoDir: DEFAULT_OPENPIANO_DIR,
    mcpPort: null,
    mcpHttpUrl: DEFAULT_MCP_HTTP_URL,
    midiOut: false,
  }
}

/**
 * settings.json を書き出す（接続設定は共通、再生設定は formats.<id> にフォーマット別で保存）。
 * 再生設定を変更したときは、事前に captureFormatSettings / saveFormatSettings で書き戻すこと。
 */
function saveSettings() {
  try {
    writeFileSync(
      SETTINGS_FILE,
      JSON.stringify(
        {
          openpianoUrl,
          mcpMode,
          mcpLaunch,
          openpianoDir,
          mcpPort,
          mcpHttpUrl,
          midiOut: midiOutEnabled,
          formats: formatSettings,
        },
        null,
        2,
      ),
    )
  } catch (err) {
    console.error('設定の保存に失敗しました:', err instanceof Error ? err.message : err)
  }
}

// ---------------------------------------------------------------------------
// MCP クライアント管理
// ---------------------------------------------------------------------------
let mcp = null
let mcpConnecting = null
let mcpLastError = null
/** MCP 設定が変わるたびに増える世代。古い設定で開始した接続を破棄するために使う */
let mcpGeneration = 0

/** 現在の MCP 設定から connectOpenPiano に渡すオプションを作る */
function mcpConnectOptions() {
  if (mcpMode === 'http') return { httpUrl: mcpHttpUrl }
  if (mcpLaunch === 'embedded') {
    const options = { launch: 'embedded' }
    if (mcpPort != null) options.port = mcpPort
    return options
  }
  if (mcpLaunch === 'npx') {
    const options = { launch: 'npx' }
    if (mcpPort != null) options.port = mcpPort
    return options
  }
  const options = { openpianoDir }
  if (mcpPort != null) options.port = mcpPort
  return options
}

async function ensureMcp() {
  if (mcp) return mcp
  if (!mcpConnecting) {
    const gen = mcpGeneration
    mcpConnecting = connectOpenPiano(mcpConnectOptions())
      .then((handle) => {
        if (gen !== mcpGeneration) {
          // 接続待ちの間に設定が変わった: この接続は使わない
          handle.close().catch(() => {})
          throw new Error('MCP 接続設定が変更されました')
        }
        mcp = handle
        mcpLastError = null
        mcpConnecting = null
        return handle
      })
      .catch((err) => {
        if (gen === mcpGeneration) mcpConnecting = null
        mcpLastError = err instanceof Error ? err.message : String(err)
        throw err
      })
  }
  return mcpConnecting
}

function dropMcp() {
  if (!mcp) return
  const old = mcp
  mcp = null
  old.close().catch(() => {})
}

/**
 * 現在の MCP 接続を閉じて、今の設定で接続し直す（設定変更・再接続ボタン用）。
 * 進行中の接続があれば世代を進めて無効化する。
 */
async function restartMcp() {
  mcpGeneration++
  const old = mcp
  mcp = null
  mcpConnecting = null
  mcpLastError = null
  if (old) await old.close().catch(() => {})
  return ensureMcp()
}

/** 一時的な接続断から自動復帰するために待つ最大時間（ミリ秒） */
const TAB_RECONNECT_WAIT_MS = 20000

/** MCP の応答・エラーが「ブラウザタブ未接続／ブリッジ到達不能」由来か */
function isDisconnectedMessage(text) {
  return /No OpenPiano browser tab is connected|Failed to reach OpenPiano bridge|Lost connection to the OpenPiano browser tab|browser tab disconnected|Bridge server shut down|Connection closed|Not connected/i.test(
    String(text ?? ''),
  )
}

function isDisconnectedResult(res) {
  if (!res || typeof res !== 'object') return false
  if (res.connected === false) return true
  if (res.ok === false && isDisconnectedMessage(res.error)) return true
  return false
}

/**
 * MCP ツール呼び出し（タイムアウト付き）。失敗時は接続を破棄して次回再接続させる。
 * options.retryMs > 0 のときは、ブラウザタブ未接続・ブリッジ到達不能（または retryOnAnyError）なら
 * 期限まで少し待って再試行する（OpenPiano タブの WS 再接続・MCP 子プロセスの再起動待ち）。
 */
async function callTool(name, input = {}, timeoutMs = 5000, options = {}) {
  const retryMs = Number.isFinite(options.retryMs) && options.retryMs > 0 ? options.retryMs : 0
  const deadline = Date.now() + retryMs
  const retryIntervalMs = Number.isFinite(options.retryIntervalMs) ? options.retryIntervalMs : 500
  for (;;) {
    const handle = await ensureMcp()
    let res
    try {
      res = await Promise.race([
        handle.callTool(name, input),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`MCP 応答タイムアウト（${name}）`)), timeoutMs)),
      ])
    } catch (err) {
      dropMcp()
      const canRetry =
        retryMs > 0 &&
        Date.now() < deadline &&
        (options.retryOnAnyError === true ||
          isDisconnectedMessage(err instanceof Error ? err.message : String(err)))
      if (canRetry) {
        await sleep(Math.min(retryIntervalMs, Math.max(0, deadline - Date.now())))
        continue
      }
      throw err
    }
    if (retryMs > 0 && Date.now() < deadline && isDisconnectedResult(res)) {
      await sleep(Math.min(retryIntervalMs, Math.max(0, deadline - Date.now())))
      continue
    }
    return res
  }
}

// ---------------------------------------------------------------------------
// フェードアウト（曲の切り替え・停止時）
// ---------------------------------------------------------------------------
/** フェードアウトのステップ数（曲切り替え時の MCP 呼び出しを減らすため 4 段階の簡素なフェード） */
const FADE_OUT_STEPS = 4
/** フェードの世代トークン（新しいフェードが始まったら古いループを止める） */
let fadeOutToken = 0

/**
 * OpenPiano の出力音量を現在値から 0 まで段階的に下げる。
 * MCP の configure_player({ volume }) で OpenPiano 側の出力 GainNode を直接操作する
 * （instrument.setVolume は setTargetAtTime の時定数 9ms なので、細かく設定すると滑らかに消える）。
 * @returns {Promise<number|null>} 元の音量（復帰用）。フェードアウトしなかった場合は null
 */
async function fadeOutPlayerVolume(fadeSettings = null) {
  // 呼び出し元のフォーマットの設定（未指定なら作業変数）を使う。
  // 非同期処理（ウォッチャー等）から呼ぶときは、フォーマットの設定オブジェクトを渡して混線を防ぐ
  const fadeOn = fadeSettings ? fadeSettings.fadeOut : exportFadeOut
  const fadeMs = fadeSettings ? fadeSettings.fadeOutMs : exportFadeOutMs
  if (!fadeOn) return null
  let volume = null
  try {
    const st = await callTool('get_player_state', {}, 1500)
    if (st && st.ok !== false && Number.isFinite(st.volume)) {
      volume = Math.min(1, Math.max(0, st.volume))
    }
  } catch {
    return null
  }
  if (volume == null || volume <= 0) return null
  const token = ++fadeOutToken
  const duration = fadeMs
  // 0ms なら即座に 0 にする
  if (duration <= 0) {
    try {
      await callTool('configure_player', { volume: 0 }, 1500)
    } catch {
      // 失敗しても曲の切り替え・停止は続行する
    }
    return volume
  }
  const interval = duration / FADE_OUT_STEPS
  const startAt = Date.now()
  for (let i = 1; i <= FADE_OUT_STEPS; i++) {
    const wait = startAt + i * interval - Date.now()
    if (wait > 0) await sleep(wait)
    if (token !== fadeOutToken) return volume // 新しいフェード・復帰に任せる
    const t = i / FADE_OUT_STEPS
    // 二乗カーブで自然に消す（最後のステップは 0）
    const target = i === FADE_OUT_STEPS ? 0 : volume * (1 - t) * (1 - t)
    try {
      await callTool('configure_player', { volume: Math.round(target * 1000) / 1000 }, 1500)
    } catch {
      // 1 ステップ失敗しても続行（最後に 0 を目指す）
    }
  }
  return volume
}

/** フェードアウト前の音量に戻す（進行中のフェードがあれば止める） */
async function restorePlayerVolume(volume) {
  if (volume == null) return
  ++fadeOutToken
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await callTool('configure_player', { volume: Math.round(volume * 1000) / 1000 }, 1500)
      return
    } catch {
      // 1 回だけ再試行する（音量 0 のままにならないように）
    }
  }
}

// ---------------------------------------------------------------------------
// 再生状態・ループウォッチャー
// ---------------------------------------------------------------------------
const playback = {
  title: null,
  format: null,
  nsf: null,
  song: null,
  loop: null,
  loopMode: false,
  loopFallback: false,
  tempo: null,
  bass: null,
  delay: null,
  microMerge: null,
  tomSweeps: null,
  expression: null,
  keyTranspose: 0,
  seconds: null,
  sending: false,
  error: null,
  lastAction: null,
  /** 自動曲送りの再生キュー（{ queue, index, shuffle, skipShort, repeats, epoch }）。自動送り OFF なら null */
  autoAdvance: null,
  /** 再生キュー（{ queue, index, shuffle, skipShort, repeats, epoch }）。自動曲送り OFF でも前へ／次へ用に保持する */
  queue: null,
  /** フェードアウトを始める再生位置（秒。N 周の終わり＝N+1 周目の冒頭）。ループ未検出なら null */
  fadeAtSeconds: null,
  /** 原曲に切り替えている間のミュート前の音量（null ならミュートしていない） */
  mutedVolume: null,
  /** 最後の play_music でブラウザの自動再生制限により音声が保留された（playing: false + sound 返却）。再生開始で解除 */
  soundHeld: false,
}
const watcher = { active: false, token: 0, seeks: 0, mode: null }
/**
 * 自動曲送りの世代。stop されたら進め、進行中（送信中）の自動送り再生を無効にする。
 * 曲末での自動送りと「停止」操作が同時に起きたときに、停止後なのに次の曲が鳴り出すのを防ぐ
 */
let autoAdvanceEpoch = 0
/** 直近に取得できたプレイヤー状態（送信中で MCP を呼べないときに使う） */
let lastPlayer = null
let lastPlayerTabs = 1
/**
 * サーバー起動直後、このサーバーがまだ何も送っていないのに OpenPiano のタブで前回の曲が
 * 再生されたままになっていることがある。管理外の再生を一度だけ一時停止したかどうか
 */
let stalePlayerPaused = false

function stopWatcher() {
  watcher.token++
  watcher.active = false
  watcher.mode = null
}

/**
 * ロードした譜面の再生終了を見張るウォッチャーを開始する。
 *   - mode = 'restart-on-end'（通常のループ再生）: 再生位置が fadeAtSeconds（設定したループ回数の終わり＝
 *     次の周の冒頭）に達したらフェードアウトして停止し、先頭へ戻す。ループ未検出（fadeAtSeconds なし）は
 *     曲末で停止したのを検知したら先頭から再生し直す（seek の 800ms トランジションを避けるため連結済み）。
 *   - mode = 'next-on-end'（自動曲送り）: 再生位置が fadeAtSeconds（設定したループ回数 + 3 秒）に達したら
 *     フェードアウトして次の曲を再生する。fadeAtSeconds がない曲（ループ未検出）は曲末で停止したら次の曲へ。
 */
function startWatcher({ title, mode = 'restart-on-end', fadeAtSeconds = null, formatId = null }) {
  // 非同期ループ中もフォーマット別設定が混ざらないよう、開始時点のフォーマット設定を固定して使う
  const watchSettings = formatSettings[normalizeFormat(formatId ?? activeFormat)]
  const token = ++watcher.token
  watcher.active = true
  watcher.seeks = 0
  watcher.mode = mode

  ;(async () => {
    while (token === watcher.token) {
      let state
      try {
        state = await callTool('get_player_state', {}, 1500)
      } catch {
        await sleep(600)
        continue
      }
      if (token !== watcher.token) break
      if (!state || state.connected === false || state.ok === false) {
        await sleep(800)
        continue
      }
      if (state.title !== title) break // 別の曲がロードされた

      const atEnd = state.position_seconds >= state.duration_seconds - 0.5
      // フェードアウト位置（N 周の終わり＝N+1 周目の冒頭）に達したらフェードアウトする。
      // 自動曲送りは次の曲へ進み、通常のループ再生はそこで停止して先頭へ戻す
      if (
        typeof fadeAtSeconds === 'number' &&
        state.playing &&
        state.position_seconds >= fadeAtSeconds
      ) {
        const fadedVolume = watchSettings.fadeOut
          ? await fadeOutPlayerVolume(watchSettings)
          : null
        if (token !== watcher.token) break
        if (mode === 'next-on-end') {
          await advanceAutoQueue({ skipFade: true, restoreVolume: fadedVolume })
        } else {
          try {
            await callTool('control_playback', { action: 'pause' }, 4000, {
              retryMs: TAB_RECONNECT_WAIT_MS,
              retryOnAnyError: true,
            })
            // 次に再生したときに続きから鳴らないよう先頭へ戻す
            await callTool('control_playback', { action: 'seek', seconds: 0 }, 5000, {
              retryMs: TAB_RECONNECT_WAIT_MS,
              retryOnAnyError: true,
            })
          } catch {
            // 停止できなくてもループ監視は終了する
          } finally {
            await restorePlayerVolume(fadedVolume)
          }
        }
        break
      }
      if (!state.playing && atEnd) {
        if (mode === 'next-on-end') {
          // 自動曲送り: 曲末で停止したら次の曲を再生する（handlePlay が新しい watcher を起動する）
          await advanceAutoQueue()
          break
        }
        try {
          const res = await callTool('control_playback', { action: 'restart' })
          if (res.ok) watcher.seeks++
        } catch {
          // 次のポーリングで再試行
        }
        await sleep(500)
        continue
      }
      await sleep(250)
    }
    if (token === watcher.token) {
      watcher.active = false
      watcher.mode = null
    }
  })()
}

// ---------------------------------------------------------------------------
// 自動曲送り
// ---------------------------------------------------------------------------
/** 自動曲送りのリクエスト（body.auto）を検証して正規化する。無効なら null */
function normalizeAutoRequest(auto, defaultRepeats = exportLoopRepeats) {
  if (!auto || !Array.isArray(auto.queue) || !auto.queue.length) return null
  const queue = []
  for (const item of auto.queue) {
    if (!item || typeof item.path !== 'string' || !item.path) continue
    const song = Number(item.song)
    if (!Number.isInteger(song) || song < 1 || song > 255) continue
    queue.push({ path: item.path, song })
  }
  if (!queue.length) return null
  let index = Number.isInteger(auto.index) ? auto.index : 0
  index = Math.min(queue.length - 1, Math.max(0, index))
  return {
    queue,
    index,
    shuffle: !!auto.shuffle,
    skipShort: auto.skipShort !== false,
    repeats: normalizeLoopRepeats(auto.repeats) ?? defaultRepeats,
    /** 自動曲送りの世代（stop で進む。異なる世代の自動送り再生はキャンセルされる） */
    epoch: Number.isInteger(auto.epoch) ? auto.epoch : autoAdvanceEpoch,
  }
}

/**
 * 曲が効果音系（10 秒以下）かどうかを短時間の抽出で判定する。
 * 12 秒分の音符を抽出し、最初の音符から最後の音符の終端までが 10 秒以下なら効果音系とみなす。
 */
function measureShortTrack(file, songNo, options) {
  try {
    const format = FORMATS[normalizeFormat(options.format)]
    const r = format.extract(file, {
      song: songNo,
      seconds: SHORT_TRACK_CHECK_SECONDS,
      removeDelay: options.removeDelay,
      removeDelayExpansion: options.removeDelayExpansion,
      removeDecayEcho: options.removeDecayEcho,
      removeTomSweeps: options.removeTomSweeps,
      mergeMicroNotes: options.mergeMicroNotes,
      splitReattacks: options.splitReattacks,
      splitRise: options.riseSplit,
      riseSplitMode: options.riseSplitMode,
    })
    if (!r.notes.length) return { short: true, lengthSeconds: 0 }
    const first = r.notes.reduce((m, n) => Math.min(m, n.startFrame), Infinity)
    const last = r.notes.reduce((m, n) => Math.max(m, n.endFrame), 0)
    const lengthSeconds = (last - first) / r.playHz
    return {
      short: lengthSeconds <= SHORT_TRACK_MAX_SECONDS,
      lengthSeconds: Math.round(lengthSeconds * 1000) / 1000,
    }
  } catch {
    // 抽出できない曲は効果音扱いにせず、通常の再生でエラーを出す
    return { short: false, lengthSeconds: null }
  }
}

/**
 * シャッフル再生の再シャッフル: 直前の曲を除いた残りを並べ替え、直前の曲を末尾に置く。
 * 末尾の曲は現在の曲自身なので、次へ（k=1..n-1）では選ばれず、全曲（k=1..n）でも最後にしか出てこない。
 */
function reshuffleQueue(list, previous) {
  const others = list.filter(
    (it) => !previous || it.path !== previous.path || it.song !== previous.song,
  )
  for (let i = others.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[others[i], others[j]] = [others[j], others[i]]
  }
  return previous ? [...others, previous] : others
}

/**
 * 自動曲送り: 現在の曲が終わったら、キューの次の曲（効果音系は除外）を再生する。
 * キューは循環する。全曲が効果音系として除外された場合は自動送りを止める。
 * シャッフル再生で末尾に来たら 1 周したので、並びを再シャッフルして先頭から進む。
 */
async function advanceAutoQueue(options = {}) {
  const auto = playback.autoAdvance
  if (!auto || !Array.isArray(auto.queue) || !auto.queue.length) return
  if (playback.sending) return
  const n = auto.queue.length
  let queue = auto.queue
  let startIndex = auto.index
  if (auto.shuffle && n > 1 && auto.index === n - 1) {
    // 1 周した: 並びを再シャッフルして新しい先頭から進む（直前の曲は末尾に置く）
    queue = reshuffleQueue(auto.queue, auto.queue[auto.index])
    startIndex = -1
  }
  for (let k = 1; k <= n; k++) {
    const idx = (startIndex + k) % n
    const item = queue[idx]
    const res = await handlePlay({
      path: item.path,
      song: item.song,
      loop: true,
      // 3 秒後のフェードアウトは watcher が先に済ませている（音量は次の曲の再生後に戻す）
      skipFade: options.skipFade === true,
      restoreVolume: options.restoreVolume ?? null,
      auto: {
        queue,
        index: idx,
        shuffle: auto.shuffle,
        skipShort: auto.skipShort,
        repeats: auto.repeats,
        epoch: auto.epoch,
      },
    })
    if (res.ok && res.skipped === 'short') continue
    if (res.canceled) {
      // 送信中に停止された: 自動送りを終了する
      playback.autoAdvance = null
      return
    }
    if (!res.ok) {
      playback.autoAdvance = null
      stopWatcher()
    }
    return
  }
  // 全曲が効果音として除外された: 音量を元に戻して自動送りを止める
  await restorePlayerVolume(options.restoreVolume ?? null)
  playback.autoAdvance = null
  stopWatcher()
}

// ---------------------------------------------------------------------------
// ファイル・NSF 関連
// ---------------------------------------------------------------------------
function scanDir(dir, formatId = DEFAULT_FORMAT) {
  const format = FORMATS[normalizeFormat(formatId)]
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith(format.ext))
    .map((d) => {
      const p = join(dir, d.name)
      let bytes = 0
      try {
        bytes = statSync(p).size
      } catch {
        // 無視
      }
      return { name: d.name, path: p, bytes }
    })
    .sort((a, b) => a.name.localeCompare(b.name))
}

function isInside(base, target) {
  const rel = relative(base, target)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
}

/**
 * リクエストのパスを、そのフォーマットのベースディレクトリ内のファイルに解決する。
 * formatId を省略すると拡張子からフォーマットを推定する。
 */
function resolveFormatFile(inputPath, formatId = null) {
  const raw = String(inputPath ?? '')
  const format = FORMATS[formatId != null ? normalizeFormat(formatId) : formatFromPath(raw)]
  const base = BASE_DIRS[format.id]
  if (!raw) throw new Error(`${format.label} ファイルが指定されていません。`)
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  if (!abs.toLowerCase().endsWith(format.ext)) throw new Error(`${format.label} ファイルではありません。`)
  if (!isInside(base, abs)) throw new Error(`選択中のディレクトリ内の ${format.label} のみ指定できます。`)
  if (!existsSync(abs) || !statSync(abs).isFile()) {
    throw new Error(`${format.label} ファイルが見つかりません: ${abs}`)
  }
  return abs
}

/** ファイルを読み、拡張子に応じたヘッダ解析結果を返す（NSF / GBS 共通） */
function readFileInfo(filePath) {
  const formatId = formatFromPath(filePath)
  const format = FORMATS[formatId]
  const file = new Uint8Array(readFileSync(filePath))
  const info = format.parseFile(file)
  return { file, info, formatId, format }
}

// ---------------------------------------------------------------------------
// 原曲（NSF の音）のレンダリング
// 同梱の NSF エミュレータ（@xromdev/nsf）で波形を作り、WAV（16bit PCM）として返す。
// 外部の NSF プレイヤーや追加のバイナリは不要。
const ORIGINAL_AUDIO_SAMPLE_RATE = 44100
/** 原曲をレンダリングする既定の長さ（秒）。曲が短ければ末尾の無音は切り落とす */
const ORIGINAL_AUDIO_DEFAULT_SECONDS = 300
const ORIGINAL_AUDIO_MAX_SECONDS = 600
/** 末尾の無音とみなす振幅（これ以下が続いたら曲の終わり） */
const ORIGINAL_AUDIO_SILENCE = 0.003
/** 曲の終わりの後に残す余韻（秒） */
const ORIGINAL_AUDIO_TAIL_SECONDS = 2

/** Float32 のモノラル波形を 16bit PCM の WAV バイト列にする */
function encodeWav16(samples, sampleRate) {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // fmt チャンクサイズ
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // モノラル
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28) // 1 秒あたりのバイト数
  buf.writeUInt16LE(2, 32) // ブロックサイズ
  buf.writeUInt16LE(16, 34) // ビット深度
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    buf.writeInt16LE(Math.round(s * 32767), 44 + i * 2)
  }
  return buf
}

/** 2A03 の周期レジスタ（周波数 = 基準 / (period + 1)）。キー追従で周期を補正する */
const PERIOD_REGISTERS = {
  0x4002: { channel: 'pulse1', part: 'low' },
  0x4003: { channel: 'pulse1', part: 'high' },
  0x4006: { channel: 'pulse2', part: 'low' },
  0x4007: { channel: 'pulse2', part: 'high' },
  0x400a: { channel: 'triangle', part: 'low' },
  0x400b: { channel: 'triangle', part: 'high' },
}
/** APU のチャンネル周期を直接設定する（レジスタ経由の副作用なしで正しい周期にする） */
function setChannelPeriod(apu, channel, period) {
  if (channel === 'triangle') {
    apu.triangle.period = period
    apu.retuneTriangle()
    return
  }
  const p = apu.pulses[channel === 'pulse1' ? 0 : 1]
  p.period = period
  apu.retunePulse(p)
}

/**
 * 原曲をレンダリングする。semitones はキーの上下（半音）。
 * キーは音程レジスタの周期を補正して変える（テンポは変えない。ノイズ・DMC は対象外）。
 */
function renderOriginalSamples(file, song, seconds, { sampleRate, semitones = 0 }) {
  const ratio = Math.pow(2, semitones / 12)
  const periods = {
    pulse1: { low: 0, high: 0 },
    pulse2: { low: 0, high: 0 },
    triangle: { low: 0, high: 0 },
  }
  let player = null
  const onWrite = (w) => {
    if (!player || semitones === 0) return
    const reg = PERIOD_REGISTERS[w.address]
    if (!reg) return
    const st = periods[reg.channel]
    if (reg.part === 'low') st.low = w.value
    else st.high = w.value & 0x07
    const period = (st.high << 8) | st.low
    // 周波数を ratio 倍にする → 周期は (period + 1) / ratio - 1
    const corrected = Math.max(0, Math.min(0x7ff, Math.round((period + 1) / ratio) - 1))
    // レジスタを書き直すと長さカウンタ・エンベロープ・位相もリセットされるため、
    // APU 内部の周期だけを差し替える
    setChannelPeriod(player.apu, reg.channel, corrected)
  }
  player = new NsfPlayer(file, { sampleRate, onWrite })
  player.start(song)
  const out = new Float32Array(Math.round(seconds * sampleRate))
  player.render(out)
  return out
}

/** 最後にレンダリングした原曲の WAV（シーク時の Range リクエストで再レンダリングしないための 1 件キャッシュ） */
let originalAudioCache = { key: null, wav: null }

/** GBS の原曲を song 番の曲として seconds 秒レンダリングする（モノラル Float32） */
function renderGbsOriginalSamples(file, song, seconds, { sampleRate }) {
  const core = loadGbsCore()
  return core.renderPcm(file, song - 1, seconds, sampleRate)
}

/**
 * 原曲（NSF / GBS）を song 番の曲として seconds 秒レンダリングし、WAV を返す。
 * ドライバが止まった後の無音は切り落として、曲が短いときの待ち時間・転送量を減らす。
 */
function handleOriginalAudio(query) {
  const cacheKey = query.toString()
  if (originalAudioCache.key === cacheKey && originalAudioCache.wav) {
    return originalAudioCache.wav
  }
  const rawPath = query.get('path')
  const formatId = formatFromPath(rawPath)
  const abs = resolveFormatFile(rawPath, formatId)
  const { file, info } = readFileInfo(abs)
  const songNo = Number(query.get('song') ?? info.startSong)
  if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
    throw new Error('曲番号が不正です。')
  }
  if (songNo > info.songs) {
    throw new Error(`曲番号 ${songNo} は範囲外です（この曲集は全 ${info.songs} 曲）。`)
  }
  // seconds 未指定（null）を Number(null)=0 として扱わないよう、空のときは既定値にする
  const rawSeconds = query.get('seconds')
  const requested = rawSeconds == null || rawSeconds === '' ? NaN : Number(rawSeconds)
  const seconds = Math.min(
    ORIGINAL_AUDIO_MAX_SECONDS,
    Math.max(1, Number.isFinite(requested) ? requested : ORIGINAL_AUDIO_DEFAULT_SECONDS),
  )
  // キー（半音）は URL から。省略時は原調（GBS は原曲プレビューのキー変更に対応していない）
  const semitones = formatId === 'nsf' ? clampKeyTranspose(query.get('key') ?? 0) : 0
  const samples =
    formatId === 'gbs'
      ? renderGbsOriginalSamples(file, songNo, seconds, { sampleRate: ORIGINAL_AUDIO_SAMPLE_RATE })
      : renderOriginalSamples(file, songNo, seconds, {
          sampleRate: ORIGINAL_AUDIO_SAMPLE_RATE,
          semitones,
        })
  // 末尾の無音を探す
  let last = samples.length - 1
  while (last > 0 && Math.abs(samples[last]) < ORIGINAL_AUDIO_SILENCE) last--
  const tail = Math.round(ORIGINAL_AUDIO_SAMPLE_RATE * ORIGINAL_AUDIO_TAIL_SECONDS)
  const length = Math.min(samples.length, last + 1 + tail)
  const wav = encodeWav16(samples.subarray(0, length), ORIGINAL_AUDIO_SAMPLE_RATE)
  originalAudioCache = { key: cacheKey, wav }
  return wav
}

// ---------------------------------------------------------------------------
// お気に入り（サーバー側の favorites.json に永続化。v2 は BASE_DIR からの相対パスで管理）
//
//   v2: { version: 2, index: "relative", favorites: [{ file, song, nsfTitle, artist, addedAt }] }
//       file は BASE_DIR からの相対パス（/ 区切り。直下の NSF ならファイル名のみ）。
//       ディレクトリごと移動しても、同じ相対パスに NSF があればお気に入りが有効になる。
//   v1（旧形式）: favorites[].path に絶対パスを保存していた。起動時に v2 へ自動移行し、
//       元ファイルを favorites.json.v1.bak にバックアップする（お気に入りは消さない）。
// ---------------------------------------------------------------------------
const FAVORITES_FILE = join(DATA_DIR, 'favorites.json')
const FAVORITES_VERSION = 2

/** そのフォーマットのベースディレクトリからの相対パス（/ 区切り）に変換する（保存用インデックス） */
function toRelativeFile(absPath, formatId = DEFAULT_FORMAT) {
  return relative(BASE_DIRS[normalizeFormat(formatId)], absPath).split(/[\\/]+/).join('/')
}

/** 保存用の相対パスを、そのフォーマットの現在のベースディレクトリ内の絶対パスに解決する */
function toAbsoluteFile(file, formatId = DEFAULT_FORMAT) {
  return resolve(BASE_DIRS[normalizeFormat(formatId)], ...String(file).split('/'))
}

/**
 * favorites.json を読み込む。
 * v2 の file（相対パス）と、v1 の path（絶対パス）の両方を受け付ける。
 * v1 の path は現在の BASE_DIR 内なら相対パスへ、BASE_DIR 外ならファイル名へ移行する。
 * @returns {{ favorites: Array<{ file: string, song: number, nsfTitle: string, artist: string, addedAt: string|null }>, migrated: boolean }}
 */
function loadFavorites() {
  try {
    if (!existsSync(FAVORITES_FILE)) return { favorites: [], migrated: false }
    const raw = JSON.parse(readFileSync(FAVORITES_FILE, 'utf8'))
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.favorites) ? raw.favorites : []
    let migrated = !(raw && raw.version === FAVORITES_VERSION && raw.index === 'relative')
    const seen = new Set()
    const out = []
    for (const f of list) {
      if (!f || !Number.isInteger(f.song) || f.song < 1) continue
      // フォーマットは旧形式（未指定）なら NSF として扱う
      const formatId = FORMATS[f.format] ? f.format : 'nsf'
      let file = null
      if (typeof f.file === 'string' && f.file.trim()) {
        // v2 の相対パス（\ 区切りで書かれていても受け付ける）
        file = f.file.trim().replace(/\\/g, '/')
      } else if (typeof f.path === 'string' && f.path.trim()) {
        // v1 の絶対パス → そのフォーマットの BASE_DIR からの相対パスへ移行（BASE_DIR 外ならファイル名のみ）
        const abs = resolve(f.path)
        const base = BASE_DIRS[formatId]
        file = isInside(base, abs) ? toRelativeFile(abs, formatId) : f.path.split(/[\\/]/).pop()
        migrated = true
      }
      if (!file) continue
      const key = favoriteKey(file, Number(f.song), formatId)
      if (seen.has(key)) continue // 移行で同じ曲が重複した場合は最初の 1 件を残す
      seen.add(key)
      out.push({
        format: formatId,
        file,
        song: f.song,
        nsfTitle: typeof f.nsfTitle === 'string' ? f.nsfTitle : '',
        artist: typeof f.artist === 'string' ? f.artist : '',
        addedAt: typeof f.addedAt === 'string' ? f.addedAt : null,
      })
    }
    return { favorites: out, migrated }
  } catch {
    return { favorites: [], migrated: false }
  }
}

const loadedFavorites = loadFavorites()
const favorites = loadedFavorites.favorites
if (loadedFavorites.migrated) {
  // 旧形式からの移行時は、元のファイルをバックアップしてから v2 形式で保存し直す
  try {
    const backup = `${FAVORITES_FILE}.v1.bak`
    if (existsSync(FAVORITES_FILE) && !existsSync(backup)) {
      copyFileSync(FAVORITES_FILE, backup)
    }
  } catch (err) {
    console.error('お気に入りのバックアップに失敗しました:', err instanceof Error ? err.message : err)
  }
  try {
    writeFileSync(
      FAVORITES_FILE,
      JSON.stringify({ version: FAVORITES_VERSION, index: 'relative', favorites }, null, 2),
    )
  } catch (err) {
    console.error('お気に入りの移行保存に失敗しました:', err instanceof Error ? err.message : err)
  }
}

function pathKey(p) {
  return String(p).toLowerCase()
}

function favoriteKey(file, song, formatId = DEFAULT_FORMAT) {
  return normalizeFormat(formatId) + '#' + pathKey(file) + '#' + Number(song)
}

function saveFavorites() {
  try {
    writeFileSync(
      FAVORITES_FILE,
      JSON.stringify({ version: FAVORITES_VERSION, index: 'relative', favorites }, null, 2),
    )
  } catch (err) {
    console.error('お気に入りの保存に失敗しました:', err instanceof Error ? err.message : err)
  }
}

/** クライアント向けに、そのフォーマットの現在の BASE_DIR での絶対パス・ファイル名・有無を付けて返す */
function favoritesForClient(files, formatId = DEFAULT_FORMAT) {
  const fmt = normalizeFormat(formatId)
  const byFile = new Map()
  for (const f of files) byFile.set(pathKey(toRelativeFile(f.path, fmt)), f)
  return favorites
    .filter((f) => f.format === fmt)
    .map((f) => {
      const found = byFile.get(pathKey(f.file))
      return {
        ...f,
        path: found ? found.path : toAbsoluteFile(f.file, fmt),
        name: f.file.split('/').pop(),
        available: !!found,
      }
    })
}

function handleFavorite(body) {
  let abs
  const formatId = normalizeFormat(body.format ?? formatFromPath(body.path))
  try {
    abs = resolveFormatFile(body.path, formatId)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  const songNo = Number(body.song)
  if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
    return { ok: false, error: '曲番号が不正です。' }
  }
  // 保存するインデックスはそのフォーマットの BASE_DIR からの相対パス（v2）
  const file = toRelativeFile(abs, formatId)
  const key = favoriteKey(file, songNo, formatId)
  const index = favorites.findIndex((f) => favoriteKey(f.file, f.song, f.format) === key)
  const want = typeof body.favorite === 'boolean' ? body.favorite : index < 0

  let changed = false
  if (want && index < 0) {
    let nsfTitle = ''
    let artist = ''
    try {
      const { info } = readFileInfo(abs)
      nsfTitle = info.title || ''
      artist = info.artist || ''
    } catch {
      // タイトルが取れなくても登録はできる
    }
    favorites.push({
      format: formatId,
      file,
      song: songNo,
      nsfTitle,
      artist,
      addedAt: new Date().toISOString(),
    })
    changed = true
  } else if (!want && index >= 0) {
    favorites.splice(index, 1)
    changed = true
  }
  if (changed) saveFavorites()
  return {
    ok: true,
    favorites: favoritesForClient(scanDir(BASE_DIRS[formatId], formatId), formatId),
  }
}

// ---------------------------------------------------------------------------
// API ハンドラー
// ---------------------------------------------------------------------------
async function collectState(formatId = DEFAULT_FORMAT) {
  let player = null
  let connected = false
  let tabs = 0
  let error = mcpLastError
  if (playback.sending) {
    // 送信中（play_music の応答待ち）は MCP に get_player_state を投げない。
    // MCP サーバーはリクエストを直列に処理するため、送信中の割り込みはタイムアウト → dropMcp() を招き、
    // 進行中の play_music を壊す（大きな曲で「No OpenPiano browser tab is connected」になる）。
    // 前回取得したプレイヤー状態を返す。
    connected = !!mcp
    tabs = connected ? lastPlayerTabs : 0
    player = lastPlayer
  } else if (mcpConnecting && !mcp) {
    // MCP サーバーの起動待ち（npx の初回ダウンロードなど）。/api/state を待たせず未接続として返す
    connected = false
    tabs = 0
    player = null
    error = null
  } else {
    try {
      const st = await callTool('get_player_state', {}, 2500)
      if (st && st.connected === false) {
        connected = false
        tabs = 0
        lastPlayer = null
        lastPlayerTabs = 0
      } else if (st && st.ok !== false) {
        // 起動直後（まだ何も送っていない）に前回の曲が再生中のままなら、一度だけ一時停止する。
        // このサーバーが管理していない再生を止めて、GUI の再生ボタンから選択中の曲を再生できるようにする
        if (!stalePlayerPaused && !playback.title && st.playing) {
          try {
            const paused = await callTool('control_playback', { action: 'pause' }, 1500)
            if (paused && paused.ok !== false) {
              stalePlayerPaused = true
              st.playing = false
            }
          } catch {
            // 次のポーリングで再試行する
          }
        }
        // OpenPiano で実際に再生が始まったら、音声保留の状態は解除
        if (st.playing) playback.soundHeld = false
        connected = true
        tabs = st.connected_tabs ?? 1
        player = {
          title: st.title,
          composer: st.composer,
          notes: st.notes,
          duration_seconds: st.duration_seconds,
          position_seconds: st.position_seconds,
          playing: st.playing,
          camera: st.camera,
          speed: st.speed,
          volume: st.volume,
          hands: st.hands,
          cinema: st.cinema,
        }
        lastPlayer = player
        lastPlayerTabs = tabs
        error = null
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err)
      if (mcpLastError) error = mcpLastError
    }
  }

  const fmt = normalizeFormat(formatId)
  // 最後に表示を要求されたフォーマット（format 未指定の旧 API 呼び出しの既定に使う）
  activeFormat = fmt
  const files = scanDir(BASE_DIRS[fmt], fmt)

  return {
    ok: true,
    desktop: DESKTOP_MODE,
    format: fmt,
    formats: FORMAT_LIST,
    baseDir: BASE_DIRS[fmt],
    dirs: BASE_DIRS,
    files,
    favorites: favoritesForClient(files, fmt),
    mcp: {
      ready: !!mcp,
      mode: mcp?.mode ?? null,
      launch: mcp?.launch ?? null,
      connecting: !!mcpConnecting && !mcp,
      connected,
      tabs,
      error: connected || (mcpConnecting && !mcp) ? null : error,
    },
    embeddedViewer: {
      available: !!resolveOpenPianoWebDist(),
      path: '/openpiano/',
      bridgePort: mcpPort ?? DEFAULT_MCP_BRIDGE_PORT,
    },
    player,
    playback: {
      title: playback.title,
      format: playback.format,
      nsf: playback.nsf,
      song: playback.song,
      loop: playback.loop,
      loopFallback: playback.loopFallback,
      tempo: playback.tempo,
      bass: playback.bass,
      delay: playback.delay,
      decayEcho: playback.decayEcho,
      microMerge: playback.microMerge,
      tomSweeps: playback.tomSweeps,
      expression: playback.expression,
      autoAdvance: playback.autoAdvance
        ? {
            index: playback.autoAdvance.index,
            total: playback.autoAdvance.queue.length,
            shuffle: playback.autoAdvance.shuffle,
            repeats: playback.autoAdvance.repeats,
            skipShort: playback.autoAdvance.skipShort,
          }
        : null,
      queue: playback.queue
        ? {
            index: playback.queue.index,
            total: playback.queue.queue.length,
            shuffle: playback.queue.shuffle,
          }
        : null,
      fadeAtSeconds: playback.fadeAtSeconds,
      keyTranspose: playback.keyTranspose,
      soundHeld: !!playback.soundHeld,
      sending: playback.sending,
      error: playback.error,
      lastAction: playback.lastAction,
    },
    watcher: { active: watcher.active, seeks: watcher.seeks, mode: watcher.mode },
    openpianoUrl,
    mcpConfig: mcpConfigPayload(),
    settings: settingsPayload(fmt),
    defaults: defaultsPayload(),
  }
}

/**
 * OpenPiano の URL・MCP 接続設定を変更して保存し、MCP 設定が変わった（または reconnect: true）なら再接続する。
 * body: { openpianoUrl?, mcpMode?: 'stdio'|'http', mcpLaunch?: 'npx'|'repo', openpianoDir?, mcpPort?: number|null, mcpHttpUrl?, reconnect?: boolean, reset?: true }
 */
async function handleMcpSettings(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  const next = { openpianoUrl, mcpMode, mcpLaunch, openpianoDir, mcpPort, mcpHttpUrl }
  if (body.reset === true) {
    next.openpianoUrl = DEFAULT_OPENPIANO_URL
    next.mcpMode = DEFAULT_MCP_MODE
    next.mcpLaunch = DEFAULT_MCP_LAUNCH
    next.openpianoDir = DEFAULT_OPENPIANO_DIR
    next.mcpPort = null
    next.mcpHttpUrl = DEFAULT_MCP_HTTP_URL
  } else {
    if (body.openpianoUrl != null) {
      const v = String(body.openpianoUrl).trim()
      if (!isValidHttpUrl(v)) {
        return {
          ok: false,
          error: 'OpenPiano の URL は http:// または https:// で始まる正しい URL を指定してください。',
        }
      }
      next.openpianoUrl = v
    }
    if (body.mcpMode != null) {
      const v = String(body.mcpMode).trim().toLowerCase()
      if (v !== 'stdio' && v !== 'http') {
        return { ok: false, error: 'MCP 接続方式は stdio または http を指定してください。' }
      }
      next.mcpMode = v
    }
    if (body.mcpLaunch != null) {
      const v = String(body.mcpLaunch).trim().toLowerCase()
      if (v !== 'npx' && v !== 'repo' && v !== 'embedded') {
        return { ok: false, error: 'stdio の起動方法は npx・embedded（同梱）・repo を指定してください。' }
      }
      next.mcpLaunch = v
    }
    if (body.openpianoDir != null) {
      const v = String(body.openpianoDir).trim()
      if (next.mcpLaunch === 'npx' || next.mcpLaunch === 'embedded') {
        // npx・embedded 起動ではリポジトリを使わないので、パスが存在しなくても／空でもエラーにしない
        if (v) next.openpianoDir = isAbsolute(v) ? resolve(v) : resolve(ROOT_DIR, v)
      } else {
        if (!v) return { ok: false, error: 'OpenPiano リポジトリのパスを指定してください。' }
        const dir = isAbsolute(v) ? resolve(v) : resolve(ROOT_DIR, v)
        if (!existsSync(join(dir, 'packages', 'mcp', 'src', 'cli.ts'))) {
          return {
            ok: false,
            error: `OpenPiano リポジトリが見つかりません（packages/mcp/src/cli.ts がない）: ${dir}。起動方法を npx にするか、正しいパスを指定してください。`,
          }
        }
        next.openpianoDir = dir
      }
    }
    if (body.mcpPort !== undefined) {
      const p = normalizePort(body.mcpPort)
      if (!p.ok) {
        return {
          ok: false,
          error: `ブリッジポートは 1〜${65535} の整数で指定してください（空欄で既定 ${DEFAULT_MCP_BRIDGE_PORT}）。`,
        }
      }
      next.mcpPort = p.port
    }
    if (body.mcpHttpUrl != null) {
      const v = String(body.mcpHttpUrl).trim()
      if (!isValidHttpUrl(v)) {
        return {
          ok: false,
          error: 'MCP HTTP URL は http:// または https:// で始まる正しい URL を指定してください。',
        }
      }
      next.mcpHttpUrl = v
    }
  }

  // repo 起動（stdio）で保存するときはリポジトリが実在することを確認する
  if (
    next.mcpMode === 'stdio' &&
    next.mcpLaunch === 'repo' &&
    !existsSync(join(next.openpianoDir, 'packages', 'mcp', 'src', 'cli.ts'))
  ) {
    return {
      ok: false,
      error: `OpenPiano リポジトリが見つかりません（packages/mcp/src/cli.ts がない）: ${next.openpianoDir}。起動方法を npx にするか、正しいパスを指定してください。`,
    }
  }

  const mcpChanged =
    next.mcpMode !== mcpMode ||
    next.mcpLaunch !== mcpLaunch ||
    next.openpianoDir !== openpianoDir ||
    next.mcpPort !== mcpPort ||
    next.mcpHttpUrl !== mcpHttpUrl
  const urlChanged = next.openpianoUrl !== openpianoUrl
  const shouldReconnect = mcpChanged || body.reconnect === true
  if (body.reset !== true && !mcpChanged && !urlChanged && body.reconnect !== true) {
    return { ok: false, error: '変更する設定がありません。' }
  }

  openpianoUrl = next.openpianoUrl
  mcpMode = next.mcpMode
  mcpLaunch = next.mcpLaunch
  openpianoDir = next.openpianoDir
  mcpPort = next.mcpPort
  mcpHttpUrl = next.mcpHttpUrl
  saveSettings()

  let reconnectError = null
  if (shouldReconnect) {
    try {
      await restartMcp()
    } catch (err) {
      reconnectError = err instanceof Error ? err.message : String(err)
    }
  }
  return {
    ok: true,
    openpianoUrl,
    mcpConfig: mcpConfigPayload(),
    defaults: defaultsPayload(),
    settings: settingsPayload(formatId),
    reconnect: shouldReconnect,
    reconnectError,
  }
}

/** マスター音量・ベース／その他のエクスポート音量（0..1）を変更して保存する */
function handleVolumes(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  let masterVolume = null
  let bassVolume = null
  let otherVolume = null
  if (body.masterVolume != null) {
    const v = Number(body.masterVolume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: 'マスター音量は 0〜1 の数値で指定してください。' }
    }
    masterVolume = Math.round(v * 1000) / 1000
  }
  if (body.bassVolume != null) {
    const v = Number(body.bassVolume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: 'ベース音量は 0〜1 の数値で指定してください。' }
    }
    bassVolume = Math.round(v * 1000) / 1000
  }
  if (body.otherVolume != null) {
    const v = Number(body.otherVolume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: 'その他の音量は 0〜1 の数値で指定してください。' }
    }
    otherVolume = Math.round(v * 1000) / 1000
  }
  let originalVolume = null
  if (body.originalVolume != null) {
    const v = Number(body.originalVolume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: '原曲の音量は 0〜1 の数値で指定してください。' }
    }
    originalVolume = Math.round(v * 1000) / 1000
  }
  if (body.volume != null) {
    // 旧 API 互換: 全体音量としてベース・その他の両方に設定
    const v = Number(body.volume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: '音量は 0〜1 の数値で指定してください。' }
    }
    bassVolume = otherVolume = Math.round(v * 1000) / 1000
  }
  if (masterVolume == null && bassVolume == null && otherVolume == null && originalVolume == null) {
    return {
      ok: false,
      error: 'masterVolume・bassVolume・otherVolume・originalVolume のいずれかを指定してください。',
    }
  }
  if (masterVolume != null) exportMasterVolume = masterVolume
  if (bassVolume != null) exportBassVolume = bassVolume
  if (otherVolume != null) exportOtherVolume = otherVolume
  if (originalVolume != null) exportOriginalVolume = originalVolume
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** 音の長さ倍率（0.1〜2）を変更して保存する */
function handleDuration(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  const v = Number(body.durationScale ?? body.scale)
  if (!Number.isFinite(v) || v < 0.1 || v > 2) {
    return { ok: false, error: '音の長さ倍率は 0.1〜2 の数値で指定してください。' }
  }
  exportDurationScale = clampDurationScale(v)
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** レガートカット対象外のしきい値（0.5〜4 拍。4分音符 = 1）を変更して保存する */
function handleThreshold(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  const v = Number(body.lengthThreshold ?? body.threshold)
  if (!Number.isFinite(v) || v < 0.5 || v > 4) {
    return { ok: false, error: 'しきい値は 0.5〜4 の数値で指定してください（4分音符 = 1）。' }
  }
  exportLengthThreshold = clampLengthThreshold(v)
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** キーの上下（半音、-12〜12 の整数）を変更して保存する */
function handleKey(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  if (body.keyTranspose == null) {
    return { ok: false, error: 'keyTranspose を指定してください。' }
  }
  const v = Number(body.keyTranspose)
  if (!Number.isFinite(v) || v < -12 || v > 12) {
    return { ok: false, error: 'キーの上下は -12〜12 の整数（半音）で指定してください。' }
  }
  exportKeyTranspose = clampKeyTranspose(v)
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** 自動曲送り・シャッフル再生・効果音除外・ループ回数の設定を変更して保存する */
function handleAutoAdvance(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  const boolKeys = ['autoAdvance', 'shufflePlay', 'skipShortTracks']
  let changed = false
  for (const key of boolKeys) {
    if (body[key] == null) continue
    if (typeof body[key] !== 'boolean') {
      return { ok: false, error: `${key} は true または false で指定してください。` }
    }
    changed = true
  }
  let repeats = null
  // loopRepeats（新）と autoLoopRepeats（旧クライアント互換）の両方を受け付ける
  const rawRepeats = body.loopRepeats ?? body.autoLoopRepeats
  if (rawRepeats != null) {
    repeats = normalizeLoopRepeats(rawRepeats)
    if (repeats == null) {
      return {
        ok: false,
        error: `ループ回数は ${LOOP_REPEATS_MIN}〜${LOOP_REPEATS_MAX} の整数で指定してください。`,
      }
    }
    changed = true
  }
  if (!changed) {
    return {
      ok: false,
      error: 'autoAdvance / shufflePlay / skipShortTracks / loopRepeats のいずれかを指定してください。',
    }
  }
  if (body.autoAdvance != null) exportAutoAdvance = body.autoAdvance
  if (body.shufflePlay != null) exportShufflePlay = body.shufflePlay
  if (body.skipShortTracks != null) exportSkipShortTracks = body.skipShortTracks
  if (repeats != null) exportLoopRepeats = repeats
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/**
 * 抽出時の音符整理（ディレイ除去・下降スイープ除去・微小音符の融合・同音再アタックの分割・音量上昇による同音分割）を変更して保存する。
 * removeDelay（2chディレイ除去のマスター）/ removeDelayExpansion（拡張音源も対象）/ removeDecayEcho（同一ch内の減衰ディレイ）/ removeTomSweeps / mergeMicroNotes /
 * splitReattacks / riseSplit（真偽値）と riseSplitMode（'A' | 'B' | 'C'）のうち指定されたもの（複数可）を更新する。
 */
function handleNoteEdit(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  const boolKeys = [
    'removeDelay',
    'removeDelayExpansion',
    'removeDecayEcho',
    'removeTomSweeps',
    'mergeMicroNotes',
    'splitReattacks',
    'riseSplit',
  ]
  let changed = false
  for (const key of boolKeys) {
    if (body[key] == null) continue
    if (typeof body[key] !== 'boolean') {
      return { ok: false, error: `${key} は true または false で指定してください。` }
    }
    changed = true
  }
  let riseMode = null
  if (body.riseSplitMode != null) {
    const v = String(body.riseSplitMode).trim().toUpperCase()
    if (!RISE_SPLIT_MODES.includes(v)) {
      return {
        ok: false,
        error: `riseSplitMode は ${RISE_SPLIT_MODES.join(' / ')} のいずれかを指定してください。`,
      }
    }
    riseMode = v
    changed = true
  }
  if (!changed) {
    return {
      ok: false,
      error: 'removeDelay / removeDelayExpansion / removeDecayEcho / removeTomSweeps / mergeMicroNotes / splitReattacks / riseSplit / riseSplitMode のいずれかを指定してください。',
    }
  }
  if (body.removeDelay != null) exportRemoveDelay = body.removeDelay
  if (body.removeDelayExpansion != null) {
    exportRemoveDelayExpansion = body.removeDelayExpansion
  }
  if (body.removeDecayEcho != null) exportRemoveDecayEcho = body.removeDecayEcho
  if (body.removeTomSweeps != null) exportRemoveTomSweeps = body.removeTomSweeps
  if (body.mergeMicroNotes != null) exportMergeMicroNotes = body.mergeMicroNotes
  if (body.splitReattacks != null) exportSplitReattacks = body.splitReattacks
  if (body.riseSplit != null) exportRiseSplit = body.riseSplit
  if (riseMode != null) exportRiseSplitMode = riseMode
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の設定を変更して保存する */
function handleExpression(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  if (body.pianoExpression != null) {
    if (typeof body.pianoExpression !== 'boolean') {
      return { ok: false, error: 'pianoExpression は true または false で指定してください。' }
    }
    exportPianoExpression = body.pianoExpression
  }
  if (body.pianoDynamic != null) {
    const v = String(body.pianoDynamic)
    if (!PIANO_DYNAMICS.includes(v)) {
      return {
        ok: false,
        error: `pianoDynamic は ${PIANO_DYNAMICS.join(' / ')} のいずれかを指定してください。`,
      }
    }
    exportPianoDynamic = v
  }
  if (body.pianoContrast != null) {
    const v = Number(body.pianoContrast)
    if (!Number.isFinite(v) || v < PIANO_CONTRAST_MIN || v > PIANO_CONTRAST_MAX) {
      return {
        ok: false,
        error: `pianoContrast は ${PIANO_CONTRAST_MIN}〜+${PIANO_CONTRAST_MAX} の数値（%）で指定してください。`,
      }
    }
    exportPianoContrast = clampPianoContrast(v)
  }
  if (body.sustainPedal != null) {
    if (typeof body.sustainPedal !== 'boolean') {
      return { ok: false, error: 'sustainPedal は true または false で指定してください。' }
    }
    exportSustainPedal = body.sustainPedal
  }
  if (body.pedalStyle != null) {
    const v = String(body.pedalStyle)
    if (!PEDAL_STYLES.includes(v)) {
      return {
        ok: false,
        error: `pedalStyle は ${PEDAL_STYLES.join(' / ')} のいずれかを指定してください。`,
      }
    }
    exportPedalStyle = v
  }
  if (body.timingHumanizeMs != null) {
    const v = Number(body.timingHumanizeMs)
    if (!Number.isFinite(v) || v < 0 || v > MAX_TIMING_HUMANIZE_MS) {
      return {
        ok: false,
        error: `timingHumanizeMs は 0〜${MAX_TIMING_HUMANIZE_MS} の数値で指定してください。`,
      }
    }
    exportTimingHumanizeMs = clampTimingHumanizeMs(v)
  }
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** 曲の切り替え・停止時のフェードアウト設定を変更して保存する（次の切り替え・停止から反映） */
function handleFade(body) {
  const formatId = normalizeFormat(body.format ?? activeFormat)
  loadFormatSettings(formatId)
  if (body.fadeOut == null && body.fadeOutMs == null) {
    return { ok: false, error: 'fadeOut または fadeOutMs を指定してください。' }
  }
  if (body.fadeOut != null) {
    if (typeof body.fadeOut !== 'boolean') {
      return { ok: false, error: 'fadeOut は true または false で指定してください。' }
    }
    exportFadeOut = body.fadeOut
  }
  if (body.fadeOutMs != null) {
    const v = Number(body.fadeOutMs)
    if (!Number.isFinite(v) || v < 0 || v > MAX_FADE_OUT_MS) {
      return { ok: false, error: `fadeOutMs は 0〜${MAX_FADE_OUT_MS} の数値で指定してください。` }
    }
    exportFadeOutMs = clampFadeOutMs(v)
  }
  saveFormatSettings(formatId)
  return { ok: true, settings: settingsPayload(formatId) }
}

/** MIDI 出力（midi💾）ボタンの表示設定を変更して保存する */
function handleMidiOut(body) {
  if (typeof body.midiOut !== 'boolean') {
    return { ok: false, error: 'midiOut は true または false で指定してください。' }
  }
  const formatId = normalizeFormat(body.format ?? activeFormat)
  midiOutEnabled = body.midiOut
  saveSettings()
  return { ok: true, midiOut: midiOutEnabled, settings: settingsPayload(formatId) }
}

function handleNsfInfo(query) {
  try {
    const formatHint = query.get('format')
    const abs = resolveFormatFile(
      query.get('path'),
      formatHint != null && formatHint !== '' ? normalizeFormat(formatHint) : null,
    )
    const { info, formatId } = readFileInfo(abs)
    return {
      ok: true,
      format: formatId,
      path: abs,
      name: abs.split(/[\\/]/).pop(),
      title: info.title || '',
      artist: info.artist || '',
      copyright: info.copyright || '',
      songs: info.songs,
      startSong: info.startSong,
      playHz: info.playHz,
      region: info.region,
      loadAddress: '0x' + info.loadAddress.toString(16).toUpperCase(),
      initAddress: '0x' + info.initAddress.toString(16).toUpperCase(),
      playAddress: '0x' + info.playAddress.toString(16).toUpperCase(),
      expansion: info.expansion ?? [],
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function handleDir(body) {
  const raw = String(body.dir ?? '').trim()
  const formatId = normalizeFormat(body.format)
  if (!raw) return { ok: false, error: 'ディレクトリを入力してください。' }
  const dir = isAbsolute(raw) ? resolve(raw) : resolve(ROOT_DIR, raw)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: `ディレクトリが見つかりません: ${dir}` }
  }
  BASE_DIRS[formatId] = dir
  return { ok: true, format: formatId, baseDir: dir, files: scanDir(dir, formatId) }
}

// ---------------------------------------------------------------------------
// フォルダ選択ダイアログ（Windows のエクスプローラー風ダイアログを PowerShell で開く）
// ---------------------------------------------------------------------------
const PICK_DIR_SCRIPT = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing
  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
  $dialog.Description = 'NSF ファイルがあるディレクトリを選択してください'
  $dialog.ShowNewFolderButton = $true
  $initial = $env:NSF2OP_PICK_INITIAL
  if ($initial -and (Test-Path -LiteralPath $initial)) { $dialog.SelectedPath = $initial }
  $owner = New-Object System.Windows.Forms.Form
  $owner.Text = 'NSF ディレクトリを選択'
  $owner.TopMost = $true
  $owner.ShowInTaskbar = $false
  $owner.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
  $owner.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
  $owner.Size = [System.Drawing.Size]::new(1, 1)
  $owner.Opacity = 0
  $owner.Show()
  [System.Windows.Forms.Application]::DoEvents()
  try {
    $result = $dialog.ShowDialog($owner)
    if ($result -eq [System.Windows.Forms.DialogResult]::OK) {
      [Console]::Out.WriteLine($dialog.SelectedPath)
    }
  } finally {
    $owner.Close()
    $owner.Dispose()
    $dialog.Dispose()
  }
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
`

let dirPickerChild = null
let dirPickPromise = null

/** PowerShell でフォルダ選択ダイアログを開き、選ばれたパス（キャンセル時は null）を返す */
function pickDirectoryOnWindows(initialDir) {
  return new Promise((resolvePick, rejectPick) => {
    const encoded = Buffer.from(PICK_DIR_SCRIPT, 'utf16le').toString('base64')
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-STA', '-OutputFormat', 'Text', '-EncodedCommand', encoded],
      {
        env: { ...process.env, NSF2OP_PICK_INITIAL: initialDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    )
    dirPickerChild = child
    let out = ''
    let err = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.on('error', (e) => {
      if (dirPickerChild === child) dirPickerChild = null
      rejectPick(new Error(`フォルダ選択ダイアログを開けません: ${e.message}`))
    })
    child.on('close', (code) => {
      if (dirPickerChild === child) dirPickerChild = null
      const picked =
        out
          .trim()
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
          .pop() || ''
      if (code === 0) {
        resolvePick(picked || null)
        return
      }
      const detail = err.trim().split(/\r?\n/).filter(Boolean)[0]
      rejectPick(
        new Error(
          `フォルダ選択ダイアログが失敗しました${detail ? `: ${detail}` : `（終了コード ${code}）`}`,
        ),
      )
    })
  })
}

/** POST /api/dir/pick: フォルダ選択ダイアログを開き、選ばれたディレクトリへ BASE_DIR を変更する */
async function handlePickDir(formatId = DEFAULT_FORMAT) {
  if (dirPickPromise) return { ok: false, error: 'フォルダ選択ダイアログを開いています。' }
  const fmt = normalizeFormat(formatId)
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error:
        'フォルダ選択ダイアログは Windows でのみ利用できます。ディレクトリ欄にパスを直接入力してください。',
    }
  }
  dirPickPromise = pickDirectoryOnWindows(BASE_DIRS[fmt])
  try {
    const picked = await dirPickPromise
    if (!picked) return { ok: true, canceled: true, format: fmt }
    const dir = resolve(picked)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      return { ok: false, error: `ディレクトリが見つかりません: ${dir}` }
    }
    BASE_DIRS[fmt] = dir
    return { ok: true, format: fmt, baseDir: dir, files: scanDir(dir, fmt) }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    dirPickPromise = null
  }
}

/** ループ検出＋抽出を行い、OpenPiano に送る譜面を作る */
function buildScore(
  file,
  info,
  songNo,
  {
    format: formatId,
    loopMode,
    loopRepeats,
    fadeToNext,
    seconds,
    masterVolume,
    bassVolume,
    otherVolume,
    durationScale,
    lengthThreshold,
    pianoExpression,
    pianoDynamic,
    pianoContrast,
    sustainPedal,
    pedalStyle,
    removeDelay,
    removeDelayExpansion,
    removeDecayEcho,
    removeTomSweeps,
    mergeMicroNotes,
    splitReattacks,
    splitRise,
    riseSplitMode,
    keyTranspose,
    // 一括書き出し用の上書き（省略時は通常のフォーマット設定どおり）
    timingHumanizeOverride,
    exactLoopRepeats = false,
  },
) {
  const result = { extracted: null, opNotes: null, pedals: [], loop: null, tempo: null, bass: null, delay: null, decayEcho: null }
  const format = FORMATS[normalizeFormat(formatId)]
  // ループ回数・フェード・揺らぎは、出力先フォーマットの設定を直接参照する
  const scoreSettings = formatSettings[normalizeFormat(formatId)]

  // OpenPiano 形式へ変換した音符に、ピアノ表現（自動強弱・サスティンペダル）を付ける
  const finalize = (opNotes, sourceNotes, tempo) => {
    // ピアノ表現がオンのときは piano-velocity の強弱（1..127→0..1）にマスター音量を掛ける。
    // ベース／その他の音量（bassVolume / otherVolume）はオフのときだけ有効
    // ピアノ表現がオンのときは piano-velocity の強弱（1..127→0..1）をそのまま使い、
    // 音量スライダー（masterVolume / bassVolume / otherVolume）の倍率は掛けない（OFF のときだけ有効）
    const expr = applyPianoExpression(opNotes, sourceNotes, {
      enabled: pianoExpression,
      dynamic: pianoDynamic,
      contrast: pianoContrast,
      pedal: sustainPedal,
      pedalStyle,
      beatSeconds: tempo?.beatSeconds ?? 0.5,
      timingHumanizeMs: timingHumanizeOverride ?? scoreSettings.timingHumanizeMs,
    })
    // キーの上下は強弱・ペダルを元のキーで計算した後に送信音符の pitch だけをシフトする
    // （範囲外の音は OpenPiano に送れないため除外される）
    result.opNotes = transposeOpenPianoNotes(expr.notes, keyTranspose)
    result.pedals = expr.pedals
  }

  if (loopMode) {
    // ループ検出のプローブでも、単発曲は曲の終わり（無音が続くまで）で打ち切る（プローブを最後まで回さない）
    const stopOnSilenceFrames = Math.max(1, Math.round(SILENCE_STOP_SECONDS * info.playHz))
    const probe = format.detectLoop(file, {
      song: songNo,
      probeLengths: PROBE_LENGTHS,
      removeDelay,
      removeDelayExpansion,
      removeDecayEcho,
      removeTomSweeps,
      mergeMicroNotes,
      splitReattacks,
      splitRise,
      riseSplitMode,
      stopOnSilenceFrames,
    })
    if (probe.found) {
      const loopStartFrame = probe.loopStartFrame
      const loopEndFrame = loopStartFrame + probe.periodFrames
      const endSeconds = Math.min(probe.seconds, (loopEndFrame + 1) / probe.playHz)
      // ループ検出のプローブで既に抽出した音符を再利用する（同じ範囲をもう一度エミュレーションしない）。
      // プローブは長い（120〜240 秒）ので、ループ終端で音符の終端をクリップして使う。
      // プローブ結果がない場合だけ、ループ 1 周分を改めて抽出する。
      let raw
      if (probe.extracted && Array.isArray(probe.extracted.notes)) {
        const endFrame = loopEndFrame + 1
        const trimmed = []
        for (const n of probe.extracted.notes) {
          if (n.startFrame >= endFrame) continue
          trimmed.push(n.endFrame > endFrame ? { ...n, endFrame } : n)
        }
        raw = {
          ...probe.extracted,
          notes: trimmed,
          tempo: estimateTempo(trimmed, probe.playHz),
        }
      } else {
        raw = format.extract(file, {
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
      }
      result.delay = raw.delay
      result.decayEcho = raw.decayEcho
      const firstFrame = raw.notes.length ? raw.notes[0].startFrame : 0
      const introSeconds = Math.max(0, (loopStartFrame - firstFrame) / probe.playHz)
      const periodSeconds = probe.periodFrames / probe.playHz
      // 周回数: 通常のループ再生も自動曲送りも同じ「ループ回数」設定（1..20）を使う。
      // 選んだ N 周を聞かせた後、N+1 周目の冒頭からフェードアウトする
      const repeatsWanted = normalizeLoopRepeats(loopRepeats) ?? scoreSettings.loopRepeats
      // 自動曲送りは N 周の後に 3 秒続けて再生してからフェードアウトして次の曲へ進む。
      // 通常のループ再生は N+1 周目の冒頭からフェードアウトして停止する。
      // どちらもフェードアウト中も音が鳴るので、その分を含めて N+1 周以上を連結する
      // exactLoopRepeats（一括書き出し）ではフェードアウト用の余分な周を付けず、指定した周回数だけを連結する
      const fadeSeconds = exactLoopRepeats
        ? 0
        : scoreSettings.fadeOut
          ? Math.max(0, scoreSettings.fadeOutMs) / 1000
          : 0
      const leadSeconds = fadeToNext ? AUTO_ADVANCE_FADE_LEAD_SECONDS : 0
      const extraRepeats = exactLoopRepeats
        ? 0
        : Math.max(1, Math.ceil((leadSeconds + fadeSeconds + 0.5) / Math.max(periodSeconds, 0.001)))
      // 送信前に「イントロ + ループ本体 × (repeatsWanted + extraRepeats) 周」を連結しておく
      // （OpenPiano 側ではシークなしで、つなぎ目もそのまま弾ける）
      const looped = buildLoopedNotes(
        raw.notes,
        { loopStartFrame, periodFrames: probe.periodFrames },
        { repeats: repeatsWanted + extraRepeats, maxNotes: MAX_NOTES },
      )
      const totalSeconds = Math.max(0, (looped.totalFrames - firstFrame) / probe.playHz)
      // フェードアウトを始める再生位置（イントロ + N 周。自動曲送りはさらに 3 秒後）。
      // 譜面の終端を超えないようにクランプする
      const wanted = introSeconds + periodSeconds * repeatsWanted + leadSeconds
      const maxFade = totalSeconds - fadeSeconds - 0.3
      const fadeAtSeconds = Math.max(0, Math.min(wanted, maxFade))
      result.loop = {
        periodSeconds,
        loopStartSeconds: introSeconds,
        // 譜面の 0 秒は最初の音符。原曲（NSF）の 0 秒とのずれ（最初の音符の位置）
        sourceOffsetSeconds: firstFrame / probe.playHz,
        loopEndSeconds: (loopEndFrame - firstFrame) / probe.playHz,
        matchRate: probe.matchRate,
        // repeats は「聴かせるループ回数」（N 周の後にフェードアウト）。
        // scoreRepeats は実際に連結した周回数（フェードアウト用の余分を含む）
        repeats: repeatsWanted,
        scoreRepeats: looped.repeats,
        repeatsRequested: repeatsWanted,
        fadeAtSeconds,
        totalSeconds,
        introNotes: looped.introCount,
        loopNotes: looped.loopCount,
      }
      result.extracted = {
        ...raw,
        notes: looped.notes,
        stats: recalculateStats(looped.notes, raw.stats, raw.playHz),
      }
      result.tempo = raw.tempo
      result.bass = raw.bass
      finalize(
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
      return result
    }
  }
  // ループなし、または検出できなかった場合。
  // ループ再生（自動曲送りを含む）で単発曲のときは、30 秒などでぶつ切りにせず、
  // 曲の終わり（全チャンネルが無音になるまで）を取る（上限は AUTO_LOOPLESS_MAX_SECONDS = 10 分）。
  // ループ再生 OFF の通常再生では、指定した seconds をそのまま使う
  const looplessLong = loopMode
  const fallbackSeconds = looplessLong ? Math.max(seconds, AUTO_LOOPLESS_MAX_SECONDS) : seconds
  const fallbackStopFrames = looplessLong
    ? Math.max(1, Math.round(SILENCE_STOP_SECONDS * info.playHz))
    : 0
  const extracted = format.extract(file, {
    song: songNo,
    seconds: fallbackSeconds,
    stopOnSilenceFrames: fallbackStopFrames,
    removeDelay,
    removeDelayExpansion,
    removeDecayEcho,
    removeTomSweeps,
    mergeMicroNotes,
    splitReattacks,
    splitRise,
    riseSplitMode,
  })
  result.extracted = extracted
  result.tempo = extracted.tempo
  result.bass = extracted.bass
  result.delay = extracted.delay
  result.decayEcho = extracted.decayEcho
  finalize(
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
  return result
}

/** ファイル名に使えない文字を置換して .mid ファイル名を作る */
function safeMidiFileName(title) {
  const base =
    String(title ?? 'nsf-song')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim()
      .slice(0, 120) || 'nsf-song'
  return `${base}.mid`
}

/**
 * 選択中の曲を現在の設定（キー・音の長さ・強弱・ペダル・ディレイ除去・ループ設定など）で
 * 標準 MIDI ファイル（SMF Format 1）に書き出す。
 */
function handleMidiExport(body) {
  try {
    const abs = resolveFormatFile(body.path)
    const { file, info, formatId } = readFileInfo(abs)
    // MIDI 書き出しは選択中フォーマットの設定（音量・長さ・強弱・音符整理など）を使う
    loadFormatSettings(formatId)
    const songNo = Number(body.song ?? info.startSong)
    if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
      return { ok: false, error: '曲番号が不正です。' }
    }
    const loopMode = body.loop !== false
    let seconds = Number(body.seconds ?? DEFAULT_SECONDS)
    if (!Number.isFinite(seconds)) seconds = DEFAULT_SECONDS
    seconds = Math.min(600, Math.max(1, seconds))
    const built = buildScore(file, info, songNo, {
      format: formatId,
      loopMode,
      seconds,
      masterVolume: exportMasterVolume,
      bassVolume: exportBassVolume,
      otherVolume: exportOtherVolume,
      durationScale: exportDurationScale,
      lengthThreshold: exportLengthThreshold,
      pianoExpression: exportPianoExpression,
      pianoDynamic: exportPianoDynamic,
      pianoContrast: exportPianoContrast,
      sustainPedal: exportSustainPedal,
      pedalStyle: exportPedalStyle,
      removeDelay: exportRemoveDelay,
      removeDelayExpansion: exportRemoveDelayExpansion,
      removeDecayEcho: exportRemoveDecayEcho,
      removeTomSweeps: exportRemoveTomSweeps,
      mergeMicroNotes: exportMergeMicroNotes,
      splitReattacks: exportSplitReattacks,
      splitRise: exportRiseSplit,
      riseSplitMode: exportRiseSplitMode,
      keyTranspose: exportKeyTranspose,
    })
    if (!built.opNotes || !built.opNotes.length) {
      return { ok: false, error: 'この曲には書き出せる音符がありません（効果音トラックの可能性があります）。' }
    }
    const title = `${info.title} - Song ${songNo}`
    // 元の NSF チャンネル名（矩形波1 など）を MIDI のトラック名に使う
    const channelLabels = Object.fromEntries(
      Object.entries(built.extracted?.stats?.perChannel ?? {}).map(([id, s]) => [id, s.label]),
    )
    const bytes = buildMidiFile({
      title,
      notes: built.opNotes,
      pedals: built.pedals,
      tempoBpm: built.tempo?.bpm ?? 120,
      channelLabels,
    })
    // 書き出した譜面の音域（最低音・最高音の MIDI ノート番号）。
    // ピアノロールが「曲の音域 + 上下 3 鍵の余白」で高さを決めるのに使う
    let minPitch = Infinity
    let maxPitch = -Infinity
    for (const n of built.opNotes) {
      if (n.pitch < minPitch) minPitch = n.pitch
      if (n.pitch > maxPitch) maxPitch = n.pitch
    }
    return {
      ok: true,
      bytes,
      fileName: safeMidiFileName(title),
      title,
      notes: built.opNotes.length,
      pedals: built.pedals.length,
      noteRange: Number.isFinite(minPitch) && Number.isFinite(maxPitch) ? [minPitch, maxPitch] : null,
      // MIDI のトラック順（= ピアノロールの instrument 番号順）のチャンネル ID
      channels: midiExportChannelOrder(built.opNotes),
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

/** MIDI 書き出し結果をバイナリで返す（POST /api/midi と GET /api/midi で共用） */
function sendMidiResult(res, result) {
  if (!result.ok) {
    sendJson(res, { ok: false, error: result.error }, 400)
    return
  }
  const encodedName = encodeURIComponent(result.fileName)
  res.writeHead(200, {
    'content-type': 'audio/midi',
    'content-length': String(result.bytes.length),
    'content-disposition': `attachment; filename="nsf-song.mid"; filename*=UTF-8''${encodedName}`,
    'x-midi-filename': encodedName,
    'x-midi-notes': String(result.notes),
    'x-midi-pedals': String(result.pedals),
    'x-midi-channels': JSON.stringify(result.channels ?? []),
    'x-midi-note-range': result.noteRange ? result.noteRange.join(',') : '',
    'cache-control': 'no-store',
  })
  res.end(Buffer.from(result.bytes))
}

/**
 * お気に入り（NSF）の曲を一括で MIDI ファイルに書き出す（--export-favorites-midi）。
 *   - 書き出し先: nfs2midi/midi_out/
 *   - 設定: 現在の NSF の設定（settings.json の formats.nsf）
 *     ただしアタック揺らぎ（timingHumanizeMs）は 0、フェードアウトなし・ループ 2 周のみ
 *   - ループを検出できない曲は曲末（全チャンネル無音 + 8 秒）までを書き出す
 * @returns {Promise<number>} 終了コード（エラーがあれば 1）
 */
async function exportFavoriteNsfMidi() {
  const outDir = resolve(ROOT_DIR, 'midi_out')
  mkdirSync(outDir, { recursive: true })
  // 最新の favorites.json を読み直す（起動時ロードとは別）
  const loaded = loadFavorites()
  const list = loaded.favorites.filter((f) => f.format === 'nsf')
  loadFormatSettings('nsf')
  console.log(`お気に入り（NSF）一括 MIDI 書き出し: ${list.length} 件 → ${outDir}`)
  console.log(
    `設定: NSF の現在の設定（マスター ${Math.round(exportMasterVolume * 100)}% / ピアノ表現 ${exportPianoExpression ? `有効・${exportPianoDynamic}・コントラスト ${exportPianoContrast > 0 ? '+' : ''}${exportPianoContrast}%` : '無効'} / キー ${exportKeyTranspose} 半音 / アタック揺らぎ 0ms・フェードなし・ループ 2 周）`,
  )
  const usedNames = new Set()
  let okCount = 0
  let skipped = 0
  let errorCount = 0
  let totalNotes = 0
  let loopCount = 0
  const startedAt = Date.now()
  for (let i = 0; i < list.length; i++) {
    const f = list[i]
    const label = `[${i + 1}/${list.length}] ${f.file} song ${f.song}`
    try {
      const abs = toAbsoluteFile(f.file, 'nsf')
      if (!isInside(BASE_DIRS.nsf, abs) || !existsSync(abs) || !statSync(abs).isFile()) {
        skipped++
        console.log(`スキップ（ファイルなし）: ${label}`)
        continue
      }
      const { file, info } = readFileInfo(abs)
      const songNo = Number(f.song)
      if (!Number.isInteger(songNo) || songNo < 1 || songNo > info.songs) {
        skipped++
        console.log(`スキップ（曲番号が範囲外）: ${label}（全 ${info.songs} 曲）`)
        continue
      }
      const built = buildScore(file, info, songNo, {
        format: 'nsf',
        loopMode: true,
        loopRepeats: 2,
        fadeToNext: false,
        seconds: DEFAULT_SECONDS,
        masterVolume: exportMasterVolume,
        bassVolume: exportBassVolume,
        otherVolume: exportOtherVolume,
        durationScale: exportDurationScale,
        lengthThreshold: exportLengthThreshold,
        pianoExpression: exportPianoExpression,
        pianoDynamic: exportPianoDynamic,
        pianoContrast: exportPianoContrast,
        sustainPedal: exportSustainPedal,
        pedalStyle: exportPedalStyle,
        removeDelay: exportRemoveDelay,
        removeDelayExpansion: exportRemoveDelayExpansion,
        removeDecayEcho: exportRemoveDecayEcho,
        removeTomSweeps: exportRemoveTomSweeps,
        mergeMicroNotes: exportMergeMicroNotes,
        splitReattacks: exportSplitReattacks,
        splitRise: exportRiseSplit,
        riseSplitMode: exportRiseSplitMode,
        keyTranspose: exportKeyTranspose,
        timingHumanizeOverride: 0,
        exactLoopRepeats: true,
      })
      if (!built.opNotes || !built.opNotes.length) {
        skipped++
        console.log(`スキップ（音符なし）: ${label}`)
        continue
      }
      const title = `${info.title} - Song ${songNo}`
      const channelLabels = Object.fromEntries(
        Object.entries(built.extracted?.stats?.perChannel ?? {}).map(([id, s]) => [id, s.label]),
      )
      const bytes = buildMidiFile({
        title,
        notes: built.opNotes,
        pedals: built.pedals,
        tempoBpm: built.tempo?.bpm ?? 120,
        channelLabels,
      })
      // 同じファイル名が同じバッチ内で重複したら連番を付ける（既存ファイルは上書き）
      const baseName = safeMidiFileName(title).replace(/\.mid$/, '')
      let name = `${baseName}.mid`
      for (let n = 2; usedNames.has(name.toLowerCase()); n++) {
        name = `${baseName} (${n}).mid`
      }
      usedNames.add(name.toLowerCase())
      writeFileSync(join(outDir, name), Buffer.from(bytes))
      okCount++
      totalNotes += built.opNotes.length
      if (built.loop) loopCount++
      const loopInfo = built.loop
        ? `ループ ${built.loop.repeats} 周（周期 ${built.loop.periodSeconds.toFixed(2)}s・イントロ ${built.loop.loopStartSeconds.toFixed(2)}s）`
        : 'ループ未検出（曲末まで）'
      console.log(`${label} → ${name}（${built.opNotes.length} 音・${loopInfo}）`)
    } catch (err) {
      errorCount++
      console.log(`エラー: ${label}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1)
  console.log(
    `完了: 成功 ${okCount} 件 / スキップ ${skipped} 件 / エラー ${errorCount} 件 / 合計 ${totalNotes} 音 / ループ検出 ${loopCount} 件 / ${seconds} 秒`,
  )
  console.log(`出力先: ${outDir}`)
  return errorCount > 0 ? 1 : 0
}

/**
 * 再生中（ロード中）の曲のキューを差し替える（シャッフル再生の切り替え・お気に入りタブへの切り替え時）。
 * 再生中の曲はそのままに、前へ／次へ・自動曲送りの並びだけを現在のビューに合わせて作り直す。
 * body: { queue: { queue: [{ path, song }], index, shuffle, skipShort, repeats } }
 */
function handleQueueUpdate(body) {
  if (!playback.nsf || playback.song == null) {
    return { ok: false, error: '再生中の曲がありません。' }
  }
  const q = normalizeAutoRequest(
    body.queue ?? body,
    formatSettings[normalizeFormat(playback.format ?? activeFormat)].loopRepeats,
  )
  if (!q) return { ok: false, error: '再生キューが不正です。' }
  // 再生中の曲の位置を新しいキューから探す（見つからなければ差し替えない）
  let found = -1
  for (let i = 0; i < q.queue.length; i++) {
    const item = q.queue[i]
    if (item.song !== Number(playback.song)) continue
    try {
      if (pathKey(resolveFormatFile(item.path)) === pathKey(playback.nsf)) {
        found = i
        break
      }
    } catch {
      // 無効なパスは無視
    }
  }
  if (found < 0) {
    return { ok: false, error: '再生中の曲がキューに含まれていません。' }
  }
  q.index = found
  playback.queue = q
  if (playback.autoAdvance) {
    playback.autoAdvance = {
      ...playback.autoAdvance,
      queue: q.queue,
      index: found,
      shuffle: q.shuffle,
      skipShort: q.skipShort,
      repeats: q.repeats,
    }
  }
  return {
    ok: true,
    queue: { index: found, total: q.queue.length, shuffle: q.shuffle },
    autoAdvance: playback.autoAdvance
      ? { index: found, total: q.queue.length, shuffle: q.shuffle }
      : null,
  }
}

/**
 * 前へ／次へ: 再生キュー（playback.queue）の隣の曲を再生する。
 * 自動曲送りが有効なときは自動送りも継続し（効果音系は除外設定に従ってスキップ）、
 * 無効なときは通常のループ設定（playback.loopMode）で 1 曲だけ再生する。
 * キューは循環する（最後の曲の次は先頭、先頭の前は最後）。
 */
async function handleStep(direction) {
  if (playback.sending) return { ok: false, error: '別の曲を送信中です。少し待ってください。' }
  const q = playback.queue
  if (!q || !Array.isArray(q.queue) || q.queue.length < 2) {
    return { ok: false, error: '前後の曲がありません（再生キューに複数の曲がありません）。' }
  }
  const n = q.queue.length
  const auto = playback.autoAdvance
  // シャッフル再生で「次へ」かつ末尾に来たら 1 周したので、並びを再シャッフルして先頭から進む
  // （直前の曲は新しい並びの末尾に置く）
  let queue = q.queue
  let startIndex = q.index
  if (direction > 0 && q.shuffle && n > 1 && q.index === n - 1) {
    queue = reshuffleQueue(q.queue, q.queue[q.index])
    startIndex = -1
  }
  for (let k = 1; k < n; k++) {
    const idx = (((startIndex + direction * k) % n) + n) % n
    const item = queue[idx]
    const nextQueue = {
      queue,
      index: idx,
      shuffle: q.shuffle,
      skipShort: q.skipShort,
      repeats: q.repeats,
      epoch: q.epoch,
    }
    const res = await handlePlay({
      path: item.path,
      song: item.song,
      loop: auto ? true : playback.loopMode,
      seconds: playback.seconds ?? DEFAULT_SECONDS,
      queue: nextQueue,
      ...(auto ? { auto: { ...auto, ...nextQueue } } : {}),
    })
    if (res.ok && res.skipped === 'short') continue
    if (res.ok && !res.canceled) playback.lastAction = direction > 0 ? 'next' : 'prev'
    return res
  }
  return { ok: false, error: '再生できる曲が見つかりませんでした。' }
}

/**
 * /api/play: 自動曲送りのリクエスト（body.auto）なら、キューを順に試して
 * 効果音系（10 秒以下）を飛ばし、最初に再生できる曲を再生する。
 */
async function handlePlayQueued(body) {
  const queueFormat = normalizeFormat(body.format ?? formatFromPath(body.path))
  const auto = normalizeAutoRequest(body.auto, formatSettings[queueFormat].loopRepeats)
  if (!auto) return handlePlay(body)
  // 起点: body の曲がキューにあればその位置、なければ auto.index
  let start = auto.index
  try {
    const abs = resolveFormatFile(body.path)
    const song = Number(body.song)
    const found = auto.queue.findIndex((q) => {
      if (q.song !== song) return false
      try {
        return pathKey(resolveFormatFile(q.path)) === pathKey(abs)
      } catch {
        return false
      }
    })
    if (found >= 0) start = found
  } catch {
    // body.path が無効なら auto.index のまま
  }
  for (let k = 0; k < auto.queue.length; k++) {
    const idx = (start + k) % auto.queue.length
    const item = auto.queue[idx]
    const res = await handlePlay({
      ...body,
      path: item.path,
      song: item.song,
      loop: true,
      // 手動で選んだ起点の曲（k === 0）は、10 秒以下の曲（ジングルなど）でもスキップせずに再生する。
      // 効果音系のスキップは自動曲送りで次の曲を探すとき（k >= 1）と advanceAutoQueue でだけ適用する
      ...(k === 0 ? { allowShort: true } : {}),
      auto: { ...auto, index: idx },
      queue: { ...auto, index: idx },
    })
    if (res.ok && res.skipped === 'short') continue
    if (res.canceled) return res
    if (res.ok) res.skippedShort = k
    return res
  }
  return {
    ok: false,
    error: '再生できる曲が見つかりませんでした（すべて 10 秒以下の効果音系として除外されました）。',
  }
}

async function handlePlay(body) {
  if (playback.sending) return { ok: false, error: '別の曲を送信中です。少し待ってください。' }
  // reapply: 設定変更を再生中の曲へ即時適用する（同じ曲を現在の設定で送り直す）
  const reapply = body.reapply === true
  let abs
  if (reapply) {
    if (!playback.nsf || playback.song == null) {
      return { ok: false, error: '再適用できる曲がありません。' }
    }
    abs = playback.nsf
  } else {
    try {
      abs = resolveFormatFile(body.path)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
  // 再生する曲のフォーマット（NSF / GBS ...）の設定を作業変数に読み込む
  const formatId = reapply ? normalizeFormat(playback.format ?? formatFromPath(abs)) : formatFromPath(abs)
  const playedSettings = loadFormatSettings(formatId)
  const defaultRepeats = formatSettings[formatId].loopRepeats
  // 自動曲送りのコンテキスト: キュー再生のリクエスト、または再生中の自動送り（再適用時は維持）
  const autoRequest = !reapply ? normalizeAutoRequest(body.auto, defaultRepeats) : null
  const autoCtx = autoRequest ?? (reapply ? playback.autoAdvance : null)
  // 再生キュー（前へ／次へ用）: 自動曲送り OFF でも、再生開始時にクライアントが送った曲順を保持する
  const queueRequest = !reapply ? normalizeAutoRequest(body.queue ?? body.auto, defaultRepeats) : null

  const playStartedAt = Date.now()
  stopWatcher()
  playback.sending = true
  playback.error = null
  try {
    // 自動曲送りの送信前に停止されていたら、何もせずキャンセルする（フェード済みの音量は戻す）
    if (autoCtx && autoCtx.epoch !== autoAdvanceEpoch) {
      await restorePlayerVolume(body.restoreVolume ?? null)
      return { ok: true, canceled: true, path: abs, song: Number(body.song ?? 0) }
    }
    const { file, info } = readFileInfo(abs)
    const songNo = reapply ? playback.song : Number(body.song ?? info.startSong)
    if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
      throw new Error('曲番号が不正です。')
    }
    // 自動曲送りで「効果音系を除く（10 秒以下）」が有効なら、再生する前に短い曲をスキップする。
    // ただし手動で選んだ起点の曲（body.allowShort）は、短くてもスキップせずに再生する
    if (autoCtx && !reapply && autoCtx.skipShort && body.allowShort !== true) {
      const measured = measureShortTrack(file, songNo, {
        format: formatId,
        removeDelay: exportRemoveDelay,
        removeDelayExpansion: exportRemoveDelayExpansion,
        removeDecayEcho: exportRemoveDecayEcho,
        removeTomSweeps: exportRemoveTomSweeps,
        mergeMicroNotes: exportMergeMicroNotes,
        splitReattacks: exportSplitReattacks,
        riseSplit: exportRiseSplit,
        riseSplitMode: exportRiseSplitMode,
      })
      if (measured.short) {
        // スキップするだけなので、フェード済みの音量があれば元に戻す
        await restorePlayerVolume(body.restoreVolume ?? null)
        return {
          ok: true,
          skipped: 'short',
          path: abs,
          song: songNo,
          lengthSeconds: measured.lengthSeconds,
        }
      }
    }
    // 自動曲送りでは、常にループ検出して「自動曲送り用のループ回数」で連結する
    // （流しっぱなしのループ再生 playback.loopMode は使わない）
    const loopMode = reapply
      ? playback.autoAdvance
        ? true
        : playback.loopMode
      : autoCtx
        ? true
        : body.loop !== false
    // ループ回数: 自動曲送り中はキューの設定、通常は現在の設定値
    const loopRepeats = reapply
      ? (playback.autoAdvance?.repeats ?? exportLoopRepeats)
      : (autoCtx?.repeats ?? exportLoopRepeats)
    // フェードアウト後に次の曲へ進むか（自動曲送り）／停止するか（通常のループ再生）
    const fadeToNext = reapply ? !!playback.autoAdvance : !!autoCtx
    let seconds = reapply
      ? (playback.seconds ?? DEFAULT_SECONDS)
      : Number(body.seconds ?? DEFAULT_SECONDS)
    if (!Number.isFinite(seconds)) seconds = DEFAULT_SECONDS
    seconds = Math.min(600, Math.max(1, seconds))

    // マスター音量（0..1）。body にあれば設定を更新して使う
    let masterVolume = exportMasterVolume
    if (body.masterVolume != null && Number.isFinite(Number(body.masterVolume))) {
      const v = clampVolume(body.masterVolume)
      if (v !== exportMasterVolume) {
        exportMasterVolume = v
        saveFormatSettings(formatId)
      }
      masterVolume = v
    }

    // ベース／その他のエクスポート音量（0..1）。body にあれば設定を更新して使う
    let bassVolume = exportBassVolume
    let otherVolume = exportOtherVolume
    if (body.bassVolume != null && Number.isFinite(Number(body.bassVolume))) {
      const v = clampVolume(body.bassVolume)
      if (v !== exportBassVolume) {
        exportBassVolume = v
        saveFormatSettings(formatId)
      }
      bassVolume = v
    }
    if (body.otherVolume != null && Number.isFinite(Number(body.otherVolume))) {
      const v = clampVolume(body.otherVolume)
      if (v !== exportOtherVolume) {
        exportOtherVolume = v
        saveFormatSettings(formatId)
      }
      otherVolume = v
    }
    if (body.volume != null && Number.isFinite(Number(body.volume))) {
      // 旧 API 互換: 全体音量として両方に適用
      const v = clampVolume(body.volume)
      if (v !== exportBassVolume || v !== exportOtherVolume) {
        exportBassVolume = v
        exportOtherVolume = v
        saveFormatSettings(formatId)
      }
      bassVolume = v
      otherVolume = v
    }

    // 音の長さ倍率（0.1〜3）。body.durationScale があれば設定を更新して使う
    let durationScale = exportDurationScale
    if (body.durationScale != null && Number.isFinite(Number(body.durationScale))) {
      const v = clampDurationScale(body.durationScale)
      if (v !== exportDurationScale) {
        exportDurationScale = v
        saveFormatSettings(formatId)
      }
      durationScale = v
    }

    // レガートカット対象外のしきい値（0.5〜4 拍）。body.lengthThreshold があれば設定を更新して使う
    let lengthThreshold = exportLengthThreshold
    if (body.lengthThreshold != null && Number.isFinite(Number(body.lengthThreshold))) {
      const v = clampLengthThreshold(body.lengthThreshold)
      if (v !== exportLengthThreshold) {
        exportLengthThreshold = v
        saveFormatSettings(formatId)
      }
      lengthThreshold = v
    }

    // キーの上下（-12〜12 半音）。body.keyTranspose があれば設定を更新して使う
    let keyTranspose = exportKeyTranspose
    if (body.keyTranspose != null && Number.isFinite(Number(body.keyTranspose))) {
      const v = clampKeyTranspose(body.keyTranspose)
      if (v !== exportKeyTranspose) {
        exportKeyTranspose = v
        saveFormatSettings(formatId)
      }
      keyTranspose = v
    }

    const built = buildScore(file, info, songNo, {
      format: formatId,
      loopMode,
      loopRepeats,
      fadeToNext,
      seconds,
      masterVolume,
      bassVolume,
      otherVolume,
      durationScale,
      lengthThreshold,
      pianoExpression: exportPianoExpression,
      pianoDynamic: exportPianoDynamic,
      pianoContrast: exportPianoContrast,
      sustainPedal: exportSustainPedal,
      pedalStyle: exportPedalStyle,
      removeDelay: exportRemoveDelay,
      removeDelayExpansion: exportRemoveDelayExpansion,
      removeDecayEcho: exportRemoveDecayEcho,
      removeTomSweeps: exportRemoveTomSweeps,
      mergeMicroNotes: exportMergeMicroNotes,
      splitReattacks: exportSplitReattacks,
      splitRise: exportRiseSplit,
      riseSplitMode: exportRiseSplitMode,
      keyTranspose,
    })
    const convertMs = Date.now() - playStartedAt
    const opNotes = built.opNotes
    if (!opNotes || !opNotes.length) {
      throw new Error('この曲には演奏できる音符がありません（効果音トラックの可能性があります）。')
    }
    if (opNotes.length > MAX_NOTES) {
      throw new Error(`音符が多すぎます（${opNotes.length} 音、上限は ${MAX_NOTES} 音）。長さを短くしてください。`)
    }

    // ブラウザタブの接続確認（一時的な切断中は再接続を待って自動復帰する）
    let st
    try {
      st = await callTool('get_player_state', {}, 4000, {
        retryMs: TAB_RECONNECT_WAIT_MS,
        retryOnAnyError: true,
      })
    } catch (err) {
      throw new Error(
        `OpenPiano の MCP サーバーに接続できません: ${err instanceof Error ? err.message : err}`,
      )
    }
    if (st.connected === false) {
      throw new Error(
        'OpenPiano のブラウザタブに接続できませんでした（最大 20 秒ほど再接続を待ちましたが時間切れです）。右上の「OpenPiano と接続」ボタンからページを開いてから、もう一度再生してください。',
      )
    }

    const title = `${info.title} - Song ${songNo}`
    const playInput = { title, notes: opNotes, autoplay: !reapply }
    // サスティンペダル（piano-velocity が生成した区間）は OpenPiano の pedals として渡す
    if (built.pedals.length) playInput.pedals = built.pedals
    // 曲の切り替え時は、前の曲の音量をフェードアウトしてから新しい譜面を送る（再適用時は除く）。
    // 自動曲送りで 3 秒後にフェードする場合は watcher が先にフェードし、restoreVolume に元の音量を入れてくる
    const skippedFade = reapply || body.skipFade === true
    const fadedVolume = skippedFade ? null : await fadeOutPlayerVolume(playedSettings)
    const sendStartedAt = Date.now()
    let res
    try {
      res = await callTool('play_music', playInput, 30000, {
        retryMs: TAB_RECONNECT_WAIT_MS,
        retryOnAnyError: true,
      })
    } finally {
      // 成功・失敗にかかわらず OpenPiano の音量を元に戻す
      await restorePlayerVolume(body.restoreVolume ?? fadedVolume)
    }
    const sendMs = Date.now() - sendStartedAt
    if (!res.ok) throw new Error(res.error ?? 'play_music に失敗しました。')
    if (!reapply) {
      console.log(
        `[play] ${title}: 変換 ${convertMs}ms / 送信 ${sendMs}ms / 音符 ${opNotes.length}${built.loop ? ` / ループ周期 ${built.loop.periodSeconds.toFixed(2)}s` : ''}`,
      )
    }

    // ブラウザの自動再生制限で音声が保留されたか（play_music が playing: false + sound を返す）。
    // OpenPiano のタブで一度クリック／再生すると解除される
    if (!reapply) playback.soundHeld = Boolean(res.sound)

    // 再適用時は、ロード後に元の位置へシークし、再生中だったら再開する
    let resumed = false
    if (reapply) {
      const pos = Math.max(0, Number(body.position) || 0)
      if (pos > 0.02) {
        await callTool('control_playback', { action: 'seek', seconds: pos }, 5000, {
          retryMs: TAB_RECONNECT_WAIT_MS,
          retryOnAnyError: true,
        })
      }
      if (body.wasPlaying) {
        const playRes = await callTool('control_playback', { action: 'play' }, 8000, {
          retryMs: TAB_RECONNECT_WAIT_MS,
          retryOnAnyError: true,
        })
        resumed = playRes.ok !== false
        if (!resumed) playback.soundHeld = true
      }
    }

    // 送信中に停止された場合は、再生を止めて自動送りをキャンセルする
    if (autoCtx && autoCtx.epoch !== autoAdvanceEpoch) {
      try {
        await callTool('control_playback', { action: 'pause' }, 4000, {
          retryMs: TAB_RECONNECT_WAIT_MS,
          retryOnAnyError: true,
        })
      } catch {
        // 一時停止できなくても自動送りはキャンセルする
      }
      playback.autoAdvance = null
      return { ok: true, canceled: true, path: abs, song: songNo }
    }

    // 原曲に切り替えていた（ピアノをミュートしていた）場合は、新しい曲では音量を戻す
    if (!reapply && playback.mutedVolume != null) {
      const muted = playback.mutedVolume
      playback.mutedVolume = null
      await restorePlayerVolume(muted)
    }
    playback.title = title
    playback.format = formatId
    playback.nsf = abs
    playback.song = songNo
    playback.loop = built.loop
    playback.loopMode = autoCtx ? false : loopMode
    playback.autoAdvance = autoCtx ? (reapply ? autoCtx : autoRequest) : null
    playback.queue = queueRequest ?? (reapply ? playback.queue : null)
    // フェードアウトを始める再生位置（イントロ + N 周。自動曲送りはさらに 3 秒後）。ループ未検出なら null
    playback.fadeAtSeconds = built.loop?.fadeAtSeconds ?? null
    playback.loopFallback = loopMode && !built.loop
    playback.tempo = built.tempo
    playback.bass = built.bass
      ? {
          channel: built.bass.channel,
          label: built.bass.label,
          lowRatio: built.bass.lowRatio,
          notes: built.bass.notes,
          totalNotes: built.extracted?.notes?.length ?? null,
        }
      : null
    // ディレイ除去の結果（除去した側のチャンネル・遅延・区間）
    const delayLabels = Object.fromEntries(
      Object.entries(built.extracted?.stats?.perChannel ?? {}).map(([id, s]) => [id, s.label]),
    )
    playback.microMerge = built.extracted?.microMerge ?? null
    playback.tomSweeps = built.extracted?.tomSweeps ?? null
    playback.decayEcho = built.extracted?.decayEcho
      ? {
          enabled: built.extracted.decayEcho.enabled,
          removedNotes: built.extracted.decayEcho.removedNotes ?? 0,
          mergedNotes: built.extracted.decayEcho.mergedNotes ?? 0,
          detectedNotes: built.extracted.decayEcho.detectedNotes ?? null,
          channels: (() => {
            const counts = {}
            for (const e of built.extracted.decayEcho.entries ?? []) counts[e.ch] = (counts[e.ch] ?? 0) + 1
            return counts
          })(),
          delays: (() => {
            const counts = {}
            for (const e of built.extracted.decayEcho.entries ?? []) {
              const k = e.ch + ':' + e.delayFrames
              counts[k] = (counts[k] ?? 0) + 1
            }
            return Object.entries(counts).map(([k, notes]) => {
              const [ch, d] = k.split(':')
              return { ch, delayFrames: Number(d), notes }
            })
          })(),
        }
      : null
    playback.delay = built.delay
      ? {
          enabled: built.delay.enabled,
          removedNotes: built.delay.removedNotes ?? 0,
          detectedNotes: built.delay.detectedNotes ?? null,
          segments: (built.delay.segments ?? []).map((s) => ({
            source: s.source,
            target: s.target,
            sourceLabel: delayLabels[s.source] ?? s.source,
            targetLabel: delayLabels[s.target] ?? s.target,
            delayFrames: s.delayFrames,
            delaySeconds: s.delaySeconds,
            notes: s.notes,
            fromSeconds: s.fromSeconds,
            toSeconds: s.toSeconds,
          })),
        }
      : null
    playback.expression = playedSettings.pianoExpression
      ? {
          enabled: true,
          dynamic: playedSettings.pianoDynamic,
          contrast: playedSettings.pianoContrast,
          pedal: playedSettings.sustainPedal,
          pedalStyle: playedSettings.sustainPedal ? playedSettings.pedalStyle : null,
          pedals: built.pedals.length,
        }
      : { enabled: false, dynamic: null, contrast: null, pedal: false, pedalStyle: null, pedals: 0 }
    playback.keyTranspose = keyTranspose
    playback.seconds = built.loop ? null : seconds
    playback.error = null
    playback.lastAction = 'play'

    if (autoCtx) {
      startWatcher({ title, mode: 'next-on-end', fadeAtSeconds: playback.fadeAtSeconds, formatId })
    } else if (loopMode) {
      startWatcher({ title, mode: 'restart-on-end', fadeAtSeconds: playback.fadeAtSeconds, formatId })
    }

    return {
      ok: true,
      title,
      path: abs,
      song: songNo,
      autoAdvance: playback.autoAdvance
        ? {
            index: playback.autoAdvance.index,
            total: playback.autoAdvance.queue.length,
            shuffle: playback.autoAdvance.shuffle,
            repeats: playback.autoAdvance.repeats,
            skipShort: playback.autoAdvance.skipShort,
            fadeAtSeconds: playback.fadeAtSeconds,
          }
        : null,
      notes: res.notes,
      durationSeconds: res.duration_seconds,
      playing: reapply ? resumed : res.playing,
      reapplied: reapply,
      loop: built.loop,
      loopFallback: loopMode && !built.loop,
      tempo: built.tempo,
      bass: playback.bass,
      delay: playback.delay,
      decayEcho: playback.decayEcho,
      microMerge: playback.microMerge,
      tomSweeps: playback.tomSweeps,
      expression: playback.expression,
      keyTranspose: playback.keyTranspose,
      warnings: Array.isArray(res.warnings) ? res.warnings : [],
      sound: reapply ? null : (res.sound ?? null),
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    playback.error = message
    return { ok: false, error: message }
  } finally {
    playback.sending = false
  }
}

/** 設定変更を再生中の曲へ即時適用する（同じ曲を新しい設定で送り直し、現在位置から再開） */
async function handleReapply(formatId = null) {
  if (playback.sending) return { ok: false, error: '別の曲を送信中です。少し待ってください。' }
  if (!playback.nsf || playback.song == null || !playback.title) {
    return { ok: true, skipped: true, reason: '再生中の曲がありません。' }
  }
  // 設定はフォーマット別なので、表示中（変更した）フォーマットと再生中の曲のフォーマットが違う場合は
  // 再生中の曲へは適用しない（再生中の曲はその曲のフォーマットの設定のまま）
  const changedFormat = formatId != null ? normalizeFormat(formatId) : activeFormat
  const playingFormat = normalizeFormat(playback.format ?? formatFromPath(playback.nsf))
  if (changedFormat !== playingFormat) {
    const label = FORMATS[playingFormat]?.label ?? playingFormat
    return {
      ok: true,
      skipped: true,
      reason: `再生中の曲は ${label} のため、表示中の形式の設定変更は適用しません。`,
    }
  }
  let st
  try {
    st = await callTool('get_player_state', {}, 3000)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  if (!st || st.connected === false) {
    return { ok: true, skipped: true, reason: 'OpenPiano のブラウザタブが接続されていません。' }
  }
  if (st.title !== playback.title) {
    return { ok: true, skipped: true, reason: '別の曲がロードされています。' }
  }
  return handlePlay({ reapply: true, position: st.position_seconds, wasPlaying: !!st.playing })
}

async function handleControl(body) {
  const action = String(body.action ?? '')
  if (!['pause', 'play', 'restart', 'stop', 'seek', 'next', 'prev', 'mute', 'unmute'].includes(action)) {
    return { ok: false, error: '不明な操作です。' }
  }
  if (action === 'next' || action === 'prev') {
    return await handleStep(action === 'next' ? 1 : -1)
  }
  try {
    // 原曲に切り替える間だけピアノをミュートする（再生は止めず、位置を合わせたまま戻せるようにする）
    if (action === 'mute' || action === 'unmute') {
      if (action === 'mute') {
        try {
          const st = await callTool('get_player_state', {}, 1500)
          // すでにミュート済み（音量 0）なら、前に覚えた音量を上書きしない
          if (st && st.ok !== false && Number.isFinite(st.volume) && st.volume > 0) {
            playback.mutedVolume = st.volume
          }
        } catch {
          // 音量が読めなくてもミュートはする
        }
        try {
          await callTool('configure_player', { volume: 0 }, 1500)
        } catch {
          // 接続していないときは何もしない
        }
      } else {
        const v = playback.mutedVolume
        playback.mutedVolume = null
        if (v != null) await restorePlayerVolume(v)
      }
      return { ok: true, muted: action === 'mute' }
    }
    if (action === 'stop') {
      stopWatcher()
      // 自動曲送りも停止する（次回の再生では新しくキューが作られる）。
      // 曲末の自動送りと同時に停止された場合に備えて世代を進め、送信中の自動送り再生を無効にする
      autoAdvanceEpoch++
      playback.autoAdvance = null
      // 停止時は音量をフェードアウトしてから一時停止し、音量を元に戻す（次回の再生に備える）
      const stopSettings = formatSettings[normalizeFormat(playback.format ?? activeFormat)]
      const fadedVolume = await fadeOutPlayerVolume(stopSettings)
      try {
        await callTool('control_playback', { action: 'pause' }, 4000, {
          retryMs: TAB_RECONNECT_WAIT_MS,
          retryOnAnyError: true,
        })
        // 停止したら先頭へ戻す（seek の後に pause しないと再生が続いてしまう）
        const res = await callTool('control_playback', { action: 'seek', seconds: 0 }, 5000, {
          retryMs: TAB_RECONNECT_WAIT_MS,
          retryOnAnyError: true,
        })
        playback.lastAction = 'stop'
        return { ok: res.ok !== false, ...res }
      } finally {
        await restorePlayerVolume(fadedVolume)
      }
    }
    if (action === 'seek') {
      const seconds = Number(body.seconds)
      if (!Number.isFinite(seconds) || seconds < 0) {
        return { ok: false, error: 'シーク位置が不正です。' }
      }
      const res = await callTool('control_playback', { action: 'seek', seconds }, 5000, {
        retryMs: TAB_RECONNECT_WAIT_MS,
        retryOnAnyError: true,
      })
      playback.lastAction = 'seek'
      return { ok: res.ok !== false, ...res }
    }
    const res = await callTool('control_playback', { action }, 5000, {
      retryMs: TAB_RECONNECT_WAIT_MS,
      retryOnAnyError: true,
    })
    playback.lastAction = action
    // ブラウザの自動再生制限による音声保留の状態を更新（play/restart が鳴らなければ保留、鳴れば解除）
    if (res.playing === true) playback.soundHeld = false
    else if ((action === 'play' || action === 'restart') && res.playing === false) {
      playback.soundHeld = true
    }
    // 停止後に「再開」「先頭へ」を押したときも、自動曲送り・ループ設定が生きていれば監視を再開する
    if ((action === 'play' || action === 'restart') && playback.title && !watcher.active) {
      const watchFormatId = normalizeFormat(playback.format ?? activeFormat)
      if (playback.autoAdvance) {
        startWatcher({
          title: playback.title,
          mode: 'next-on-end',
          fadeAtSeconds: playback.fadeAtSeconds,
          formatId: watchFormatId,
        })
      } else if (playback.loopMode) {
        startWatcher({
          title: playback.title,
          mode: 'restart-on-end',
          fadeAtSeconds: playback.fadeAtSeconds,
          formatId: watchFormatId,
        })
      }
    }
    return { ok: res.ok !== false, ...res }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// ライセンス・クレジット（GET /api/licenses）
// ---------------------------------------------------------------------------
/** THIRD-PARTY-NOTICES.md の場所を探す（開発時は nfs2midi/、Electron 配布版は resources/） */
function findLicensesFile() {
  const candidates = [
    join(ROOT_DIR, 'THIRD-PARTY-NOTICES.md'),
    join(DATA_DIR, 'THIRD-PARTY-NOTICES.md'),
  ]
  try {
    candidates.push(join(dirname(process.execPath), 'resources', 'THIRD-PARTY-NOTICES.md'))
  } catch {
    // ignore
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'THIRD-PARTY-NOTICES.md'))
  }
  for (const file of candidates) {
    try {
      if (existsSync(file) && statSync(file).isFile()) return file
    } catch {
      // 次の候補へ
    }
  }
  return null
}

function handleLicenses() {
  const file = findLicensesFile()
  if (!file) {
    return { ok: false, error: 'THIRD-PARTY-NOTICES.md が見つかりません。' }
  }
  try {
    const markdown = readFileSync(file, 'utf8')
    return { ok: true, markdown, bytes: Buffer.byteLength(markdown, 'utf8') }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

// ---------------------------------------------------------------------------
// HTTP サーバー
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
}

function sendJson(res, data, status = 200) {
  const text = JSON.stringify(data)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 1_000_000) {
        rejectBody(new Error('リクエストが大きすぎます。'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolveBody(text ? JSON.parse(text) : {})
      } catch {
        rejectBody(new Error('JSON を解釈できません。'))
      }
    })
    req.on('error', rejectBody)
  })
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const filePath = resolve(PUBLIC_DIR, rel)
  if (!isInside(PUBLIC_DIR, filePath)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('Not found')
    return
  }
  res.writeHead(200, {
    'content-type': MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  })
  res.end(readFileSync(filePath))
}

// ---------------------------------------------------------------------------
// OpenPiano 内蔵ビューア用の静的配信（/openpiano/ 配下）
// GUI 下部の iframe に同じオリジンで埋め込むため、openpiano リポジトリの
// ビルド済み web アプリ（openpiano/dist、`vite build --base=/openpiano/`）を配信する。
// openpiano.net 本体は X-Frame-Options: DENY のため iframe 埋め込みできない。
// ---------------------------------------------------------------------------
const OPENPIANO_MIME = {
  ...MIME,
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.mid': 'audio/midi',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
}

/** 配信する OpenPiano web ビルド（index.html があるディレクトリ）を探す */
function resolveOpenPianoWebDist() {
  const candidates = []
  const envDir = process.env.NSF2OP_OPENPIANO_DIST
  if (envDir && envDir.trim()) candidates.push(resolve(envDir.trim()))
  candidates.push(join(openpianoDir, 'dist'))
  candidates.push(join(DEFAULT_OPENPIANO_DIR, 'dist'))
  candidates.push(join(ROOT_DIR, '..', 'openpiano', 'dist'))
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, 'index.html'))) return dir
    } catch {
      // 見つからなければ次の候補へ
    }
  }
  return null
}

function serveOpenPianoStatic(res, pathname) {
  const distDir = resolveOpenPianoWebDist()
  if (!distDir) {
    res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(
      'OpenPiano の web ビルド（openpiano/dist）が見つかりません。\n' +
        'openpiano リポジトリで `pnpm --filter @openpiano/web exec vite build --base=/openpiano/` を実行するか、' +
        '環境変数 NSF2OP_OPENPIANO_DIST でディレクトリを指定してください。',
    )
    return
  }
  let rel = pathname.replace(/^\/openpiano\/?/, '')
  if (!rel || rel.endsWith('/')) rel += 'index.html'
  let filePath = resolve(distDir, rel)
  if (!isInside(distDir, filePath)) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    // SPA フォールバック: 拡張子のないパス（/openpiano/piece/... など）は index.html を返す
    if (extname(rel) === '') {
      filePath = join(distDir, 'index.html')
    } else {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('Not found')
      return
    }
  }
  res.writeHead(200, {
    'content-type':
      OPENPIANO_MIME[extname(filePath).toLowerCase()] ?? 'application/octet-stream',
    'cache-control': 'no-store',
  })
  res.end(readFileSync(filePath))
}

// --export-favorites-midi: お気に入り（NSF）を一括で MIDI 書き出しして終了する（HTTP サーバーは起動しない）
if (opts['export-favorites-midi'] === true) {
  const code = await exportFavoriteNsfMidi()
  process.exit(code)
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${GUI_HOST}:${GUI_PORT}`)
    const pathname = url.pathname

    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, await collectState(normalizeFormat(url.searchParams.get('format'))))
    }
    if (req.method === 'GET' && pathname === '/api/licenses') {
      // GUI の L ボタン（ライセンス・クレジット）用: THIRD-PARTY-NOTICES.md を返す
      const result = handleLicenses()
      return sendJson(res, result, result.ok ? 200 : 404)
    }
    if (req.method === 'GET' && pathname === '/api/nsf') {
      return sendJson(res, handleNsfInfo(url.searchParams))
    }
    if (req.method === 'GET' && pathname === '/api/audio') {
      // 原曲（NSF の音）を WAV で返す（ブラウザの <audio> で再生する）。
      // シークできるように Range リクエストに対応する
      const wav = handleOriginalAudio(url.searchParams)
      const range = req.headers.range
      const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null
      if (m && (m[1] || m[2])) {
        let start
        let end
        if (m[1] === '') {
          // bytes=-N: 末尾から N バイト
          start = Math.max(0, wav.length - Number(m[2]))
          end = wav.length - 1
        } else {
          start = Number(m[1])
          end = m[2] === '' ? wav.length - 1 : Math.min(Number(m[2]), wav.length - 1)
        }
        if (start > end || start >= wav.length) {
          res.writeHead(416, { 'content-range': `bytes */${wav.length}` })
          res.end()
          return
        }
        const chunk = wav.subarray(start, end + 1)
        res.writeHead(206, {
          'content-type': 'audio/wav',
          'content-length': String(chunk.length),
          'content-range': `bytes ${start}-${end}/${wav.length}`,
          'accept-ranges': 'bytes',
          'cache-control': 'no-store',
        })
        res.end(chunk)
        return
      }
      res.writeHead(200, {
        'content-type': 'audio/wav',
        'content-length': String(wav.length),
        'accept-ranges': 'bytes',
        'cache-control': 'no-store',
      })
      res.end(wav)
      return
    }
    if (req.method === 'POST' && pathname === '/api/play') {
      return sendJson(res, await handlePlayQueued(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/reapply') {
      const body = await readBody(req)
      return sendJson(res, await handleReapply(body.format))
    }
    if (req.method === 'POST' && pathname === '/api/control') {
      return sendJson(res, await handleControl(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/dir/pick') {
      const body = await readBody(req)
      return sendJson(res, await handlePickDir(normalizeFormat(body.format)))
    }
    if (req.method === 'POST' && pathname === '/api/dir') {
      return sendJson(res, handleDir(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/favorites') {
      return sendJson(res, handleFavorite(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/volumes') {
      return sendJson(res, handleVolumes(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/volume') {
      // 旧 API 互換（{ volume } で両方に設定）
      return sendJson(res, handleVolumes(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/duration') {
      return sendJson(res, handleDuration(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/threshold') {
      return sendJson(res, handleThreshold(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/expression') {
      return sendJson(res, handleExpression(await readBody(req)))
    }
    if (req.method === 'POST' && (pathname === '/api/delay' || pathname === '/api/note-edit')) {
      return sendJson(res, handleNoteEdit(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/auto-advance') {
      return sendJson(res, handleAutoAdvance(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/queue') {
      return sendJson(res, handleQueueUpdate(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/fade') {
      return sendJson(res, handleFade(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/midi-out') {
      return sendJson(res, handleMidiOut(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/key') {
      return sendJson(res, handleKey(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/mcp') {
      return sendJson(res, await handleMcpSettings(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/midi') {
      return sendMidiResult(res, handleMidiExport(await readBody(req)))
    }
    if (req.method === 'GET' && pathname === '/api/midi') {
      // ピアノロールのプレビュー用（GET）。loop 未指定は OFF（軽量な先頭プレビュー）
      const loopParam = url.searchParams.get('loop')
      const loop = loopParam != null && loopParam !== '0' && loopParam !== 'false'
      return sendMidiResult(
        res,
        handleMidiExport({
          path: url.searchParams.get('path'),
          song: url.searchParams.get('song'),
          loop,
          seconds: url.searchParams.get('seconds'),
        }),
      )
    }
    if (req.method === 'GET' && (pathname === '/openpiano' || pathname.startsWith('/openpiano/'))) {
      return serveOpenPianoStatic(res, pathname)
    }
    if (req.method === 'GET') {
      return serveStatic(res, pathname)
    }
    return sendJson(res, { ok: false, error: 'Not found' }, 404)
  } catch (err) {
    return sendJson(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500)
  }
})

server.on('error', (err) => {
  console.error(`GUI サーバーの起動に失敗しました: ${err.message}`)
  process.exit(1)
})

server.listen(GUI_PORT, GUI_HOST, () => {
  console.log(`NSF → OpenPiano GUI:  http://${GUI_HOST}:${GUI_PORT}/`)
  for (const f of FORMAT_DEFS) {
    console.log(`${f.label} ディレクトリ      :  ${BASE_DIRS[f.id]}`)
  }
  console.log(`OpenPiano URL        :  ${openpianoUrl}`)
  console.log(
    `OpenPiano MCP        :  ${
      mcpMode === 'http'
        ? `http（${mcpHttpUrl}）`
        : mcpLaunch === 'embedded'
          ? `stdio・同梱 openpiano${mcpPort != null ? `（ブリッジポート ${mcpPort}）` : ''}`
          : mcpLaunch === 'npx'
            ? `stdio・npx -y openpiano${mcpPort != null ? `（ブリッジポート ${mcpPort}）` : ''}`
            : `stdio・リポジトリ（${openpianoDir}${mcpPort != null ? `・ブリッジポート ${mcpPort}` : ''}）`
    }`,
  )
  // 再生・音の設定はフォーマット別（NSF / GBS ...）に保存されている
  console.log('設定（フォーマット別）:')
  for (const f of FORMAT_DEFS) {
    const fs = formatSettings[f.id]
    const keyLabel =
      fs.keyTranspose === 0
        ? '原調'
        : `${fs.keyTranspose > 0 ? '+' : ''}${fs.keyTranspose} 半音`
    console.log(
      `  [${f.label}] マスター ${Math.round(fs.masterVolume * 100)}% / ベース ${Math.round(fs.bassVolume * 100)}% / その他 ${Math.round(fs.otherVolume * 100)}% / 長さ ${Math.round(fs.durationScale * 100)}% / しきい値 ${fs.lengthThreshold} 拍 / キー ${keyLabel} / 原曲 ${Math.round(fs.originalVolume * 100)}%`,
    )
    console.log(
      `         ピアノ表現 ${fs.pianoExpression ? `有効（強弱 ${fs.pianoDynamic} / コントラスト ${fs.pianoContrast > 0 ? '+' : ''}${fs.pianoContrast}% / ペダル ${fs.sustainPedal ? fs.pedalStyle : 'なし'} / 揺らぎ +0〜${fs.timingHumanizeMs}ms）` : '無効'} / ディレイ除去 ${fs.removeDelay ? `有効（拡張音源${fs.removeDelayExpansion ? 'も対象' : 'は対象外'}）` : '無効'} / 減衰ディレイ除去 ${fs.removeDecayEcho ? '有効' : '無効'} / 下降スイープ除去 ${fs.removeTomSweeps ? '有効' : '無効'} / 同音再アタック分割 ${fs.splitReattacks ? '有効' : '無効'} / 音量上昇分割 ${fs.riseSplit ? `有効（方式 ${fs.riseSplitMode}）` : '無効'} / 微小音符融合 ${fs.mergeMicroNotes ? '有効' : '無効'}`,
    )
    console.log(
      `         自動曲送り ${fs.autoAdvance ? `有効（シャッフル ${fs.shufflePlay ? '有効' : '無効'} / 効果音除外 ${fs.skipShortTracks ? '有効' : '無効'} / ループ ${fs.loopRepeats} 周）` : '無効'} / フェードアウト ${fs.fadeOut ? `有効（${fs.fadeOutMs}ms）` : '無効'}`,
    )
  }
  console.log(`MIDI 出力ボタン     :  ${midiOutEnabled ? '表示する（midi💾）' : '非表示（設定ダイアログの MIDI 出力で切り替え）'}`)
  {
    const distDir = resolveOpenPianoWebDist()
    console.log(
      `OpenPiano 内蔵ビューア:  ${
        distDir
          ? `${distDir}（http://${GUI_HOST}:${GUI_PORT}/openpiano/ で配信）`
          : '利用不可（openpiano/dist が見つかりません。openpiano で vite build --base=/openpiano/ を実行）'
      }`,
    )
  }
  // 起動時に MCP サーバー（と WS ブリッジ 4177）を立ち上げておく
  ensureMcp()
    .then(() => console.log(`MCP サーバー起動済み（モード: ${mcp?.mode}）`))
    .catch((err) => console.error(`MCP サーバー起動失敗: ${err instanceof Error ? err.message : err}`))
  // --open-browser: MCP ブリッジの起動を待ってから、設定の OpenPiano URL を既定のブラウザで開く
  if (opts['open-browser'] === true) {
    void openOpenPianoOnStartup()
  }
})

let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  stopWatcher()
  if (dirPickerChild && !dirPickerChild.killed) dirPickerChild.kill()
  server.close()
  if (mcp) await mcp.close().catch(() => {})
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

function printHelp() {
  console.log(`NSF → OpenPiano GUI サーバー

使い方:
  node gui-server.mjs [オプション]

オプション:
  --dir PATH         NSF を探すディレクトリ（既定: ${resolve(ROOT_DIR, 'nsffile_sample')}）
  --gbs-dir PATH     GBS を探すディレクトリ（既定: ${DEFAULT_GBS_DIR}）
  --port N            GUI サーバーのポート（既定: 5180）
  --openpiano DIR     OpenPiano リポジトリのパス（stdio の repo 起動用。指定した場合は起動方法を repo にする。既定: ${DEFAULT_OPENPIANO_DIR}）
  --mcp-launch M      stdio の起動方法: npx（npx -y openpiano・clone 不要）・embedded（同梱の openpiano・Node.js/npx 不要）・repo（OpenPiano リポジトリの packages/mcp/src/cli.ts）
  --openpiano-url U   「OpenPiano と接続」ボタンで開く URL（起動時は settings.json より優先。既定: ${DEFAULT_OPENPIANO_URL}）
  --open-browser      起動後（MCP ブリッジの起動待ちの後）に OpenPiano の URL を既定のブラウザで開く
  ※ URL・MCP 接続（stdio（npx / embedded / repo）/ http・リポジトリ・ポート・HTTP URL）は画面右上の「設定」からも変更できます（settings.json に保存）
  ※ 音量・音の長さ・ピアノ表現・音符整理・自動曲送り・フェード・キーなどの再生設定はファイル形式（NSF / GBS 等）ごとに別々に保存されます
  --bass-volume V     ベース音量 0〜1（既定: 0.5 = 50%。settings.json があればそちらを優先）
  --other-volume V    ベース以外の音量 0〜1（既定: 0.5 = 50%。settings.json があればそちらを優先）
  --volume V          旧オプション: ベース・その他の両方に同じ音量を設定
  --duration-scale V  音の長さ倍率 0.1〜2（既定: 0.65 = 65%。settings.json があればそちらを優先）
  --length-threshold V  レガートカット対象外のしきい値 0.5〜4 拍（4分音符 = 1。既定: 0.75 = 付点八分音符相当）
  --seconds S         ループ OFF 時に抽出する長さ（秒。既定: 30）
  --probe S           ループ検出に使うエミュレーション長（秒。既定: 120）
  --no-remove-delay   2chのディレイ（同じ旋律を遅らせて重ねるエコー）音符を除去しない（既定: 除去する）
  --no-remove-delay-expansion  拡張音源が関わる2chディレイ（拡張同士・拡張とPSGの間）の除去を行わない（矩形波系のペアだけ除去する。既定: 除去する）
  --no-remove-decay-echo  同一チャンネル内の減衰ディレイ（少し後に同じ音をより小さい音量で弾き直す音符。例: DQ4 曲4）を除去しない（既定: 除去する）
  --no-remove-tom-sweeps  矩形波1・2・三角波の下降スイープ（タム・バスドラ等のドラム／効果音。1〜2 フレーム刻みで下降する短い連続音）を音符から除去しない（既定: 除去する）
  --no-merge-micro-notes  微小な同音ノート（前後どちらか 5 フレーム以下で、再トリガー書き込みなしの音量再立ち上げにより分割された同音継続）を 1 音に融合しない（既定: 融合する）
  --no-split-reattacks  同音の再アタック（再トリガー書き込み・周波数下位レジスタの書き直し・音量上昇。例: ゼルダの同音連打）で音符を分割しない（既定: 分割する）
  --no-rise-split     音量の段階上昇（複数フレームかけての上げ直し。例: Final Fantasy 1 のスウェル）による同音分割を行わない（既定: 行う）
  --rise-split-mode M 音量上昇による同音分割の方式 A/B/C（既定: C。A=+2 以上の上昇を含む / B=A かつ 4 フレーム以内 / C=A かつ 3 フレーム以内に +6 到達）
  --export-favorites-midi  お気に入り（NSF）の曲を一括で midi_out/ に MIDI 書き出しして終了する（現在の NSF 設定・アタック揺らぎなし・フェードなし・ループ 2 周）
  --no-fade-out       曲の切り替え・停止時のフェードアウトを行わない（既定: 有効）
  --fade-out-ms N     フェードアウトの長さ（ms、0〜2000。既定: 800。settings.json があればそちらを優先）
  --key N             キーの上下（半音、-12〜12 の整数。既定: 0 = 原調。settings.json があればそちらを優先）
  --timing-humanize MS  アタック揺らぎ（ヒューマナイズ、ms 0〜100。既定: 10。ベース以外の音符を後ろに 0〜+MS 揺らす）
  -h, --help          このヘルプを表示
`)
}
