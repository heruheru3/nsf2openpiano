// NSF → OpenPiano GUI フロントエンド
const $ = (id) => document.getElementById(id)

// ---------------------------------------------------------------------------
// 設定項目の図解ヘルプ（マウスオーバー／フォーカスで吹き出しを表示）
// ---------------------------------------------------------------------------
let helpHideTimer = null
// マウスオーバーで吹き出しを出すまでの待ち時間（キーボードフォーカスはすぐ表示）
const HELP_SHOW_DELAY_MS = 500
let helpShowTimer = null
let helpCurrent = null
let helpSuppressed = null

/** 吹き出しを対象要素の下（入らなければ上）に、画面内へ収まるよう配置する */
function positionHelp(target, tip) {
  const margin = 8
  const gap = 8
  const rect = target.getBoundingClientRect()
  const tipRect = tip.getBoundingClientRect()
  const cx = rect.left + rect.width / 2
  const maxLeft = Math.max(margin, window.innerWidth - margin - tipRect.width)
  const left = Math.min(maxLeft, Math.max(margin, cx - tipRect.width / 2))
  let placement = 'bottom'
  let top = rect.bottom + gap
  if (top + tipRect.height > window.innerHeight - margin) {
    const above = rect.top - gap - tipRect.height
    if (above >= margin) {
      top = above
      placement = 'top'
    } else {
      // どちらにも収まらないときは画面内にクランプし、余裕のある側に矢印を向ける
      top = Math.max(margin, window.innerHeight - margin - tipRect.height)
      placement = rect.top > window.innerHeight / 2 ? 'top' : 'bottom'
    }
  }
  tip.dataset.placement = placement
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(top)}px`
  const arrowX = Math.min(tipRect.width - 18, Math.max(10, cx - left - 5))
  tip.style.setProperty('--help-arrow-x', `${Math.round(arrowX)}px`)
}

function showHelp(target) {
  const tip = $('help-tooltip')
  if (!tip || !target) return
  const key = target.dataset.help
  const tpl = key ? document.getElementById(`help-tpl-${key}`) : null
  if (!tpl) return
  if (helpCurrent !== target) {
    tip.innerHTML = tpl.innerHTML
    helpCurrent = target
  }
  tip.classList.add('visible')
  tip.setAttribute('aria-hidden', 'false')
  positionHelp(target, tip)
}

function hideHelp(immediate = false) {
  const tip = $('help-tooltip')
  if (!tip) return
  const doHide = () => {
    helpHideTimer = null
    tip.classList.remove('visible')
    tip.setAttribute('aria-hidden', 'true')
    helpCurrent = null
  }
  if (helpHideTimer) {
    clearTimeout(helpHideTimer)
    helpHideTimer = null
  }
  if (immediate) doHide()
  else helpHideTimer = setTimeout(doHide, 140)
}

function bindHelp() {
  const tip = $('help-tooltip')
  if (!tip) return
  for (const target of document.querySelectorAll('[data-help]')) {
    target.addEventListener('mouseenter', () => {
      if (helpHideTimer) {
        clearTimeout(helpHideTimer)
        helpHideTimer = null
      }
      // マウスオーバーは 0.5 秒待ってから表示する（すぐ動いたときは出さない）
      if (helpShowTimer) clearTimeout(helpShowTimer)
      helpShowTimer = setTimeout(() => {
        helpShowTimer = null
        showHelp(target)
      }, HELP_SHOW_DELAY_MS)
    })
    target.addEventListener('mouseleave', () => {
      if (helpShowTimer) {
        clearTimeout(helpShowTimer)
        helpShowTimer = null
      }
      helpSuppressed = null
      hideHelp()
    })
    target.addEventListener('focusin', () => {
      if (helpShowTimer) {
        clearTimeout(helpShowTimer)
        helpShowTimer = null
      }
      if (helpSuppressed === target) return
      showHelp(target)
    })
    target.addEventListener('focusout', (e) => {
      if (!target.contains(e.relatedTarget)) {
        helpSuppressed = null
        hideHelp()
      }
    })
    // チェック操作やセレクトを開くときは、いったん吹き出しを引っ込める
    target.addEventListener('pointerdown', () => {
      if (helpShowTimer) {
        clearTimeout(helpShowTimer)
        helpShowTimer = null
      }
      helpSuppressed = target
      hideHelp(true)
    })
  }
  // 吹き出し自体にポインタを移しても閉じないようにする
  tip.addEventListener('mouseenter', () => {
    if (helpHideTimer) {
      clearTimeout(helpHideTimer)
      helpHideTimer = null
    }
  })
  tip.addEventListener('mouseleave', () => hideHelp())
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideHelp(true)
  })
  // ページのスクロールや画面サイズ変更で位置がずれるので閉じる
  // （キャプチャはしない: ピアノロールなど別要素の内部スクロールでは閉じない）
  window.addEventListener('scroll', () => hideHelp(true), { passive: true })
  window.addEventListener('resize', () => hideHelp(true))
}

const ORIGINAL_OFFSET_STORAGE_KEY = 'nsf2openpiano.originalOffset'
const PIANOROLL_HEIGHT_STORAGE_KEY = 'nsf2openpiano.pianorollHeight'

/** 原曲のずれ調整（秒）を読み込む */
function loadOriginalOffset() {
  try {
    const v = Number(localStorage.getItem(ORIGINAL_OFFSET_STORAGE_KEY))
    return Number.isFinite(v) ? Math.max(-2, Math.min(2, v)) : 0
  } catch {
    return 0
  }
}

/** 原曲のずれ調整（秒）を保存する */
function saveOriginalOffset(v) {
  try {
    localStorage.setItem(ORIGINAL_OFFSET_STORAGE_KEY, String(v))
  } catch {
    // 保存できなくても動作は続ける
  }
}

const FAV_SORT_STORAGE_KEY = 'nsf2openpiano.favSort'
/** お気に入りの並び順（'added' = 追加順 / 'az' = ソフト名の A-Z 順）を読み込む */
function loadFavSort() {
  try {
    const v = localStorage.getItem(FAV_SORT_STORAGE_KEY)
    return v === 'az' ? 'az' : 'added'
  } catch {
    return 'added'
  }
}

const FORMAT_STORAGE_KEY = 'nsf2openpiano.format'
/** 選択中のファイル形式（NSF / GBS ...）を読み込む。未保存なら NSF */
function loadFormat() {
  try {
    const v = String(localStorage.getItem(FORMAT_STORAGE_KEY) || '').toLowerCase()
    return /^[a-z0-9_-]+$/.test(v) ? v : 'nsf'
  } catch {
    return 'nsf'
  }
}

function saveFormat(id) {
  try {
    localStorage.setItem(FORMAT_STORAGE_KEY, id)
  } catch {
    // 保存できなくても動作は続ける
  }
}

const ui = {
  /** 選択中のファイル形式（'nsf' / 'gbs' など。サーバーの formats に合わせて将来増える） */
  format: loadFormat(),
  formatTabsSig: '',
  formats: [
    { id: 'nsf', label: 'NSF', ext: '.nsf' },
    { id: 'gbs', label: 'GBS', ext: '.gbs' },
  ],
  baseDir: '',
  files: [],
  fileSig: '',
  fileSearch: '',
  selectedPath: null,
  nsf: null,
  selectedSong: null,
  favorites: [],
  favSig: '',
  tab: 'all',
  favSort: loadFavSort(),
  busy: false,
  midiExporting: false,
  pianorollKey: '',
  pianoRolls: { small: null, large: null },
  pianoRollKeys: { small: '', large: '' },
  pianoRollChannels: { small: [], large: [] },
  pianoRollBlobs: { small: '', large: '' },
  /** 縦型（落下式）ピアノロールの描画データ（noteSequence から構築） */
  verticalRolls: { small: null, large: null },
  /** 縦型ピアノロールのホバープレビュー用データ */
  verticalPreview: null,
  /** ピアノロールの表示方向: 'vertical'（落下式・既定） / 'horizontal'（従来の横型） */
  rollMode: 'vertical',
  /** MIDI 出力（midi💾）ボタンを表示するか（settings.json の midiOut） */
  midiOut: false,
  /** ピアノロール用 MIDI の音域（{ min, max }）。拡大ロールは音域 + 上下 3 鍵の余白で高さを決める */
  pianoRollRanges: { small: null, large: null },
  // 時間方向の拡大率（1 秒あたりの px）。初期値は旧初期値（small 20 / large 36）から
  // 「＋」ボタン（1 回 1.25 倍）を 6 回押した状態と同じ値（20 → 76.3、36 → 137.32）
  pianoRollZoom: { small: 76.3, large: 137.32 },
  zoomTimers: { small: null, large: null },
  playClock: null,
  playing: false,
  /** OpenPiano にロードされている曲のタイトル（player.title）。選択中の曲と一致するか判定する */
  playerTitle: null,
  /** 再生中の譜面のループ情報（原曲の再生位置を合わせるため） */
  playbackLoop: null,
  /** サーバーで再生中（ロード中）の曲（再生キューを作り直すときの起点） */
  playbackNsf: null,
  playbackSong: null,
  /** 音声保留の案内ポップアップをこの保留状態で表示済みか（解除されたらリセット） */
  soundHeldNotified: false,
  /** GUI 透過モード（不透明度 90% = 10% 透過） */
  guiTransparent: false,
  /** 曲のホバーでピアノロールをプレビューするか（トップバーのプレビュー スイッチ） */
  hoverPreview: true,
  seeking: false,
  masterVolume: 0.8,
  masterVolumeDragging: false,
  bassVolume: 0.7,
  bassVolumeDragging: false,
  otherVolume: 0.7,
  otherVolumeDragging: false,
  originalVolume: 0.8,
  originalVolumeDragging: false,
  /** 原曲のずれ調整（秒。＋で原曲を進める） */
  originalOffsetSeconds: loadOriginalOffset(),
  durationScale: 0.5,
  durationDragging: false,
  keyTranspose: 0,
  keyDragging: false,
  lengthThreshold: 0.75,
  thresholdDragging: false,
  pianoExpression: true,
  pianoDynamic: 'mf',
  pianoContrast: 0,
  pianoContrastDragging: false,
  sustainPedal: false,
  pedalStyle: 'dry',
  timingHumanizeMs: 10,
  timingHumanizeDragging: false,
  removeDelay: true,
  removeDelayExpansion: true,
  removeDecayEcho: true,
  removeTomSweeps: true,
  mergeMicroNotes: true,
  splitReattacks: true,
  riseSplit: true,
  riseSplitMode: 'C',
  autoAdvance: false,
  shufflePlay: false,
  skipShortTracks: true,
  loopRepeats: 3,
  fadeOut: true,
  fadeOutMs: 800,
  lastPlayKey: null,
  lastPlayAt: 0,
  /** 直近に状態へ現れた再生中の曲（"<nsf>#<song>"）。自動曲送りで曲が変わったときの選択・ピアノロール同期用 */
  lastPlaybackKey: '',
  defaults: { seconds: 30, probeSeconds: 120 },
  openpianoUrl: 'http://127.0.0.1:5173/',
  /** サーバーから受け取る MCP 接続設定（{ mode, launch, openpianoDir, port, httpUrl }） */
  mcpConfig: {
    mode: 'stdio',
    launch: 'npx',
    openpianoDir: '',
    port: null,
    httpUrl: 'http://127.0.0.1:4177/mcp',
  },
  /** GUI 下部の OpenPiano 内蔵ビューア（サーバーの /api/state の embeddedViewer） */
  embeddedViewer: {
    available: true,
    path: '/openpiano/',
    bridgePort: 4177,
  },
  dockOpen: false,
  dockFrameUrl: '',
}

/** 公開サイトの OpenPiano（?mcp=<ポート> でローカルの MCP ブリッジに接続する。現行版は ?mcp=1 をポート 1 扱いにするため 4177 を指定） */
const PUBLIC_OPENPIANO_URL = 'https://openpiano.net/?mcp=4177'

// レガートカット対象外のしきい値の候補（4分音符 = 1 とした拍。八分 0.5〜全 4）
const THRESHOLDS = [0.5, 0.75, 1, 1.5, 2, 3, 4]
const THRESHOLD_NAMES = ['八分音符', '付点八分音符', '4分音符', '付点4分音符', '2分音符', '付点2分音符', '全音符']

function thresholdIndex(value) {
  let best = 0
  let bestDiff = Infinity
  THRESHOLDS.forEach((v, i) => {
    const d = Math.abs(v - value)
    if (d < bestDiff) {
      bestDiff = d
      best = i
    }
  })
  return best
}

function renderThresholdControl(value) {
  const i = thresholdIndex(Number(value))
  ui.lengthThreshold = THRESHOLDS[i]
  const slider = $('threshold-slider')
  if (Number(slider.value) !== i) slider.value = String(i)
  $('threshold-value').textContent = `${THRESHOLDS[i]}拍`
  slider.title = `${THRESHOLDS[i]}拍（${THRESHOLD_NAMES[i]}）以上はレガートカットしません`
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '—'
  const s = Math.floor(sec)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

const CHANNEL_LABELS = {
  pulse1: '矩形波1',
  pulse2: '矩形波2',
  triangle: '三角波',
  vrc6_pulse1: 'VRC6 矩形波1',
  vrc6_pulse2: 'VRC6 矩形波2',
  vrc6_saw: 'VRC6 ノコギリ波',
  mmc5_pulse1: 'MMC5 矩形波1',
  mmc5_pulse2: 'MMC5 矩形波2',
  fds: 'FDS',
}
for (let i = 1; i <= 8; i++) CHANNEL_LABELS[`n163_${i}`] = `N163-${i}`

/** ディレイ除去の結果を表示用の短い文字列にする */
function delaySummary(dl) {
  if (!dl) return '—'
  if (!dl.enabled) return 'オフ'
  if (!dl.removedNotes) return 'ディレイ音符なし'
  const groups = new Map()
  for (const s of dl.segments || []) {
    const key = `${s.source}->${s.target}:${s.delayFrames}`
    const g = groups.get(key)
    if (g) {
      g.notes += s.notes
      g.segments++
    } else {
      groups.set(key, { ...s, segments: 1 })
    }
  }
  const parts = [...groups.values()].map((g) => {
    const src = g.sourceLabel || CHANNEL_LABELS[g.source] || g.source
    const dst = g.targetLabel || CHANNEL_LABELS[g.target] || g.target
    const sec = Number.isFinite(g.delaySeconds) ? ` = ${g.delaySeconds.toFixed(3)}s` : ''
    return `${src} → ${dst}（遅延 ${g.delayFrames}f${sec}、${g.notes} 音・${g.segments} 区間）`
  })
  return `${dl.removedNotes} 音を除去 — ${parts.join(' / ')}`
}

/** 同一チャンネル内の減衰ディレイ除去の結果を表示用の短い文字列にする */
function decayEchoSummary(de) {
  if (!de) return '—'
  if (!de.enabled) return 'オフ'
  if (!de.removedNotes) return '対象なし'
  const parts = (de.delays || [])
    .slice()
    .sort((x, y) => y.notes - x.notes)
    .slice(0, 4)
    .map((x) => `${CHANNEL_LABELS[x.ch] || x.ch}（遅延 ${x.delayFrames}f、${x.notes} 音）`)
  const merged = de.mergedNotes ? `、${de.mergedNotes} 音は元の音へ連結` : ''
  return `${de.removedNotes} 音を除去${merged} — ${parts.join(' / ')}`
}

/** 微小な同音ノートの融合の結果を表示用の短い文字列にする */
function microMergeSummary(mm) {
  if (!mm) return '—'
  if (!mm.enabled) return 'オフ'
  if (!mm.mergedNotes) return '対象なし'
  return `${mm.mergedNotes} 音を融合（前後 ${mm.maxFrames ?? 5} フレーム以下の同音）`
}

/** 矩形波の下降スイープ除去の結果を表示用の短い文字列にする */
function tomSweepSummary(ts) {
  if (!ts) return '—'
  if (!ts.enabled) return 'オフ'
  if (!ts.removedNotes) return '対象なし'
  return `${ts.removedNotes} 音を除去（${ts.removedRuns ?? 0} 列の下降スイープ）`
}

async function api(url, options) {
  let res
  try {
    res = await fetch(url, options)
  } catch (err) {
    return { ok: false, error: 'サーバーに接続できません: ' + (err instanceof Error ? err.message : err) }
  }
  try {
    return await res.json()
  } catch {
    return { ok: false, error: `応答を解釈できません（HTTP ${res.status}）` }
  }
}

function showMessage(text, isError = false) {
  const el = $('message')
  if (!text) {
    el.classList.add('hidden')
    el.textContent = ''
    return
  }
  el.textContent = text
  el.classList.remove('hidden')
  el.classList.toggle('error', !!isError)
}

// ---------------------------------------------------------------------------
// NSF 一覧（検索・ABC インデックス）
// ---------------------------------------------------------------------------
const FILE_INDEX_LETTERS = ['#', ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']

/** ファイル名の先頭文字から ABC インデックスのキー（A-Z または #）を返す */
function fileIndexKey(name) {
  const ch = String(name || '').trim().charAt(0).toUpperCase()
  return /^[A-Z]$/.test(ch) ? ch : '#'
}

/** 検索文字列で NSF ファイルを絞り込む（空白区切りの複数語はすべてを含むもの＝AND） */
function filteredFiles() {
  const terms = String(ui.fileSearch || '').trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (!terms.length) return ui.files
  return ui.files.filter((f) => {
    const hay = f.name.toLowerCase()
    return terms.every((t) => hay.includes(t))
  })
}

/** ABC インデックスのボタンを、現在の絞り込み結果に合わせて作り直す */
function renderFileIndex(files) {
  const bar = $('file-index')
  if (!bar) return
  const present = new Set(files.map((f) => fileIndexKey(f.name)))
  bar.innerHTML = ''
  for (const letter of FILE_INDEX_LETTERS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'file-index-btn'
    btn.textContent = letter
    btn.dataset.letter = letter
    const label = letter === '#' ? '数字・記号' : letter
    const has = present.has(letter)
    btn.disabled = !has
    btn.title = has ? `「${label}」で始まるファイルへ移動` : `「${label}」で始まるファイルはありません`
    btn.addEventListener('click', () => jumpToFileLetter(letter))
    bar.append(btn)
  }
  // Z の隣にサイコロボタン（現在表示中のファイルからランダムに 1 件選んで選択する）
  const dice = document.createElement('button')
  dice.type = 'button'
  dice.className = 'file-index-btn file-index-random'
  dice.disabled = files.length === 0
  dice.title = files.length
    ? `表示中のファイル（${files.length} 件）からランダムにタイトルを選ぶ`
    : '選べるファイルがありません'
  dice.setAttribute('aria-label', 'ランダムなタイトルを選択')
  dice.innerHTML =
    '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">' +
    '<rect x="2" y="2" width="12" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.4"/>' +
    '<circle cx="5.2" cy="5.2" r="1.05" fill="currentColor"/>' +
    '<circle cx="10.8" cy="5.2" r="1.05" fill="currentColor"/>' +
    '<circle cx="8" cy="8" r="1.05" fill="currentColor"/>' +
    '<circle cx="5.2" cy="10.8" r="1.05" fill="currentColor"/>' +
    '<circle cx="10.8" cy="10.8" r="1.05" fill="currentColor"/>' +
    '</svg>'
  dice.addEventListener('click', pickRandomFile)
  bar.append(dice)
}

/** サイコロ: 現在の絞り込み結果からランダムに 1 件選んで選択する（直前と同じものは避ける） */
async function pickRandomFile() {
  const files = filteredFiles()
  if (!files.length) return
  let candidates = files
  if (ui.selectedPath && files.length > 1) {
    const others = files.filter((f) => f.path !== ui.selectedPath)
    if (others.length) candidates = others
  }
  const pick = candidates[Math.floor(Math.random() * candidates.length)]
  // お気に入りタブを開いているときは「すべての曲」に切り替える（ファイル一覧クリックと同じ）
  if (ui.tab === 'favorites') {
    ui.tab = 'all'
    updateTabs()
  }
  const promise = selectNsf(pick.path)
  // selectNsf が一覧を作り直すので、新しいサイコロボタンをフラッシュさせる
  const dice = $('file-index').querySelector('.file-index-random')
  if (dice) {
    dice.classList.add('flash')
    setTimeout(() => dice.classList.remove('flash'), 350)
  }
  const ok = await promise
  if (!ok) return
  // 選んだファイルが一覧の見えない位置なら中央付近へスクロールする
  const list = $('file-list')
  const item = [...list.children].find((li) => li.querySelector('.list-item')?.title === pick.path)
  if (item) {
    const listRect = list.getBoundingClientRect()
    const itemRect = item.getBoundingClientRect()
    if (itemRect.top < listRect.top || itemRect.bottom > listRect.bottom) {
      list.scrollTop += itemRect.top - listRect.top - (listRect.height - itemRect.height) / 2
    }
  }
}

/** ABC インデックス: 指定の文字で始まる最初のファイルまで一覧をスクロールする */
function jumpToFileLetter(letter) {
  const list = $('file-list')
  const item = [...list.children].find((li) => li.dataset.letter === letter)
  if (!item) return
  const listRect = list.getBoundingClientRect()
  const itemRect = item.getBoundingClientRect()
  list.scrollTop += itemRect.top - listRect.top
  const btn = $('file-index').querySelector(`.file-index-btn[data-letter="${letter}"]`)
  if (btn) {
    btn.classList.add('flash')
    setTimeout(() => btn.classList.remove('flash'), 350)
  }
}

/** スクロール一覧の中の要素が縦に見えていなければ、中央付近へスクロールして見せる（即時） */
function revealItemInList(list, item) {
  if (!list || !item) return false
  if (list.clientHeight <= 0) return false
  const listRect = list.getBoundingClientRect()
  const itemRect = item.getBoundingClientRect()
  if (itemRect.height <= 0) return false
  if (itemRect.top >= listRect.top && itemRect.bottom <= listRect.bottom) return false
  list.scrollTop += itemRect.top - listRect.top - (listRect.height - itemRect.height) / 2
  return true
}

/** お気に入り一覧の曲チップで、選択中（再生中）の曲だけをハイライトする */
function updateFavoritePlayingHighlight() {
  const list = $('favorite-list')
  if (!list) return
  const selPath = ui.selectedPath ? normPath(ui.selectedPath) : ''
  const selSong = Number(ui.selectedSong)
  for (const btn of list.querySelectorAll('.fav-song-item')) {
    const on =
      !!selPath &&
      normPath(btn.dataset.path || '') === selPath &&
      Number(btn.dataset.song) === selSong
    btn.classList.toggle('active', on)
  }
}

/**
 * シャッフル再生で曲が切り替わったとき、再生中の曲がファイル一覧・お気に入り一覧の
 * 見えない位置にあれば、その位置まで自動でスクロールする（見えていれば動かさない）。
 */
function revealPlayingTrackInLists() {
  if (!ui.selectedPath || ui.selectedSong == null) return
  const selPath = normPath(ui.selectedPath)
  const selSong = Number(ui.selectedSong)
  // ファイル一覧（左パネル）: 選択中ファイルの項目。検索で絞り込まれて非表示なら何もしない
  const fileList = $('file-list')
  if (fileList && fileList.clientHeight > 0) {
    const item = [...fileList.children].find((li) => {
      const btn = li.querySelector('.list-item')
      return btn && normPath(btn.title || '') === selPath
    })
    revealItemInList(fileList, item)
  }
  // お気に入り一覧: 再生中の曲チップ（お気に入りでない曲なら見つからないので何もしない）
  const favList = $('favorite-list')
  if (favList && favList.clientHeight > 0) {
    const chip = [...favList.querySelectorAll('.fav-song-item')].find(
      (btn) => normPath(btn.dataset.path || '') === selPath && Number(btn.dataset.song) === selSong,
    )
    revealItemInList(favList, chip)
  }
}

/** パスの拡張子からファイル形式 ID を推定する（ui.formats の ext を使う） */
function formatFromPathClient(path) {
  const lower = String(path || '').toLowerCase()
  const found = (ui.formats || []).find((f) => f.ext && lower.endsWith(String(f.ext).toLowerCase()))
  return found ? found.id : null
}

/** 現在のファイル形式の表示名（例: NSF / GBS） */
function formatLabel(id = ui.format) {
  const found = (ui.formats || []).find((f) => f.id === id)
  return found ? found.label : String(id || 'nsf').toUpperCase()
}

/** ファイル形式の切替タブ（NSF / GBS ...）を現在の状態に合わせて作り直す */
function renderFormatTabs() {
  const box = $('format-tabs')
  if (!box) return
  const formats = ui.formats && ui.formats.length ? ui.formats : [{ id: 'nsf', label: 'NSF' }]
  // 同じ内容で毎ポーリングごとに作り直さない（クリック中のボタンが差し替わらないように）
  const sig = formats.map((f) => `${f.id}:${f.label}`).join('|') + '#' + ui.format
  if (sig === ui.formatTabsSig && box.childElementCount) return
  ui.formatTabsSig = sig
  box.innerHTML = ''
  for (const f of formats) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'format-tab' + (f.id === ui.format ? ' active' : '')
    btn.textContent = f.label
    btn.dataset.format = f.id
    btn.setAttribute('role', 'tab')
    btn.setAttribute('aria-selected', String(f.id === ui.format))
    btn.title = f.id === ui.format ? `${f.label} を表示中` : `${f.label} に切り替え`
    btn.addEventListener('click', () => switchFormat(f.id))
    box.append(btn)
  }
}

/** ファイル形式を切り替える（一覧・ディレクトリ・お気に入り・曲リストをその形式のものに差し替える） */
async function switchFormat(formatId) {
  const next = String(formatId || '').toLowerCase()
  if (!next || next === ui.format || ui.busy) return
  stopOriginal()
  ui.format = next
  saveFormat(next)
  // 前の形式の選択・検索・一覧キャッシュをリセットする
  ui.selectedPath = null
  ui.nsf = null
  ui.selectedSong = null
  ui.fileSearch = ''
  ui.fileSig = ''
  ui.favSig = ''
  ui.lastPlaybackKey = ''
  const search = $('file-search')
  if (search) search.value = ''
  updatePlayButton()
  renderFormatTabs()
  const data = await fetchState()
  if (data) await applyState(data)
  if (ui.format !== next) return
  renderFiles({ resetScroll: true })
  renderNsfInfoEmpty()
  updateTabs()
  if (ui.files.length) await selectNsf(ui.files[0].path)
  const label = formatLabel()
  showMessage(
    ui.files.length
      ? `${label} に切り替えました（${ui.files.length} 件）`
      : `${label} に切り替えましたが、ファイルが見つかりません: ${ui.baseDir || '(ディレクトリ未設定)'}`,
    ui.files.length === 0,
  )
}

function renderFiles({ resetScroll = false } = {}) {
  const list = $('file-list')
  const prevScroll = list.scrollTop
  list.innerHTML = ''
  const filtered = filteredFiles()
  const emptyEl = $('file-empty')
  if (!ui.files.length) {
    emptyEl.textContent = `${formatLabel()} ファイルが見つかりません。`
    emptyEl.classList.remove('hidden')
  } else if (!filtered.length) {
    emptyEl.textContent = `検索に一致する ${formatLabel()} ファイルがありません。`
    emptyEl.classList.remove('hidden')
  } else {
    emptyEl.classList.add('hidden')
  }
  const rawSearch = String(ui.fileSearch || '')
  const searching = rawSearch.trim().length > 0
  $('file-filter-count').textContent = searching
    ? `${filtered.length} / ${ui.files.length} 件`
    : `全 ${ui.files.length} 件`
  const clearBtn = $('file-search-clear')
  if (clearBtn) clearBtn.classList.toggle('hidden', rawSearch.length === 0)
  renderFileIndex(filtered)
  for (const f of filtered) {
    const li = document.createElement('li')
    li.dataset.letter = fileIndexKey(f.name)
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'list-item' + (f.path === ui.selectedPath ? ' active' : '')
    btn.title = f.path

    const name = document.createElement('span')
    name.className = 'item-name'
    name.textContent = f.name

    // ファイルサイズは表示しない（ファイル名を一覧の幅いっぱいまで使う）
    btn.append(name)
    btn.addEventListener('click', () => {
      // お気に入りタブを開いているときに NSF 一覧から選んだら「すべての曲」に切り替える
      if (ui.tab === 'favorites') {
        ui.tab = 'all'
        updateTabs()
      }
      selectNsf(f.path)
    })
    li.append(btn)
    list.append(li)
  }
  list.scrollTop = resetScroll ? 0 : prevScroll
}

function renderNsfInfoEmpty() {
  const el = $('nsf-info')
  el.className = 'nsf-info empty'
  el.classList.toggle('hidden', ui.tab === 'favorites')
  el.textContent = `左の一覧から ${formatLabel()} ファイルを選択してください。`
  $('song-list').innerHTML = ''
}

function renderNsfInfo() {
  const el = $('nsf-info')
  const info = ui.nsf
  el.className = 'nsf-info'
  el.classList.toggle('hidden', ui.tab === 'favorites')
  el.innerHTML = ''

  const title = document.createElement('div')
  title.className = 'nsf-title'
  title.textContent = info.title || info.name

  const by = document.createElement('div')
  by.className = 'nsf-meta'
  by.textContent = [info.artist, info.copyright].filter(Boolean).join(' · ')

  const meta = document.createElement('div')
  meta.className = 'nsf-meta'
  meta.textContent = `${info.name} · 全 ${info.songs} 曲 · ${Math.round(info.playHz)} Hz`

  el.append(title, by, meta)
}

function renderSongs() {
  const list = $('song-list')
  list.innerHTML = ''
  if (!ui.nsf) return
  for (let s = 1; s <= ui.nsf.songs; s++) {
    const li = document.createElement('li')
    li.className = 'song-cell'
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'song-item' + (s === ui.selectedSong ? ' active' : '')
    btn.dataset.song = String(s)

    const label = document.createElement('span')
    // 曲リストは全曲なので番号だけ表示する（例: 03）
    label.textContent = String(s).padStart(2, '0')
    btn.append(label)
    btn.title = `Song ${s}`

    // お気に入り星ボタン（曲タイルの右上に重ねる）
    const on = isFavorite(ui.selectedPath, s)
    const fav = document.createElement('button')
    fav.type = 'button'
    fav.className = 'fav-btn' + (on ? ' on' : '')
    fav.dataset.song = String(s)
    fav.textContent = on ? '★' : '☆'
    fav.title = on ? 'お気に入りから解除' : 'お気に入りに追加'
    fav.setAttribute('aria-label', fav.title)

    li.append(btn, fav)
    list.append(li)
  }
}

/** 曲タイルの星表示を現在のお気に入り状態に合わせる */
function updateFavoriteStars() {
  for (const btn of $('song-list').querySelectorAll('.fav-btn')) {
    const on = isFavorite(ui.selectedPath, Number(btn.dataset.song))
    btn.classList.toggle('on', on)
    btn.textContent = on ? '★' : '☆'
    btn.title = on ? 'お気に入りから解除' : 'お気に入りに追加'
    btn.setAttribute('aria-label', btn.title)
  }
}

// ---------------------------------------------------------------------------
// お気に入り
// ---------------------------------------------------------------------------
function normPath(p) {
  return String(p || '').toLowerCase()
}

function favKey(f) {
  return normPath(f.path) + '#' + Number(f.song)
}

function isFavorite(path, song) {
  const key = normPath(path) + '#' + Number(song)
  return ui.favorites.some((f) => favKey(f) === key)
}

function favSignature(list) {
  return (list || [])
    .map((f) => `${normPath(f.path)}#${f.song}:${f.available ? 1 : 0}:${f.nsfTitle || ''}`)
    .join('|')
}

