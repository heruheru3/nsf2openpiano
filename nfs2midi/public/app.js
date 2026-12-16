// NSF → OpenPiano GUI フロントエンド
const $ = (id) => document.getElementById(id)

const ui = {
  baseDir: '',
  files: [],
  fileSig: '',
  selectedPath: null,
  nsf: null,
  selectedSong: null,
  favorites: [],
  favSig: '',
  tab: 'all',
  busy: false,
  seeking: false,
  volume: 0.5,
  volumeDragging: false,
  durationScale: 0.95,
  durationDragging: false,
  lastPlayKey: null,
  lastPlayAt: 0,
  defaults: { seconds: 30, probeSeconds: 120 },
  openpianoUrl: 'http://127.0.0.1:5173/',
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
// NSF 一覧
// ---------------------------------------------------------------------------
function renderFiles() {
  const list = $('file-list')
  list.innerHTML = ''
  $('file-empty').classList.toggle('hidden', ui.files.length > 0)
  for (const f of ui.files) {
    const li = document.createElement('li')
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
    btn.addEventListener('click', () => selectNsf(f.path))
    li.append(btn)
    list.append(li)
  }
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
    label.textContent = `曲 ${String(s).padStart(2, '0')}`
    btn.append(label)

    if (s === ui.nsf.startSong) {
      const badge = document.createElement('span')
      badge.className = 'badge'
      badge.textContent = '開始曲'
      btn.append(badge)
    }
    btn.title = `Song ${s}` + (s === ui.nsf.startSong ? '（NSF の開始曲）' : '')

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

function isFavorite(path, song) {
  const key = normPath(path) + '#' + Number(song)
  return ui.favorites.some((f) => normPath(f.path) + '#' + Number(f.song) === key)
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

function renderFavorites() {
  const list = $('favorite-list')
  list.innerHTML = ''
  $('favorites-empty').classList.toggle('hidden', ui.favorites.length > 0)
  for (const fav of ui.favorites) {
    const li = document.createElement('li')
    li.className = 'fav-row' + (fav.available === false ? ' unavailable' : '')

    const main = document.createElement('button')
    main.type = 'button'
    main.className = 'fav-main'
    main.title = 'クリックで再生'

    const title = document.createElement('span')
    title.className = 'fav-title'
    title.textContent = `${fav.nsfTitle || fav.name || 'NSF'} — 曲 ${String(fav.song).padStart(2, '0')}`

    const sub = document.createElement('span')
    sub.className = 'fav-sub'
    const parts = []
    if (fav.artist) parts.push(fav.artist)
    if (fav.name) parts.push(fav.name)
    if (fav.available === false) parts.push('現在のディレクトリにありません')
    sub.textContent = parts.join(' · ')

    main.append(title, sub)
    main.addEventListener('click', () => playFavorite(fav))

    const star = document.createElement('button')
    star.type = 'button'
    star.className = 'fav-btn on'
    star.textContent = '★'
    star.title = 'お気に入りから解除'
    star.setAttribute('aria-label', star.title)
    star.addEventListener('click', () => setFavorite(fav.path, fav.song, false))

    li.append(main, star)
    list.append(li)
  }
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
  ui.baseDir = res.baseDir
  ui.files = res.files || []
  ui.fileSig = ui.files.map((f) => f.path + ':' + f.bytes).join('|')
  ui.selectedPath = null
  ui.nsf = null
  ui.selectedSong = null
  $('dir-input').value = ui.baseDir
  renderFiles()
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

// ---------------------------------------------------------------------------
// 再生・コントロール
// ---------------------------------------------------------------------------
function updatePlayButton() {
  const btn = $('play-button')
  const canPlay = !ui.busy && !!ui.selectedPath && ui.selectedSong != null
  btn.disabled = !canPlay
  btn.textContent = ui.busy ? '送信中...' : '▶ 再生'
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
      volume: ui.volume,
      durationScale: ui.durationScale,
    }),
  })

  ui.busy = false
  updatePlayButton()

  if (!res.ok) {
    showMessage(res.error || '再生に失敗しました。', true)
    return
  }

  let msg = `再生開始: 「${res.title}」 ${res.notes} 音 / ${res.durationSeconds} 秒`
  if (res.loop) {
    msg += `\nループ検出: 周期 ${res.loop.periodSeconds.toFixed(2)}s（イントロ ${res.loop.loopStartSeconds.toFixed(2)}s）`
  } else if (res.loopFallback) {
    msg += '\nループ未検出のため、曲末で先頭から繰り返します。'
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

async function setVolume(volume) {
  const res = await api('/api/volume', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ volume }),
  })
  if (!res.ok) {
    showMessage(res.error || '音量を設定できませんでした。', true)
    return
  }
  ui.volume = res.settings.volume
  const pct = Math.round(ui.volume * 100)
  $('volume-slider').value = String(pct)
  $('volume-value').textContent = `${pct}%`
  showMessage(
    `エクスポート音量を ${pct}% に設定しました（次に再生する曲から反映されます）。`,
    false,
  )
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
  showMessage(
    `音の長さ倍率を ${pct}% に設定しました（次に再生する曲から反映されます）。`,
    false,
  )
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
    play: '再開しました。',
    restart: '先頭から再生します。',
    stop: '停止しました。',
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
    loopText = `周期 ${pb.loop.periodSeconds.toFixed(2)}s（イントロ ${pb.loop.loopStartSeconds.toFixed(2)}s）・${w.active ? `ループ ${w.seeks} 回` : '終了'}`
  } else if (w.active) {
    loopText = `曲末リピート・${w.seeks} 回`
  } else if (pb.loopFallback) {
    loopText = '未検出'
  }
  $('st-loop').textContent = loopText
  $('st-loop').title = loopText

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
  $('pause-button').disabled = !hasScore || !player.playing
  $('resume-button').disabled = !hasScore || (player && player.playing)
  $('restart-button').disabled = !hasScore
  $('stop-button').disabled = !hasScore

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

  // エクスポート音量スライダーの同期（ドラッグ中は上書きしない）
  const serverVolume =
    data.settings && Number.isFinite(data.settings.volume) ? data.settings.volume : ui.volume
  ui.volume = serverVolume
  if (!ui.volumeDragging) {
    const pct = Math.round(serverVolume * 100)
    const slider = $('volume-slider')
    if (Number(slider.value) !== pct) slider.value = String(pct)
    $('volume-value').textContent = `${pct}%`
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

  renderStatus(data)
}

// ---------------------------------------------------------------------------
// 初期化
// ---------------------------------------------------------------------------
function bindEvents() {
  $('dir-button').addEventListener('click', changeDir)
  $('dir-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') changeDir()
  })
  $('play-button').addEventListener('click', playSelected)
  $('pause-button').addEventListener('click', () => control('pause'))
  $('resume-button').addEventListener('click', () => control('play'))
  $('restart-button').addEventListener('click', () => control('restart'))
  $('stop-button').addEventListener('click', () => control('stop'))

  // 曲リストのタブ切り替え（すべての曲 / お気に入り）
  $('tab-all').addEventListener('click', () => switchTab('all'))
  $('tab-favorites').addEventListener('click', () => switchTab('favorites'))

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

  // エクスポート音量スライダー
  const volumeSlider = $('volume-slider')
  volumeSlider.addEventListener('input', () => {
    ui.volumeDragging = true
    const pct = Number(volumeSlider.value)
    ui.volume = pct / 100
    $('volume-value').textContent = `${pct}%`
  })
  volumeSlider.addEventListener('change', () => {
    const pct = Number(volumeSlider.value)
    ui.volumeDragging = false
    setVolume(pct / 100)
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
