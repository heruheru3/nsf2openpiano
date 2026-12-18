import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// gbsplay/gen_impulse_h.c のアルゴリズムを JS に移植して impulse.h を生成する。
const N_SHIFT = 7
const W_SHIFT = 5
const CUTOFF = 1.0
const WIDTH = 1 << W_SHIFT
const N = 1 << N_SHIFT
const M = WIDTH / 2
const HEIGHT = 1 << 24

function rint(x) {
  const f = Math.floor(x)
  const d = x - f
  if (d < 0.5) return f
  if (d > 0.5) return f + 1
  return f % 2 === 0 ? f : f + 1
}
function sinc(x) {
  const a = Math.PI * x
  if (a === 0) return 1.0
  return Math.sin(a) / a
}
function blackman(n, m) {
  return 0.42 - 0.5 * Math.cos((2 * n * Math.PI) / m) + 0.08 * Math.cos((4 * n * Math.PI) / m)
}

const tab = new Int32Array(WIDTH * N)
tab[M - 1] = HEIGHT
let ptr = WIDTH
for (let jl = 1; jl < N; jl++) {
  const j = jl / N
  let sum = 0
  let n = 0
  let div = HEIGHT
  let dcorr = CUTOFF
  let corr = 0
  do {
    sum = 0
    for (let i = -M + 1; i <= M; i++) {
      const xd = dcorr * HEIGHT * sinc((i - j) * CUTOFF) * blackman(i - j + WIDTH / 2, WIDTH)
      sum += rint(xd)
    }
    corr = HEIGHT - sum
    dcorr *= 1.0 + corr / div
    div *= 1.3
  } while (corr !== 0 && n++ < 20)
  sum = 0
  for (let i = -M + 1; i <= M; i++) {
    const xd = dcorr * HEIGHT * sinc((i - j) * CUTOFF) * blackman(i - j + WIDTH / 2, WIDTH)
    const x = rint(xd)
    tab[ptr++] = x
    sum += x
  }
  tab[ptr - M] += HEIGHT - sum
}

let out = '#ifndef _GBS_CORE_IMPULSE_H_\n#define _GBS_CORE_IMPULSE_H_\n'
out += '#define IMPULSE_N_SHIFT ' + N_SHIFT + '\n'
out += '#define IMPULSE_W_SHIFT ' + W_SHIFT + '\n'
out += 'static const int32_t base_impulse[] = {'
for (let i = 0; i < tab.length; i++) {
  if ((i & (WIDTH - 1)) === 0) out += '\n\t'
  out += String(tab[i]).padStart(9, ' ') + ','
}
out += '\n};\n#endif\n'

const here = dirname(fileURLToPath(import.meta.url))
const target = resolve(here, 'generated/impulse.h')
mkdirSync(dirname(target), { recursive: true })
writeFileSync(target, out)
console.log('generated', target, tab.length)
