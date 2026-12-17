// OpenPiano 向けの譜面（秒・velocity 0..1・pedals）を標準 MIDI ファイル（SMF Format 1）に変換する。
// 依存なしの SMF ライター vendor/piano-velocity/src/midi.mjs の writeMidi() を使う。
//
//   - Track 0（コンダクター）: タイトル・テンポ（推定 BPM）・拍子（4/4）
//   - Track 1..N（ピアノ）: 元の NSF チャンネル（note.ch）ごとに 1 トラック・固有の MIDI チャンネルへ分離する。
//     例: pulse1 → ch 0、pulse2 → ch 1、triangle → ch 2（GM ドラム用の ch 9 は後回し）
//     トラック名は元チャンネル名（例: 矩形波1）。各トラックにプログラムチェンジ 0
//     （アコースティックグランドピアノ）、ノートオン／オフ、サスティンペダル（CC64: 127 = on / 0 = off）を入れる。
//   - 秒 → tick の変換は一定テンポ（tempoBpm）で行う。音符・ペダルは拍に量子化しない。
import { writeMidi } from '../vendor/piano-velocity/src/midi.mjs'

export const MIDI_PPQ = 480
const MIN_TEMPO_BPM = 20
const MAX_TEMPO_BPM = 400

/** NSF のチャンネル ID の並び順（基本 3ch → VRC6 → MMC5 → FDS → N163） */
const CHANNEL_ORDER = [
  'pulse1',
  'pulse2',
  'triangle',
  'vrc6_pulse1',
  'vrc6_pulse2',
  'vrc6_saw',
  'mmc5_pulse1',
  'mmc5_pulse2',
  'fds',
  'n163_1',
  'n163_2',
  'n163_3',
  'n163_4',
  'n163_5',
  'n163_6',
  'n163_7',
  'n163_8',
]

/** MIDI チャンネル番号（0 始まり）の割り当て順。GM ドラム用の ch 9 は最後回しにする */
const MIDI_CHANNEL_SLOTS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 13, 14, 15, 9]

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const encodeText = (text) => new TextEncoder().encode(String(text ?? ''))
const orderOfChannel = (id) => {
  const index = CHANNEL_ORDER.indexOf(id)
  return index >= 0 ? index : CHANNEL_ORDER.length
}

/** 音符の ch から、MIDI トラック順（CHANNEL_ORDER、未知は出現順）に並べたチャンネル ID の配列を返す */
export function midiExportChannelOrder(notes = []) {
  const seen = new Set()
  for (const note of notes) {
    if (typeof note.ch === 'string' && note.ch) seen.add(note.ch)
  }
  return [...seen].sort((a, b) => orderOfChannel(a) - orderOfChannel(b))
}

// 同じ tick のイベント順: ノートオフ → ペダルオフ → ペダルオン → ノートオン
// （同音の再打鍵で前の音を確実に切り、ペダルの踏み替えも自然な順序にする）
const NOTE_OFF = 0
const PEDAL_OFF = 1
const PEDAL_ON = 2
const NOTE_ON = 3

/**
 * @param {{
 *   title?: string,
 *   notes: Array<{ pitch: number, time: number, duration: number, velocity?: number, ch?: string }>,
 *   pedals?: Array<{ time: number, duration: number }>,
 *   tempoBpm?: number,
 *   ppq?: number,
 *   channelLabels?: Record<string, string>,
 * }} input
 * @returns {Uint8Array} 標準 MIDI ファイルのバイト列
 */
