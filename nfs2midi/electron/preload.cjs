// nsf2openpiano — Electron preload（CommonJS）
// レンダラー（public/app.js）にデスクトップ版の API だけを公開する。
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('nsf2opDesktop', {
  isDesktop: true,
  /** Electron のネイティブなフォルダ選択ダイアログを開く → { canceled, path } */
  pickDir: (defaultPath, format) => ipcRenderer.invoke('pick-dir', defaultPath, format),
  /** 選択したディレクトリを形式ごとに次回起動用に記憶する（fire-and-forget） */
  saveBaseDir: (dir, format) => ipcRenderer.send('save-base-dir', dir, format),
})
