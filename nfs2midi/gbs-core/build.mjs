import { execFileSync } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..')
const srcDir = resolve(root, 'tool_sample/gbsplay')
const buildDir = resolve(here, 'build')
mkdirSync(buildDir, { recursive: true })

const target = 'wasm32-unknown-unknown'
const common = ['--target=' + target, '-O3', '-flto', '-nostdlib', '-DNDEBUG', '-I' + resolve(here, 'shim'), '-I' + resolve(here, 'generated'), '-I' + srcDir]

function run(args, label) {
  try {
    execFileSync('clang', args, { stdio: 'pipe', encoding: 'utf8' })
  } catch (e) {
    const out = (e.stdout || '') + (e.stderr || '') + (e.message || '')
    console.error('[' + label + '] FAILED\n' + out)
    process.exit(1)
  }
}

const sources = ['gbcpu.c', 'gblfsr.c', 'mapper.c', 'crc32.c']
for (const f of sources) {
  run([...common, '-c', resolve(srcDir, f), '-o', resolve(buildDir, f.replace(/\.c$/, '.o'))], f)
}
run([...common, '-fno-builtin', '-c', resolve(here, 'runtime.c'), '-o', resolve(buildDir, 'runtime.o')], 'runtime.c')
run([...common, '-c', resolve(here, 'bridge.c'), '-o', resolve(buildDir, 'bridge.o')], 'bridge.c')

const exportsList = [
  'gbsc_open', 'gbsc_song_count', 'gbsc_default_song', 'gbsc_title', 'gbsc_author', 'gbsc_copyright',
  'gbsc_load_addr', 'gbsc_init_addr', 'gbsc_play_addr', 'gbsc_ticks_lo', 'gbsc_seconds',
  'gbsc_init', 'gbsc_advance', 'gbsc_state', 'gbsc_io_peek', 'gbsc_close',
  'malloc', 'free', 'gbsc_render_pcm', 'gbsc_pcm_ptr', 'gbsc_pcm_rate', 'gbsc_debug_irq_count',
]
const outWasm = resolve(root, 'vendor/gbs-core/gbs-core.wasm')
mkdirSync(resolve(root, 'vendor/gbs-core'), { recursive: true })
const linkArgs = [
  '--target=' + target, '-O3', '-flto', '-nostdlib',
  '-Wl,--no-entry', '-Wl,--export-memory', '-Wl,--allow-undefined',
  ...exportsList.map((e) => '-Wl,--export=' + e),
  '-Wl,--initial-memory=4194304', '-Wl,--max-memory=268435456',
  ...sources.map((f) => resolve(buildDir, f.replace(/\.c$/, '.o'))),
  resolve(buildDir, 'runtime.o'), resolve(buildDir, 'bridge.o'),
  '-o', outWasm,
]
run(linkArgs, 'link')
console.log('built', outWasm)