function updateTabs() {
  const favTab = ui.tab === 'favorites'
  $('tab-all').classList.toggle('active', !favTab)
  $('tab-favorites').classList.toggle('active', favTab)
  $('tab-all').setAttribute('aria-selected', String(!favTab))
  $('tab-favorites').setAttribute('aria-selected', String(favTab))
  $('fav-count').textContent = String(ui.favorites.length)
  // 並び替え（追加順 / A-Z）は曲選択ペインの1行見出しに常に表示し、お気に入りタブのときだけ有効にする
  for (const id of ['fav-sort-added', 'fav-sort-az']) {
    const btn = $(id)
    if (btn) btn.disabled = !favTab
  }
  $('nsf-info').classList.toggle('hidden', favTab)
  $('song-list').classList.toggle('hidden', favTab)
  $('favorites-panel').classList.toggle('hidden', !favTab)
}

/**
 * お気に入りをソフト（NSF）ごとのグループに分け、指定の並び順で返す。
 *   sort = 'az'    … ソフト名の A-Z 順（グループ内は曲番号順）
 *   sort = 'added' … 追加された順（グループは最初に追加した曲の順、グループ内も追加順）
 */
function buildFavoriteGroups(list, sort) {
  const order = new Map()
  list.forEach((f, i) => order.set(favKey(f), i))
  const map = new Map()
  for (const fav of list) {
    const key = normPath(fav.path)
    let g = map.get(key)
    if (!g) {
      g = {
        key,
        path: fav.path,
        label: fav.nsfTitle || fav.name || 'ファイル',
        name: fav.name || '',
        artist: fav.artist || '',
        available: fav.available !== false,
        songs: [],
        firstIndex: Infinity,
      }
      map.set(key, g)
    }
    g.songs.push(fav)
    g.firstIndex = Math.min(g.firstIndex, order.get(favKey(fav)))
  }
  const groups = [...map.values()]
  for (const g of groups) {
    if (sort === 'added') {
      g.songs.sort((a, b) => order.get(favKey(a)) - order.get(favKey(b)))
    } else {
      g.songs.sort((a, b) => Number(a.song) - Number(b.song))
    }
  }
  if (sort === 'added') {
    groups.sort((a, b) => a.firstIndex - b.firstIndex || a.label.localeCompare(b.label, 'ja'))
  } else {
    groups.sort(
      (a, b) =>
        a.label.localeCompare(b.label, 'ja', { numeric: true, sensitivity: 'base' }) ||
        a.key.localeCompare(b.key),
    )
  }
  return groups
}

/** お気に入りの並び替えボタンの表示を現在の状態に合わせる */
function updateFavSortUi() {
  const az = ui.favSort === 'az'
  $('fav-sort-added').classList.toggle('active', !az)
  $('fav-sort-az').classList.toggle('active', az)
  $('fav-sort-added').setAttribute('aria-selected', String(!az))
  $('fav-sort-az').setAttribute('aria-selected', String(az))
}

/** お気に入りの並び順を切り替えて保存する */
function setFavSort(sort) {
  const next = sort === 'az' ? 'az' : 'added'
  if (next === ui.favSort) return
  ui.favSort = next
  try {
    localStorage.setItem(FAV_SORT_STORAGE_KEY, next)
  } catch {
    // localStorage が使えなくても表示は切り替わる
  }
  if (ui.tab === 'favorites') renderFavorites()
  else updateFavSortUi()
}

/** お気に入りの ABC インデックスを、現在のグループ（NSF のタイトル）に合わせて作り直す */
function renderFavoriteIndex(groups) {
  const bar = $('fav-index')
  if (!bar) return
  bar.classList.toggle('hidden', groups.length === 0)
  const present = new Set(groups.map((g) => fileIndexKey(g.label)))
  bar.innerHTML = ''
  for (const letter of FILE_INDEX_LETTERS) {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'file-index-btn'
    btn.textContent = letter
    btn.dataset.letter = letter
    const label = letter === '#' ? '数字・記号' : letter
    const has = present.has(letter)
    btn.disabled = !has
    btn.title = has ? `「${label}」で始まるお気に入りへ移動` : `「${label}」で始まるお気に入りはありません`
    btn.addEventListener('click', () => jumpToFavoriteLetter(letter))
    bar.append(btn)
  }
}

/** お気に入りの ABC インデックス: 指定の文字で始まる最初のグループまで一覧をスクロールする */
function jumpToFavoriteLetter(letter) {
  const list = $('favorite-list')
  const item = [...list.children].find((li) => li.dataset.letter === letter)
  if (!item) return
  const listRect = list.getBoundingClientRect()
  const itemRect = item.getBoundingClientRect()
  list.scrollTop += itemRect.top - listRect.top
  const btn = $('fav-index').querySelector(`.file-index-btn[data-letter="${letter}"]`)
  if (btn) {
    btn.classList.add('flash')
    setTimeout(() => btn.classList.remove('flash'), 350)
  }
}

function renderFavorites() {
  const list = $('favorite-list')
  list.innerHTML = ''
  $('favorites-empty').classList.toggle('hidden', ui.favorites.length > 0)
  updateFavSortUi()
  const groups = buildFavoriteGroups(ui.favorites, ui.favSort)
  renderFavoriteIndex(groups)
  if (!ui.favorites.length) return

  for (const group of groups) {
    const li = document.createElement('li')
    li.className = 'fav-group' + (group.available ? '' : ' unavailable')
    li.dataset.letter = fileIndexKey(group.label)

    // ソフト名ヘッダ: クリックでその NSF の「すべての曲」へ移動する
    // （タイトルの下のファイル名・作者の行は表示しない）
    const head = document.createElement('button')
    head.type = 'button'
    head.className = 'fav-group-head'
    head.title = group.available
      ? 'このソフトのすべての曲を開く'
      : 'この NSF は現在のディレクトリにありません'

    const titles = document.createElement('span')
    titles.className = 'fav-group-titles'
    const title = document.createElement('span')
    title.className = 'fav-group-title'
    title.textContent = group.label
    titles.append(title)

    const go = document.createElement('span')
    go.className = 'fav-group-go'
    go.textContent = `${group.songs.length} 曲 ›`

    head.append(titles, go)
    head.addEventListener('click', () => openNsfFromFavorites(group))

    // ソフトに属するお気に入り曲（番号チップ）。クリックで再生、星で解除
    const songs = document.createElement('div')
    songs.className = 'fav-songs'
    for (const fav of group.songs) {
      const cell = document.createElement('div')
      cell.className = 'song-cell fav-song-cell'

      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'song-item fav-song-item'
      btn.textContent = String(fav.song).padStart(2, '0')
      btn.title = `Song ${fav.song}（クリックで再生）`
      // マウスオーバーのプレビュー用に曲の情報を持たせる
      btn.dataset.song = String(fav.song)
      btn.dataset.path = fav.path
      btn.addEventListener('click', () => playFavorite(fav))

      const star = document.createElement('button')
      star.type = 'button'
      star.className = 'fav-btn on'
      star.textContent = '★'
      star.title = 'お気に入りから解除'
      star.setAttribute('aria-label', star.title)
      star.addEventListener('click', () => setFavorite(fav.path, fav.song, false))

      cell.append(btn, star)
      songs.append(cell)
    }

    li.append(head, songs)
    list.append(li)
  }
  updateFavoritePlayingHighlight()
}

/** お気に入りのソフト名から、その NSF の「すべての曲」へ移動する */
async function openNsfFromFavorites(group) {
  if (!group.available) {
    showMessage(
      'このソフトのファイルは現在のディレクトリにありません。ディレクトリを変更してから開いてください。',
      true,
    )
    return
  }
  // お気に入りタブから「すべての曲」タブに切り替えて、その NSF を選択する
  if (ui.tab !== 'all') {
    ui.tab = 'all'
    updateTabs()
  }
  await selectNsf(group.path)
}

function applyFavorites(list) {
  ui.favorites = list || []
  ui.favSig = favSignature(ui.favorites)
  updateTabs()
  if (ui.tab === 'favorites') renderFavorites()
  else updateFavoriteStars()
}

async function switchTab(tab) {
  if (tab !== 'all' && tab !== 'favorites') return
  ui.tab = tab
  updateTabs()
  if (tab === 'favorites') renderFavorites()
  else renderSongs()
  // 再生中の曲があれば、切り替え先のビュー（お気に入り内 / 開いている NSF の曲順）にキューを合わせる
  await refreshQueueForView()
}

async function setFavorite(path, song, favorite) {
  const res = await api('/api/favorites', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, song, favorite, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'お気に入りを更新できませんでした。', true)
    return
  }
  applyFavorites(res.favorites || [])
}

function toggleFavorite(path, song) {
  setFavorite(path, song, !isFavorite(path, song))
}

/** お気に入りリストから再生する（選択中の NSF と同期する） */
async function playFavorite(fav) {
  if (ui.busy) return
  if (fav.available === false) {
    showMessage(
      'この曲のファイルは現在のディレクトリにありません。ディレクトリを変更してから再生してください。',
      true,
    )
    return
  }
  if (normPath(fav.path) !== normPath(ui.selectedPath)) {
    const ok = await selectNsf(fav.path)
    if (!ok || !ui.nsf) return
  }
  if (!ui.nsf) return
  if (fav.song < 1 || fav.song > ui.nsf.songs) {
    showMessage(`この曲（曲 ${fav.song}）は選択中のファイルに存在しません。`, true)
    return
  }
  setSelectedSong(fav.song)
  ui.lastPlayKey = `${ui.selectedPath}#${fav.song}`
  ui.lastPlayAt = performance.now()
  await playSelected()
}

/** 曲の選択状態だけを切り替える（DOM は作り直さない） */
function setSelectedSong(songNo) {
  // 実際に曲が変わったときだけ原曲を止める（状態同期で同じ曲が再設定される場合がある）
  if (ui.selectedSong !== songNo && originalAudio.playing) stopOriginal()
  ui.selectedSong = songNo
  for (const btn of $('song-list').querySelectorAll('.song-item')) {
    btn.classList.toggle('active', Number(btn.dataset.song) === songNo)
  }
  updateFavoritePlayingHighlight()
  updatePlayButton()
}

async function selectNsf(path) {
  if (ui.selectedPath !== path && originalAudio.playing) stopOriginal()
  ui.selectedPath = path
  ui.nsf = null
  ui.selectedSong = null
  renderFiles()
  updateFavoritePlayingHighlight()
  updatePlayButton()
  $('song-list').innerHTML = ''
  const el = $('nsf-info')
  el.className = 'nsf-info empty'
  el.classList.toggle('hidden', ui.tab === 'favorites')
  el.textContent = `${formatLabel()} を読み込み中...`

  const info = await api('/api/nsf?path=' + encodeURIComponent(path) + '&format=' + encodeURIComponent(ui.format))
  if (!info.ok) {
    el.textContent = info.error || `${formatLabel()} を読み込めませんでした。`
    return false
  }
  // 読み込み中に別のファイル・別の形式が選ばれた場合は破棄
  if (ui.selectedPath !== path || ui.format !== info.format) return false
  ui.nsf = info
  ui.selectedSong = info.startSong
  renderNsfInfo()
  renderSongs()
  updatePlayButton()
  return true
}

/** ディレクトリ変更の結果を UI に反映する（パス入力・ダイアログ選択の共通処理） */
async function applyDirChange(res) {
  ui.baseDir = res.baseDir
  if (window.nsf2opDesktop && typeof window.nsf2opDesktop.saveBaseDir === 'function') {
    // Electron デスクトップ版: 次回起動でもこのディレクトリを使う
    try {
      window.nsf2opDesktop.saveBaseDir(res.baseDir, res.format || ui.format)
    } catch {
      // 記憶できなくても続行
    }
  }
  ui.files = res.files || []
  ui.fileSig = ui.files.map((f) => f.path + ':' + f.bytes).join('|')
  ui.fileSearch = ''
  $('file-search').value = ''
  ui.selectedPath = null
  ui.nsf = null
  ui.selectedSong = null
  $('dir-input').value = ui.baseDir
  renderFiles({ resetScroll: true })
  renderNsfInfoEmpty()
  updatePlayButton()
  showMessage(
    ui.files.length
      ? `ディレクトリを変更しました: ${ui.baseDir}（${formatLabel()} ${ui.files.length} 件）`
      : `ディレクトリを変更しましたが、${formatLabel()} ファイルが見つかりません: ${ui.baseDir}`,
    ui.files.length === 0,
  )
  const first = ui.files[0]
  if (first) await selectNsf(first.path)
}

/** ディレクトリ欄のパスを直接入力して変更する（Enter キー） */
async function changeDir() {
  const dir = $('dir-input').value.trim()
  if (!dir) return
  const res = await api('/api/dir', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dir, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'ディレクトリを変更できませんでした。', true)
    return
  }
  await applyDirChange(res)
}

/** MIDI 出力（midi💾）ボタンの表示と設定ダイアログのチェックを ui.midiOut に合わせる */
function applyMidiOutControls() {
  const btn = $('midi-export-button')
  if (btn) btn.classList.toggle('hidden', !ui.midiOut)
  const check = $('settings-midi-out')
  if (check && check.checked !== !!ui.midiOut) check.checked = !!ui.midiOut
  updateMidiExportButton()
}

/** MIDI 出力（midi💾）ボタンの表示設定を変更して保存する */
async function setMidiOut(enabled) {
  const res = await api('/api/midi-out', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ midiOut: !!enabled, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'MIDI 出力の設定を保存できませんでした。', true)
    applyMidiOutControls()
    return
  }
  ui.midiOut = !!res.midiOut
  applyMidiOutControls()
  showMessage(
    ui.midiOut
      ? 'MIDI 出力（midi💾）ボタンを表示しました。'
      : 'MIDI 出力（midi💾）ボタンを非表示にしました。',
    false,
  )
}

/** 「読込」ボタン: フォルダ選択ダイアログを開き、選んだディレクトリを読み込む */
async function pickDir() {
  const btn = $('dir-button')
  if (btn.disabled) return
  btn.disabled = true
  btn.textContent = '選択中...'
  let res
  try {
    const desktop = window.nsf2opDesktop
    if (desktop && typeof desktop.pickDir === 'function') {
      // Electron デスクトップ版: ネイティブのフォルダ選択ダイアログを開く
      const picked = await desktop.pickDir(ui.baseDir || '', ui.format)
      if (!picked || picked.canceled || !picked.path) return
      res = await api('/api/dir', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dir: picked.path, format: ui.format }),
      })
    } else {
      res = await api('/api/dir/pick', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ format: ui.format }),
      })
    }
  } finally {
    btn.disabled = false
    btn.textContent = '読込'
  }
  if (!res || res.canceled) return
  if (!res.ok) {
    showMessage(res.error || 'ディレクトリを選択できませんでした。', true)
    return
  }
  await applyDirChange(res)
}

// ---------------------------------------------------------------------------
// 再生・コントロール
// ---------------------------------------------------------------------------
// 「midi💾」ボタン: 選択中の曲を現在の設定で標準 MIDI ファイルとして保存する
function updateMidiExportButton() {
  const btn = $('midi-export-button')
  if (!btn) return
  btn.disabled = ui.midiExporting || !ui.selectedPath || ui.selectedSong == null
  btn.textContent = ui.midiExporting ? 'midi…' : 'midi💾'
  btn.title = ui.midiExporting
    ? 'MIDI ファイルを書き出し中...'
    : '選択中の曲を現在の設定（キー・強弱・ペダル・ループ設定など）で標準 MIDI ファイル（.mid）として保存'
}

async function exportMidi() {
  if (ui.midiExporting || !ui.selectedPath || ui.selectedSong == null) return
  const loop = $('loop-check').checked
  const seconds = Math.max(1, Math.min(600, Number($('seconds-input').value) || 30))
  ui.midiExporting = true
  updateMidiExportButton()
  const label = ui.nsf ? `${ui.nsf.title} - Song ${ui.selectedSong}` : '選択中の曲'
  showMessage(`MIDI を書き出し中...（${label}）`, false)
  try {
    const res = await fetch('/api/midi', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
      path: ui.selectedPath,
      song: ui.selectedSong,
      loop,
      seconds,
      format: ui.format,
    }),
    })
    if (!res.ok) {
      let message = `MIDI の書き出しに失敗しました（${res.status}）`
      try {
        const data = await res.json()
        if (data && data.error) message = data.error
      } catch {
        // JSON でないエラー応答は既定メッセージのまま
      }
      throw new Error(message)
    }
    const blob = await res.blob()
    const headerName = res.headers.get('x-midi-filename')
    let fileName = 'nsf-song.mid'
    if (headerName) {
      try {
        fileName = decodeURIComponent(headerName)
      } catch {
        // デコードできない場合は既定ファイル名
      }
    }
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = fileName
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 2000)
    showMessage(`MIDI ファイルを保存しました: ${fileName}`, false)
  } catch (err) {
    showMessage(err instanceof Error ? err.message : String(err), true)
  } finally {
    ui.midiExporting = false
    updateMidiExportButton()
  }
}

// ピアノロール（html-midi-player の <midi-visualizer>）:
//   選択中の曲の先頭 120 秒を表示し、OpenPiano の再生位置に合わせて
//   現在位置カーソル・アクティブ音符・自動スクロールを動かす。
//   ベロシティは音符バーの明度、サスティンペダル（CC64）は下の帯で表す。
const PIANOROLL_SECONDS = 120
const PIANOROLL_ACTIVE_FILL = 'hsl(48, 100%, 84%)'
const PIANOROLL_CURSOR_COLOR = 'rgba(255, 241, 200, 0.95)'
// チャンネル（元の NSF チャンネル）ごとの色相・彩度。明度と不透明度はベロシティで変える
// （矩形波1 = 金、矩形波2 = 水色、三角波 = 緑。拡張音源は別の色）
const PIANOROLL_CHANNEL_STYLES = {
  pulse1: { hue: 41, sat: 80 },
  pulse2: { hue: 190, sat: 74 },
  triangle: { hue: 145, sat: 60 },
  vrc6_pulse1: { hue: 278, sat: 68 },
  vrc6_pulse2: { hue: 325, sat: 70 },
  vrc6_saw: { hue: 18, sat: 76 },
  mmc5_pulse1: { hue: 95, sat: 62 },
  mmc5_pulse2: { hue: 220, sat: 72 },
  fds: { hue: 55, sat: 82 },
  n163_1: { hue: 278, sat: 68 },
  n163_2: { hue: 325, sat: 70 },
  n163_3: { hue: 18, sat: 76 },
  n163_4: { hue: 95, sat: 62 },
  n163_5: { hue: 220, sat: 72 },
  n163_6: { hue: 55, sat: 82 },
  n163_7: { hue: 165, sat: 62 },
  n163_8: { hue: 250, sat: 68 },
}
const PIANOROLL_DEFAULT_STYLE = { hue: 41, sat: 78 }
const PIANOROLL_EXTRA_STYLES = [
  { hue: 278, sat: 68 },
  { hue: 325, sat: 70 },
  { hue: 18, sat: 76 },
  { hue: 95, sat: 62 },
  { hue: 220, sat: 72 },
  { hue: 55, sat: 82 },
  { hue: 165, sat: 62 },
  { hue: 250, sat: 68 },
]

function pianorollStyleForChannel(chId, index) {
  if (chId && PIANOROLL_CHANNEL_STYLES[chId]) return PIANOROLL_CHANNEL_STYLES[chId]
  if (chId) return PIANOROLL_EXTRA_STYLES[index % PIANOROLL_EXTRA_STYLES.length]
  return PIANOROLL_DEFAULT_STYLE
}

/** ベロシティ（0..127）とチャンネル色 → 音符バーの色（ベロシティが強いほど明るく不透明） */
function pianorollVelocityFill(velocity, style = PIANOROLL_DEFAULT_STYLE) {
  const v = Math.max(0, Math.min(127, Number(velocity) || 0)) / 127
  const lightness = Math.round(26 + 46 * v)
  const alpha = Math.round((0.4 + 0.6 * v) * 100) / 100
  return `hsla(${style.hue}, ${style.sat}%, ${lightness}%, ${alpha})`
}

/** Magenta の ControlChange の値（フィールド名は controlValue。旧形式は value） */
function ccValue(event) {
  return Number(event.controlValue ?? event.value ?? 0) || 0
}

/** 選択中の曲の OpenPiano タイトル（"<NSFタイトル> - Song N"） */
function selectedRollTitle() {
  return ui.nsf && ui.selectedSong != null ? `${ui.nsf.title} - Song ${ui.selectedSong}` : null
}

// ピアノロールの 2 つの表示（small = 再生パネルの埋め込み、large = 拡大ポップアップ）
const PIANOROLL_ROLES = {
  // 「＋」6 回分の拡大が初期値（ui.pianoRollZoom の初期値と揃える）
  small: {
    visualizer: 'pianoroll',
    info: 'pianoroll-info',
    pedalViewport: 'pianoroll-pedal-viewport',
    pedalTrack: 'pianoroll-pedal-track',
    config: { noteHeight: 3, pixelsPerTimeStep: 76.3 },
  },
  large: {
    visualizer: 'pianoroll-large',
    info: 'pianoroll-large-info',
    pedalViewport: 'pianoroll-large-pedal-viewport',
    pedalTrack: 'pianoroll-large-pedal-track',
    config: { noteHeight: 7, pixelsPerTimeStep: 137.32 },
  },
}

/** 指定した曲のピアノロール用 MIDI URL（非ループ・先頭 120 秒） */
function pianoRollUrlFor(path, song) {
  const params = new URLSearchParams({
    format: formatFromPathClient(path) || ui.format,
    path,
    song: String(song),
    loop: '0',
    seconds: String(PIANOROLL_SECONDS),
  })
  return `/api/midi?${params.toString()}`
}

/** 選択中の曲のピアノロール用 MIDI URL */
function pianoRollUrl() {
  return pianoRollUrlFor(ui.selectedPath, ui.selectedSong)
}

// ---- 曲のホバーでピアノロールをプレビュー（再生はしない。離すと元のロールに戻る） ----
// プレビューは重ねた別の <midi-visualizer> に描くので、元のロールはそのまま残り、戻りは即時。
const HOVER_PREVIEW_DELAY_MS = 500
const hoverPreview = { timer: null, token: 0, blob: '', key: '', controller: null, savedInfo: null }
// ホバープレビューの ON/OFF スイッチ（トップバー。既定は ON）
const HOVER_PREVIEW_STORAGE_KEY = 'nsf2openpiano.hoverPreview'

/** プレビューを閉じて元の表示に戻す（元のロールは触っていないので即時） */
function cancelHoverPreview() {
  if (hoverPreview.timer) {
    clearTimeout(hoverPreview.timer)
    hoverPreview.timer = null
  }
  if (hoverPreview.controller) {
    hoverPreview.controller.abort()
    hoverPreview.controller = null
  }
  hoverPreview.token++
  hoverPreview.key = ''
  ui.verticalPreview = null
  const preview = $('pianoroll-preview')
  if (preview) {
    preview.classList.add('hidden')
    preview.removeAttribute('src')
  }
  if (hoverPreview.blob) {
    const blob = hoverPreview.blob
    hoverPreview.blob = ''
    setTimeout(() => URL.revokeObjectURL(blob), 1000)
  }
  if (hoverPreview.savedInfo != null) {
    const info = $('pianoroll-info')
    if (info) info.textContent = hoverPreview.savedInfo
    hoverPreview.savedInfo = null
  }
}

/** プレビュー用の visualizer config（表示領域の高さに合わせて縦にも拡大） */
function previewRollConfig(range) {
  const config = { ...PIANOROLL_ROLES.small.config, pixelsPerTimeStep: ui.pianoRollZoom.small }
  if (range) {
    const small = smallRollNoteHeight(range)
    config.minPitch = small.minPitch
    config.maxPitch = small.maxPitch
    config.noteHeight = small.noteHeight
  }
  return config
}

/** プレビューの音符バーを本体と同じチャンネル色 × ベロシティ明度にする（描画完了を待って適用） */
function decoratePreviewWhenReady(channels, token, tries = 60) {
  if (token !== hoverPreview.token) return
  const element = $('pianoroll-preview')
  const ns = element && element.noteSequence
  const svg = element && element.querySelector('.piano-roll-visualizer svg')
  const rects = svg ? svg.querySelectorAll('rect[data-index]') : null
  if (ns && Array.isArray(ns.notes) && rects && rects.length) {
    for (const rect of rects) {
      const note = ns.notes[Number(rect.getAttribute('data-index'))]
      if (!note) continue
      const instrument = Number.isInteger(note.instrument) ? note.instrument : 0
      const chId = channels[instrument] || ''
      const style = pianorollStyleForChannel(chId, instrument)
      rect.setAttribute('fill', pianorollVelocityFill(note.velocity, style))
    }
    return
  }
  if (tries > 0) setTimeout(() => decoratePreviewWhenReady(channels, token, tries - 1), 50)
}

/** 曲にマウスを乗せたときのプレビューを予約する（500ms 以上乗せたままのときだけ表示） */
function scheduleHoverPreview(btn) {
  if (!btn) return
  // プレビュー スイッチが OFF のあいだは予約しない（表示中のプレビューがあれば閉じる）
  if (!ui.hoverPreview) {
    cancelHoverPreview()
    return
  }
  const song = Number(btn.dataset.song)
  if (!Number.isInteger(song)) return
  if (hoverPreview.timer) clearTimeout(hoverPreview.timer)
  // お気に入りの番号チップは data-path を持つ（曲一覧は選択中の NSF を使う）
  const path = btn.dataset.path || ui.selectedPath
  hoverPreview.timer = setTimeout(() => {
    hoverPreview.timer = null
    showHoverPreview(path, song)
  }, HOVER_PREVIEW_DELAY_MS)
}

