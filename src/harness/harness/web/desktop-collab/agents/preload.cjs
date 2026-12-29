const { contextBridge, ipcRenderer } = require('electron');
const api = {};
api.embedded = payload => ipcRenderer.invoke('neral:agents','embedded',payload);
api.team = payload => ipcRenderer.invoke('neral:agents','team',payload);
api.freefall = action => ipcRenderer.invoke('neral:agents','freefall',action);
api.desktop = request => ipcRenderer.invoke('neral:agents','desktop',request);
api.voice = request => ipcRenderer.invoke('neral:agents','voice',request);
api.pet = request => ipcRenderer.invoke('neral:agents','pet',request);
api.pilot = request => ipcRenderer.invoke('neral:agents','pilot',request);
api.onPet = callback => {
  const listener = (_, intent) => callback(intent);
  ipcRenderer.on('neral:agents:pet', listener);
  return () => ipcRenderer.removeListener('neral:agents:pet', listener);
};
for (const action of ['pick','detect','list','start','stop','write','resize','attach','open','status']) {
  api[action] = (...args) => ipcRenderer.invoke('neral:agents', action, ...args);
}
api.onEvent = callback => {
  const listener = (_, event) => callback(event);
  ipcRenderer.on('neral:agents:event', listener);
  return () => ipcRenderer.removeListener('neral:agents:event', listener);
};
contextBridge.exposeInMainWorld('neralAgents', api);
