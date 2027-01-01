// nsf2openpiano — Electron メインプロセス
//   - gui-server.mjs を子プロセス（ELECTRON_RUN_AS_NODE=1）として起動する
//   - BrowserWindow で GUI（http://127.0.0.1:<port>/）を表示する
//   - 設定・お気に入りはユーザーデータディレクトリ（app.getPath('userData')）に保存する
//   - 同梱の openpiano（node_modules/openpiano/dist/cli.js）を MCP サーバーとして起動する
//   - OpenPiano の演奏画面は GUI の「OpenPiano と接続」ボタンを押したときだけ既定のブラウザに開く（自動では開かない）
import { app, BrowserWindow, dialog, ipcMain, powerMonitor, shell } from 'electron'
import { spawn } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
/** アプリのルート（開発時は nfs2midi/、パッケージ時は resources/app） */
const APP_ROOT = app.getAppPath()
const DEFAULT_GUI_PORT = 5180
const GUI_PORT_TRIES = 20
const SERVER_READY_TIMEOUT_MS = 20000

/** Electron の起動引数（--dir PATH）を読む */
function getCliOption(name) {
  const args = process.argv.slice(1)
  const prefix = `--${name}=`
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === `--${name}`) {
      const next = args[i + 1]
      return next != null && !next.startsWith('--') ? next : true
    }
    if (arg.startsWith(prefix)) return arg.slice(prefix.length)
  }
  return null
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory()
  } catch {
    return false
  }
}

/** 設定・お気に入りの保存先。環境変数 NSF2OP_DATA_DIR があればそれを優先（テスト用） */
function resolveDataDir() {
  const override = process.env.NSF2OP_DATA_DIR
  const dir = override ? resolve(override) : app.getPath('userData')
  mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * 旧来の nfs2midi/settings.json・favorites.json を初回だけユーザーデータディレクトリへコピーする。
 * （デスクトップ版はインストール先に書き込めないため保存先を分ける。既存ユーザーの設定を引き継ぐ）
 */
function migrateLegacyFiles(dataDir) {
  for (const name of ['settings.json', 'favorites.json']) {
    const src = join(APP_ROOT, name)
    const dst = join(dataDir, name)
    if (existsSync(dst) || !existsSync(src)) continue
    try {
      copyFileSync(src, dst)
      console.log(`[desktop] ${name} を ${dataDir} にコピーしました`)
      if (name === 'settings.json') adjustMigratedSettings(dst)
    } catch (err) {
      console.error(`[desktop] ${name} のコピーに失敗しました:`, err instanceof Error ? err.message : err)
    }
  }
}

/**
 * 旧 settings.json を引き継ぐとき、MCP の起動方法が未設定 or npx なら embedded（同梱の openpiano）にする。
 * デスクトップ版は Node.js / npx が無くても動く必要があるため（repo / http を明示していればそのまま）。
 */
function adjustMigratedSettings(file) {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
    if (raw.mcpLaunch == null || raw.mcpLaunch === 'npx') {
      raw.mcpLaunch = 'embedded'
      writeFileSync(file, JSON.stringify(raw, null, 2))
      console.log('[desktop] 引き継いだ settings.json の起動方法を embedded（同梱）に変更しました')
    }
  } catch (err) {
    console.error('[desktop] settings.json の補正に失敗しました:', err instanceof Error ? err.message : err)
  }
}

/**
 * NSF を探すディレクトリを決める。
 * 優先順: 起動引数 --dir → 前回 GUI の「読込」で選んだディレクトリ（userData/nsf-dir.txt）→ 環境変数 NSF_DIR
 *         → マイドキュメント（app.getPath('documents')）→ ホーム。
 * 特定のドライブ・フォルダをハードコードしない。起動時にフォルダ選択ダイアログは出さず、
 * NSF が無ければ一覧が空のまま開く（ユーザーが GUI の「読込」で変更する）。
 */
