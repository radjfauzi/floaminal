'use strict';

const {
  app, BrowserWindow, globalShortcut, ipcMain, Tray, Menu,
  nativeImage, clipboard, shell, screen, dialog, systemPreferences,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const { createTabs } = require('./tabs');
const { createCatalog } = require('./catalog');
const { createComposerFiles } = require('./composer-files');
const { migrateUserData, migrateRegistry } = require('./migrate');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------
// userData is pinned to %APPDATA%\Floaminal for dev, unpacked and installed runs
// alike (the package name alone would give the same folder in a different case).
// The first start after the rename copies config.json / tabs.json / agent-meta.json
// over from the old %APPDATA%\floating-terminal. A --user-data-dir test instance
// keeps its own folder and migrates nothing.
const TEST_PROFILE = app.commandLine.hasSwitch('user-data-dir');
if (!TEST_PROFILE) {
  const appData = app.getPath('appData');
  const newDir = path.join(appData, 'Floaminal');
  app.setPath('userData', newDir);
  app.setPath('sessionData', newDir);
  migrateUserData({ oldDir: path.join(appData, 'floating-terminal'), newDir, fs });
}
const CONFIG_PATH = path.join(app.getPath('userData'), 'config.json');

const DEFAULTS = {
  shortcut: 'CommandOrControl+Shift+Space', // global show/hide
  hideFromCapture: true,                    // excluded from screen share / screenshots
  alwaysOnTop: true,
  skipTaskbar: true,                        // no taskbar button / Alt+Tab entry
  opacity: 0.95,
  shell: 'powershell.exe',
  shellArgs: ['-NoLogo'],
  // Terminal tabs from the "+" menu. `command` runs in the shell on start
  // (empty = plain shell); `shell`/`shellArgs` override the defaults above.
  terminalProfiles: [
    { name: 'PowerShell', command: '' },
    { name: 'Command Prompt', shell: 'cmd.exe', shellArgs: [], command: '' },
  ],
  startupTabs: [{ agent: 'claude', view: 'chat' }], // when there are no saved tabs
  cwd: os.homedir(),
  fontFamily: "'Cascadia Mono', 'Cascadia Code', Consolas, monospace",
  fontSize: 14,
  monochrome: false,                        // true = plain white text: programs are told not to use colour
  startWithWindows: false,                  // launch at Windows sign-in
  explorerMenu: false,                      // "Open in Floaminal" on folders in Explorer
  // Claude Code
  claudeCommand: 'claude',
  chatModel: '',                            // e.g. 'opus' / 'sonnet'; empty = Claude Code's default
  chatEffort: '',                           // low | medium | high | xhigh | max; empty = model default
  inlineImages: true,                       // pasted images go to the agent as image blocks; false = saved as temp files and attached as paths
  chatPermissionMode: 'default',            // mode new conversations start in: default (ask) | acceptEdits | plan | auto | bypassPermissions
  // Antigravity
  agyCommand: 'agy',
  agyModel: '',                             // e.g. 'gemini-4-neon'; empty = agy's default
  agyEffort: '',                            // thinking level: low | medium | high | ...
  agyMode: 'default',                       // default | accept-edits | auto | plan
};

function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    return { ...DEFAULTS, ...raw };
  } catch {
    return { ...DEFAULTS };
  }
}

function saveConfig() {
  try {
    fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
  } catch (err) {
    console.error('Failed to save config:', err);
  }
}

let config = loadConfig();
if (!fs.existsSync(CONFIG_PATH)) saveConfig();

// ---------------------------------------------------------------------------
// Single instance: launching again just toggles the existing window
// ---------------------------------------------------------------------------
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// Test instances started with --offscreen-test stay out of the user's way:
// placed left of every display, never on top, never focused. Drive them over
// CDP; Emulation.setFocusEmulationEnabled makes the page act as focused.
const OFFSCREEN_TEST = app.commandLine.hasSwitch('offscreen-test');
if (OFFSCREEN_TEST) {
  // An off-screen window counts as occluded, which would pause painting.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
}

