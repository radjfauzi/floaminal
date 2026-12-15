'use strict';

// Temp-file fallback for agents or image formats that cannot take inline base64
// blocks: writes decoded bytes to a private folder and formats @path lines.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const MAX_AGE_MS = 24 * 60 * 60 * 1000;

function pruneOld(dir) {
  const cutoff = Date.now() - MAX_AGE_MS;
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(file);
    } catch { /* ignore */ }
  }
}

function saveTempImages(images, dir) {
  const list = Array.isArray(images) ? images.filter((i) => i && typeof i.data === 'string' && i.data) : [];
  if (!list.length) return [];
  const root = dir || path.join(os.tmpdir(), 'floating-terminal-images');
  fs.mkdirSync(root, { recursive: true });
  pruneOld(root);
  const stamp = Date.now();
  return list.map((img, idx) => {
    const type = typeof img.mediaType === 'string' ? img.mediaType.toLowerCase() : '';
    const ext = EXT[type] || 'png';
    const file = path.join(root, `paste-${stamp}-${idx + 1}-${crypto.randomBytes(4).toString('hex')}.${ext}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'));
    return file;
  });
}

function withImagePaths(text, paths) {
  if (!paths || !paths.length) return text || '';
  const refs = paths.map((p) => {
    const norm = String(p).replace(/\\/g, '/');
    return /\s/.test(norm) ? `@"${norm}"` : `@${norm}`;
  });
  const block = `Attached images:\n${refs.join('\n')}`;
  const body = String(text || '').trim();
  return body ? `${body}\n\n${block}` : block;
}

module.exports = { saveTempImages, withImagePaths };
