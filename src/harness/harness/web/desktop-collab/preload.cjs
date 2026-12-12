// 仅向本机初始化页面暴露两个受控 IPC 方法；不暴露 Node、文件系统或任意 IPC。
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('neralSetup', {
  context: () => ipcRenderer.invoke('neral:setup-context'),
  submit: (payload) => ipcRenderer.invoke('neral:setup-admin', payload),
});
