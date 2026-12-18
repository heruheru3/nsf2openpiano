// OpenPiano MCP サーバーへのクライアント接続
//
// - 既定 (stdio): OpenPiano リポジトリの MCP サーバーを子プロセスとして起動し、
//   MCP (JSON-RPC over stdio) で接続する。サーバーは同時にローカル WebSocket ブリッジ
//   (ws://127.0.0.1:4177/ws) を立ち上げ、ブラウザの OpenPiano タブが自動接続する。
// - --http: 既に起動している OpenPiano MCP Streamable HTTP サーバーに接続する。
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { ROOT_DIR } from './lib/args.mjs'

export const DEFAULT_OPENPIANO_DIR = resolve(ROOT_DIR, '..', 'openpiano')
/** npx 起動で使う npm パッケージ名 */
export const NPX_OPENPIANO_PACKAGE = 'openpiano'
const CLIENT_INFO = { name: 'nfs2openpiano', version: '0.1.0' }
/** MCP サーバーへの接続（initialize 完了まで）の待ち時間の既定値（ミリ秒） */
const DEFAULT_CONNECT_TIMEOUT_MS = 10000
/** npx 起動時の待ち時間の既定値（初回は npm からダウンロードするため長めに取る） */
const DEFAULT_NPX_CONNECT_TIMEOUT_MS = 90000
/** 同梱の openpiano（embedded）起動時の待ち時間の既定値 */
const DEFAULT_EMBEDDED_CONNECT_TIMEOUT_MS = 30000

/**
 * 同梱の openpiano（npm パッケージ openpiano の dist/cli.js）のパスを返す。
 * 環境変数 NSF2OP_EMBEDDED_CLI が指定されていればそれを優先する（テスト・パッケージ配置用）。
 * @returns {string}
 */
export function resolveEmbeddedOpenPianoCli() {
  const explicit = process.env.NSF2OP_EMBEDDED_CLI
  if (explicit && existsSync(explicit)) return resolve(explicit)
  return join(ROOT_DIR, 'node_modules', 'openpiano', 'dist', 'cli.js')
}

/**
 * `npx -y openpiano` を stdio MCP サーバーとして起動するコマンドを組み立てる。
 * Windows では npx.cmd を直接 spawn できない（EINVAL）ため cmd.exe 経由で起動する。
 * @param {{ port?: number | string }} [options]
 * @returns {{ command: string, args: string[] }}
 */
export function buildNpxOpenPianoLaunch(options = {}) {
  const npxArgs = ['-y', NPX_OPENPIANO_PACKAGE]
  if (options.port) npxArgs.push('--port', String(options.port))
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe'
    return { command: comspec, args: ['/d', '/s', '/c', `npx ${npxArgs.join(' ')}`] }
  }
  return { command: 'npx', args: npxArgs }
}

