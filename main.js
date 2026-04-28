const { app, BrowserWindow, ipcMain, dialog, shell, session, safeStorage } = require('electron');
const path = require('path');
const fs = require('fs');
const { exec, spawn } = require('child_process');
const os = require('os');

// Kimi Pro (Kimi Code subscription) OAuth constants
const KIMI_CLIENT_ID = '17e5f671-d194-4dfb-9706-5516cb48c098';
const KIMI_AUTH_HOST = 'auth.kimi.com';
const KIMI_CODE_API_HOST = 'api.kimi.com';
const KIMI_CODE_API_PATH = '/coding/v1';
const KIMI_CODE_MODEL = 'kimi-for-coding';

// Google/Gemini OAuth constants. Provide app-owned credentials at build/runtime with
// CONSCIOUS_GOOGLE_CLIENT_ID and CONSCIOUS_GOOGLE_CLIENT_SECRET.
const GOOGLE_CLIENT_ID = process.env.CONSCIOUS_GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET = process.env.CONSCIOUS_GOOGLE_CLIENT_SECRET || '';
const GOOGLE_OAUTH_SCOPES = 'openid profile email https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile';
const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_CODEASSIST_ENDPOINT = 'cloudcode-pa.googleapis.com';
const GOOGLE_CODEASSIST_VERSION = 'v1internal';
const GOOGLE_REDIRECT_PORT = 8796;

function requireGoogleOAuthConfig() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return {
      success: false,
      error: 'Google OAuth is not configured in this build. Set CONSCIOUS_GOOGLE_CLIENT_ID and CONSCIOUS_GOOGLE_CLIENT_SECRET before launching or building the app.',
    };
  }
  return null;
}

// grok.com web API model mapping (Super Grok subscription path)
const GROK_WEB_MODEL_MAP = {
  'grok-4.20':       { modelName: 'grok-420',   modelMode: 'MODEL_MODE_AUTO'   },
  'grok-4.20-heavy': { modelName: 'grok-420',   modelMode: 'MODEL_MODE_HEAVY'  },
  'grok-4.20-fast':  { modelName: 'grok-420',   modelMode: 'MODEL_MODE_FAST'   },
  'grok-4':          { modelName: 'grok-4',     modelMode: 'MODEL_MODE_AUTO'   },
  'grok-3':          { modelName: 'grok-3',     modelMode: 'MODEL_MODE_AUTO'   },
  'grok-3-mini':     { modelName: 'grok-3-mini',modelMode: 'MODEL_MODE_AUTO'   },
};

// Provider configurations for multi-provider support
const PROVIDERS = {
  openai: {
    hostname: 'api.openai.com',
    basePath: '/v1',
    port: 443,
    secure: true,
    defaultModel: 'gpt-5.4-mini',
  },
  openai_oauth: {
    hostname: 'chatgpt.com',
    basePath: '/backend-api/codex',
    port: 443,
    secure: true,
    defaultModel: 'gpt-5.4',
    useResponsesApi: true,
  },
  gemini: {
    hostname: 'generativelanguage.googleapis.com',
    basePath: '/v1beta/openai',
    port: 443,
    secure: true,
    defaultModel: 'gemini-2.5-flash',
  },
  gemini_oauth: {
    hostname: GOOGLE_CODEASSIST_ENDPOINT,
    basePath: `/${GOOGLE_CODEASSIST_VERSION}`,
    port: 443,
    secure: true,
    defaultModel: 'gemini-3.1-pro-preview',
    useGeminiCodeAssist: true,
  },
  // Fallback: standard Gemini API with OAuth token (no Code Assist project needed)
  gemini_oauth_direct: {
    hostname: 'generativelanguage.googleapis.com',
    basePath: '/v1beta',
    port: 443,
    secure: true,
    defaultModel: 'gemini-3.1-pro-preview',
    useGeminiOAuthDirect: true,
    useGeminiNative: true,
  },
  // Vertex AI: uses cloud-platform scope, works for accounts not eligible for Code Assist
  gemini_vertex_oauth: {
    hostname: 'us-central1-aiplatform.googleapis.com',
    basePath: '/v1',
    port: 443,
    secure: true,
    defaultModel: 'gemini-2.5-pro',
    useGeminiVertex: true,
  },
  grok: {
    hostname: 'api.x.ai',
    basePath: '/v1',
    port: 443,
    secure: true,
    defaultModel: 'grok-4',
  },
  // Super Grok subscription — uses grok.com web API with SSO cookie
  grok_oauth: {
    hostname: 'grok.com',
    basePath: '/rest/app-chat',
    port: 443,
    secure: true,
    defaultModel: 'grok-4.20',
    useGrokOAuth: true,
  },
  deepseek: {
    hostname: 'api.deepseek.com',
    basePath: '/v1',
    port: 443,
    secure: true,
    defaultModel: 'deepseek-chat',
  },
  qwen: {
    hostname: 'dashscope-intl.aliyuncs.com',
    basePath: '/compatible-mode/v1',
    port: 443,
    secure: true,
    defaultModel: 'qwen-max',
  },
  perplexity_oauth: {
    hostname: 'www.perplexity.ai',
    basePath: '/rest/sse',
    port: 443,
    secure: true,
    defaultModel: 'sonar-pro',
    usePerplexityOAuth: true,
  },
};

// Extract account ID from OAuth JWT for chatgpt.com backend-api
// The chatgpt_account_id lives in the 'https://api.openai.com/auth' namespace claim
function extractAccountIdFromJwt(token) {
  try {
    const payload = token.split('.')[1];
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
    const authClaim = decoded['https://api.openai.com/auth'] || {};
    return authClaim.chatgpt_account_id   // correct key confirmed by Codex CLI source
      || authClaim.user_id                // legacy fallback
      || decoded.sub                      // last resort
      || null;
  } catch { return null; }
}

// Headers required by chatgpt.com/backend-api/codex
// originator must be 'codex_cli_rs' — the backend validates this for routing/compliance
// Do NOT send openai-beta here; that header is only for the public api.openai.com/v1 endpoint
function codexHeaders(token) {
  const accountId = extractAccountIdFromJwt(token);
  return {
    'originator': 'codex_cli_rs',
    'User-Agent': 'codex/1.0.0',
    ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
  };
}

// X-Msh-* platform headers required by all auth.kimi.com and api.kimi.com requests
function kimiPlatformHeaders() {
  const os = require('os');
  const sanitize = (s) => String(s).replace(/[^\x20-\x7E]/g, '?').slice(0, 128);
  return {
    'User-Agent': 'KimiCLI/1.36.0',
    'X-Msh-Platform': 'kimi_cli',
    'X-Msh-Version': '1.36.0',
    'X-Msh-Device-Name': sanitize(os.hostname()),
    'X-Msh-Device-Model': sanitize(os.type()),
    'X-Msh-Os-Version': sanitize(os.release()),
    'X-Msh-Device-Id': sanitize(require('crypto').createHash('sha256').update(os.hostname() + (os.cpus()[0]?.model || '')).digest('hex').slice(0, 32)),
  };
}

// Build headers for OAuth form requests (adds Content-Type + Content-Length)
function kimiAuthHeaders(bodyLen) {
  return {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': bodyLen,
    ...kimiPlatformHeaders(),
  };
}

