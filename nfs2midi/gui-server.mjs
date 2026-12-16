#!/usr/bin/env node
// NSF → OpenPiano GUI サーバー
//   - ブラウザ UI（public/）を配信
//   - 指定ディレクトリの NSF 一覧・NSF ヘッダ・曲リストを API で提供
//   - 再生リクエストで NSF を抽出し、OpenPiano の MCP サーバー経由で play_music を送信
//   - ループ再生時は常駐ウォッチャーが control_playback(seek) でループさせる
//   - MCP クライアント（stdio 子プロセス）は起動時に接続し、サーバー終了まで維持する
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { parseNsf } from '@xromdev/nsf'
import { parseCliArgs, ROOT_DIR } from './src/lib/args.mjs'
import { extractNsfNotes, toOpenPianoNotes, recalculateStats } from './src/extract.mjs'
import {
  applyPianoExpression,
  PIANO_DYNAMICS,
  PEDAL_STYLES,
  DEFAULT_PIANO_DYNAMIC,
  DEFAULT_PEDAL_STYLE,
} from './src/piano-expression.mjs'
import { detectNsfLoop, buildLoopedNotes, LOOP_REPEATS } from './src/loop-detect.mjs'
import { connectOpenPiano, DEFAULT_OPENPIANO_DIR } from './src/openpiano-mcp.mjs'

const PUBLIC_DIR = join(ROOT_DIR, 'public')
const opts = parseCliArgs(process.argv.slice(2), ['help', 'no-remove-delay', 'no-fade-out'])

if (opts.help) {
  printHelp()
  process.exit(0)
}

const GUI_HOST = '127.0.0.1'
const GUI_PORT = opts.port != null ? Number(opts.port) : 5180
const OPENPIANO_DIR = typeof opts.openpiano === 'string' ? resolve(String(opts.openpiano)) : DEFAULT_OPENPIANO_DIR
const OPENPIANO_URL =
  typeof opts['openpiano-url'] === 'string' ? String(opts['openpiano-url']) : 'http://127.0.0.1:5173/'
const DEFAULT_SECONDS = opts.seconds != null ? Number(opts.seconds) : 30
// ループ検出に使うプローブ長。--probe 指定時はその長さのみ、未指定時は 120 秒 → 240 秒の順に試す
// （短い周期は 120 秒で速く、長いループ（周期 100 秒超）は 240 秒で拾う）
const PROBE_LENGTHS = opts.probe != null ? [Number(opts.probe)] : [120, 240]
const PROBE_SECONDS = Math.max(...PROBE_LENGTHS)
const MAX_NOTES = 20000

/** NSF を探すディレクトリ（--dir で変更可能。既定は nfs2midi/nsffile_sample） */
let BASE_DIR = resolve(ROOT_DIR, typeof opts.dir === 'string' ? opts.dir : 'nsffile_sample')

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// 設定（settings.json に永続化）
// ---------------------------------------------------------------------------
const SETTINGS_FILE = join(ROOT_DIR, 'settings.json')
/** エクスポート音量の既定値（velocity に掛ける倍率。音割れ対策で 50%） */
const DEFAULT_VOLUME = 0.5
/** マスター音量の既定値（ベース音量・その他の音量のバランスを保ったまま全体に掛ける倍率） */
const DEFAULT_MASTER_VOLUME = 1
/** 音の長さ倍率の既定値（duration に掛ける倍率。65% = 音の区切りを付ける） */
const DEFAULT_DURATION_SCALE = 0.65
/** レガートカット対象外にする長さのしきい値の既定値（4分音符 = 1 とした拍。0.75 = 付点八分音符相当） */
const DEFAULT_LENGTH_THRESHOLD = 0.75
/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の既定値 */
const DEFAULT_PIANO_EXPRESSION = true
const DEFAULT_SUSTAIN_PEDAL = true
/** 矩形波 2ch のディレイ（エコー）音符を自動除去するかどうかの既定値 */
const DEFAULT_REMOVE_DELAY = true
/** 曲の切り替え・停止時にフェードアウトするかどうかと、その長さ（ms）の既定値 */
const DEFAULT_FADE_OUT = true
const DEFAULT_FADE_OUT_MS = 300
const MAX_FADE_OUT_MS = 2000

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