let win = null;
let tray = null;
let quitting = false;

function sendToWindow(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

// Installed agents are detected in the background and cached; the picker and the
// tray read the cache, so neither waits. The tray menu is rebuilt when a
// detection finishes.
const catalog = createCatalog({ getConfig: () => config });
catalog.refresh().then(() => buildTrayMenu());
const tabs = createTabs({ app, getConfig: () => config, saveConfig, send: sendToWindow, catalog });
createComposerFiles({ ipcMain, dialog, getWindow: () => win, dirOf: (id) => tabs.dirOf(id) });

// A folder on the command line (Explorer's "Open in Floaminal", or
// `Floaminal.exe "C:\path"`) shows the window with the new-tab picker
// scoped to that folder; nothing is created until the user chooses.
// An unpacked run passes the app folder too (`electron . <folder>`), so that
// one is skipped; flags such as --user-data-dir are ignored.
function folderFromArgv(argv, workingDirectory) {
  const appDir = path.resolve(app.getAppPath()).toLowerCase();
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith('-')) continue;
    const dir = path.resolve(workingDirectory || process.cwd(), arg);
    if (dir.toLowerCase() === appDir || dir.toLowerCase() === process.execPath.toLowerCase()) continue;
    try { if (fs.statSync(dir).isDirectory()) return dir; } catch { /* not a folder */ }
  }
  return null;
}

// On a first start the renderer does not exist yet when argv is read, so the
// request waits until it has restored the saved tabs and calls picker:ready.
let rendererReady = false;
let pendingPickerFolder = null;
function openPickerIn(dir) {
  showWindow();
  if (rendererReady) sendToWindow('open-picker-in', dir);
  else pendingPickerFolder = dir;
}
ipcMain.handle('picker:ready', () => {
  rendererReady = true;
  const dir = pendingPickerFolder;
  pendingPickerFolder = null;
  return dir;
});

const startFolder = folderFromArgv(process.argv);
if (startFolder) pendingPickerFolder = startFolder;

app.on('second-instance', (_e, argv, workingDirectory) => {
  const dir = folderFromArgv(argv, workingDirectory);
  if (dir) openPickerIn(dir);
  else showWindow();
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
// Docked to the right edge of the primary display, tall and narrow, sitting
// just above the taskbar. The app always starts here.
function defaultBounds() {
  const { workArea } = screen.getPrimaryDisplay();
  const margin = 8;
  const width = Math.max(420, Math.round(workArea.width * 0.29));
  const height = Math.max(360, Math.round(workArea.height * 0.68));
  if (OFFSCREEN_TEST) {
    const left = Math.min(...screen.getAllDisplays().map((d) => d.bounds.x));
    return { width, height, x: left - width - 200, y: workArea.y };
  }
  return {
    width,
    height,
    x: Math.round(workArea.x + workArea.width - width - margin),
    y: Math.round(workArea.y + workArea.height - height - margin),
  };
}

function applyCaptureProtection() {
  const on = !!config.hideFromCapture;
  if (win) win.setContentProtection(on);
}

function createWindow() {
  const bounds = defaultBounds();

  win = new BrowserWindow({
    ...bounds,
    minWidth: 320,
    minHeight: 160,
    frame: false,
    show: false,
    backgroundColor: '#1a1a1a',
    alwaysOnTop: config.alwaysOnTop && !OFFSCREEN_TEST,
    skipTaskbar: config.skipTaskbar,
    title: 'Floaminal',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: !OFFSCREEN_TEST,
    },
  });

  // Must be applied before the window is first shown.
  applyCaptureProtection();
  if (config.alwaysOnTop && !OFFSCREEN_TEST) win.setAlwaysOnTop(true, 'screen-saver');
  win.setOpacity(config.opacity);

  win.loadFile(path.join(__dirname, 'index.html'));

  win.once('ready-to-show', () => {
    applyCaptureProtection();
    if (OFFSCREEN_TEST) { win.showInactive(); return; }
    win.show();
    win.focus();
  });

  // Closing the window just hides it; quit from the tray or the × button.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hideWindow();
    }
  });

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