// Encode an object as application/x-www-form-urlencoded
function formEncode(obj) {
  return Object.entries(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
}

function isRunningFromTemp() {
  const exePath = app.getPath('exe').toLowerCase();
  const tempPath = os.tmpdir().toLowerCase();
  return exePath.startsWith(tempPath);
}

function isPortableRuntime() {
  return !!process.env.PORTABLE_EXECUTABLE_FILE || isRunningFromTemp();
}

if (isPortableRuntime()) {
  app.commandLine.appendSwitch('no-sandbox');
}

function registerProtocolClient() {
  if (isPortableRuntime()) return;

  try {
    if (process.defaultApp) {
      if (process.argv.length >= 2) {
        app.setAsDefaultProtocolClient('kimi-code', process.execPath, [path.resolve(process.argv[1])]);
      }
    } else {
      app.setAsDefaultProtocolClient('kimi-code');
    }
  } catch (error) {
    console.warn('Unable to register kimi-code protocol:', error.message);
  }
}

let mainWindow;
let activeProcesses = new Map();
const isDev = process.argv.includes('--dev') || process.env.NODE_ENV === 'development';

app.setAppUserModelId('com.conscious.app');

app.on('web-contents-created', (_, contents) => {
  contents.setWindowOpenHandler(({ url }) => {
    openTrustedExternal(url);
    return { action: 'deny' };
  });

  contents.on('will-navigate', (event, url) => {
    const current = contents.getURL();
    if (mainWindow && contents === mainWindow.webContents && url !== current) event.preventDefault();
  });
});

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 800,
    height: 600,
    minWidth: 800,
    minHeight: 600,
    frame: false,
    titleBarStyle: 'hidden',
    backgroundColor: '#0d1117',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: !isPortableRuntime(),
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: isDev,
    },
    icon: path.join(__dirname, 'assets', 'icon.png'),
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // DevTools: Ctrl+Shift+I or F12 in development only.
  mainWindow.webContents.on('before-input-event', (_event, input) => {
    if (isDev && ((input.control && input.shift && input.key === 'I') || input.key === 'F12')) {
      mainWindow.webContents.toggleDevTools();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(() => {
  registerProtocolClient();

  session.defaultSession.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });

  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Window controls
ipcMain.handle('window:minimize', () => mainWindow.minimize());
ipcMain.handle('window:maximize', () => {
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
});
ipcMain.handle('window:close', () => mainWindow.close());
ipcMain.handle('window:isMaximized', () => mainWindow.isMaximized());

// Settings storage
const settingsPath = path.join(app.getPath('userData'), 'settings.json');
const SETTINGS_SECRET_FIELDS = [
  'apiKey',
  'customApiKey',
  'providerApiKey',
  'kimiCodeApiKey',
  'kimiAccessToken',
  'kimiRefreshToken',
];
const DEFAULT_SETTINGS = {
  apiKey: '',
  model: 'k2.6-code-preview',
  workingDir: os.homedir(),
  theme: 'dark',
  autonomousMode: false,
  customBaseUrl: '',
  customApiKey: '',
  provider: '',
  providerApiKey: '',
};

function encryptSecret(value) {
  if (!value || typeof value !== 'string' || !safeStorage.isEncryptionAvailable()) return value;
  return {
    __secure: 'electron-safe-storage:v1',
    value: safeStorage.encryptString(value).toString('base64'),
  };
}

function decryptSecret(value) {
  if (!value || typeof value !== 'object' || value.__secure !== 'electron-safe-storage:v1') return value;
  try {
    return safeStorage.decryptString(Buffer.from(value.value, 'base64'));
  } catch {
    return '';
  }
}

function protectSettings(settings) {
  const protectedSettings = { ...settings };
  for (const field of SETTINGS_SECRET_FIELDS) {
    protectedSettings[field] = encryptSecret(protectedSettings[field]);
  }
  return protectedSettings;
}

function unprotectSettings(settings) {
  const unprotectedSettings = { ...DEFAULT_SETTINGS, ...settings };
  for (const field of SETTINGS_SECRET_FIELDS) {
    unprotectedSettings[field] = decryptSecret(unprotectedSettings[field]);
  }
  return unprotectedSettings;
}

function readJsonFile(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {}
  return fallback;
}

function writeJsonAtomic(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tempPath, filePath);
}

const GROK_COOKIE_NAME_MAP = {
  'x-anonuserid': 'xAnonUserId',
  'x-challenge': 'xChallenge',
  'x-signature': 'xSignature',
  'sso': 'ssoToken',
  'sso-rw': 'ssoRwToken',
  'cf_clearance': 'cfClearance',
};

function parseCookieHeader(cookieHeader) {
  const parsed = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return parsed;
  const cleaned = (() => {
    const trimmed = cookieHeader.trim();
    const curlMatch = trimmed.match(/cookie:\s*([^'"\r\n]+(?:;[^'"\r\n]+)*)/i);
    if (curlMatch?.[1]) return curlMatch[1].trim();
    return trimmed
      .replace(/^-H\s+['"]cookie:\s*/i, '')
      .replace(/^cookie:\s*/i, '')
      .replace(/['"]$/g, '');
  })();
  for (const part of cleaned.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed.slice(eqIdx + 1).trim();
    if (key) parsed[key] = value;
  }
  return parsed;
}

function normalizeGrokSession(raw) {
  if (!raw) return {};

  if (typeof raw === 'string') {
    try {
      return normalizeGrokSession(JSON.parse(raw));
    } catch {
      return normalizeGrokSession(parseCookieHeader(
        raw
          .replace(/^-H\s+['"]cookie:\s*/i, '')
          .replace(/^cookie:\s*/i, '')
          .replace(/['"]$/g, '')
      ));
    }
  }

  const session = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!value) continue;
    if (GROK_COOKIE_NAME_MAP[key]) session[GROK_COOKIE_NAME_MAP[key]] = value;
    else if (Object.values(GROK_COOKIE_NAME_MAP).includes(key)) session[key] = value;
  }

  if (session.ssoToken && !session.ssoRwToken) session.ssoRwToken = session.ssoToken;
  return session;
}

function mergeGrokSessions(...sessions) {
  return sessions.reduce((merged, session) => {
    const normalized = normalizeGrokSession(session);
    for (const [key, value] of Object.entries(normalized)) {
      if (value) merged[key] = value;
    }
    return merged;
  }, {});
}

function grokSessionMissingFields(session) {
  const normalized = normalizeGrokSession(session);
  const required = ['ssoToken', 'ssoRwToken', 'xAnonUserId', 'xChallenge', 'xSignature'];
  return required.filter((key) => !normalized[key]);
}

function isGrokSessionAgentReady(session) {
  return grokSessionMissingFields(session).length === 0;
}

function buildGrokCookieHeader(session) {
  const normalized = normalizeGrokSession(session);
  const parts = [];
  for (const [cookieName, sessionKey] of Object.entries(GROK_COOKIE_NAME_MAP)) {
    if (normalized[sessionKey]) parts.push(`${cookieName}=${normalized[sessionKey]}`);
  }
  return parts.join('; ');
}

function loadSettings() {
  return unprotectSettings(readJsonFile(settingsPath, {}));
}

function saveSettings(settings) {
  writeJsonAtomic(settingsPath, protectSettings(settings));
}

ipcMain.handle('settings:load', () => loadSettings());
ipcMain.handle('settings:save', (_, settings) => { saveSettings(settings); return true; });

// Session persistence
const sessionsPath = path.join(app.getPath('userData'), 'sessions.json');

ipcMain.handle('sessions:load', () => {
  return readJsonFile(sessionsPath, []);
});

ipcMain.handle('sessions:save', (_, sessions) => {
  try {
    writeJsonAtomic(sessionsPath, sessions);
    return true;
  } catch { return false; }
});

// Resolve relative paths against the user's working directory
function resolvePath(filePath) {
  if (!filePath) return filePath;
  if (path.isAbsolute(filePath)) return filePath;
  const settings = loadSettings();
  const base = settings.workingDir || os.homedir();
  return path.join(base, filePath);
}

function normalizeCwd(cwd) {
  const resolved = resolvePath(cwd || '.');
  return fs.existsSync(resolved) ? resolved : (loadSettings().workingDir || os.homedir());
}

function wildcardToRegExp(pattern) {
  const escaped = String(pattern || '*')
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function walkFiles(root, onFile, limit = 2000) {
  const ignoredDirs = new Set(['.git', 'node_modules', 'dist', 'out', 'build', '.next', '.cache']);
  let visited = 0;

  function walk(dir) {
    if (visited >= limit) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited >= limit) return;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!ignoredDirs.has(entry.name)) walk(fullPath);
      } else if (entry.isFile()) {
        visited += 1;
        onFile(fullPath);
      }
    }
  }

  walk(root);
}

function openTrustedExternal(target) {
  if (!target || typeof target !== 'string') return Promise.resolve(false);
  try {
    const url = target.match(/^[a-zA-Z]:[\\\/]/) || target.startsWith('/')
      ? new URL(`file:///${target.replace(/\\/g, '/')}`)
      : new URL(target);
    if (!['https:', 'http:', 'mailto:', 'file:'].includes(url.protocol)) return Promise.resolve(false);
    return shell.openExternal(url.toString()).then(() => true);
  } catch {
    return Promise.resolve(false);
  }
}

// File system tools
ipcMain.handle('fs:readFile', async (_, filePath) => {
  try {
    const resolved = resolvePath(filePath);
    const content = fs.readFileSync(resolved, 'utf8');
    const lines = content.split('\n');
    const numbered = lines.map((l, i) => `${i + 1}\t${l}`).join('\n');
    return { success: true, content: numbered, lines: lines.length, path: resolved };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:writeFile', async (_, filePath, content) => {
  try {
    const resolved = resolvePath(filePath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, content, 'utf8');
    return { success: true, path: resolved };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:listDir', async (_, dirPath) => {
  try {
    const resolved = resolvePath(dirPath);
    const entries = fs.readdirSync(resolved, { withFileTypes: true });
    return {
      success: true,
      entries: entries.map(e => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
        path: path.join(resolved, e.name),
        size: e.isFile() ? fs.statSync(path.join(resolved, e.name)).size : null,
      })).sort((a, b) => {
        if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
        return a.name.localeCompare(b.name);
      }),
    };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:exists', async (_, filePath) => {
  return fs.existsSync(resolvePath(filePath));
});

ipcMain.handle('fs:stat', async (_, filePath) => {
  try {
    const resolved = resolvePath(filePath);
    const stat = fs.statSync(resolved);
    return { success: true, isFile: stat.isFile(), isDir: stat.isDirectory(), size: stat.size, mtime: stat.mtime };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:mkdir', async (_, dirPath) => {
  try {
    const resolved = resolvePath(dirPath);
    fs.mkdirSync(resolved, { recursive: true });
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:delete', async (_, filePath) => {
  try {
    const resolved = resolvePath(filePath);
    const stat = fs.statSync(resolved);
    if (stat.isDirectory()) fs.rmSync(resolved, { recursive: true });
    else fs.unlinkSync(resolved);
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('fs:glob', async (_, pattern, cwd) => {
  try {
    const root = normalizeCwd(cwd);
    const matcher = wildcardToRegExp(pattern || '*');
    const files = [];
    walkFiles(root, (file) => {
      if (matcher.test(path.basename(file))) files.push(file);
    });
    return { success: true, files };
  } catch (e) {
    return { success: false, error: e.message, files: [] };
  }
});

ipcMain.handle('fs:grep', async (_, pattern, dir, fileGlob) => {
  try {
    const root = normalizeCwd(dir);
    const matcher = fileGlob ? wildcardToRegExp(fileGlob) : null;
    const needle = String(pattern || '');
    const matches = [];
    if (!needle) return { success: true, matches };

    walkFiles(root, (file) => {
      if (matches.length >= 100) return;
      if (matcher && !matcher.test(path.basename(file))) return;
      let content;
      try {
        const stat = fs.statSync(file);
        if (stat.size > 1024 * 1024) return;
        content = fs.readFileSync(file, 'utf8');
      } catch {
        return;
      }
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < 100; i++) {
        if (lines[i].includes(needle)) matches.push(`${file}:${i + 1}: ${lines[i]}`);
      }
    });
    return { success: true, matches };
  } catch (e) {
    return { success: false, error: e.message, matches: [] };
  }
});

// Open a file or URL in the default OS application (browser for HTML/URLs)
ipcMain.handle('shell:openExternal', async (_, target) => {
  try {
    const opened = await openTrustedExternal(target);
    if (!opened) return { success: false, error: 'Unsupported external URL.' };
    return { success: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});



// Detect whether a command needs PowerShell (uses PS-specific cmdlets) or can use cmd.exe
// cmd.exe is preferred because PowerShell waits for ALL child processes to exit,
// which causes commands like `adb devices` (spawns daemon) to hang indefinitely.
const PS_CMDLET_PATTERN = /\b(Invoke-WebRequest|Invoke-RestMethod|Get-ChildItem|Select-String|Select-Object|ForEach-Object|Where-Object|Set-Content|Get-Content|New-Item|Remove-Item|Test-Path|Write-Host|Start-Process|ConvertTo-Json|ConvertFrom-Json|Out-File|Compress-Archive|Expand-Archive)\b/i;

function pickShell(command) {
  if (process.platform !== 'win32') return '/bin/sh';
  const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows';
  if (PS_CMDLET_PATTERN.test(command)) {
    return path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  }
  return path.join(sysRoot, 'System32', 'cmd.exe');
}

// ─── SSH / SFTP via ssh2 (replaces plink + pscp — stdin-pipe approach broken on Windows) ──

const SSH2_CONNECT_TIMEOUT = 30000;   // 30s to establish connection
const SSH2_EXEC_TIMEOUT    = 900000;  // 15 min max for a single SSH command
const SSH2_STDOUT_CAP      = 10 * 1024 * 1024; // 10 MB memory cap per stream

// Shared tokenizer for plink/pscp command strings
function tokenizeCmd(cmd) {
  const tokens = [];
  let i = 0;
  while (i < cmd.length) {
    if (cmd[i] === ' ' || cmd[i] === '\t') { i++; continue; }
    if (cmd[i] === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') j++;
      tokens.push(cmd.slice(i + 1, j));
      i = j + 1;
    } else {
      let j = i;
      while (j < cmd.length && cmd[j] !== ' ' && cmd[j] !== '\t') j++;
      tokens.push(cmd.slice(i, j));
      i = j;
    }
  }
  return tokens;
}

// Parse a plink-style command into { user, host, port, password, remoteCmd }
function parsePlinkCommand(cmd) {
  cmd = cmd.replace(/^echo\s+y\s*\|\s*/i, '').trim(); // strip normalizeCommand wrapper
  const tokens = tokenizeCmd(cmd);
  let password = '', userHost = '', remoteCmd = '', port = 22;
  for (let k = 1; k < tokens.length; k++) {
    const t = tokens[k];
    if ((t === '-pw' || t === '--pw') && k + 1 < tokens.length) { password = tokens[++k]; }
    else if (t === '-P' && k + 1 < tokens.length) { port = parseInt(tokens[++k], 10) || 22; }
    else if (/^-(ssh2?|v|batch|no-antispoof|C|x|X|A|a|t|T)$/.test(t)) { /* skip plink flags */ }
    else if (t === '-hostkey' && k + 1 < tokens.length) { k++; /* skip hostkey value */ }
    else if (!t.startsWith('-') && t.includes('@') && !userHost) { userHost = t; }
    else if (!t.startsWith('-') && userHost && !remoteCmd) { remoteCmd = t; }
  }
  const atIdx = userHost.lastIndexOf('@');
  return {
    user: atIdx >= 0 ? userHost.slice(0, atIdx) : 'root',
    host: atIdx >= 0 ? userHost.slice(atIdx + 1) : userHost,
    port, password,
    remoteCmd: sanitizeRemoteCmd(remoteCmd),
  };
}

// Auto-fix remote commands that would stream forever and never exit
// These are common log-tailing commands that AI models emit without
// realising they'll hang the SSH session indefinitely.
function sanitizeRemoteCmd(cmd) {
  if (!cmd) return cmd;
  let c = cmd;

  // pm2 logs without --nostream → add --nostream so it prints and exits
  if (/\bpm2\s+logs?\b/.test(c) && !c.includes('--nostream')) {
    c = c.replace(/(pm2\s+logs?\b)/, '$1 --nostream');
  }

  // tail -f / tail --follow → tail (remove follow flag)
  c = c.replace(/\btail\s+(-[^\s]*f[^\s]*|--follow)\b/g, 'tail');

  // docker logs -f / docker logs --follow → docker logs --tail 100
  if (/\bdocker\s+logs\b/.test(c) && /\s(-f|--follow)\b/.test(c)) {
    c = c.replace(/\s+(-f|--follow)\b/g, '');
    if (!c.includes('--tail')) c = c.replace(/(docker\s+logs)/, '$1 --tail 100');
  }

  // journalctl -f / journalctl --follow → journalctl --no-pager -n 50
  if (/\bjournalctl\b/.test(c) && /\s(-f|--follow)\b/.test(c)) {
    c = c.replace(/\s+(-f|--follow)\b/g, '');
    if (!c.includes('--no-pager')) c += ' --no-pager';
    if (!/-n\s/.test(c)) c += ' -n 50';
  }

  return c;
}

// Detect if a path token is a remote SCP-style path (user@host:path or host:path)
// Must NOT match Windows drive letters like C:\ or D:/
function isRemotePath(token) {
  // Windows drive letter: single letter followed by :\ or :/
  if (/^[a-zA-Z]:[\\/]/.test(token)) return false;
  // Windows drive letter with just colon (e.g., "C:" alone)
  if (/^[a-zA-Z]:$/.test(token)) return false;
  // SCP remote path: [user@]host:path — host must be at least 2 chars (not a drive letter)
  return /^(?:[^@:]+@)?[^:@]{2,}:/.test(token);
}

// Parse a pscp-style command into { user, host, port, password, localPath, remotePath, direction, recursive }
// direction: 'upload' (local → remote) or 'download' (remote → local)
function parsePscpCommand(cmd) {
  const tokens = tokenizeCmd(cmd);
  let password = '', port = 22, recursive = false;
  const orderedPaths = []; // preserve order to detect direction
  for (let k = 1; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === '-pw' && k + 1 < tokens.length) { password = tokens[++k]; }
    else if (t === '-P' && k + 1 < tokens.length) { port = parseInt(tokens[++k], 10) || 22; }
    else if (t === '-r') { recursive = true; }
    else if (!t.startsWith('-')) { orderedPaths.push(t); }
  }

  let localPath = '', remotePath = '', user = 'root', host = '', direction = 'upload';
  for (let idx = 0; idx < orderedPaths.length; idx++) {
    const p = orderedPaths[idx];
    if (isRemotePath(p)) {
      const m = p.match(/^(?:([^@:]+)@)?([^:]+):(.*)$/);
      if (m) {
        user = m[1] || 'root';
        host = m[2];
        remotePath = m[3];
        // If remote path appeared FIRST in the token list, it's a download
        direction = idx === 0 ? 'download' : 'upload';
      }
    } else {
      localPath = p;
    }
  }
  return { user, host, port, password, localPath, remotePath, direction, recursive };
}

function isSshCommand(cmd)  { return /\bplink\b/i.test(cmd); }
function isSftpCommand(cmd) { return /\bpscp\b/i.test(cmd); }

// ssh2 connection helper — shared by sshExec and sftpTransfer
function ssh2Connect(params) {
  const { Client } = require('ssh2');
  const conn = new Client();
  const promise = new Promise((resolve, reject) => {
    conn.on('ready', () => resolve(conn));
    conn.on('error', reject);
  });
  conn.connect({
    host: params.host,
    port: params.port || 22,
    username: params.user,
    password: params.password,
    readyTimeout: SSH2_CONNECT_TIMEOUT,
    hostVerifier: () => true, // accept any host key (StrictHostKeyChecking=no equivalent)
  });
  return promise;
}

// Track active SSH connections so they can be killed on abort
let activeSshConnections = new Set();

// Execute a remote command over SSH with streaming output and a hard timeout
function sshExec({ user, host, port, password, remoteCmd }, onData, timeoutMs = SSH2_EXEC_TIMEOUT) {
  return new Promise(async (resolve) => {
    let conn, settled = false, timer, idleTimer;
    let stdout = '', stderr = '';

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(idleTimer);
      try { conn && activeSshConnections.delete(conn); } catch {}
      try { conn && conn.end(); } catch {}
      resolve(result);
    };

    // Hard timeout — absolute max execution time
    timer = setTimeout(() => finish({
      success: false, error: `SSH command timed out after ${timeoutMs / 1000}s`,
      stdout, stderr, exitCode: -1,
    }), timeoutMs);

    // Idle timeout — if no output for 60s, the command is likely hanging (streaming/tailing)
    // Finish gracefully with whatever output was collected so far
    const IDLE_TIMEOUT = 60000;
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        // Only trigger if we already have SOME output (command ran but is now idle)
        if (stdout.length > 0 || stderr.length > 0) {
          finish({ success: true, stdout, stderr, exitCode: 0 });
        }
      }, IDLE_TIMEOUT);
    };
    resetIdle();

    try {
      conn = await ssh2Connect({ user, host, port, password });
      activeSshConnections.add(conn);
    } catch (e) {
      return finish({ success: false, error: e.message, stdout, stderr, exitCode: -1 });
    }

    conn.on('close', () => finish({ success: false, error: 'Connection closed', stdout, stderr, exitCode: -1 }));
    conn.on('error', () => finish({ success: false, error: 'Connection error', stdout, stderr, exitCode: -1 }));

    conn.exec(remoteCmd || 'echo connected', (err, stream) => {
      if (err) return finish({ success: false, error: err.message, stdout, stderr, exitCode: -1 });

      stream.on('close', (code) => finish({ success: code === 0, stdout, stderr, exitCode: code }));

      stream.on('data', (data) => {
        const chunk = data.toString();
        if (stdout.length < SSH2_STDOUT_CAP) stdout += chunk;
        if (onData) onData({ stdout: chunk, stderr: '' });
        resetIdle();
      });
      stream.stderr.on('data', (data) => {
        const chunk = data.toString();
        if (stderr.length < SSH2_STDOUT_CAP) stderr += chunk;
        if (onData) onData({ stdout: '', stderr: chunk });
        resetIdle();
      });
    });
  });
}

// Upload or download files/directories over SFTP with streaming progress and timeout
function sftpTransfer({ user, host, port, password, localPath, remotePath, direction, recursive }, onData, timeoutMs = SSH2_EXEC_TIMEOUT) {
  return new Promise(async (resolve) => {
    const fsNode = require('fs');
    const pathNode = require('path');
    let conn, settled = false, timer;

    const finish = (err, summary = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { conn && conn.end(); } catch {}
      resolve(err
        ? { success: false, error: err.message || String(err), stdout: summary, stderr: '', exitCode: 1 }
        : { success: true, stdout: summary + '\nTransfer complete\n', stderr: '', exitCode: 0 }
      );
    };

    timer = setTimeout(() => finish(new Error(`SFTP timed out after ${timeoutMs / 1000}s`)), timeoutMs);

    try {
      conn = await ssh2Connect({ user, host, port, password });
    } catch (e) {
      return finish(e);
    }

    conn.sftp((err, sftp) => {
      if (err) return finish(err);

      // ── Upload ────────────────────────────────────────────────────────────
      function uploadDir(lDir, rDir, done) {
        sftp.mkdir(rDir, () => { // ignore error — dir may already exist
          let entries;
          try { entries = fsNode.readdirSync(lDir).filter(n => n !== '.' && n !== '..'); }
          catch (e) { return done(e); }
          let pending = entries.length;
          if (!pending) return done(null);
          let errors = 0;
          entries.forEach(name => {
            const lp = pathNode.join(lDir, name);
            const rp = rDir + '/' + name; // always forward-slash for remote POSIX paths
            let stat;
            try { stat = fsNode.statSync(lp); } catch { if (!--pending) done(errors ? new Error(`${errors} file(s) failed`) : null); return; }
            if (stat.isDirectory()) {
              uploadDir(lp, rp, (e) => { if (e) errors++; if (!--pending) done(errors ? new Error(`${errors} file(s) failed`) : null); });
            } else {
              sftp.fastPut(lp, rp, e => {
                if (e) { errors++; if (onData) onData({ stdout: `ERR: ${name}: ${e.message}\n`, stderr: '' }); }
                else { if (onData) onData({ stdout: `uploaded: ${rp}\n`, stderr: '' }); }
                if (!--pending) done(errors ? new Error(`${errors} file(s) failed`) : null);
              });
            }
          });
        });
      }

      // ── Download ──────────────────────────────────────────────────────────
      function downloadDir(rDir, lDir, done) {
        fsNode.mkdirSync(lDir, { recursive: true });
        sftp.readdir(rDir, (err, list) => {
          if (err) return done(err);
          const filtered = list.filter(e => e.filename !== '.' && e.filename !== '..');
          let pending = filtered.length;
          if (!pending) return done(null);
          let errors = 0;
          filtered.forEach(item => {
            const rp = rDir + '/' + item.filename;
            const lp = pathNode.join(lDir, item.filename);
            if (item.attrs.isDirectory()) {
              downloadDir(rp, lp, (e) => { if (e) errors++; if (!--pending) done(errors ? new Error(`${errors} item(s) failed`) : null); });
            } else {
              sftp.fastGet(rp, lp, e => {
                if (e) { errors++; if (onData) onData({ stdout: `ERR: ${item.filename}: ${e.message}\n`, stderr: '' }); }
                else { if (onData) onData({ stdout: `downloaded: ${lp}\n`, stderr: '' }); }
                if (!--pending) done(errors ? new Error(`${errors} item(s) failed`) : null);
              });
            }
          });
        });
      }

      if (direction === 'download') {
        // Remote → Local
        sftp.stat(remotePath, (err, stats) => {
          if (err) return finish(new Error(`Remote path not found: ${remotePath}: ${err.message}`));
          if (stats.isDirectory()) {
            const lDir = localPath || pathNode.basename(remotePath);
            downloadDir(remotePath, lDir, finish);
          } else {
            fsNode.mkdirSync(pathNode.dirname(localPath || '.'), { recursive: true });
            sftp.fastGet(remotePath, localPath || pathNode.basename(remotePath), finish);
          }
        });
      } else {
        // Local → Remote (upload)
        let cleanLocal = localPath.replace(/[\\\/]\*$/, ''); // strip trailing glob
        // Resolve relative paths against working directory
        if (cleanLocal && !pathNode.isAbsolute(cleanLocal)) {
          try {
            const s = loadSettings();
            const base = s.workingDir || os.homedir();
            cleanLocal = pathNode.resolve(base, cleanLocal);
          } catch { cleanLocal = pathNode.resolve(os.homedir(), cleanLocal); }
        }
        if (!cleanLocal) {
          return finish(new Error(`Local path is empty — the pscp command may have been malformed. Check that the local file path is correct.`));
        }
        let stat;
        try { stat = fsNode.statSync(cleanLocal); }
        catch (e) { return finish(new Error(`Local path not found: ${cleanLocal} — verify the file/directory exists before uploading.`)); }
        if (stat.isDirectory() || recursive) {
          uploadDir(cleanLocal, remotePath, finish);
        } else {
          sftp.fastPut(cleanLocal, remotePath, finish);
        }
      }
    });
  });
}

// Track running tool processes so we can kill them on stop
let runningToolProcs = new Set();

// Shell execution — 5 minute timeout for normal commands
ipcMain.handle('shell:exec', async (_, command, cwd) => {
  // Route plink/SSH commands through ssh2 (plink stdin-pipe approach doesn't work on Windows)
  if (isSshCommand(command)) return sshExec(parsePlinkCommand(command), null);
  // Route pscp file-transfer commands through ssh2 SFTP
  if (isSftpCommand(command)) return sftpTransfer(parsePscpCommand(command), null);
  return new Promise((resolve) => {
    const settings = loadSettings();
    const workDir = cwd || settings.workingDir || os.homedir();
    const proc = exec(command, { cwd: workDir, maxBuffer: 1024 * 1024 * 10, timeout: 300000, shell: pickShell(command) }, (err, stdout, stderr) => {
      runningToolProcs.delete(proc);
      const code = err ? (err.code ?? (err.killed ? -1 : 1)) : 0;
      resolve({
        success: code === 0,
        stdout: stdout || '',
        stderr: stderr || '',
        exitCode: code,
      });
    });
    runningToolProcs.add(proc);
  });
});

// Kill all running tool processes (called when user clicks Stop)
ipcMain.handle('shell:abortAll', async () => {
  const count = runningToolProcs.size;
  for (const proc of runningToolProcs) {
    try {
      if (process.platform === 'win32' && proc.pid) {
        // On Windows, proc.kill() only kills the shell (cmd.exe), not its children (e.g. plink).
        // taskkill /F /T kills the entire process tree.
        exec(`taskkill /F /T /PID ${proc.pid}`, () => {});
      } else {
        proc.kill('SIGTERM');
        try { proc.kill('SIGKILL'); } catch {}
      }
    } catch {}
  }
  runningToolProcs.clear();
  return { killed: count };
});

// Long-running shell execution — 15 minute timeout for builds, installs, etc.
ipcMain.handle('shell:execLong', async (event, command, cwd) => {
  // Route plink/SSH commands through ssh2 (plink stdin-pipe approach doesn't work on Windows)
  if (isSshCommand(command)) {
    return sshExec(parsePlinkCommand(command), chunk => {
      event.sender.send('shell:liveOutput', { command, stdout: chunk.stdout, stderr: chunk.stderr });
    });
  }
  // Route pscp file-transfer commands through ssh2 SFTP
  if (isSftpCommand(command)) {
    return sftpTransfer(parsePscpCommand(command), chunk => {
      event.sender.send('shell:liveOutput', { command, stdout: chunk.stdout, stderr: chunk.stderr });
    });
  }
  return new Promise((resolve) => {
    const settings = loadSettings();
    const workDir = cwd || settings.workingDir || os.homedir();
    let stdout = '', stderr = '';
    let lastUpdate = Date.now();
    const spawnEnv = { ...process.env, CI: '1', GRADLE_OPTS: '-Dorg.gradle.daemon=false' };
    const proc = spawn(command, {
      cwd: workDir,
      shell: pickShell(command),
      env: spawnEnv,
    });
    runningToolProcs.add(proc);

    proc.stdout.on('data', (data) => {
      const chunk = data.toString();
      stdout += chunk;
      if (Date.now() - lastUpdate > 500) {
        lastUpdate = Date.now();
        event.sender.send('shell:liveOutput', { command, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) });
      }
    });
    proc.stderr.on('data', (data) => {
      const chunk = data.toString();
      stderr += chunk;
      if (Date.now() - lastUpdate > 500) {
        lastUpdate = Date.now();
        event.sender.send('shell:liveOutput', { command, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) });
      }
    });
    proc.on('close', (code) => {
      runningToolProcs.delete(proc);
      resolve({
        success: code === 0,
        stdout: stdout || '',
        stderr: stderr || '',
        exitCode: code,
      });
    });
    proc.on('error', (err) => {
      runningToolProcs.delete(proc);
      resolve({ success: false, error: err.message, stdout, stderr, exitCode: -1 });
    });

    // 15 minute safety timeout
    setTimeout(() => {
      try {
        if (process.platform === 'win32' && proc.pid) {
          exec(`taskkill /F /T /PID ${proc.pid}`, () => {});
        } else {
          proc.kill();
        }
      } catch {}
      runningToolProcs.delete(proc);
      resolve({
        success: false,
        stdout: stdout || '',
        stderr: stderr || '',
        exitCode: -1,
        error: 'Command timed out after 15 minutes',
      });
    }, 900000);
  });
});

ipcMain.handle('shell:spawn', async (event, command, cwd, id) => {
  return new Promise((resolve) => {
    const settings = loadSettings();
    const workDir = cwd || settings.workingDir || os.homedir();
    const proc = spawn(command, { cwd: workDir, shell: pickShell(command) });
    activeProcesses.set(id, proc);
    let stdout = '', stderr = '';

    proc.stdout.on('data', (data) => {
      stdout += data.toString();
      event.sender.send('shell:output', { id, data: data.toString(), type: 'stdout' });
    });
    proc.stderr.on('data', (data) => {
      stderr += data.toString();
      event.sender.send('shell:output', { id, data: data.toString(), type: 'stderr' });
    });
    proc.on('close', (code) => {
      activeProcesses.delete(id);
      resolve({ success: code === 0, stdout, stderr, exitCode: code });
    });
    proc.on('error', (err) => {
      activeProcesses.delete(id);
      resolve({ success: false, error: err.message, stdout, stderr });
    });
  });
});

ipcMain.handle('shell:kill', async (_, id) => {
  const proc = activeProcesses.get(id);
  if (proc) { proc.kill(); activeProcesses.delete(id); return true; }
  return false;
});

// Dialog
ipcMain.handle('dialog:openDirectory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('dialog:openFile', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('shell:openPath', async (_, p) => {
  shell.openPath(p);
});

// OAuth - open Moonshot login in embedded browser window
ipcMain.handle('auth:oauthLogin', async (event) => {
  return new Promise((resolve) => {
    const authWin = new BrowserWindow({
      width: 520,
      height: 680,
      parent: mainWindow,
      modal: true,
      title: 'Sign in to Moonshot AI',
      backgroundColor: '#0d1117',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
      },
    });

    // Load the Moonshot platform - user logs in and we extract the API key
    authWin.loadURL('https://platform.kimi.ai/console/api-keys');

    authWin.webContents.on('did-navigate', async (e, url) => {
      // If user reaches API keys page, try to extract a key
      if (url.includes('/console/api-keys') || url.includes('/api-keys')) {
        // Inject script to look for API key elements
        setTimeout(async () => {
          try {
            const result = await authWin.webContents.executeJavaScript(`
              (function() {
                // Try to find any visible API key text on the page
                const inputs = document.querySelectorAll('input[type="text"], input[readonly]');
                for (const inp of inputs) {
                  if (inp.value && inp.value.startsWith('sk-')) return inp.value;
                }
                const spans = document.querySelectorAll('span, td, code, pre');
                for (const s of spans) {
                  const t = s.innerText || s.textContent;
                  if (t && t.trim().startsWith('sk-') && t.trim().length > 20) return t.trim();
                }
                return null;
              })()
            `);
            if (result && result.startsWith('sk-')) {
              authWin.close();
              resolve({ success: true, apiKey: result });
            }
          } catch { }
        }, 1500);
      }
    });

    // User manually closed the window
    authWin.on('closed', () => {
      resolve({ success: false, cancelled: true });
    });

    // Handle custom protocol callback kimi-code://oauth/callback?key=sk-...
    authWin.webContents.on('will-navigate', (e, url) => {
      if (url.startsWith('kimi-code://')) {
        e.preventDefault();
        const parsed = new URL(url);
        const key = parsed.searchParams.get('key') || parsed.searchParams.get('api_key');
        if (key) {
          authWin.close();
          resolve({ success: true, apiKey: key });
        }
      }
    });
  });
});

// Auth: check if logged in
ipcMain.handle('auth:status', () => {
  const settings = loadSettings();
  return { loggedIn: !!settings.apiKey, apiKey: settings.apiKey ? '***' : null };
});

// Auth: logout
ipcMain.handle('auth:logout', async () => {
  const settings = loadSettings();
  settings.apiKey = '';
  saveSettings(settings);
  // Clear session cookies
  try { await session.defaultSession.clearStorageData(); } catch { }
  return true;
});

// ── Kimi Pro Device Code OAuth ──────────────────────────────────────────────

function kimiAuthPost(path, fields) {
  const https = require('https');
  const body = formEncode(fields);
  const headers = kimiAuthHeaders(Buffer.byteLength(body));
  return new Promise((resolve) => {
    const req = https.request({
      hostname: KIMI_AUTH_HOST, port: 443, path,
      method: 'POST', headers,
    }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          resolve({ _status: res.statusCode, ...parsed });
        } catch (e) {
          resolve({ _status: res.statusCode, _raw: data, error: `parse_error: ${e.message}` });
        }
      });
    });
    req.on('error', e => resolve({ _status: 0, error: e.message }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ _status: 0, error: 'timeout' }); });
    req.write(body); req.end();
  });
}