export function buildMidiFile({
  title = 'NSF Song',
  notes = [],
  pedals = [],
  tempoBpm = 120,
  ppq = MIDI_PPQ,
  channelLabels = {},
} = {}) {
  const bpm =
    Number.isFinite(tempoBpm) && tempoBpm > 0 ? clamp(tempoBpm, MIN_TEMPO_BPM, MAX_TEMPO_BPM) : 120
  const ticksPerSecond = (bpm / 60) * ppq
  const toTick = (seconds) => Math.max(0, Math.round((Number(seconds) || 0) * ticksPerSecond))
  const usPerQuarter = Math.round(60000000 / bpm)

  // 元の NSF チャンネルごとに音符を分ける（ch がない音符は 1 トラックにまとめる）
  const groups = new Map()
  for (const note of notes) {
    const id = typeof note.ch === 'string' && note.ch ? note.ch : ''
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(note)
  }
  const groupIds = [...groups.keys()]
  // Array.prototype.sort は安定ソートなので、未知のチャンネル ID は出現順のまま
  groupIds.sort((a, b) => orderOfChannel(a) - orderOfChannel(b))

  // 1 トラック分の生イベント（ノートオン／オフ + 全チャンネル共通のペダル区間）を作る
  const buildRawEvents = (groupNotes) => {
    const raw = []
    for (const note of groupNotes) {
      const pitch = Math.round(Number(note.pitch))
      if (!Number.isFinite(pitch) || pitch < 0 || pitch > 127) continue
      const velocity = clamp(Math.round((Number(note.velocity) || 0.6) * 127), 1, 127)
      const time = Number(note.time) || 0
      const start = toTick(time)
      const end = Math.max(start + 1, toTick(time + Math.max(0.01, Number(note.duration) || 0.01)))
      raw.push({ tick: start, order: NOTE_ON, status: 0x90, data1: pitch, data2: velocity })
      raw.push({ tick: end, order: NOTE_OFF, status: 0x80, data1: pitch, data2: 0 })
    }
    for (const pedal of pedals) {
      const time = Number(pedal.time) || 0
      const start = toTick(time)
      const end = Math.max(start + 1, toTick(time + Math.max(0.01, Number(pedal.duration) || 0.01)))
      raw.push({ tick: start, order: PEDAL_ON, status: 0xb0, data1: 64, data2: 127 })
      raw.push({ tick: end, order: PEDAL_OFF, status: 0xb0, data1: 64, data2: 0 })
    }
    raw.sort((a, b) => a.tick - b.tick || a.order - b.order)
    return raw
  }

  const conductorEvents = [
    { delta: 0, tick: 0, type: 'meta', metaType: 0x03, data: encodeText(title) },
    {
      delta: 0,
      tick: 0,
      type: 'meta',
      metaType: 0x51,
      data: new Uint8Array([
        (usPerQuarter >> 16) & 0xff,
        (usPerQuarter >> 8) & 0xff,
        usPerQuarter & 0xff,
      ]),
    },
    { delta: 0, tick: 0, type: 'meta', metaType: 0x58, data: new Uint8Array([4, 2, 24, 8]) },
    { delta: 0, tick: 0, type: 'meta', metaType: 0x2f, data: new Uint8Array() },
  ]

  const tracks = [{ index: 0, events: conductorEvents }]
  groupIds.forEach((id, groupIndex) => {
    const channel = MIDI_CHANNEL_SLOTS[Math.min(groupIndex, MIDI_CHANNEL_SLOTS.length - 1)]
    const label = id ? (channelLabels[id] || id) : 'Piano'
    const events = [
      // トラック名（元の NSF チャンネル名。例: 矩形波1）
      { delta: 0, tick: 0, type: 'meta', metaType: 0x03, data: encodeText(label) },
      {
        delta: 0,
        tick: 0,
        type: 'channel',
        status: 0xc0 | channel,
        kind: 0xc0,
        channel,
        data1: 0, // Acoustic Grand Piano
        data2: null,
      },
    ]
    let lastTick = 0
    for (const event of buildRawEvents(groups.get(id))) {
      events.push({
        delta: event.tick - lastTick,
        tick: event.tick,
        type: 'channel',
        status: event.status | channel,
        kind: event.status & 0xf0,
        channel,
        data1: event.data1,
        data2: event.data2,
      })
      lastTick = event.tick
    }
    events.push({
      delta: 0,
      tick: lastTick,
      type: 'meta',
      metaType: 0x2f,
      data: new Uint8Array(),
    })
    tracks.push({ index: groupIndex + 1, events })
  })

  return writeMidi({ format: 1, ppq, tracks })
}