// ---------------------------------------------------------------------------
// Show / hide with a short fade. Time-based so timer jitter doesn't stutter.
// ---------------------------------------------------------------------------
const easeOutCubic = (t) => 1 - Math.pow(1 - t, 3);

function tween(ms, ease, onFrame, done) {
  const t0 = Date.now();
  const h = setInterval(() => {
    const p = Math.min(1, (Date.now() - t0) / ms);
    onFrame(ease(p));
    if (p >= 1) {
      clearInterval(h);
      if (done) done();
    }
  }, 8);
  return { stop: () => clearInterval(h) };
}

let winFade = null;
function stopWinFade() {
  if (winFade) winFade.stop();
  winFade = null;
}

function showWindow() {
  if (!win) return;
  applyCaptureProtection(); // re-assert in case Windows reset the affinity
  stopWinFade();
  const fadeIn = !win.isVisible() || win.getOpacity() < config.opacity;
  if (!win.isVisible()) win.setOpacity(0);
  if (OFFSCREEN_TEST) win.showInactive();
  else { win.show(); win.focus(); }
  win.webContents.send('focus-terminal');
  if (fadeIn) {
    const from = win.getOpacity();
    const to = config.opacity;
    winFade = tween(170, easeOutCubic, (t) => win.setOpacity(from + (to - from) * t),
      () => { winFade = null; });
  }
}

function hideWindow() {
  if (!win) return;
  stopWinFade();
  if (!win.isVisible()) return;
  const from = win.getOpacity();
  winFade = tween(140, easeOutCubic, (t) => win.setOpacity(from * (1 - t)), () => {
    winFade = null;
    win.hide();
    win.setOpacity(config.opacity);
  });
}

function toggleWindow() {
  if (!win) return;
  if (win.isVisible() && win.isFocused() && !winFade) hideWindow();
  else showWindow();
}

function setOpacity(value) {
  config.opacity = Math.min(1, Math.max(0.3, Math.round(value * 100) / 100));
  if (win) win.setOpacity(config.opacity);
  saveConfig();
  sendState();
}

function sendState() {
  if (!win) return;
  win.webContents.send('state', {
    opacity: config.opacity,
    hideFromCapture: config.hideFromCapture,
    alwaysOnTop: config.alwaysOnTop,
    shortcut: config.shortcut,
  });
}

ipcMain.on('clipboard:write', (_e, text) => clipboard.writeText(text));
ipcMain.handle('clipboard:read', () => clipboard.readText());
ipcMain.on('open-external', (_e, url) => {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
});

ipcMain.handle('get-config', () => ({
  fontFamily: config.fontFamily,
  fontSize: config.fontSize,
  monochrome: config.monochrome,
  cwd: config.cwd,
}));
ipcMain.on('get-state', () => sendState());
ipcMain.on('win:hide', () => hideWindow());
ipcMain.on('win:quit', () => quitApp());
// Folder dialog for the picker header. Returns the chosen path or null.
ipcMain.handle('picker:choose-folder', async (_e, current) => {
  const opts = { properties: ['openDirectory'], defaultPath: typeof current === 'string' ? current : undefined };
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || !r.filePaths[0] ? null : r.filePaths[0];
});
// Windows accent colour (RRGGBBAA from Electron); anything unusable falls back
// to the Windows 11 default blue. The renderer derives its tokens (src/accent.js).
function accentHex() {
  try {
    const v = systemPreferences.getAccentColor();
    if (/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(v)) return '#' + v.slice(0, 6).toUpperCase();
  } catch { /* not available on this system */ }
  return '#0078D4';
}
ipcMain.handle('accent:get', () => accentHex());
systemPreferences.on('accent-color-changed', () => sendToWindow('accent', accentHex()));
ipcMain.on('open-config', () => shell.openPath(CONFIG_PATH));
ipcMain.on('win:opacity', (_e, delta) => setOpacity(config.opacity + delta));
ipcMain.on('win:toggle-capture', () => toggleCapture());
ipcMain.on('win:toggle-top', () => toggleAlwaysOnTop());

