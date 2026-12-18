/* WebAssembly bridge for libgbs (gbsplay) used by nfs2openpiano. */
#include "gbs.c"
// 音声波形の生成（gb_sound）は音符抽出には不要なので、抽出時はフレームシーケンサだけ回す
// 軽量版（gb_sound_headless）に差し替える。音声が必要な原曲プレビューでは通常版を使う。
#define gb_sound gb_sound_full
#include "gbhw.c"
#undef gb_sound

#define B_RATE 8192
#define B_OUT_BYTES 8192

static struct gbs *b_gbs = NULL;
static struct gbs_output_buffer b_out;
static int16_t *b_out_data = NULL;
static int b_trigger[4];
static int b_stopped = 0;
static int b_headless = 1;
static unsigned long b_dbg_vblank = 0;
static unsigned long b_dbg_timer = 0;
static double b_state[4 * 8];
static int b_state_dirty = 0;

/* 原曲プレビュー用（PCM レンダリング） */
static int16_t *b_pcm = NULL;
static long b_pcm_cap = 0;
static long b_pcm_len = 0;
static int b_sound_enabled = 0;
static int b_pcm_rate = 44100;

static void b_flush_state(void);

static void b_io_cb(struct gbs *gbs, cycles_t cycles, uint32_t addr, uint8_t value, void *priv) {
  UNUSED(gbs);
  UNUSED(cycles);
  UNUSED(priv);
  if ((addr == 0xff14 || addr == 0xff19 || addr == 0xff1e) && (value & 0x80)) {
    int ch = (addr == 0xff14) ? 0 : (addr == 0xff19) ? 1 : 2;
    b_trigger[ch] = 1;
  }
}

static void b_sound_cb(struct gbs *gbs, struct gbs_output_buffer *buf, void *priv) {
  UNUSED(gbs);
  UNUSED(priv);
  if (!b_sound_enabled || !buf || !buf->data) return;
  long frames = buf->pos;
  if (frames <= 0) return;
  // バッファは gbsc_render_pcm で事前に確保済み（コールバック中は再確保しない）
  if (b_pcm_len + frames > b_pcm_cap) return;
  for (long i = 0; i < frames; i++) {
    int32_t l = buf->data[i * 2];
    int32_t r = buf->data[i * 2 + 1];
    b_pcm[b_pcm_len++] = (int16_t)((l + r) / 2);
  }
}

/*
 * ヘッドレス APU ステップ（音符抽出用）。
 * 通常の gb_sound はパルス波・ウェーブ・ノイズの波形タイミング（div_ctr / duty_ctr / lvl）と
 * 音声バッファ（impulse 合成）まで計算するが、音符検出に必要なのは音量エンベロープ・
 * スイープ・レングス・フレームシーケンサの更新だけ。512Hz（2048 サイクル）ごとに
 * sequencer_step を呼ぶだけで同じ状態が得られる（波形生成とバッファ処理を丸ごと省略）。
 */
static void gb_sound_headless(struct gbhw *gbhw, cycles_t cycles) {
  gbhw->sweep_div += (long)(cycles / 4);
  while (gbhw->sweep_div >= sweep_div_tc) {
    gbhw->sweep_div -= sweep_div_tc;
    sequencer_step(gbhw);
  }
}

/*
 * ugetab 拡張の GBS（TAC の bit6-3 が 0x40）のうち TAC bit2 も立っている「VBlank + Timer 併用」
 * （0x44 など）の曲向けの修正。
 * gbsplay はこの形式で VBlank からしか play を呼ばないため、GBS 側のタイマーフック
 * （load+0x48）が立てるフラグを play が 1 フレームに 1 回しか処理できず、タイマー駆動の
 * 音楽ルーチンが約半分のテンポになる曲がある（例: SD Gundam Gaiden - Lacroan Heroes 曲1）。
 * タイマー割り込みベクタ（0x50）でも「load+0x48 を呼ぶ → play を呼ぶ → reti」に書き換え、
 * VBlank とタイマーの両方から play が呼ばれる（GBR の 0x44 = vblank+timer usage）ようにする。
 */