// Step 1: request a device code from auth.kimi.com
ipcMain.handle('auth:kimiProDeviceAuth', async () => {
  const res = await kimiAuthPost('/api/oauth/device_authorization', { client_id: KIMI_CLIENT_ID });
  if (res.device_code) return { success: true, ...res };
  return { success: false, error: res.error || res._raw || `HTTP ${res._status}` };
});

// Step 2: poll for access token (called repeatedly by renderer until granted or expired)
ipcMain.handle('auth:kimiProPollToken', async (_, deviceCode) => {
  const res = await kimiAuthPost('/api/oauth/token', {
    client_id: KIMI_CLIENT_ID,
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (res.access_token) return { success: true, ...res };
  return { success: false, error: res.error || `HTTP ${res._status}` };
});

// Step 3: refresh an expired access token
ipcMain.handle('auth:kimiProRefresh', async (_, refreshToken) => {
  // Use form-encoded body (the auth endpoint expects form data, not JSON)
  const body = formEncode({
    client_id: KIMI_CLIENT_ID,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  const https = require('https');
  return new Promise((resolve) => {
    const req = https.request({
      hostname: KIMI_AUTH_HOST,
      port: 443,
      path: '/api/oauth/token',
      method: 'POST',
      headers: kimiAuthHeaders(Buffer.byteLength(body)),
    }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try {
          const result = JSON.parse(data);
          if (result.access_token) {
            resolve({ success: true, ...result });
          } else {
            resolve({ success: false, error: result.error_description || result.error || `HTTP ${res.statusCode}` });
          }
        } catch (e) {
          resolve({ success: false, error: `Parse error: ${e.message}` });
        }
      });
    });
    req.on('error', e => resolve({ success: false, error: e.message }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ success: false, error: 'Timeout' }); });
    req.write(body);
    req.end();
  });
});

