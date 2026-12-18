// NSF / GBS から音符を抽出して表示・JSON 保存する CLI
// 使い方: node src/extract-notes.mjs [nsf/gbs] [--song N] [--seconds 30] [--json out.json] [--limit 30]
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseCliArgs, resolveNsfPath } from './lib/args.mjs'
import { extractNsfNotes, midiToName, toOpenPianoNotes } from './extract.mjs'
import { extractGbsNotes } from './gbs-extract.mjs'

const opts = parseCliArgs(process.argv.slice(2))
const nsfPath = resolveNsfPath(opts)
const file = new Uint8Array(readFileSync(nsfPath))
const song = opts.song != null ? Number(opts.song) : undefined
const seconds = opts.seconds != null ? Number(opts.seconds) : 30
const limit = opts.limit != null ? Number(opts.limit) : 30

const isGbs = nsfPath.toLowerCase().endsWith('.gbs')
const result = isGbs ? extractGbsNotes(file, { song, seconds }) : extractNsfNotes(file, { song, seconds })
const { info, playHz, notes, stats } = result
const opNotes = toOpenPianoNotes(notes, playHz)

console.log(`${isGbs ? 'GBS' : 'NSF'}: ${nsfPath}`)
console.log(`曲: ${info.title} / ${info.artist} / song ${result.song}（全 ${info.songs} 曲）`)
console.log(`抽出時間: ${result.seconds}s  playHz: ${playHz.toFixed(4)}  フレーム数: ${stats.frames}`)
console.log('\nチャンネル別:')
for (const [id, s] of Object.entries(stats.perChannel)) {
  const range = s.notes ? `${s.minMidiName}(${s.minMidi}) 〜 ${s.maxMidiName}(${s.maxMidi})` : '音符なし'
  console.log(`  ${s.label.padEnd(6)} ${id.padEnd(8)}: ${String(s.notes).padStart(4)} 音  音域 ${range}`)
}
console.log(`\n合計 ${stats.totalNotes} 音 / 先頭 ${stats.firstNoteSeconds}s / 末尾 ${stats.musicEndSeconds}s`)
console.log('破棄:', stats.dropped, ' / 総書き込み数:', stats.totalWrites)

console.log(`\n先頭 ${limit} 音:`)
console.log('   time   dur   ch       note  midi  vel  hand')
const offset = notes.length ? notes[0].startFrame : 0
for (const n of notes.slice(0, limit)) {
  const t = ((n.startFrame - offset) / playHz).toFixed(3).padStart(6)
  const d = ((n.endFrame - n.startFrame) / playHz).toFixed(3).padStart(5)
  const name = midiToName(n.midi).padEnd(4)
  console.log(`${t}s ${d}s  ${n.ch.padEnd(8)} ${name}  ${String(n.midi).padStart(4)}  ${n.velocity.toFixed(2)}  ${n.hand}`)
}

// 参考: 同時に鳴る最大音数
let maxPolyphony = 0
for (let i = 0; i < notes.length; i++) {
  const t = notes[i].startFrame
  const active = notes.filter((n) => n.startFrame <= t && n.endFrame > t).length
  if (active > maxPolyphony) maxPolyphony = active
}
console.log(`\n最大同時発音数（全チャンネル合計）: ${maxPolyphony}`)

if (opts.json) {
  const outPath = resolve(String(opts.json))
  const payload = {
    format: isGbs ? 'gbs' : 'nsf',
    source: nsfPath,
    title: info.title,
    artist: info.artist,
    copyright: info.copyright,
    song: result.song,
    seconds: result.seconds,
    playHz,
    stats: result.stats,
    notes,
    openpianoNotes: opNotes,
  }
  writeFileSync(outPath, JSON.stringify(payload, null, 2))
  console.log(`\nJSON を保存しました: ${outPath}（${opNotes.length} 音）`)
}