function resolveNsfDir(dataDir) {
  const cliDir = getCliOption('dir')
  if (typeof cliDir === 'string' && cliDir) {
    const p = resolve(cliDir)
    if (isDirectory(p)) return p
  }
  const savedFile = join(dataDir, 'nsf-dir.txt')
  if (existsSync(savedFile)) {
    try {
      const saved = readFileSync(savedFile, 'utf8').trim()
      if (saved && isDirectory(saved)) return saved
    } catch {
      // 読めなければ次へ
    }
  }
  if (process.env.NSF_DIR) {
    const p = resolve(process.env.NSF_DIR)
    if (isDirectory(p)) return p
  }
  // 初期値はマイドキュメント（無ければホーム）
  const documents = app.getPath('documents')
  if (documents && isDirectory(documents)) return documents
  return app.getPath('home')
}

/**
 * GBS を探すディレクトリを決める。
 * --gbs-dir → 前回 GUI の「読込」で選んだディレクトリ（userData/gbs-dir.txt）。
 * どちらも無ければ null（gui-server 側の既定ディレクトリを使う）。
 */
function resolveGbsDir(dataDir) {
  const cliDir = getCliOption('gbs-dir')
  if (typeof cliDir === 'string' && cliDir) {
    const p = resolve(cliDir)
    if (isDirectory(p)) return p
  }
  const savedFile = join(dataDir, 'gbs-dir.txt')
  if (existsSync(savedFile)) {
    try {
      const saved = readFileSync(savedFile, 'utf8').trim()
      if (saved && isDirectory(saved)) return saved
    } catch {
      // 読めなければ次へ
    }
  }
  return null
}

function rememberNsfDir(dataDir, dir, format = 'nsf') {
  try {
    if (typeof dir === 'string' && dir && isDirectory(dir)) {
      const id = String(format || 'nsf').toLowerCase().replace(/[^a-z0-9_-]/g, '') || 'nsf'
      const name = id === 'nsf' ? 'nsf-dir.txt' : `${id}-dir.txt`
      writeFileSync(join(dataDir, name), dir)
    }
  } catch {
    // 保存できなくても続行
  }
}

/** 127.0.0.1 の指定ポートが空いているか */
function isPortFree(port) {
  return new Promise((resolvePort) => {
    const srv = createServer()
    srv.once('error', () => resolvePort(false))
    srv.once('listening', () => srv.close(() => resolvePort(true)))
    srv.listen(port, '127.0.0.1')
  })
}

/** 空きポートを探す（既定 5180 から順に試し、見つからなければ OS に任せる） */
async function findFreePort(start) {
  for (let port = start; port < start + GUI_PORT_TRIES && port <= 65535; port++) {
    if (await isPortFree(port)) return port
  }
  return await new Promise((resolvePort, rejectPort) => {
    const srv = createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : start
      srv.close(() => resolvePort(port))
    })
  })
}

/** gui-server.mjs を子プロセスとして起動する（Electron 同梱の Node で実行） */
function startGuiServer({ port, nsfDir, gbsDir, dataDir }) {
  const serverScript = join(APP_ROOT, 'gui-server.mjs')
  if (!existsSync(serverScript)) {
    throw new Error(`gui-server.mjs が見つかりません: ${serverScript}`)
  }
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NSF2OP_DESKTOP: '1',
    NSF2OP_DATA_DIR: dataDir,
  }
  const embeddedCli = join(APP_ROOT, 'node_modules', 'openpiano', 'dist', 'cli.js')
  if (existsSync(embeddedCli)) env.NSF2OP_EMBEDDED_CLI = embeddedCli
  else console.warn(`[desktop] 同梱の openpiano が見つかりません: ${embeddedCli}`)
  if (process.env.NSF2OP_MCP_PORT) env.NSF2OP_MCP_PORT = process.env.NSF2OP_MCP_PORT

  const args = [serverScript, '--port', String(port), '--dir', nsfDir || APP_ROOT]
  if (gbsDir) args.push('--gbs-dir', gbsDir)
  const child = spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => process.stdout.write(chunk))
  child.stderr.on('data', (chunk) => process.stderr.write(chunk))
  child.on('exit', (code, signal) => {
    console.log(`[desktop] GUI サーバーが終了しました（code=${code} signal=${signal}）`)
  })
  return child
}