// ── OpenAI OAuth (exact Codex CLI flow) ──
const OPENAI_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const OPENAI_AUTH_URL = 'https://auth.openai.com/oauth/authorize';
const OPENAI_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const OPENAI_REDIRECT_PORT = 1455;
const OPENAI_REDIRECT_URI = `http://localhost:${OPENAI_REDIRECT_PORT}/auth/callback`;

ipcMain.handle('auth:openaiOAuth', async () => {
  const http = require('http');
  const https = require('https');
  const { shell } = require('electron');
  const crypto = require('crypto');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const oauthState = crypto.randomBytes(32).toString('base64url');

  return new Promise((resolve) => {
    let resolved = false;
    const server = http.createServer(async (req, res) => {
      if (resolved) { res.end(); return; }
      const url = new URL(req.url, `http://localhost:${OPENAI_REDIRECT_PORT}`);

      // Handle the /auth/callback from OpenAI
      if (url.pathname === '/auth/callback') {
        const authCode = url.searchParams.get('code');
        const error = url.searchParams.get('error');

        if (error || !authCode) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#1a1a2e;color:#e0e0e0"><h2 style="color:#f85149">Authentication Failed</h2><p>' + (url.searchParams.get('error_description') || error || 'Unknown error') + '</p></body></html>');
          resolved = true; server.close();
          resolve({ success: false, error: url.searchParams.get('error_description') || error || 'No auth code' });
          return;
        }

        // Exchange auth code for tokens (PKCE)
        try {
          const tokenBody = new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: OPENAI_CLIENT_ID,
            code: authCode,
            redirect_uri: OPENAI_REDIRECT_URI,
            code_verifier: codeVerifier,
          }).toString();

          const tokenResult = await new Promise((tokenResolve) => {
            const tokenReq = https.request(OPENAI_TOKEN_URL, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(tokenBody),
              },
            }, (tokenRes) => {
              let data = '';
              tokenRes.on('data', c => { data += c; });
              tokenRes.on('end', () => {
                try { tokenResolve(JSON.parse(data)); }
                catch { tokenResolve({ error: 'parse_error', raw: data }); }
              });
            });
            tokenReq.on('error', e => tokenResolve({ error: e.message }));
            tokenReq.setTimeout(30000, () => { tokenReq.destroy(); tokenResolve({ error: 'timeout' }); });
            tokenReq.write(tokenBody);
            tokenReq.end();
          });

          // The token response should contain access_token and/or id_token
          const token = tokenResult.access_token || tokenResult.id_token;
          if (token) {
            // Extract account info from the id_token JWT
            let accountId = null, planType = null;
            const idToken = tokenResult.id_token || token;
            try {
              const payload = idToken.split('.')[1];
              const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString());
              const authClaim = decoded['https://api.openai.com/auth'] || {};
              accountId = authClaim.chatgpt_account_id || null;
              planType = authClaim.chatgpt_plan_type || null;
            } catch {}

            // Show success page inline (no redirect needed)
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(`<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#1a1a2e;color:#e0e0e0"><h2 style="color:#10a37f">✓ Signed in to OpenAI</h2><p>Plan: ${planType || 'ChatGPT'}</p><p>You can close this window and return to Conscious.</p></body></html>`);
            resolved = true;
            setTimeout(() => server.close(), 1000);
            resolve({
              success: true,
              access_token: token,
              id_token: idToken,
              account_id: accountId,
              plan_type: planType,
              refresh_token: tokenResult.refresh_token || null,
            });
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#1a1a2e;color:#e0e0e0"><h2 style="color:#f85149">Token Exchange Failed</h2><p>' + (tokenResult.error_description || tokenResult.error || 'No token received') + '</p></body></html>');
            resolved = true; server.close();
            resolve({ success: false, error: tokenResult.error_description || tokenResult.error || 'Token exchange failed' });
          }
        } catch (e) {
          res.writeHead(200, { 'Content-Type': 'text/html' });
          res.end('<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#1a1a2e;color:#e0e0e0"><h2 style="color:#f85149">Error</h2><p>' + e.message + '</p></body></html>');
          resolved = true; server.close();
          resolve({ success: false, error: e.message });
        }
        return;
      }

      // Handle the /success confirmation page
      if (url.pathname === '/success') {
        const planType = url.searchParams.get('plan_type') || 'ChatGPT';
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#1a1a2e;color:#e0e0e0"><h2 style="color:#10a37f">✓ Signed in to OpenAI</h2><p>Plan: ${planType}</p><p>You can close this window and return to Conscious.</p></body></html>`);
        return;
      }

      res.writeHead(404); res.end();
    });

    server.on('error', (e) => {
      if (!resolved) { resolved = true; resolve({ success: false, error: `Could not start local server: ${e.message}` }); }
    });

    server.listen(OPENAI_REDIRECT_PORT, '127.0.0.1', () => {
      // Exact params from Codex CLI
      const params = new URLSearchParams({
        response_type: 'code',
        client_id: OPENAI_CLIENT_ID,
        redirect_uri: OPENAI_REDIRECT_URI,
        scope: 'openid profile email offline_access',
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        id_token_add_organizations: 'true',
        codex_cli_simplified_flow: 'true',
        state: oauthState,
        originator: 'codex_cli_rs',
      });
      const authUrl = `${OPENAI_AUTH_URL}?${params.toString()}`;
      shell.openExternal(authUrl);
    });

    // Timeout after 5 minutes
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        server.close();
        resolve({ success: false, error: 'Login timed out (5 minutes)' });
      }
    }, 300000);
  });
});

// ── Google / Gemini OAuth ──────────────────────────────────────────────────

ipcMain.handle('auth:googleOAuth', async () => {
  const configError = requireGoogleOAuthConfig();
  if (configError) return configError;

  const http = require('http');
  const https = require('https');
  const crypto = require('crypto');
  const net = require('net');

  // Pick a random available port
  const port = await new Promise((res, rej) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
    s.on('error', rej);
  });

  const redirectUri = `http://127.0.0.1:${port}/oauth2callback`;
  const state = crypto.randomBytes(16).toString('hex');

  const authUrl = `${GOOGLE_AUTH_URL}?` + new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'select_account',
    state,
  }).toString();

  shell.openExternal(authUrl);

  return new Promise((resolve) => {
    let resolved = false;
    const server = http.createServer(async (req, res) => {
      if (resolved) { res.end(); return; }
      const u = new URL(req.url, `http://127.0.0.1:${port}`);
      if (!u.pathname.includes('oauth2callback')) { res.writeHead(404); res.end(); return; }

      const code = u.searchParams.get('code');
      const error = u.searchParams.get('error');

      if (error || !code) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#0d1117;color:#e0e0e0"><h2 style="color:#f85149">Google Sign-in Failed</h2><p>' + (error || 'No authorization code') + '</p></body></html>');
        resolved = true; server.close();
        resolve({ success: false, error: error || 'No authorization code' });
        return;
      }

      // Exchange code for tokens
      try {
        const tokenBody = new URLSearchParams({
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code,
        }).toString();

        const tokens = await new Promise((tok_res, tok_rej) => {
          const r = https.request('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(tokenBody) },
          }, (tr) => {
            let d = ''; tr.on('data', c => d += c);
            tr.on('end', () => { try { tok_res(JSON.parse(d)); } catch (e) { tok_rej(e); } });
          });
          r.on('error', tok_rej);
          r.write(tokenBody); r.end();
        });

        if (!tokens.access_token) throw new Error(tokens.error_description || tokens.error || 'No access token');

        // Decode id_token for user info
        let email = null, name = null, picture = null;
        try {
          const idPayload = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());
          email = idPayload.email;
          name = idPayload.name;
          picture = idPayload.picture;
        } catch {}

        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#0d1117;color:#e0e0e0"><h2 style="color:#4285f4">✓ Signed in to Google</h2><p>${email || ''}</p><p>You can close this window.</p></body></html>`);
        resolved = true;
        setTimeout(() => server.close(), 1000);
        resolve({
          success: true,
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          id_token: tokens.id_token,
          expiry_date: Date.now() + (tokens.expires_in || 3600) * 1000,
          email, name, picture,
        });
      } catch (e) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body style="font-family:system-ui;text-align:center;padding:60px;background:#0d1117;color:#e0e0e0"><h2 style="color:#f85149">Error</h2><p>' + e.message + '</p></body></html>');
        resolved = true; server.close();
        resolve({ success: false, error: e.message });
      }
    });

    server.on('error', (e) => {
      if (!resolved) { resolved = true; resolve({ success: false, error: e.message }); }
    });

    server.listen(port, '127.0.0.1');

    // Timeout after 5 minutes
    setTimeout(() => {
      if (!resolved) {
        resolved = true; server.close();
        resolve({ success: false, error: 'Login timed out (5 minutes)' });
      }
    }, 300000);
  });
});

// ── Google / Gemini OAuth — User Code Flow (gemini-cli style, PKCE) ──────────
// Instead of a local HTTP server, opens Google auth with redirect to
// https://codeassist.google.com/authcode, which shows the user a code to paste back.

ipcMain.handle('auth:googleOAuthUserCodeInit', async () => {
  const configError = requireGoogleOAuthConfig();
  if (configError) return configError;

  const crypto = require('crypto');
  const codeVerifier = crypto.randomBytes(32).toString('base64url');
  const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = 'https://codeassist.google.com/authcode';

  const authUrl = `${GOOGLE_AUTH_URL}?` + new URLSearchParams({
    client_id: GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_OAUTH_SCOPES,
    access_type: 'offline',
    prompt: 'select_account',
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  }).toString();

  shell.openExternal(authUrl);
  return { success: true, authUrl, codeVerifier, state };
});

ipcMain.handle('auth:googleOAuthUserCodeExchange', async (_, { code, codeVerifier }) => {
  const configError = requireGoogleOAuthConfig();
  if (configError) return configError;

  const https = require('https');
  const redirectUri = 'https://codeassist.google.com/authcode';

  return new Promise((resolve) => {
    const body = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code: code.trim(),
      code_verifier: codeVerifier,
    }).toString();

    const req = https.request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const tokens = JSON.parse(d);
          if (!tokens.access_token) {
            resolve({ success: false, error: tokens.error_description || tokens.error || 'No access token returned' });
            return;
          }
          let email = null, name = null, picture = null;
          try {
            const idPayload = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url').toString());
            email = idPayload.email; name = idPayload.name; picture = idPayload.picture;
          } catch {}
          resolve({
            success: true,
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            id_token: tokens.id_token,
            expiry_date: Date.now() + (tokens.expires_in || 3600) * 1000,
            email, name, picture,
          });
        } catch (e) { resolve({ success: false, error: e.message }); }
      });
    });
    req.on('error', e => resolve({ success: false, error: e.message }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ success: false, error: 'Timeout' }); });
    req.write(body); req.end();
  });
});

ipcMain.handle('auth:googleRefresh', async (_, refreshToken) => {
  const configError = requireGoogleOAuthConfig();
  if (configError) return configError;

  const https = require('https');
  return new Promise((resolve) => {
    const body = new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString();
    const req = https.request('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body) },
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try {
          const t = JSON.parse(d);
          if (t.access_token) {
            resolve({ success: true, access_token: t.access_token, expiry_date: Date.now() + (t.expires_in || 3600) * 1000 });
          } else {
            resolve({ success: false, error: t.error_description || t.error || 'Token refresh failed' });
          }
        } catch (e) { resolve({ success: false, error: e.message }); }
      });
    });
    req.on('error', e => resolve({ success: false, error: e.message }));
    req.setTimeout(15000, () => { req.destroy(); resolve({ success: false, error: 'Timeout' }); });
    req.write(body); req.end();
  });
});