/** 指定した曲のピアノロールをプレビュー表示する（再生はしない） */
async function showHoverPreview(path, song) {
  if (!path || song == null) return
  if (path === ui.selectedPath && Number(song) === Number(ui.selectedSong)) {
    cancelHoverPreview()
    return
  }
  const key = `${path}#${song}`
  if (hoverPreview.key === key) return
  const preview = $('pianoroll-preview')
  if (!preview) return
  const token = ++hoverPreview.token
  hoverPreview.key = key
  const controller = new AbortController()
  hoverPreview.controller = controller
  try {
    const res = await fetch(pianoRollUrlFor(path, song), { signal: controller.signal })
    if (!res.ok) throw new Error('ピアノロールを読み込めませんでした')
    const blob = await res.blob()
    if (token !== hoverPreview.token) return
    let channels = []
    try {
      const parsed = JSON.parse(res.headers.get('x-midi-channels') || '[]')
      if (Array.isArray(parsed)) channels = parsed
    } catch {
      // ヘッダーが読めない場合は既定色
    }
    let range = null
    try {
      const [minS, maxS] = String(res.headers.get('x-midi-note-range') || '').split(',')
      const min = Number(minS)
      const max = Number(maxS)
      if (Number.isFinite(min) && Number.isFinite(max) && max >= min) range = { min, max }
    } catch {
      // 音域は自動計算に任せる
    }
    if (hoverPreview.blob) URL.revokeObjectURL(hoverPreview.blob)
    hoverPreview.blob = URL.createObjectURL(blob)
    if (hoverPreview.savedInfo == null) {
      hoverPreview.savedInfo = $('pianoroll-info') ? $('pianoroll-info').textContent : ''
    }
    whenMidiVisualizerDefined(() => {
      if (token !== hoverPreview.token) return
      preview.config = previewRollConfig(range)
      preview.src = hoverPreview.blob
      preview.classList.remove('hidden')
      decoratePreviewWhenReady(channels, token)
      // 縦型（落下式）ロールのプレビュー用データも同じ noteSequence から構築する
      setupVerticalPreviewWhenReady(channels, token)
    })
    const info = $('pianoroll-info')
    if (info) {
      const file = ui.files.find((f) => f.path === path)
      const title = file && file.title ? file.title : path.split(/[\\/]/).pop()
      info.textContent = `プレビュー: ${title} - Song ${song}`
    }
  } catch {
    if (token === hoverPreview.token) cancelHoverPreview()
  }
}

// 横方向ズーム: ホイール 1 ノッチ 1.15 倍、ボタン 1 回 1.25 倍（pixelsPerTimeStep = 1 秒あたりの px）
const PIANOROLL_WHEEL_ZOOM_STEP = 1.15
const PIANOROLL_BUTTON_ZOOM_STEP = 1.25
const PIANOROLL_ZOOM_LIMITS = {
  small: { min: 4, max: 160 },
  large: { min: 4, max: 200 },
}

// 拡大ピアノロールの縦幅: 曲の音域 + 上下 3 鍵ずつの余白。高さは最大 400px まで取り、
// ウィンドウが小さくて 400px も入らないときだけ、ポップアップに収まるように縮める
const LARGE_ROLL_MAX_HEIGHT = 400
const LARGE_ROLL_MAX_NOTE_HEIGHT = 7
const LARGE_ROLL_PADDING_KEYS = 3

// 埋め込みピアノロールの縦幅: 表示領域の高さに合わせて 1 鍵の高さを決める（画面が大きいほど縦にも拡大）
const SMALL_ROLL_PADDING_KEYS = 1

/**
 * 拡大ピアノロールの 1 鍵あたりの高さ（px）。
 * html-midi-player は (maxPitch - minPitch) × noteHeight を高さにする。
 * 曲の音域 min〜max の上下に 3 鍵ずつ余白を入れるには minPitch = min - 4, maxPitch = max + 3 とし、
 * 行数は max - min + 7 になる（表示される鍵は (minPitch, maxPitch]）。
 */
function largeRollNoteHeight(range) {
  if (!range)
    return { noteHeight: LARGE_ROLL_MAX_NOTE_HEIGHT, minPitch: undefined, maxPitch: undefined }
  const minPitch = range.min - (LARGE_ROLL_PADDING_KEYS + 1)
  const maxPitch = range.max + LARGE_ROLL_PADDING_KEYS
  const rows = Math.max(1, maxPitch - minPitch)
  let available = LARGE_ROLL_MAX_HEIGHT
  // ウィンドウの高さが小さいときだけ、ポップアップの高さ上限（90vh）に収まる分まで縮める
  const viewportH = window.innerHeight || document.documentElement.clientHeight || 0
  if (viewportH > 0) {
    const dialog = $('pianoroll-popup')
    const head = dialog ? dialog.querySelector('.pianoroll-popup-head') : null
    const pedal = $('pianoroll-large-pedal-viewport')
    const headH = head && head.offsetHeight > 0 ? head.offsetHeight : 90
    const pedalH = pedal && pedal.offsetHeight > 0 ? pedal.offsetHeight + 18 : 34
    // ポップアップ本体の上下パディング・枠線などの余白
    const fit = Math.floor(viewportH * 0.9 - headH - pedalH - 24)
    if (fit < available) available = fit
  }
  const noteHeight = Math.max(1, Math.min(LARGE_ROLL_MAX_NOTE_HEIGHT, Math.floor(available / rows)))
  return { noteHeight, minPitch, maxPitch }
}

/** 埋め込みピアノロールの 1 鍵あたりの高さ（px）。表示領域の高さに合わせる */
function smallRollNoteHeight(range) {
  if (!range) return { noteHeight: 3, minPitch: undefined, maxPitch: undefined }
  const minPitch = range.min - (SMALL_ROLL_PADDING_KEYS + 1)
  const maxPitch = range.max + SMALL_ROLL_PADDING_KEYS
  const rows = Math.max(1, maxPitch - minPitch)
  const box = $('pianoroll')
  const available = Math.max(60, (box ? box.clientHeight : 120) - 16)
  // 広げた分だけ縦いっぱいに伸ばす（上限なし）
  const noteHeight = Math.max(1, Math.floor(available / rows))
  return { noteHeight, minPitch, maxPitch }
}

/** 現在のズーム値を反映した visualizer config */
function pianorollConfig(name) {
  const config = { ...PIANOROLL_ROLES[name].config, pixelsPerTimeStep: ui.pianoRollZoom[name] }
  if (name === 'small') {
    // 埋め込みロールは表示領域の高さに合わせて縦にも拡大する
    const range = ui.pianoRollRanges.small
    // 3 列レイアウト（幅 1080px 以上）のときだけ、表示領域に合わせて縦に拡大する
    const wideLayout = window.matchMedia('(min-width: 1080px)').matches
    if (wideLayout && range && Number.isFinite(range.min) && Number.isFinite(range.max)) {
      const small = smallRollNoteHeight(range)
      config.minPitch = small.minPitch
      config.maxPitch = small.maxPitch
      config.noteHeight = small.noteHeight
    }
  }
  if (name === 'large') {
    // 拡大ロールだけ: 曲の音域 + 上下 3 鍵の余白、高さは最大 400px（ウィンドウが小さいときは縮小）
    const range = ui.pianoRollRanges.large
    if (range && Number.isFinite(range.min) && Number.isFinite(range.max)) {
      const large = largeRollNoteHeight(range)
      config.minPitch = large.minPitch
      config.maxPitch = large.maxPitch
      config.noteHeight = large.noteHeight
    }
  }
  return config
}

/** 埋め込みピアノロールの高さ設定をウィンドウサイズに合わせて更新する（変わったときだけ再描画） */
function refreshSmallRollConfig() {
  const element = $('pianoroll')
  if (!element || !ui.pianoRollKeys.small || ui.pianoRollKeys.small !== ui.pianorollKey) return
  const next = pianorollConfig('small')
  const cur = element.config
  if (
    cur &&
    cur.noteHeight === next.noteHeight &&
    cur.minPitch === next.minPitch &&
    cur.maxPitch === next.maxPitch
  ) {
    return
  }
  ui.pianoRolls.small = null
  element.config = next
}

/** 保存されたピアノロールの高さ（px）。未設定なら null */
function loadPianoRollHeight() {
  try {
    const v = Number(localStorage.getItem(PIANOROLL_HEIGHT_STORAGE_KEY))
    return Number.isFinite(v) && v > 0 ? v : null
  } catch {
    return null
  }
}

function songsPianoRollBox() {
  return document.querySelector('.roll-panel .pianoroll-box')
}

/** ドラッグできるピアノロールの高さの範囲 */
function clampPianoRollHeight(h) {
  const box = songsPianoRollBox()
  const panel = box ? box.closest('.panel') : null
  const wide = window.matchMedia('(min-width: 1080px)').matches
  const max =
    wide && panel ? Math.max(160, panel.clientHeight - 180) : Math.round(window.innerHeight * 0.75)
  return Math.max(100, Math.min(max, h))
}

/** ピアノロールの高さを設定する（null で自動レイアウトに戻す） */
function setPianoRollHeight(h, { save = false } = {}) {
  const box = songsPianoRollBox()
  if (!box) return
  if (h == null) {
    box.style.removeProperty('height')
    box.style.removeProperty('flex')
    box.style.removeProperty('max-height')
  } else {
    box.style.flex = '0 0 auto'
    box.style.maxHeight = 'none'
    box.style.height = `${Math.round(h)}px`
  }
  if (save && h != null) {
    try {
      localStorage.setItem(PIANOROLL_HEIGHT_STORAGE_KEY, String(Math.round(h)))
    } catch {
      // 保存できなくても動作は続ける
    }
  }
  // 高さが変わったら 1 鍵あたりの高さを計算し直す
  requestAnimationFrame(refreshSmallRollConfig)
}

/** ピアノロールの高さ調整ハンドルのドラッグ */
function bindPianoRollResize() {
  const handle = $('pianoroll-resize')
  const box = songsPianoRollBox()
  if (!handle || !box) return
  let dragging = false
  let startY = 0
  let startHeight = 0
  handle.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    dragging = true
    startY = e.clientY
    startHeight = box.getBoundingClientRect().height
    handle.classList.add('dragging')
    try {
      handle.setPointerCapture(e.pointerId)
    } catch {
      // 合成イベントなどで取れなくてもよい
    }
    e.preventDefault()
  })
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return
    // 上へドラッグすると高くなる
    setPianoRollHeight(clampPianoRollHeight(startHeight - (e.clientY - startY)))
  })
  const finish = (e) => {
    if (!dragging) return
    dragging = false
    handle.classList.remove('dragging')
    try {
      handle.releasePointerCapture(e.pointerId)
    } catch {
      // 取得していない場合は無視
    }
    setPianoRollHeight(box.getBoundingClientRect().height, { save: true })
  }
  handle.addEventListener('pointerup', finish)
  handle.addEventListener('pointercancel', finish)

  // 前回の高さを復元
  const saved = loadPianoRollHeight()
  if (saved != null) setPianoRollHeight(clampPianoRollHeight(saved))
}

/** 拡大ピアノロールの高さ設定をウィンドウサイズに合わせて更新する（変わったときだけ再描画） */
function refreshLargeRollConfig() {
  const dialog = $('pianoroll-popup')
  if (!dialog || !dialog.open) return
  const element = $('pianoroll-large')
  if (!element || !ui.pianoRollKeys.large || ui.pianoRollKeys.large !== ui.pianorollKey) return
  const next = pianorollConfig('large')
  const cur = element.config
  if (
    cur &&
    cur.noteHeight === next.noteHeight &&
    cur.minPitch === next.minPitch &&
    cur.maxPitch === next.maxPitch
  ) {
    return
  }
  // config を差し替えると visualizer が再描画される（applyPianoRollZoom と同じ）
  ui.pianoRolls.large = null
  element.config = next
}

let pianoRollResizeTimer = null
window.addEventListener('resize', () => {
  if (pianoRollResizeTimer) clearTimeout(pianoRollResizeTimer)
  pianoRollResizeTimer = setTimeout(() => {
    pianoRollResizeTimer = null
    // ウィンドウが小さくなったら、ドラッグで決めた高さもはみ出さないように縮める
    const box = songsPianoRollBox()
    if (box && box.style.height) setPianoRollHeight(clampPianoRollHeight(box.getBoundingClientRect().height))
    refreshLargeRollConfig()
    refreshSmallRollConfig()
  }, 150)
})

/** 横方向のズーム（ホイール・上部の −/＋ ボタン）。連続操作は 120ms 後にまとめて再描画する */
function zoomPianoRollBy(name, factor) {
  if (!ui.pianorollKey) return
  const limits = PIANOROLL_ZOOM_LIMITS[name] || PIANOROLL_ZOOM_LIMITS.small
  const current = ui.pianoRollZoom[name]
  const next = Math.max(limits.min, Math.min(limits.max, current * factor))
  if (Math.abs(next - current) < 0.005) return
  ui.pianoRollZoom[name] = Math.round(next * 100) / 100
  if (ui.zoomTimers[name]) clearTimeout(ui.zoomTimers[name])
  ui.zoomTimers[name] = setTimeout(() => {
    ui.zoomTimers[name] = null
    applyPianoRollZoom(name)
  }, 120)
}

function applyPianoRollZoom(name) {
  // 縦型（落下式）は描画時に ui.pianoRollZoom[name] を直接読むので、横型 visualizer の再設定は不要
  if (pianoRollMode() === 'vertical') return
  const element = $(PIANOROLL_ROLES[name].visualizer)
  if (!element || !ui.pianoRollKeys[name]) return
  // config を変えると <midi-visualizer> が同じ src から再描画する（rAF が新しい SVG を装飾し直す）
  ui.pianoRolls[name] = null
  element.config = pianorollConfig(name)
}

/** <midi-visualizer> が定義済みならすぐに、未定義なら定義後にコールバックを実行する */
function whenMidiVisualizerDefined(fn) {
  if (customElements.get('midi-visualizer')) fn()
  else customElements.whenDefined('midi-visualizer').then(fn)
}

/** ピアノロールの描画（SVG）とペダル帯を空にする（読み込み中に前の曲の表示が残らないようにする） */
function clearPianoRollDisplay(name) {
  const role = PIANOROLL_ROLES[name]
  const element = $(role.visualizer)
  const wrapper = element ? element.querySelector('.piano-roll-visualizer') : null
  if (wrapper) wrapper.innerHTML = ''
  const pedalTrack = $(role.pedalTrack)
  if (pedalTrack) pedalTrack.innerHTML = ''
  ui.pianoRolls[name] = null
  ui.verticalRolls[name] = null
}

/** そのロールの装飾状態・チャンネル順・Blob URL をクリアする（Blob URL は少し後に解放） */
function clearPianoRollBlob(name) {
  ui.pianoRolls[name] = null
  ui.verticalRolls[name] = null
  ui.pianoRollChannels[name] = []
  ui.pianoRollRanges[name] = null
  const previous = ui.pianoRollBlobs[name]
  ui.pianoRollBlobs[name] = ''
  if (previous) setTimeout(() => URL.revokeObjectURL(previous), 1000)
}

/** ピアノロール用の MIDI を取得し、チャンネル順（X-Midi-Channels）を読んで Blob URL で <midi-visualizer> に渡す */
async function loadPianoRollSource(name, key, url, infoText) {
  const role = PIANOROLL_ROLES[name]
  // 取得中に前の曲の描画が残らないよう、先に消してから読み込む
  clearPianoRollDisplay(name)
  try {
    const res = await fetch(url)
    if (!res.ok) {
      let message = `ピアノロールを読み込めませんでした（${res.status}）`
      try {
        const data = await res.json()
        if (data && data.error) message = data.error
      } catch {
        // JSON でないエラー応答は既定メッセージのまま
      }
      throw new Error(message)
    }
    let channels = []
    try {
      const parsed = JSON.parse(res.headers.get('x-midi-channels') || '[]')
      if (Array.isArray(parsed)) channels = parsed
    } catch {
      // ヘッダーが読めない場合は既定色
    }
    // 譜面の音域（最低音・最高音）。拡大ピアノロールの高さ（音域 + 上下 3 鍵）に使う
    let noteRange = null
    try {
      const [minS, maxS] = String(res.headers.get('x-midi-note-range') || '').split(',')
      const min = Number(minS)
      const max = Number(maxS)
      if (Number.isFinite(min) && Number.isFinite(max) && max >= min) noteRange = { min, max }
    } catch {
      // ヘッダーが読めない場合は曲の音域の自動計算に任せる
    }
    const blob = await res.blob()
    if (ui.pianoRollKeys[name] !== key) return
    const element = $(role.visualizer)
    if (!element) return
    const info = $(role.info)
    if (info) info.textContent = infoText
    clearPianoRollBlob(name)
    ui.pianoRollChannels[name] = channels
    ui.pianoRollRanges[name] = noteRange
    const blobUrl = URL.createObjectURL(blob)
    ui.pianoRollBlobs[name] = blobUrl
    element.config = pianorollConfig(name)
    element.src = blobUrl
  } catch (err) {
    if (ui.pianoRollKeys[name] === key) {
      showMessage(err instanceof Error ? err.message : String(err), true)
    }
  }
}

let pianorollTimer = null

/**
 * ピアノロールの読み込みを予約する。
 * 曲クリック直後は /api/play（再生開始）が /api/midi（ピアノロール用変換）より先にサーバーへ届くよう、
 * 取得開始を次のタスクへ遅らせる。再生リクエストの処理中（ui.busy）は再生完了まで待つ。
 */
function updatePianoRoll() {
  const small = $('pianoroll')
  if (!small) return
  const key = ui.selectedPath && ui.selectedSong != null ? `${ui.selectedPath}#${ui.selectedSong}` : ''
  if (key === ui.pianorollKey) return
  if (pianorollTimer) clearTimeout(pianorollTimer)
  pianorollTimer = setTimeout(() => {
    pianorollTimer = null
    if (ui.busy) {
      // 再生中は 100ms 後にもう一度試す
      updatePianoRoll()
      return
    }
    const currentKey =
      ui.selectedPath && ui.selectedSong != null ? `${ui.selectedPath}#${ui.selectedSong}` : ''
    if (currentKey === ui.pianorollKey) return
    updatePianoRollNow()
  }, ui.busy ? 100 : 0)
}

function updatePianoRollNow() {
  const small = $('pianoroll')
  if (!small) return
  const key = ui.selectedPath && ui.selectedSong != null ? `${ui.selectedPath}#${ui.selectedSong}` : ''
  if (key === ui.pianorollKey) return
  // 曲が変わったらホバープレビューは破棄する（元に戻す必要はない）
  if (hoverPreview.key) cancelHoverPreview()
  ui.pianorollKey = key
  for (const id of ['pianoroll-expand', 'pianoroll-zoom-out', 'pianoroll-zoom-in']) {
    const button = $(id)
    if (button) button.disabled = !key
  }
  const info = $('pianoroll-info')
  const dialog = $('pianoroll-popup')
  const largeOpen = !!(dialog && dialog.open)

  // 小さなロールを読み直す（前の描画を消してから新しい SVG を待つ）
  ui.pianoRollKeys.small = ''
  clearPianoRollDisplay('small')
  clearPianoRollBlob('small')

  if (!key) {
    small.removeAttribute('src')
    info.textContent = '曲を選択してください'
    // 拡大ロールもクリアする
    ui.pianoRollKeys.large = ''
    clearPianoRollDisplay('large')
    clearPianoRollBlob('large')
    const large = $('pianoroll-large')
    if (large) large.removeAttribute('src')
    return
  }

  const infoText = `${ui.nsf && ui.nsf.title ? `${ui.nsf.title} - ` : ''}Song ${ui.selectedSong}（先頭 ${PIANOROLL_SECONDS} 秒）`
  info.textContent = infoText
  const src = pianoRollUrl()
  whenMidiVisualizerDefined(() => {
    if (ui.pianorollKey !== key) return
    ui.pianoRollKeys.small = key
    loadPianoRollSource('small', key, src, infoText)
    // 拡大ポップアップが開いていれば、大きなロールも同じ曲に更新する
    if (largeOpen) setupLargePianoRollSrc(key, src, infoText)
  })
}

/** 拡大ポップアップ用のロールに src を設定する（曲が変わったとき・ポップアップを開いたとき） */
function setupLargePianoRollSrc(key, src, infoText) {
  const large = $('pianoroll-large')
  if (!large) return
  const largeInfo = $('pianoroll-large-info')
  if (largeInfo) largeInfo.textContent = infoText
  ui.pianoRollKeys.large = ''
  clearPianoRollDisplay('large')
  clearPianoRollBlob('large')
  whenMidiVisualizerDefined(() => {
    if (ui.pianorollKey !== key) return
    ui.pianoRollKeys.large = key
    loadPianoRollSource('large', key, src, infoText)
  })
}

/** ピアノロールを拡大ポップアップで開く */
function openPianoRollPopup() {
  const dialog = $('pianoroll-popup')
  if (!dialog || !ui.pianorollKey) return
  const infoText = $('pianoroll-info') ? $('pianoroll-info').textContent : ''
  if (ui.pianoRollKeys.large !== ui.pianorollKey) {
    setupLargePianoRollSrc(ui.pianorollKey, pianoRollUrl(), infoText)
  }
  const largeInfo = $('pianoroll-large-info')
  if (largeInfo) largeInfo.textContent = infoText
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  // ダイアログが開いた後の実寸で、拡大ロールの高さ（音域 + 上下 3 鍵・最大 400px）を確認する
  requestAnimationFrame(refreshLargeRollConfig)
  updatePlayButton()
}

