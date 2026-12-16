// NSF → OpenPiano GUI フロントエンド
const $ = (id) => document.getElementById(id)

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

const ui = {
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
  playing: false,
  seeking: false,
  masterVolume: 1,
  masterVolumeDragging: false,
  bassVolume: 0.5,
  bassVolumeDragging: false,
  otherVolume: 0.5,
  otherVolumeDragging: false,
  durationScale: 0.65,
  durationDragging: false,
  lengthThreshold: 0.75,
  thresholdDragging: false,
  pianoExpression: true,
  pianoDynamic: 'mf',
  sustainPedal: true,
  pedalStyle: 'classical',
  removeDelay: true,
  fadeOut: true,
  fadeOutMs: 300,
  lastPlayKey: null,
  lastPlayAt: 0,
  defaults: { seconds: 30, probeSeconds: 120 },
  openpianoUrl: 'http://127.0.0.1:5173/',
}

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

function fmtBytes(n) {
  if (!Number.isFinite(n)) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(2)} MB`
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

function renderFiles({ resetScroll = false } = {}) {
  const list = $('file-list')
  const prevScroll = list.scrollTop
  list.innerHTML = ''
  const filtered = filteredFiles()
  const emptyEl = $('file-empty')
  if (!ui.files.length) {
    emptyEl.textContent = 'NSF ファイルが見つかりません。'
    emptyEl.classList.remove('hidden')
  } else if (!filtered.length) {
    emptyEl.textContent = '検索に一致する NSF ファイルがありません。'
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
    const meta = document.createElement('span')
    meta.className = 'item-meta'
    meta.textContent = fmtBytes(f.bytes)

    btn.append(name, meta)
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
  el.textContent = '左の一覧から NSF ファイルを選択してください。'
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
        label: fav.nsfTitle || fav.name || 'NSF',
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

function renderFavorites() {
  const list = $('favorite-list')
  list.innerHTML = ''
  $('favorites-empty').classList.toggle('hidden', ui.favorites.length > 0)
  updateFavSortUi()
  if (!ui.favorites.length) return

  for (const group of buildFavoriteGroups(ui.favorites, ui.favSort)) {
    const li = document.createElement('li')
    li.className = 'fav-group' + (group.available ? '' : ' unavailable')

    // ソフト名ヘッダ: クリックでその NSF の「すべての曲」へ移動する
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
    const sub = document.createElement('span')
    sub.className = 'fav-group-sub'
    sub.textContent = [group.artist, group.name].filter(Boolean).join(' · ')
    titles.append(title)
    if (sub.textContent) titles.append(sub)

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
}

/** お気に入りのソフト名から、その NSF の「すべての曲」へ移動する */
async function openNsfFromFavorites(group) {
  if (!group.available) {
    showMessage(
      'このソフトの NSF は現在のディレクトリにありません。ディレクトリを変更してから開いてください。',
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

function switchTab(tab) {
  if (tab !== 'all' && tab !== 'favorites') return
  ui.tab = tab
  updateTabs()
  if (tab === 'favorites') renderFavorites()
  else renderSongs()
}

async function setFavorite(path, song, favorite) {
  const res = await api('/api/favorites', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path, song, favorite }),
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
      'この曲の NSF は現在のディレクトリにありません。ディレクトリを変更してから再生してください。',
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
    showMessage(`この曲（曲 ${fav.song}）は選択中の NSF に存在しません。`, true)
    return
  }
  setSelectedSong(fav.song)
  ui.lastPlayKey = `${ui.selectedPath}#${fav.song}`
  ui.lastPlayAt = performance.now()
  await playSelected()
}

/** 曲の選択状態だけを切り替える（DOM は作り直さない） */
function setSelectedSong(songNo) {
  ui.selectedSong = songNo
  for (const btn of $('song-list').querySelectorAll('.song-item')) {
    btn.classList.toggle('active', Number(btn.dataset.song) === songNo)
  }
  updatePlayButton()
}

