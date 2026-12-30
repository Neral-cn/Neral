const {contextBridge, ipcRenderer} = require('electron');

// 只转发形状明显的项目快照；严格校验与项目路由比对都在主进程。
// 非对象一律按“清空”处理，避免把任意值塞进 IPC。
function snapshot(context) {
  if (context === null || context === undefined) return null;
  return typeof context === 'object' ? context : null;
}

// Only open the local UI. Terminal I/O and repository selection stay in its isolated window.
if (process.isMainFrame && ['http:', 'https:'].includes(location.protocol)) {
  contextBridge.exposeInMainWorld('neralDesktop', {
    openAgents: async (context) => navigator.userActivation.isActive && ipcRenderer.invoke('neral:open-agents', snapshot(context)),
    openFloatingBall: async () => navigator.userActivation.isActive && ipcRenderer.invoke('neral:open-floating-ball'),
    // 数据更新时同步；null 表示退项目、退出登录或导航离开。
    setAgentsContext: async (context) => ipcRenderer.invoke('neral:agents-context', snapshot(context)),
    // 只读本机已批准的同版本交付摘要；主进程校验与弹框同意后才回传，否则 null。
    readDelivery: async (projectId, taskId, rev) => (
      typeof projectId === 'string' && typeof taskId === 'string' &&
      Number.isSafeInteger(rev) && rev >= 0
        ? ipcRenderer.invoke('neral:read-delivery', { projectId, taskId, rev })
        : null
    ),
  });
}

if (process.isMainFrame && location.hostname === '127.0.0.1' && process.argv.includes('--neral-managed-network')) {
  contextBridge.exposeInMainWorld('neralNetwork', {
    status: () => ipcRenderer.invoke('neral:network','status'),
    start: () => ipcRenderer.invoke('neral:network','start'),
    stop: () => ipcRenderer.invoke('neral:network','stop'),
  });
}
