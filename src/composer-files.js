'use strict';

// Main-process side of the composer's file inputs: the file list behind the "@"
// menu and the native dialog behind the attach button. The renderer does the
// fuzzy filtering; here we only produce paths relative to the tab's folder.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const TTL_MS = 15 * 1000;
const MAX_FILES = 20000;
const MAX_DEPTH = 8;
// Directories a plain walk never enters. Git repos do not need this: ls-files
// already leaves out what .gitignore leaves out.
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'bin', 'obj', '.next', '.nuxt', '.cache',
  '.venv', 'venv', '__pycache__', '.gradle', '.idea', '.vs', 'coverage', '.turbo',
]);

function gitFiles(dir) {
  return new Promise((resolve) => {
    // -z: names with spaces or non-ASCII characters come out unquoted.
    execFile('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: dir, windowsHide: true, maxBuffer: 64 * 1024 * 1024, timeout: 10000 },
      (err, stdout) => {
        if (err) { resolve(null); return; } // not a repo, or no git on PATH
        resolve(stdout.split('\0').filter(Boolean));
      });
  });
}

async function walkFiles(root) {
  const out = [];
  const queue = [{ rel: '', depth: 0 }];
  while (queue.length && out.length < MAX_FILES) {
    const { rel, depth } = queue.shift(); // breadth first: shallow files survive the cap
    let entries;
    try { entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && depth < MAX_DEPTH) queue.push({ rel: r, depth: depth + 1 });
      } else if (e.isFile()) {
        out.push(r);
        if (out.length >= MAX_FILES) break;
      }
    }
  }
  return out;
}

function createComposerFiles({ ipcMain, dialog, getWindow, dirOf }) {
  const cache = new Map(); // folder -> { at, promise }

  function list(dir) {
    const hit = cache.get(dir);
    if (hit && Date.now() - hit.at < TTL_MS) return hit.promise;
    const promise = gitFiles(dir)
      .then((files) => files || walkFiles(dir))
      .then((files) => files.slice(0, MAX_FILES).map((f) => f.replace(/\\/g, '/')));
    cache.set(dir, { at: Date.now(), promise });
    promise.catch(() => cache.delete(dir));
    return promise;
  }

  ipcMain.handle('composer:files', (_e, tabId) => {
    const dir = dirOf(tabId);
    return dir ? list(dir) : [];
  });

  // Absolute paths of the files the user picked; [] when cancelled.
  ipcMain.handle('composer:attach', async (_e, tabId) => {
    const opts = { properties: ['openFile', 'multiSelections'], defaultPath: dirOf(tabId) || undefined };
    const win = getWindow();
    const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? [] : r.filePaths;
  });

  return { list };
}

module.exports = { createComposerFiles };
