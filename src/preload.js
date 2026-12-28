'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('waveSentry', {
  saveTrack: settings => ipcRenderer.invoke('wavesentry:save-track', settings),
  cancelExport: () => ipcRenderer.send('wavesentry:cancel-export')
});
