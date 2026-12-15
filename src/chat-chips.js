'use strict';

// The chips above the message box: files added with the attach button or by
// drag-drop, and long pasted text. A chip is {id, kind, n, label, title, ...};
// each kind says how it ends up in the message:
//   file   appended to the message as an @path line (the agent reads the file)
//   image  a pasted picture, sent with the message as image data (images());
//          the chip shows a thumbnail
//   paste  a token "[Pasted text #n (N lines)]" sits in the textarea where the
//          text was pasted and is replaced by the text itself on send
// A new kind adds a case to expand() / attachments() and a call to add(); the
// row, numbering and removal are shared.
// Exposed as window.ChatChips.

(() => {
  const { el } = window.ChatDom;

  const norm = (p) => p.replace(/\\/g, '/');

  class ChatChips {
    // refs: { chips, 'chip-view' }
    // host: { dir() -> the tab's folder, removeToken(token), changed() }
    constructor(refs, host) {
      this.row = refs.chips;
      this.view = refs['chip-view'];
      this.host = host;
      this.items = [];
      this.seq = 0;
      this.counters = {}; // kind -> last number shown ("Pasted text #2")
      this.viewing = null;
    }

    get empty() { return !this.items.length; }

    next(kind) { return (this.counters[kind] = (this.counters[kind] || 0) + 1); }

    // A path as the agent should see it: relative to the tab's folder when inside it.
    displayPath(abs) {
      const p = norm(abs);
      const dir = norm(this.host.dir() || '').replace(/\/+$/, '');
      if (dir && p.toLowerCase().startsWith(dir.toLowerCase() + '/')) return p.slice(dir.length + 1);
      return p;
    }

    addFiles(paths) {
      let added = 0;
      for (const abs of paths || []) {
        const key = abs ? norm(abs).toLowerCase() : '';
        if (!key || this.items.some((i) => i.kind === 'file' && norm(i.path).toLowerCase() === key)) continue;
        this.items.push({
          id: ++this.seq, kind: 'file', path: abs,
          label: norm(abs).split('/').pop(), title: abs,
        });
        added++;
      }
      if (added) this.render();
      return added;
    }

    // Returns the token to put into the textarea.
    addPaste(text) {
      const n = this.next('paste');
      const lines = text.split(/\r\n|\r|\n/).length;
      const label = `Pasted text #${n} (${lines} ${lines === 1 ? 'line' : 'lines'})`;
      this.items.push({ id: ++this.seq, kind: 'paste', n, text, token: `[${label}]`, label, title: 'Click to view' });
      this.render();
      return `[${label}]`;
    }

    // data: base64 without the "data:" prefix.
    addImage(mediaType, data) {
      const n = this.next('image');
      const label = `Image #${n}`;
      this.items.push({ id: ++this.seq, kind: 'image', n, mediaType, data, label, title: label, thumb: `data:${mediaType};base64,${data}` });
      this.render();
    }

    images() {
      return this.items.filter((i) => i.kind === 'image').map((i) => ({ mediaType: i.mediaType, data: i.data }));
    }

    remove(id) {
      const i = this.items.findIndex((x) => x.id === id);
      if (i < 0) return;
      const [it] = this.items.splice(i, 1);
      if (this.viewing === id) this.viewing = null;
      if (it.token) this.host.removeToken(it.token);
      this.render();
      this.host.changed();
    }

    // The user edited the text: a paste chip whose token is gone is dropped.
    syncTokens(value) {
      const gone = this.items.filter((i) => i.token && !value.includes(i.token));
      if (!gone.length) return;
      this.items = this.items.filter((i) => !gone.includes(i));
      if (gone.some((i) => i.id === this.viewing)) this.viewing = null;
      this.render();
    }

    // The message text with paste tokens replaced by what was pasted.
    expand(value) {
      let out = value;
      for (const it of this.items) {
        if (it.kind === 'paste') out = out.split(it.token).join(it.text);
      }
      return out;
    }

    // Lines appended after the typed text. Paths with spaces use the quoted
    // form that Claude Code's @ syntax accepts.
    attachments() {
      const files = this.items.filter((i) => i.kind === 'file');
      if (!files.length) return '';
      const ref = (i) => { const p = this.displayPath(i.path); return /\s/.test(p) ? `@"${p}"` : `@${p}`; };
      return `Attached files:\n${files.map(ref).join('\n')}`;
    }

    clear() {
      this.items = [];
      this.counters = {};
      this.viewing = null;
      this.render();
    }

    toggleView(id) {
      this.viewing = this.viewing === id ? null : id;
      this.render();
    }

    render() {
      this.row.hidden = !this.items.length;
      this.row.replaceChildren(...this.items.map((it) => {
        const chip = el('span', `chip ${it.kind}${this.viewing === it.id ? ' open' : ''}`);
        const main = el('button', 'chip-main', it.label);
        main.type = 'button';
        main.title = it.title;
        if (it.kind === 'image') {
          const img = el('img', 'chip-thumb');
          img.src = it.thumb;
          img.alt = '';
          main.prepend(img);
        }
        if (it.kind === 'paste') {
          main.setAttribute('aria-expanded', String(this.viewing === it.id));
          main.addEventListener('click', () => this.toggleView(it.id));
        } else {
          main.tabIndex = -1;
        }
        const x = el('button', 'chip-x', '✕');
        x.type = 'button';
        x.title = 'Remove';
        x.setAttribute('aria-label', `Remove ${it.label}`);
        x.addEventListener('click', () => this.remove(it.id));
        chip.append(main, x);
        return chip;
      }));
      const open = this.items.find((i) => i.id === this.viewing);
      this.view.hidden = !open;
      this.view.textContent = open ? open.text : '';
    }
  }

  window.ChatChips = ChatChips;
})();
