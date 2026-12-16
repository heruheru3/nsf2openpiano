// 共通ユーティリティ: パス解決と簡易 CLI 引数パーサー
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** nfs2midi/ ディレクトリ */
export const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SAMPLE_DIRS = ['nsffile_sample', 'sffile_sample']

/** nsffile_sample/ にある最初の .nsf ファイルの絶対パスを返す */
export function findDefaultNsf() {
  for (const dir of SAMPLE_DIRS) {
    const sampleDir = join(ROOT_DIR, dir)
    if (!existsSync(sampleDir)) continue
    const found = readdirSync(sampleDir)
      .filter((name) => name.toLowerCase().endsWith('.nsf'))
      .sort()[0]
    if (found) return join(sampleDir, found)
  }
  return undefined
}

/**
 * 簡易 CLI パーサー。
 *   --key value / --key=value / --flag  と位置引数（_）を返す。
 * booleanKeys に含まれるキーは値なしで true になる。
 */
export function parseCliArgs(argv, booleanKeys = []) {
  const opts = { _: [] }
  const bools = new Set(booleanKeys)
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=')
      if (eq >= 0) {
        opts[arg.slice(2, eq)] = arg.slice(eq + 1)
      } else {
        const key = arg.slice(2)
        if (bools.has(key)) {
          opts[key] = true
        } else if (i + 1 < argv.length) {
          opts[key] = argv[++i]
        } else {
          opts[key] = true
        }
      }
    } else {
      opts._.push(arg)
    }
  }
  return opts
}

/** 位置引数または既定のサンプルから NSF パスを決める */
export function resolveNsfPath(opts) {
  const given = opts._[0] ?? opts.nsf
  if (given) return resolve(String(given))
  const fallback = findDefaultNsf()
  if (!fallback) throw new Error('NSF ファイルを指定してください（例: node nsf2openpiano.mjs path/to/file.nsf）')
  return fallback
}