function closePianoRollPopup() {
  const dialog = $('pianoroll-popup')
  if (!dialog) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

// ---- ピアノロールの再生追従・ベロシティ明度・ペダル帯 ----

/** 描画済みの <midi-visualizer> の SVG に、ベロシティ色・カーソル・ペダル帯・クリックシークを付ける */
function trySetupPianoRoll(name) {
  const role = PIANOROLL_ROLES[name]
  const key = ui.pianoRollKeys[name]
  const element = $(role.visualizer)
  if (!element || !key) return
  const ns = element.noteSequence
  if (!ns || !Array.isArray(ns.notes) || !ns.notes.length) return

  // 縦型（落下式）ロール用のデータも同じ noteSequence から構築しておく（SVG が無くても可）
  const vertical = ui.verticalRolls[name]
  if (!vertical || vertical.key !== key || vertical.ns !== ns) {
    setupVerticalRollData(name)
  }

  const wrapper = element.querySelector('.piano-roll-visualizer')
  const svg = wrapper ? wrapper.querySelector('svg') : null
  if (!svg) return
  const rects = svg.querySelectorAll('rect[data-index]')
  if (!rects.length) return

  const width = Math.max(1, Math.round(parseFloat(svg.style.width) || svg.getBoundingClientRect().width || 1))
  const height = Math.max(1, Math.round(parseFloat(svg.style.height) || svg.getBoundingClientRect().height || 1))
  const totalTime = Math.max(0.001, Number(ns.totalTime) || 1)
  const pxPerSec = width / totalTime

  // 音符バーの色をチャンネル色 × ベロシティの明度に置き換える
  // NoteSequence の instrument 番号は音符のある MIDI トラックの順番（= X-Midi-Channels の添字）
  const channels = ui.pianoRollChannels[name] || []
  const notes = []
  for (const rect of rects) {
    const note = ns.notes[Number(rect.getAttribute('data-index'))]
    if (!note) continue
    const instrument = Number.isInteger(note.instrument) ? note.instrument : 0
    const chId = channels[instrument] || ''
    const style = pianorollStyleForChannel(chId, instrument)
    const baseFill = pianorollVelocityFill(note.velocity, style)
    rect.setAttribute('fill', baseFill)
    notes.push({
      el: rect,
      start: Number(note.startTime) || 0,
      end: Number(note.endTime) || 0,
      baseFill,
      channel: chId,
      active: false,
    })
  }

  // 現在位置カーソル（SVG 内の縦線）
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const cursor = document.createElementNS(SVG_NS, 'line')
  cursor.setAttribute('class', 'pianoroll-cursor')
  cursor.setAttribute('y1', '0')
  cursor.setAttribute('y2', String(height))
  cursor.setAttribute('stroke', PIANOROLL_CURSOR_COLOR)
  cursor.setAttribute('stroke-width', '1.5')
  cursor.setAttribute('pointer-events', 'none')
  cursor.style.display = 'none'
  svg.appendChild(cursor)

  // 薄いグリッド線: 横 = キー（半音）の高さごとに極薄く、縦 = 小節の切れ目に薄く
  const grid = document.createElementNS(SVG_NS, 'g')
  grid.setAttribute('class', 'pianoroll-grid')
  grid.setAttribute('pointer-events', 'none')
  grid.setAttribute('aria-hidden', 'true')
  const noteHeight = Number(PIANOROLL_ROLES[name].config.noteHeight) || 3
  const rows = Math.max(1, Math.round(height / noteHeight))
  for (let k = 0; k <= rows; k += 1) {
    const y = k === rows ? height - 0.5 : k * noteHeight + 0.5
    const line = document.createElementNS(SVG_NS, 'line')
    line.setAttribute('x1', '0')
    line.setAttribute('x2', String(width))
    line.setAttribute('y1', String(y))
    line.setAttribute('y2', String(y))
    line.setAttribute('stroke', 'rgba(255, 255, 255, 0.045)')
    line.setAttribute('stroke-width', '1')
    line.setAttribute('shape-rendering', 'crispEdges')
    grid.appendChild(line)
  }
  const tempo = ns.tempos && ns.tempos[0] && Number(ns.tempos[0].qpm) > 0 ? Number(ns.tempos[0].qpm) : 120
  const timeSig = ns.timeSignatures && ns.timeSignatures[0] ? ns.timeSignatures[0] : null
  const numerator = timeSig && Number(timeSig.numerator) > 0 ? Number(timeSig.numerator) : 4
  const denominator = timeSig && Number(timeSig.denominator) > 0 ? Number(timeSig.denominator) : 4
  const barSeconds = numerator * (60 / tempo) * (4 / denominator)
  const barPx = barSeconds * pxPerSec
  if (barPx > 0.5) {
    // 極端に縮小して線が密集するときは複数小節ごとに間引く
    const barStep = barPx < 4 ? Math.ceil(4 / barPx) : 1
    for (let k = 0; ; k += 1) {
      const x = Math.round(k * barPx * barStep) + 0.5
      if (x >= width) break
      const line = document.createElementNS(SVG_NS, 'line')
      line.setAttribute('x1', String(x))
      line.setAttribute('x2', String(x))
      line.setAttribute('y1', '0')
      line.setAttribute('y2', String(height))
      line.setAttribute('stroke', 'rgba(230, 192, 122, 0.16)')
      line.setAttribute('stroke-width', '1')
      line.setAttribute('shape-rendering', 'crispEdges')
      grid.appendChild(line)
    }
  }
  // 音符の背面に置く（音符バーやカーソルを邪魔しない）
  svg.insertBefore(grid, svg.firstChild)

  // サスティンペダル（CC64）の区間を下の帯に描く
  const pedalTrack = $(role.pedalTrack)
  const pedalViewport = $(role.pedalViewport)
  const pedals = []
  let pedalCursor = null
  if (pedalTrack) {
    pedalTrack.innerHTML = ''
    pedalTrack.style.width = `${width}px`
    const cc64 = (ns.controlChanges || [])
      .filter((c) => c.controlNumber === 64)
      // 同じ時刻ではオフ（< 64）を先に処理する（踏み直しの区間が接している場合に備える）
      .sort((a, b) => a.time - b.time || (ccValue(a) >= 64 ? 1 : 0) - (ccValue(b) >= 64 ? 1 : 0))
    let down = null
    const spans = []
    for (const ev of cc64) {
      if (ccValue(ev) >= 64) {
        if (down == null) down = ev.time
      } else if (down != null) {
        if (ev.time > down) spans.push([down, ev.time])
        down = null
      }
    }
    if (down != null) spans.push([down, Math.max(totalTime, down)])
    for (const [start, end] of spans) {
      const left = Math.max(0, Math.min(width, start * pxPerSec))
      const right = Math.max(0, Math.min(width, end * pxPerSec))
      if (right - left < 1) continue
      const div = document.createElement('div')
      div.className = 'pianoroll-pedal-span'
      div.style.left = `${left}px`
      div.style.width = `${right - left}px`
      pedalTrack.appendChild(div)
      pedals.push({ el: div, start, end, active: false })
    }
    pedalCursor = document.createElement('div')
    pedalCursor.className = 'pianoroll-pedal-cursor'
    pedalCursor.style.display = 'none'
    pedalTrack.appendChild(pedalCursor)
  }

  ui.pianoRolls[name] = {
    name,
    key,
    title: selectedRollTitle(),
    wrapper,
    svg,
    cursor,
    notes,
    pedals,
    pedalCursor,
    pedalViewport,
    pxPerSec,
    width,
    duration: totalTime,
    lastPos: null,
    lastActivePos: null,
  }

  // ホイール上下で横方向に拡大縮小（上 = 拡大、下 = 縮小）。ページのスクロールは止める
  if (!wrapper.dataset.zoomBound) {
    wrapper.dataset.zoomBound = '1'
    wrapper.addEventListener('wheel', (e) => {
      if (e.deltaY === 0) return
      e.preventDefault()
      zoomPianoRollBy(name, e.deltaY < 0 ? PIANOROLL_WHEEL_ZOOM_STEP : 1 / PIANOROLL_WHEEL_ZOOM_STEP)
    }, { passive: false })
  }

  // クリックでシーク（ピアノロール上・ペダル帯の任意の位置 → その時間から再生）
  svg.addEventListener('click', (e) => {
    const roll = ui.pianoRolls[name]
    if (!roll || roll.svg !== svg) return
    const rect = svg.getBoundingClientRect()
    const x = Math.max(0, Math.min(roll.width, e.clientX - rect.left))
    seekFromPianoRoll(roll, x / roll.pxPerSec)
  })
  if (pedalViewport) {
    pedalViewport.onclick = (e) => {
      const roll = ui.pianoRolls[name]
      if (!roll || roll.pedalViewport !== pedalViewport) return
      const rect = pedalViewport.getBoundingClientRect()
      const x = Math.max(0, Math.min(roll.width, e.clientX - rect.left + pedalViewport.scrollLeft))
      seekFromPianoRoll(roll, x / roll.pxPerSec)
    }
  }
}

/** ピアノロールのクリック位置（秒）へシークして再生する */
async function seekFromPianoRoll(roll, seconds) {
  const clock = ui.playClock
  if (!(clock && roll.title && clock.title === roll.title)) {
    showMessage('再生中の曲のピアノロールをクリックすると、その位置から再生します。', true)
    return
  }
  const target = Math.max(0, Math.min(roll.duration, seconds))
  // サーバー応答を待たずにカーソルをクリック位置へ合わせる
  ui.playClock = { ...clock, position: target, playing: true, at: performance.now() }
  const st = await control('seek', target)
  if (st && st.player && !st.player.playing) await control('play')
}

/** 1 ロール分の更新（再生位置カーソル・アクティブ音符・自動スクロール・ペダル帯） */
function updatePianoRollOne(name, now) {
  const key = ui.pianoRollKeys[name]
  if (!key) return
  // 縦型（落下式）表示は Canvas に描く
  if (pianoRollMode() === 'vertical') {
    updateVerticalPianoRoll(name, now)
    return
  }
  const existing = ui.pianoRolls[name]
  if (!existing || existing.key !== key || !existing.svg.isConnected) trySetupPianoRoll(name)
  const roll = ui.pianoRolls[name]
  if (!roll) return

  // ペダル帯の横スクロールをピアノロールに同期
  if (roll.pedalViewport) {
    const sl = roll.wrapper.scrollLeft
    if (roll.pedalViewport.scrollLeft !== sl) roll.pedalViewport.scrollLeft = sl
  }

  const clock = ui.playClock
  const followed = !!(clock && roll.title && clock.title === roll.title)
  let pos = null
  if (followed) {
    pos = clock.position + (clock.playing ? Math.max(0, (now - clock.at) / 1000) : 0)
    pos = Math.max(0, Math.min(roll.duration, pos))
  }
  // ホバープレビュー中は再生位置カーソル（白い縦バー）とペダルカーソルを出さない
  if (name === 'small' && hoverPreview.key) pos = null

  // アクティブな音符・ペダル区間の色（前回から変わったものだけ）
  if (roll.lastActivePos !== pos) {
    roll.lastActivePos = pos
    for (const item of roll.notes) {
      const active = pos != null && pos >= item.start && pos < item.end
      if (active !== item.active) {
        item.active = active
        item.el.setAttribute('fill', active ? PIANOROLL_ACTIVE_FILL : item.baseFill)
      }
    }
    for (const pedal of roll.pedals) {
      const active = pos != null && pos >= pedal.start && pos < pedal.end
      if (active !== pedal.active) {
        pedal.active = active
        pedal.el.classList.toggle('active', active)
      }
    }
  }

  // カーソル
  if (pos == null) {
    if (roll.cursor.style.display !== 'none') roll.cursor.style.display = 'none'
    if (roll.pedalCursor && roll.pedalCursor.style.display !== 'none') {
      roll.pedalCursor.style.display = 'none'
    }
    return
  }
  const x = Math.max(0, Math.min(roll.width, pos * roll.pxPerSec))
  roll.cursor.style.display = ''
  roll.cursor.setAttribute('x1', String(x))
  roll.cursor.setAttribute('x2', String(x))
  if (roll.pedalCursor) {
    roll.pedalCursor.style.display = ''
    roll.pedalCursor.style.left = `${x}px`
  }

  // 再生中は現在位置が左から約 30% に来るように自動スクロール（シーク時も移動）
  const jump = roll.lastPos == null ? Infinity : Math.abs(pos - roll.lastPos)
  if (clock.playing || jump > 1.5) {
    const maxScroll = Math.max(0, roll.wrapper.scrollWidth - roll.wrapper.clientWidth)
    const target = Math.max(0, Math.min(maxScroll, x - roll.wrapper.clientWidth * 0.3))
    const diff = target - roll.wrapper.scrollLeft
    if (Math.abs(diff) > 1) roll.wrapper.scrollLeft += diff * 0.18
  }
  roll.lastPos = pos
}

function updatePianoRollPlayhead(now) {
  updatePianoRollOne('small', now)
  const dialog = $('pianoroll-popup')
  if (dialog && dialog.open) updatePianoRollOne('large', now)
}

function pianoRollFrame(now) {
  updatePianoRollPlayhead(now)
  requestAnimationFrame(pianoRollFrame)
}

// ---------------------------------------------------------------------------
// 縦型（落下式）ピアノロールと 横型との切り替え
//   上から下へノートが流れ、一番下の鍵盤の上端（判定ライン）にノートの下端が
//   届いた瞬間が発音タイミング。押鍵中は判定ラインで音符が縮み、鍵盤が光る。
//   描画データは横型と同じ <midi-visualizer> の noteSequence から作る。
// ---------------------------------------------------------------------------
const ROLL_MODE_STORAGE_KEY = 'nsf2openpiano.rollMode'
/** 白鍵の音名（0 = C からの半音番号） */
const WHITE_KEY_PITCH_CLASSES = new Set([0, 2, 4, 5, 7, 9, 11])
const VERTICAL_ROLL_MIN_KEYS = 25
const VERTICAL_ROLL_MIN_PITCH = 21 // A0
const VERTICAL_ROLL_MAX_PITCH = 108 // C8
const VERTICAL_ROLL_ACTIVE_FILL = 'hsl(48, 100%, 84%)'

function pianoRollMode() {
  return ui.rollMode === 'horizontal' ? 'horizontal' : 'vertical'
}

function loadRollMode() {
  try {
    const saved = localStorage.getItem(ROLL_MODE_STORAGE_KEY)
    if (saved === 'vertical' || saved === 'horizontal') return saved
  } catch {
    // 読めなくても既定（縦型）のまま
  }
  return 'vertical'
}

function syncRollModeUi() {
  const mode = pianoRollMode()
  const vertical = mode === 'vertical'
  const panel = document.querySelector('.roll-panel')
  if (panel) panel.dataset.mode = mode
  const dialog = $('pianoroll-popup')
  if (dialog) dialog.dataset.mode = mode
  for (const [id, value] of [
    ['roll-mode-vertical', 'vertical'],
    ['roll-mode-horizontal', 'horizontal'],
    ['pianoroll-popup-mode-vertical', 'vertical'],
    ['pianoroll-popup-mode-horizontal', 'horizontal'],
  ]) {
    const btn = $(id)
    if (!btn) continue
    const active = value === mode
    btn.classList.toggle('active', active)
    btn.setAttribute('aria-selected', String(active))
  }
  const zoomInTitle = vertical
    ? '上から下への流れを拡大（ピアノロール上でホイール上）'
    : '横方向に拡大（ピアノロール上でホイール上）'
  const zoomOutTitle = vertical
    ? '上から下への流れを縮小（ピアノロール上でホイール下）'
    : '横方向に縮小（ピアノロール上でホイール下）'
  for (const id of ['pianoroll-zoom-in', 'pianoroll-large-zoom-in']) {
    const btn = $(id)
    if (!btn) continue
    btn.title = zoomInTitle
    btn.setAttribute('aria-label', vertical ? 'ピアノロールの時間方向を拡大' : 'ピアノロールを横方向に拡大')
  }
  for (const id of ['pianoroll-zoom-out', 'pianoroll-large-zoom-out']) {
    const btn = $(id)
    if (!btn) continue
    btn.title = zoomOutTitle
    btn.setAttribute('aria-label', vertical ? 'ピアノロールの時間方向を縮小' : 'ピアノロールを横方向に縮小')
  }
}

function setRollMode(mode, { save = true } = {}) {
  const next = mode === 'horizontal' ? 'horizontal' : 'vertical'
  const changed = next !== ui.rollMode
  ui.rollMode = next
  if (save) {
    try {
      localStorage.setItem(ROLL_MODE_STORAGE_KEY, next)
    } catch {
      // 保存できなくても動作は続ける
    }
  }
  syncRollModeUi()
  if (!changed) return
  if (next === 'horizontal') {
    // 横型に戻すときは、現在のズーム値で横型 visualizer を再描画させる
    for (const name of ['small', 'large']) {
      const element = $(PIANOROLL_ROLES[name].visualizer)
      if (!element || !ui.pianoRollKeys[name]) continue
      ui.pianoRolls[name] = null
      element.config = pianorollConfig(name)
    }
  } else {
    // 縦型へ: 横型のデータがあれば noteSequence から即座に構築できる
    for (const name of ['small', 'large']) {
      if (ui.pianoRollKeys[name] && !ui.verticalRolls[name]) setupVerticalRollData(name)
    }
  }
}

/** noteSequence から縦型ロールの描画データを作る（曲・プレビューで共用） */
function buildVerticalRollData(ns, channels, title) {
  if (!ns || !Array.isArray(ns.notes) || !ns.notes.length) return null
  const list = []
  let minPitch = Infinity
  let maxPitch = -Infinity
  for (const note of ns.notes) {
    const pitch = Math.round(Number(note.pitch))
    if (!Number.isFinite(pitch)) continue
    const start = Math.max(0, Number(note.startTime) || 0)
    const end = Math.max(start, Number(note.endTime) || start)
    const instrument = Number.isInteger(note.instrument) ? note.instrument : 0
    const chId = (channels && channels[instrument]) || ''
    const style = pianorollStyleForChannel(chId, instrument)
    list.push({
      start,
      end,
      pitch,
      channel: chId,
      fill: pianorollVelocityFill(note.velocity, style),
    })
    if (pitch < minPitch) minPitch = pitch
    if (pitch > maxPitch) maxPitch = pitch
  }
  if (!list.length) return null
  list.sort((a, b) => a.start - b.start || a.pitch - b.pitch)

  // 鍵盤の音域: 曲の音域 + 上下 2 鍵の余白、最低 2 オクターブ（25 鍵）は見せる
  let viewMin = minPitch - 2
  let viewMax = maxPitch + 2
  if (viewMax - viewMin + 1 < VERTICAL_ROLL_MIN_KEYS) {
    const extra = VERTICAL_ROLL_MIN_KEYS - (viewMax - viewMin + 1)
    viewMin -= Math.floor(extra / 2)
    viewMax += Math.ceil(extra / 2)
  }
  if (viewMin < VERTICAL_ROLL_MIN_PITCH) {
    viewMax += VERTICAL_ROLL_MIN_PITCH - viewMin
    viewMin = VERTICAL_ROLL_MIN_PITCH
  }
  if (viewMax > VERTICAL_ROLL_MAX_PITCH) {
    viewMin -= viewMax - VERTICAL_ROLL_MAX_PITCH
    viewMax = VERTICAL_ROLL_MAX_PITCH
  }
  viewMin = Math.max(VERTICAL_ROLL_MIN_PITCH, viewMin)

  // 白鍵・黒鍵のレイアウト（鍵盤の描画と音符の x 位置に使う）
  const keyByPitch = new Map()
  let whiteCount = 0
  for (let p = viewMin; p <= viewMax; p += 1) {
    const pc = ((p % 12) + 12) % 12
    const black = !WHITE_KEY_PITCH_CLASSES.has(pc)
    if (black) {
      // 黒鍵は直前の白鍵と次の白鍵の境界にまたがる（whiteCount = 直前の白鍵の次のインデックス）
      keyByPitch.set(p, { black: true, whiteIndex: whiteCount })
    } else {
      keyByPitch.set(p, { black: false, whiteIndex: whiteCount })
      whiteCount += 1
    }
  }

  // サスティンペダル（CC64）
  const pedals = []
  const cc64 = (ns.controlChanges || [])
    .filter((c) => c.controlNumber === 64)
    .sort((a, b) => a.time - b.time || (ccValue(a) >= 64 ? 1 : 0) - (ccValue(b) >= 64 ? 1 : 0))
  let pedalDownAt = null
  for (const ev of cc64) {
    if (ccValue(ev) >= 64) {
      if (pedalDownAt == null) pedalDownAt = Number(ev.time) || 0
    } else if (pedalDownAt != null) {
      const end = Number(ev.time) || 0
      if (end > pedalDownAt) pedals.push({ start: pedalDownAt, end })
      pedalDownAt = null
    }
  }
  const totalTime = Math.max(0.001, Number(ns.totalTime) || 1)
  if (pedalDownAt != null) {
    pedals.push({ start: pedalDownAt, end: Math.max(totalTime, pedalDownAt) })
  }

  // 小節・拍の長さ（テンポと拍子から。無ければ 120BPM・4/4）
  const tempo = ns.tempos && ns.tempos[0] && Number(ns.tempos[0].qpm) > 0 ? Number(ns.tempos[0].qpm) : 120
  const ts = ns.timeSignatures && ns.timeSignatures[0] ? ns.timeSignatures[0] : null
  const beatsPerBar = ts && Number(ts.numerator) > 0 ? Number(ts.numerator) : 4
  const denominator = ts && Number(ts.denominator) > 0 ? Number(ts.denominator) : 4
  const barSeconds = Math.max(0.1, beatsPerBar * (60 / tempo) * (4 / denominator))

  return {
    title: title || '',
    notes: list,
    pedals,
    totalTime,
    viewMin,
    viewMax,
    keyByPitch,
    whiteCount,
    beatsPerBar,
    barSeconds,
  }
}

/** 縦型ロールのデータを <midi-visualizer> の noteSequence から構築する */
function setupVerticalRollData(name) {
  const role = PIANOROLL_ROLES[name]
  const key = ui.pianoRollKeys[name]
  const element = $(role.visualizer)
  if (!element || !key) return
  const ns = element.noteSequence
  const data = buildVerticalRollData(ns, ui.pianoRollChannels[name] || [], selectedRollTitle())
  if (!data) return
  // ns を保持して、曲切り替えで noteSequence が差し替わったら作り直せるようにする
  ui.verticalRolls[name] = { ...data, key, name, ns }
}

/** ホバープレビュー用の縦型データを、プレビューの noteSequence から構築する（描画完了を待つ） */
function setupVerticalPreviewWhenReady(channels, token, tries = 60) {
  if (token !== hoverPreview.token) return
  const element = $('pianoroll-preview')
  const ns = element && element.noteSequence
  if (ns && Array.isArray(ns.notes) && ns.notes.length) {
    const data = buildVerticalRollData(ns, channels, '')
    if (data && token === hoverPreview.token) ui.verticalPreview = data
    return
  }
  if (tries > 0) {
    setTimeout(() => setupVerticalPreviewWhenReady(channels, token, tries - 1), 50)
  }
}

/** 縦型ロール 1 つ分の毎フレーム更新（再生位置に合わせて Canvas に描く） */
function updateVerticalPianoRoll(name, now) {
  const key = ui.pianoRollKeys[name]
  if (!key) return
  // ホバープレビュー中はプレビュー曲を先頭位置で表示する
  if (name === 'small' && ui.verticalPreview) {
    drawVerticalPianoRoll($('pianoroll-vertical'), ui.verticalPreview, 0, ui.pianoRollZoom.small)
    return
  }
  const element = $(PIANOROLL_ROLES[name].visualizer)
  let roll = ui.verticalRolls[name]
  if (!roll || roll.key !== key || (element && roll.ns !== element.noteSequence)) {
    setupVerticalRollData(name)
    roll = ui.verticalRolls[name]
  }
  if (!roll) return
  const clock = ui.playClock
  const followed = !!(clock && roll.title && clock.title === roll.title)
  let pos = 0
  if (followed) {
    pos = (Number(clock.position) || 0) + (clock.playing ? Math.max(0, (now - clock.at) / 1000) : 0)
    pos = Math.max(0, Math.min(roll.totalTime, pos))
  }
  const canvas = $(name === 'small' ? 'pianoroll-vertical' : 'pianoroll-large-vertical')
  drawVerticalPianoRoll(canvas, roll, pos, ui.pianoRollZoom[name])
}

/**
 * 縦型（落下式）ピアノロールを Canvas に描く。
 * pos が現在の再生位置（秒）。ノートの下端が判定ライン（鍵盤の上端）に届いた瞬間が発音タイミング。
 */
function drawVerticalPianoRoll(canvas, roll, pos, pxPerSec) {
  if (!canvas || !roll) return
  const rect = canvas.getBoundingClientRect()
  const cssW = Math.floor(rect.width)
  const cssH = Math.floor(rect.height)
  if (cssW < 24 || cssH < 24) return

  const dpr = Math.min(2, window.devicePixelRatio || 1)
  const bw = Math.round(cssW * dpr)
  const bh = Math.round(cssH * dpr)
  if (canvas.width !== bw || canvas.height !== bh) {
    canvas.width = bw
    canvas.height = bh
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  const kbH = Math.max(26, Math.min(54, Math.round(cssH * 0.17)))
  const lineY = cssH - kbH
  const whiteW = cssW / Math.max(1, roll.whiteCount)
  const blackW = whiteW * 0.62
  const speed = Math.max(2, Number(pxPerSec) || 20)

  // 背景
  ctx.fillStyle = '#0b0907'
  ctx.fillRect(0, 0, cssW, cssH)

  // 白鍵の列ごとの薄い縞と、C（ド）の位置の縦線
  let band = 0
  for (const [pitch, key] of roll.keyByPitch) {
    if (key.black) continue
    band += 1
    if (band % 2 === 0) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.018)'
      ctx.fillRect(key.whiteIndex * whiteW, 0, whiteW, lineY)
    }
    if (pitch % 12 === 0) {
      const x = Math.round((key.whiteIndex + 0.5) * whiteW) + 0.5
      ctx.strokeStyle = 'rgba(230, 192, 122, 0.11)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, lineY)
      ctx.stroke()
    }
  }

  // 拍線・小節線（現在位置から未来方向へ）
  const topTime = pos + lineY / speed
  const beat = roll.barSeconds / Math.max(1, roll.beatsPerBar)
  if (beat * speed >= 9) {
    const firstBeat = Math.floor(Math.max(0, pos) / beat)
    for (let i = firstBeat; ; i += 1) {
      const t = i * beat
      const y = lineY - (t - pos) * speed
      if (y < -2) break
      if (i % Math.max(1, roll.beatsPerBar) === 0) continue
      ctx.strokeStyle = 'rgba(230, 192, 122, 0.07)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(0, Math.round(y) + 0.5)
      ctx.lineTo(cssW, Math.round(y) + 0.5)
      ctx.stroke()
    }
  }
  const firstBar = Math.floor(Math.max(0, pos) / roll.barSeconds)
  for (let i = firstBar; ; i += 1) {
    const t = i * roll.barSeconds
    const y = lineY - (t - pos) * speed
    if (y < -2) break
    ctx.strokeStyle = 'rgba(230, 192, 122, 0.2)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, Math.round(y) + 0.5)
    ctx.lineTo(cssW, Math.round(y) + 0.5)
    ctx.stroke()
  }

  // 音符（判定ラインより上だけにクリップ。下端が発音タイミング）
  const activePitches = new Set()
  const visibleUntil = topTime + 0.3
  ctx.save()
  ctx.beginPath()
  ctx.rect(0, 0, cssW, lineY)
  ctx.clip()
  for (const note of roll.notes) {
    if (note.start > visibleUntil) break
    if (note.end < pos - 0.02) continue
    const active = note.start <= pos && pos < note.end
    if (active) activePitches.add(note.pitch)
    const key = roll.keyByPitch.get(note.pitch)
    if (!key) continue
    const yBottom = lineY - (note.start - pos) * speed
    const yTop = lineY - (note.end - pos) * speed
    const bottom = Math.min(lineY, yBottom)
    const top = Math.min(bottom - 2, yTop)
    const h = bottom - top
    if (h < 1) continue
    let left
    let width
    if (key.black) {
      width = Math.max(2, blackW * 0.94)
      left = key.whiteIndex * whiteW - width / 2
    } else {
      width = Math.max(2, whiteW * 0.72)
      left = (key.whiteIndex + 0.5) * whiteW - width / 2
    }
    const r = Math.max(1.5, Math.min(3.5, width * 0.25))
    ctx.fillStyle = active ? VERTICAL_ROLL_ACTIVE_FILL : note.fill
    ctx.beginPath()
    if (typeof ctx.roundRect === 'function') ctx.roundRect(left, top, width, h, r)
    else ctx.rect(left, top, width, h)
    ctx.fill()
    ctx.strokeStyle = active ? 'rgba(255, 255, 255, 0.55)' : 'rgba(0, 0, 0, 0.4)'
    ctx.lineWidth = 1
    ctx.stroke()
  }
  ctx.restore()

  // 鍵盤（白鍵 → 黒鍵の順に重ねる）
  ctx.fillStyle = '#15120e'
  ctx.fillRect(0, lineY, cssW, kbH)
  for (const [pitch, key] of roll.keyByPitch) {
    if (key.black) continue
    const x = key.whiteIndex * whiteW
    const pressed = activePitches.has(pitch)
    ctx.fillStyle = pressed ? '#ffd991' : '#e8dfcd'
    ctx.fillRect(x, lineY, whiteW, kbH)
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(x + 0.5, lineY + 0.5, Math.max(1, whiteW - 1), kbH - 1)
    if (pressed) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.35)'
      ctx.fillRect(x + 1, lineY + 1, Math.max(1, whiteW - 2), Math.max(2, kbH * 0.22))
    }
  }
  const blackH = Math.round(kbH * 0.62)
  for (const [pitch, key] of roll.keyByPitch) {
    if (!key.black) continue
    const x = key.whiteIndex * whiteW - blackW / 2
    const pressed = activePitches.has(pitch)
    ctx.fillStyle = pressed ? '#e6c07a' : '#1b1612'
    ctx.fillRect(x, lineY, blackW, blackH)
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.65)'
    ctx.lineWidth = 1
    ctx.strokeRect(x + 0.5, lineY + 0.5, Math.max(1, blackW - 1), blackH - 1)
    if (pressed) {
      ctx.fillStyle = 'rgba(255, 255, 255, 0.4)'
      ctx.fillRect(x + 1, lineY + 1, Math.max(1, blackW - 2), Math.max(2, blackH * 0.25))
    }
  }
  // C の音名ラベル（白鍵の幅があるときだけ）
  if (whiteW >= 12) {
    ctx.font = `600 ${Math.max(8, Math.min(11, Math.round(whiteW * 0.72)))}px "Segoe UI", "Yu Gothic UI", sans-serif`
    ctx.textAlign = 'center'
    ctx.textBaseline = 'bottom'
    for (const [pitch, key] of roll.keyByPitch) {
      if (key.black || pitch % 12 !== 0) continue
      const x = (key.whiteIndex + 0.5) * whiteW
      ctx.fillStyle = 'rgba(70, 55, 38, 0.82)'
      ctx.fillText(`C${Math.floor(pitch / 12) - 1}`, x, lineY + kbH - 4)
    }
  }

  // 判定ライン（一番下の鍵盤の上端。ここにノートの下端が届いた瞬間が発音タイミング）
  const hitFlash =
    activePitches.size > 0 ? 'rgba(255, 217, 145, 0.22)' : 'rgba(255, 217, 145, 0.12)'
  ctx.fillStyle = hitFlash
  ctx.fillRect(0, lineY - 4, cssW, 4)
  ctx.strokeStyle = 'rgba(255, 217, 145, 0.95)'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(0, lineY)
  ctx.lineTo(cssW, lineY)
  ctx.stroke()

  // サスティンペダル状態（判定ライン右下の小さなインジケーター）
  const pedalDown = roll.pedals.some((p) => pos >= p.start && pos < p.end)
  const indW = 26
  const indH = 4
  const indX = cssW - indW - 6
  const indY = lineY - 10
  ctx.fillStyle = 'rgba(0, 0, 0, 0.55)'
  ctx.fillRect(indX - 2, indY - 2, indW + 4, indH + 4)
  ctx.fillStyle = pedalDown ? '#ffd991' : 'rgba(255, 255, 255, 0.16)'
  ctx.fillRect(indX, indY, indW, indH)
}

function bindRollMode() {
  for (const [id, mode] of [
    ['roll-mode-vertical', 'vertical'],
    ['roll-mode-horizontal', 'horizontal'],
    ['pianoroll-popup-mode-vertical', 'vertical'],
    ['pianoroll-popup-mode-horizontal', 'horizontal'],
  ]) {
    const btn = $(id)
    if (btn) btn.addEventListener('click', () => setRollMode(mode))
  }
  // 縦型キャンバスのホイールズームとクリックシーク
  for (const [id, name] of [
    ['pianoroll-vertical', 'small'],
    ['pianoroll-large-vertical', 'large'],
  ]) {
    const canvas = $(id)
    if (!canvas) continue
    canvas.addEventListener(
      'wheel',
      (e) => {
        if (pianoRollMode() !== 'vertical') return
        if (e.deltaY === 0) return
        e.preventDefault()
        zoomPianoRollBy(name, e.deltaY < 0 ? PIANOROLL_WHEEL_ZOOM_STEP : 1 / PIANOROLL_WHEEL_ZOOM_STEP)
      },
      { passive: false },
    )
    canvas.addEventListener('click', (e) => {
      if (pianoRollMode() !== 'vertical') return
      const roll = name === 'small' ? (ui.verticalPreview || ui.verticalRolls.small) : ui.verticalRolls.large
      if (!roll || (name === 'small' && ui.verticalPreview)) return
      const rect = canvas.getBoundingClientRect()
      const kbH = Math.max(26, Math.min(54, Math.round(rect.height * 0.17)))
      const lineY = rect.height - kbH
      const y = e.clientY - rect.top
      if (y >= lineY || y < 0) return
      const pxPerSec = Math.max(2, Number(ui.pianoRollZoom[name]) || 20)
      const clock = ui.playClock
      const cur =
        clock && roll.title && clock.title === roll.title
          ? Math.max(
              0,
              (Number(clock.position) || 0) +
                (clock.playing ? Math.max(0, performance.now() - clock.at) / 1000 : 0),
            )
          : 0
      const target = Math.max(0, Math.min(roll.totalTime, cur + (lineY - y) / pxPerSec))
      seekFromPianoRoll({ title: roll.title, duration: roll.totalTime }, target)
    })
  }
  // 前回の表示方向を復元（未保存なら縦型＝落下式）
  setRollMode(loadRollMode(), { save: false })
}

/** 選択中の曲の OpenPiano でのタイトル（再生される譜面の title と同じ形式）。未選択なら null */
function selectedPlayTitle() {
  return ui.nsf && ui.selectedSong != null ? `${ui.nsf.title} - Song ${ui.selectedSong}` : null
}

const PLAY_ICON_PATH = 'M4 2.5v11L13.5 8z'
const PAUSE_ICON_PATH = 'M4 2.5h3v11H4zM9 2.5h3v11H9z'

/** 再生／一時停止ボタンのアイコンを切り替える（1 つの SVG のパスを差し替える） */
function setPlayIcon(btn, playing) {
  const path = btn && btn.querySelector('.pr-icon-path')
  if (path) path.setAttribute('d', playing ? PAUSE_ICON_PATH : PLAY_ICON_PATH)
}

// ---- 原曲（NSF の音）の再生 ----
// サーバーが NSF エミュレータで WAV を作って返す（/api/audio）。外部のプレイヤーは不要。
const originalAudio = { active: false, key: '' }
let originalSyncing = false
let originalResyncTimers = []

/** 再生開始直後は currentTime の反映が遅れるので、少し後に位置を合わせ直す */
function scheduleOriginalResync() {
  for (const t of originalResyncTimers) clearTimeout(t)
  originalResyncTimers = [350, 1200, 2500].map((ms) =>
    setTimeout(() => {
      const el = $('original-audio')
      const pianoSeconds = currentPianoSeconds()
      if (!el || pianoSeconds == null || el.paused) return
      const target = originalTimeFor(pianoSeconds)
      try {
        el.currentTime = Math.max(0, Math.min(target, (el.duration || target) - 0.05))
      } catch {
        // シークできなくても再生は続ける
      }
    }, ms),
  )
}

function originalKey() {
  return ui.selectedPath && ui.selectedSong != null ? `${ui.selectedPath}#${ui.selectedSong}` : ''
}

