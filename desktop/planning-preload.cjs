const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('planner', {
  state: () => ipcRenderer.invoke('planning:state'),
  reset: () => ipcRenderer.invoke('planning:reset'),
  switchBooking: () => ipcRenderer.invoke('planning:switch-booking'),
  compare: (command) => ipcRenderer.invoke('planning:compare', command),
  onProgress: (listener) => {
    const handler = (_event, update) => listener(update);
    ipcRenderer.on('planning:progress', handler);
    return () => ipcRenderer.removeListener('planning:progress', handler);
  },
  approve: (revision) => ipcRenderer.invoke('planning:approve', revision),
  copy: (revision) => ipcRenderer.invoke('planning:copy', revision),
});