/** GUI サーバーが応答するまで待つ */
async function waitForGuiServer(port, serverChild) {
  const deadline = Date.now() + SERVER_READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    if (serverChild.exitCode != null) {
      throw new Error(`GUI サーバーが起動直後に終了しました（終了コード ${serverChild.exitCode}）`)
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/state`, {
        signal: AbortSignal.timeout(1500),
      })
      if (res.ok) return await res.json()
    } catch {
      // まだ起動していない
    }
    await sleep(150)
  }
  throw new Error(`GUI サーバーの起動がタイムアウトしました（ポート ${port}）`)
}

/** 起動中のローディング画面（ウィンドウを先に開いて表示する data URL） */
function buildLoadingPageDataUrl() {
  let iconTag = ''
  try {
    const iconPath = join(APP_ROOT, 'build', 'icon.png')
    if (existsSync(iconPath)) {
      const b64 = readFileSync(iconPath).toString('base64')
      iconTag = `<img src="data:image/png;base64,${b64}" alt="">`
    }
  } catch {
    // アイコンが読めなくても表示は続ける
  }
  const html = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>nsf2openpiano を起動しています</title>
<style>
  html,body{margin:0;height:100%;background:radial-gradient(circle at 50% 38%, #1c2b4f 0%, #0a0f1c 70%);color:#e8ecf5;font-family:"Yu Gothic UI","Meiryo",system-ui,sans-serif;user-select:none;overflow:hidden}
  .box{height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px}
  img{width:112px;height:112px;border-radius:26px;box-shadow:0 10px 34px rgba(0,0,0,.55)}
  h1{font-size:22px;margin:8px 0 0;font-weight:600;letter-spacing:.01em}
  p{font-size:13px;color:#9aa7bd;margin:0}
  .spinner{width:26px;height:26px;margin-top:16px;border:3px solid rgba(255,208,84,.22);border-top-color:#ffd054;border-radius:50%;animation:spin 0.9s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
</style></head><body><div class="box">
  ${iconTag}
  <h1>nsf2openpiano</h1>
  <p>起動しています…（GUI サーバーと MCP ブリッジを準備中）</p>
  <div class="spinner"></div>
</div></body></html>`
  return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`
}

/** メインウィンドウを先に開き、まずローディング画面を表示する */
function createWindow() {
  // タスクバーのアイコン（開発時は Electron 既定になるため、アプリのアイコンがあれば使う）
  const iconPath = join(APP_ROOT, 'build', 'icon.ico')
  const win = new BrowserWindow({
    // 16:9 を既定にする（レイアウトはどのサイズでも追従する）
    width: 1440,
    height: 810,
    minWidth: 960,
    minHeight: 540,
    ...(existsSync(iconPath) ? { icon: iconPath } : {}),
    // デスクトップ版は 2 ウィンドウ方式（案2）:
    //   前面 = この透過・フレームレスの GUI ウィンドウ
    //   背面 = 別ウィンドウで開いた OpenPiano（同じ位置・大きさ）
    // GUI の透明部分（メイン画面の下）から背面の OpenPiano が見え、形状（setShape）で
    // 切り抜いた透過部分はクリックも背面へ通る。OS の枠がないので、トップバーをドラッグ領域にし、
    // 右端に最小化・最大化・閉じるの自前コントロールを置く。
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    title: 'nsf2openpiano',
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  })
  win.loadURL(buildLoadingPageDataUrl())
  return win
}

// ---- 背面の OpenPiano ウィンドウ（透明な GUI ウィンドウの下に敷く） ----
// GUI を背面ウィンドウの子（owned window）にして、GUI が常に上に表示されるようにする。
let mainWindowRef = null
let pianoWindow = null
let pianoWindowShown = false
let appOriginRef = ''
/** 背面ウィンドウに最後に読み込んだ URL のオリジン（公開サイト内のページ遷移を許可するため） */
let pianoBackdropOrigin = ''
/** 背面ウィンドウに最後に読み込んだ URL（予期せず落ちたときの復旧用） */
let pianoLastUrl = ''
/** 背面ウィンドウを破棄中か（closed を予期せぬ終了と誤判定しないため） */
let destroyingPianoWindow = false
let appQuitting = false
/** 背面ウィンドウの自動復旧（長時間放置・スリープ復帰などでのクラッシュ対策） */
let pianoRecoveryTimer = null
let pianoRecoveryReason = ''
let pianoRecoveryTimes = []
const PIANO_RECOVERY_WINDOW_MS = 5 * 60 * 1000
const PIANO_RECOVERY_MAX = 5

/**
 * 背面ウィンドウに読み込んでよい URL か。
 * GUI サーバー同一オリジンの内蔵ビューア（開発版）に加えて、配布版では
 * 公開サイト（https://openpiano.net/ など）や設定の OpenPiano URL を HTTP で開く。
 */
function isAllowedBackdropUrl(url) {
  if (typeof url !== 'string' || !url) return false
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

/** GUI ウィンドウの内容領域と同じ位置・大きさに背面ウィンドウを合わせる */
function syncPianoWindowBounds() {
  if (!pianoWindow || pianoWindow.isDestroyed() || !mainWindowRef || mainWindowRef.isDestroyed()) return
  if (!pianoWindowShown || mainWindowRef.isMinimized()) return
  // setBounds では背面ウィンドウの不可視枠（左右 8px 程度）の分だけはみ出すので、
  // コンテンツ領域（innerWidth × innerHeight と同じ座標系）で合わせる
  const bounds = mainWindowRef.getContentBounds()
  pianoWindow.setContentBounds(bounds)
}

function destroyPianoWindow() {
  if (pianoRecoveryTimer) {
    clearTimeout(pianoRecoveryTimer)
    pianoRecoveryTimer = null
  }
  if (pianoWindow && !pianoWindow.isDestroyed()) {
    destroyingPianoWindow = true
    try {
      pianoWindow.destroy()
    } catch {
      // 既に閉じている
    } finally {
      destroyingPianoWindow = false
    }
  }
  pianoWindow = null
  pianoWindowShown = false
}

/** 背面 OpenPiano が落ちた・閉じられたときに、少し待って自動で開き直す */
function schedulePianoRecovery(reason) {
  if (!pianoWindowShown || appQuitting) return
  pianoRecoveryReason = reason
  if (pianoRecoveryTimer) return
  const delay = pianoRecoveryTimes.length >= 2 ? 3000 : 500
  pianoRecoveryTimer = setTimeout(() => {
    pianoRecoveryTimer = null
    recoverPianoWindow()
  }, delay)
}

/** 背面ウィンドウを作り直して開き直す（クラッシュ・読み込み失敗・予期せぬ閉鎖の復旧） */
function recoverPianoWindow() {
  if (!pianoWindowShown || appQuitting || !pianoLastUrl) return
  const now = Date.now()
  pianoRecoveryTimes = pianoRecoveryTimes.filter((t) => now - t < PIANO_RECOVERY_WINDOW_MS)
  if (pianoRecoveryTimes.length >= PIANO_RECOVERY_MAX) {
    console.warn(`[desktop] 背面 OpenPiano の自動復旧が上限に達しました（${pianoRecoveryReason}）`)
    return
  }
  pianoRecoveryTimes.push(now)
  console.warn(`[desktop] 背面 OpenPiano を自動復旧します（${pianoRecoveryReason}）`)
  const url = pianoLastUrl
  destroyPianoWindow()
  pianoWindowShown = true
  openPianoWindow(url).catch(() => {})
}

/** 背面 OpenPiano ウィンドウを用意する（まだ無ければ作る） */
function ensurePianoWindow() {
  if (pianoWindow && !pianoWindow.isDestroyed()) return pianoWindow
  if (!mainWindowRef || mainWindowRef.isDestroyed()) return null
  const bounds = mainWindowRef.getBounds()
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    show: false,
    skipTaskbar: true,
    focusable: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: '#000000',
    // 背面表示中・スリープ復帰後もタイマーや WebSocket の処理が間引かれないようにする
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false },
  })
  // GUI を背面ウィンドウの子（owned window）にすると Windows のタスクバーから GUI のボタンが
  // 消えてしまうため、親子関係は使わずに、背面がアクティブになるたびに GUI を前面へ戻す。
  win.on('focus', () => {
    if (mainWindowRef && !mainWindowRef.isDestroyed()) mainWindowRef.moveTop()
  })
  // 外部の OpenPiano（公開サイト）を開いたときは初期カメラを First person に合わせる
  win.webContents.on('did-finish-load', () => {
    let localOrigin = ''
    try {
      localOrigin = appOriginRef ? new URL(appOriginRef).origin : ''
    } catch {
      localOrigin = ''
    }
    if (pianoBackdropOrigin && pianoBackdropOrigin !== localOrigin) {
      applyExternalOpenPianoCamera(win)
    }
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {})
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    // GUI サーバー同一オリジン（内蔵ビューア）と、背面で開いている OpenPiano のオリジン内の遷移は許可。
    // それ以外の外部サイトへの遷移は既定のブラウザで開く
    let allowed = false
    try {
      const parsed = new URL(url)
      allowed =
        (!!appOriginRef && url.startsWith(`${appOriginRef}/`)) ||
        (!!pianoBackdropOrigin && parsed.origin === pianoBackdropOrigin)
    } catch {
      allowed = false
    }
    if (!allowed) {
      event.preventDefault()
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {})
    }
  })
  // 長時間放置・スリープ復帰などでレンダラが落ちたり固まったりしたら自動で作り直す
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details && details.reason === 'clean-exit') return
    schedulePianoRecovery(`render-process-gone: ${(details && details.reason) || 'unknown'}`)
  })
  win.on('unresponsive', () => schedulePianoRecovery('unresponsive'))
  win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
    if (!isMainFrame || code === -3) return // -3 は読み込み中のキャンセル
    schedulePianoRecovery(`did-fail-load: ${code} ${description}`)
  })
  win.on('closed', () => {
    if (pianoWindow !== win) return
    pianoWindow = null
    const unexpected = pianoWindowShown && !destroyingPianoWindow && !appQuitting
    pianoWindowShown = false
    pianoBackdropOrigin = ''
    if (unexpected) {
      // 閉じられた背面ウィンドウを開き直す（schedulePianoRecovery は表示中フラグを見る）
      pianoWindowShown = true
      schedulePianoRecovery('closed')
    }
  })
  pianoWindow = win
  return win
}

/**
 * 公開サイト（openpiano.net など独自パッチのない OpenPiano）では URL の ?camera=pov が効かないため、
 * 読み込み後にカメラ切替 UI の First person（#cameras [data-key="pov"]）を自動で押す。
 * ボタンは SPA の初期化後に現れるので、見つかるまで少しリトライする。
 */
const EXTERNAL_POV_SCRIPT = `(() => {
  const b = document.querySelector('#cameras [data-key="pov"]')
  if (!b) return false
  if (b.getAttribute('aria-checked') !== 'true') b.click()
  // 再生中（isRendering）は OpenPiano 側がカメラ切替を無視するので、切り替わったか（aria-checked）を確認して再試行する
  return b.getAttribute('aria-checked') === 'true'
})()`

function applyExternalOpenPianoCamera(win) {
  let tries = 20
  const attempt = async () => {
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    try {
      const done = await win.webContents.executeJavaScript(EXTERNAL_POV_SCRIPT, true)
      if (done) return
    } catch {
      // ページ遷移中など
    }
    if (tries-- > 0) setTimeout(attempt, 250)
  }
  attempt()
}

/** 背面ウィンドウで OpenPiano を開く */
async function openPianoWindow(url) {
  if (!isAllowedBackdropUrl(url) || !mainWindowRef || mainWindowRef.isDestroyed()) return { ok: false }
  pianoLastUrl = url
  try {
    pianoBackdropOrigin = new URL(url).origin
  } catch {
    pianoBackdropOrigin = ''
  }
  const win = ensurePianoWindow()
  if (!win) return { ok: false }
  win.setContentBounds(mainWindowRef.getContentBounds())
  pianoWindowShown = true
  if (win.webContents.getURL() !== url) {
    try {
      await win.loadURL(url)
    } catch {
      // 読み込み中のキャンセルなど
    }
  }
  if (!win.isDestroyed() && pianoWindowShown) {
    win.showInactive()
    mainWindowRef.focus()
    mainWindowRef.moveTop()
  }
  return { ok: true }
}

/** 背面ウィンドウを閉じて GUI を通常のウィンドウに戻す */
function closePianoWindow() {
  pianoLastUrl = ''
  pianoWindowShown = false
  destroyPianoWindow()
}

/** 背面ウィンドウを再読み込みする（「隠す→開く」と同じくウィンドウ自体を作り直す） */
async function reloadPianoWindow() {
  if (!pianoWindowShown || !pianoLastUrl) return false
  const url = pianoLastUrl
  // 同じウィンドウの webContents.reload() では、スリープ明けに透明になる描画不具合が
  // 直らないことがあるため、ウィンドウを破棄して作り直す
  destroyPianoWindow()
  pianoWindowShown = true
  const res = await openPianoWindow(url)
  return res.ok === true
}

// ---- フレームレス・透過ウィンドウの自前リサイズ ----
// OS のリサイズ枠が効かない（透過ウィンドウ・setShape の形状外）ため、
// レンダラの端ゾーン（8 方向）で掴んだドラッグを IPC で受けてウィンドウをリサイズする。
const WINDOW_MIN_WIDTH = 960
const WINDOW_MIN_HEIGHT = 540
const RESIZE_DIRECTIONS = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']
let windowResizeState = null

function startWindowResize(dir, screenX, screenY) {
  const win = mainWindowRef
  if (!win || win.isDestroyed() || win.isMaximized()) return
  if (!RESIZE_DIRECTIONS.includes(dir)) return
  windowResizeState = {
    dir,
    startX: Number(screenX),
    startY: Number(screenY),
    bounds: win.getBounds(),
  }
}

function moveWindowResize(screenX, screenY) {
  const st = windowResizeState
  const win = mainWindowRef
  if (!st || !win || win.isDestroyed()) return
  if (!Number.isFinite(Number(screenX)) || !Number.isFinite(Number(screenY))) return
  const dx = Number(screenX) - st.startX
  const dy = Number(screenY) - st.startY
  let { x, y, width, height } = st.bounds
  if (st.dir.includes('e')) width += dx
  if (st.dir.includes('s')) height += dy
  if (st.dir.includes('w')) {
    x += dx
    width -= dx
  }
  if (st.dir.includes('n')) {
    y += dy
    height -= dy
  }
  // 最小サイズを下回らないように、掴んでいる辺だけ止める
  if (width < WINDOW_MIN_WIDTH) {
    if (st.dir.includes('w')) x = st.bounds.x + st.bounds.width - WINDOW_MIN_WIDTH
    width = WINDOW_MIN_WIDTH
  }
  if (height < WINDOW_MIN_HEIGHT) {
    if (st.dir.includes('n')) y = st.bounds.y + st.bounds.height - WINDOW_MIN_HEIGHT
    height = WINDOW_MIN_HEIGHT
  }
  win.setBounds({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
}

function endWindowResize() {
  windowResizeState = null
}

/**
 * GUI ウィンドウの形状を設定する（Windows/Linux の setShape）。
 * 透過部分（OpenPiano を見せる・操作する領域）は形状から外れ、描画もクリックも背面へ通る。
 * null を渡すと形状を解除して通常のウィンドウ全体に戻す。
 */
function applyWindowShape(rects) {
  const win = mainWindowRef
  if (!win || win.isDestroyed()) return
  if (!Array.isArray(rects)) {
    try {
      win.setShape([])
    } catch {
      // macOS など未対応の環境
    }
    return
  }
  const clean = rects
    .filter((r) => r && [r.x, r.y, r.width, r.height].every((n) => Number.isFinite(Number(n))))
    .slice(0, 64)
    .map((r) => ({
      x: Math.round(Number(r.x)),
      y: Math.round(Number(r.y)),
      width: Math.max(1, Math.round(Number(r.width))),
      height: Math.max(1, Math.round(Number(r.height))),
    }))
  if (!clean.length) {
    try {
      win.setShape([])
    } catch {
      // 未対応
    }
    return
  }
  try {
    win.setShape(clean)
  } catch {
    // macOS など未対応の環境
  }
}

/** 外部リンク（「OpenPiano と接続」など）を既定のブラウザで開き、アプリ外への遷移を防ぐ */
function attachNavigationHandlers(win, appOrigin) {
  // target="_blank" のリンクは既定のブラウザで開く
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch(() => {})
    }
    return { action: 'deny' }
  })
  // アプリ外への画面遷移も既定のブラウザに回す
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(appOrigin)) {
      event.preventDefault()
      if (!/^https?:\/\//i.test(url)) return
      shell.openExternal(url).catch(() => {})
    }
  })
}

let serverChild = null
/** フォルダ選択ダイアログの初期ディレクトリとして使う現在の BASE_DIR */
let currentBaseDir = null

async function start() {
  const dataDir = resolveDataDir()
  migrateLegacyFiles(dataDir)

  // NSF ディレクトリ: --dir → 前回 GUI の「読込」で選んだディレクトリ → NSF_DIR → マイドキュメント → ホーム。
  // 起動時にフォルダ選択ダイアログは出さない（NSF が無ければ一覧が空で開くので、GUI の「読込」で変更してもらう）。
  const nsfDir = resolveNsfDir(dataDir)
  const gbsDir = resolveGbsDir(dataDir)
  currentBaseDir = nsfDir

  // GUI ポート: 環境変数 NSF2OP_PORT があればそれを優先（併用起動・テスト用）。
  // 既定は 5180 から順に空きポートを探す（既存の gui-server が 5180 を使っていても共存できる）
  const envPort = Number(process.env.NSF2OP_PORT)
  const port =
    Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535
      ? envPort
      : await findFreePort(DEFAULT_GUI_PORT)
  console.log(`[desktop] GUI サーバーを起動します（ポート ${port}、データ: ${dataDir}）`)
  console.log(`[desktop] NSF ディレクトリ: ${nsfDir ?? '(なし)'}`)
  if (gbsDir) console.log(`[desktop] GBS ディレクトリ: ${gbsDir}`)

  // 起動（サーバー起動〜gui-server の応答待ち）に時間がかかるので、先にウィンドウを開いてローディング画面を出す
  const win = createWindow()
  const appOrigin = `http://127.0.0.1:${port}`
  attachNavigationHandlers(win, appOrigin)

  serverChild = startGuiServer({ port, nsfDir, gbsDir, dataDir })

  try {
    const state = await waitForGuiServer(port, serverChild)
    if (state?.baseDir) currentBaseDir = state.baseDir
  } catch (err) {
    try {
      win.destroy()
    } catch {
      // 既に閉じている
    }
    dialog.showErrorBox(
      'nsf2openpiano の起動に失敗しました',
      err instanceof Error ? err.message : String(err),
    )
    app.quit()
    return
  }

  // ローディング画面から GUI 本体へ切り替える
  win.loadURL(`${appOrigin}/`)

  ipcMain.handle('pick-dir', async (_event, defaultPath, format) => {
    const formatId = typeof format === 'string' && format ? format.toLowerCase() : 'nsf'
    const initial = typeof defaultPath === 'string' && isDirectory(defaultPath)
      ? defaultPath
      : currentBaseDir || undefined
    const label = formatId.toUpperCase()
    const result = await dialog.showOpenDialog(win, {
      title: `${label} ファイルがあるディレクトリを選択`,
      properties: ['openDirectory'],
      defaultPath: initial,
      buttonLabel: 'このフォルダを読み込む',
    })
    return { canceled: result.canceled, path: result.filePaths[0] || null }
  })
  ipcMain.on('save-base-dir', (_event, dir, format) => {
    if (typeof dir === 'string' && dir) {
      const formatId = typeof format === 'string' && format ? format.toLowerCase() : 'nsf'
      if (formatId === 'nsf') currentBaseDir = dir
      rememberNsfDir(dataDir, dir, formatId)
    }
  })

  // ---- 透過・フレームレス GUI のウィンドウ操作と、背面 OpenPiano ウィンドウ（案2）の同期 ----
  mainWindowRef = win
  appOriginRef = appOrigin
  win.on('move', syncPianoWindowBounds)
  win.on('resize', syncPianoWindowBounds)
  win.on('maximize', () => {
    syncPianoWindowBounds()
    if (!win.isDestroyed()) win.webContents.send('window:maximized', true)
  })
  win.on('unmaximize', () => {
    syncPianoWindowBounds()
    if (!win.isDestroyed()) win.webContents.send('window:maximized', false)
  })
  // アプリ（GUI）をクリック・Alt+Tab・タスクバーから前面に戻したとき、
  // 背面 OpenPiano も一緒に前面へ持ち上げる（背面だけ他のウィンドウの後ろに残るのを防ぐ）。
  // 背面を先に前面へ出し、直後に GUI を前面へ戻すと、GUI が最前面・背面がそのすぐ後ろになる。
  const raiseBackdropWithWindow = () => {
    if (!pianoWindowShown || !pianoWindow || pianoWindow.isDestroyed()) return
    if (!win || win.isDestroyed() || win.isMinimized()) return
    pianoWindow.moveTop()
    win.moveTop()
  }
  win.on('focus', raiseBackdropWithWindow)
  win.on('show', raiseBackdropWithWindow)
  win.on('restore', () => {
    syncPianoWindowBounds()
    if (pianoWindowShown && pianoWindow && !pianoWindow.isDestroyed()) {
      pianoWindow.setContentBounds(win.getContentBounds())
      pianoWindow.showInactive()
    }
    raiseBackdropWithWindow()
    win.focus()
  })
  win.on('minimize', () => {
    if (pianoWindow && !pianoWindow.isDestroyed()) pianoWindow.hide()
  })
  win.on('closed', () => {
    destroyPianoWindow()
    if (mainWindowRef === win) mainWindowRef = null
  })

  // OpenPiano の背面ウィンドウを開く・閉じる・再読込する（URL は GUI サーバーと同じオリジンのみ許可）
  ipcMain.handle('openpiano:open', async (_event, url) => openPianoWindow(url))
  ipcMain.handle('openpiano:close', () => {
    closePianoWindow()
    return { ok: true }
  })
  ipcMain.handle('openpiano:reload', async () => {
    const ok = await reloadPianoWindow()
    return { ok }
  })
  // GUI の透過部分を OS のウィンドウ形状で切り抜き、背面の OpenPiano を表示・操作できるようにする
  ipcMain.on('openpiano:shape', (_event, rects) => applyWindowShape(rects))
  // フレームレス・透過ウィンドウの端ドラッグによる自前リサイズ
  ipcMain.on('window:resize-start', (_event, dir, screenX, screenY) => startWindowResize(dir, screenX, screenY))
  ipcMain.on('window:resize-move', (_event, screenX, screenY) => moveWindowResize(screenX, screenY))
  ipcMain.on('window:resize-end', () => endWindowResize())
  // フレームレスウィンドウの最小化・最大化・閉じる（トップバー右端の自前コントロール）
  ipcMain.on('window:control', (_event, action) => {
    if (!win || win.isDestroyed()) return
    if (action === 'minimize') win.minimize()
    else if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'close') win.close()
  })

  // OpenPiano は自動では開かない（接続は GUI の「OpenPiano と接続」ボタンを押してもらう）。
  // ボタンは <a target="_blank"> なので setWindowOpenHandler が既定のブラウザで開く。
  return win
}

// Windows のタスクバーでアプリのアイコン・グループを正しく扱う（electron-builder の appId と同じ）
if (process.platform === 'win32') app.setAppUserModelId('com.nsf2openpiano.desktop')

const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
} else {
  let mainWindow = null
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })

  app.whenReady().then(async () => {
    // スリープ復帰後は背面ウィンドウの描画が透明になる（消える）ことがあるため、
    // 表示中ならウィンドウを作り直して読み込み直す
    powerMonitor.on('resume', () => {
      if (pianoWindowShown) schedulePianoRecovery('resume')
    })
    mainWindow = await start()
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0 && mainWindow) {
        mainWindow.show()
      }
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })

  app.on('before-quit', () => {
    appQuitting = true
    destroyPianoWindow()
    if (serverChild && serverChild.exitCode == null) {
      try {
        serverChild.kill()
      } catch {
        // 既に終了している
      }
    }
  })
}
