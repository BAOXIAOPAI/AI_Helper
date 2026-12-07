const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('aiHelperDesktop', Object.freeze({
  isDesktop: true,
  platform: process.platform,
  pickRepoFolder: () => ipcRenderer.invoke('desktop:pick-repo-folder'),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', url),
  appInfo: () => ipcRenderer.invoke('desktop:app-info'),
}));
