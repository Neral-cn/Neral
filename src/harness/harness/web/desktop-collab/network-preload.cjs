const {contextBridge, ipcRenderer} = require('electron');

if (process.isMainFrame && location.hostname === '127.0.0.1') {
  contextBridge.exposeInMainWorld('neralNetwork', {
    status: () => ipcRenderer.invoke('neral:network','status'),
    start: () => ipcRenderer.invoke('neral:network','start'),
    stop: () => ipcRenderer.invoke('neral:network','stop'),
  });
}
