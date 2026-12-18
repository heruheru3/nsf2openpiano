// gbsplay（libgbs）を WebAssembly にビルドした GBS プレイヤーコアのローダー。
// ソースとビルドスクリプトは nfs2midi/gbs-core/、ビルド成果物は vendor/gbs-core/gbs-core.wasm。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const GBS_CORE_WASM = resolve(HERE, '../vendor/gbs-core/gbs-core.wasm')

/** WASM インスタンスは 1 つだけ作って使い回す（抽出は同期処理なので競合しない） */
let cached = null

function readCString(u8, ptr, maxLen = 256) {
  if (!ptr) return ''
  let s = ''
  for (let i = 0; i < maxLen; i++) {
    const c = u8()[ptr + i]
    if (!c) break
    s += String.fromCharCode(c)
  }
  return s
}

/**
 * GBS プレイヤーコアを読み込み、操作用のオブジェクトを返す。
 * 状態は 4ch × 8 個の double（[audible, level, freq, trigger, master, env_volume, div_tc, wave_scale]）。
 */
export function loadGbsCore() {
  if (cached) return cached
  if (!existsSync(GBS_CORE_WASM)) {
    throw new Error('GBS コア（gbs-core.wasm）が見つかりません。nfs2midi/gbs-core/build.mjs でビルドしてください。')
  }
  const module = new WebAssembly.Module(readFileSync(GBS_CORE_WASM))
  const instance = new WebAssembly.Instance(module, {
    env: { pow: Math.pow, round: Math.round },
  })
  const ex = instance.exports
  const u8 = () => new Uint8Array(ex.memory.buffer)

  const core = {
    /** GBS ファイルの内容（Uint8Array）を読み込む。成功なら 0 */
    open(file) {
      const bytes = file instanceof Uint8Array ? file : new Uint8Array(file)
      const ptr = ex.malloc(bytes.length)
      if (!ptr) return -2
      u8().set(bytes, ptr)
      const rc = ex.gbsc_open(ptr, bytes.length)
      ex.free(ptr)
      return rc
    },
    songCount: () => ex.gbsc_song_count(),
    defaultSong: () => ex.gbsc_default_song(),
    title: () => readCString(u8, ex.gbsc_title()),
    author: () => readCString(u8, ex.gbsc_author()),
    copyright: () => readCString(u8, ex.gbsc_copyright()),
    loadAddr: () => ex.gbsc_load_addr(),
    initAddr: () => ex.gbsc_init_addr(),
    playAddr: () => ex.gbsc_play_addr(),
    /** 曲を初期化する（subsong は 0 始まりのインデックス） */
    init(subsongIndex) {
      return ex.gbsc_init(subsongIndex)
    },
    /** targetCycles（GB クロック 4194304Hz のサイクル）までエミュレーションを進める。継続可能なら 1 */
    advance(targetCycles) {
      return ex.gbsc_advance(targetCycles)
    },
    seconds: () => ex.gbsc_seconds(),
    /** 現在の 4ch 状態を読み出して返す（トリガーフラグは読み出しでクリアされる） */
    readState() {
      const ptr = ex.gbsc_state(1)
      return new Float64Array(ex.memory.buffer, ptr, 32).slice()
    },
    /**
     * 原曲プレビュー用に PCM（モノラル Float32、-1..1）をレンダリングして返す。
     * subsongIndex は 0 始まり。エミュレーション状態は開き直される（次の抽出で再オープン）。
     */
    renderPcm(file, subsongIndex, seconds, sampleRate) {
      const bytes = file instanceof Uint8Array ? file : new Uint8Array(file)
      const ptr = ex.malloc(bytes.length)
      if (!ptr) throw new Error('GBS コアのメモリを確保できませんでした。')
      u8().set(bytes, ptr)
      const frames = ex.gbsc_render_pcm(ptr, bytes.length, subsongIndex, seconds, sampleRate)
      ex.free(ptr)
      if (frames < 0) throw new Error(`GBS の音声をレンダリングできませんでした（エラーコード ${frames}）。`)
      const pcmPtr = ex.gbsc_pcm_ptr()
      const src = new Int16Array(ex.memory.buffer, pcmPtr, frames)
      const out = new Float32Array(frames)
      for (let i = 0; i < frames; i++) out[i] = src[i] / 32768
      return out
    },
    close() {
      ex.gbsc_close()
    },
    exports: ex,
  }
  cached = core
  return core
}