static void b_patch_ugetab_timer(struct gbs *gbs) {
  // 対象は ugetab 拡張（TAC の bit6-3 = 0x40）かつ timer 併用（bit2 = 1）の通常速（bit7 = 0）のみ。
  // 標準の timer 駆動（0x04 等）や CGB 倍速指定付き（0xc4 等）は gbsplay のベクタ設定をそのまま使う。
  if ((gbs->tac & 0xf8) != 0x40 || !(gbs->tac & 0x04) || (gbs->tac & 0x80)) return;
  if (!gbs->rom || gbs->romsize < 0x60) return;
  gbs->rom[0x50] = 0xcd; /* call load+0x48 (タイマーフック) */
  gbs->rom[0x51] = (uint8_t)((gbs->load + 0x48) & 0xff);
  gbs->rom[0x52] = (uint8_t)((gbs->load + 0x48) >> 8);
  gbs->rom[0x53] = 0xcd; /* call play */
  gbs->rom[0x54] = (uint8_t)(gbs->play & 0xff);
  gbs->rom[0x55] = (uint8_t)(gbs->play >> 8);
  gbs->rom[0x56] = 0xd9; /* reti */
}

static int b_open_internal(const uint8_t *data, int size) {
  if (b_gbs) { gbs_close(b_gbs); b_gbs = NULL; }
  if (!data || size <= 0 || size > (4 * 1024 * 1024)) return -1;
  char *buf = (char *)malloc((size_t)size);
  if (!buf) return -2;
  memcpy(buf, data, (size_t)size);
  b_gbs = gbs_open_mem("memory.gbs", buf, (size_t)size, 0);
  if (!b_gbs) { free(buf); return -3; }
  b_gbs->status.songs = b_gbs->songs;
  b_gbs->status.defaultsong = b_gbs->defaultsong;
  b_gbs->status.subsong = b_gbs->defaultsong - 1;
  b_patch_ugetab_timer(b_gbs);

  if (!b_out_data) {
    b_out_data = (int16_t *)calloc(1, B_OUT_BYTES);
    if (!b_out_data) return -4;
  }
  b_out.data = b_out_data;
  b_out.bytes = B_OUT_BYTES;
  b_out.pos = 0;
  b_trigger[0] = b_trigger[1] = b_trigger[2] = b_trigger[3] = 0;
  b_stopped = 0;
  b_state_dirty = 1;
  return 0;
}

int gbsc_open(const uint8_t *data, int size) {
  b_headless = 1;
  int rc = b_open_internal(data, size);
  if (rc != 0) return rc;
  gbs_configure_output(b_gbs, &b_out, B_RATE);
  gbs_configure(b_gbs, 0, 0, 0, 0, 0);
  gbs_set_loop_mode(b_gbs, LOOP_SINGLE);
  gbs_configure_channels(b_gbs, 0, 0, 0, 0);
  gbs_set_io_callback(b_gbs, b_io_cb, NULL);
  return 0;
}

/*
 * gbhw_step と同じ処理を、ミリ秒ではなく目標サイクルまで正確に進める版。
 * 1ms 単位の gbs_step だとフレーム境界（70224 サイクル）に対して最大 1ms の
 * オーバーシュートが毎フレームばらつき、VBlank で鳴り始める音符のフレームが
 * 1 フレーム揺れてループ検出を妨げるため、サイクル単位で境界をそろえる。
 */
