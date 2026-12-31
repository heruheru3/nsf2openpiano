// nsf2openpiano — Electron preload（CommonJS）
// レンダラー（public/app.js）にデスクトップ版の API だけを公開する。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nsf2opDesktop', {
  isDesktop: true,
  /** Electron のネイティブなフォルダ選択ダイアログを開く → { canceled, path } */
  pickDir: (defaultPath, format) => ipcRenderer.invoke('pick-dir', defaultPath, format),
  /** 選択したディレクトリを形式ごとに次回起動用に記憶する（fire-and-forget） */
  saveBaseDir: (dir, format) => ipcRenderer.send('save-base-dir', dir, format),
  /** デスクトップ版の 2 ウィンドウ方式（透明な GUI ウィンドウの下に OpenPiano を別ウィンドウで敷く） */
  isNativeWindow: true,
  /** 背面 OpenPiano ウィンドウを開く（url は GUI サーバー同一オリジンのみ） */
  openPianoBackdrop: (url) => ipcRenderer.invoke('openpiano:open', url),
  /** 背面 OpenPiano ウィンドウを閉じる */
  closePianoBackdrop: () => ipcRenderer.invoke('openpiano:close'),
  /** 背面 OpenPiano ウィンドウを再読み込みする */
  reloadPianoBackdrop: () => ipcRenderer.invoke('openpiano:reload'),
  /** GUI ウィンドウの形状を設定する（透過部分を切り抜く。null で解除） */
  setWindowShape: (rects) => ipcRenderer.send('openpiano:shape', rects),
  /** フレームレスウィンドウの操作: 'minimize' | 'toggle-maximize' | 'close' */
  windowControl: (action) => ipcRenderer.send('window:control', action),
  /** 端ドラッグによる自前リサイズ（dir: 'n'|'s'|'e'|'w'|'ne'|'nw'|'se'|'sw'、座標は画面 DIP） */
  resizeWindowStart: (dir, screenX, screenY) => ipcRenderer.send('window:resize-start', dir, screenX, screenY),
  resizeWindowMove: (screenX, screenY) => ipcRenderer.send('window:resize-move', screenX, screenY),
  resizeWindowEnd: () => ipcRenderer.send('window:resize-end'),
  /** 最大化／元に戻すの状態を受け取る */
  onWindowMaximized: (callback) => {
    ipcRenderer.on('window:maximized', (_event, maximized) => callback(!!maximized))
  },
})
