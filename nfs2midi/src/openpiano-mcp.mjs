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

  if (options.httpUrl) {
    const url = String(options.httpUrl)
    const transport = new StreamableHTTPClientTransport(new URL(url))
    try {
      await client.connect(transport)
    } catch (err) {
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
    await client.connect(transport)
  } catch (err) {
    throw new Error(
      `OpenPiano MCP サーバーの起動に失敗しました: ${err instanceof Error ? err.message : err}\n${stderrText}`,
    )
  }
  return makeHandle(client, transport, 'stdio', () => stderrText)
}