static int b_run_to(cycles_t target) {
  struct gbhw *gbhw = &b_gbs->gbhw;
  struct gbcpu *gbcpu = &gbhw->gbcpu;
  while (b_gbs->ticks < target) {
    long maxcycles = (long)(target - b_gbs->ticks);
    cycles_t cycles = 0;
    if (gbhw->vblankctr > 0 && gbhw->vblankctr < maxcycles) maxcycles = gbhw->vblankctr;
    if (gbhw->timerctr > 0 && gbhw->timerctr < maxcycles) maxcycles = gbhw->timerctr;
    gbhw->io_written = 0;
    while (cycles < (cycles_t)maxcycles && !gbhw->io_written) {
      long step;
      gbhw_check_if(gbhw, gbcpu);
      step = gbcpu_step(gbcpu);
      if (gbcpu->halted) {
        if (gbcpu->ime == 0 && gbhw->ioregs[REG_IE] == 0) return 0;
      }
      if (step < 0) return 0;
      cycles += (cycles_t)step;
      gbhw->sum_cycles += (cycles_t)step;
      if (b_headless) gb_sound_headless(gbhw, (cycles_t)step);
      else gb_sound_full(gbhw, (cycles_t)step);
      if (gbhw->stepcallback)
        gbhw->stepcallback(gbhw->sum_cycles, gbhw->ch, gbhw->stepcallback_priv);
    }
    gbhw->vblankctr -= (long)cycles;
    if (gbhw->vblankctr <= 0) {
      gbhw->vblankctr += vblanktc;
      gbhw->ioregs[REG_IF] |= 0x01;
      b_dbg_vblank++;
    }
    if (gbhw->ioregs[REG_TAC] & 4) {
      if (gbhw->timerctr > 0) gbhw->timerctr -= (long)cycles;
      while (gbhw->timerctr <= 0) {
        gbhw->timerctr += gbhw->timertc;
        gbhw->ioregs[REG_TIMA]++;
        if (gbhw->ioregs[REG_TIMA] == 0) {
          gbhw->ioregs[REG_TIMA] = gbhw->ioregs[REG_TMA];
          gbhw->ioregs[REG_IF] |= 0x04;
          b_dbg_timer++;
        }
      }
    }
    b_gbs->ticks += cycles;
  }
  return 1;
}

int gbsc_song_count(void) { return b_gbs ? (int)b_gbs->songs : 0; }
int gbsc_default_song(void) { return b_gbs ? (int)b_gbs->defaultsong : 0; }

const char *gbsc_title(void) { return (b_gbs && b_gbs->title) ? b_gbs->title : ""; }
const char *gbsc_author(void) { return (b_gbs && b_gbs->author) ? b_gbs->author : ""; }
const char *gbsc_copyright(void) { return (b_gbs && b_gbs->copyright) ? b_gbs->copyright : ""; }
int gbsc_load_addr(void) { return b_gbs ? (int)b_gbs->load : 0; }
int gbsc_init_addr(void) { return b_gbs ? (int)b_gbs->init : 0; }
int gbsc_play_addr(void) { return b_gbs ? (int)b_gbs->play : 0; }
int gbsc_ticks_lo(void) { return b_gbs ? (int)(b_gbs->ticks & 0xffffffffll) : 0; }
double gbsc_seconds(void) { return b_gbs ? (double)b_gbs->ticks / (double)GBHW_CLOCK : 0.0; }

int gbsc_init(int subsong) {
  if (!b_gbs) return 0;
  b_trigger[0] = b_trigger[1] = b_trigger[2] = b_trigger[3] = 0;
  b_stopped = 0;
  int ok = gbs_init(b_gbs, subsong) ? 1 : 0;
  b_state_dirty = 1;
  return ok;
}

/* Advance emulation exactly until gbs->ticks >= target_cycles. */
int gbsc_advance(double target_cycles) {
  if (!b_gbs || b_stopped) return 0;
  cycles_t target = target_cycles <= 0 ? 0 : (cycles_t)(target_cycles + 0.5);
  if (!b_run_to(target)) { b_stopped = 1; return 0; }
  b_state_dirty = 1;
  return 1;
}

