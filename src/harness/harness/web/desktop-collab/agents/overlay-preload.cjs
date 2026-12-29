const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('neralOverlay', {
  action: (action, payload) => ipcRenderer.invoke('neral:overlay', action, payload),
  onEvent: (callback) => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('neral:overlay:event', listener);
    return () => ipcRenderer.removeListener('neral:overlay:event', listener);
  },
});
