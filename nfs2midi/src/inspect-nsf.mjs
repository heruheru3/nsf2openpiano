// NSF / GBS のヘッダ情報を表示する
import { readFileSync } from 'node:fs'
import { parseNsf } from '@xromdev/nsf'
import { parseCliArgs, resolveNsfPath } from './lib/args.mjs'
import { parseGbsHeader } from './gbs-extract.mjs'

const opts = parseCliArgs(process.argv.slice(2))
const nsfPath = resolveNsfPath(opts)
const file = new Uint8Array(readFileSync(nsfPath))
const isGbs = nsfPath.toLowerCase().endsWith('.gbs')
const info = isGbs ? parseGbsHeader(file) : parseNsf(file)

console.log(isGbs ? 'GBS:' : 'NSF:', nsfPath)
if (isGbs) {
  console.log({
    title: info.title,
    artist: info.artist,
    copyright: info.copyright,
    songs: info.songs,
    startSong: info.startSong,
    loadAddress: '0x' + info.loadAddress.toString(16).toUpperCase(),
    initAddress: '0x' + info.initAddress.toString(16).toUpperCase(),
    playAddress: '0x' + info.playAddress.toString(16).toUpperCase(),
    stackPointer: '0x' + info.stackPointer.toString(16).toUpperCase(),
    tma: info.tma,
    tac: info.tac,
    playHz: info.playHz,
    region: info.region,
    dataLength: info.dataLength,
  })
} else {
  console.log({
    title: info.title,
    artist: info.artist,
    copyright: info.copyright,
    songs: info.songs,
    startSong: info.startSong,
    loadAddress: '0x' + info.loadAddress.toString(16).toUpperCase(),
    initAddress: '0x' + info.initAddress.toString(16).toUpperCase(),
    playAddress: '0x' + info.playAddress.toString(16).toUpperCase(),
    playHz: info.playHz,
    region: info.region,
    banks: info.banks,
    expansion: info.expansion,
    dataLength: info.data.length,
  })
}
