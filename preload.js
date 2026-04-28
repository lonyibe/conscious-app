const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  // Window controls
  minimize: () => ipcRenderer.invoke('window:minimize'),
  maximize: () => ipcRenderer.invoke('window:maximize'),
  close: () => ipcRenderer.invoke('window:close'),
  isMaximized: () => ipcRenderer.invoke('window:isMaximized'),

  // Settings
  loadSettings: () => ipcRenderer.invoke('settings:load'),
  saveSettings: (s) => ipcRenderer.invoke('settings:save', s),

  // Session history
  loadSessions: () => ipcRenderer.invoke('sessions:load'),
  saveSessions: (sessions) => ipcRenderer.invoke('sessions:save', sessions),

  // File system
  readFile: (p) => ipcRenderer.invoke('fs:readFile', p),
  writeFile: (p, c) => ipcRenderer.invoke('fs:writeFile', p, c),
  listDir: (p) => ipcRenderer.invoke('fs:listDir', p),
  exists: (p) => ipcRenderer.invoke('fs:exists', p),
  stat: (p) => ipcRenderer.invoke('fs:stat', p),
  mkdir: (p) => ipcRenderer.invoke('fs:mkdir', p),
  deleteFile: (p) => ipcRenderer.invoke('fs:delete', p),
  glob: (pattern, cwd) => ipcRenderer.invoke('fs:glob', pattern, cwd),
  grep: (pattern, dir, glob) => ipcRenderer.invoke('fs:grep', pattern, dir, glob),

  // Shell
  exec: (cmd, cwd) => ipcRenderer.invoke('shell:exec', cmd, cwd),
  execLong: (cmd, cwd) => ipcRenderer.invoke('shell:execLong', cmd, cwd),
  spawn: (cmd, cwd, id) => ipcRenderer.invoke('shell:spawn', cmd, cwd, id),
  killProcess: (id) => ipcRenderer.invoke('shell:kill', id),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  openPath: (p) => ipcRenderer.invoke('shell:openPath', p),
  abortAllProcesses: () => ipcRenderer.invoke('shell:abortAll'),

  // Dialogs
  openDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  openFile: () => ipcRenderer.invoke('dialog:openFile'),

  // Auth / OAuth
  oauthLogin: () => ipcRenderer.invoke('auth:oauthLogin'),
  authStatus: () => ipcRenderer.invoke('auth:status'),
  logout: () => ipcRenderer.invoke('auth:logout'),

  // Kimi Pro (Device Code OAuth)
  kimiProDeviceAuth: () => ipcRenderer.invoke('auth:kimiProDeviceAuth'),
  kimiProPollToken: (deviceCode) => ipcRenderer.invoke('auth:kimiProPollToken', deviceCode),
  kimiProRefresh: (refreshToken) => ipcRenderer.invoke('auth:kimiProRefresh', refreshToken),

  // OpenAI OAuth (browser login like Codex CLI)
  openaiOAuth: () => ipcRenderer.invoke('auth:openaiOAuth'),

  // Google OAuth (Gemini via Code Assist)
  grokOAuth: () => ipcRenderer.invoke('auth:grokOAuth'),
  perplexityOAuth: () => ipcRenderer.invoke('auth:perplexityOAuth'),
  googleOAuth: () => ipcRenderer.invoke('auth:googleOAuth'),
  googleOAuthUserCodeInit: () => ipcRenderer.invoke('auth:googleOAuthUserCodeInit'),
  googleOAuthUserCodeExchange: (params) => ipcRenderer.invoke('auth:googleOAuthUserCodeExchange', params),
  googleRefresh: (refreshToken) => ipcRenderer.invoke('auth:googleRefresh', refreshToken),
  googleLoadProject: (accessToken) => ipcRenderer.invoke('auth:googleLoadProject', accessToken),
  googleOnboardUser: (accessToken, tierId) => ipcRenderer.invoke('auth:googleOnboardUser', accessToken, tierId),

  // Kimi API
  kimiChat: (params) => ipcRenderer.invoke('kimi:chat', params),
  kimiChatStream: (params) => ipcRenderer.invoke('kimi:chatStream', params),
  kimiAbort: () => ipcRenderer.invoke('kimi:abort'),
  kimiModels: (apiKey, customBaseUrl, customApiKey, provider, providerApiKey) => ipcRenderer.invoke('kimi:models', apiKey, customBaseUrl, customApiKey, provider, providerApiKey),

  // Event listeners
  onShellOutput: (cb) => ipcRenderer.on('shell:output', (_, data) => cb(data)),
  onLiveOutput: (cb) => ipcRenderer.on('shell:liveOutput', (_, data) => cb(data)),
  onKimiStream: (cb) => ipcRenderer.on('kimi:stream', (_, data) => cb(data)),
  removeAllListeners: (channel) => ipcRenderer.removeAllListeners(channel),

  // Drag-and-drop file path
  getPathForFile: (file) => {
    try { return webUtils.getPathForFile(file); } catch { return null; }
  },
});
