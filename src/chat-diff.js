'use strict';

// Diff of a file edit shown under a tool line (the `.tool-extra` slot).
// Input is the generic `diffs` list of a tool / tool_result event (see
// src/agents/index.js): [{path, oldText, newText, snippet}]. oldText null = new
// file (or a write whose previous content is unknown): every line is added.
// snippet = the texts are only the replaced fragment, not the whole file, so
// line numbers in the unified header are left out.
// Exposed as window.ChatDiff; also loadable from node for tests.

(() => {
  const CONTEXT = 3;        // unchanged lines kept around each change
  const SHOW_ROWS = 40;     // rows shown before "Show all"
  const MAX_CELLS = 4e6;    // LCS table limit; above it the changed block is shown whole

  const lines = (t) => {
    if (t == null || t === '') return [];
    const a = String(t).replace(/\r\n/g, '\n').split('\n');
    if (a[a.length - 1] === '') a.pop();
    return a;
  };

  // Line diff: common head and tail are cut off, the middle goes through an LCS table.
  // Returns [{t: ' ' | '+' | '-', s}].
  function lineDiff(oldText, newText) {
    const a = lines(oldText);
    const b = lines(newText);
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    const am = a.slice(head, a.length - tail);
    const bm = b.slice(head, b.length - tail);
    const ops = a.slice(0, head).map((s) => ({ t: ' ', s }));

    if (am.length * bm.length > MAX_CELLS) {
      am.forEach((s) => ops.push({ t: '-', s }));
      bm.forEach((s) => ops.push({ t: '+', s }));
    } else {
      const w = bm.length + 1;
      const lcs = new Uint32Array((am.length + 1) * w);
      for (let i = am.length - 1; i >= 0; i--) {
        for (let j = bm.length - 1; j >= 0; j--) {
          lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
        }
      }
      let i = 0;
      let j = 0;
      while (i < am.length && j < bm.length) {
        if (am[i] === bm[j]) { ops.push({ t: ' ', s: am[i] }); i++; j++; }
        else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) ops.push({ t: '-', s: am[i++] });
        else ops.push({ t: '+', s: bm[j++] });
      }
      while (i < am.length) ops.push({ t: '-', s: am[i++] });
      while (j < bm.length) ops.push({ t: '+', s: bm[j++] });
    }
    a.slice(a.length - tail).forEach((s) => ops.push({ t: ' ', s }));
    return ops;
  }

  // Ops -> hunks with CONTEXT unchanged lines around changes.
  // Hunk: {oldStart, newStart, oldLen, newLen, rows: ops}. Starts are 1-based.
  function hunks(ops) {
    const keep = new Array(ops.length).fill(false);
    ops.forEach((o, i) => {
      if (o.t === ' ') return;
      for (let k = Math.max(0, i - CONTEXT); k <= Math.min(ops.length - 1, i + CONTEXT); k++) keep[k] = true;
    });
    const out = [];
    let oldNo = 1;
    let newNo = 1;
    let cur = null;
    ops.forEach((o, i) => {
      if (keep[i]) {
        if (!cur) { cur = { oldStart: oldNo, newStart: newNo, oldLen: 0, newLen: 0, rows: [] }; out.push(cur); }
        cur.rows.push(o);
        if (o.t !== '+') cur.oldLen++;
        if (o.t !== '-') cur.newLen++;
      } else cur = null;
      if (o.t !== '+') oldNo++;
      if (o.t !== '-') newNo++;
    });
    return out;
  }

  // One display entry per file: all the edits of that path in order.
  function groupByPath(diffs) {
    const files = [];
    (diffs || []).forEach((d) => {
      let f = files.find((x) => x.path === d.path);
      if (!f) { f = { path: d.path, isNew: d.oldText == null, hunks: [], added: 0, removed: 0, snippet: !!d.snippet }; files.push(f); }
      const ops = lineDiff(d.oldText, d.newText);
      ops.forEach((o) => { if (o.t === '+') f.added++; else if (o.t === '-') f.removed++; });
      f.hunks.push(...hunks(ops));
    });
    return files;
  }

  // ACP paths look like "/C:/dir/file"; show them as Windows paths.
  function displayPath(p) {
    let s = String(p || '');
    if (/^\/[A-Za-z]:[\\/]/.test(s)) s = s.slice(1);
    return /^[A-Za-z]:/.test(s) ? s.replace(/\//g, '\\') : s;
  }

  // Unified diff of one file entry (git style, applies with `git apply` for full-file diffs).
  function unifiedFile(f) {
    const p = displayPath(f.path).replace(/\\/g, '/');
    const out = [`--- ${f.isNew ? '/dev/null' : 'a/' + p}`, `+++ b/${p}`];
    f.hunks.forEach((h) => {
      out.push(f.snippet ? '@@ @@' : `@@ -${h.oldLen ? h.oldStart : h.oldStart - 1}${h.oldLen === 1 ? '' : ',' + h.oldLen} +${h.newLen ? h.newStart : h.newStart - 1}${h.newLen === 1 ? '' : ',' + h.newLen} @@`);
      h.rows.forEach((r) => out.push(r.t + r.s));
    });
    return out.join('\n') + '\n';
  }

  const unified = (diffs) => groupByPath(diffs).map(unifiedFile).join('');

  // ---- DOM -----------------------------------------------------------------
  function render(diffs, copy) {
    const { el } = window.ChatDom;
    const root = el('div', 'diffs');
    groupByPath(diffs).forEach((f) => root.appendChild(renderFile(f, copy, el)));
    return root;
  }

  function renderFile(f, copy, el) {
    const box = el('div', 'diff');
    const full = displayPath(f.path);
    const name = full.split(/[\\/]/).pop();
    const head = el('div', 'diff-head');
    const path = el('span', 'diff-path');
    path.title = full;
    path.append(el('span', 'diff-dir', full.slice(0, full.length - name.length)), el('span', 'diff-name', name));
    const stat = el('span', 'diff-stat');
    stat.append(el('span', 'add', `+${f.added}`), el('span', 'del', `\u2212${f.removed}`));
    const btn = el('button', 'diff-copy', 'Copy diff');
    btn.type = 'button';
    btn.onclick = () => {
      copy(unifiedFile(f));
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = 'Copy diff'; }, 1200);
    };
    head.append(path, stat, btn);
    if (f.isNew) head.insertBefore(el('span', 'diff-badge', 'new'), stat);

    const scroll = el('div', 'diff-scroll');
    const body = el('div', 'diff-lines');
    scroll.appendChild(body);
    box.append(head, scroll);

    // Rows beyond SHOW_ROWS wait behind "Show all".
    let rows = 0;
    const hidden = [];
    f.hunks.forEach((h, hi) => {
      if (hi > 0) {
        const gap = el('div', 'diff-row gap', '\u22EF');
        rows++;
        (rows > SHOW_ROWS ? hidden : []).push(gap);
        body.appendChild(gap);
        if (rows > SHOW_ROWS) gap.hidden = true;
      }
      h.rows.forEach((r) => {
        const row = el('div', 'diff-row ' + (r.t === '+' ? 'add' : r.t === '-' ? 'del' : 'ctx'));
        row.append(el('span', 'diff-sign', r.t === ' ' ? '' : r.t === '-' ? '\u2212' : '+'), el('span', 'diff-text', r.s));
        rows++;
        if (rows > SHOW_ROWS) { row.hidden = true; hidden.push(row); }
        body.appendChild(row);
      });
    });
    if (hidden.length) {
      const more = el('button', 'tool-more diff-more', `Show all (${hidden.length} more lines)`);
      more.type = 'button';
      more.onclick = () => { hidden.forEach((r) => { r.hidden = false; }); more.remove(); };
      box.appendChild(more);
    }
    return box;
  }

  const api = { lineDiff, hunks, unified, render, displayPath };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else window.ChatDiff = api;
})();
