'use strict';

// Task list panel pinned above the composer (the `data-slot="todo"` slot). It
// shows the latest `todos {items}` event: "N of M tasks completed" and the
// current task, expandable to every task with its state. Hidden without a list.
// When every task is done and the turn has ended the current-task line hides and
// a small x lets the user dismiss the panel until the next list. Exposed as window.ChatTodos.

(() => {
  const { el } = window.ChatDom;

  const MARK = { pending: '', in_progress: '', completed: '✓' };

  class ChatTodos {
    constructor(slot) {
      this.slot = slot;
      this.items = [];
      this.open = false;
      this.busy = false;
      this.dismissed = false;

      this.root = el('div', 'todo-panel');
      this.root.hidden = true;
      this.head = el('button', 'todo-head');
      this.head.type = 'button';
      this.head.setAttribute('aria-expanded', 'false');
      this.title = el('span', 'todo-title');
      this.chev = el('span', 'todo-chev', '▾');
      this.chev.setAttribute('aria-hidden', 'true');
      this.head.append(this.title, this.chev);
      this.close = el('button', 'todo-close', '×');
      this.close.type = 'button';
      this.close.title = 'Dismiss';
      this.close.setAttribute('aria-label', 'Dismiss task list');
      this.current = el('div', 'todo-current');
      this.list = el('ul', 'todo-list');
      this.list.hidden = true;
      const top = el('div', 'todo-top');
      top.append(this.head, this.close);
      this.root.append(top, this.current, this.list);
      slot.appendChild(this.root);

      this.head.addEventListener('click', () => { this.open = !this.open; this.draw(); });
      this.close.addEventListener('click', () => { this.dismissed = true; this.draw(); });
    }

    set(items) {
      const list = Array.isArray(items) ? items : [];
      // Same list again (history replay, a repeated update): keep the user's choices.
      if (JSON.stringify(list) !== JSON.stringify(this.items)) this.dismissed = false;
      this.items = list;
      this.draw();
    }

    clear() { this.items = []; this.open = false; this.dismissed = false; this.draw(); }

    setBusy(on) { this.busy = on; this.draw(); }

    get allDone() { return this.items.length > 0 && this.items.every((t) => t.status === 'completed'); }

    draw() {
      const items = this.items;
      this.root.hidden = !items.length || this.dismissed;
      if (this.root.hidden) return;
      const done = items.filter((t) => t.status === 'completed').length;
      const finished = this.allDone && !this.busy;
      this.title.textContent = `${done} of ${items.length} tasks completed`;
      this.root.classList.toggle('todo-finished', finished);

      const cur = items.find((t) => t.status === 'in_progress') || items.find((t) => t.status === 'pending');
      // The current line is redundant once the list is open or finished.
      this.current.hidden = !cur || this.open || finished;
      if (cur) {
        this.current.textContent = cur.status === 'in_progress' ? (cur.active || cur.text) : `Next: ${cur.text}`;
        this.current.classList.toggle('todo-active', cur.status === 'in_progress');
      }

      this.close.hidden = !finished;
      this.head.setAttribute('aria-expanded', String(this.open));
      this.root.classList.toggle('open', this.open);
      this.list.hidden = !this.open;
      this.list.replaceChildren(...items.map((t) => {
        const status = t.status || 'pending';
        const li = el('li', `todo-item todo-${status}`);
        const mark = el('span', 'todo-mark', MARK[status] || '');
        mark.setAttribute('aria-hidden', 'true');
        const text = el('span', 'todo-text', t.text || '');
        const state = el('span', 'sr-only', ` (${status.replace('_', ' ')})`);
        li.append(mark, text, state);
        return li;
      }));
    }
  }

  window.ChatTodos = ChatTodos;
})();
