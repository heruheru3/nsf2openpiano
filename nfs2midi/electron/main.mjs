// nsf2openpiano — Electron メインプロセス
//   - gui-server.mjs を子プロセス（ELECTRON_RUN_AS_NODE=1）として起動する
//   - BrowserWindow で GUI（http://127.0.0.1:<port>/）を表示する
//   - 設定・お気に入りはユーザーデータディレクトリ（app.getPath('userData')）に保存する
//   - 同梱の openpiano（node_modules/openpiano/dist/cli.js）を MCP サーバーとして起動する
//   - OpenPiano の演奏画面は GUI の「OpenPiano と接続」ボタンを押したときだけ既定のブラウザに開く（自動では開かない）
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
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
  const win = new BrowserWindow({
    // 16:9 を既定にする（レイアウトはどのサイズでも追従する）
    width: 1440,
    height: 810,
    minWidth: 960,
    minHeight: 540,
    backgroundColor: '#0d1424',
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

  // OpenPiano は自動では開かない（接続は GUI の「OpenPiano と接続」ボタンを押してもらう）。
  // ボタンは <a target="_blank"> なので setWindowOpenHandler が既定のブラウザで開く。
  return win
}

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
    if (serverChild && serverChild.exitCode == null) {
      try {
        serverChild.kill()
      } catch {
        // 既に終了している
      }
    }
  })
}
