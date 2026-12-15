'use strict';

// Navigation inside one chat transcript: Find in chat and Jump to latest.
// Both react to the transcript's DOM changing (streaming, history replay), so
// they watch `messages` with one MutationObserver instead of hooking into the
// transcript's drawing code. Exposed as window.ChatNav.

(() => {
  const { el } = window.ChatDom;
  const hasHighlights = typeof CSS !== 'undefined' && CSS.highlights && typeof Highlight !== 'undefined';

  class ChatNav {
    // root: the .chat element, messages: the scrolling area, transcript: ChatTranscript
    constructor(root, messages, transcript) {
      this.root = root;
      this.messages = messages;
      this.transcript = transcript;
      this.matches = [];
      this.index = -1;
      this.hlAll = `find-match`;
      this.hlCur = `find-current`;
      this.atBottom = true;
      this.unseen = false;

      this.buildFindBar();
      this.buildJump();

      messages.addEventListener('scroll', () => this.onScroll(), { passive: true });
      const ro = new ResizeObserver(() => this.placeJump());
      ro.observe(root);
      ro.observe(messages);
      this.observer = new MutationObserver((list) => this.onMutations(list));
      this.observer.observe(messages, { childList: true, subtree: true, characterData: true });
    }

    // ---- find -------------------------------------------------------------------
    buildFindBar() {
      const bar = el('div', 'find-bar');
      bar.hidden = true;
      this.input = el('input');
      this.input.type = 'text';
      this.input.placeholder = 'Find in chat';
      this.input.setAttribute('aria-label', 'Find in chat');
      this.count = el('span', 'find-count');
      this.count.setAttribute('aria-live', 'polite');
      const prev = el('button', null, '↑');
      prev.type = 'button';
      prev.title = 'Previous match (Shift+Enter)';
      const next = el('button', null, '↓');
      next.type = 'button';
      next.title = 'Next match (Enter)';
      const close = el('button', null, '✕');
      close.type = 'button';
      close.title = 'Close (Esc)';
      bar.append(this.input, this.count, prev, next, close);
      this.root.insertBefore(bar, this.messages);
      this.bar = bar;

      this.input.addEventListener('input', () => { this.index = -1; this.search(true); });
      this.input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); this.step(e.shiftKey ? -1 : 1); }
      });
      prev.onclick = () => this.step(-1);
      next.onclick = () => this.step(1);
      close.onclick = () => this.closeFind();
    }

    isFindOpen() { return !this.bar.hidden; }

    openFind() {
      this.bar.hidden = false;
      this.input.focus();
      this.input.select();
      this.search(false);
    }

    closeFind() {
      this.bar.hidden = true;
      this.clearHighlights();
      this.matches = [];
      this.index = -1;
      this.count.textContent = '';
      this.root.querySelector('.prompt')?.focus();
    }

    // Text nodes of messages only: tool groups are collapsed, their text is not on screen.
    textNodes() {
      const out = [];
      this.messages.querySelectorAll('.msg').forEach((m) => {
        const walker = document.createTreeWalker(m, NodeFilter.SHOW_TEXT, {
          acceptNode: (n) => (n.parentElement.closest('button') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
        });
        while (walker.nextNode()) out.push(walker.currentNode);
      });
      return out;
    }

    // jump: scroll the current match into view (typing, Enter); a re-run caused by
    // new content keeps the scroll position alone.
    search(jump) {
      const q = this.input.value.toLowerCase();
      const prevIndex = this.index;
      this.matches = [];
      if (q) {
        for (const node of this.textNodes()) {
          const text = node.data.toLowerCase();
          for (let at = text.indexOf(q); at !== -1; at = text.indexOf(q, at + q.length)) {
            const r = document.createRange();
            r.setStart(node, at);
            r.setEnd(node, at + q.length);
            this.matches.push(r);
          }
        }
      }
      if (this.matches.length) this.index = prevIndex >= 0 ? Math.min(prevIndex, this.matches.length - 1) : 0;
      else this.index = -1;
      this.paint(jump && this.index >= 0);
    }

    step(dir) {
      if (!this.matches.length) return;
      this.index = (this.index + dir + this.matches.length) % this.matches.length;
      this.paint(true);
    }

    clearHighlights() {
      if (!hasHighlights) return;
      CSS.highlights.delete(this.hlAll);
      CSS.highlights.delete(this.hlCur);
    }

    paint(scroll) {
      const n = this.matches.length;
      this.count.textContent = this.input.value ? (n ? `${this.index + 1} of ${n}` : 'No matches') : '';
      if (!hasHighlights) return;
      if (!n) { this.clearHighlights(); return; }
      CSS.highlights.set(this.hlAll, new Highlight(...this.matches));
      CSS.highlights.set(this.hlCur, new Highlight(this.matches[this.index]));
      if (scroll) {
        const r = this.matches[this.index];
        r.startContainer.parentElement.scrollIntoView({ block: 'center' });
      }
    }

    // ---- jump to latest ---------------------------------------------------------------
    buildJump() {
      const b = el('button', 'jump-latest');
      b.type = 'button';
      b.hidden = true;
      b.title = 'Jump to latest';
      b.append(el('span', null, '↓ Jump to latest'));
      this.newMark = el('span', 'new-mark', 'New');
      this.newMark.hidden = true;
      b.append(this.newMark);
      b.onclick = () => { this.transcript.scrollToBottom(); };
      this.root.appendChild(b);
      this.jump = b;
    }

    // Sits just above the composer, whatever height that has.
    placeJump() {
      const m = this.messages;
      const below = this.root.clientHeight - (m.offsetTop + m.offsetHeight);
      this.jump.style.bottom = `${Math.max(0, below) + 10}px`;
    }

    onScroll() {
      this.atBottom = this.transcript.nearBottom();
      if (this.atBottom) this.unseen = false;
      this.updateJump();
    }

    updateJump() {
      this.jump.hidden = this.atBottom;
      this.newMark.hidden = !this.unseen;
      if (!this.atBottom) this.placeJump();
    }

    onMutations(list) {
      // The "Working…" line and button labels ("Copied") change without being new content.
      const real = list.some((m) => !(m.target.nodeType === 1 ? m.target : m.target.parentElement)?.closest('.working, button'));
      if (!real) return;
      if (!this.atBottom) { this.unseen = true; this.updateJump(); }
      if (this.isFindOpen() && !this.pending) {
        this.pending = requestAnimationFrame(() => { this.pending = 0; this.search(false); });
      }
    }
  }

  window.ChatNav = ChatNav;
})();
