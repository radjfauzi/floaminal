'use strict';

// Messages typed while the agent works, shown above the composer. Click a row to
// edit it, drag its handle to reorder, ✕ to remove. After a normal turn end the
// first item is sent by the chat view; after a stop (or an error) the queue is
// "held" and waits for "Send next".
// Items belong to the tab's conversation, not to the chat element: switching to
// the terminal and back remounts the chat, so they are parked per tab id and
// come back held (the turn that would have released them ended elsewhere).
// Exposed as window.ChatQueue.

(() => {
  const { el } = window.ChatDom;
  const parked = new Map(); // tab id -> items

  class ChatQueue {
    // slot: the [data-slot="queue"] element; host: { sendNext(text), restoreFocus() }
    constructor(slot, tabId, host) {
      this.slot = slot;
      this.tabId = tabId;
      this.host = host;
      this.items = parked.get(tabId) || [];
      parked.delete(tabId);
      this.held = this.items.length > 0;
      this.busy = false;
      this.nextId = this.items.reduce((m, i) => Math.max(m, i.id), 0) + 1;
      this.editing = null;
      this.render();
    }

    static forget(tabId) { parked.delete(tabId); }

    get size() { return this.items.length; }

    // Called when the chat is torn down (view switch) so the items survive it.
    park() { if (this.items.length) parked.set(this.tabId, this.items); }

    add(text, images = []) {
      this.items.push({ id: this.nextId++, text, images });
      this.render();
    }

    clear() {
      this.items = [];
      this.held = false;
      this.editing = null;
      this.render();
    }

    setBusy(on) {
      if (this.busy === on) return;
      this.busy = on;
      if (this.held) this.render();
    }

    // The turn ended. Returns true if the next item was sent.
    turnEnded(normal) {
      this.commitEdit();
      if (!this.items.length) { this.held = false; this.render(); return false; }
      if (!normal) { this.held = true; this.render(); return false; }
      return this.sendNext();
    }

    // A new message was sent by hand: a stop no longer applies.
    released() {
      if (!this.held) return;
      this.commitEdit();
      this.held = false;
      this.render();
    }

    commitEdit() {
      if (this.editing == null) return;
      const id = this.editing;
      this.editing = null;
      const input = this.slot.querySelector('.queue-edit');
      if (!input) return;
      const t = input.value.trim();
      const item = this.items.find((i) => i.id === id);
      if (!item) return;
      if (t) item.text = t;
      else if (!(item.images && item.images.length)) this.items = this.items.filter((i) => i !== item);
      else item.text = '';
    }

    sendNext() {
      this.commitEdit();
      const item = this.items.shift();
      this.held = false;
      this.editing = null;
      this.render();
      if (!item) return false;
      this.host.sendNext(item.text, item.images || []);
      return true;
    }

    // ---- rows ----------------------------------------------------------------
    render() {
      const slot = this.slot;
      if (!this.items.length) { slot.replaceChildren(); slot.hidden = true; return; }
      slot.hidden = false;
      const box = el('div', 'queue');
      const head = el('div', 'queue-head');
      head.appendChild(el('span', 'queue-title', `Queued (${this.items.length})`));
      head.appendChild(el('span', 'spacer'));
      if (this.held && !this.busy) {
        const go = el('button', 'queue-btn primary', 'Send next');
        go.type = 'button';
        go.title = 'Send the first queued message';
        // Prevent blur-triggered re-render from destroying the target before click.
        go.addEventListener('mousedown', (e) => e.preventDefault());
        go.addEventListener('click', () => { this.commitEdit(); this.sendNext(); this.host.restoreFocus(); });
        head.appendChild(go);
      }
      const clear = el('button', 'queue-btn', 'Clear all');
      clear.type = 'button';
      clear.addEventListener('mousedown', (e) => e.preventDefault());
      clear.addEventListener('click', () => { this.clear(); this.host.restoreFocus(); });
      head.appendChild(clear);
      const list = el('div', 'queue-list');
      this.items.forEach((item) => list.appendChild(this.row(item)));
      box.append(head, list);
      slot.replaceChildren(box);
      const input = box.querySelector('.queue-edit');
      if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
    }

    row(item) {
      const row = el('div', 'queue-row');
      row.dataset.id = item.id;
      const grip = el('span', 'queue-grip', '⋮⋮');
      grip.title = 'Drag to reorder';
      grip.addEventListener('pointerdown', (e) => this.drag(e, row, item));
      row.appendChild(grip);
      if (this.editing === item.id) {
        const input = el('textarea', 'queue-edit');
        input.rows = 1;
        input.value = item.text;
        const fit = () => { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; };
        input.addEventListener('input', fit);
        requestAnimationFrame(fit);
        const done = (save) => {
          if (this.editing !== item.id) return;
          this.editing = null;
          const t = input.value.trim();
          if (save && t) item.text = t;
          else if (save && !(item.images && item.images.length)) this.items = this.items.filter((i) => i !== item);
          this.render();
        };
        input.addEventListener('keydown', (e) => {
          if (e.isComposing) return;
          if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); done(false); this.host.restoreFocus(); }
          else if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); e.stopPropagation(); done(true); this.host.restoreFocus(); }
        });
        input.addEventListener('blur', () => done(true));
        row.appendChild(input);
      } else {
        const n = item.images ? item.images.length : 0;
        const tag = n ? `[${n === 1 ? 'Image' : `${n} images`}] ` : '';
        const text = el('span', 'queue-text', tag + item.text);
        text.title = 'Click to edit';
        text.addEventListener('mousedown', (e) => e.preventDefault());
        text.addEventListener('click', () => { this.commitEdit(); this.editing = item.id; this.render(); });
        row.appendChild(text);
      }
      const del = el('button', 'queue-btn icon', '✕');
      del.type = 'button';
      del.title = 'Remove';
      del.addEventListener('mousedown', (e) => e.preventDefault());
      del.addEventListener('click', () => {
        if (this.editing === item.id) this.editing = null;
        else this.commitEdit();
        this.items = this.items.filter((i) => i !== item);
        this.render();
        this.host.restoreFocus();
      });
      row.appendChild(del);
      return row;
    }

    // Pointer based (not HTML5 drag and drop): the item moves when the pointer
    // crosses a neighbour. Listens on the document, not with pointer capture:
    // re-inserting the row into the list would drop the capture.
    drag(e, row, item) {
      if (e.button !== 0) return;
      e.preventDefault();
      if (this.editing != null) {
        this.commitEdit();
        this.render();
        row = this.slot.querySelector(`.queue-row[data-id="${item.id}"]`);
        if (!row) return;
      }
      row.classList.add('dragging');
      const list = row.parentElement;
      const move = (ev) => {
        if (!list.isConnected) { up(); return; }
        const rows = [...list.children];
        if (!rows.length) return;
        const hit = rows.findIndex((r) => ev.clientY < r.getBoundingClientRect().bottom);
        const over = hit < 0 ? rows.length - 1 : hit;
        const from = this.items.indexOf(item);
        if (from < 0 || over === from) return;
        this.items.splice(from, 1);
        this.items.splice(over, 0, item);
        list.insertBefore(row, over > from ? rows[over].nextSibling : rows[over]);
      };
      const up = () => {
        document.removeEventListener('pointermove', move);
        document.removeEventListener('pointerup', up);
        document.removeEventListener('pointercancel', up);
        this.render();
      };
      document.addEventListener('pointermove', move);
      document.addEventListener('pointerup', up);
      document.addEventListener('pointercancel', up);
    }
  }

  window.ChatQueue = ChatQueue;
})();