// ── Grok Super Grok OAuth (BrowserWindow SSO cookie extraction) ──────────────

ipcMain.handle('auth:perplexityOAuth', async () => {
  return new Promise((resolve) => {
    const authWin = new BrowserWindow({ width: 600, height: 750, webPreferences: { nodeIntegration: false, contextIsolation: true }, autoHideMenuBar: true });
    const authSession = authWin.webContents.session;

    authWin.loadURL('https://www.perplexity.ai/');
    let resolved = false;

    const tryExtractCookie = async () => {
      try {
        const cookies = await authSession.cookies.get({});
        const tokenCookie = cookies.find(c => c.name === '__Secure-next-auth.session-token' || c.name === 'next-auth.session-token');
        if (tokenCookie && tokenCookie.value) {
          if (!resolved) {
            resolved = true;
            clearInterval(pollId);
            authWin.close();
            resolve({ success: true, sessionToken: tokenCookie.value });
          }
        }
      } catch {}
    };

    authWin.webContents.on('did-navigate', tryExtractCookie);
    authWin.webContents.on('did-navigate-in-page', tryExtractCookie);
    const pollId = setInterval(tryExtractCookie, 1500);

    authWin.on('closed', () => {
      clearInterval(pollId);
      if (!resolved) { resolved = true; resolve({ success: false, cancelled: true }); }
    });

    setTimeout(() => {
      clearInterval(pollId);
      if (!resolved) {
        resolved = true;
        try { authWin.close(); } catch {}
        resolve({ success: false, error: 'Login timed out (5 minutes)' });
      }
    }, 300000);
  });
});

ipcMain.handle('auth:grokOAuth', async () => {
  return new Promise((resolve) => {
    const grokAuthPartition = `grok-auth-${Date.now()}`;
    const authSession = session.fromPartition(grokAuthPartition);
    let capturedSession = {};
    let firstSsoSeenAt = null;
    const authWin = new BrowserWindow({
      width: 520,
      height: 700,
      parent: mainWindow,
      modal: true,
      title: 'Sign in to Grok',
      backgroundColor: '#000000',
      webPreferences: {
        nodeIntegration: false,
        contextIsolation: true,
        partition: grokAuthPartition,
      },
    });

    authSession.webRequest.onBeforeSendHeaders(
      { urls: ['https://grok.com/rest/app-chat/*'] },
      (details, callback) => {
        const cookieHeader = details.requestHeaders?.Cookie || details.requestHeaders?.cookie;
        if (cookieHeader) {
          capturedSession = mergeGrokSessions(capturedSession, cookieHeader);
        }
        callback({ requestHeaders: details.requestHeaders });
      }
    );

    authWin.loadURL('https://grok.com');
    let resolved = false;

    const tryExtractCookie = async () => {
      try {
        const url = authWin.webContents.getURL();
        // Only extract after landing back on grok.com proper (not auth sub-domains)
        if (!url.startsWith('https://grok.com')) return;
        const cookies = await authSession.cookies.get({ domain: 'grok.com' });
        const cookieSession = {};
        for (const cookie of cookies) {
          if (GROK_COOKIE_NAME_MAP[cookie.name] && cookie.value) {
            cookieSession[GROK_COOKIE_NAME_MAP[cookie.name]] = cookie.value;
          }
        }
        capturedSession = mergeGrokSessions(capturedSession, cookieSession);
        if (!capturedSession.ssoToken) return;
        if (!firstSsoSeenAt) firstSsoSeenAt = Date.now();
        const missingFields = grokSessionMissingFields(capturedSession);
        const missingOnlyExtendedCookies = missingFields.length > 0 && missingFields.every((key) =>
          ['xAnonUserId', 'xChallenge', 'xSignature'].includes(key)
        );
        if (missingOnlyExtendedCookies && Date.now() - firstSsoSeenAt < 5000) return;
        if (!resolved) {
          resolved = true;
          clearInterval(pollId);
          authWin.close();
          const normalized = normalizeGrokSession(capturedSession);
          resolve({
            success: true,
            ...normalized,
            missingFields: grokSessionMissingFields(normalized),
          });
        }
      } catch {}
    };

    authWin.webContents.on('did-navigate', tryExtractCookie);
    authWin.webContents.on('did-navigate-in-page', tryExtractCookie);
    const pollId = setInterval(tryExtractCookie, 1500);

    authWin.on('closed', () => {
      clearInterval(pollId);
      if (!resolved) { resolved = true; resolve({ success: false, cancelled: true }); }
    });

    setTimeout(() => {
      clearInterval(pollId);
      if (!resolved) {
        resolved = true;
        try { authWin.close(); } catch {}
        resolve({ success: false, error: 'Login timed out (5 minutes)' });
      }
    }, 300000);
  });
});

