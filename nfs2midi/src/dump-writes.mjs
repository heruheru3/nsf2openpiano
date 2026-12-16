// 指定曲の APU レジスタ書き込みをダンプして、ドライバの挙動を観察する
// 使い方: node src/dump-writes.mjs [nsf] [--song N] [--seconds 5] [--limit 120] [--after 0]
import { readFileSync } from 'node:fs'
import { parseNsf, renderNsf } from '@xromdev/nsf'
import { parseCliArgs, resolveNsfPath } from './lib/args.mjs'

const opts = parseCliArgs(process.argv.slice(2))
const nsfPath = resolveNsfPath(opts)
const file = new Uint8Array(readFileSync(nsfPath))
const info = parseNsf(file)

const song = Number(opts.song ?? info.startSong)
const seconds = Number(opts.seconds ?? 5)
const limit = Number(opts.limit ?? 120)
const after = Number(opts.after ?? 0)

const { writes } = renderNsf(file, song, seconds)

const byAddress = new Map()
for (const w of writes) {
  const key = '0x' + w.address.toString(16).toUpperCase().padStart(4, '0')
  byAddress.set(key, (byAddress.get(key) ?? 0) + 1)
}
console.log(`song=${song} seconds=${seconds} totalWrites=${writes.length}`)
console.log('書き込み先アドレス別件数:')
for (const [addr, count] of [...byAddress.entries()].sort()) {
  console.log(`  ${addr}: ${count}`)
}

console.log(`\n時系列ダンプ（${after}s 以降の先頭 ${limit} 件）:`)
let shown = 0
for (const w of writes) {
  if (w.time < after) continue
  if (shown >= limit) break
  const addr = '0x' + w.address.toString(16).toUpperCase().padStart(4, '0')
  const hex = '0x' + w.value.toString(16).toUpperCase().padStart(2, '0')
  console.log(`${w.time.toFixed(4)}s  ${addr} <- ${hex}`)
  shown++
}
