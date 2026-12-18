// nsf2openpiano — Electron preload（CommonJS）
// レンダラー（public/app.js）にデスクトップ版の API だけを公開する。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nsf2opDesktop', {
  isDesktop: true,
  /** Electron のネイティブなフォルダ選択ダイアログを開く → { canceled, path } */
  pickDir: (defaultPath) => ipcRenderer.invoke('pick-dir', defaultPath),
  /** 選択した NSF ディレクトリを次回起動用に記憶する（fire-and-forget） */
  saveBaseDir: (dir) => ipcRenderer.send('save-base-dir', dir),
})