/** Promise にタイムアウトを付ける（タイムアウト時は reject。元の Promise はそのまま） */
function withTimeout(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} がタイムアウトしました（${ms}ms）`)), ms)
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/** callTool の結果から structuredContent、なければ JSON テキストを取り出す */
export function unwrapToolResult(result) {
  if (!result || typeof result !== 'object') return result
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent
  }
  const text = result.content?.find?.((c) => c.type === 'text')?.text
  if (typeof text === 'string') {
    try {
      return JSON.parse(text)
    } catch {
      return { ok: !result.isError, text }
    }
  }
  return result
}

function makeHandle(client, transport, mode, getStderr) {
  return {
    client,
    transport,
    mode,
    getStderr,
    async callTool(name, input = {}) {
      const result = await client.callTool({ name, arguments: input })
      return unwrapToolResult(result)
    },
    async close() {
      try {
        await client.close()
      } catch {
        // 既に閉じている場合は無視
      }
    },
  }
}

/**
 * OpenPiano の MCP サーバーに接続する。
 * @param {{ openpianoDir?: string, launch?: 'repo' | 'npx' | 'embedded', httpUrl?: string, port?: number | string, timeoutMs?: number }} [options]
 *   - launch: 'repo'（既定）= OpenPiano リポジトリの packages/mcp/src/cli.ts を子プロセス起動
 *             'npx' = 公開 npm パッケージ `npx -y openpiano` を子プロセス起動（リポジトリ不要。初回はダウンロード）
 *             'embedded' = 同梱の openpiano（node_modules/openpiano/dist/cli.js）を Node として起動（npx 不要）
 *   - httpUrl 指定時は Streamable HTTP サーバーに接続（launch は無視）
 */
export async function connectOpenPiano(options = {}) {
  const client = new Client(CLIENT_INFO)
  const explicitTimeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : null

  if (options.httpUrl) {
    const timeoutMs = explicitTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS
    const url = String(options.httpUrl)
    const transport = new StreamableHTTPClientTransport(new URL(url))
    try {
      await withTimeout(client.connect(transport), timeoutMs, `OpenPiano MCP HTTP サーバー (${url}) への接続`)
    } catch (err) {
      try {
        transport.close().catch(() => {})
      } catch {
        // 無視
      }
      throw new Error(
        `OpenPiano MCP HTTP サーバー (${url}) に接続できません: ${err instanceof Error ? err.message : err}\n` +
          '先に OpenPiano の MCP HTTP サーバー（`npx -y openpiano mcp --http` または OpenPiano リポジトリで `pnpm mcp:http`）を起動してください。',
      )
    }
    const httpHandle = makeHandle(client, transport, 'http', () => '')
    httpHandle.launch = 'http'
    return httpHandle
  }

  const launch = options.launch === 'npx' ? 'npx' : options.launch === 'embedded' ? 'embedded' : 'repo'
  const timeoutMs =
    explicitTimeoutMs ??
    (launch === 'npx'
      ? DEFAULT_NPX_CONNECT_TIMEOUT_MS
      : launch === 'embedded'
        ? DEFAULT_EMBEDDED_CONNECT_TIMEOUT_MS
        : DEFAULT_CONNECT_TIMEOUT_MS)
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value != null) env[key] = value
  }

  let command
  let args
  let cwd
  if (launch === 'npx') {
    // リポジトリ不要: 公開 npm パッケージの MCP サーバーを子プロセス起動する
    const npx = buildNpxOpenPianoLaunch({ port: options.port })
    command = npx.command
    args = npx.args
    cwd = undefined
  } else if (launch === 'embedded') {
    // 同梱の openpiano（dist/cli.js）を Node として起動する。
    // Electron 内（process.versions.electron あり）では process.execPath が electron.exe なので、
    // ELECTRON_RUN_AS_NODE=1 を付けて Node として実行させる。
    const cliPath = resolveEmbeddedOpenPianoCli()
    if (!existsSync(cliPath)) {
      throw new Error(
        `同梱の OpenPiano MCP サーバーが見つかりません: ${cliPath}\n` +
          '`pnpm install`（または `npm install`）で依存をインストールするか、起動方法を npx / repo に切り替えてください。',
      )
    }
    command = process.execPath
    args = [cliPath]
    if (options.port) args.push('--port', String(options.port))
    cwd = undefined
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  } else {
    // stdio モード（リポジトリ）: OpenPiano リポジトリの MCP サーバーを子プロセスとして起動する
    const dir = resolve(options.openpianoDir ?? DEFAULT_OPENPIANO_DIR)
    const cliPath = join(dir, 'packages', 'mcp', 'src', 'cli.ts')
    if (!existsSync(cliPath)) {
      throw new Error(
        `OpenPiano MCP サーバーが見つかりません: ${cliPath}\n` +
          '起動方法を「同梱の OpenPiano」または「npx -y openpiano（clone 不要）」にするか、--openpiano <OpenPiano リポジトリのパス> を指定してください。',
      )
    }
    command = process.execPath
    args = ['--import', 'tsx', 'packages/mcp/src/cli.ts']
    if (options.port) args.push('--port', String(options.port))
    cwd = dir
  }

  const transport = new StdioClientTransport({
    command,
    args,
    cwd,
    env,
    stderr: 'pipe',
  })
  let stderrText = ''
  transport.stderr?.on('data', (chunk) => {
    stderrText += String(chunk)
  })

  try {
    // 子プロセス（tsx の起動を含む）が initialize に応答しない場合に備えてタイムアウトを設ける。
    // これがないと ensureMcp() の Promise が永遠に pending になり、GUI サーバーの API が
    // すべて MCP 待ちで応答しなくなる（GUI サーバーが固まる）。
    await withTimeout(client.connect(transport), timeoutMs, 'OpenPiano MCP サーバーの起動')
  } catch (err) {
    // タイムアウト・失敗時に起動途中の子プロセスを止める（await しない）
    try {
      transport.close().catch(() => {})
    } catch {
      // 無視
    }
    throw new Error(
      `OpenPiano MCP サーバーの起動に失敗しました: ${err instanceof Error ? err.message : err}\n${stderrText}` +
        (launch === 'npx'
          ? '\n`npx -y openpiano` が実行できるか確認してください（Node.js 22.12+ と npx が必要。初回はネットワークからダウンロードします）。'
          : ''),
    )
  }
  const handle = makeHandle(client, transport, 'stdio', () => stderrText)
  handle.launch = launch
  return handle
}