function toggleCapture() {
  config.hideFromCapture = !config.hideFromCapture;
  applyCaptureProtection();
  saveConfig();
  sendState();
  buildTrayMenu();
}

// Registers (or removes) the Windows sign-in entry. The installed app
// registers its own exe; an unpacked run (npm start / launch.vbs) registers
// electron.exe with the project folder so it also starts the app.
function applyLoginItem() {
  const opts = { openAtLogin: !!config.startWithWindows };
  if (!app.isPackaged) {
    opts.path = process.execPath;
    opts.args = [app.getAppPath()];
  }
  app.setLoginItemSettings(opts);
}

// Explorer context menu for folders and folder backgrounds, per user (HKCU, no
// admin). Points at the running exe, like the sign-in entry. On Windows 11 it
// shows under "Show more options": the new menu only takes MSIX-packaged apps.
const MENU_KEYS = [
  'HKCU\\Software\\Classes\\Directory\\shell\\Floaminal',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell\\Floaminal',
];

function reg(args) {
  return new Promise((resolve) => {
    execFile('reg.exe', args, { windowsHide: true }, (err) => {
      if (err && args[0] === 'add') console.error('reg', args.join(' '), err.message);
      resolve(!err);
    });
  });
}

async function applyExplorerMenu(on) {
  if (!on) {
    for (const key of MENU_KEYS) await reg(['delete', key, '/f']);
    return;
  }
  // `"%V\."`: a drive root would otherwise end in `\"`, which escapes the quote.
  const target = app.isPackaged ? `"${process.execPath}"` : `"${process.execPath}" "${app.getAppPath()}"`;
  // The installed exe carries the app logo; an unpacked run is electron.exe
  // with Electron's logo, so it points at build/icon.ico instead.
  const icon = app.isPackaged ? process.execPath : path.join(app.getAppPath(), 'build', 'icon.ico');
  for (const key of MENU_KEYS) {
    await reg(['add', key, '/ve', '/d', 'Open in Floaminal', '/f']);
    await reg(['add', key, '/v', 'Icon', '/d', icon, '/f']);
    await reg(['add', `${key}\\command`, '/ve', '/d', `${target} "%V\\."`, '/f']);
  }
}

function toggleExplorerMenu() {
  config.explorerMenu = !config.explorerMenu;
  applyExplorerMenu(config.explorerMenu);
  saveConfig();
  buildTrayMenu();
}

function toggleStartWithWindows() {
  config.startWithWindows = !config.startWithWindows;
  applyLoginItem();
  saveConfig();
  buildTrayMenu();
}

// Colour is fixed when the shell starts (it comes from the environment), so
// switching mode restarts the terminal session in the renderer.
function toggleMonochrome() {
  config.monochrome = !config.monochrome;
  saveConfig();
  buildTrayMenu();
  sendToWindow('terminal-theme', { monochrome: config.monochrome });
  tabs.restartTerminals();
  showWindow();
}

function toggleAlwaysOnTop() {
  config.alwaysOnTop = !config.alwaysOnTop;
  if (win) win.setAlwaysOnTop(config.alwaysOnTop, 'screen-saver');
  saveConfig();
  sendState();
  buildTrayMenu();
}

