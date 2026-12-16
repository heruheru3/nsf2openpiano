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
const CLIENT_INFO = { name: 'nfs2openpiano', version: '0.1.0' }
/** MCP サーバーへの接続（initialize 完了まで）の待ち時間の既定値（ミリ秒） */
const DEFAULT_CONNECT_TIMEOUT_MS = 10000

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
 * @param {{ openpianoDir?: string, httpUrl?: string, port?: number | string }} [options]
 */
export async function connectOpenPiano(options = {}) {
  const client = new Client(CLIENT_INFO)
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_CONNECT_TIMEOUT_MS

  if (options.httpUrl) {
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
          '先に OpenPiano リポジトリで `pnpm mcp:http` を起動してください。',
      )
    }
    return makeHandle(client, transport, 'http', () => '')
  }

  // stdio モード: OpenPiano の MCP サーバーを子プロセスとして起動する
  const dir = resolve(options.openpianoDir ?? DEFAULT_OPENPIANO_DIR)
  const cliPath = join(dir, 'packages', 'mcp', 'src', 'cli.ts')
  if (!existsSync(cliPath)) {
    throw new Error(
      `OpenPiano MCP サーバーが見つかりません: ${cliPath}\n` +
        '--openpiano <OpenPiano リポジトリのパス> を指定してください。',
    )
  }
  const args = ['--import', 'tsx', 'packages/mcp/src/cli.ts']
  if (options.port) args.push('--port', String(options.port))

  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value != null) env[key] = value
  }

  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    cwd: dir,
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
      `OpenPiano MCP サーバーの起動に失敗しました: ${err instanceof Error ? err.message : err}\n${stderrText}`,
    )
  }
  return makeHandle(client, transport, 'stdio', () => stderrText)
}