/** 原曲ボタンの表示を状態に合わせる（トグル） */
// ---- GUI 透過（トップバーの GUI透過 ボタン。不透明度 90% = 10% 透過） ----
const GUI_TRANSPARENT_STORAGE_KEY = 'nsf2openpiano.guiTransparent'

function applyGuiTransparent(enabled, { save = false } = {}) {
  const on = !!enabled
  ui.guiTransparent = on
  document.body.classList.toggle('gui-transparent', on)
  const btn = $('gui-transparent-toggle')
  if (btn) {
    btn.classList.toggle('on', on)
    btn.setAttribute('aria-pressed', String(on))
    btn.title = on
      ? 'GUI の透過をやめる（不透明度 100% に戻す）'
      : 'GUI の不透明度を 90% にして背景の OpenPiano を見やすくする'
  }
  if (save) {
    try {
      localStorage.setItem(GUI_TRANSPARENT_STORAGE_KEY, on ? '1' : '0')
    } catch {
      // 保存できなくても動作は続ける
    }
  }
}

function toggleGuiTransparent() {
  applyGuiTransparent(!ui.guiTransparent, { save: true })
}

function loadGuiTransparent() {
  try {
    return localStorage.getItem(GUI_TRANSPARENT_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

// ---- ホバープレビュー（トップバーの プレビュー スイッチ。ON/OFF を保存） ----
function applyHoverPreview(enabled, { save = false } = {}) {
  const on = !!enabled
  ui.hoverPreview = on
  // OFF にした瞬間に表示中のプレビュー（横型・縦型）も閉じて元のロールに戻す
  if (!on) cancelHoverPreview()
  const btn = $('hover-preview-toggle')
  if (btn) {
    btn.classList.toggle('on', on)
    btn.setAttribute('aria-pressed', String(on))
    btn.title = on
      ? '曲にマウスを乗せたときのピアノロールプレビューを OFF にする'
      : '曲にマウスを乗せたときのピアノロールプレビューを ON にする'
  }
  if (save) {
    try {
      localStorage.setItem(HOVER_PREVIEW_STORAGE_KEY, on ? '1' : '0')
    } catch {
      // 保存できなくても動作は続ける
    }
  }
}

function toggleHoverPreview() {
  applyHoverPreview(!ui.hoverPreview, { save: true })
}

function loadHoverPreview() {
  try {
    // 未保存（初回）は既定で ON
    return localStorage.getItem(HOVER_PREVIEW_STORAGE_KEY) !== '0'
  } catch {
    return true
  }
}

/** 原曲ボタンの表示を状態に合わせる（トグル） */
function updateOriginalButton() {
  const btn = $('original-button')
  if (!btn) return
  btn.disabled = !(ui.selectedPath && ui.selectedSong != null)
  btn.classList.toggle('on', originalAudio.active)
  btn.setAttribute('aria-pressed', String(originalAudio.active))
  btn.title = originalAudio.active
    ? '原曲を解除してピアノに戻す（原曲はミュートで裏再生）'
    : '原曲に切り替え（ピアノはミュートで裏で再生したまま）'
}

/** ピアノの現在の再生位置（秒）。位置が分からないときは null（原曲を勝手にシークしない） */
function currentPianoSeconds() {
  const clock = ui.playClock
  if (!clock) return null
  const pos = Math.max(0, Number(clock.position) || 0)
  return clock.playing ? pos + Math.max(0, performance.now() - clock.at) / 1000 : pos
}

/** 原曲の WAV を用意する URL。ループ情報があれば譜面と同じ長さぶんレンダリングさせる */
function originalAudioUrl(loop = ui.playbackLoop) {
  const key = Math.round(Number(ui.keyTranspose) || 0)
  let url = `/api/audio?path=${encodeURIComponent(ui.selectedPath)}&song=${ui.selectedSong}&key=${key}`
  if (loop && Number.isFinite(loop.periodSeconds) && loop.periodSeconds > 0) {
    const offset = Number.isFinite(loop.sourceOffsetSeconds) ? loop.sourceOffsetSeconds : 0
    const repeats = Number.isFinite(loop.scoreRepeats) ? loop.scoreRepeats : 1
    const span = offset + Math.max(0, loop.loopStartSeconds || 0) + loop.periodSeconds * (repeats + 1) + 2
    url += `&seconds=${Math.min(600, Math.max(5, Math.ceil(span)))}`
  }
  return url
}

/** 譜面の時間（0 = 最初の音符）を原曲（NSF）の時間に変換する（ループは 1 周ぶんに畳む） */
function originalTimeFor(scoreSeconds, loop = ui.playbackLoop) {
  const offset = loop && Number.isFinite(loop.sourceOffsetSeconds) ? loop.sourceOffsetSeconds : 0
  const shift = Math.max(-2, Math.min(2, Number(ui.originalOffsetSeconds) || 0))
  const t = Math.max(0, offset + Math.max(0, scoreSeconds) + shift)
  if (!loop || !(loop.periodSeconds > 0)) return t
  const intro = offset + Math.max(0, loop.loopStartSeconds || 0)
  if (t <= intro) return t
  return intro + ((t - intro) % loop.periodSeconds)
}

/** ピアノ（OpenPiano）の音量をミュート／解除する */
async function setPianoMuted(muted) {
  try {
    await api('/api/control', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action: muted ? 'mute' : 'unmute' }),
    })
  } catch {
    // 接続していないときは何もしない
  }
}

/** 原曲の再生を完全に止めて後片付けする（曲の切り替え・停止時に使う） */
function stopOriginal() {
  for (const t of originalResyncTimers) clearTimeout(t)
  originalResyncTimers = []
  const el = $('original-audio')
  if (el) {
    el.pause()
    el.removeAttribute('src')
    el.removeAttribute('data-url')
    el.muted = true
    el.load()
  }
  const wasActive = originalAudio.active
  originalAudio.active = false
  originalAudio.key = ''
  if (wasActive) setPianoMuted(false)
  updateOriginalButton()
}

/**
 * 原曲の <audio> を（必要なら）読み込み、ピアノの再生位置・再生状態に合わせる。
 * 原曲は常にミュート状態でピアノと並走させ、原曲ボタンでミュートだけを入れ替える。
 */
async function syncOriginal() {
  const el = $('original-audio')
  if (!el) return
  const key = originalKey()
  if (!key) {
    if (originalAudio.key) stopOriginal()
    return
  }
  if (originalAudio.key && originalAudio.key !== key) stopOriginal()
  originalAudio.key = key

  // ピアノが止まっていて原曲も解除中なら、原曲も止めておく
  if (!ui.playing && !originalAudio.active) {
    if (!el.paused) el.pause()
    return
  }

  const url = originalAudioUrl()
  if (el.dataset.url !== url) {
    el.pause()
    el.dataset.url = url
    el.src = url
    el.muted = true
    el.load()
  }
  el.volume = originalVolumeValue()
  if (el.readyState < 1) return // 読み込みが終わったら次の同期で位置を合わせる

  const pianoSeconds = currentPianoSeconds()
  // 位置合わせは「原曲が止まっている／終わった」ときだけ行う。
  // 再生中は両方を実時間で走らせる（毎周期のシークで音が飛ばないように）
  if (ui.playing && pianoSeconds != null && (el.paused || el.ended)) {
    const target = originalTimeFor(pianoSeconds)
    try {
      el.currentTime = Math.max(0, Math.min(target, (el.duration || target) - 0.05))
    } catch {
      // シークできなくても先頭から再生する
    }
  }
  el.muted = !originalAudio.active
  if (el.paused) {
    try {
      await el.play()
      scheduleOriginalResync()
    } catch {
      // 自動再生が制限された場合は次のユーザー操作（ボタン）で再生する
    }
  }
}

/** applyState から呼ぶ（同期処理を多重に走らせない） */
function syncOriginalToPlayback() {
  if (originalSyncing) return
  originalSyncing = true
  syncOriginal().finally(() => {
    originalSyncing = false
  })
}

/** 原曲ボタン: ピアノと原曲のミュートを入れ替える（どちらも再生したまま） */
async function toggleOriginal() {
  if (!(ui.selectedPath && ui.selectedSong != null)) {
    showMessage('原曲を再生する曲を選んでください。', true)
    return
  }
  const el = $('original-audio')
  if (!el) return
  if (originalAudio.active) {
    originalAudio.active = false
    el.muted = true
    await setPianoMuted(false)
    updateOriginalButton()
    showMessage('ピアノに戻しました（原曲はミュートで裏再生を継続）')
    return
  }
  // ピアノが止まっていても原曲だけ聞けるように、先にソースを用意する
  const url = originalAudioUrl()
  if (el.dataset.url !== url) {
    el.dataset.url = url
    el.src = url
    el.muted = true
    el.volume = originalVolumeValue()
    el.load()
  }
  await syncOriginal()
  if (el.readyState < 1) {
    await new Promise((resolve) => {
      const done = () => {
        el.removeEventListener('loadedmetadata', done)
        el.removeEventListener('error', done)
        resolve()
      }
      el.addEventListener('loadedmetadata', done)
      el.addEventListener('error', done)
    })
    await syncOriginal()
  }
  if (el.error) {
    showMessage('原曲を読み込めませんでした。', true)
    return
  }
  originalAudio.active = true
  el.muted = false
  el.volume = originalVolumeValue()
  try {
    await el.play()
  } catch (err) {
    originalAudio.active = false
    el.muted = true
    updateOriginalButton()
    showMessage(`原曲を再生できませんでした: ${err instanceof Error ? err.message : err}`, true)
    return
  }
  await setPianoMuted(true)
  updateOriginalButton()
  const pos = currentPianoSeconds()
  showMessage(
    pos == null ? '原曲に切り替えました' : `原曲に切り替えました（${fmtTime(originalTimeFor(pos))} 地点）`,
  )
}

function updatePlayButton() {
  updateMidiExportButton()
  updatePianoRoll()
  updateOriginalButton()
  const btn = $('play-button')
  const popupBtn = $('pianoroll-popup-play')
  // ボタンはアイコンのみ（文字は入れない）。送信中は無効化するだけ
  if (ui.busy) {
    btn.disabled = true
    btn.classList.remove('playing')
    if (popupBtn) {
      popupBtn.disabled = true
      popupBtn.classList.remove('playing')
    }
    return
  }
  // 選択中の曲がロード済みで再生中のときだけ「一時停止」。
  // OpenPiano のタブに別の曲（前回の曲など）が残って再生中でも「再生」にして、選択中の曲を再生できるようにする
  const selectedTitle = selectedPlayTitle()
  const activePlaying = ui.playing && (!selectedTitle || ui.playerTitle === selectedTitle)
  const label = activePlaying ? '一時停止' : '再生'
  setPlayIcon(btn, activePlaying)
  setPlayIcon(popupBtn, activePlaying)
  btn.classList.toggle('playing', activePlaying)
  btn.title = label
  btn.setAttribute('aria-label', activePlaying ? '一時停止' : '再生')
  btn.disabled = !(activePlaying || (!!ui.selectedPath && ui.selectedSong != null))
  if (popupBtn) {
    popupBtn.classList.toggle('playing', activePlaying)
    popupBtn.title = label
    popupBtn.setAttribute('aria-label', activePlaying ? '一時停止' : '再生')
    popupBtn.disabled = btn.disabled
  }
}

/** 再生ボタン: 選択中の曲が再生中なら一時停止、停止中なら再開、別の曲がロードされていれば選択中の曲を再生する */
async function togglePlayback() {
  if (ui.busy) return
  const s = await fetchState()
  if (s) await applyState(s)
  const player = s && s.player
  const selectedTitle = selectedPlayTitle()
  const sameTitle = !!(selectedTitle && player && player.title === selectedTitle)
  if (player && player.playing && (!selectedTitle || sameTitle)) {
    await control('pause')
    return
  }
  if (sameTitle) {
    // 同じ曲がロード済み: 曲末まで再生済みなら先頭から、それ以外はその位置から再開
    const atEnd =
      player.duration_seconds > 0 &&
      player.position_seconds >= player.duration_seconds - 0.05
    if (atEnd) await control('restart')
    else await control('play')
  } else {
    await playSelected()
  }
}

/**
 * 自動曲送りの再生キューを、現在のビューから作る。
 *   - お気に入りを開いているとき: お気に入りを画面の表示順（グループ順・グループ内順）に並べる
 *   - NSF 一覧（タイトル）を開いているとき: その NSF の曲を曲番号順に並べる
 * シャッフル再生がオンのときは、起点の曲を先頭にして残りをシャッフルする。
 */
function buildPlayQueue(originPath = ui.selectedPath, originSong = ui.selectedSong) {
  const items = []
  if (ui.tab === 'favorites') {
    for (const group of buildFavoriteGroups(ui.favorites, ui.favSort)) {
      if (group.available === false) continue
      for (const fav of group.songs) {
        if (fav.available === false) continue
        const song = Number(fav.song)
        if (!Number.isInteger(song) || song < 1) continue
        items.push({ path: fav.path, song })
      }
    }
  } else if (ui.nsf && ui.selectedPath) {
    for (let s = 1; s <= ui.nsf.songs; s++) items.push({ path: ui.selectedPath, song: s })
  }
  if (!items.length) return null
  let index = items.findIndex(
    (it) => normPath(it.path) === normPath(originPath) && it.song === Number(originSong),
  )
  if (index < 0) {
    if (ui.tab !== 'favorites') return null
    index = 0
  }
  if (ui.shufflePlay && ui.autoAdvance) {
    // 起点の曲を先頭にして、残りをシャッフルする（シャッフル再生は自動曲送りがオンのときだけ）
    const first = items[index]
    const rest = items.filter((_, i) => i !== index)
    for (let i = rest.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1))
      ;[rest[i], rest[j]] = [rest[j], rest[i]]
    }
    items.length = 0
    items.push(first, ...rest)
    index = 0
  }
  return { queue: items, index }
}

/**
 * 再生中（ロード中）の曲のキューを、現在のビュー（お気に入りタブ / 開いている NSF）と
 * シャッフル設定に合わせて作り直す（再生は止めず、前へ／次へ・自動曲送りの並びだけ更新する）。
 * 更新できたら true。
 */
async function refreshQueueForView() {
  if (ui.busy) return false
  const originPath = ui.playbackNsf
  const originSong = ui.playbackSong
  if (!originPath || originSong == null) return false
  const plan = buildPlayQueue(originPath, originSong)
  if (!plan) return false
  const autoOn = !!ui.autoAdvance
  const res = await api('/api/queue', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      format: ui.format,
      queue: {
        queue: plan.queue,
        index: plan.index,
        shuffle: autoOn && !!ui.shufflePlay,
        skipShort: ui.skipShortTracks !== false,
        repeats: Number(ui.loopRepeats) || 3,
      },
    }),
  })
  if (!res.ok) return false
  const s = await fetchState()
  if (s) await applyState(s)
  return true
}

/** 再生パネルの見出し「再生」の横に「送信中」を出す（詳細は title に） */
function showPlayLoading(text) {
  const box = $('play-loading')
  if (!box) return
  const label = $('play-loading-text')
  if (label) label.textContent = '送信中'
  box.title = text || ''
  box.classList.remove('hidden')
}

/** 再生パネルのローディング表示を隠す */
function hidePlayLoading() {
  const box = $('play-loading')
  if (box) box.classList.add('hidden')
}

async function playSelected() {
  if (ui.busy || !ui.selectedPath || ui.selectedSong == null) return
  ui.busy = true
  updatePlayButton()
  showMessage('')
  // 曲の抽出・変換・OpenPiano への送信を待っている間はローディングを表示する
  const loadingLabel = ui.nsf
    ? `${ui.nsf.title} - Song ${ui.selectedSong}`
    : `Song ${ui.selectedSong}`
  showPlayLoading(`「${loadingLabel}」を変換して送信中...`)
  const loop = $('loop-check').checked
  const seconds = Math.max(1, Math.min(600, Number($('seconds-input').value) || 30))
  // 現在のビュー（お気に入り / 開いている NSF の曲一覧）から再生キューを作る。
  // 前へ／次へ用に、自動曲送り OFF でも queue を送る（auto は自動曲送り ON のときだけ付ける）
  const autoOn = !!ui.autoAdvance
  const plan = buildPlayQueue()
  const playBody = {
    format: ui.format,
    path: ui.selectedPath,
    song: ui.selectedSong,
    loop: autoOn ? true : loop,
    seconds,
    bassVolume: ui.bassVolume,
    otherVolume: ui.otherVolume,
    durationScale: ui.durationScale,
    lengthThreshold: ui.lengthThreshold,
  }
  if (plan) {
    playBody.queue = {
      queue: plan.queue,
      index: plan.index,
      shuffle: autoOn && !!ui.shufflePlay,
      skipShort: ui.skipShortTracks !== false,
      repeats: Number(ui.loopRepeats) || 3,
    }
    if (autoOn) playBody.auto = { ...playBody.queue }
  }

  const res = await api('/api/play', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(playBody),
  })

  ui.busy = false
  hidePlayLoading()
  updatePlayButton()

  if (!res.ok) {
    showMessage(res.error || '再生に失敗しました。', true)
    return
  }

  // 再生内容の詳細は右の「OpenPiano の状態」カードにまとめて表示する。
  // ここは一時的な補足（スキップ・警告）だけを出す
  const notices = []
  if (Number(res.skippedShort) > 0) {
    notices.push(`効果音系（10 秒以下）を ${res.skippedShort} 曲スキップしました。`)
  }
  if (res.warnings && res.warnings.length) {
    notices.push(`警告 ${res.warnings.length} 件: ${res.warnings.slice(0, 2).join(' / ')}`)
  }
  showMessage(notices.join('\n'), false)
  const s = await fetchState()
  if (s) await applyState(s)
}

async function setVolumes(patch) {
  const res = await api('/api/volumes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...patch, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || '音量を設定できませんでした。', true)
    return
  }
  ui.masterVolume = res.settings.masterVolume
  ui.bassVolume = res.settings.bassVolume
  ui.otherVolume = res.settings.otherVolume
  const masterPct = Math.round(ui.masterVolume * 100)
  const bassPct = Math.round(ui.bassVolume * 100)
  const otherPct = Math.round(ui.otherVolume * 100)
  $('master-volume-slider').value = String(masterPct)
  $('master-volume-value').textContent = `${masterPct}%`
  $('bass-volume-slider').value = String(bassPct)
  $('bass-volume-value').textContent = `${bassPct}%`
  $('other-volume-slider').value = String(otherPct)
  $('other-volume-value').textContent = `${otherPct}%`
  await reapplySettings(
    `音量を設定しました（マスター ${masterPct}% / ベース ${bassPct}% / その他 ${otherPct}%）。`,
  )
}

/** 原曲の音量（0..1）。未設定なら 0.8 */
function originalVolumeValue() {
  const v = Number(ui.originalVolume)
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.8
}

/** 原曲の音量スライダーの表示を ui の値に合わせる */
function renderOriginalVolumeControl() {
  const pct = Math.round(originalVolumeValue() * 100)
  const slider = $('original-volume-slider')
  if (slider && Number(slider.value) !== pct) slider.value = String(pct)
  const out = $('original-volume-value')
  if (out) out.textContent = `${pct}%`
}

/** 原曲（NSF の音）の音量を変更して保存する（ピアノ側の再送信はしない） */
async function setOriginalVolume(v) {
  const res = await api('/api/volumes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ originalVolume: v, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || '原曲の音量を設定できませんでした。', true)
    renderOriginalVolumeControl()
    return
  }
  ui.originalVolume = res.settings.originalVolume
  renderOriginalVolumeControl()
  showMessage(`原曲の音量を ${Math.round(ui.originalVolume * 100)}% にしました。`)
}

/** 強弱コントラスト（%）の表示文字列（+5% / -10% / 0%） */
function formatContrastValue(value) {
  const n = Math.round(Number(value) || 0)
  return `${n > 0 ? '+' : ''}${n}%`
}

/** ピアノ表現のコントロールの表示を ui の状態に合わせる */
function applyExpressionControls() {
  const exprOn = !!ui.pianoExpression
  $('piano-expression-check').checked = exprOn
  $('piano-dynamic-select').value = ui.pianoDynamic
  $('piano-dynamic-select').disabled = !exprOn
  // 強弱コントラスト（選んだ強弱に対する変化幅の倍率。マイナスで小さく、プラスで大きく）。
  // ピアノ表現がオンのときだけ有効
  const contrastSlider = $('piano-contrast-slider')
  if (contrastSlider) {
    if (!ui.pianoContrastDragging && document.activeElement !== contrastSlider) {
      contrastSlider.value = String(ui.pianoContrast)
    }
    contrastSlider.disabled = !exprOn
    const contrastValue = $('piano-contrast-value')
    if (contrastValue) contrastValue.textContent = formatContrastValue(ui.pianoContrast)
    const contrastLabel = contrastSlider.closest('label')
    if (contrastLabel) {
      contrastLabel.classList.toggle('disabled', !exprOn)
      contrastLabel.title = exprOn
        ? '選んだ強弱（上）を基準に、強弱の変化幅を調整します。マイナスで変化幅が小さく（平坦に）、プラスで大きく（メリハリを強く）なります（-30%〜+30%・5%刻み）'
        : 'ピアノ表現がオフのため変更できません'
    }
  }
  $('sustain-pedal-check').checked = !!ui.sustainPedal
  $('sustain-pedal-check').disabled = !exprOn
  $('pedal-style-select').value = ui.pedalStyle
  $('pedal-style-select').disabled = !exprOn || !ui.sustainPedal

  // アタック揺らぎ（ヒューマナイズ）スライダー。ピアノ表現がオンのときだけ有効
  const timingSlider = $('timing-humanize-slider')
  if (timingSlider) {
    if (!ui.timingHumanizeDragging && document.activeElement !== timingSlider) {
      timingSlider.value = String(ui.timingHumanizeMs)
    }
    timingSlider.disabled = !exprOn
    const timingValue = $('timing-humanize-value')
    if (timingValue) timingValue.textContent = `${ui.timingHumanizeMs}ms`
    const timingLabel = timingSlider.closest('label')
    if (timingLabel) {
      timingLabel.classList.toggle('disabled', !exprOn)
      timingLabel.title = exprOn
        ? 'ベース以外の音符のアタック位置を後ろ（遅らせる方向）へ 0〜この範囲（ms）で揺らします（ヒューマナイズ）。0 で無効'
        : 'ピアノ表現がオフのため変更できません'
    }
  }

  // ピアノ表現がオンの間は、ベース／その他の音量は「強弱」プリセットが決めるため無効にしてグレーアウトする。
  // マスター音量は全体音量として自動強弱にも掛かるため、オンの間も有効のままにする
  for (const id of ['bass-volume-slider', 'other-volume-slider']) {
    const slider = $(id)
    if (!slider) continue
    slider.disabled = exprOn
    const label = slider.closest('label')
    if (label) {
      label.classList.toggle('disabled', exprOn)
      label.title = exprOn
        ? 'ピアノ表現がオンのため、ベース／その他の音量は「強弱」プリセットで決まります（マスター音量は有効です。ピアノ表現をオフにすると使えます）'
        : ''
    }
  }
  // マスター音量は常に有効（前の状態で無効になっていても戻す）
  const masterSlider = $('master-volume-slider')
  if (masterSlider) {
    masterSlider.disabled = false
    const masterLabel = masterSlider.closest('label')
    if (masterLabel) {
      masterLabel.classList.remove('disabled')
      masterLabel.title = ''
    }
  }
}

/** 曲の切り替え・停止時のフェードアウトのコントロール表示を ui の状態に合わせる */
function applyFadeControls() {
  const on = !!ui.fadeOut
  $('fade-out-check').checked = on
  const input = $('fade-out-ms-input')
  if (document.activeElement !== input) input.value = String(ui.fadeOutMs)
  input.disabled = !on
  const label = input.closest('label')
  if (label) {
    label.classList.toggle('disabled', !on)
    label.title = on ? '' : 'フェードアウトが無効のため変更できません'
  }
}

/** 曲の切り替え・停止時のフェードアウト設定を変更して保存する（次の切り替え・停止から反映） */
async function setFadeOut(patch) {
  const res = await api('/api/fade', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...patch, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'フェードアウトの設定を保存できませんでした。', true)
    applyFadeControls()
    return
  }
  ui.fadeOut = res.settings.fadeOut
  ui.fadeOutMs = res.settings.fadeOutMs
  applyFadeControls()
  showMessage(
    `フェードアウトを${ui.fadeOut ? `有効（${ui.fadeOutMs}ms）` : '無効'}に設定しました（次の曲の切り替え・停止から反映）。`,
    false,
  )
}

/** 抽出時の音符整理（ディレイ除去・下降スイープ除去・同音再アタック分割・音量上昇の同音分割・微小音符の融合）チェックの表示を ui の状態に合わせる */
function applyDelayControls() {
  $('remove-delay-check').checked = !!ui.removeDelay
  const expCheck = $('remove-delay-expansion-check')
  if (expCheck) {
    expCheck.checked = !!ui.removeDelayExpansion
    // マスター（2chディレイを除去）が OFF のときは拡張音源のスイッチも無効にする
    expCheck.disabled = !ui.removeDelay
    const expLabel = expCheck.closest('label')
    if (expLabel) expLabel.classList.toggle('disabled', !ui.removeDelay)
  }
  const decayEchoCheck = $('remove-decay-echo-check')
  if (decayEchoCheck) decayEchoCheck.checked = !!ui.removeDecayEcho
  $('remove-tom-sweeps-check').checked = !!ui.removeTomSweeps
  $('split-reattacks-check').checked = !!ui.splitReattacks
  $('merge-micro-notes-check').checked = !!ui.mergeMicroNotes
  const riseCheck = $('rise-split-check')
  if (riseCheck) riseCheck.checked = !!ui.riseSplit
  const riseSelect = $('rise-split-mode-select')
  if (riseSelect) {
    riseSelect.value = ui.riseSplitMode || 'C'
    riseSelect.disabled = !ui.riseSplit
  }
}

/** 抽出時の音符整理の設定を変更して保存する（removeDelay / removeTomSweeps / splitReattacks / riseSplit / riseSplitMode / mergeMicroNotes のいずれか） */
async function setNoteEdit(patch) {
  const res = await api('/api/note-edit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...patch, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || '音符整理の設定を保存できませんでした。', true)
    applyDelayControls()
    return
  }
  ui.removeDelay = res.settings.removeDelay
  ui.removeDelayExpansion = res.settings.removeDelayExpansion
  ui.removeDecayEcho = res.settings.removeDecayEcho
  ui.removeTomSweeps = res.settings.removeTomSweeps
  ui.splitReattacks = res.settings.splitReattacks
  ui.mergeMicroNotes = res.settings.mergeMicroNotes
  ui.riseSplit = res.settings.riseSplit
  ui.riseSplitMode = res.settings.riseSplitMode
  applyDelayControls()
  const messages = []
  if ('removeDelay' in patch) {
    messages.push(`ディレイ除去を${ui.removeDelay ? '有効' : '無効'}に設定しました。`)
  }
  if ('removeDelayExpansion' in patch) {
    messages.push(`拡張音源のディレイ除去を${ui.removeDelayExpansion ? '有効' : '無効'}に設定しました。`)
  }
  if ('removeDecayEcho' in patch) {
    messages.push(`減衰ディレイの弾き直し除去を${ui.removeDecayEcho ? '有効' : '無効'}に設定しました。`)
  }
  if ('removeTomSweeps' in patch) {
    messages.push(`下降スイープの除去を${ui.removeTomSweeps ? '有効' : '無効'}に設定しました。`)
  }
  if ('splitReattacks' in patch) {
    messages.push(`同音再アタックの分割を${ui.splitReattacks ? '有効' : '無効'}に設定しました。`)
  }
  if ('riseSplit' in patch) {
    messages.push(
      `音量上昇の同音分割を${ui.riseSplit ? `有効（方式 ${ui.riseSplitMode}）` : '無効'}に設定しました。`,
    )
  }
  if ('riseSplitMode' in patch) {
    messages.push(`音量上昇の同音分割の方式を ${ui.riseSplitMode} に設定しました。`)
  }
  if ('mergeMicroNotes' in patch) {
    messages.push(`微小音符の融合を${ui.mergeMicroNotes ? '有効' : '無効'}に設定しました。`)
  }
  await reapplySettings(messages.join(' '))
}

/** ループ回数の表示用ラベル */
function autoRepeatsLabel(value) {
  return `ループ回数: ${value} 周`
}