// ---------------------------------------------------------------------------
// Tray
// ---------------------------------------------------------------------------
function makeTrayIcon() {
  // 16x16 BGRA bitmap: rounded orange square with a light ">" prompt.
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  const prompt = new Set(['4,5', '5,6', '6,7', '7,8', '6,9', '5,10', '4,11',
    '5,5', '6,6', '7,7', '8,8', '7,9', '6,10', '5,11']);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4;
      const corner = (x < 2 || x > 13) && (y < 2 || y > 13) &&
        Math.hypot(x < 2 ? 2 - x : x - 13, y < 2 ? 2 - y : y - 13) > 2;
      if (corner) continue; // transparent
      let [r, g, b] = [0xd9, 0x77, 0x57];
      if (prompt.has(`${x},${y}`) || (y === 11 && x >= 9 && x <= 12)) [r, g, b] = [0xff, 0xf6, 0xee];
      buf[i] = b; buf[i + 1] = g; buf[i + 2] = r; buf[i + 3] = 0xff;
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function buildTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: `Show / Hide   (${config.shortcut.replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl')})`, click: toggleWindow },
    {
      label: 'New tab',
      submenu: [
        { label: 'Choose…   (Ctrl+Shift+T)', click: () => { showWindow(); sendToWindow('open-picker'); } },
        { type: 'separator' },
        ...catalog.list().filter((a) => a.chat).map((a) => ({ label: `Chat · ${a.label}`, click: () => openTab({ agent: a.id, view: 'chat' }) })),
        ...catalog.list().map((a) => ({
          label: `Terminal · ${a.label}`,
          click: () => openTab(a.chat ? { agent: a.id, view: 'terminal' } : { terminalAgent: a.id }),
        })),
        { type: 'separator' },
        ...tabs.profiles().map((p) => ({ label: `Terminal · ${p.name}`, click: () => openTab({ profile: p.name }) })),
      ],
    },
    { label: 'Switch chat / terminal   (Ctrl+`)', click: () => { showWindow(); sendToWindow('toggle-view'); } },
    { type: 'separator' },
    { label: 'Hotkeys…   (F1)', click: () => { showWindow(); win.webContents.send('show-help'); } },
    { type: 'separator' },
    { label: 'Hidden from screen share', type: 'checkbox', checked: config.hideFromCapture, click: toggleCapture },
    { label: 'Always on top', type: 'checkbox', checked: config.alwaysOnTop, click: toggleAlwaysOnTop },
    { label: 'Monochrome (restarts terminals)', type: 'checkbox', checked: config.monochrome, click: toggleMonochrome },
    { label: 'Start with Windows', type: 'checkbox', checked: config.startWithWindows, click: toggleStartWithWindows },
    { label: 'Add "Open in Floaminal" to Explorer', type: 'checkbox', checked: config.explorerMenu, click: toggleExplorerMenu },
    { label: 'Reset window position', click: () => { if (win) { win.setBounds(defaultBounds()); showWindow(); } } },
    { label: 'Open config file', click: () => shell.openPath(CONFIG_PATH) },
    { type: 'separator' },
    { label: 'Quit', click: quitApp },
  ]));
}

function openTab(spec) {
  tabs.openTab(spec);
  showWindow();
}

function createTray() {
  tray = new Tray(makeTrayIcon());
  tray.setToolTip('Floaminal');
  tray.on('click', toggleWindow);
  buildTrayMenu();
}

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
function quitApp() {
  quitting = true;
  tabs.stopAll();
  app.quit();
}

app.whenReady().then(() => {
  createWindow();
  createTray();
  // Keep the sign-in entry and the Explorer menu in sync with config.json, but
  // not for a test instance (--user-data-dir): those registry entries are
  // per user, so a test copy run from another folder would repoint them.
  if (!TEST_PROFILE) {
    (async () => {
      // Old sign-in value and Explorer keys go first; the entries are then
      // written again under the new names.
      await migrateRegistry({ reg });
      applyLoginItem();
      // Refresh the menu's exe path (e.g. after reinstalling elsewhere). Removing
      // only happens from the tray toggle.
      if (config.explorerMenu) await applyExplorerMenu(true);
    })();
  }

  const ok = globalShortcut.register(config.shortcut, toggleWindow);
  if (!ok) console.error(`Could not register global shortcut ${config.shortcut} (already in use?)`);
});

app.on('before-quit', () => { quitting = true; tabs.stopAll(); });
app.on('will-quit', () => globalShortcut.unregisterAll());
app.on('window-all-closed', () => { /* keep running in tray */ });