function codeAssistPost(path, accessToken, body) {
  const https = require('https');
  return new Promise((resolve) => {
    const bodyStr = JSON.stringify(body);
    const req = https.request({
      hostname: GOOGLE_CODEASSIST_ENDPOINT,
      path: `/${GOOGLE_CODEASSIST_VERSION}${path}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + accessToken,
        'Content-Length': Buffer.byteLength(bodyStr),
      },
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d) }); }
        catch (e) { resolve({ status: res.statusCode, body: null, raw: d }); }
      });
    });
    req.on('error', e => resolve({ status: 0, error: e.message }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 0, error: 'Timeout' }); });
    req.write(bodyStr); req.end();
  });
}

function codeAssistGet(path, accessToken) {
  const https = require('https');
  return new Promise((resolve) => {
    const req = https.request({
      hostname: GOOGLE_CODEASSIST_ENDPOINT,
      path: `/${GOOGLE_CODEASSIST_VERSION}/${path}`,
      method: 'GET',
      headers: { 'Authorization': 'Bearer ' + accessToken },
    }, (res) => {
      let d = ''; res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(d) }); }
        catch (e) { resolve({ status: res.statusCode, body: null, raw: d }); }
      });
    });
    req.on('error', e => resolve({ status: 0, error: e.message }));
    req.setTimeout(20000, () => { req.destroy(); resolve({ status: 0, error: 'Timeout' }); });
    req.end();
  });
}

ipcMain.handle('auth:googleLoadProject', async (_, accessToken) => {
  const r = await codeAssistPost(':loadCodeAssist', accessToken, {});
  if (r.error) return { success: false, error: r.error };
  if (r.status !== 200) return { success: false, error: `HTTP ${r.status}` };
  const j = r.body;
  if (j.cloudaicompanionProject) {
    return { success: true, projectId: j.cloudaicompanionProject, tier: j.currentTier?.name || 'Free' };
  }
  // No active project — return tier options so renderer can trigger onboarding
  return {
    success: true,
    projectId: null,
    needsOnboarding: true,
    allowedTiers: j.allowedTiers || [],
    currentTier: j.currentTier || null,
  };
});

// Provision a free Gemini Code Assist project for new users (mirrors gemini-cli setup.ts)
ipcMain.handle('auth:googleOnboardUser', async (_, accessToken) => {
  // Free tier: tierId = 'free-tier', no cloudaicompanionProject (server auto-provisions a managed project)
  const body = { tierId: 'free-tier' };
  const r = await codeAssistPost(':onboardUser', accessToken, body);
  if (r.error) return { success: false, error: r.error };
  if (r.status !== 200) return { success: false, error: `HTTP ${r.status}: ${JSON.stringify(r.body || r.raw || '')}` };
  const j = r.body;

  // If it's a Long-Running Operation, poll until done (up to ~2 minutes)
  if (j.name && !j.cloudaicompanionProject) {
    for (let i = 0; i < 24; i++) {
      await new Promise(res => setTimeout(res, 5000));
      const poll = await codeAssistGet(`operations/${j.name.split('/').pop()}`, accessToken);
      if (poll.body?.done) {
        const projectId = poll.body?.response?.cloudaicompanionProject?.id
          || poll.body?.response?.cloudaicompanionProject;
        if (projectId) return { success: true, projectId };
        return { success: false, error: 'Onboarding completed but no project returned', raw: JSON.stringify(poll.body) };
      }
    }
    return { success: false, error: 'Onboarding timed out' };
  }

  // Immediate response
  const projectId = j.cloudaicompanionProject?.id || j.cloudaicompanionProject;
  if (projectId) return { success: true, projectId };
  return { success: false, error: 'No project in onboard response', raw: JSON.stringify(j) };
});

// Parse a custom base URL into { hostname, port, basePath, secure }
function parseCustomBaseUrl(rawUrl) {
  const u = new URL(rawUrl.replace(/\/+$/, ''));
  return {
    hostname: u.hostname,
    port: u.port ? parseInt(u.port) : (u.protocol === 'https:' ? 443 : 80),
    basePath: u.pathname,
    secure: u.protocol === 'https:',
  };
}

// Kimi API proxy (to avoid CORS issues)
ipcMain.handle('kimi:chat', async (event, { messages, model, apiKey, kimiAccessToken, kimiCodeApiKey, tools, customBaseUrl, customApiKey, provider, providerApiKey }) => {
  const https = require('https');
  const http = require('http');
  // For gemini_oauth_direct, providerApiKey is a JSON session; extract the access_token
  if (provider === 'gemini_oauth_direct' && providerApiKey) {
    try { providerApiKey = JSON.parse(providerApiKey).access_token || providerApiKey; } catch {}
  }
  // For gemini_vertex_oauth keep JSON; extract tokens separately
  let vertexAccessToken_chat = null, vertexProjectId_chat = null;
  if (provider === 'gemini_vertex_oauth' && providerApiKey) {
    try {
      const gp = typeof providerApiKey === 'string' ? JSON.parse(providerApiKey) : providerApiKey;
      vertexAccessToken_chat = gp.access_token;
      vertexProjectId_chat = gp.project_id;
    } catch {}
  }
  const useProvider = !!(provider && PROVIDERS[provider] && providerApiKey);
  const useCustom = !useProvider && !!(customBaseUrl && customApiKey);
  const useKimiPro = !useProvider && !useCustom && !!(kimiAccessToken || kimiCodeApiKey);
  const proAuth = kimiCodeApiKey || kimiAccessToken;

  let hostname, port, basePath, transport;
  if (useProvider) {
    const cfg = PROVIDERS[provider];
    hostname = cfg.hostname; port = cfg.port; basePath = cfg.basePath;
    transport = cfg.secure ? https : http;
  } else if (useCustom) {
    const parsed = parseCustomBaseUrl(customBaseUrl);
    hostname = parsed.hostname; port = parsed.port; basePath = parsed.basePath;
    transport = parsed.secure ? https : http;
  } else {
    hostname = useKimiPro ? KIMI_CODE_API_HOST : 'api.moonshot.ai';
    port = 443; basePath = useKimiPro ? KIMI_CODE_API_PATH : '/v1';
    transport = https;
  }

  const providerCfg = useProvider ? PROVIDERS[provider] : null;
  const isResponsesApi = providerCfg?.useResponsesApi;
  const isGeminiVertex_chat = providerCfg?.useGeminiVertex;
  const isAqKey_chat = provider === 'gemini' && typeof providerApiKey === 'string' && providerApiKey.startsWith('AQ.');
  if (isAqKey_chat) { hostname = 'generativelanguage.googleapis.com'; basePath = '/v1beta'; }

  return new Promise((resolve) => {
    let bodyObj;
    if (isResponsesApi) {
      // ChatGPT Codex backend requires: stream:true, store:false, instructions
      const sysMsg = messages.find(m => m.role === 'system');
      // Convert Chat Completions messages to Responses API input format
      const inputItems = [];
      for (const m of messages) {
        if (m.role === 'system') continue;
        // Assistant message with tool calls → function_call items
        if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
          for (const tc of m.tool_calls) {
            inputItems.push({
              type: 'function_call',
              call_id: tc.id || `call_${inputItems.length}`,
              name: tc.function?.name || '',
              arguments: tc.function?.arguments || '{}',
            });
          }
          // Also include any text content from the assistant
          if (m.content) {
            inputItems.push({ type: 'message', role: 'assistant', content: m.content });
          }
        }
        // Tool result → function_call_output
        else if (m.role === 'tool') {
          inputItems.push({
            type: 'function_call_output',
            call_id: m.tool_call_id || '',
            output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
          });
        }
        // Regular user/assistant messages — must include type: "message" for Responses API
        else if (m.role === 'user' || m.role === 'assistant') {
          inputItems.push({ type: 'message', role: m.role, content: m.content || '' });
        }
      }
      // Build Responses API body — store:false is required by chatgpt.com/backend-api/codex
      bodyObj = {
        model: model,
        input: inputItems,
        instructions: sysMsg?.content || 'You are a helpful coding assistant.',
        stream: true,
        store: false,
        truncation: 'auto',  // Auto-trim older messages instead of failing on context_length_exceeded
      };
      if (tools && tools.length > 0) {
        bodyObj.tools = tools.map(t => ({
          type: 'function',
          name: t.function?.name || t.name,
          description: t.function?.description || t.description || '',
          parameters: t.function?.parameters || t.parameters || {},
        }));
        bodyObj.tool_choice = 'auto';
      }
    } else if (isGeminiVertex_chat || isAqKey_chat) {
      // Vertex AI and AQ. key API both use native Gemini body format
      const sysMsg = messages.find(m => m.role === 'system');
      const contents = messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: m.content || '' }],
      }));
      bodyObj = {
        contents,
        systemInstruction: sysMsg ? { parts: [{ text: sysMsg.content }] } : undefined,
        generationConfig: { temperature: 1.0 },
      };
    } else if (useKimiPro) {
      // Kimi Code API uses Anthropic Messages format
      const sysMsg = messages.find(m => m.role === 'system');
      const anthropicMsgs = messages.filter(m => m.role !== 'system').map(m => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content || '',
      }));
      bodyObj = {
        model: KIMI_CODE_MODEL,
        messages: anthropicMsgs,
        max_tokens: 1024,
      };
      if (sysMsg?.content) bodyObj.system = sysMsg.content;
    } else {
      bodyObj = {
        model: (useProvider || useCustom) ? model : (model || 'kimi-k2.5'),
        messages,
        tools: tools || undefined,
        tool_choice: tools ? 'auto' : undefined,
        stream: false,
      };
    }
    // Kimi-specific defaults for non-streaming path
    if (!useProvider && !useCustom && !(isGeminiVertex_chat || isAqKey_chat) && !isResponsesApi && !useKimiPro) {
      // Standard Moonshot API
      bodyObj.max_tokens = 32768;
      bodyObj.temperature = 0.6;
    }
    const body = JSON.stringify(bodyObj);

    let reqPath_chat, reqHeaders_chat;
    if (isGeminiVertex_chat && vertexProjectId_chat) {
      const modelName = model || 'gemini-2.5-pro';
      reqPath_chat = `${basePath}/projects/${vertexProjectId_chat}/locations/us-central1/publishers/google/models/${modelName}:generateContent`;
      reqHeaders_chat = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${vertexAccessToken_chat}`,
        'x-goog-user-project': vertexProjectId_chat,
        'Content-Length': Buffer.byteLength(body),
      };
    } else if (isAqKey_chat) {
      const modelName = model || 'gemini-2.5-flash';
      reqPath_chat = `${basePath}/models/${modelName}:generateContent`;
      reqHeaders_chat = {
        'Content-Type': 'application/json',
        'x-goog-api-key': providerApiKey,
        'Content-Length': Buffer.byteLength(body),
      };
    } else if (useKimiPro) {
      reqPath_chat = `${basePath}/messages`;
      reqHeaders_chat = {
        'Content-Type': 'application/json',
        'x-api-key': proAuth,
        'anthropic-version': '2023-06-01',
        'User-Agent': 'claude-code/1.0.0',
        'Content-Length': Buffer.byteLength(body),
      };
    } else {
      reqPath_chat = isResponsesApi ? `${basePath}/responses` : `${basePath}/chat/completions`;
      reqHeaders_chat = {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${useProvider ? providerApiKey : (useCustom ? customApiKey : apiKey)}`,
        'Content-Length': Buffer.byteLength(body),
        ...(isResponsesApi ? codexHeaders(providerApiKey) : {}),
      };
    }

    // ── DEBUG LOGGING ──
    if (isResponsesApi) {
      console.log('[Codex kimi:chat] POST', `${hostname}${reqPath_chat}`);
      console.log('[Codex kimi:chat] Headers:', JSON.stringify({ ...reqHeaders_chat, Authorization: 'Bearer <redacted>' }, null, 2));
      console.log('[Codex kimi:chat] Body:', body);
    }

    const options = {
      hostname, port,
      path: reqPath_chat,
      method: 'POST',
      headers: reqHeaders_chat,
    };

    const req = transport.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        if (isResponsesApi) {
          console.log('[Codex kimi:chat] Response status:', res.statusCode);
          console.log('[Codex kimi:chat] Response body:', data.slice(0, 2000));
        }
        try {
          if (isResponsesApi) {
            // Parse SSE stream and extract text deltas
            let content = '';
            const lines = data.split('\n');
            for (const line of lines) {
              if (line.startsWith('data: ')) {
                try {
                  const evt = JSON.parse(line.slice(6));
                  if (evt.type === 'response.output_text.delta') {
                    content += evt.delta || '';
                  }
                } catch {}
              }
            }
            resolve({
              success: res.statusCode >= 200 && res.statusCode < 300,
              data: { choices: [{ message: { role: 'assistant', content } }] },
              statusCode: res.statusCode,
            });
          } else if (useKimiPro) {
            // Anthropic Messages response format → normalize to OpenAI format
            const parsed = JSON.parse(data);
            const textParts = (parsed.content || []).filter(c => c.type === 'text').map(c => c.text);
            const content = textParts.join('');
            resolve({
              success: res.statusCode >= 200 && res.statusCode < 300,
              data: { choices: [{ message: { role: 'assistant', content } }] },
              statusCode: res.statusCode,
            });
          } else {
            const parsed = JSON.parse(data);
            resolve({ success: res.statusCode >= 200 && res.statusCode < 300, data: parsed, statusCode: res.statusCode });
          }
        } catch (e) {
          resolve({ success: false, error: `Parse error: ${e.message} | Raw: ${data.slice(0, 500)}`, raw: data });
        }
      });
    });

    req.on('error', (e) => resolve({ success: false, error: e.message }));
    req.setTimeout(60000, () => { req.destroy(); resolve({ success: false, error: 'Request timeout' }); });
    req.write(body);
    req.end();
  });
});

// Kimi streaming chat
let currentKimiReq = null; // Track current request for abort
let abortRequested = false; // Global flag checked by streaming promise

ipcMain.handle('kimi:abort', async () => {
  abortRequested = true;
  let killed = 0;

  // 1. Destroy the active HTTP streaming request
  if (currentKimiReq) {
    try { currentKimiReq.destroy(); } catch {}
    currentKimiReq = null;
    killed++;
  }

  // 2. Kill all active SSH connections (plink commands routed through ssh2)
  for (const conn of activeSshConnections) {
    try { conn.end(); } catch {}
    try { conn.destroy(); } catch {}
    killed++;
  }
  activeSshConnections.clear();

  return { success: true, killed };
});

ipcMain.handle('kimi:chatStream', async (event, { messages, model, apiKey, kimiAccessToken, kimiCodeApiKey, tools, customBaseUrl, customApiKey, provider, providerApiKey }) => {
  const https = require('https');
  const http = require('http');
  // For gemini_oauth_direct, providerApiKey is a JSON session; extract the access_token
  if (provider === 'gemini_oauth_direct' && providerApiKey) {
    try { providerApiKey = JSON.parse(providerApiKey).access_token || providerApiKey; } catch {}
  }
  const useProvider = !!(provider && PROVIDERS[provider] && providerApiKey);
  const useCustom = !useProvider && !!(customBaseUrl && customApiKey);
  const useKimiPro = !useProvider && !useCustom && !!(kimiAccessToken || kimiCodeApiKey);
  const proAuth = kimiCodeApiKey || kimiAccessToken;

  let hostname, port, basePath, transport;
  if (useProvider) {
    const cfg = PROVIDERS[provider];
    hostname = cfg.hostname; port = cfg.port; basePath = cfg.basePath;
    transport = cfg.secure ? https : http;
  } else if (useCustom) {
    const parsed = parseCustomBaseUrl(customBaseUrl);
    hostname = parsed.hostname; port = parsed.port; basePath = parsed.basePath;
    transport = parsed.secure ? https : http;
  } else {
    hostname = useKimiPro ? KIMI_CODE_API_HOST : 'api.moonshot.ai';
    port = 443; basePath = useKimiPro ? KIMI_CODE_API_PATH : '/v1';
    transport = https;
  }

  const providerCfg = useProvider ? PROVIDERS[provider] : null;
  const isResponsesApi = providerCfg?.useResponsesApi;
  const isGeminiCodeAssist = providerCfg?.useGeminiCodeAssist;
  const isGeminiVertex = providerCfg?.useGeminiVertex;
  const isGrokOAuth = providerCfg?.useGrokOAuth;
  const isPerplexityOAuth = providerCfg?.usePerplexityOAuth;
  // AQ. prefix = new Google API key format: must use native endpoint + x-goog-api-key header
  const isAqKey = provider === 'gemini' && typeof providerApiKey === 'string' && providerApiKey.startsWith('AQ.');
  const isGeminiNative = providerCfg?.useGeminiNative || isAqKey;
  // For AQ. keys, override hostname/basePath to native endpoint
  if (isAqKey) { hostname = 'generativelanguage.googleapis.com'; basePath = '/v1beta'; }

  // For gemini_oauth / gemini_vertex_oauth: providerApiKey is JSON { access_token, project_id, ... }
  let geminiAccessToken = null, geminiProjectId = null;
  if ((isGeminiCodeAssist || isGeminiVertex) && providerApiKey) {
    try {
      const gp = typeof providerApiKey === 'string' ? JSON.parse(providerApiKey) : providerApiKey;
      geminiAccessToken = gp.access_token;
      geminiProjectId = gp.project_id;
    } catch { geminiAccessToken = providerApiKey; }
  }

  // For grok_oauth: providerApiKey is JSON string { ssoToken, ssoRwToken, cfClearance }
  let grokSession = {};
  if (isGrokOAuth && providerApiKey) {
    try {
      grokSession = normalizeGrokSession(providerApiKey);
    } catch {
      grokSession = normalizeGrokSession({ ssoToken: providerApiKey });
    }
  }

  let bodyObj;
  if (isResponsesApi) {
    const sysMsg = messages.find(m => m.role === 'system');
    // Convert Chat Completions messages to Responses API input format
    const inputItems = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        for (const tc of m.tool_calls) {
          inputItems.push({
            type: 'function_call',
            call_id: tc.id || `call_${inputItems.length}`,
            name: tc.function?.name || '',
            arguments: tc.function?.arguments || '{}',
          });
        }
        if (m.content) inputItems.push({ type: 'message', role: 'assistant', content: m.content });
      } else if (m.role === 'tool') {
        inputItems.push({
          type: 'function_call_output',
          call_id: m.tool_call_id || '',
          output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        });
      } else if (m.role === 'user' || m.role === 'assistant') {
        // type: "message" is required by the Responses API
        inputItems.push({ type: 'message', role: m.role, content: m.content || '' });
      }
    }
    // Build Responses API body — store:false is required by chatgpt.com/backend-api/codex
    bodyObj = {
      model: model,
      input: inputItems,
      instructions: sysMsg?.content || 'You are a helpful coding assistant.',
      stream: true,
      store: false,
    };
    if (tools && tools.length > 0) {
      bodyObj.tools = tools.map(t => ({
        type: 'function',
        name: t.function?.name || t.name,
        description: t.function?.description || t.description || '',
        parameters: t.function?.parameters || t.parameters || {},
      }));
      bodyObj.tool_choice = 'auto';
    }
  } else if (isGeminiCodeAssist) {
    // Google Gemini Code Assist API (cloudcode-pa.googleapis.com)
    const sysMsg = messages.find(m => m.role === 'system');
    const contents = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        // Tool result → function response part
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name: m.tool_call_id || 'tool', response: { output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) } } }],
        });
      } else if (m.role === 'assistant' && m.tool_calls) {
        // Assistant tool call → functionCall parts
        contents.push({
          role: 'model',
          parts: m.tool_calls.map(tc => ({ functionCall: { name: tc.function?.name || '', args: (() => { try { return JSON.parse(tc.function?.arguments || '{}'); } catch { return {}; } })() } })),
        });
      } else {
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content || '' }],
        });
      }
    }
    const geminiTools = tools && tools.length > 0 ? [{
      functionDeclarations: tools.map(t => ({
        name: t.function?.name || t.name,
        description: t.function?.description || t.description || '',
        parameters: (() => {
          const p = t.function?.parameters || t.parameters || {};
          return { type: 'OBJECT', properties: p.properties || {}, required: p.required || [] };
        })(),
      })),
    }] : undefined;
    bodyObj = {
      model: model || 'gemini-3.1-pro-preview',
      project: geminiProjectId,
      request: {
        contents,
        systemInstruction: sysMsg ? { parts: [{ text: sysMsg.content }] } : undefined,
        tools: geminiTools,
        generationConfig: { temperature: 1.0 },
      },
    };
  } else if (isGeminiNative) {
    // Standard Gemini API (generativelanguage.googleapis.com) — no project wrapper
    const sysMsg = messages.find(m => m.role === 'system');
    const contents = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        contents.push({
          role: 'user',
          parts: [{ functionResponse: { name: m.tool_call_id || 'tool', response: { output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) } } }],
        });
      } else if (m.role === 'assistant' && m.tool_calls) {
        contents.push({
          role: 'model',
          parts: m.tool_calls.map(tc => ({ functionCall: { name: tc.function?.name || '', args: (() => { try { return JSON.parse(tc.function?.arguments || '{}'); } catch { return {}; } })() } })),
        });
      } else {
        contents.push({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content || '' }],
        });
      }
    }
    const geminiNativeTools = tools && tools.length > 0 ? [{
      functionDeclarations: tools.map(t => ({
        name: t.function?.name || t.name,
        description: t.function?.description || t.description || '',
        parameters: (() => {
          const p = t.function?.parameters || t.parameters || {};
          return { type: 'OBJECT', properties: p.properties || {}, required: p.required || [] };
        })(),
      })),
    }] : undefined;
    bodyObj = {
      contents,
      systemInstruction: sysMsg ? { parts: [{ text: sysMsg.content }] } : undefined,
      tools: geminiNativeTools,
      generationConfig: { temperature: 1.0 },
    };
  } else if (isGrokOAuth) {
    // grok.com web API — compile messages into a single message string
    const sysMsg = messages.find(m => m.role === 'system');
    const nonSys = messages.filter(m => m.role !== 'system');
    let compiled = '';
    if (sysMsg?.content) compiled += sysMsg.content + '\n\n';
    // Include prior turns as readable context
    if (nonSys.length > 1) {
      for (const m of nonSys.slice(0, -1)) {
        const role = m.role === 'assistant' ? 'Assistant' : 'User';
        compiled += `${role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`;
      }
      compiled += '\n';
    }
    const lastMsg = nonSys[nonSys.length - 1];
    compiled += typeof lastMsg?.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg?.content || '');
    const grokModel = GROK_WEB_MODEL_MAP[model] || GROK_WEB_MODEL_MAP['grok-4.20'];
    bodyObj = {
      temporary: true,
      message: compiled.trim(),
      modelConfig: {
        modelName: grokModel.modelName,
        modelMode: grokModel.modelMode,
      },
      disableSearch: false,
      enableImageGeneration: false,
      fileAttachments: [],
      responseMetadata: {},
    };
  } else if (isPerplexityOAuth) {
    const sysMsg = messages.find(m => m.role === 'system');
    const nonSys = messages.filter(m => m.role !== 'system');
    let compiled = '';
    if (sysMsg?.content) compiled += sysMsg.content + '\n\n';
    if (nonSys.length > 1) {
      for (const m of nonSys.slice(0, -1)) {
        const role = m.role === 'assistant' ? 'Assistant' : 'User';
        compiled += `${role}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`;
      }
      compiled += '\n';
    }
    const lastMsg = nonSys[nonSys.length - 1];
    compiled += typeof lastMsg?.content === 'string' ? lastMsg.content : JSON.stringify(lastMsg?.content || '');
    
    const perplexityModelMap = {
      'sonar-pro': 'experimental', 'sonar-reasoning': 'pplx_reasoning',
      'gpt-4o': 'gpt4o', 'claude-3.5-sonnet': 'claude2', 'claude-3.7-sonnet': 'claude2',
      'gemini-2.0-flash': 'gemini2flash', 'r1': 'r1', 'o3-mini': 'o3mini'
    };

    bodyObj = {
      query_str: compiled.trim(),
      params: {
        attachments: [],
        frontend_context_uuid: require('crypto').randomUUID(),
        frontend_uuid: require('crypto').randomUUID(),
        is_incognito: false,
        language: 'en-US',
        last_backend_uuid: null,
        mode: 'copilot',
        model_preference: perplexityModelMap[model] || 'experimental',
        source: 'default',
        sources: ['web'],
        version: '2.18'
      }
    };
  } else if (useKimiPro) {
    // Kimi Code API uses Anthropic Messages format (not OpenAI)
    const sysMsg = messages.find(m => m.role === 'system');
    const anthropicMsgs = [];
    for (const m of messages) {
      if (m.role === 'system') continue;
      if (m.role === 'tool') {
        // Tool results in Anthropic format
        anthropicMsgs.push({
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: m.tool_call_id || '', content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }],
        });
      } else if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
        // Assistant message with tool calls
        const content = [];
        if (m.content) content.push({ type: 'text', text: m.content });
        for (const tc of m.tool_calls) {
          let args = tc.function?.arguments || '{}';
          try { args = JSON.parse(args); } catch { args = {}; }
          content.push({ type: 'tool_use', id: tc.id || '', name: tc.function?.name || '', input: args });
        }
        anthropicMsgs.push({ role: 'assistant', content });
      } else {
        anthropicMsgs.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content || '' });
      }
    }
    bodyObj = {
      model: KIMI_CODE_MODEL,
      messages: anthropicMsgs,
      max_tokens: 32768,
      stream: true,
    };
    if (sysMsg?.content) bodyObj.system = sysMsg.content;
    // Add tools in Anthropic format
    if (tools && tools.length > 0) {
      bodyObj.tools = tools.map(t => ({
        name: t.function?.name || t.name,
        description: t.function?.description || t.description || '',
        input_schema: t.function?.parameters || t.parameters || { type: 'object', properties: {} },
      }));
    }
  } else {
    bodyObj = {
      model: (useProvider || useCustom) ? model : (model || 'k2.6-code-preview'),
      messages,
      tools: tools && tools.length > 0 ? tools : undefined,
      tool_choice: tools && tools.length > 0 ? 'auto' : undefined,
      stream: true,
    };
  }
  // Kimi-specific defaults; skip for custom/external providers to avoid param validation errors
  if (!useProvider && !useCustom && !isGeminiCodeAssist && !isGeminiNative && !isGeminiVertex && !isGrokOAuth && !useKimiPro) {
    // Standard Moonshot API (api.moonshot.ai)
    bodyObj.max_tokens = 32768;
    bodyObj.temperature = 0.6;
    bodyObj.stream_options = { include_usage: true };
  }
  const body = JSON.stringify(bodyObj);

  // Build request options
  let reqPath, reqHeaders;
  if (isGeminiCodeAssist) {
    reqPath = `${basePath}:streamGenerateContent?alt=sse`;
    reqHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${geminiAccessToken}`,
      'Content-Length': Buffer.byteLength(body),
    };
  } else if (isGeminiVertex) {
    const modelName = model || 'gemini-2.5-pro';
    reqPath = `${basePath}/projects/${geminiProjectId}/locations/us-central1/publishers/google/models/${modelName}:streamGenerateContent?alt=sse`;
    reqHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${geminiAccessToken}`,
      'x-goog-user-project': geminiProjectId,
      'Content-Length': Buffer.byteLength(body),
    };
  } else if (isGeminiNative) {
    const modelName = model || 'gemini-2.5-flash';
    reqPath = `${basePath}/models/${modelName}:streamGenerateContent?alt=sse`;
    reqHeaders = isAqKey ? {
      'Content-Type': 'application/json',
      'x-goog-api-key': providerApiKey,
      'Content-Length': Buffer.byteLength(body),
    } : {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${providerApiKey}`,
      'Content-Length': Buffer.byteLength(body),
    };
  } else if (isGrokOAuth) {
    reqPath = `${basePath}/conversations/new`;
    const grokCookieHeader = buildGrokCookieHeader(grokSession);
    reqHeaders = {
      'Content-Type': 'application/json',
      'accept': '*/*',
      'accept-language': 'en-GB,en;q=0.9',
      'cookie': grokCookieHeader,
      'origin': 'https://grok.com',
      'priority': 'u=1, i',
      'referer': 'https://grok.com/',
      'sec-ch-ua': '"Not/A)Brand";v="8", "Chromium";v="131", "Google Chrome";v="131"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
      'sec-fetch-dest': 'empty',
      'sec-fetch-mode': 'cors',
      'sec-fetch-site': 'same-origin',
      'sec-gpc': '1',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Content-Length': Buffer.byteLength(body),
    };
  } else if (isPerplexityOAuth) {
    reqPath = `${basePath}/perplexity_ask`;
    reqHeaders = {
      'Content-Type': 'application/json',
      'accept': 'text/event-stream',
      'cookie': `next-auth.session-token=${providerApiKey}`,
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'origin': 'https://www.perplexity.ai',
      'referer': 'https://www.perplexity.ai/',
      'Content-Length': Buffer.byteLength(body),
    };
  } else if (useKimiPro) {
    // Kimi Code API uses Anthropic Messages protocol
    reqPath = `${basePath}/messages`;
    reqHeaders = {
      'Content-Type': 'application/json',
      'x-api-key': proAuth,
      'anthropic-version': '2023-06-01',
      'User-Agent': 'claude-code/1.0.0',
      'Content-Length': Buffer.byteLength(body),
    };
  } else {
    reqPath = isResponsesApi ? `${basePath}/responses` : `${basePath}/chat/completions`;
    reqHeaders = {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${useProvider ? providerApiKey : (useCustom ? customApiKey : apiKey)}`,
      'Content-Length': Buffer.byteLength(body),
      ...(isResponsesApi ? codexHeaders(providerApiKey) : {}),
    };
  }

  // ── DEBUG LOGGING ──
  if (isResponsesApi) {
    console.log('[Codex chatStream] POST', `${hostname}${reqPath}`);
    console.log('[Codex chatStream] Headers:', JSON.stringify({ ...reqHeaders, Authorization: 'Bearer <redacted>' }, null, 2));
    console.log('[Codex chatStream] Body:', JSON.stringify(bodyObj, null, 2));
  }

  const options = {
    hostname, port,
    path: reqPath,
    method: 'POST',
    headers: reqHeaders,
  };

  if (isGrokOAuth && !isGrokSessionAgentReady(grokSession)) {
    const missing = grokSessionMissingFields(grokSession).join(', ');
    return {
      success: false,
      error: `Grok login session is incomplete. Missing cookies: ${missing}. Paste the full browser cookie header from the Grok /rest/app-chat/conversations/new request in the Login Session field.`,
      statusCode: 400,
    };
  }

  abortRequested = false; // Reset abort flag at start of each stream

  return new Promise((resolve) => {
    let fullContent = '';
    let fullReasoningContent = '';
    let usage = null;
    let finishReason = null;
    let streamSseError = null; // Tracks errors embedded in SSE stream (e.g. Responses API rate limits)
    let resolved = false; // Guard against double-resolve (abort + end race)

    const safeResolve = (result) => {
      if (resolved) return;
      resolved = true;
      currentKimiReq = null;
      resolve(result);
    };

    const req = transport.request(options, (res) => {
      currentKimiReq = req; // Also set here in case of race
      let buffer = '';
      let toolCalls = [];
      let rawBody = '';

      // Handle abrupt connection close (e.g. user clicked Stop while streaming)
      // req.destroy() during active streaming emits 'close' on res, NOT 'end'
      res.on('close', () => {
        if (!resolved && (abortRequested || res.destroyed || req.destroyed)) {
          safeResolve({
            success: true,
            content: fullContent || '',
            reasoningContent: fullReasoningContent || null,
            toolCalls: null,
            usage: usage || null,
            finishReason: 'abort',
          });
        }
      });

      res.on('data', (chunk) => {
        const chunkStr = chunk.toString();
        rawBody += chunkStr;

        // If non-200 status, collect raw body for error reporting
        if (res.statusCode !== 200) return;

        buffer += chunkStr;
        const lines = buffer.split('\n');
        buffer = lines.pop();

        for (const line of lines) {
          // Kimi Code API (api.kimi.com) sends "data:{json}" without space
          // Standard SSE (api.moonshot.ai) sends "data: {json}" with space
          // Handle both formats
          if (!line.startsWith('data:')) continue;
          const data = line.startsWith('data: ') ? line.slice(6).trim() : line.slice(5).trim();
          if (data === '[DONE]') continue;
          try {
            const parsed = JSON.parse(data);

            // Gemini Code Assist SSE format (cloudcode-pa.googleapis.com) — candidates under .response
            if (isGeminiCodeAssist) {
              const cands = parsed?.response?.candidates;
              if (cands && cands.length > 0) {
                for (const cand of cands) {
                  if (!cand.content?.parts) continue;
                  for (const part of cand.content.parts) {
                    if (part.text) {
                      fullContent += part.text;
                      event.sender.send('kimi:stream', { type: 'content', content: part.text });
                    }
                    if (part.functionCall) {
                      const idx = toolCalls.length;
                      const argStr = JSON.stringify(part.functionCall.args || {});
                      toolCalls.push({
                        id: `call_${idx}`,
                        type: 'function',
                        function: { name: part.functionCall.name || '', arguments: argStr },
                      });
                      event.sender.send('kimi:stream', {
                        type: 'tool_call',
                        index: idx,
                        name: part.functionCall.name || '',
                        argumentsChunk: argStr,
                        argumentsSoFar: argStr,
                      });
                    }
                  }
                  if (cand.finishReason && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
                    finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
                  }
                }
              }
              if (parsed?.response?.usageMetadata) usage = parsed.response.usageMetadata;
              continue;
            }

            // Standard Gemini API SSE format — candidates at top level
            // Covers: generativelanguage.googleapis.com (isGeminiNative/AQ. keys) and Vertex AI
            if (isGeminiNative || isGeminiVertex) {
              const cands = parsed?.candidates;
              if (cands && cands.length > 0) {
                for (const cand of cands) {
                  if (!cand.content?.parts) continue;
                  for (const part of cand.content.parts) {
                    if (part.text) {
                      fullContent += part.text;
                      event.sender.send('kimi:stream', { type: 'content', content: part.text });
                    }
                    if (part.functionCall) {
                      const idx = toolCalls.length;
                      const argStr = JSON.stringify(part.functionCall.args || {});
                      toolCalls.push({
                        id: `call_${idx}`,
                        type: 'function',
                        function: { name: part.functionCall.name || '', arguments: argStr },
                      });
                      event.sender.send('kimi:stream', {
                        type: 'tool_call',
                        index: idx,
                        name: part.functionCall.name || '',
                        argumentsChunk: argStr,
                        argumentsSoFar: argStr,
                      });
                    }
                  }
                  // Gemini returns STOP even for tool calls — check toolCalls first
                  if (cand.finishReason && cand.finishReason !== 'FINISH_REASON_UNSPECIFIED') {
                    finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
                  }
                }
              }
              if (parsed?.usageMetadata) usage = parsed.usageMetadata;
              continue;
            }

            // grok.com web API SSE format (Super Grok subscription)
            if (isGrokOAuth) {
              const resp = parsed?.result?.response;
              if (resp) {
                if (resp.token) {
                  if (resp.isThinking || resp.responseType === 'THINKING') {
                    fullReasoningContent += resp.token;
                    event.sender.send('kimi:stream', { type: 'thinking', content: resp.token });
                  } else {
                    fullContent += resp.token;
                    event.sender.send('kimi:stream', { type: 'content', content: resp.token });
                  }
                }
                if (resp.isSoftStop || resp.isHardStop) finishReason = 'stop';
              }
              continue;
            }

            // Perplexity web API SSE format
            if (isPerplexityOAuth) {
              require('fs').appendFileSync('C:/Users/Lonyibe Philip/.gemini/antigravity/scratch/perplex.log', parsed.text ? JSON.stringify(parsed) + '\n' : JSON.stringify(parsed) + '\n');
              if (parsed && parsed.text) {
                try {
                  const inner = JSON.parse(parsed.text);
                  let ans = null;

                  if (Array.isArray(inner)) {
                    // Perplexity new format: array of steps. Find the last one with content.answer
                    const finalStep = inner.slice().reverse().find(step => step?.content?.answer);
                    if (finalStep) {
                      // content.answer is another JSON string
                      try {
                        const deeplyNested = JSON.parse(finalStep.content.answer);
                        ans = deeplyNested.answer;
                      } catch {
                        ans = finalStep.content.answer;
                      }
                    }
                  } else if (inner && typeof inner === 'object') {
                    ans = inner.answer || inner.text || inner.message;
                  } else if (typeof inner === 'string') {
                    ans = inner;
                  }
                  
                  if (!ans) ans = parsed.text;

                  if (ans && typeof ans === 'string') {
                    if (ans.length > fullContent.length) {
                      const delta = ans.slice(fullContent.length);
                      fullContent += delta;
                      event.sender.send('kimi:stream', { type: 'content', content: delta });
                    }
                  }
                } catch {
                  // Not JSON inside text, maybe text is just the text
                  if (typeof parsed.text === 'string' && parsed.text.length > fullContent.length) {
                    const delta = parsed.text.slice(fullContent.length);
                    fullContent += delta;
                    event.sender.send('kimi:stream', { type: 'content', content: delta });
                  }
                }
              } else if (parsed && parsed.answer) {
                const ans = parsed.answer;
                if (ans.length > fullContent.length) {
                  const delta = ans.slice(fullContent.length);
                  fullContent += delta;
                  event.sender.send('kimi:stream', { type: 'content', content: delta });
                }
              }
              continue;
            }

            // Kimi Code API — Anthropic Messages SSE format
            if (useKimiPro) {
              if (parsed.type === 'content_block_delta') {
                if (parsed.delta?.type === 'text_delta' && parsed.delta?.text) {
                  fullContent += parsed.delta.text;
                  event.sender.send('kimi:stream', { type: 'content', content: parsed.delta.text });
                }
                if (parsed.delta?.type === 'thinking_delta' && parsed.delta?.thinking) {
                  fullReasoningContent += parsed.delta.thinking;
                  event.sender.send('kimi:stream', { type: 'thinking', content: parsed.delta.thinking });
                }
                // Tool call arguments streaming
                if (parsed.delta?.type === 'input_json_delta' && parsed.delta?.partial_json) {
                  const idx = toolCalls.length - 1;
                  if (idx >= 0) {
                    toolCalls[idx].function.arguments += parsed.delta.partial_json;
                    event.sender.send('kimi:stream', {
                      type: 'tool_call',
                      index: idx,
                      name: toolCalls[idx].function.name,
                      argumentsChunk: parsed.delta.partial_json,
                      argumentsSoFar: toolCalls[idx].function.arguments,
                    });
                  }
                }
              }
              // Tool use block start
              if (parsed.type === 'content_block_start' && parsed.content_block?.type === 'tool_use') {
                const idx = toolCalls.length;
                toolCalls.push({
                  id: parsed.content_block.id || `call_${idx}`,
                  type: 'function',
                  function: { name: parsed.content_block.name || '', arguments: '' },
                });
              }
              if (parsed.type === 'message_delta') {
                if (parsed.delta?.stop_reason === 'tool_use') finishReason = 'tool_calls';
                else if (parsed.delta?.stop_reason) finishReason = 'stop';
                if (parsed.usage) usage = parsed.usage;
              }
              if (parsed.type === 'message_start' && parsed.message?.usage) {
                usage = parsed.message.usage;
              }
              // Anthropic error events
              if (parsed.type === 'error') {
                const errMsg = parsed.error?.message || JSON.stringify(parsed);
                safeResolve({ success: false, error: errMsg, statusCode: res.statusCode });
                req.destroy();
                return;
              }
              continue;
            }

            // Responses API SSE format (chatgpt.com/backend-api/codex)
            if (isResponsesApi) {
              if (parsed.type === 'response.output_text.delta' && parsed.delta) {
                fullContent += parsed.delta;
                event.sender.send('kimi:stream', { type: 'content', content: parsed.delta });
              }
              // Tool call: new function_call output item
              if (parsed.type === 'response.output_item.added' && parsed.item?.type === 'function_call') {
                const idx = toolCalls.length;
                toolCalls.push({
                  id: parsed.item.call_id || parsed.item.id || `call_${idx}`,
                  type: 'function',
                  function: { name: parsed.item.name || '', arguments: '' },
                });
              }
              // Tool call: streaming arguments
              if (parsed.type === 'response.function_call_arguments.delta' && parsed.delta) {
                const idx = toolCalls.length - 1;
                if (idx >= 0) {
                  toolCalls[idx].function.arguments += parsed.delta;
                  event.sender.send('kimi:stream', {
                    type: 'tool_call',
                    index: idx,
                    name: toolCalls[idx].function.name,
                    argumentsChunk: parsed.delta,
                    argumentsSoFar: toolCalls[idx].function.arguments,
                  });
                }
              }
              if (parsed.type === 'response.completed') {
                finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
              }
              // Catch errors delivered inside the SSE stream (rate limits, failures, etc.)
              if (parsed.type === 'error' || parsed.type === 'response.failed' || parsed.type === 'response.incomplete') {
                const errMsg = parsed.message
                  || parsed.error?.message
                  || parsed.incomplete_details?.reason
                  || parsed.last_error?.message
                  || JSON.stringify(parsed);
                const isRl = !!(
                  parsed.code === 'rate_limit_exceeded'
                  || (typeof errMsg === 'string' && (
                    errMsg.toLowerCase().includes('rate limit')
                    || errMsg.toLowerCase().includes('rate_limit')
                    || errMsg.toLowerCase().includes('capacity')
                    || errMsg.toLowerCase().includes('quota')
                    || errMsg.toLowerCase().includes('exhausted')
                    || errMsg.toLowerCase().includes('too many')
                  ))
                );
                streamSseError = { msg: errMsg, isRl };
              }
              continue;
            }

            // Standard Chat Completions SSE format
            // Surface API-level errors embedded in the SSE stream
            if (parsed.error) {
              const msg = parsed.error.message || parsed.error.type || JSON.stringify(parsed.error);
              safeResolve({ success: false, error: msg, statusCode: res.statusCode });
              req.destroy();
              return;
            }
            const delta = parsed.choices?.[0]?.delta;
            if (delta?.reasoning_content) {
              fullReasoningContent += delta.reasoning_content;
              event.sender.send('kimi:stream', { type: 'thinking', content: delta.reasoning_content });
            }
            // Some providers use delta.thinking instead of delta.reasoning_content
            if (delta?.thinking) {
              fullReasoningContent += delta.thinking;
              event.sender.send('kimi:stream', { type: 'thinking', content: delta.thinking });
            }
            if (delta?.content) {
              fullContent += delta.content;
              event.sender.send('kimi:stream', { type: 'content', content: delta.content });
            }
            if (delta?.tool_calls) {
              for (const tc of delta.tool_calls) {
                const idx = tc.index || 0;
                if (!toolCalls[idx]) toolCalls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                if (tc.id) toolCalls[idx].id = tc.id;
                if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
                if (tc.function?.arguments) {
                  toolCalls[idx].function.arguments += tc.function.arguments;
                  // Stream tool call progress to renderer for live code preview
                  event.sender.send('kimi:stream', {
                    type: 'tool_call',
                    index: idx,
                    name: toolCalls[idx].function.name,
                    argumentsChunk: tc.function.arguments,
                    argumentsSoFar: toolCalls[idx].function.arguments,
                  });
                }
              }
            }
            // Capture usage data (appears in final chunk before [DONE])
            if (parsed.usage) {
              usage = parsed.usage;
            }
            // Track finish_reason to detect truncation
            const fr = parsed.choices?.[0]?.finish_reason;
            if (fr) finishReason = fr;
          } catch { }
        }
      });

      res.on('end', () => {
        if (res.statusCode !== 200) {
          // Log full error body for debugging
          console.log(`[Codex chatStream] ERROR ${res.statusCode}:`, rawBody.slice(0, 2000));
          // Parse error from API response body
          try {
            const errJson = JSON.parse(rawBody);
            const parsedMsg = errJson?.error?.message || errJson?.message || null;
            const msg = parsedMsg
              ? `HTTP ${res.statusCode}: ${parsedMsg} | raw: ${rawBody.slice(0, 300)}`
              : `HTTP ${res.statusCode}: ${rawBody.slice(0, 500)}`;
            // Detect rate limit and parse retry delay
            const isRateLimit = res.statusCode === 429
              || msg.toLowerCase().includes('exhausted')
              || msg.toLowerCase().includes('quota')
              || msg.toLowerCase().includes('rate limit');
            let retryAfter = null;
            if (isRateLimit) {
              const retryHeader = res.headers?.['retry-after'];
              if (retryHeader) retryAfter = parseInt(retryHeader) + 1;
              else {
                const m = rawBody.match(/reset after (\d+)s/i) || rawBody.match(/(\d+)\s*second/i) || rawBody.match(/retry after (\d+)/i);
                retryAfter = m ? parseInt(m[1]) + 1 : 15;
              }
            }
            safeResolve({ success: false, error: msg, statusCode: res.statusCode, rateLimit: isRateLimit, retryAfter });
          } catch {
            safeResolve({ success: false, error: `HTTP ${res.statusCode}: ${rawBody.slice(0, 500)}` });
          }
          return;
        }

        // Process any residual data in the buffer
        if (buffer) {
          const line = buffer.trim();
          if (line.startsWith('data:')) {
            const data = line.startsWith('data: ') ? line.slice(6).trim() : line.slice(5).trim();
            if (data !== '[DONE]') {
              try {
                const parsed = JSON.parse(data);
                const delta = parsed.choices?.[0]?.delta;
                if (delta?.reasoning_content) fullReasoningContent += delta.reasoning_content;
                if (delta?.content) fullContent += delta.content;
                if (delta?.tool_calls) {
                  for (const tc of delta.tool_calls) {
                    const idx = tc.index || 0;
                    if (!toolCalls[idx]) toolCalls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                    if (tc.id) toolCalls[idx].id = tc.id;
                    if (tc.function?.name) toolCalls[idx].function.name += tc.function.name;
                    if (tc.function?.arguments) toolCalls[idx].function.arguments += tc.function.arguments;
                  }
                }
              } catch { }
            }
          }
        }

        // Catch errors that arrived inside the SSE stream itself (e.g. Responses API rate limits)
        if (streamSseError) {
          let retryAfter = null;
          if (streamSseError.isRl) {
            const retryHeader = res.headers?.['retry-after'];
            if (retryHeader) retryAfter = parseInt(retryHeader) + 1;
            else {
              const m = streamSseError.msg.match(/reset after (\d+)s/i)
                || streamSseError.msg.match(/(\d+)\s*second/i)
                || streamSseError.msg.match(/retry after (\d+)/i)
                || streamSseError.msg.match(/after (\d+)/i);
              retryAfter = m ? parseInt(m[1]) + 1 : 15;
            }
          }
          safeResolve({ success: false, error: streamSseError.msg, statusCode: res.statusCode, rateLimit: streamSseError.isRl, retryAfter });
          return;
        }

        // Catch sneaky HTTP 200 errors (e.g. rate limit JSON without data: prefix)
        try {
          const errJson = JSON.parse(rawBody);
          if (errJson && errJson.error) {
            const msg = errJson.error.message || errJson.message || 'API Error';
            const isRl = !!(msg.toLowerCase().includes('rate') || msg.toLowerCase().includes('limit') || msg.toLowerCase().includes('quota') || msg.toLowerCase().includes('capacity'));
            let retryAfter = null;
            if (isRl) {
              const m = msg.match(/reset after (\d+)s/i) || msg.match(/(\d+)\s*second/i) || msg.match(/retry after (\d+)/i);
              retryAfter = m ? parseInt(m[1]) + 1 : 15;
            }
            safeResolve({ success: false, error: msg, statusCode: 200, rateLimit: isRl, retryAfter });
            return;
          }
        } catch { }

        // Send final done signal with all accumulated data
        event.sender.send('kimi:stream', {
          type: 'done',
          content: fullContent,
          reasoningContent: fullReasoningContent || null,
          toolCalls: toolCalls.filter(Boolean).length > 0 ? toolCalls.filter(Boolean) : null,
          usage: usage || null,
        });
        safeResolve({
          success: true,
          content: fullContent,
          reasoningContent: fullReasoningContent || null,
          toolCalls: toolCalls.filter(Boolean).length > 0 ? toolCalls.filter(Boolean) : null,
          usage: usage || null,
          finishReason: finishReason || 'stop',
        });
      });
    });

    // Set IMMEDIATELY so abort works even before server responds
    currentKimiReq = req;

    req.on('error', (e) => {
      if (e.message === 'socket hang up' || e.code === 'ECONNRESET') {
        safeResolve({ success: true, content: fullContent || '', reasoningContent: fullReasoningContent || null, toolCalls: null, usage: usage || null, finishReason: 'abort' });
      } else {
        safeResolve({ success: false, error: e.message });
      }
    });
    req.setTimeout(300000, () => { req.destroy(); safeResolve({ success: false, error: 'Request timeout (300s)' }); });
    req.write(body);
    req.end();
  });
});

// Fetch available models (Kimi, provider, or custom)
ipcMain.handle('kimi:models', async (_, apiKey, customBaseUrl, customApiKey, provider, providerApiKey) => {
  const https = require('https');
  const http = require('http');
  const useProvider = !!(provider && PROVIDERS[provider] && providerApiKey);
  const useCustom = !useProvider && !!(customBaseUrl && customApiKey);

  // AQ. prefix = new Google API key format: needs native endpoint + x-goog-api-key
  const isAqKey_models = provider === 'gemini' && typeof providerApiKey === 'string' && providerApiKey.startsWith('AQ.');

  let hostname, port, path, transport;
  if (useProvider) {
    const cfg = PROVIDERS[provider];
    hostname = cfg.hostname; port = cfg.port;
    // AQ. keys: use native /v1beta/models instead of OpenAI-compat endpoint
    path = isAqKey_models ? '/v1beta/models' : `${cfg.basePath}/models`;
    if (isAqKey_models) hostname = 'generativelanguage.googleapis.com';
    transport = cfg.secure ? https : http;
  } else if (useCustom) {
    const parsed = parseCustomBaseUrl(customBaseUrl);
    hostname = parsed.hostname; port = parsed.port;
    path = `${parsed.basePath}/models`;
    transport = parsed.secure ? https : http;
  } else {
    hostname = 'api.moonshot.ai'; port = 443; path = '/v1/models'; transport = https;
  }
  const authKey = useProvider ? providerApiKey : (useCustom ? customApiKey : apiKey);
  const reqHeaders = isAqKey_models
    ? { 'x-goog-api-key': authKey }
    : { 'Authorization': `Bearer ${authKey}` };

  console.log(`[kimi:models] GET https://${hostname}${path} | provider=${provider} | isAqKey=${isAqKey_models}`);

  return new Promise((resolve) => {
    const options = { hostname, port, path, method: 'GET', headers: reqHeaders };
    const req = transport.request(options, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        console.log(`[kimi:models] status=${res.statusCode} body=${data.slice(0, 300)}`);
        try {
          const parsed = JSON.parse(data);
          // Native Gemini models response uses { models: [...] } not { data: [...] }
          const rawModels = parsed.data || parsed.models || [];
          if (res.statusCode !== 200) {
            resolve({ success: false, error: parsed.error?.message || parsed.error?.status || `HTTP ${res.statusCode}`, data: parsed });
            return;
          }
          const models = rawModels
            .map(m => ({ id: m.id || m.name?.replace('models/', ''), name: m.id || m.name?.replace('models/', '') }))
            .filter(m => m.id)
            .sort((a, b) => a.id.localeCompare(b.id));
          resolve({ success: true, models });
        } catch (e) {
          resolve({ success: false, error: 'Failed to parse models: ' + e.message });
        }
      });
    });
    req.on('error', e => { console.log(`[kimi:models] error: ${e.message}`); resolve({ success: false, error: e.message }); });
    req.setTimeout(10000, () => { req.destroy(); resolve({ success: false, error: 'Timeout' }); });
    req.end();
  });
});
