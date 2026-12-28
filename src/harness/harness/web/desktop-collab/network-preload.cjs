const {contextBridge, ipcRenderer} = require('electron');

// Only open the local UI. Terminal I/O and repository selection stay in its isolated window.
if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol)) {
  contextBridge.exposeInMainWorld('neralDesktop', {
    openAgents: async () => navigator.userActivation.isActive && ipcRenderer.invoke('neral:open-agents'),
  });
}

if (process.isMainFrame && location.hostname === '127.0.0.1' && process.argv.includes('--neral-managed-network')) {
  contextBridge.exposeInMainWorld('neralNetwork', {
    status: () => ipcRenderer.invoke('neral:network','status'),
    start: () => ipcRenderer.invoke('neral:network','start'),
    stop: () => ipcRenderer.invoke('neral:network','stop'),
  });
}
