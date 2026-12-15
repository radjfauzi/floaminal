'use strict';

// The message box of one chat: the textarea, the send/stop button and the "/"
// command menu, plus every key that is typed into it. It knows nothing about
// the agent: the chat view hands it callbacks.
// Exposed as window.ChatComposer.

(() => {
  const { el } = window.ChatDom;

  class ChatComposer {
    // refs: { composer, prompt, send, slash }
    // host: { submit(text, { steer }), stop(), cycleMode() }
    //   submit() runs for Enter / the send button and decides what to do with the text;
    //   steer is true for Ctrl+Enter
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.busy = false;
      this.commands = [];
      this.termOnly = new Set();
      this.menuItems = [];
      this.menuIndex = 0;
      this.bind();
    }

    focus() { this.ref.prompt.focus(); }
    text() { return this.ref.prompt.value.trim(); }

    clear() {
      this.ref.prompt.value = '';
      this.autosize();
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
      p.style.height = 'auto';
      p.style.height = Math.min(p.scrollHeight, 180) + 'px';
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

    updateMenu() {
      const q = this.slashQuery();
      if (q === null || !this.commands.length) { this.closeMenu(); return; }
      const items = this.matchCommands(q).slice(0, 60);
      if (!items.length) { this.closeMenu(); return; }
      this.menuItems = items;
      this.menuIndex = Math.min(this.menuIndex, items.length - 1);
      const menu = this.ref.slash;
      menu.replaceChildren(...items.map((c, i) => {
        const row = el('div', 'slash-item' + (i === this.menuIndex ? ' active' : ''));
        row.setAttribute('role', 'option');
        const head = el('div', 'slash-head');
        head.appendChild(el('span', 'slash-name', `/${c.name}`));
        if (c.hint) head.appendChild(el('span', 'slash-arg', c.hint));
        if (this.termOnly.has(c.name)) head.appendChild(el('span', 'slash-badge', 'Term only'));
        else if (c.kind === 'skill') head.appendChild(el('span', 'slash-badge skill', 'skill'));
        row.append(head, el('div', 'slash-desc', c.description || ''));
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
    }

    acceptMenu() {
      const c = this.menuItems[this.menuIndex];
      if (!c) return;
      const p = this.ref.prompt;
      const rest = p.value.slice(p.selectionStart).replace(/^\S*\s?/, '');
      p.value = `/${c.name} ${rest}`;
      const caret = c.name.length + 2;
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
        if (c && this.ref.prompt.value.trim() === `/${c.name}`) { this.closeMenu(); return false; }
        this.acceptMenu();
        return true;
      }
      return false;
    }

    // ---- keys ----------------------------------------------------------------------
    bind() {
      const r = this.ref;
      r.composer.addEventListener('submit', (e) => {
        e.preventDefault();
        if (this.busy) this.host.stop(); else this.host.submit(this.text());
      });
      r.prompt.addEventListener('input', () => { this.autosize(); this.updateMenu(); });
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
          this.host.submit(this.text(), { steer: e.ctrlKey });
        }
      });
    }
  }

  window.ChatComposer = ChatComposer;
})();