async function selectNsf(path) {
  ui.selectedPath = path
  ui.nsf = null
  ui.selectedSong = null
  renderFiles()
  updatePlayButton()
  $('song-list').innerHTML = ''
  const el = $('nsf-info')
  el.className = 'nsf-info empty'
  el.classList.toggle('hidden', ui.tab === 'favorites')
  el.textContent = 'NSF を読み込み中...'

  const info = await api('/api/nsf?path=' + encodeURIComponent(path))
  if (!info.ok) {
    el.textContent = info.error || 'NSF を読み込めませんでした。'
    return false
  }
  // 読み込み中に別の NSF が選ばれた場合は破棄
  if (ui.selectedPath !== path) return false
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
      ? `ディレクトリを変更しました: ${ui.baseDir}（NSF ${ui.files.length} 件）`
      : `ディレクトリを変更しましたが、NSF ファイルが見つかりません: ${ui.baseDir}`,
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
    body: JSON.stringify({ dir }),
  })
  if (!res.ok) {
    showMessage(res.error || 'ディレクトリを変更できませんでした。', true)
    return
  }
  await applyDirChange(res)
}

/** 「読込」ボタン: サーバー側でフォルダ選択ダイアログを開き、選んだディレクトリを読み込む */
async function pickDir() {
  const btn = $('dir-button')
  if (btn.disabled) return
  btn.disabled = true
  btn.textContent = '選択中...'
  let res
  try {
    res = await api('/api/dir/pick', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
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
function updatePlayButton() {
  const btn = $('play-button')
  if (ui.busy) {
    btn.disabled = true
    btn.textContent = '送信中...'
    return
  }
  // 再生中は「一時停止」、停止中は「再生」に切り替わる 1 つのボタン
  btn.textContent = ui.playing ? '⏸ 一時停止' : '▶ 再生'
  btn.disabled = !(ui.playing || (!!ui.selectedPath && ui.selectedSong != null))
}

/** 再生ボタン: 再生中なら一時停止、停止中なら再開または選択中の曲を再生する */
async function togglePlayback() {
  if (ui.busy) return
  const s = await fetchState()
  if (s) await applyState(s)
  const player = s && s.player
  if (player && player.playing) {
    await control('pause')
    return
  }
  const selectedTitle =
    ui.nsf && ui.selectedSong != null ? `${ui.nsf.title} - Song ${ui.selectedSong}` : null
  if (selectedTitle && player && player.title === selectedTitle) {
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

async function playSelected() {
  if (ui.busy || !ui.selectedPath || ui.selectedSong == null) return
  ui.busy = true
  updatePlayButton()
  showMessage('')
  const loop = $('loop-check').checked
  const seconds = Math.max(1, Math.min(600, Number($('seconds-input').value) || 30))

  const res = await api('/api/play', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      path: ui.selectedPath,
      song: ui.selectedSong,
      loop,
      seconds,
      bassVolume: ui.bassVolume,
      otherVolume: ui.otherVolume,
      durationScale: ui.durationScale,
      lengthThreshold: ui.lengthThreshold,
    }),
  })

  ui.busy = false
  updatePlayButton()

  if (!res.ok) {
    showMessage(res.error || '再生に失敗しました。', true)
    return
  }

  let msg = `再生開始: 「${res.title}」 ${res.notes} 音 / ${res.durationSeconds} 秒`
  if (res.tempo && Number.isFinite(res.tempo.bpm)) {
    const bassLabel = res.bass && res.bass.channel ? res.bass.label : 'なし'
    msg += `\nテンポ: ${res.tempo.bpm} BPM / ベース: ${bassLabel}`
  }
  if (res.loop) {
    const reps = res.loop.repeats ?? 1
    msg += `\nループ検出: 周期 ${res.loop.periodSeconds.toFixed(2)}s（イントロ ${res.loop.loopStartSeconds.toFixed(2)}s）を ${reps} 周連結`
  } else if (res.loopFallback) {
    msg += '\nループ未検出のため、曲末で先頭から繰り返します。'
  }
  if (res.expression) {
    msg += res.expression.enabled
      ? `\nピアノ表現: 強弱 ${res.expression.dynamic} / サスティンペダル ${
          res.expression.pedal && res.expression.pedalStyle
            ? `${res.expression.pedalStyle}（${res.expression.pedals} 区間）`
            : 'なし'
        }`
      : '\nピアノ表現: オフ'
  }
  if (res.delay) {
    msg += `\nディレイ除去: ${delaySummary(res.delay)}`
  }
  if (res.sound) {
    msg += '\nOpenPiano 画面の再生ボタン（▶）を押すと音が出ます。'
  }
  if (Array.isArray(res.warnings) && res.warnings.length) {
    msg += `\n警告 ${res.warnings.length} 件: ${res.warnings.slice(0, 2).join(' / ')}`
  }
  showMessage(msg, false)
  const s = await fetchState()
  if (s) await applyState(s)
}

async function setVolumes(patch) {
  const res = await api('/api/volumes', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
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

/** ピアノ表現のコントロールの表示を ui の状態に合わせる */
function applyExpressionControls() {
  const exprOn = !!ui.pianoExpression
  $('piano-expression-check').checked = exprOn
  $('piano-dynamic-select').value = ui.pianoDynamic
  $('piano-dynamic-select').disabled = !exprOn
  $('sustain-pedal-check').checked = !!ui.sustainPedal
  $('sustain-pedal-check').disabled = !exprOn
  $('pedal-style-select').value = ui.pedalStyle
  $('pedal-style-select').disabled = !exprOn || !ui.sustainPedal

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
    body: JSON.stringify(patch),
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

/** ディレイ（遅延重複）除去チェックの表示を ui の状態に合わせる */
function applyDelayControls() {
  $('remove-delay-check').checked = !!ui.removeDelay
}

/** ディレイ（遅延重複）除去の設定を変更して保存する */
async function setRemoveDelay(removeDelay) {
  const res = await api('/api/delay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ removeDelay }),
  })
  if (!res.ok) {
    showMessage(res.error || 'ディレイ除去の設定を保存できませんでした。', true)
    applyDelayControls()
    return
  }
  ui.removeDelay = res.settings.removeDelay
  applyDelayControls()
  await reapplySettings(`ディレイ除去を${ui.removeDelay ? '有効' : '無効'}に設定しました。`)
}

/** ピアノ表現（piano-velocity による自動強弱・サスティンペダル）の設定を変更して保存する */
async function setExpression(patch) {
  const res = await api('/api/expression', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(patch),
  })
  if (!res.ok) {
    showMessage(res.error || 'ピアノ表現の設定を保存できませんでした。', true)
    applyExpressionControls()
    return
  }
  ui.pianoExpression = res.settings.pianoExpression
  ui.pianoDynamic = res.settings.pianoDynamic
  ui.sustainPedal = res.settings.sustainPedal
  ui.pedalStyle = res.settings.pedalStyle
  applyExpressionControls()
  const summary = ui.pianoExpression
    ? `強弱 ${ui.pianoDynamic} / ペダル ${ui.sustainPedal ? ui.pedalStyle : 'なし'}`
    : 'オフ'
  await reapplySettings(`ピアノ表現を設定しました（${summary}）。`)
}

/** 設定変更を再生中の曲へ即時適用する（同じ曲を新しい設定で送り直して現在位置から再開） */
async function setThreshold(value) {
  const res = await api('/api/threshold', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ lengthThreshold: value }),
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
  try {
    r = await api('/api/reapply', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
  } catch (err) {
    r = { ok: false, error: err instanceof Error ? err.message : String(err) }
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
}

async function setDurationScale(durationScale) {
  const res = await api('/api/duration', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ durationScale }),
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
    return
  }
  const labels = {
    pause: '一時停止しました。',
    play: '再生しました。',
    restart: '先頭から再生します。',
    stop: '停止しました（先頭へ戻りました）。',
  }
  showMessage(action === 'seek' ? `シークしました: ${fmtTime(seconds)}` : labels[action] || '操作しました。', false)
  const s = await fetchState()
  if (s) await applyState(s)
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
  } else {
    conn.className = 'conn bad'
    conn.textContent = '未接続 — OpenPiano のページを開いてください'
    conn.title = (data.mcp && data.mcp.error) || ''
  }

  const player = data.player
  const pb = data.playback || {}
  const w = data.watcher || {}

  $('st-title').textContent = player && player.title ? player.title : '—'
  $('st-title').title = player && player.title ? player.title : ''
  if (player) {
    $('st-position').textContent =
      `${fmtTime(player.position_seconds)} / ${fmtTime(player.duration_seconds)} ${player.playing ? '・再生中' : '・停止中'}`
  } else {
    $('st-position').textContent = '—'
  }

  let loopText = '—'
  if (pb.loop) {
    const reps = pb.loop.repeats ?? 1
    loopText = `周期 ${pb.loop.periodSeconds.toFixed(2)}s（イントロ ${pb.loop.loopStartSeconds.toFixed(2)}s）・${reps} 周連結・${w.active ? `リピート ${w.seeks} 回` : '終了'}`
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

  // ピアノ表現（自動強弱・サスティンペダル）
  let exprText = '—'
  if (pb.expression) {
    exprText = pb.expression.enabled
      ? `強弱 ${pb.expression.dynamic} / サスティンペダル ${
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
  $('stop-button').disabled = !hasScore
  updatePlayButton()

  document.title = player && player.playing && hasScore ? `▶ ${player.title} · NSF → OpenPiano` : 'NSF → OpenPiano'
}

async function fetchState() {
  const data = await api('/api/state')
  if (!data.ok) {
    showMessage(data.error || '状態を取得できませんでした。', true)
    return null
  }
  return data
}

async function applyState(data) {
  ui.baseDir = data.baseDir
  ui.files = data.files || []
  ui.defaults = data.defaults || ui.defaults
  ui.openpianoUrl = data.openpianoUrl || ui.openpianoUrl

  const dirInput = $('dir-input')
  if (document.activeElement !== dirInput) dirInput.value = ui.baseDir
  const link = $('openpiano-link')
  if (link.href !== ui.openpianoUrl) {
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

  // マスター音量・ベース音量・その他の音量スライダーの同期（ドラッグ中は上書きしない）
  const settings = data.settings || {}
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

  // しきい値スライダーの同期（ドラッグ中は上書きしない）
  const serverThreshold = Number.isFinite(settings.lengthThreshold)
    ? settings.lengthThreshold
    : ui.lengthThreshold
  if (!ui.thresholdDragging) renderThresholdControl(serverThreshold)

  // ピアノ表現（自動強弱・サスティンペダル）の同期
  if (typeof settings.pianoExpression === 'boolean') ui.pianoExpression = settings.pianoExpression
  if (typeof settings.pianoDynamic === 'string') ui.pianoDynamic = settings.pianoDynamic
  if (typeof settings.sustainPedal === 'boolean') ui.sustainPedal = settings.sustainPedal
  if (typeof settings.pedalStyle === 'string') ui.pedalStyle = settings.pedalStyle
  applyExpressionControls()

  // ディレイ除去の同期
  if (typeof settings.removeDelay === 'boolean') ui.removeDelay = settings.removeDelay
  applyDelayControls()

  // フェードアウトの同期
  if (typeof settings.fadeOut === 'boolean') ui.fadeOut = settings.fadeOut
  if (Number.isFinite(settings.fadeOutMs)) ui.fadeOutMs = settings.fadeOutMs
  applyFadeControls()

  renderStatus(data)
}

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------
function bindEvents() {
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
  $('stop-button').addEventListener('click', () => control('stop'))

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
  $('sustain-pedal-check').addEventListener('change', (e) => {
    setExpression({ sustainPedal: e.target.checked })
  })
  $('pedal-style-select').addEventListener('change', (e) => {
    setExpression({ pedalStyle: e.target.value })
  })

  // ディレイ（遅延重複）除去
  $('remove-delay-check').addEventListener('change', (e) => {
    setRemoveDelay(e.target.checked)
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
}

async function init() {
  bindEvents()
  const data = await fetchState()
  if (data) {
    ui.files = data.files || []
    ui.fileSig = ui.files.map((f) => f.path + ':' + f.bytes).join('|')
    $('seconds-input').value = String((data.defaults && data.defaults.seconds) || 30)
    ui.fileSig = '' // applyState で描画させる
    await applyState(data)
    updateTabs()
    if (ui.files.length) await selectNsf(ui.files[0].path)
  }
  setInterval(async () => {
    const s = await fetchState()
    if (s) await applyState(s)
  }, 900)
}

init()
