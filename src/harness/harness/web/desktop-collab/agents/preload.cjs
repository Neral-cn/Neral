const { contextBridge, ipcRenderer } = require('electron');
const api = {};
for (const action of ['pick','detect','list','start','stop','write','resize','attach','open','status']) {
  api[action] = (...args) => ipcRenderer.invoke('neral:agents', action, ...args);
}
api.onEvent = callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on('neral:agents:event', listener);
  return () => ipcRenderer.removeListener('neral:agents:event', listener);
};
contextBridge.exposeInMainWorld('neralAgents', api);