/** 自動曲送り・シャッフル再生のトグルボタンと、効果音除外・ループ回数の表示を ui の状態に合わせる */
function applyAutoAdvanceControls() {
  const autoBtn = $('auto-advance-toggle')
  if (!autoBtn) return
  const auto = !!ui.autoAdvance
  const shuffleBtn = $('shuffle-play-toggle')
  const skipShortCheck = $('skip-short-check')
  const loopRepeatsInput = $('loop-repeats-input')
  // 自動曲送り・シャッフル再生は再生ボタンの枠のトグルボタン（ON で金色）。
  // 拡大ポップアップの再生ボタン枠にも同じボタンがあるので、両方まとめて更新する
  const autoButtons = [autoBtn, $('pianoroll-popup-auto-advance')].filter(Boolean)
  const shuffleButtons = [shuffleBtn, $('pianoroll-popup-shuffle')].filter(Boolean)
  for (const btn of autoButtons) {
    btn.classList.toggle('on', auto)
    btn.setAttribute('aria-pressed', String(auto))
    btn.title = `自動曲送り（曲末で次の曲へ）: ${auto ? 'ON' : 'OFF'}`
  }
  for (const btn of shuffleButtons) {
    btn.classList.toggle('on', !!ui.shufflePlay && auto)
    btn.setAttribute('aria-pressed', String(!!ui.shufflePlay && auto))
    btn.title = auto
      ? `シャッフル再生: ${ui.shufflePlay ? 'ON' : 'OFF'}`
      : 'シャッフル再生（自動曲送りをオンにすると使えます）'
    btn.disabled = !auto
  }
  skipShortCheck.checked = ui.skipShortTracks !== false
  loopRepeatsInput.value = String(ui.loopRepeats ?? 3)
  // 効果音除外は自動曲送り専用なので、自動曲送り OFF のときは無効。
  // ループ回数は通常のループ再生でも使うので常に有効
  skipShortCheck.disabled = !auto
  const skipLabel = skipShortCheck.closest('label')
  if (skipLabel) skipLabel.classList.toggle('disabled', !auto)
  // 自動曲送り ON の間は、流しっぱなしの「ループ再生」チェックと秒数は無効（ループ回数で指定する）
  const loopCheck = $('loop-check')
  const secondsInput = $('seconds-input')
  loopCheck.disabled = auto
  secondsInput.disabled = auto
  for (const el of [loopCheck, secondsInput]) {
    const label = el.closest('label')
    if (label) {
      label.classList.toggle('disabled', auto)
      label.title = auto
        ? '自動曲送りがオンのため、流しっぱなしのループ再生は使いません（「ループ回数」で 1 曲あたりの周回数を指定します）'
        : ''
    }
  }
}

/** 自動曲送りの設定を変更して保存する（再生中の曲があれば、そのキューにもすぐ反映する） */
async function setAutoAdvance(patch) {
  // 自動曲送りを OFF にしたら、シャッフル再生も一緒に OFF にする
  const send = { ...patch }
  if (send.autoAdvance === false) send.shufflePlay = false
  const res = await api('/api/auto-advance', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...send, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || '自動曲送りの設定を保存できませんでした。', true)
    applyAutoAdvanceControls()
    return
  }
  ui.autoAdvance = res.settings.autoAdvance
  ui.shufflePlay = res.settings.shufflePlay
  ui.skipShortTracks = res.settings.skipShortTracks
  ui.loopRepeats = res.settings.loopRepeats
  applyAutoAdvanceControls()
  // 再生中の曲があれば、シャッフル/自動送りの切り替えを今のキューへすぐ反映する
  const updated = await refreshQueueForView()
  showMessage(
    ui.autoAdvance
      ? `自動曲送りを有効にしました（${ui.shufflePlay ? 'シャッフル再生' : '曲順'}・${ui.skipShortTracks ? '効果音系を除く' : '効果音も再生'}・${autoRepeatsLabel(ui.loopRepeats)}）。${updated ? '再生中のキューにも反映しました。' : '次の再生から反映されます。'}`
      : `自動曲送りを無効にしました（シャッフル再生もオフ）。${updated ? '再生中のキューにも反映しました。' : '次の再生から反映されます。'}`,
    false,
  )
}

/** ループ回数を変更して保存する（再生中の曲は次の再生から反映） */
async function setLoopRepeats(n) {
  const res = await api('/api/auto-advance', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ loopRepeats: n, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'ループ回数を保存できませんでした。', true)
    applyAutoAdvanceControls()
    return
  }
  ui.loopRepeats = res.settings.loopRepeats
  applyAutoAdvanceControls()
  const updated = await refreshQueueForView()
  showMessage(
    `ループ回数を ${ui.loopRepeats} 周に設定しました。${
      updated ? '再生中のキューにも反映しました（再生中の曲は次の再生から）。' : '次の再生から反映されます。'
    }`,
    false,
  )
}

/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の設定を変更して保存する */
async function setExpression(patch) {
  const res = await api('/api/expression', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...patch, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'ピアノ表現の設定を保存できませんでした。', true)
    applyExpressionControls()
    return
  }
  ui.pianoExpression = res.settings.pianoExpression
  ui.pianoDynamic = res.settings.pianoDynamic
  ui.pianoContrast = Math.round(res.settings.pianoContrast ?? 0)
  ui.sustainPedal = res.settings.sustainPedal
  ui.pedalStyle = res.settings.pedalStyle
  ui.timingHumanizeMs = Math.round(res.settings.timingHumanizeMs)
  applyExpressionControls()
  const summary = ui.pianoExpression
    ? `強弱 ${ui.pianoDynamic}（コントラスト ${formatContrastValue(ui.pianoContrast)}） / ペダル ${ui.sustainPedal ? ui.pedalStyle : 'なし'} / アタック揺らぎ +0〜${ui.timingHumanizeMs}ms`
    : 'オフ'
  await reapplySettings(`ピアノ表現を設定しました（${summary}）。`)
}

/** 設定変更を再生中の曲へ即時適用する（同じ曲を新しい設定で送り直して現在位置から再開） */
async function setThreshold(value) {
  const res = await api('/api/threshold', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lengthThreshold: value, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'しきい値を設定できませんでした。', true)
    return
  }
  renderThresholdControl(res.settings.lengthThreshold)
  const i = thresholdIndex(ui.lengthThreshold)
  await reapplySettings(
    `しきい値を ${THRESHOLDS[i]}拍（${THRESHOLD_NAMES[i]}）に設定しました。`,
  )
}

async function reapplySettings(prefixMessage) {
  let r
  // 再生中の曲を新しい設定で変換・再送している間はローディングを表示する
  showPlayLoading('設定を反映して曲を再送信中...')
  try {
    r = await api('/api/reapply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: ui.format }),
    })
  } catch (err) {
    r = { ok: false, error: err instanceof Error ? err.message : String(err) }
  } finally {
    hidePlayLoading()
  }
  if (r && r.ok && r.reapplied) {
    showMessage(`${prefixMessage} 再生中の曲に適用しました。`, false)
    const s = await fetchState()
    if (s) await applyState(s)
  } else if (r && r.ok && r.skipped) {
    showMessage(`${prefixMessage} ${r.reason ?? ''} 次に再生する曲から反映されます。`, false)
  } else if (r && r.ok === false) {
    showMessage(`${prefixMessage} ただし再生中の曲への適用に失敗しました: ${r.error}`, true)
  } else {
    showMessage(`${prefixMessage} 次に再生する曲から反映されます。`, false)
  }
  // 設定変更をピアノロールのプレビューにも反映する（同じ曲でも再取得）
  ui.pianorollKey = ''
  updatePianoRoll()
}

// キーの上下（半音）の表示。スライダー横は "+3" / "-3" / "0"、状態カードは日本語ラベル
function formatKeyTranspose(value) {
  return value > 0 ? `+${value}` : String(value)
}

/** 拡大ポップアップのキー変更ボタン・表示を ui.keyTranspose に合わせる */
function updatePopupKeyControl() {
  const value = $('pianoroll-popup-key-value')
  if (value) value.textContent = `キー ${formatKeyTranspose(ui.keyTranspose)}`
  const down = $('pianoroll-popup-key-down')
  if (down) down.disabled = !(ui.keyTranspose > -12)
  const up = $('pianoroll-popup-key-up')
  if (up) up.disabled = !(ui.keyTranspose < 12)
}

function keyTransposeLabel(value) {
  const v = Number.isFinite(value) ? Math.round(value) : 0
  if (v === 0) return '原調（0 半音）'
  return v > 0 ? `+${v} 半音上` : `${v} 半音下`
}

async function setKeyTranspose(keyTranspose) {
  const res = await api('/api/key', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ keyTranspose, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || 'キーを設定できませんでした。', true)
    return
  }
  ui.keyTranspose = res.settings.keyTranspose
  $('key-slider').value = String(ui.keyTranspose)
  $('key-value').textContent = formatKeyTranspose(ui.keyTranspose)
  updatePopupKeyControl()
  await reapplySettings(`キーを ${keyTransposeLabel(ui.keyTranspose)} に設定しました。`)
}

async function setDurationScale(durationScale) {
  const res = await api('/api/duration', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ durationScale, format: ui.format }),
  })
  if (!res.ok) {
    showMessage(res.error || '音の長さ倍率を設定できませんでした。', true)
    return
  }
  ui.durationScale = res.settings.durationScale
  const pct = Math.round(ui.durationScale * 100)
  $('duration-slider').value = String(pct)
  $('duration-value').textContent = `${pct}%`
  await reapplySettings(`音の長さ倍率を ${pct}% に設定しました。`)
}