function loadSettings() {
  try {
    if (!existsSync(SETTINGS_FILE)) return {}
    const raw = JSON.parse(readFileSync(SETTINGS_FILE, 'utf8'))
    const out = {}
    // 旧形式（volume 1 本）は bassVolume / otherVolume の初期値として移行
    if (raw && Number.isFinite(raw.volume)) out.legacyVolume = clampVolume(raw.volume)
    if (raw && Number.isFinite(raw.masterVolume)) out.masterVolume = clampVolume(raw.masterVolume)
    if (raw && Number.isFinite(raw.bassVolume)) out.bassVolume = clampVolume(raw.bassVolume)
    if (raw && Number.isFinite(raw.otherVolume)) out.otherVolume = clampVolume(raw.otherVolume)
    if (raw && Number.isFinite(raw.durationScale)) {
      out.durationScale = clampDurationScale(raw.durationScale)
    }
    if (raw && Number.isFinite(raw.lengthThreshold)) {
      out.lengthThreshold = clampLengthThreshold(raw.lengthThreshold)
    }
    if (raw && typeof raw.pianoExpression === 'boolean') out.pianoExpression = raw.pianoExpression
    if (raw && PIANO_DYNAMICS.includes(raw.pianoDynamic)) out.pianoDynamic = raw.pianoDynamic
    if (raw && typeof raw.sustainPedal === 'boolean') out.sustainPedal = raw.sustainPedal
    if (raw && PEDAL_STYLES.includes(raw.pedalStyle)) out.pedalStyle = raw.pedalStyle
    if (raw && typeof raw.removeDelay === 'boolean') out.removeDelay = raw.removeDelay
    if (raw && typeof raw.fadeOut === 'boolean') out.fadeOut = raw.fadeOut
    if (raw && Number.isFinite(raw.fadeOutMs)) out.fadeOutMs = clampFadeOutMs(raw.fadeOutMs)
    return out
  } catch {
    return {}
  }
}

const savedSettings = loadSettings()
const optVolume =
  opts.volume != null && Number.isFinite(Number(opts.volume)) ? clampVolume(opts.volume) : null

/** マスター音量。`--master-volume` → settings.json → 既定 100% */
let exportMasterVolume =
  opts['master-volume'] != null && Number.isFinite(Number(opts['master-volume']))
    ? clampVolume(opts['master-volume'])
    : (savedSettings.masterVolume ?? DEFAULT_MASTER_VOLUME)

/** ベース音符のエクスポート音量。`--bass-volume`（旧 `--volume`）→ settings.json → 既定 50% */
let exportBassVolume =
  opts['bass-volume'] != null && Number.isFinite(Number(opts['bass-volume']))
    ? clampVolume(opts['bass-volume'])
    : (savedSettings.bassVolume ?? optVolume ?? savedSettings.legacyVolume ?? DEFAULT_VOLUME)

/** ベース以外の音符のエクスポート音量。`--other-volume`（旧 `--volume`）→ settings.json → 既定 50% */
let exportOtherVolume =
  opts['other-volume'] != null && Number.isFinite(Number(opts['other-volume']))
    ? clampVolume(opts['other-volume'])
    : (savedSettings.otherVolume ?? optVolume ?? savedSettings.legacyVolume ?? DEFAULT_VOLUME)

/** 音の長さ倍率。`--duration-scale` 指定があればそれを優先し、なければ settings.json → 既定 65% */
let exportDurationScale =
  opts['duration-scale'] != null && Number.isFinite(Number(opts['duration-scale']))
    ? clampDurationScale(opts['duration-scale'])
    : (savedSettings.durationScale ?? DEFAULT_DURATION_SCALE)

/** レガートカット対象外のしきい値（拍。4分音符 = 1）。`--length-threshold` → settings.json → 既定 0.75 */
let exportLengthThreshold =
  opts['length-threshold'] != null && Number.isFinite(Number(opts['length-threshold']))
    ? clampLengthThreshold(opts['length-threshold'])
    : (savedSettings.lengthThreshold ?? DEFAULT_LENGTH_THRESHOLD)

/** ピアノ表現（自動強弱・サスティンペダル）。settings.json → 既定（有効 / mf / ペダル有効 / classical） */
let exportPianoExpression = savedSettings.pianoExpression ?? DEFAULT_PIANO_EXPRESSION
let exportPianoDynamic = savedSettings.pianoDynamic ?? DEFAULT_PIANO_DYNAMIC
let exportSustainPedal = savedSettings.sustainPedal ?? DEFAULT_SUSTAIN_PEDAL
let exportPedalStyle = savedSettings.pedalStyle ?? DEFAULT_PEDAL_STYLE
/** ディレイ（エコー）音符の自動除去。`--no-remove-delay` → settings.json → 既定 有効 */
let exportRemoveDelay =
  opts['no-remove-delay'] === true ? false : (savedSettings.removeDelay ?? DEFAULT_REMOVE_DELAY)
