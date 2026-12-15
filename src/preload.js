'use strict';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

const on = (channel, fn) => ipcRenderer.on(channel, (_e, ...args) => fn(...args));

contextBridge.exposeInMainWorld('api', {
  // tabs
  tabsInit: () => ipcRenderer.invoke('tabs:init'),
  newTab: (spec) => ipcRenderer.invoke('tab:new', spec),
  closeTab: (id) => ipcRenderer.send('tab:close', id),
  activateTab: (id) => ipcRenderer.send('tab:activate', id),
  moveTab: (id, to) => ipcRenderer.send('tab:move', { id, to }),
  setTabView: (id, view) => ipcRenderer.invoke('tab:set-view', { id, view }),
  rewindTab: (id, info) => ipcRenderer.invoke('tab:rewind', { id, index: info.index, text: info.text }),
  forkTab: (id, info) => ipcRenderer.invoke('tab:fork', { id, index: info.index, text: info.text }),
  newConversation: (id) => ipcRenderer.send('tab:new-conversation', id),
  onTabAdded: (fn) => on('tab:added', fn),
  onTabChanged: (fn) => on('tab:changed', fn),
  onToggleView: (fn) => on('toggle-view', fn),

  // new-tab picker
  pickerCached: () => ipcRenderer.invoke('picker:cached'),
  pickerRefresh: () => ipcRenderer.invoke('picker:refresh'),
  historyList: (agent, folder) => ipcRenderer.invoke('history:list', { agent, folder }),
  chooseFolder: (current) => ipcRenderer.invoke('picker:choose-folder', current),
  openConfig: () => ipcRenderer.send('open-config'),
  onOpenPicker: (fn) => on('open-picker', fn),
  onOpenPickerIn: (fn) => on('open-picker-in', fn), // folder from Explorer / argv
  pickerReady: () => ipcRenderer.invoke('picker:ready'), // resolves to a folder queued before the renderer was up, or null

  // agent settings panel
  settingsGet: () => ipcRenderer.invoke('settings:get'),
  settingsCheck: (command) => ipcRenderer.invoke('settings:check', command),
  settingsSave: (data) => ipcRenderer.invoke('settings:save', data),
  onOpenSettings: (fn) => on('open-settings', fn),

  // terminal (per tab)
  ptyStart: (tabId, cols, rows) => ipcRenderer.send('pty:start', { tabId, cols, rows }),
  ptyInput: (tabId, data) => ipcRenderer.send('pty:input', { tabId, data }),
  ptyResize: (tabId, cols, rows) => ipcRenderer.send('pty:resize', { tabId, cols, rows }),
  onPtyData: (fn) => on('pty:data', fn),
  onPtyExit: (fn) => on('pty:exit', fn),
  onPtyRestart: (fn) => on('pty:restart', fn),
  onTerminalTheme: (fn) => on('terminal-theme', fn),

  // chat (per tab)
  chatStart: (tabId) => ipcRenderer.send('chat:start', tabId),
  chatSend: (tabId, text, images) => ipcRenderer.send('chat:send', { tabId, text, images }),
  chatInterrupt: (tabId) => ipcRenderer.send('chat:interrupt', tabId),
  chatPermission: (tabId, requestId, optionId) => ipcRenderer.send('chat:permission', { tabId, requestId, optionId }),
  chatAnswer: (tabId, requestId, answers) => ipcRenderer.send('chat:answer', { tabId, requestId, answers }),
  chatControl: (tabId, action, value) => ipcRenderer.invoke('chat:control', { tabId, action, value }),
  onChatEvent: (fn) => on('chat:event', fn),
  composerFiles: (tabId) => ipcRenderer.invoke('composer:files', tabId), // relative paths for the "@" menu
  composerAttach: (tabId) => ipcRenderer.invoke('composer:attach', tabId), // native file dialog -> absolute paths
  filePath: (file) => webUtils.getPathForFile(file), // dropped File -> absolute path

  // clipboard / links
  copy: (text) => ipcRenderer.send('clipboard:write', text),
  paste: () => ipcRenderer.invoke('clipboard:read'),
  openExternal: (url) => ipcRenderer.send('open-external', url),

  // window
  getConfig: () => ipcRenderer.invoke('get-config'),
  requestState: () => ipcRenderer.send('get-state'),
  onState: (fn) => on('state', fn),
  onFocus: (fn) => on('focus-terminal', fn),
  onShowHelp: (fn) => on('show-help', fn),
  hide: () => ipcRenderer.send('win:hide'),
  quit: () => ipcRenderer.send('win:quit'),
  opacity: (delta) => ipcRenderer.send('win:opacity', delta),
  toggleCapture: () => ipcRenderer.send('win:toggle-capture'),
  toggleTop: () => ipcRenderer.send('win:toggle-top'),
});
