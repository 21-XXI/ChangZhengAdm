'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('adm', {
  platform: process.platform,
  getConfig: () => ipcRenderer.invoke('config:get'),
  saveConfig: (config) => ipcRenderer.invoke('config:save', config),
  pickDirectory: () => ipcRenderer.invoke('dialog:directory'),
  pickFile: (filters) => ipcRenderer.invoke('dialog:file', filters),
  openLog: () => ipcRenderer.invoke('app:open-log'),
  openWorkspace: () => ipcRenderer.invoke('app:open-workspace'),
  openSettings: () => ipcRenderer.invoke('settings:open'),
  edit: (action) => ipcRenderer.invoke('app:edit', action),
  about: () => ipcRenderer.invoke('app:about'),
  checkUpdates: () => ipcRenderer.invoke('app:check-updates'),
  updateState: () => ipcRenderer.invoke('update:state'),
  windowControl: (action) => ipcRenderer.invoke('window:control', action),
  windowState: () => ipcRenderer.invoke('window:state'),
  onWindowMaximized: (handler) => {
    const listener = (_event, maximized) => handler(Boolean(maximized));
    ipcRenderer.on('window:maximized', listener);
    return () => ipcRenderer.removeListener('window:maximized', listener);
  },
  /** 主进程注册的自定义协议：桌面壳里的品牌资源（logo/背景/标题） */
  assetUrl: (name) => `adm-asset://local/${encodeURIComponent(name)}`,
  restart: () => ipcRenderer.invoke('server:restart'),
  quit: () => ipcRenderer.invoke('app:quit'),
  errorInfo: () => ipcRenderer.invoke('server:error-info'),
  versions: () => ipcRenderer.invoke('app:versions'),
  onSplashStatus: (handler) => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('splash-status', listener);
    return () => ipcRenderer.removeListener('splash-status', listener);
  },
  externalApps: () => ipcRenderer.invoke('external-app:list'),
  externalAppStart: (request) => ipcRenderer.invoke('external-app:start', request),
  externalAppMove: (request) => ipcRenderer.invoke('external-app:move', request),
  externalAppScreenshot: (request) => ipcRenderer.invoke('external-app:screenshot', request),
  externalAppStop: (request) => ipcRenderer.invoke('external-app:stop', request),
  externalAppDetach: (request) => ipcRenderer.invoke('external-app:detach', request),
  onExternalAppStatus: (handler) => {
    const listener = (_event, data) => handler(data);
    ipcRenderer.on('external-app:status', listener);
    return () => ipcRenderer.removeListener('external-app:status', listener);
  },
});
