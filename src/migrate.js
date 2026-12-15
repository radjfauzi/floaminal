'use strict';

// One-time move from the old name ("Floating Terminal") to Floaminal. Both
// functions take their paths, fs and registry runner as arguments so they can
// be tested without touching the real profile or registry. Nothing is ever
// deleted from the old data folder.

const path = require('path');

// App-owned files in userData. Chromium caches and state are left behind.
const USER_DATA_FILES = ['config.json', 'tabs.json', 'agent-meta.json'];

const OLD_RUN_VALUE = 'electron.app.Floating Terminal';
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const OLD_MENU_KEYS = [
  'HKCU\\Software\\Classes\\Directory\\shell\\FloatingTerminal',
  'HKCU\\Software\\Classes\\Directory\\Background\\shell\\FloatingTerminal',
];

// Copies the app's files when the new folder has no config.json yet and the old
// folder exists. Returns the list of copied names (empty = nothing done).
function migrateUserData({ oldDir, newDir, fs }) {
  const copied = [];
  try {
    if (fs.existsSync(path.join(newDir, 'config.json'))) return copied;
    if (!fs.existsSync(oldDir)) return copied;
    fs.mkdirSync(newDir, { recursive: true });
    for (const name of USER_DATA_FILES) {
      const from = path.join(oldDir, name);
      const to = path.join(newDir, name);
      try {
        if (fs.existsSync(from) && !fs.existsSync(to)) { fs.copyFileSync(from, to); copied.push(name); }
      } catch { /* skip this file */ }
    }
  } catch { /* silent: the app starts with defaults */ }
  return copied;
}

// Removes the sign-in value and Explorer keys that point at the old install.
// `reg(args)` resolves true on success. The caller then re-applies the sign-in
// entry and (if explorerMenu) the Explorer menu under the new names.
async function migrateRegistry({ reg }) {
  const removed = [];
  try {
    if (await reg(['query', RUN_KEY, '/v', OLD_RUN_VALUE])) {
      if (await reg(['delete', RUN_KEY, '/v', OLD_RUN_VALUE, '/f'])) removed.push(OLD_RUN_VALUE);
    }
    for (const key of OLD_MENU_KEYS) {
      if (await reg(['query', key])) {
        if (await reg(['delete', key, '/f'])) removed.push(key);
      }
    }
  } catch { /* silent */ }
  return removed;
}

module.exports = { migrateUserData, migrateRegistry, USER_DATA_FILES, OLD_RUN_VALUE, OLD_MENU_KEYS };
