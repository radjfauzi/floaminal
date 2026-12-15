'use strict';

// The message box of one chat: the textarea, the send/stop button, the "/"
// command menu and "@" file menu (one popup, two sources), the chips for
// attached files and long pastes (chat-chips.js), and every key that is typed
// into it. It knows nothing about the agent: the chat view hands it callbacks.
// Exposed as window.ChatComposer.

(() => {
  const { el } = window.ChatDom;

  const blobBase64 = (blob) => new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).slice(String(r.result).indexOf(',') + 1));
    r.onerror = () => rej(r.error);
    r.readAsDataURL(blob);
  });

  class ChatComposer {
    // refs: { composer, prompt, send, slash, attach, chips, 'chip-view' }
    // host: { submit(text, { steer, images }), stop(), note(text, kind), cycleMode(), tabId, dir() }
    //   submit() runs for Enter / the send button and decides what to do with the text;
    //   steer is true for Ctrl+Enter; images is [{ mediaType, data }] from the image chips; text has paste chips expanded and files appended
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.busy = false;
      this.commands = [];
      this.termOnly = new Set();
      this.menuItems = [];
      this.menuIndex = 0;
      this.menuKind = 'slash'; // what the popup lists: 'slash' commands or '@' files
      this.menuQueryKey = '';
      this.files = null; // relative paths of the tab's folder, loaded when "@" first opens
      this.filesAt = 0;
      this.chips = new ChatChips(refs, {
        dir: () => host.dir(),
        removeToken: (token) => this.removeToken(token),
        changed: () => this.autosize(),
      });
      this.bind();
    }

    focus() { this.autosize(); this.ref.prompt.focus(); }
    text() {
      const body = this.chips.expand(this.ref.prompt.value).trim();
      const files = this.chips.attachments();
      return body && files ? `${body}\n\n${files}` : body || files;
    }

    images() { return this.chips.images(); }

    clear() {
      this.ref.prompt.value = '';
      this.chips.clear();
      this.autosize();
    }

    // Puts a message back for editing (Rewind): replaces whatever the box holds.
    setDraft(text, images = []) {
      this.clear();
      this.ref.prompt.value = text || '';
      images.forEach((im) => this.chips.addImage(im.mediaType, im.data));
      this.autosize();
    }

    removeToken(token) {
      const p = this.ref.prompt;
      p.value = p.value.replace(token + ' ', '').replace(token, '');
    }

    addFiles(paths) {
      if (this.chips.addFiles(paths)) this.autosize();
    }

    // Attach button: the native dialog lives in the main process.
    async attach() {
      const paths = await window.api.composerAttach(this.host.tabId);
      this.addFiles(paths);
      this.focus();
    }

    setPlaceholder(t) { this.ref.prompt.placeholder = t; }

    // The same button sends, or stops while the agent works.
    setBusy(on) {
      this.busy = on;
      const send = this.ref.send;
      send.textContent = on ? '■' : '➤';
      send.title = on ? 'Stop (Esc)' : 'Send (Enter)';
      send.classList.toggle('stop', on);
    }

    setCommands(list) {
      this.commands = (list || []).slice().sort((a, b) => a.name.localeCompare(b.name));
    }

    setTermOnly(names) { this.termOnly = new Set(names || []); }

    autosize() {
      const p = this.ref.prompt;
      // The box may take up to 40% of the panel, then it scrolls.
      const panel = this.ref.composer.closest('.chat');
      if (panel && !panel.clientHeight) return;
      const max = panel ? Math.round(panel.clientHeight * 0.4) : 180;
      p.style.height = 'auto';
      p.style.height = Math.min(p.scrollHeight, Math.max(max, 60)) + 'px';
    }

    // ---- "/" menu ----------------------------------------------------------------
    slashQuery() {
      const p = this.ref.prompt;
      const m = /^\/(\S*)$/.exec(p.value.slice(0, p.selectionStart));
      return m ? m[1].toLowerCase() : null;
    }

    matchCommands(q) {
      if (!q) return this.commands;
      const starts = [];
      const alias = [];
      const contains = [];
      this.commands.forEach((c) => {
        const name = c.name.toLowerCase();
        if (name.startsWith(q) || name.split(':').pop().startsWith(q)) starts.push(c);
        else if ((c.aliases || []).some((a) => a.toLowerCase().startsWith(q))) alias.push(c);
        else if (name.includes(q)) contains.push(c);
      });
      return [...starts, ...alias, ...contains];
    }

    // ---- "@" menu ----------------------------------------------------------------
    // "@" at the start of a word, up to the caret.
    mentionQuery() {
      const p = this.ref.prompt;
      const before = p.value.slice(0, p.selectionStart);
      const m = /(^|\s)@([^\s@]*)$/.exec(before);
      return m ? { query: m[2], start: before.length - m[2].length - 1 } : null;
    }

    // Asked when the menu opens, so files created since the last time show up;
    // the main process caches the walk for a few seconds.
    loadFiles() {
      if (this.filesLoading || (this.files && Date.now() - this.filesAt < 5000)) return;
      this.filesLoading = true;
      window.api.composerFiles(this.host.tabId).then((list) => {
        // Shallow files first, so an empty query shows the project's top level.
        const depth = (f) => f.split('/').length;
        this.files = list.slice().sort((a, b) => depth(a) - depth(b) || a.localeCompare(b));
        this.filesAt = Date.now();
      }).catch(() => { this.files = this.files || []; }).finally(() => {
        this.filesLoading = false;
        this.updateMenu();
      });
    }

    // Subsequence match, best first: a hit in the file name beats one in the
    // folders, consecutive letters and word starts beat scattered ones.
    matchFiles(q) {
      if (!q) return this.files.slice(0, 60);
      const ql = q.toLowerCase().replace(/\\/g, '/');
      const hits = [];
      for (const f of this.files) {
        const fl = f.toLowerCase();
        const base = fl.lastIndexOf('/') + 1;
        let score;
        const sub = fl.indexOf(ql, base);
        if (sub >= 0) score = 2000 - (sub - base) * 2 - (fl.length - base);
        else {
          let at = 0;
          score = 1000;
          let last = -2;
          for (const ch of ql) {
            const i = fl.indexOf(ch, at);
            if (i < 0) { score = -1; break; }
            if (i === last + 1) score += 8;
            if (i === 0 || '/-_. '.includes(fl[i - 1])) score += 6;
            if (i >= base) score += 3;
            score -= Math.min(i - at, 20);
            last = i;
            at = i + 1;
          }
          score -= fl.length * 0.1;
        }
        if (score >= 0) hits.push({ f, score });
      }
      hits.sort((a, b) => b.score - a.score);
      return hits.slice(0, 60).map((h) => h.f);
    }

    updateMenu() {
      const m = this.mentionQuery();
      if (m) { this.showMenu('mention', m); return; }
      const q = this.slashQuery();
      if (q === null || !this.commands.length) { this.closeMenu(); return; }
      const items = this.matchCommands(q).slice(0, 60);
      this.showMenu('slash', items, (c, i) => {
        const row = el('div', 'slash-item');
        const head = el('div', 'slash-head');
        head.appendChild(el('span', 'slash-name', `/${c.name}`));
        if (c.hint) head.appendChild(el('span', 'slash-arg', c.hint));
        if (this.termOnly.has(c.name)) head.appendChild(el('span', 'slash-badge', 'Term only'));
        else if (c.kind === 'skill') head.appendChild(el('span', 'slash-badge skill', 'skill'));
        row.append(head, el('div', 'slash-desc', c.description || ''));
        return row;
      }, q);
    }

    // Shared popup. For '@' the second argument is the mention (items come from
    // the file list once it has loaded).
    showMenu(kind, items, build, query) {
      let mention = null;
      if (kind === 'mention') {
        mention = items;
        if (!this.files) { this.loadFiles(); this.closeMenu(); return; }
        if (this.ref.slash.hidden || this.menuKind !== 'mention') this.loadFiles();
        query = mention.query;
        items = this.matchFiles(mention.query);
        build = (f) => {
          const cut = f.lastIndexOf('/');
          const row = el('div', 'slash-item');
          const head = el('div', 'slash-head');
          head.appendChild(el('span', 'slash-name slash-file', f.slice(cut + 1)));
          row.append(head, el('div', 'slash-desc', cut > 0 ? f.slice(0, cut) : './'));
          return row;
        };
      }
      if (!items.length) { this.closeMenu(); return; }
      const qKey = `${kind}:${query || ''}`;
      if (this.menuQueryKey !== qKey) { this.menuIndex = 0; this.menuQueryKey = qKey; }
      this.menuKind = kind;
      this.menuItems = items;
      this.mention = mention;
      this.menuIndex = Math.min(this.menuIndex, items.length - 1);
      const menu = this.ref.slash;
      menu.replaceChildren(...items.map((c, i) => {
        const row = build(c, i);
        row.classList.toggle('active', i === this.menuIndex);
        row.setAttribute('role', 'option');
        row.addEventListener('mousedown', (e) => { e.preventDefault(); this.menuIndex = i; this.acceptMenu(); });
        return row;
      }));
      menu.hidden = false;
      const active = menu.children[this.menuIndex];
      if (active) active.scrollIntoView({ block: 'nearest' });
    }

    closeMenu() {
      this.ref.slash.hidden = true;
      this.menuIndex = 0;
      this.menuQueryKey = '';
    }

    acceptMenu() {
      const c = this.menuItems[this.menuIndex];
      if (!c) return;
      const p = this.ref.prompt;
      if (this.menuKind === 'mention') { this.acceptMention(c); return; }
      const rest = p.value.slice(p.selectionStart).replace(/^\S*\s?/, '');
      p.value = `/${c.name} ${rest}`;
      const caret = c.name.length + 2;
      p.setSelectionRange(caret, caret);
      this.closeMenu();
      this.autosize();
      p.focus();
    }

    acceptMention(file) {
      const p = this.ref.prompt;
      const m = this.mentionQuery();
      if (!m) { this.closeMenu(); return; }
      const ref = /\s/.test(file) ? `@"${file}"` : `@${file}`;
      const after = p.value.slice(p.selectionStart).replace(/^ /, '');
      p.value = `${p.value.slice(0, m.start)}${ref} ${after}`;
      const caret = m.start + ref.length + 1;
      p.setSelectionRange(caret, caret);
      this.closeMenu();
      this.autosize();
      p.focus();
    }

    menuKey(e) {
      if (this.ref.slash.hidden) return false;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const n = this.menuItems.length;
        this.menuIndex = (this.menuIndex + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        this.updateMenu();
        return true;
      }
      if (e.key === 'Tab' && !e.shiftKey) { this.acceptMenu(); return true; }
      if (e.key === 'Escape') { this.closeMenu(); return true; }
      if (e.key === 'Enter' && !e.shiftKey) {
        // Already typed in full: let Enter send it. Otherwise complete first.
        const c = this.menuItems[this.menuIndex];
        if (this.menuKind === 'slash' && c && this.ref.prompt.value.trim() === `/${c.name}`) { this.closeMenu(); return false; }
        this.acceptMenu();
        return true;
      }
      return false;
    }

    // ---- paste and drop --------------------------------------------------------------
    // Long text becomes a chip instead of filling the box. Short text, and
    // anything that is not text, pastes as usual.
    onPaste(e) {
      const pics = e.clipboardData ? Array.from(e.clipboardData.files || []).filter((f) => f.type.startsWith('image/')) : [];
      if (pics.length) {
        e.preventDefault();
        pics.forEach((f) => this.addImage(f));
        return;
      }
      const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
      const lines = text.split(/\r\n|\r|\n/).length;
      if (!text || (lines <= 30 && text.length <= 2000)) return;
      e.preventDefault();
      const p = this.ref.prompt;
      const token = this.chips.addPaste(text);
      // The space keeps two pastes in a row from running together.
      p.setRangeText(`${token} `, p.selectionStart, p.selectionEnd, 'end');
      p.dispatchEvent(new Event('input'));
    }

    // A pasted picture becomes an "Image #n" chip. Formats the agents take are
    // kept as they are; others, and very large ones, are re-drawn as PNG / JPEG
    // no wider than 2000 px (the API rejects images over 5 MB).
    async addImage(file) {
      try {
        let type = file.type;
        let data = await blobBase64(file);
        const inline = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(type);
        if (!inline || file.size > 3.5 * 1024 * 1024) {
          const bmp = await createImageBitmap(file);
          const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
          const c = document.createElement('canvas');
          c.width = Math.max(1, Math.round(bmp.width * k));
          c.height = Math.max(1, Math.round(bmp.height * k));
          c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
          type = inline && file.size > 3.5 * 1024 * 1024 && type !== 'image/png' ? 'image/jpeg' : 'image/png';
          data = await blobBase64(await new Promise((res) => c.toBlob(res, type, 0.9)));
          if (data.length > 6.5e6 && type === 'image/png') {
            type = 'image/jpeg';
            data = await blobBase64(await new Promise((res) => c.toBlob(res, type, 0.85)));
          }
        }
        this.chips.addImage(type, data);
        this.autosize();
      } catch {
        this.host.note && this.host.note('Could not read the pasted image.', 'error');
      }
    }

    // Files dropped anywhere on the chat become chips; dropped text still goes to the box.
    bindDrop() {
      const zone = this.ref.composer.closest('.chat');
      if (!zone) return;
      const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
      let depth = 0;
      zone.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; zone.classList.add('dropping'); e.preventDefault(); } });
      zone.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
      zone.addEventListener('dragleave', (e) => { if (hasFiles(e) && --depth <= 0) { depth = 0; zone.classList.remove('dropping'); } });
      zone.addEventListener('drop', (e) => {
        depth = 0;
        zone.classList.remove('dropping');
        if (!hasFiles(e)) return;
        e.preventDefault();
        this.addFiles(Array.from(e.dataTransfer.files).map((f) => window.api.filePath(f)).filter(Boolean));
        this.focus();
      });
    }

    // ---- keys ----------------------------------------------------------------------
    bind() {
      const r = this.ref;
      r.composer.addEventListener('submit', (e) => {
        e.preventDefault();
        if (this.busy) this.host.stop(); else this.host.submit(this.text(), { images: this.images() });
      });
      r.prompt.addEventListener('input', () => {
        this.chips.syncTokens(r.prompt.value);
        this.autosize();
        this.updateMenu();
      });
      r.prompt.addEventListener('paste', (e) => this.onPaste(e));
      r.attach.addEventListener('click', () => this.attach());
      this.bindDrop();
      this._onResize = () => this.autosize();
      window.addEventListener('resize', this._onResize);
      r.prompt.addEventListener('click', () => this.updateMenu());
      r.prompt.addEventListener('blur', () => setTimeout(() => this.closeMenu(), 100));
      r.prompt.addEventListener('keydown', (e) => {
        if (e.isComposing) return;
        if (this.menuKey(e)) {
          e.preventDefault();
          e.stopPropagation(); // keep Esc from also stopping the agent
          return;
        }
        if (e.key === 'Tab' && e.shiftKey) {
          e.preventDefault();
          this.host.cycleMode();
        } else if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this.host.submit(this.text(), { steer: e.ctrlKey, images: this.images() });
        }
      });
    }

    dispose() {
      if (this._onResize) window.removeEventListener('resize', this._onResize);
    }
  }

  window.ChatComposer = ChatComposer;
})();