/** 曲の切り替え・停止時のフェードアウト。`--no-fade-out` / `--fade-out-ms` → settings.json → 既定 有効 / 300ms */
let exportFadeOut = opts['no-fade-out'] === true ? false : (savedSettings.fadeOut ?? DEFAULT_FADE_OUT)
let exportFadeOutMs =
  opts['fade-out-ms'] != null && Number.isFinite(Number(opts['fade-out-ms']))
    ? clampFadeOutMs(opts['fade-out-ms'])
    : (savedSettings.fadeOutMs ?? DEFAULT_FADE_OUT_MS)

function settingsPayload() {
  return {
    masterVolume: exportMasterVolume,
    bassVolume: exportBassVolume,
    otherVolume: exportOtherVolume,
    durationScale: exportDurationScale,
    lengthThreshold: exportLengthThreshold,
    pianoExpression: exportPianoExpression,
    pianoDynamic: exportPianoDynamic,
    sustainPedal: exportSustainPedal,
    pedalStyle: exportPedalStyle,
    removeDelay: exportRemoveDelay,
    fadeOut: exportFadeOut,
    fadeOutMs: exportFadeOutMs,
  }
}

function saveSettings() {
  try {
    writeFileSync(SETTINGS_FILE, JSON.stringify(settingsPayload(), null, 2))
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

async function ensureMcp() {
  if (mcp) return mcp
  if (!mcpConnecting) {
    mcpConnecting = connectOpenPiano({ openpianoDir: OPENPIANO_DIR })
      .then((handle) => {
        mcp = handle
        mcpLastError = null
        mcpConnecting = null
        return handle
      })
      .catch((err) => {
        mcpConnecting = null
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

/** MCP ツール呼び出し（タイムアウト付き）。失敗時は接続を破棄して次回再接続させる */
async function callTool(name, input = {}, timeoutMs = 5000) {
  const handle = await ensureMcp()
  try {
    const res = await Promise.race([
      handle.callTool(name, input),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`MCP 応答タイムアウト（${name}）`)), timeoutMs)),
    ])
    return res
  } catch (err) {
    dropMcp()
    throw err
  }
}

// ---------------------------------------------------------------------------
// フェードアウト（曲の切り替え・停止時）
// ---------------------------------------------------------------------------
/** フェードアウトのステップ数 */
const FADE_OUT_STEPS = 8
/** フェードの世代トークン（新しいフェードが始まったら古いループを止める） */
let fadeOutToken = 0

/**
 * OpenPiano の出力音量を現在値から 0 まで段階的に下げる。
 * MCP の configure_player({ volume }) で OpenPiano 側の出力 GainNode を直接操作する
 * （instrument.setVolume は setTargetAtTime の時定数 9ms なので、細かく設定すると滑らかに消える）。
 * @returns {Promise<number|null>} 元の音量（復帰用）。フェードアウトしなかった場合は null
 */
async function fadeOutPlayerVolume() {
  if (!exportFadeOut) return null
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
  const duration = exportFadeOutMs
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
  nsf: null,
  song: null,
  loop: null,
  loopMode: false,
  loopFallback: false,
  tempo: null,
  bass: null,
  delay: null,
  expression: null,
  seconds: null,
  sending: false,
  error: null,
  lastAction: null,
}
const watcher = { active: false, token: 0, seeks: 0, mode: null }
/** 直近に取得できたプレイヤー状態（送信中で MCP を呼べないときに使う） */
let lastPlayer = null
let lastPlayerTabs = 1

function stopWatcher() {
  watcher.token++
  watcher.active = false
  watcher.mode = null
}

/**
 * ロードした譜面を最後まで弾いたら先頭からリピートするウォッチャーを開始する。
 * ループ曲はイントロ + ループ本体 × LOOP_REPEATS 周を送信前に連結してあるので、
 * シークは使わず（seek の 800ms トランジションでつなぎ目が切れるのを避ける）、
 * 曲末で停止したのを検知したら先頭から再生し直す。
 */
function startWatcher({ title }) {
  const token = ++watcher.token
  watcher.active = true
  watcher.seeks = 0
  watcher.mode = 'restart-on-end'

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
      if (!state.playing && atEnd) {
        try {
          const res = await callTool('control_playback', { action: 'restart' })
          if (res.ok) watcher.seeks++
        } catch {
          // 次のポーリングで再試行
        }
        await sleep(500)
        continue
      }
      await sleep(50)
    }
    if (token === watcher.token) {
      watcher.active = false
      watcher.mode = null
    }
  })()
}