async function control(action, seconds) {
  const payload = { action }
  if (action === 'seek') payload.seconds = seconds
  const res = await api('/api/control', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
  if (!res.ok) {
    showMessage(res.error || '操作に失敗しました。', true)
    return null
  }
  const labels = {
    pause: '一時停止しました。',
    play: '再生しました。',
    restart: '先頭から再生します。',
    stop: '停止しました（先頭へ戻りました）。',
    next: '次の曲へ進みました。',
    prev: '前の曲へ戻りました。',
  }
  if (action === 'next' || action === 'prev') {
    showMessage(`${labels[action]}${res.title ? `「${res.title}」` : ''}`, false)
  } else {
    showMessage(action === 'seek' ? `シークしました: ${fmtTime(seconds)}` : labels[action] || '操作しました。', false)
  }
  const s = await fetchState()
  if (s) await applyState(s)
  return s
}

// ---------------------------------------------------------------------------
// 状態表示
// ---------------------------------------------------------------------------
function renderStatus(data) {
  const conn = $('connection')
  if (data.mcp && data.mcp.connected) {
    conn.className = 'conn ok'
    conn.textContent = `接続済み（OpenPiano タブ ${data.mcp.tabs}）`
    conn.title = ''
  } else if (data.mcp && data.mcp.connecting) {
    conn.className = 'conn warn'
    conn.textContent = '接続中...（MCP サーバーを起動しています）'
    conn.title = 'npx の初回ダウンロードは時間がかかることがあります'
  } else {
    conn.className = 'conn bad'
    conn.textContent =
      '未接続 — 右上の「OpenPiano を開く」ボタン（または画面下部のビューア）で OpenPiano を開いてください'
    conn.title = (data.mcp && data.mcp.error) || ''
  }
  updatePianoDockStatus(data)

  const player = data.player
  const pb = data.playback || {}
  const w = data.watcher || {}

  // ブラウザの自動再生制限で音声が保留されている（初回のみ）。OpenPiano のタブをクリックすれば解除される
  const soundHeld = !!(pb.soundHeld && !(player && player.playing))
  const soundHeldEl = $('sound-held')
  if (soundHeldEl) {
    soundHeldEl.classList.toggle('hidden', !soundHeld)
    if (soundHeld) {
      soundHeldEl.textContent =
        '音声が保留されています（ブラウザの自動再生制限）。OpenPiano のタブを一度クリックするか、画面の ▶ 再生ボタンを押すと音が出ます。以降は自動で再生できます。'
    }
  }
  // 保留が始まったときだけ、操作を促すポップアップを一度出す（保留が解除されたら次の保留で再表示できるようにする）
  if (soundHeld) {
    if (!ui.soundHeldNotified) {
      ui.soundHeldNotified = true
      openSoundHeldPopup()
    }
  } else {
    ui.soundHeldNotified = false
  }

  // 自動曲送り・前へ／次へでサーバーが次の曲を変換・送信中ならローディングを表示する
  // （クライアントから /api/play を送っている間は playSelected 側の表示を優先する）
  if (!ui.busy) {
    if (pb.sending) showPlayLoading('次の曲を変換して送信中...')
    else hidePlayLoading()
  }

  $('st-title').textContent = player && player.title ? player.title : '—'
  $('st-title').title = player && player.title ? player.title : ''
  if (player) {
    $('st-position').textContent =
      `${fmtTime(player.position_seconds)} / ${fmtTime(player.duration_seconds)} ${player.playing ? '・再生中' : '・停止中'}`
  } else {
    $('st-position').textContent = '—'
  }

  let loopText = '—'
  const autoInfo = pb.autoAdvance
  if (autoInfo) {
    const parts = []
    if (pb.loop) {
      const reps = pb.loop.repeats ?? 1
      const base = `周期 ${pb.loop.periodSeconds.toFixed(2)}s（イントロ ${pb.loop.loopStartSeconds.toFixed(2)}s）`
      if (pb.fadeAtSeconds != null) {
        const lead = Math.max(
          0,
          pb.fadeAtSeconds - (pb.loop.loopStartSeconds + pb.loop.periodSeconds * reps),
        )
        parts.push(`${base}・${reps} 周 + ${Math.round(lead * 10) / 10} 秒後にフェードアウト`)
      } else {
        parts.push(`${base}・${reps} 周連結`)
      }
    } else if (pb.loopFallback) {
      parts.push('ループ未検出')
    }
    parts.push(
      `自動曲送り ${autoInfo.index + 1}/${autoInfo.total} 曲目${autoInfo.shuffle ? '（シャッフル）' : ''}${w.active ? '・待機中' : '・終了'}`,
    )
    loopText = parts.join('・')
  } else if (pb.loop) {
    const reps = pb.loop.repeats ?? 1
    const fade = pb.fadeAtSeconds != null ? '・フェードアウト後に停止' : ''
    loopText = `周期 ${pb.loop.periodSeconds.toFixed(2)}s（イントロ ${pb.loop.loopStartSeconds.toFixed(2)}s）・${reps} 周${fade}・${w.active ? `リピート ${w.seeks} 回` : '終了'}`
  } else if (w.active) {
    loopText = `曲末リピート・${w.seeks} 回`
  } else if (pb.loopFallback) {
    loopText = '未検出'
  }
  $('st-loop').textContent = loopText
  $('st-loop').title = loopText

  // テンポ・ベース
  if (pb.tempo && Number.isFinite(pb.tempo.bpm)) {
    const tempoText = `${pb.tempo.bpm} BPM（4分音符 ${pb.tempo.beatSeconds.toFixed(2)}s）`
    $('st-tempo').textContent = tempoText
    $('st-tempo').title = tempoText
  } else {
    $('st-tempo').textContent = '—'
    $('st-tempo').title = ''
  }
  let bassText = '—'
  if (pb.title) {
    bassText = pb.bass && pb.bass.channel
      ? `${pb.bass.label}（G3 以下の音 ${Math.round((pb.bass.lowRatio ?? 0) * 100)}%）`
      : 'なし（低音域のパートなし）'
  }
  $('st-bass').textContent = bassText
  $('st-bass').title = bassText

  // ディレイ除去（矩形波2chの遅延重複）
  const delayText = pb.title ? delaySummary(pb.delay) : '—'
  $('st-delay').textContent = delayText
  $('st-delay').title = delayText

  // 同一チャンネル内の減衰ディレイ除去
  const decayEchoText = pb.title ? decayEchoSummary(pb.decayEcho) : '—'
  if ($('st-decay-echo')) {
    $('st-decay-echo').textContent = decayEchoText
    $('st-decay-echo').title = decayEchoText
  }

  // 下降スイープ除去（矩形波1・2 のタム等）
  const sweepText = pb.title ? tomSweepSummary(pb.tomSweeps) : '—'
  $('st-sweep').textContent = sweepText
  $('st-sweep').title = sweepText

  // 微小な同音ノートの融合
  const mergeText = pb.title ? microMergeSummary(pb.microMerge) : '—'
  $('st-merge').textContent = mergeText
  $('st-merge').title = mergeText

  // キーの上下（再生した曲に適用された値）
  const keyText = pb.title ? keyTransposeLabel(pb.keyTranspose ?? 0) : '—'
  $('st-key').textContent = keyText
  $('st-key').title = keyText

  // ピアノ表現（自動強弱・サスティンペダル）
  let exprText = '—'
  if (pb.expression) {
    exprText = pb.expression.enabled
      ? `強弱 ${pb.expression.dynamic}（コントラスト ${formatContrastValue(pb.expression.contrast)}） / サスティンペダル ${
          pb.expression.pedal && pb.expression.pedalStyle
            ? `${pb.expression.pedalStyle}（${pb.expression.pedals} 区間）`
            : 'なし'
        }`
      : 'オフ'
  }
  $('st-expression').textContent = exprText
  $('st-expression').title = exprText

  // シークバー
  const seekBar = $('seek-bar')
  if (player && player.duration_seconds > 0) {
    seekBar.disabled = false
    seekBar.max = String(player.duration_seconds)
    if (!ui.seeking) {
      seekBar.value = String(Math.min(player.duration_seconds, Math.max(0, player.position_seconds)))
      $('seek-current').textContent = fmtTime(player.position_seconds)
    }
    $('seek-total').textContent = fmtTime(player.duration_seconds)
  } else {
    seekBar.disabled = true
    seekBar.value = '0'
    $('seek-current').textContent = '0:00'
    $('seek-total').textContent = '0:00'
  }

  const hasScore = !!(player && player.title)
  ui.playing = !!(player && player.playing)
  ui.playerTitle = player && player.title ? player.title : null
  // ループ情報（原曲の再生位置を 1 周ぶんに畳むのに使う）と原曲の音量を同期する
  ui.playbackLoop = pb.loop ?? null
  const originalEl = $('original-audio')
  if (originalEl) originalEl.volume = originalVolumeValue()
  $('stop-button').disabled = !hasScore
  const popupStop = $('pianoroll-popup-stop')
  if (popupStop) popupStop.disabled = !hasScore
  // 前へ／次へ: 再生キューの曲が 2 曲以上あり、送信中でないとき有効（拡大ポップアップのボタンも同じ）
  const canStep = !ui.busy && !!(pb.queue && pb.queue.total > 1)
  for (const id of ['prev-button', 'next-button', 'pianoroll-popup-prev', 'pianoroll-popup-next']) {
    const btn = $(id)
    if (btn) btn.disabled = !canStep
  }
  updatePlayButton()

  // ピアノロール追従用の再生クロック（選択中の曲と再生中の曲が一致するときだけ有効）
  const rollTitle = selectedRollTitle()
  if (player && rollTitle && player.title === rollTitle) {
    ui.playClock = {
      title: player.title,
      position: Math.max(0, Number(player.position_seconds) || 0),
      playing: !!player.playing,
      at: performance.now(),
    }
  } else {
    ui.playClock = null
  }

  // 原曲もピアノの再生に合わせて（ミュートのまま）裏で動かす
  syncOriginalToPlayback()

  document.title = player && player.playing && hasScore ? `▶ ${player.title} · NSF / GBS → OpenPiano` : 'NSF / GBS → OpenPiano'
}

async function fetchState() {
  const requested = ui.format
  const data = await api('/api/state?format=' + encodeURIComponent(requested))
  if (!data.ok) {
    showMessage(data.error || '状態を取得できませんでした。', true)
    return null
  }
  // 取得中にファイル形式が切り替わった場合は古い結果を捨てる
  if (requested !== ui.format) return null
  return data
}

/**
 * 再生中の曲（サーバーの playback.nsf / playback.song）が変わったら、選択中の曲を合わせて
 * 曲一覧のハイライトとピアノロールを次の曲へ追従させる。
 * 自動曲送り・前へ／次へでサーバー側が曲を切り替えたときに呼ばれる。
 */
async function syncSelectionToPlayback(pb) {
  const nsf = pb && pb.nsf ? String(pb.nsf) : ''
  const song = pb && pb.song != null ? Number(pb.song) : null
  const key = nsf && Number.isFinite(song) ? `${normPath(nsf)}#${song}` : ''
  if (!key) {
    ui.lastPlaybackKey = ''
    return
  }
  const switched = !!ui.lastPlaybackKey && ui.lastPlaybackKey !== key
  if (key === ui.lastPlaybackKey) return
  ui.lastPlaybackKey = key
  // 表示中のファイル形式と違う形式の曲（例: GBS 一覧を開きながら NSF を再生中）は選択を追従させない
  const playbackFormat = formatFromPathClient(nsf)
  if (playbackFormat && playbackFormat !== ui.format) return
  // 同じファイル内なら曲だけ切り替える（曲リストのハイライトとピアノロールが更新される）
  if (ui.selectedPath && normPath(ui.selectedPath) === normPath(nsf)) {
    if (Number(ui.selectedSong) !== song) setSelectedSong(song)
  } else {
    // 別の NSF に移った: NSF の曲リストを読み込んでから曲を合わせる
    const ok = await selectNsf(nsf)
    if (ok) setSelectedSong(song)
    else return
  }
  // シャッフル再生で曲が切り替わったときは、再生中の曲までファイル一覧・お気に入り一覧を自動でジャンプする
  const shuffleActive =
    !!(ui.autoAdvance && ui.shufflePlay) ||
    !!(pb && pb.autoAdvance && pb.autoAdvance.shuffle) ||
    !!(pb && pb.queue && pb.queue.shuffle)
  if (switched && shuffleActive) revealPlayingTrackInLists()
}

// ---------------------------------------------------------------------------
// 音声保留（ブラウザの自動再生制限）の案内ポップアップ
// ---------------------------------------------------------------------------
function openSoundHeldPopup() {
  const dialog = $('sound-held-popup')
  if (!dialog || dialog.open) return
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function closeSoundHeldPopup() {
  const dialog = $('sound-held-popup')
  if (!dialog) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

// ---------------------------------------------------------------------------
// 設定ダイアログ（OpenPiano と接続する URL・MCP 接続）
// ---------------------------------------------------------------------------
function settingsMode() {
  const checked = document.querySelector('input[name="settings-mcp-mode"]:checked')
  return checked ? checked.value : 'stdio'
}

/** stdio の起動方法（'embedded' = 同梱の openpiano / 'npx' = npx -y openpiano / 'repo' = OpenPiano リポジトリ） */
function settingsLaunch() {
  const select = $('settings-mcp-launch')
  if (!select) return 'npx'
  if (select.value === 'repo') return 'repo'
  if (select.value === 'embedded') return 'embedded'
  return 'npx'
}

/** 接続方式（stdio / http）と stdio の起動方法（npx / repo）に応じて入力欄とヒントの表示を切り替える */
function updateSettingsModeFields() {
  const mode = settingsMode()
  const launch = settingsLaunch()
  const stdioFields = $('settings-stdio-fields')
  const httpFields = $('settings-http-fields')
  if (stdioFields) stdioFields.classList.toggle('hidden', mode !== 'stdio')
  if (httpFields) httpFields.classList.toggle('hidden', mode !== 'http')
  const dirField = $('settings-openpiano-dir-field')
  if (dirField) dirField.classList.toggle('hidden', mode !== 'stdio' || launch !== 'repo')
  const hint = $('settings-bridge-hint')
  if (!hint) return
  const portInput = $('settings-mcp-port')
  const port = (portInput && portInput.value.trim()) || '4177'
  if (mode === 'http') {
    hint.textContent =
      'http 接続では、別途起動しておいた MCP HTTP サーバー（例: npx -y openpiano mcp --http）に GUI サーバーが接続します。OpenPiano のタブは、そのサーバーが立ち上げるブリッジ（既定 ws://127.0.0.1:4177/ws）に接続してください。'
  } else if (launch === 'embedded') {
    hint.textContent = `stdio（同梱）では、アプリに同梱された openpiano を子プロセスとして起動し、ブリッジ ws://127.0.0.1:${port}/ws を立ち上げます。Node.js や npx は不要です（デスクトップ版は Electron 内蔵の Node を使用）。OpenPiano のタブはそのブリッジに自動接続します（公開サイトを使う場合は https://openpiano.net/?mcp=${port}。Chrome がローカルネットワークへのアクセス許可を求めたら許可してください）。`
  } else if (launch === 'npx') {
    hint.textContent = `stdio（npx）では、GUI サーバーが子プロセスとして npx -y openpiano（公開 npm パッケージ）を起動し、ブリッジ ws://127.0.0.1:${port}/ws を立ち上げます。OpenPiano のリポジトリ（clone）は不要です。初回のみ npm からダウンロードします（Node.js 22.12+ と npx が必要）。OpenPiano のタブはそのブリッジに自動接続します（公開サイトを使う場合は https://openpiano.net/?mcp=${port}。Chrome がローカルネットワークへのアクセス許可を求めたら許可してください）。`
  } else {
    hint.textContent = `stdio（リポジトリ）では、GUI サーバーが子プロセスとして指定リポジトリの packages/mcp/src/cli.ts を起動し、ブリッジ ws://127.0.0.1:${port}/ws を立ち上げます。OpenPiano のタブはそのブリッジに自動接続します（公開サイトを使う場合は https://openpiano.net/?mcp=${port}。Chrome がローカルネットワークへのアクセス許可を求めたら許可してください）。`
  }
}

/** 現在の設定値で設定ダイアログの入力欄を埋める */
function fillSettingsForm() {
  const urlInput = $('settings-openpiano-url')
  if (urlInput) urlInput.value = ui.openpianoUrl || ''
  const cfg = ui.mcpConfig || {}
  const mode = cfg.mode === 'http' ? 'http' : 'stdio'
  for (const radio of document.querySelectorAll('input[name="settings-mcp-mode"]')) {
    radio.checked = radio.value === mode
  }
  const launchSelect = $('settings-mcp-launch')
  if (launchSelect) {
    launchSelect.value = cfg.launch === 'repo' ? 'repo' : cfg.launch === 'embedded' ? 'embedded' : 'npx'
  }
  const dirInput = $('settings-openpiano-dir')
  if (dirInput) dirInput.value = cfg.openpianoDir || ''
  const portInput = $('settings-mcp-port')
  if (portInput) portInput.value = cfg.port != null ? String(cfg.port) : ''
  const httpInput = $('settings-mcp-http-url')
  if (httpInput) httpInput.value = cfg.httpUrl || ''
  const midiOutCheck = $('settings-midi-out')
  if (midiOutCheck) midiOutCheck.checked = !!ui.midiOut
  updateSettingsModeFields()
}

function showSettingsMessage(text, isError) {
  const el = $('settings-message')
  if (!el) return
  if (!text) {
    el.textContent = ''
    el.classList.add('hidden')
    el.classList.remove('error')
    return
  }
  el.textContent = text
  el.classList.toggle('error', !!isError)
  el.classList.remove('hidden')
}

// ---------------------------------------------------------------------------
// ライセンス・クレジット（トップバーの L ボタン → オーバーレイで表示）
//   GET /api/licenses が返す THIRD-PARTY-NOTICES.md を簡易 Markdown 変換して表示する
// ---------------------------------------------------------------------------
let licensesMarkdownCache = null
let licensesLoadPromise = null

function escapeLicenseHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** インライン Markdown（コード・リンク・太字・生 URL）を HTML にする。入力は HTML エスケープ済みで渡す */
function renderLicenseInline(escaped) {
  return escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    )
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // 生の URL をリンクにする（href 属性の中・コード内・タグ直後は対象外）
    .replace(
      /(^|[\s(（])(https?:\/\/[^\s()（）<>"。”]+)/g,
      '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>',
    )
}

/** THIRD-PARTY-NOTICES.md（見出し・段落・箇条書き・コードブロック・水平線）を表示用の HTML に変換する */
function renderLicensesMarkdown(markdown) {
  const lines = String(markdown || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
  const html = []
  let paragraph = []
  let list = []
  const flushParagraph = () => {
    if (!paragraph.length) return
    html.push(`<p>${renderLicenseInline(escapeLicenseHtml(paragraph.join(' ')))}</p>`)
    paragraph = []
  }
  const flushList = () => {
    if (!list.length) return
    html.push(
      `<ul>${list.map((item) => `<li>${renderLicenseInline(escapeLicenseHtml(item))}</li>`).join('')}</ul>`,
    )
    list = []
  }
  let i = 0
  while (i < lines.length) {
    const trimmed = lines[i].trim()
    if (trimmed.startsWith('```')) {
      flushParagraph()
      flushList()
      const code = []
      i += 1
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        code.push(lines[i])
        i += 1
      }
      i += 1 // 閉じフェンスを飛ばす
      html.push(`<pre><code>${escapeLicenseHtml(code.join('\n'))}</code></pre>`)
      continue
    }
    if (!trimmed) {
      flushParagraph()
      flushList()
      i += 1
      continue
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed)
    if (heading) {
      flushParagraph()
      flushList()
      const level = heading[1].length
      html.push(`<h${level}>${renderLicenseInline(escapeLicenseHtml(heading[2]))}</h${level}>`)
      i += 1
      continue
    }
    if (/^---+$/.test(trimmed)) {
      flushParagraph()
      flushList()
      html.push('<hr>')
      i += 1
      continue
    }
    if (/^-\s+/.test(trimmed)) {
      flushParagraph()
      list.push(trimmed.replace(/^-\s+/, ''))
      i += 1
      continue
    }
    paragraph.push(trimmed)
    i += 1
  }
  flushParagraph()
  flushList()
  return html.join('\n')
}

async function loadLicensesMarkdown() {
  if (licensesMarkdownCache != null) return licensesMarkdownCache
  if (!licensesLoadPromise) {
    licensesLoadPromise = (async () => {
      const res = await fetch('/api/licenses')
      const data = await res.json().catch(() => null)
      if (!res.ok || !data || !data.ok) {
        throw new Error((data && data.error) || `ライセンス情報を取得できませんでした（${res.status}）`)
      }
      licensesMarkdownCache = String(data.markdown || '')
      return licensesMarkdownCache
    })().finally(() => {
      licensesLoadPromise = null
    })
  }
  return licensesLoadPromise
}

async function openLicensesPopup() {
  const dialog = $('licenses-popup')
  if (!dialog || dialog.open) return
  const body = $('licenses-popup-body')
  if (body) body.innerHTML = '<p class="licenses-loading">読み込み中…</p>'
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
  try {
    const markdown = await loadLicensesMarkdown()
    if (body) {
      body.innerHTML = renderLicensesMarkdown(markdown)
      body.scrollTop = 0
    }
  } catch (err) {
    if (body) {
      body.innerHTML = `<p class="licenses-error">${escapeLicenseHtml(err instanceof Error ? err.message : String(err))}</p>`
    }
  }
}

function closeLicensesPopup() {
  const dialog = $('licenses-popup')
  if (!dialog) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

function openSettingsPopup() {
  fillSettingsForm()
  showSettingsMessage('', false)
  const dialog = $('settings-popup')
  if (!dialog || dialog.open) return
  if (typeof dialog.showModal === 'function') dialog.showModal()
  else dialog.setAttribute('open', '')
}

function closeSettingsPopup() {
  const dialog = $('settings-popup')
  if (!dialog) return
  if (typeof dialog.close === 'function') dialog.close()
  else dialog.removeAttribute('open')
}

/** 設定ダイアログ内の現在の MCP 接続状態を更新する（ポーリングのたびに呼ばれる） */
function renderSettingsStatus(data) {
  const el = $('settings-mcp-status')
  if (!el) return
  const m = (data && data.mcp) || {}
  const modeLabel =
    m.mode === 'http'
      ? 'HTTP'
      : m.launch === 'embedded'
        ? 'stdio (同梱)'
        : m.launch === 'npx'
          ? 'stdio (npx)'
          : 'stdio (リポジトリ)'
  if (m.connected) {
    el.className = 'settings-status ok'
    el.textContent = `現在の状態: 接続済み（${modeLabel}・OpenPiano タブ ${m.tabs}）`
    el.title = ''
  } else if (m.connecting) {
    el.className = 'settings-status warn'
    el.textContent = '現在の状態: MCP サーバーを起動中...（npx の初回ダウンロードは時間がかかることがあります）'
    el.title = ''
  } else if (m.ready) {
    el.className = 'settings-status warn'
    el.textContent = `現在の状態: MCP サーバーには接続済み（${modeLabel}）ですが、OpenPiano のタブが接続されていません`
    el.title = m.error || ''
  } else {
    el.className = 'settings-status bad'
    el.textContent = '現在の状態: 未接続（MCP サーバーに接続できていません）'
    el.title = m.error || ''
  }
}

/** 設定をサーバーへ送信する（保存＋必要なら MCP 再接続）。成功時は true */
async function submitMcpSettings(payload, successText) {
  const saveButton = $('settings-save')
  const resetButton = $('settings-reset')
  if (saveButton) {
    saveButton.disabled = true
    saveButton.textContent = payload.reset ? '戻しています...' : '保存して接続中...'
  }
  if (resetButton) resetButton.disabled = true
  showSettingsMessage('', false)
  try {
    const res = await api('/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      // 表示中のフォーマットを添えて、応答の settings をそのフォーマットの設定で返させる
      body: JSON.stringify({ ...payload, format: ui.format }),
    })
    if (!res.ok) {
      showSettingsMessage(res.error || '設定を保存できませんでした。', true)
      return false
    }
    ui.openpianoUrl = res.openpianoUrl || ui.openpianoUrl
    if (res.mcpConfig) ui.mcpConfig = res.mcpConfig
    if (res.defaults) ui.defaults = res.defaults
    const link = $('openpiano-external-link')
    if (link) {
      link.href = ui.openpianoUrl
      link.title = ui.openpianoUrl
    }
    fillSettingsForm()
    if (res.reconnectError) {
      showSettingsMessage(`設定は保存しましたが、MCP に接続できませんでした: ${res.reconnectError}`, true)
    } else if (res.reconnect) {
      showSettingsMessage(`${successText}（MCP に再接続しました）`, false)
    } else {
      showSettingsMessage(`${successText}。OpenPiano の URL を変えた場合は、新しい URL でタブを開き直してください。`, false)
    }
    const s = await fetchState()
    if (s) await applyState(s)
    return true
  } finally {
    if (saveButton) {
      saveButton.disabled = false
      saveButton.textContent = '保存して適用'
    }
    if (resetButton) resetButton.disabled = false
  }
}

async function saveMcpSettings() {
  const url = $('settings-openpiano-url').value.trim()
  const mode = settingsMode()
  const portRaw = $('settings-mcp-port').value.trim()
  await submitMcpSettings(
    {
      openpianoUrl: url,
      mcpMode: mode,
      mcpLaunch: settingsLaunch(),
      openpianoDir: $('settings-openpiano-dir').value.trim(),
      mcpPort: portRaw === '' ? null : Number(portRaw),
      mcpHttpUrl: $('settings-mcp-http-url').value.trim(),
    },
    '設定を保存しました',
  )
}

async function resetMcpSettings() {
  await submitMcpSettings({ reset: true }, '既定値に戻しました')
}

async function applyState(data) {
  if (Array.isArray(data.formats) && data.formats.length) ui.formats = data.formats
  if (data.format && data.format !== ui.format) {
    // サーバー側で正規化された（未知の形式だった場合は既定の NSF になる）
    ui.format = data.format
    saveFormat(data.format)
    ui.fileSig = ''
    ui.favSig = ''
    ui.selectedPath = null
    ui.nsf = null
    ui.selectedSong = null
  }
  renderFormatTabs()
  ui.baseDir = data.baseDir
  ui.files = data.files || []
  ui.defaults = data.defaults || ui.defaults
  ui.openpianoUrl = data.openpianoUrl || ui.openpianoUrl
  if (data.mcpConfig) ui.mcpConfig = data.mcpConfig
  if (data.embeddedViewer) ui.embeddedViewer = data.embeddedViewer

  const dirInput = $('dir-input')
  if (document.activeElement !== dirInput) dirInput.value = ui.baseDir
  const link = $('openpiano-external-link')
  if (link && link.href !== ui.openpianoUrl) {
    link.href = ui.openpianoUrl
    link.title = ui.openpianoUrl
  }

  const sig = ui.files.map((f) => f.path + ':' + f.bytes).join('|')
  if (sig !== ui.fileSig) {
    ui.fileSig = sig
    renderFiles()
  }

  const favList = data.favorites || []
  const favSig = favSignature(favList)
  if (favSig !== ui.favSig) applyFavorites(favList)

  const settings = data.settings || {}
  // MIDI 出力（midi💾）ボタンの表示同期
  if (typeof settings.midiOut === 'boolean') ui.midiOut = settings.midiOut
  applyMidiOutControls()

  // マスター音量・ベース音量・その他の音量スライダーの同期（ドラッグ中は上書きしない）
  const serverMaster =
    Number.isFinite(settings.masterVolume) ? settings.masterVolume : ui.masterVolume
  ui.masterVolume = serverMaster
  if (!ui.masterVolumeDragging) {
    const pct = Math.round(serverMaster * 100)
    const slider = $('master-volume-slider')
    if (Number(slider.value) !== pct) slider.value = String(pct)
    $('master-volume-value').textContent = `${pct}%`
  }
  const serverBass =
    Number.isFinite(settings.bassVolume) ? settings.bassVolume : ui.bassVolume
  const serverOther =
    Number.isFinite(settings.otherVolume) ? settings.otherVolume : ui.otherVolume
  ui.bassVolume = serverBass
  ui.otherVolume = serverOther
  if (!ui.bassVolumeDragging) {
    const pct = Math.round(serverBass * 100)
    const slider = $('bass-volume-slider')
    if (Number(slider.value) !== pct) slider.value = String(pct)
    $('bass-volume-value').textContent = `${pct}%`
  }
  if (!ui.otherVolumeDragging) {
    const pct = Math.round(serverOther * 100)
    const slider = $('other-volume-slider')
    if (Number(slider.value) !== pct) slider.value = String(pct)
    $('other-volume-value').textContent = `${pct}%`
  }
  // 原曲の音量（ピアノ側の音量とは独立）
  if (!ui.originalVolumeDragging && Number.isFinite(settings.originalVolume)) {
    ui.originalVolume = settings.originalVolume
    renderOriginalVolumeControl()
  }

  // 音の長さ倍率スライダーの同期（ドラッグ中は上書きしない）
  const serverDurationScale =
    data.settings && Number.isFinite(data.settings.durationScale)
      ? data.settings.durationScale
      : ui.durationScale
  ui.durationScale = serverDurationScale
  if (!ui.durationDragging) {
    const pct = Math.round(serverDurationScale * 100)
    const slider = $('duration-slider')
    if (Number(slider.value) !== pct) slider.value = String(pct)
    $('duration-value').textContent = `${pct}%`
  }

  // キーの上下スライダーの同期（ドラッグ中は上書きしない）
  const serverKeyTranspose = Number.isFinite(settings.keyTranspose)
    ? Math.round(settings.keyTranspose)
    : ui.keyTranspose
  ui.keyTranspose = serverKeyTranspose
  if (!ui.keyDragging) {
    const slider = $('key-slider')
    if (Number(slider.value) !== serverKeyTranspose) slider.value = String(serverKeyTranspose)
    $('key-value').textContent = formatKeyTranspose(serverKeyTranspose)
  }
  updatePopupKeyControl()

  // しきい値スライダーの同期（ドラッグ中は上書きしない）
  const serverThreshold = Number.isFinite(settings.lengthThreshold)
    ? settings.lengthThreshold
    : ui.lengthThreshold
  if (!ui.thresholdDragging) renderThresholdControl(serverThreshold)

  // ピアノ表現（自動強弱・サスティンペダル）の同期
  if (typeof settings.pianoExpression === 'boolean') ui.pianoExpression = settings.pianoExpression
  if (typeof settings.pianoDynamic === 'string') ui.pianoDynamic = settings.pianoDynamic
  if (Number.isFinite(settings.pianoContrast)) {
    ui.pianoContrast = Math.round(settings.pianoContrast)
  }
  if (typeof settings.sustainPedal === 'boolean') ui.sustainPedal = settings.sustainPedal
  if (typeof settings.pedalStyle === 'string') ui.pedalStyle = settings.pedalStyle
  if (Number.isFinite(settings.timingHumanizeMs)) {
    ui.timingHumanizeMs = Math.round(settings.timingHumanizeMs)
  }
  applyExpressionControls()

  // 音符整理（ディレイ除去・下降スイープ除去・同音再アタック分割・音量上昇の同音分割・微小音符の融合）の同期
  if (typeof settings.removeDelay === 'boolean') ui.removeDelay = settings.removeDelay
  if (typeof settings.removeDelayExpansion === 'boolean') {
    ui.removeDelayExpansion = settings.removeDelayExpansion
  }
  if (typeof settings.removeDecayEcho === 'boolean') {
    ui.removeDecayEcho = settings.removeDecayEcho
  }
  if (typeof settings.removeTomSweeps === 'boolean') ui.removeTomSweeps = settings.removeTomSweeps
  if (typeof settings.splitReattacks === 'boolean') ui.splitReattacks = settings.splitReattacks
  if (typeof settings.riseSplit === 'boolean') ui.riseSplit = settings.riseSplit
  if (typeof settings.riseSplitMode === 'string') ui.riseSplitMode = settings.riseSplitMode
  if (typeof settings.mergeMicroNotes === 'boolean') ui.mergeMicroNotes = settings.mergeMicroNotes
  applyDelayControls()

  // 自動曲送り・シャッフル再生・効果音除外・ループ回数の同期
  if (typeof settings.autoAdvance === 'boolean') ui.autoAdvance = settings.autoAdvance
  if (typeof settings.shufflePlay === 'boolean') ui.shufflePlay = settings.shufflePlay
  if (typeof settings.skipShortTracks === 'boolean') ui.skipShortTracks = settings.skipShortTracks
  if (settings.loopRepeats != null) ui.loopRepeats = settings.loopRepeats
  applyAutoAdvanceControls()

  // フェードアウトの同期
  if (typeof settings.fadeOut === 'boolean') ui.fadeOut = settings.fadeOut
  if (Number.isFinite(settings.fadeOutMs)) ui.fadeOutMs = settings.fadeOutMs
  applyFadeControls()

  // 再生キューを作り直すときの起点にする、現在サーバーで再生中（ロード中）の曲
  ui.playbackNsf = data.playback && data.playback.nsf ? data.playback.nsf : null
  ui.playbackSong = data.playback && data.playback.song != null ? Number(data.playback.song) : null

  // 自動曲送り・前へ／次へ・手動再生で再生中の曲が変わったら、選択中の曲とピアノロールを追従させる
  await syncSelectionToPlayback(data.playback)

  // 内蔵ビューア／背面 OpenPiano の接続先（MCP ポート・設定の OpenPiano URL・内蔵 dist の有無）が変わったら読み込み直す
  if (ui.dockOpen && ui.dockFrameUrl && ui.dockFrameUrl !== desiredPianoDockUrl()) {
    loadPianoDockFrame(true)
  }

  renderStatus(data)
  renderSettingsStatus(data)
}

// ---------------------------------------------------------------------------
// OpenPiano 内蔵ビューア（画面下部の背面レイヤー・シネマティック表示）
//   OpenPiano のページを画面全体（100vw × 100vh）の背面（z-index: 0）に敷き、
//   メイン画面（z-index: 1）を上半分に収める。下半分にピアノ画面が見える。
// ---------------------------------------------------------------------------
const DOCK_OPEN_STORAGE_KEY = 'nsf2openpiano.dock'
const OPENPIANO_MAIN_BOTTOM_STORAGE_KEY = 'nsf2openpiano.mainPaneBottom'

/** メイン画面（topbar + layout）を上半分に収めるため、トップバーの実測高さを CSS 変数に入れる */
function syncOpenPianoTopbarHeight() {
  const topbar = document.querySelector('.topbar')
  if (!topbar) return
  document.documentElement.style.setProperty(
    '--openpiano-topbar-h',
    `${Math.max(0, Math.round(topbar.getBoundingClientRect().height))}px`,
  )
}

/** メイン画面の下限（画面の上からの px）を、トップバー + 最小 220px 〜 画面下端 - 120px に収める */
function clampOpenPianoMainBottom(px) {
  const topbar = document.querySelector('.topbar')
  const topbarH = topbar ? topbar.getBoundingClientRect().height : 80
  const min = Math.round(topbarH + 220)
  const max = Math.max(min, Math.round(window.innerHeight - 120))
  const value = Number(px)
  if (!Number.isFinite(value)) {
    return Math.max(min, Math.min(max, Math.round(window.innerHeight * 0.5)))
  }
  return Math.max(min, Math.min(max, Math.round(value)))
}

/** 保存されたメイン画面の下限（px）。未設定なら null */
function loadOpenPianoMainBottom() {
  try {
    const saved = Number(localStorage.getItem(OPENPIANO_MAIN_BOTTOM_STORAGE_KEY))
    if (Number.isFinite(saved) && saved > 0) return saved
  } catch {
    // 読めなくても既定（50%）のまま
  }
  return null
}

/** メイン画面の下限を設定する（CSS 変数 --openpiano-main-bottom。境界ハンドルの位置と layout の高さに使う） */
function setOpenPianoMainBottom(px, { save = false } = {}) {
  const value = clampOpenPianoMainBottom(px)
  ui.mainPaneBottom = value
  document.documentElement.style.setProperty('--openpiano-main-bottom', `${value}px`)
  if (save) {
    try {
      localStorage.setItem(OPENPIANO_MAIN_BOTTOM_STORAGE_KEY, String(value))
    } catch {
      // 保存できなくても動作は続ける
    }
  }
  return value
}

/** メイン画面の下限を初期値（画面の 50%）に戻す（境界ハンドルのダブルクリック） */
function resetOpenPianoMainBottom() {
  setOpenPianoMainBottom(window.innerHeight * 0.5, { save: true })
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
}

/** MCP ブリッジのポート（OpenPiano の ?mcp= に渡す） */
function openPianoBridgePort() {
  const ev = ui.embeddedViewer || {}
  if (Number.isInteger(ev.bridgePort) && ev.bridgePort > 0) return ev.bridgePort
  if (Number.isInteger(ui.mcpConfig && ui.mcpConfig.port) && ui.mcpConfig.port > 0) return ui.mcpConfig.port
  return 4177
}

function embeddedOpenPianoUrl() {
  const ev = ui.embeddedViewer || {}
  const base = ev.path || '/openpiano/'
  // ?mcp=<ブリッジポート> で MCP に接続、?cinema=1 で最初からシネマティックフレーム、
  // ?camera=pov で初期カメラを First person、?cinemaAlign=bottom でシネマティックフレームを下端に寄せる
  return `${base}?mcp=${openPianoBridgePort()}&cinema=1&camera=pov&cinemaAlign=bottom`
}

/**
 * 公開サイト／設定の OpenPiano URL（デスクトップ版で内蔵 dist が無いときに背面ウィンドウで開く）。
 * 配布版（ポータブル・インストーラ）は openpiano の Web ビルドを持たない想定なので、
 * openpiano.net などの URL に ?mcp=<ブリッジポート> を付けて HTTP で接続する。
 */
function externalOpenPianoUrl() {
  const base = ui.openpianoUrl || PUBLIC_OPENPIANO_URL
  try {
    const url = new URL(base)
    url.searchParams.set('mcp', String(openPianoBridgePort()))
    return url.href
  } catch {
    return PUBLIC_OPENPIANO_URL
  }
}

// 2 ウィンドウ方式の main が未対応（古い main のまま GUI だけリロードした等）で失敗したら iframe に戻す
let nativeBackdropUnavailable = false

/** デスクトップ版の 2 ウィンドウ方式（背面 OpenPiano = 別ウィンドウ）が使えるか */
function isNativeBackdrop() {
  if (nativeBackdropUnavailable) return false
  const desktop = window.nsf2opDesktop
  return !!(desktop && desktop.isNativeWindow && typeof desktop.openPianoBackdrop === 'function')
}

/**
 * 背面に開くべき OpenPiano の URL。
 * - デスクトップ版: 内蔵 dist があれば内蔵ビューア（絶対 URL）、無ければ設定の OpenPiano URL
 *   （既定は公開サイト https://openpiano.net/?mcp=<port>）を背面ウィンドウで開く
 * - ブラウザ版: 内蔵 dist があれば iframe 用の相対 URL、無ければ ''（内蔵ビューア利用不可）
 */
function desiredPianoDockUrl() {
  const ev = ui.embeddedViewer || {}
  if (isNativeBackdrop()) {
    return ev.available === false
      ? externalOpenPianoUrl()
      : new URL(embeddedOpenPianoUrl(), location.origin).href
  }
  return ev.available === false ? '' : embeddedOpenPianoUrl()
}

function loadPianoDockFrame(force = false) {
  const url = desiredPianoDockUrl()
  if (!url) {
    ui.dockFrameUrl = ''
    updatePianoDockStatus(null)
    return
  }
  if (isNativeBackdrop()) {
    // デスクトップ版: iframe ではなく背面の別ウィンドウで OpenPiano を開く（同じ URL なら再読込しない）
    if (!force && ui.dockFrameUrl === url) return
    ui.dockFrameUrl = url
    window.nsf2opDesktop
      .openPianoBackdrop(url)
      .then((res) => {
        if (res && res.ok === false) throw new Error('native backdrop unavailable')
      })
      .catch(() => {
        // main が 2 ウィンドウ方式に未対応のときは従来の iframe 表示にフォールバックする
        if (!ui.dockOpen || !isNativeBackdrop()) return
        nativeBackdropUnavailable = true
        ui.dockFrameUrl = ''
        const dock = $('openpiano-dock')
        if (dock) dock.classList.remove('hidden')
        loadPianoDockFrame(false)
      })
    updatePianoDockStatus(null)
    return
  }
  const frame = $('openpiano-frame')
  if (!frame) return
  if (!force && ui.dockFrameUrl === url && frame.getAttribute('src')) return
  ui.dockFrameUrl = url
  if (force && frame.getAttribute('src') === url) {
    // 同じ URL の再読み込み
    try {
      frame.contentWindow.location.reload()
      return
    } catch {
      // クロスオリジン等で触れない場合は src を張り直す
    }
  }
  frame.src = url
  updatePianoDockStatus(null)
}

function syncPianoDockToggleButton() {
  const toggle = $('openpiano-toggle')
  const extra = $('openpiano-extra')
  if (extra) extra.classList.toggle('hidden', !ui.dockOpen)
  if (!toggle) return
  toggle.setAttribute('aria-pressed', String(!!ui.dockOpen))
  toggle.textContent = ui.dockOpen ? '🎬 OpenPiano を隠す' : '🎬 OpenPiano を開く'
  toggle.title = ui.dockOpen
    ? 'OpenPiano の背面レイヤーを隠す（メイン画面を全画面に戻す）'
    : '画面下のレイヤーに OpenPiano を開く'
}

function savePianoDockOpen(open) {
  try {
    localStorage.setItem(DOCK_OPEN_STORAGE_KEY, open ? '1' : '0')
  } catch {
    // 保存できなくても動作は続ける
  }
}

function openPianoDock() {
  const dock = $('openpiano-dock')
  if (!dock) return
  // デスクトップ版は iframe を使わず、背面の別ウィンドウに OpenPiano を開く
  if (!isNativeBackdrop()) dock.classList.remove('hidden')
  document.body.classList.add('openpiano-open')
  document.documentElement.classList.add('openpiano-open')
  ui.dockOpen = true
  savePianoDockOpen(true)
  syncOpenPianoTopbarHeight()
  // メイン画面の下限（前回ドラッグで決めた位置、未設定なら 50%）
  setOpenPianoMainBottom(loadOpenPianoMainBottom() ?? window.innerHeight * 0.5)
  syncPianoDockToggleButton()
  loadPianoDockFrame(false)
  updatePianoDockStatus(null)
  syncWindowShape(true)
  // メイン画面の高さが変わったので、横型ピアノロールなどの寸法を再計算させる
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'))
    syncWindowShape(true)
  })
}

function closePianoDock() {
  const dock = $('openpiano-dock')
  if (!dock) return
  if (isNativeBackdrop()) {
    // 背面の OpenPiano ウィンドウを閉じる。
    // 次に開くときは同じウィンドウを作り直すので、読み込み済み URL の記録もクリアする
    window.nsf2opDesktop.closePianoBackdrop().catch(() => {})
    ui.dockFrameUrl = ''
  }
  dock.classList.add('hidden')
  document.body.classList.remove('openpiano-open')
  document.documentElement.classList.remove('openpiano-open')
  ui.dockOpen = false
  savePianoDockOpen(false)
  syncPianoDockToggleButton()
  updatePianoDockStatus(null)
  // 形状を解除して通常のウィンドウに戻す
  syncWindowShape(true)
  requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
}

function togglePianoDock() {
  if (ui.dockOpen) closePianoDock()
  else openPianoDock()
}

// デスクトップ版: 背面 OpenPiano の接続が切れたまま戻らないとき、自動で再読み込みする
const BACKDROP_AUTO_RELOAD_WAIT_MS = 15000
const BACKDROP_AUTO_RELOAD_COOLDOWN_MS = 30000
let backdropDisconnectedSince = 0
let backdropLastAutoReloadAt = 0

function maybeAutoReloadBackdrop(data) {
  if (!isNativeBackdrop()) return
  if (!ui.dockOpen || !ui.dockFrameUrl) {
    backdropDisconnectedSince = 0
    return
  }
  const mcp = (data && data.mcp) || {}
  // 接続済み・MCP 起動中・MCP 未準備（サーバーが落ちている）のときは再読み込みしても戻らない
  if (mcp.connected || mcp.connecting || !mcp.ready) {
    backdropDisconnectedSince = 0
    return
  }
  const now = Date.now()
  if (!backdropDisconnectedSince) {
    backdropDisconnectedSince = now
    return
  }
  if (now - backdropDisconnectedSince < BACKDROP_AUTO_RELOAD_WAIT_MS) return
  if (now - backdropLastAutoReloadAt < BACKDROP_AUTO_RELOAD_COOLDOWN_MS) return
  backdropLastAutoReloadAt = now
  backdropDisconnectedSince = 0
  window.nsf2opDesktop.reloadPianoBackdrop().catch(() => {})
}

/** 内蔵ビューアのステータス表示（900ms ごとの状態更新から呼ばれる） */
function updatePianoDockStatus(data) {
  const el = $('openpiano-dock-status')
  if (!el) return
  const ev = ui.embeddedViewer || {}
  if (ev.available === false && !isNativeBackdrop()) {
    el.className = 'openpiano-dock-status bad'
    el.textContent = '内蔵ビューア利用不可'
    el.title =
      'openpiano/dist がありません。openpiano で vite build --base=/openpiano/ を実行するか、環境変数 NSF2OP_OPENPIANO_DIST でビルド済みディレクトリを指定してください'
    return
  }
  el.title = ''
  const mcp = (data && data.mcp) || (ui.lastState && ui.lastState.mcp) || {}
  if (data) ui.lastState = data
  if (!ui.dockOpen) {
    el.className = 'openpiano-dock-status'
    el.textContent = '閉じています'
    return
  }
  if (!ui.dockFrameUrl) {
    el.className = 'openpiano-dock-status'
    el.textContent = '未読込'
    return
  }
  if (mcp.connected) {
    const tabs = Number(mcp.tabs) || 1
    if (tabs > 1) {
      el.className = 'openpiano-dock-status warn'
      el.textContent = `接続済み（タブ ${tabs}）— 別タブを閉じて`
      el.title = `OpenPiano が ${tabs} タブ・ウィンドウで開いています。再生の送信先が別タブになることがあるので、別タブで開いている OpenPiano は閉じてください`
    } else {
      el.className = 'openpiano-dock-status ok'
      el.textContent = '接続済み'
      el.title = 'OpenPiano に接続済み'
    }
  } else if (mcp.connecting) {
    el.className = 'openpiano-dock-status warn'
    el.textContent = 'MCP 起動中…'
    el.title = 'MCP サーバーを起動しています'
  } else {
    el.className = 'openpiano-dock-status'
    el.textContent = '接続待ち…'
    el.title = 'OpenPiano を読み込み・接続待ちです'
  }
  if (data) maybeAutoReloadBackdrop(data)
}

function bindPianoDock() {
  const toggle = $('openpiano-toggle')
  if (toggle) toggle.addEventListener('click', togglePianoDock)
  const reloadBtn = $('openpiano-dock-reload')
  if (reloadBtn) {
    reloadBtn.addEventListener('click', () => {
      // デスクトップ版は背面の OpenPiano ウィンドウを再読み込みする
      if (isNativeBackdrop()) {
        window.nsf2opDesktop.reloadPianoBackdrop().catch(() => {})
        return
      }
      loadPianoDockFrame(true)
    })
  }

  const frame = $('openpiano-frame')
  if (frame) {
    frame.addEventListener('load', () => {
      // 読み込み完了後に状態を取り直す（接続済み表示を早める）
      if (ui.dockFrameUrl) {
        fetchState().then((s) => {
          if (s) applyState(s)
        })
      }
    })
  }

  // ウィンドウサイズが変わったら、上部に収める layout の計算用にトップバーの高さと下限位置を更新する
  window.addEventListener('resize', () => {
    syncOpenPianoTopbarHeight()
    // ドラッグ中はドラッグ側が下限位置を管理するので触らない
    if (ui.dockOpen && !document.body.classList.contains('openpiano-resizing')) {
      setOpenPianoMainBottom(loadOpenPianoMainBottom() ?? window.innerHeight * 0.5)
    }
    // デスクトップ版: ウィンドウサイズが変わったら透過部分の形状も合わせ直す
    syncWindowShape(true)
  })

  // メイン画面と OpenPiano の境界ドラッグ（下へドラッグでメイン画面が大きくなる）
  const boundary = $('openpiano-boundary')
  if (boundary) {
    let dragging = false
    let startY = 0
    let startBottom = 0
    boundary.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      dragging = true
      startY = e.clientY
      startBottom = ui.mainPaneBottom ?? window.innerHeight * 0.5
      boundary.classList.add('dragging')
      document.body.classList.add('openpiano-resizing')
      try {
        boundary.setPointerCapture(e.pointerId)
      } catch {
        // 合成イベントなどで取れなくてもよい
      }
      e.preventDefault()
    })
    boundary.addEventListener('pointermove', (e) => {
      if (!dragging) return
      setOpenPianoMainBottom(startBottom + (e.clientY - startY))
      // デスクトップ版: 境界の移動に合わせて透過部分の形状を更新する
      syncWindowShape(true)
      // 横型ピアノロールなどの寸法を再計算させる（既存 resize ハンドラはデバウンス済み）
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    })
    const finish = (e) => {
      if (!dragging) return
      dragging = false
      boundary.classList.remove('dragging')
      document.body.classList.remove('openpiano-resizing')
      try {
        boundary.releasePointerCapture(e.pointerId)
      } catch {
        // 取得していない場合は無視
      }
      setOpenPianoMainBottom(ui.mainPaneBottom, { save: true })
      syncWindowShape(true)
      requestAnimationFrame(() => window.dispatchEvent(new Event('resize')))
    }
    boundary.addEventListener('pointerup', finish)
    boundary.addEventListener('pointercancel', finish)
    // ダブルクリックで初期値（画面の 50%）に戻す
    boundary.addEventListener('dblclick', resetOpenPianoMainBottom)
  }

  syncOpenPianoTopbarHeight()
  syncPianoDockToggleButton()
  syncWindowShape(true)
}

// ---------------------------------------------------------------------------
// デスクトップ版（案2: 透明 GUI ウィンドウ + 背面 OpenPiano ウィンドウ）のウィンドウ形状
//   GUI が見えている領域（トップバー・4列パネル・境界ハンドル・ダイアログ・ヘルプ）だけを
//   OS のウィンドウ形状（setShape）に残し、それ以外の透過部分は描画もクリックも
//   背面の OpenPiano へ通す。OpenPiano を閉じているときは形状を解除する。
// ---------------------------------------------------------------------------
let lastWindowShapeJson = ''

/** 形状に残す矩形リスト（null = 形状解除） */
function windowShapeRects() {
  if (!ui.dockOpen) return null
  const vw = window.innerWidth
  const vh = window.innerHeight
  // モーダル（dialog）が開いているときは backdrop を画面全体に描くので全画面形状にする
  if (document.querySelector('dialog[open]')) return [{ x: 0, y: 0, width: vw, height: vh }]
  const rects = []
  const pushRect = (left, top, right, bottom) => {
    const x = Math.max(0, Math.floor(left))
    const y = Math.max(0, Math.floor(top))
    const r = Math.min(vw, Math.ceil(right))
    const b = Math.min(vh, Math.ceil(bottom))
    if (r - x < 1 || b - y < 1) return
    rects.push({ x, y, width: r - x, height: b - y })
  }
  const push = (el) => {
    if (!el) return
    const r = el.getBoundingClientRect()
    if (r.width < 1 || r.height < 1) return
    pushRect(r.left, r.top, r.right, r.bottom)
  }
  push(document.querySelector('.topbar'))
  push(document.querySelector('.layout'))
  push($('openpiano-boundary'))
  // ウィンドウ端のリサイズゾーン（幅 5px）を形状に含める。透過部分の端でも掴めるように 6px の帯を残す
  if (!document.body.classList.contains('window-maximized')) {
    pushRect(0, 0, vw, 6)
    pushRect(0, vh - 6, vw, vh)
    pushRect(0, 0, 6, vh)
    pushRect(vw - 6, 0, vw, vh)
  }
  // ? ボタンのヘルプ（fixed のツールチップ）が出ているときはそれも残す
  const tip = $('help-tooltip')
  if (tip && tip.classList.contains('visible')) push(tip)
  return rects.length ? rects : null
}

/** ウィンドウ形状を計算し、変わったときだけ main に送る（null = 形状解除） */
function syncWindowShape(force = false) {
  const desktop = window.nsf2opDesktop
  if (!isNativeBackdrop() || typeof desktop.setWindowShape !== 'function') return
  const rects = windowShapeRects()
  const json = JSON.stringify(rects)
  if (!force && json === lastWindowShapeJson) return
  lastWindowShapeJson = json
  desktop.setWindowShape(rects)
}

/** 端ドラッグによる自前リサイズ（透過ウィンドウでは OS のリサイズ枠が効かないため） */
function bindWindowResizeZones() {
  const desktop = window.nsf2opDesktop
  if (!desktop || typeof desktop.resizeWindowStart !== 'function') return
  for (const zone of document.querySelectorAll('.resize-zone')) {
    zone.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return
      const dir = zone.dataset.dir
      if (!dir) return
      e.preventDefault()
      desktop.resizeWindowStart(dir, e.screenX, e.screenY)
      document.body.classList.add('window-resizing', `resize-${dir}`)
      try {
        zone.setPointerCapture(e.pointerId)
      } catch {
        // 合成イベントなどで取れなくてもよい
      }
      const onMove = (ev) => desktop.resizeWindowMove(ev.screenX, ev.screenY)
      const onUp = () => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        window.removeEventListener('pointercancel', onUp)
        document.body.classList.remove('window-resizing', `resize-${dir}`)
        desktop.resizeWindowEnd()
        syncWindowShape(true)
      }
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
      window.addEventListener('pointercancel', onUp)
    })
  }
}