static void b_flush_state(void) {
  struct gbhw *hw = &b_gbs->gbhw;
  for (int ch = 0; ch < 4; ch++) {
    struct gbhw_channel *c = &hw->ch[ch];
    double *s = &b_state[ch * 8];
    long vol = chvol(hw->ch, ch);
    long d = c->div_tc;
    double freq = 0.0;
    if (d > 0) {
      freq = 131072.0 / (double)(d << (ch > 1 ? 1 : 0));
      if (ch == 2) freq *= (double)(1 << wave_scalefactor(b_gbs));
    }
    int running = (c->running && c->master && vol > 0) ? 1 : 0;
    s[0] = running ? 1.0 : 0.0;
    s[1] = (double)vol;
    s[2] = freq;
    s[3] = (ch < 3 && b_trigger[ch]) ? 1.0 : 0.0;
    s[4] = (double)c->master;
    s[5] = (double)c->env_volume;
    s[6] = (double)d;
    s[7] = (ch == 2) ? (double)wave_scalefactor(b_gbs) : 0.0;
  }
  b_trigger[0] = b_trigger[1] = b_trigger[2] = b_trigger[3] = 0;
  b_state_dirty = 0;
}

double *gbsc_state(int clear_trigger) {
  if (!b_gbs) return b_state;
  b_flush_state();
  if (clear_trigger) {
    b_trigger[0] = b_trigger[1] = b_trigger[2] = b_trigger[3] = 0;
  }
  return b_state;
}

int gbsc_io_peek(int addr) {
  if (!b_gbs) return 0;
  return (int)gbs_io_peek(b_gbs, (uint16_t)addr);
}

/*
 * 原曲プレビュー用に、GBS を指定サンプルレートで PCM（モノラル int16）へレンダリングする。
 * 開始前に gbsc_open 済みの GBS データを渡す（新しい gbs インスタンスで開き直す）。
 * 戻り値はレンダリングしたフレーム数。PCM は gbsc_pcm_ptr() から読む。
 */
int gbsc_render_pcm(const uint8_t *data, int size, int subsong, double seconds, int sample_rate) {
  b_headless = 0;
  int rc = b_open_internal(data, size);
  if (rc != 0) return rc;
  if (sample_rate < 8000 || sample_rate > 96000) sample_rate = 44100;
  b_pcm_rate = sample_rate;
  // コールバック中の realloc を避けるため、必要フレーム数を先に確保しておく
  long want = (long)(seconds * (double)sample_rate) + sample_rate + 16;
  if (want > 200L * 1024 * 1024) want = 200L * 1024 * 1024;
  if (want > b_pcm_cap) {
    int16_t *np = (int16_t *)realloc(b_pcm, (size_t)want * sizeof(int16_t));
    if (!np) return -5;
    b_pcm = np;
    b_pcm_cap = want;
  }
  b_pcm_len = 0;
  gbs_configure_output(b_gbs, &b_out, sample_rate);
  gbs_configure(b_gbs, 0, 0, 0, 0, 0);
  gbs_set_loop_mode(b_gbs, LOOP_SINGLE);
  gbs_configure_channels(b_gbs, 0, 0, 0, 0);
  gbs_set_io_callback(b_gbs, b_io_cb, NULL);
  gbs_set_sound_callback(b_gbs, b_sound_cb, NULL);
  if (!gbs_init(b_gbs, subsong)) return -1;
  b_gbs->ticks = 0;
  b_sound_enabled = 1;
  cycles_t target = (cycles_t)(seconds * (double)GBHW_CLOCK);
  int ok = b_run_to(target);
  b_sound_enabled = 0;
  (void)ok;
  return (int)b_pcm_len;
}

/* デバッグ用: VBlank / タイマー割り込みの発生回数（0=タイマー, 1=VBlank） */
unsigned long gbsc_debug_irq_count(int which) {
  return which == 0 ? b_dbg_timer : b_dbg_vblank;
}

int16_t *gbsc_pcm_ptr(void) { return b_pcm; }
int gbsc_pcm_rate(void) { return b_pcm_rate; }

void gbsc_close(void) {
  if (b_gbs) { gbs_close(b_gbs); b_gbs = NULL; }
  if (b_out_data) { free(b_out_data); b_out_data = NULL; }
}