// ---------------------------------------------------------------------------
// ファイル・NSF 関連
// ---------------------------------------------------------------------------
function scanDir(dir) {
  if (!existsSync(dir)) return []
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.nsf'))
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

/** リクエストのパスを BASE_DIR 内の NSF ファイルに解決する */
function resolveNsfFile(inputPath) {
  const raw = String(inputPath ?? '')
  if (!raw) throw new Error('NSF ファイルが指定されていません。')
  const abs = isAbsolute(raw) ? resolve(raw) : resolve(BASE_DIR, raw)
  if (!abs.toLowerCase().endsWith('.nsf')) throw new Error('NSF ファイルではありません。')
  if (!isInside(BASE_DIR, abs)) throw new Error('選択中のディレクトリ内の NSF のみ指定できます。')
  if (!existsSync(abs) || !statSync(abs).isFile()) throw new Error(`NSF ファイルが見つかりません: ${abs}`)
  return abs
}

function readNsfInfo(filePath) {
  const file = new Uint8Array(readFileSync(filePath))
  const info = parseNsf(file)
  return { file, info }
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
const FAVORITES_FILE = join(ROOT_DIR, 'favorites.json')
const FAVORITES_VERSION = 2

/** BASE_DIR からの相対パス（/ 区切り）に変換する（保存用インデックス） */
function toRelativeFile(absPath) {
  return relative(BASE_DIR, absPath).split(/[\\/]+/).join('/')
}

/** 保存用の相対パスを現在の BASE_DIR 内の絶対パスに解決する */
function toAbsoluteFile(file) {
  return resolve(BASE_DIR, ...String(file).split('/'))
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
      let file = null
      if (typeof f.file === 'string' && f.file.trim()) {
        // v2 の相対パス（\ 区切りで書かれていても受け付ける）
        file = f.file.trim().replace(/\\/g, '/')
      } else if (typeof f.path === 'string' && f.path.trim()) {
        // v1 の絶対パス → BASE_DIR からの相対パスへ移行（BASE_DIR 外ならファイル名のみ）
        const abs = resolve(f.path)
        file = isInside(BASE_DIR, abs) ? toRelativeFile(abs) : f.path.split(/[\\/]/).pop()
        migrated = true
      }
      if (!file) continue
      const key = pathKey(file) + '#' + Number(f.song)
      if (seen.has(key)) continue // 移行で同じ曲が重複した場合は最初の 1 件を残す
      seen.add(key)
      out.push({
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

function favoriteKey(file, song) {
  return pathKey(file) + '#' + Number(song)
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

/** クライアント向けに、現在の BASE_DIR での絶対パス・ファイル名・有無を付けて返す */
function favoritesForClient(files) {
  const byFile = new Map()
  for (const f of files) byFile.set(pathKey(toRelativeFile(f.path)), f)
  return favorites.map((f) => {
    const found = byFile.get(pathKey(f.file))
    return {
      ...f,
      path: found ? found.path : toAbsoluteFile(f.file),
      name: f.file.split('/').pop(),
      available: !!found,
    }
  })
}

function handleFavorite(body) {
  let abs
  try {
    abs = resolveNsfFile(body.path)
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
  const songNo = Number(body.song)
  if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
    return { ok: false, error: '曲番号が不正です。' }
  }
  // 保存するインデックスは BASE_DIR からの相対パス（v2）
  const file = toRelativeFile(abs)
  const key = favoriteKey(file, songNo)
  const index = favorites.findIndex((f) => favoriteKey(f.file, f.song) === key)
  const want = typeof body.favorite === 'boolean' ? body.favorite : index < 0

  let changed = false
  if (want && index < 0) {
    let nsfTitle = ''
    let artist = ''
    try {
      const { info } = readNsfInfo(abs)
      nsfTitle = info.title || ''
      artist = info.artist || ''
    } catch {
      // タイトルが取れなくても登録はできる
    }
    favorites.push({ file, song: songNo, nsfTitle, artist, addedAt: new Date().toISOString() })
    changed = true
  } else if (!want && index >= 0) {
    favorites.splice(index, 1)
    changed = true
  }
  if (changed) saveFavorites()
  return { ok: true, favorites: favoritesForClient(scanDir(BASE_DIR)) }
}

// ---------------------------------------------------------------------------
// API ハンドラー
// ---------------------------------------------------------------------------
async function collectState() {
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
  } else {
    try {
      const st = await callTool('get_player_state', {}, 1500)
      if (st && st.connected === false) {
        connected = false
        tabs = 0
        lastPlayer = null
        lastPlayerTabs = 0
      } else if (st && st.ok !== false) {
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

  const files = scanDir(BASE_DIR)

  return {
    ok: true,
    baseDir: BASE_DIR,
    files,
    favorites: favoritesForClient(files),
    mcp: {
      ready: !!mcp,
      mode: mcp?.mode ?? null,
      connected,
      tabs,
      error: connected ? null : error,
    },
    player,
    playback: {
      title: playback.title,
      nsf: playback.nsf,
      song: playback.song,
      loop: playback.loop,
      loopFallback: playback.loopFallback,
      tempo: playback.tempo,
      bass: playback.bass,
      delay: playback.delay,
      expression: playback.expression,
      sending: playback.sending,
      error: playback.error,
      lastAction: playback.lastAction,
    },
    watcher: { active: watcher.active, seeks: watcher.seeks, mode: watcher.mode },
    openpianoUrl: OPENPIANO_URL,
    settings: settingsPayload(),
    defaults: { seconds: DEFAULT_SECONDS, probeSeconds: PROBE_SECONDS },
  }
}

/** マスター音量・ベース／その他のエクスポート音量（0..1）を変更して保存する */
function handleVolumes(body) {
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
  if (body.volume != null) {
    // 旧 API 互換: 全体音量としてベース・その他の両方に設定
    const v = Number(body.volume)
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return { ok: false, error: '音量は 0〜1 の数値で指定してください。' }
    }
    bassVolume = otherVolume = Math.round(v * 1000) / 1000
  }
  if (masterVolume == null && bassVolume == null && otherVolume == null) {
    return { ok: false, error: 'masterVolume・bassVolume・otherVolume のいずれかを指定してください。' }
  }
  if (masterVolume != null) exportMasterVolume = masterVolume
  if (bassVolume != null) exportBassVolume = bassVolume
  if (otherVolume != null) exportOtherVolume = otherVolume
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

/** 音の長さ倍率（0.1〜2）を変更して保存する */
function handleDuration(body) {
  const v = Number(body.durationScale ?? body.scale)
  if (!Number.isFinite(v) || v < 0.1 || v > 2) {
    return { ok: false, error: '音の長さ倍率は 0.1〜2 の数値で指定してください。' }
  }
  exportDurationScale = clampDurationScale(v)
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

/** レガートカット対象外のしきい値（0.5〜4 拍。4分音符 = 1）を変更して保存する */
function handleThreshold(body) {
  const v = Number(body.lengthThreshold ?? body.threshold)
  if (!Number.isFinite(v) || v < 0.5 || v > 4) {
    return { ok: false, error: 'しきい値は 0.5〜4 の数値で指定してください（4分音符 = 1）。' }
  }
  exportLengthThreshold = clampLengthThreshold(v)
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

/** ディレイ（エコー）音符の自動除去を変更して保存する */
function handleDelay(body) {
  if (body.removeDelay != null) {
    if (typeof body.removeDelay !== 'boolean') {
      return { ok: false, error: 'removeDelay は true または false で指定してください。' }
    }
    exportRemoveDelay = body.removeDelay
  } else {
    return { ok: false, error: 'removeDelay を指定してください。' }
  }
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の設定を変更して保存する */
function handleExpression(body) {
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
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

/** 曲の切り替え・停止時のフェードアウト設定を変更して保存する（次の切り替え・停止から反映） */
function handleFade(body) {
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
  saveSettings()
  return { ok: true, settings: settingsPayload() }
}

function handleNsfInfo(query) {
  try {
    const abs = resolveNsfFile(query.get('path'))
    const { info } = readNsfInfo(abs)
    return {
      ok: true,
      path: abs,
      name: abs.split(/[\\/]/).pop(),
      title: info.title,
      artist: info.artist,
      copyright: info.copyright,
      songs: info.songs,
      startSong: info.startSong,
      playHz: info.playHz,
      region: info.region,
      loadAddress: '0x' + info.loadAddress.toString(16).toUpperCase(),
      initAddress: '0x' + info.initAddress.toString(16).toUpperCase(),
      playAddress: '0x' + info.playAddress.toString(16).toUpperCase(),
      expansion: info.expansion,
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

function handleDir(body) {
  const raw = String(body.dir ?? '').trim()
  if (!raw) return { ok: false, error: 'ディレクトリを入力してください。' }
  const dir = isAbsolute(raw) ? resolve(raw) : resolve(ROOT_DIR, raw)
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { ok: false, error: `ディレクトリが見つかりません: ${dir}` }
  }
  BASE_DIR = dir
  return { ok: true, baseDir: BASE_DIR, files: scanDir(BASE_DIR) }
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
async function handlePickDir() {
  if (dirPickPromise) return { ok: false, error: 'フォルダ選択ダイアログを開いています。' }
  if (process.platform !== 'win32') {
    return {
      ok: false,
      error:
        'フォルダ選択ダイアログは Windows でのみ利用できます。ディレクトリ欄にパスを直接入力してください。',
    }
  }
  dirPickPromise = pickDirectoryOnWindows(BASE_DIR)
  try {
    const picked = await dirPickPromise
    if (!picked) return { ok: true, canceled: true }
    const dir = resolve(picked)
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      return { ok: false, error: `ディレクトリが見つかりません: ${dir}` }
    }
    BASE_DIR = dir
    return { ok: true, baseDir: BASE_DIR, files: scanDir(BASE_DIR) }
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
    loopMode,
    seconds,
    masterVolume,
    bassVolume,
    otherVolume,
    durationScale,
    lengthThreshold,
    pianoExpression,
    pianoDynamic,
    sustainPedal,
    pedalStyle,
    removeDelay,
  },
) {
  const result = { extracted: null, opNotes: null, pedals: [], loop: null, tempo: null, bass: null, delay: null }

  // OpenPiano 形式へ変換した音符に、ピアノ表現（自動強弱・サスティンペダル）を付ける
  const finalize = (opNotes, sourceNotes, tempo) => {
    // ピアノ表現がオンのときは piano-velocity の強弱（1..127→0..1）にマスター音量を掛ける。
    // ベース／その他の音量（bassVolume / otherVolume）はオフのときだけ有効
    const expr = applyPianoExpression(opNotes, sourceNotes, {
      enabled: pianoExpression,
      dynamic: pianoDynamic,
      pedal: sustainPedal,
      pedalStyle,
      beatSeconds: tempo?.beatSeconds ?? 0.5,
      masterVolume,
    })
    result.opNotes = expr.notes
    result.pedals = expr.pedals
  }

  if (loopMode) {
    const probe = detectNsfLoop(file, { song: songNo, probeLengths: PROBE_LENGTHS, removeDelay })
    if (probe.found) {
      const loopStartFrame = probe.loopStartFrame
      const loopEndFrame = loopStartFrame + probe.periodFrames
      const endSeconds = Math.min(probe.seconds, (loopEndFrame + 1) / probe.playHz)
      const raw = extractNsfNotes(file, { song: probe.song, seconds: endSeconds, removeDelay })
      result.delay = raw.delay
      // 送信前に「イントロ + ループ本体 × LOOP_REPEATS 周」を連結しておく
      // （OpenPiano 側ではシークなしで、つなぎ目もそのまま弾ける）
      const looped = buildLoopedNotes(
        raw.notes,
        { loopStartFrame, periodFrames: probe.periodFrames },
        { repeats: LOOP_REPEATS, maxNotes: MAX_NOTES },
      )
      const firstFrame = raw.notes.length ? raw.notes[0].startFrame : 0
      result.loop = {
        periodSeconds: probe.periodFrames / probe.playHz,
        loopStartSeconds: Math.max(0, (loopStartFrame - firstFrame) / probe.playHz),
        loopEndSeconds: (loopEndFrame - firstFrame) / probe.playHz,
        matchRate: probe.matchRate,
        repeats: looped.repeats,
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
  // ループなし、または検出できなかった場合: 指定秒数をそのまま抽出
  const extracted = extractNsfNotes(file, { song: songNo, seconds, removeDelay })
  result.extracted = extracted
  result.tempo = extracted.tempo
  result.bass = extracted.bass
  result.delay = extracted.delay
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
      abs = resolveNsfFile(body.path)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  stopWatcher()
  playback.sending = true
  playback.error = null
  try {
    const { file, info } = readNsfInfo(abs)
    const songNo = reapply ? playback.song : Number(body.song ?? info.startSong)
    if (!Number.isInteger(songNo) || songNo < 1 || songNo > 255) {
      throw new Error('曲番号が不正です。')
    }
    const loopMode = reapply ? playback.loopMode : body.loop !== false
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
        saveSettings()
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
        saveSettings()
      }
      bassVolume = v
    }
    if (body.otherVolume != null && Number.isFinite(Number(body.otherVolume))) {
      const v = clampVolume(body.otherVolume)
      if (v !== exportOtherVolume) {
        exportOtherVolume = v
        saveSettings()
      }
      otherVolume = v
    }
    if (body.volume != null && Number.isFinite(Number(body.volume))) {
      // 旧 API 互換: 全体音量として両方に適用
      const v = clampVolume(body.volume)
      if (v !== exportBassVolume || v !== exportOtherVolume) {
        exportBassVolume = v
        exportOtherVolume = v
        saveSettings()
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
        saveSettings()
      }
      durationScale = v
    }

    // レガートカット対象外のしきい値（0.5〜4 拍）。body.lengthThreshold があれば設定を更新して使う
    let lengthThreshold = exportLengthThreshold
    if (body.lengthThreshold != null && Number.isFinite(Number(body.lengthThreshold))) {
      const v = clampLengthThreshold(body.lengthThreshold)
      if (v !== exportLengthThreshold) {
        exportLengthThreshold = v
        saveSettings()
      }
      lengthThreshold = v
    }

    const built = buildScore(file, info, songNo, {
      loopMode,
      seconds,
      masterVolume,
      bassVolume,
      otherVolume,
      durationScale,
      lengthThreshold,
      pianoExpression: exportPianoExpression,
      pianoDynamic: exportPianoDynamic,
      sustainPedal: exportSustainPedal,
      pedalStyle: exportPedalStyle,
      removeDelay: exportRemoveDelay,
    })
    const opNotes = built.opNotes
    if (!opNotes || !opNotes.length) {
      throw new Error('この曲には矩形波1・矩形波2・三角波の音符がありません（効果音トラックの可能性があります）。')
    }
    if (opNotes.length > MAX_NOTES) {
      throw new Error(`音符が多すぎます（${opNotes.length} 音、上限は ${MAX_NOTES} 音）。長さを短くしてください。`)
    }

    // ブラウザタブの接続確認
    let st
    try {
      st = await callTool('get_player_state', {}, 4000)
    } catch (err) {
      throw new Error(
        `OpenPiano の MCP サーバーに接続できません: ${err instanceof Error ? err.message : err}`,
      )
    }
    if (st.connected === false) {
      throw new Error(
        'OpenPiano のブラウザタブが接続されていません。右上の「OpenPiano を開く」からページを開いてから、もう一度再生してください。',
      )
    }

    const title = `${info.title} - Song ${songNo}`
    const playInput = { title, notes: opNotes, autoplay: !reapply }
    // サスティンペダル（piano-velocity が生成した区間）は OpenPiano の pedals として渡す
    if (built.pedals.length) playInput.pedals = built.pedals
    // 曲の切り替え時は、前の曲の音量をフェードアウトしてから新しい譜面を送る（再適用時は除く）
    const fadedVolume = reapply ? null : await fadeOutPlayerVolume()
    let res
    try {
      res = await callTool('play_music', playInput, 30000)
    } finally {
      // 成功・失敗にかかわらず OpenPiano の音量を元に戻す
      await restorePlayerVolume(fadedVolume)
    }
    if (!res.ok) throw new Error(res.error ?? 'play_music に失敗しました。')

    // 再適用時は、ロード後に元の位置へシークし、再生中だったら再開する
    let resumed = false
    if (reapply) {
      const pos = Math.max(0, Number(body.position) || 0)
      if (pos > 0.02) {
        await callTool('control_playback', { action: 'seek', seconds: pos }, 5000)
      }
      if (body.wasPlaying) {
        const playRes = await callTool('control_playback', { action: 'play' }, 8000)
        resumed = playRes.ok !== false
      }
    }

    playback.title = title
    playback.nsf = abs
    playback.song = songNo
    playback.loop = built.loop
    playback.loopMode = loopMode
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
    playback.expression = exportPianoExpression
      ? {
          enabled: true,
          dynamic: exportPianoDynamic,
          pedal: exportSustainPedal,
          pedalStyle: exportSustainPedal ? exportPedalStyle : null,
          pedals: built.pedals.length,
        }
      : { enabled: false, dynamic: null, pedal: false, pedalStyle: null, pedals: 0 }
    playback.seconds = built.loop ? null : seconds
    playback.error = null
    playback.lastAction = 'play'

    if (loopMode) startWatcher({ title })

    return {
      ok: true,
      title,
      notes: res.notes,
      durationSeconds: res.duration_seconds,
      playing: reapply ? resumed : res.playing,
      reapplied: reapply,
      loop: built.loop,
      loopFallback: loopMode && !built.loop,
      tempo: built.tempo,
      bass: playback.bass,
      delay: playback.delay,
      expression: playback.expression,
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
async function handleReapply() {
  if (playback.sending) return { ok: false, error: '別の曲を送信中です。少し待ってください。' }
  if (!playback.nsf || playback.song == null || !playback.title) {
    return { ok: true, skipped: true, reason: '再生中の曲がありません。' }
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
  if (!['pause', 'play', 'restart', 'stop', 'seek'].includes(action)) {
    return { ok: false, error: '不明な操作です。' }
  }
  try {
    if (action === 'stop') {
      stopWatcher()
      // 停止時は音量をフェードアウトしてから一時停止し、音量を元に戻す（次回の再生に備える）
      const fadedVolume = await fadeOutPlayerVolume()
      try {
        await callTool('control_playback', { action: 'pause' }, 4000)
        // 停止したら先頭へ戻す（pause の後に seek しないと再生が続いてしまう）
        const res = await callTool('control_playback', { action: 'seek', seconds: 0 }, 5000)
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
      const res = await callTool('control_playback', { action: 'seek', seconds }, 5000)
      playback.lastAction = 'seek'
      return { ok: res.ok !== false, ...res }
    }
    const res = await callTool('control_playback', { action }, 5000)
    playback.lastAction = action
    // 停止後に「再開」「先頭へ」を押したときも、ループ設定が生きていれば監視を再開する
    if (
      (action === 'play' || action === 'restart') &&
      playback.loopMode &&
      playback.title &&
      !watcher.active
    ) {
      startWatcher({ title: playback.title })
    }
    return { ok: res.ok !== false, ...res }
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

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', `http://${GUI_HOST}:${GUI_PORT}`)
    const pathname = url.pathname

    if (req.method === 'GET' && pathname === '/api/state') {
      return sendJson(res, await collectState())
    }
    if (req.method === 'GET' && pathname === '/api/nsf') {
      return sendJson(res, handleNsfInfo(url.searchParams))
    }
    if (req.method === 'POST' && pathname === '/api/play') {
      return sendJson(res, await handlePlay(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/reapply') {
      await readBody(req)
      return sendJson(res, await handleReapply())
    }
    if (req.method === 'POST' && pathname === '/api/control') {
      return sendJson(res, await handleControl(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/dir/pick') {
      await readBody(req)
      return sendJson(res, await handlePickDir())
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
    if (req.method === 'POST' && pathname === '/api/delay') {
      return sendJson(res, handleDelay(await readBody(req)))
    }
    if (req.method === 'POST' && pathname === '/api/fade') {
      return sendJson(res, handleFade(await readBody(req)))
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
  console.log(`NSF ディレクトリ     :  ${BASE_DIR}`)
  console.log(`OpenPiano URL        :  ${OPENPIANO_URL}`)
  console.log(`OpenPiano MCP (stdio):  ${OPENPIANO_DIR}`)
  console.log(`マスター音量         :  ${Math.round(exportMasterVolume * 100)}%`)
  console.log(`ベース音量           :  ${Math.round(exportBassVolume * 100)}%`)
  console.log(`その他の音量         :  ${Math.round(exportOtherVolume * 100)}%`)
  console.log(`音の長さ倍率         :  ${Math.round(exportDurationScale * 100)}%`)
  console.log(`カット対象外しきい値 :  ${exportLengthThreshold} 拍（4分音符 = 1）`)
  console.log(
    `ピアノ表現           :  ${exportPianoExpression ? `有効（強弱 ${exportPianoDynamic} / ペダル ${exportSustainPedal ? exportPedalStyle : 'なし'}）` : '無効'}`,
  )
  console.log(`ディレイ除去         :  ${exportRemoveDelay ? '有効（矩形波2chの遅延重複を除去）' : '無効'}`)
  console.log(`フェードアウト       :  ${exportFadeOut ? `有効（曲の切り替え・停止時に ${exportFadeOutMs}ms）` : '無効'}`)
  // 起動時に MCP サーバー（と WS ブリッジ 4177）を立ち上げておく
  ensureMcp()
    .then(() => console.log(`MCP サーバー起動済み（モード: ${mcp?.mode}）`))
    .catch((err) => console.error(`MCP サーバー起動失敗: ${err instanceof Error ? err.message : err}`))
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
  --port N            GUI サーバーのポート（既定: 5180）
  --openpiano DIR     OpenPiano リポジトリのパス（既定: ${DEFAULT_OPENPIANO_DIR}）
  --openpiano-url U   「OpenPiano を開く」の URL（既定: http://127.0.0.1:5173/）
  --bass-volume V     ベース音量 0〜1（既定: 0.5 = 50%。settings.json があればそちらを優先）
  --other-volume V    ベース以外の音量 0〜1（既定: 0.5 = 50%。settings.json があればそちらを優先）
  --volume V          旧オプション: ベース・その他の両方に同じ音量を設定
  --duration-scale V  音の長さ倍率 0.1〜2（既定: 0.65 = 65%。settings.json があればそちらを優先）
  --length-threshold V  レガートカット対象外のしきい値 0.5〜4 拍（4分音符 = 1。既定: 0.75 = 付点八分音符相当）
  --seconds S         ループ OFF 時に抽出する長さ（秒。既定: 30）
  --probe S           ループ検出に使うエミュレーション長（秒。既定: 120）
  --no-remove-delay   矩形波2chのディレイ（同じ旋律を遅らせて重ねるエコー）音符を除去しない（既定: 除去する）
  --no-fade-out       曲の切り替え・停止時のフェードアウトを行わない（既定: 有効）
  --fade-out-ms N     フェードアウトの長さ（ms、0〜2000。既定: 300。settings.json があればそちらを優先）
  -h, --help          このヘルプを表示
`)
}