/** デスクトップ版（フレームレスウィンドウ）の操作ボタンと形状の更新を結びつける */
function bindNativeWindow() {
  const desktop = window.nsf2opDesktop
  if (!desktop || !desktop.isNativeWindow) return
  document.body.classList.add('desktop-app')

  // トップバー右端の最小化・最大化・閉じる
  const bindControl = (id, action) => {
    const el = $(id)
    if (el) el.addEventListener('click', () => desktop.windowControl(action))
  }
  bindControl('window-minimize', 'minimize')
  bindControl('window-maximize', 'toggle-maximize')
  bindControl('window-close', 'close')
  const maximizeBtn = $('window-maximize')
  if (maximizeBtn && typeof desktop.onWindowMaximized === 'function') {
    desktop.onWindowMaximized((maximized) => {
      maximizeBtn.title = maximized ? '元に戻す' : '最大化'
      maximizeBtn.setAttribute('aria-label', maximizeBtn.title)
      maximizeBtn.classList.toggle('maximized', maximized)
      document.body.classList.toggle('window-maximized', maximized)
      requestAnimationFrame(() => syncWindowShape(true))
    })
  }
  bindWindowResizeZones()

  // ダイアログの開閉で形状を即時更新（backdrop を含む全画面形状にする）
  for (const dialog of document.querySelectorAll('dialog')) {
    if (typeof MutationObserver === 'function') {
      new MutationObserver(() => syncWindowShape(true)).observe(dialog, {
        attributes: true,
        attributeFilter: ['open'],
      })
    }
  }
  // 安全ネット: レイアウトやヘルプ表示の変化を 150ms ごとに拾って形状を揃える
  setInterval(() => syncWindowShape(false), 150)
}

/** 前回開いていたら開いた状態で復元する（サーバー状態を受け取った後に呼ぶ） */
function restorePianoDock() {
  let saved = null
  try {
    saved = localStorage.getItem(DOCK_OPEN_STORAGE_KEY)
  } catch {
    // 読めなくても既定（閉じた状態）のまま
  }
  if (saved === '1') openPianoDock()
  else syncPianoDockToggleButton()
}

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------
function bindEvents() {
  // 右上の設定ボタン → 設定ダイアログ（OpenPiano と接続する URL・MCP 接続）
  const settingsButton = $('settings-button')
  if (settingsButton) settingsButton.addEventListener('click', openSettingsPopup)
  // 設定の右の L ボタン → ライセンス・クレジットのオーバーレイ
  const licensesButton = $('licenses-button')
  if (licensesButton) licensesButton.addEventListener('click', openLicensesPopup)
  const licensesPopup = $('licenses-popup')
  if (licensesPopup) {
    const licensesClose = $('licenses-popup-close')
    if (licensesClose) licensesClose.addEventListener('click', closeLicensesPopup)
    licensesPopup.addEventListener('click', (e) => {
      if (e.target === licensesPopup) closeLicensesPopup()
    })
  }
  const settingsPopup = $('settings-popup')
  if (settingsPopup) {
    const settingsClose = $('settings-popup-close')
    if (settingsClose) settingsClose.addEventListener('click', closeSettingsPopup)
    settingsPopup.addEventListener('click', (e) => {
      if (e.target === settingsPopup) closeSettingsPopup()
    })
  }
  for (const radio of document.querySelectorAll('input[name="settings-mcp-mode"]')) {
    radio.addEventListener('change', updateSettingsModeFields)
  }
  const settingsPort = $('settings-mcp-port')
  if (settingsPort) settingsPort.addEventListener('input', updateSettingsModeFields)
  const settingsLaunchSelect = $('settings-mcp-launch')
  if (settingsLaunchSelect) settingsLaunchSelect.addEventListener('change', updateSettingsModeFields)
  const presetLocal = $('settings-preset-local')
  if (presetLocal) {
    presetLocal.addEventListener('click', () => {
      const urlInput = $('settings-openpiano-url')
      if (urlInput) urlInput.value = (ui.defaults && ui.defaults.openpianoUrl) || 'http://127.0.0.1:5173/'
    })
  }
  const presetPublic = $('settings-preset-public')
  if (presetPublic) {
    presetPublic.addEventListener('click', () => {
      const urlInput = $('settings-openpiano-url')
      if (urlInput) urlInput.value = PUBLIC_OPENPIANO_URL
    })
  }
  const settingsMidiOut = $('settings-midi-out')
  if (settingsMidiOut) {
    settingsMidiOut.addEventListener('change', (e) => setMidiOut(e.target.checked))
  }
  const settingsSave = $('settings-save')
  if (settingsSave) settingsSave.addEventListener('click', saveMcpSettings)
  const settingsReset = $('settings-reset')
  if (settingsReset) settingsReset.addEventListener('click', resetMcpSettings)

  // 音声保留の案内ポップアップ（OK・背景クリック・Esc で閉じる）
  const soundHeldPopup = $('sound-held-popup')
  if (soundHeldPopup) {
    const soundHeldClose = $('sound-held-popup-close')
    if (soundHeldClose) soundHeldClose.addEventListener('click', closeSoundHeldPopup)
    soundHeldPopup.addEventListener('click', (e) => {
      if (e.target === soundHeldPopup) closeSoundHeldPopup()
    })
  }

  // 「midi💾」ボタン: 選択中の曲を標準 MIDI ファイル（.mid）で保存
  $('midi-export-button').addEventListener('click', exportMidi)

  // ピアノロールの拡大ポップアップ（「⤢ 拡大」で開き、✕・背景クリック・Esc で閉じる）
  const expandButton = $('pianoroll-expand')
  if (expandButton) expandButton.addEventListener('click', openPianoRollPopup)
  // ピアノロールの横方向ズームボタン（小ロール・拡大ポップアップ）
  const zoomButtons = [
    ['pianoroll-zoom-in', 'small', PIANOROLL_BUTTON_ZOOM_STEP],
    ['pianoroll-zoom-out', 'small', 1 / PIANOROLL_BUTTON_ZOOM_STEP],
    ['pianoroll-large-zoom-in', 'large', PIANOROLL_BUTTON_ZOOM_STEP],
    ['pianoroll-large-zoom-out', 'large', 1 / PIANOROLL_BUTTON_ZOOM_STEP],
  ]
  for (const [id, name, factor] of zoomButtons) {
    const button = $(id)
    if (button) button.addEventListener('click', () => zoomPianoRollBy(name, factor))
  }
  const popup = $('pianoroll-popup')
  if (popup) {
    const closeButton = $('pianoroll-popup-close')
    if (closeButton) closeButton.addEventListener('click', closePianoRollPopup)
    popup.addEventListener('click', (e) => {
      if (e.target === popup) closePianoRollPopup()
    })
  }
  // 拡大ポップアップの再生/停止ボタン・キー変更ボタン（通常の再生パネル・キースライダーと同じ処理）
  const popupPlay = $('pianoroll-popup-play')
  if (popupPlay) popupPlay.addEventListener('click', () => togglePlayback())
  const popupStop = $('pianoroll-popup-stop')
  if (popupStop) {
    popupStop.addEventListener('click', () => {
      stopOriginal()
      control('stop')
    })
  }
  // 拡大ポップアップの前へ／次へ・自動曲送り・シャッフル再生（通常の再生パネルと同じ処理）
  const popupPrev = $('pianoroll-popup-prev')
  if (popupPrev) {
    popupPrev.addEventListener('click', () => {
      if (!ui.busy) control('prev')
    })
  }
  const popupNext = $('pianoroll-popup-next')
  if (popupNext) {
    popupNext.addEventListener('click', () => {
      if (!ui.busy) control('next')
    })
  }
  const popupAuto = $('pianoroll-popup-auto-advance')
  if (popupAuto) {
    popupAuto.addEventListener('click', () => {
      setAutoAdvance({ autoAdvance: !ui.autoAdvance })
    })
  }
  const popupShuffle = $('pianoroll-popup-shuffle')
  if (popupShuffle) {
    popupShuffle.addEventListener('click', () => {
      if (!ui.autoAdvance) return
      setAutoAdvance({ shufflePlay: !ui.shufflePlay })
    })
  }
  const popupKeyDown = $('pianoroll-popup-key-down')
  if (popupKeyDown) {
    popupKeyDown.addEventListener('click', () => {
      const next = Math.max(-12, ui.keyTranspose - 1)
      if (next !== ui.keyTranspose) setKeyTranspose(next)
    })
  }
  const popupKeyUp = $('pianoroll-popup-key-up')
  if (popupKeyUp) {
    popupKeyUp.addEventListener('click', () => {
      const next = Math.min(12, ui.keyTranspose + 1)
      if (next !== ui.keyTranspose) setKeyTranspose(next)
    })
  }

  // 「読込」ボタンはフォルダ選択ダイアログを開く（パスを直接入力して Enter でも変更できる）
  $('dir-button').addEventListener('click', pickDir)
  $('dir-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') changeDir()
  })

  // ファイル一覧の文字列検索（リアルタイム絞り込み・× ボタンや Esc でクリア）
  const onFileSearch = (e) => {
    ui.fileSearch = e.target.value
    renderFiles({ resetScroll: true })
  }
  const clearFileSearch = () => {
    ui.fileSearch = ''
    $('file-search').value = ''
    renderFiles({ resetScroll: true })
    $('file-search').focus()
  }
  $('file-search').addEventListener('input', onFileSearch)
  $('file-search').addEventListener('search', onFileSearch)
  $('file-search').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault()
      clearFileSearch()
    }
  })
  $('file-search-clear').addEventListener('click', clearFileSearch)
  $('play-button').addEventListener('click', togglePlayback)
  $('stop-button').addEventListener('click', () => {
    stopOriginal()
    control('stop')
  })
  // 原曲（NSF の音）の再生／停止
  $('original-button').addEventListener('click', toggleOriginal)
  // GUI 透過（80% 透過 = 不透明度 20%）のトグル
  $('gui-transparent-toggle').addEventListener('click', toggleGuiTransparent)
  applyGuiTransparent(loadGuiTransparent())
  // ホバープレビュー（曲にマウスを乗せたときのロール表示）の ON/OFF スイッチ
  $('hover-preview-toggle').addEventListener('click', toggleHoverPreview)
  applyHoverPreview(loadHoverPreview())
  $('original-audio').addEventListener('ended', () => {
    // ピアノが再生中なら、次の同期で位置を合わせて裏再生を続ける
    if (!ui.playing) stopOriginal()
  })
  $('original-audio').addEventListener('error', () => {
    const wasActive = originalAudio.active
    stopOriginal()
    if (wasActive) showMessage('原曲を再生できませんでした。', true)
  })

  // 曲リストのタブ切り替え（すべての曲 / お気に入り）
  $('tab-all').addEventListener('click', () => switchTab('all'))
  $('tab-favorites').addEventListener('click', () => switchTab('favorites'))

  // お気に入りの並び順（追加順 / A-Z）
  $('fav-sort-added').addEventListener('click', () => setFavSort('added'))
  $('fav-sort-az').addEventListener('click', () => setFavSort('az'))

  // ピアノ表現（piano-velocity による自動強弱・サスティンペダル）
  $('piano-expression-check').addEventListener('change', (e) => {
    setExpression({ pianoExpression: e.target.checked })
  })
  $('piano-dynamic-select').addEventListener('change', (e) => {
    setExpression({ pianoDynamic: e.target.value })
  })
  // 強弱コントラスト（-30〜+30%。選んだ強弱に対する変化幅の倍率）
  const pianoContrastSlider = $('piano-contrast-slider')
  if (pianoContrastSlider) {
    pianoContrastSlider.addEventListener('input', () => {
      ui.pianoContrastDragging = true
      const v = Number(pianoContrastSlider.value)
      ui.pianoContrast = v
      $('piano-contrast-value').textContent = formatContrastValue(v)
    })
    pianoContrastSlider.addEventListener('change', () => {
      const v = Number(pianoContrastSlider.value)
      ui.pianoContrastDragging = false
      setExpression({ pianoContrast: v })
    })
  }
  $('sustain-pedal-check').addEventListener('change', (e) => {
    setExpression({ sustainPedal: e.target.checked })
  })
  $('pedal-style-select').addEventListener('change', (e) => {
    setExpression({ pedalStyle: e.target.value })
  })
  // アタック揺らぎ（ヒューマナイズ）スライダー
  const timingHumanizeSlider = $('timing-humanize-slider')
  if (timingHumanizeSlider) {
    timingHumanizeSlider.addEventListener('input', () => {
      ui.timingHumanizeDragging = true
      const ms = Number(timingHumanizeSlider.value)
      ui.timingHumanizeMs = ms
      $('timing-humanize-value').textContent = `${ms}ms`
    })
    timingHumanizeSlider.addEventListener('change', () => {
      const ms = Number(timingHumanizeSlider.value)
      ui.timingHumanizeDragging = false
      setExpression({ timingHumanizeMs: ms })
    })
  }

  // 音符整理（ディレイ除去・同音再アタック分割・微小音符の融合）
  $('remove-delay-check').addEventListener('change', (e) => {
    setNoteEdit({ removeDelay: e.target.checked })
  })
  const expDelayCheck = $('remove-delay-expansion-check')
  if (expDelayCheck) {
    expDelayCheck.addEventListener('change', (e) => {
      setNoteEdit({ removeDelayExpansion: e.target.checked })
    })
  }
  const decayEchoCheck = $('remove-decay-echo-check')
  if (decayEchoCheck) {
    decayEchoCheck.addEventListener('change', (e) => {
      setNoteEdit({ removeDecayEcho: e.target.checked })
    })
  }
  $('remove-tom-sweeps-check').addEventListener('change', (e) => {
    setNoteEdit({ removeTomSweeps: e.target.checked })
  })
  $('split-reattacks-check').addEventListener('change', (e) => {
    setNoteEdit({ splitReattacks: e.target.checked })
  })
  $('rise-split-check').addEventListener('change', (e) => {
    setNoteEdit({ riseSplit: e.target.checked })
  })
  $('rise-split-mode-select').addEventListener('change', (e) => {
    setNoteEdit({ riseSplitMode: e.target.value })
  })
  $('merge-micro-notes-check').addEventListener('change', (e) => {
    setNoteEdit({ mergeMicroNotes: e.target.checked })
  })

  // 前へ／次へ（再生キューの順に移動）
  $('prev-button').addEventListener('click', () => {
    if (!ui.busy) control('prev')
  })
  $('next-button').addEventListener('click', () => {
    if (!ui.busy) control('next')
  })

  // 自動曲送り・シャッフル再生のトグルボタン（再生ボタンの枠）と、効果音除外・ループ回数
  $('auto-advance-toggle').addEventListener('click', () => {
    setAutoAdvance({ autoAdvance: !ui.autoAdvance })
  })
  $('shuffle-play-toggle').addEventListener('click', () => {
    if (!ui.autoAdvance) return
    setAutoAdvance({ shufflePlay: !ui.shufflePlay })
  })
  $('skip-short-check').addEventListener('change', (e) => {
    setAutoAdvance({ skipShortTracks: e.target.checked })
  })
  $('loop-repeats-input').addEventListener('change', (e) => {
    const n = Math.max(1, Math.min(20, Math.round(Number(e.target.value) || 3)))
    e.target.value = String(n)
    setLoopRepeats(n)
  })

  // フェードアウト（曲の切り替え・停止時）
  $('fade-out-check').addEventListener('change', (e) => {
    setFadeOut({ fadeOut: e.target.checked })
  })
  $('fade-out-ms-input').addEventListener('change', (e) => {
    const v = Number(e.target.value)
    setFadeOut({ fadeOutMs: Number.isFinite(v) ? v : ui.fadeOutMs })
  })

  // 曲リスト: シングルクリックで選択＋再生（イベント委譲）。星ボタンはお気に入りのトグル
  $('song-list').addEventListener('click', (e) => {
    const favBtn = e.target.closest('.fav-btn')
    if (favBtn) {
      toggleFavorite(ui.selectedPath, Number(favBtn.dataset.song))
      return
    }
    const btn = e.target.closest('.song-item')
    if (!btn) return
    const songNo = Number(btn.dataset.song)
    setSelectedSong(songNo)
    // ダブルクリックの 2 回目のクリックで同じ曲を二重に送らない
    const key = `${ui.selectedPath}#${songNo}`
    const now = performance.now()
    if (ui.lastPlayKey === key && now - ui.lastPlayAt < 450) return
    ui.lastPlayKey = key
    ui.lastPlayAt = now
    playSelected()
  })

  // 曲にマウスを乗せただけでピアノロールをプレビュー（離すと選択中の曲に戻る。再生はしない）
  $('song-list').addEventListener('pointerover', (e) => {
    const btn = e.target.closest('.song-item')
    if (btn) scheduleHoverPreview(btn)
  })
  $('song-list').addEventListener('pointerleave', () => cancelHoverPreview())
  $('favorite-list').addEventListener('pointerover', (e) => {
    const btn = e.target.closest('.fav-song-item')
    if (btn) scheduleHoverPreview(btn)
  })
  $('favorite-list').addEventListener('pointerleave', () => cancelHoverPreview())

  const seekBar = $('seek-bar')
  seekBar.addEventListener('input', () => {
    ui.seeking = true
    $('seek-current').textContent = fmtTime(Number(seekBar.value))
  })
  seekBar.addEventListener('change', async () => {
    const seconds = Number(seekBar.value)
    ui.seeking = false
    await control('seek', seconds)
  })

  // マスター音量スライダー
  const masterSlider = $('master-volume-slider')
  masterSlider.addEventListener('input', () => {
    ui.masterVolumeDragging = true
    const pct = Number(masterSlider.value)
    ui.masterVolume = pct / 100
    $('master-volume-value').textContent = `${pct}%`
  })
  masterSlider.addEventListener('change', () => {
    const pct = Number(masterSlider.value)
    ui.masterVolumeDragging = false
    setVolumes({ masterVolume: pct / 100 })
  })

  // ベース音量スライダー
  const bassSlider = $('bass-volume-slider')
  bassSlider.addEventListener('input', () => {
    ui.bassVolumeDragging = true
    const pct = Number(bassSlider.value)
    ui.bassVolume = pct / 100
    $('bass-volume-value').textContent = `${pct}%`
  })
  bassSlider.addEventListener('change', () => {
    const pct = Number(bassSlider.value)
    ui.bassVolumeDragging = false
    setVolumes({ bassVolume: pct / 100 })
  })

  // その他の音量スライダー
  const otherSlider = $('other-volume-slider')
  otherSlider.addEventListener('input', () => {
    ui.otherVolumeDragging = true
    const pct = Number(otherSlider.value)
    ui.otherVolume = pct / 100
    $('other-volume-value').textContent = `${pct}%`
  })
  otherSlider.addEventListener('change', () => {
    const pct = Number(otherSlider.value)
    ui.otherVolumeDragging = false
    setVolumes({ otherVolume: pct / 100 })
  })

  // 原曲の音量スライダー
  const originalVolumeSlider = $('original-volume-slider')
  originalVolumeSlider.addEventListener('input', () => {
    ui.originalVolumeDragging = true
    const pct = Number(originalVolumeSlider.value)
    ui.originalVolume = pct / 100
    $('original-volume-value').textContent = `${pct}%`
  })
  originalVolumeSlider.addEventListener('change', () => {
    ui.originalVolumeDragging = false
    setOriginalVolume(Number(originalVolumeSlider.value) / 100)
  })

  // 原曲のずれ調整（±2 秒・0.1 秒刻み）
  const originalOffsetSlider = $('original-offset-slider')
  const renderOriginalOffset = () => {
    const v = Math.round((Number(ui.originalOffsetSeconds) || 0) * 10) / 10
    const out = $('original-offset-value')
    if (out) out.textContent = `${v > 0 ? '+' : ''}${v.toFixed(1)}s`
  }
  originalOffsetSlider.addEventListener('input', () => {
    ui.originalOffsetSeconds = Number(originalOffsetSlider.value)
    renderOriginalOffset()
  })
  originalOffsetSlider.addEventListener('change', () => {
    ui.originalOffsetSeconds = Number(originalOffsetSlider.value)
    saveOriginalOffset(ui.originalOffsetSeconds)
    renderOriginalOffset()
    // 再生中の原曲にもすぐ反映する
    const el = $('original-audio')
    const pianoSeconds = currentPianoSeconds()
    if (el && pianoSeconds != null && el.readyState >= 1) {
      const target = originalTimeFor(pianoSeconds)
      try {
        el.currentTime = Math.max(0, Math.min(target, (el.duration || target) - 0.05))
      } catch {
        // シークできなくても再生は続ける
      }
    }
    const v = ui.originalOffsetSeconds
    showMessage(`原曲のずれを ${v > 0 ? '+' : ''}${v.toFixed(1)} 秒に調整しました。`)
  })
  renderOriginalOffset()

  // 音の長さ倍率スライダー
  const durationSlider = $('duration-slider')
  durationSlider.addEventListener('input', () => {
    ui.durationDragging = true
    const pct = Number(durationSlider.value)
    ui.durationScale = pct / 100
    $('duration-value').textContent = `${pct}%`
  })
  durationSlider.addEventListener('change', () => {
    const pct = Number(durationSlider.value)
    ui.durationDragging = false
    setDurationScale(pct / 100)
  })

  // キーの上下スライダー
  const keySlider = $('key-slider')
  keySlider.addEventListener('input', () => {
    ui.keyDragging = true
    const value = Number(keySlider.value)
    ui.keyTranspose = value
    $('key-value').textContent = formatKeyTranspose(value)
  })
  keySlider.addEventListener('change', () => {
    const value = Number(keySlider.value)
    ui.keyDragging = false
    setKeyTranspose(value)
  })

  // レガートカット対象外のしきい値スライダー
  const thresholdSlider = $('threshold-slider')
  thresholdSlider.addEventListener('input', () => {
    ui.thresholdDragging = true
    const i = Number(thresholdSlider.value)
    ui.lengthThreshold = THRESHOLDS[i]
    $('threshold-value').textContent = `${THRESHOLDS[i]}拍`
  })
  thresholdSlider.addEventListener('change', () => {
    ui.thresholdDragging = false
    const i = Number(thresholdSlider.value)
    setThreshold(THRESHOLDS[i])
  })

  // ピアノロールの高さ調整（ドラッグ）
  bindPianoRollResize()

  // ピアノロールの表示方向（縦＝落下式 / 横）の切り替え
  bindRollMode()

  // OpenPiano 内蔵ビューア（下部シネマティック表示）
  bindPianoDock()

  // デスクトップ版（フレームレスウィンドウ）の操作ボタン・形状更新
  bindNativeWindow()
}

async function init() {
  bindEvents()
  bindHelp()
  renderFormatTabs()
  requestAnimationFrame(pianoRollFrame)
  const data = await fetchState()
  if (data) {
    ui.files = data.files || []
    ui.fileSig = ui.files.map((f) => f.path + ':' + f.bytes).join('|')
    $('seconds-input').value = String((data.defaults && data.defaults.seconds) || 30)
    ui.fileSig = '' // applyState で描画させる
    await applyState(data)
    updateTabs()
    // 前回 OpenPiano 内蔵ビューアを開いていたら開いた状態で復元する
    restorePianoDock()
    // 再生中の曲があれば applyState でその曲が選ばれている。なければ先頭の NSF を開く
    if (!ui.selectedPath && ui.files.length) await selectNsf(ui.files[0].path)
  }
  setInterval(async () => {
    const s = await fetchState()
    if (s) await applyState(s)
  }, 900)
}

init()
