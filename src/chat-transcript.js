'use strict';

// Transcript of one chat: everything that scrolls in the message area. It turns
// the generic chat events (see src/agents/index.js) into DOM.
//
// A new kind of block (reasoning, diff, todo, ...) is one entry in `renderers`
// below: the event type -> a method that draws it. Live events and history
// replay both go through render(), so a block shows up in both for free.
// Exposed as window.ChatTranscript.

(() => {
  const { el } = window.ChatDom;

  marked.setOptions({ gfm: true, breaks: false });
  // Show raw HTML in answers as text, the way the terminal does: otherwise
  // "Usage: /model <name>" loses "<name>" to the sanitizer.
  const escapeHtml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  marked.use({ renderer: { html: (token) => escapeHtml(typeof token === 'string' ? token : token.text) } });

  // Event types replayed from an earlier conversation.
  const HISTORY_TYPES = ['user', 'text', 'tool', 'tool_result', 'question'];

  class ChatTranscript {
    // refs: { messages, empty }
    // host: { tabId, answered() }  answered() runs after a permission card is answered
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.hasContent = false;
      this.textBlocks = new Map();
      this.toolCards = new Map();
      this.openPermissions = new Map(); // close callback -> primary button
      this.questionCards = new Map();   // tool use id -> { root, questions, settled }

      this.working = el('div', 'working');
      this.working.append(el('span', 'pulse'), el('span', 'working-text', 'Working…'));
      this.working.hidden = true;
      refs.messages.appendChild(this.working);

      // Links in answers open in the default browser, never inside this window.
      refs.messages.addEventListener('click', (e) => {
        const a = e.target.closest('a[href]');
        if (!a) return;
        e.preventDefault();
        window.api.openExternal(a.href);
      });

      // Event type -> block drawing. Add new block types here.
      this.renderers = {
        user: (ev) => this.addUser(ev.text),
        text: (ev) => this.text(ev),
        tool: (ev) => this.tool(ev),
        tool_result: (ev) => this.toolResult(ev),
        permission: (ev) => this.permission(ev),
        question: (ev) => this.question(ev),
        notice: (ev) => this.addNote(ev.text, ev.error ? 'error' : ''),
      };
    }

    // True when the event was a transcript block.
    render(ev) {
      const draw = this.renderers[ev.type];
      if (!draw) return false;
      draw(ev);
      return true;
    }

    // Earlier conversation of a resumed session. Skipped if this transcript
    // already shows it (e.g. the agent restarted after exiting).
    replay(events) {
      if (this.hasContent || !events.length) return;
      events.forEach((e) => { if (HISTORY_TYPES.includes(e.type)) this.render(e); });
      this.finishTools();
      this.append(el('div', 'history-mark', 'Continued from earlier in this conversation'));
      requestAnimationFrame(() => this.scrollToBottom());
    }

    clear() {
      this.closePermissions();
      this.textBlocks.clear();
      this.toolCards.clear();
      this.questionCards.clear();
      [...this.ref.messages.children].forEach((c) => {
        if (c !== this.ref.empty && c !== this.working) c.remove();
      });
      this.ref.empty.hidden = false;
      this.hasContent = false;
    }

    // ---- scrolling and appending ---------------------------------------------
    nearBottom() {
      const m = this.ref.messages;
      return m.scrollHeight - m.scrollTop - m.clientHeight < 60;
    }

    scrollToBottom() { this.ref.messages.scrollTop = this.ref.messages.scrollHeight; }

    append(node) {
      const stick = this.nearBottom();
      this.ref.empty.hidden = true;
      this.hasContent = true;
      this.ref.messages.insertBefore(node, this.working);
      if (stick) this.scrollToBottom();
      return node;
    }

    // ---- "working" line ---------------------------------------------------------
    setWorking(on) {
      this.working.hidden = !on;
      if (on) this.setWorkingText('Working…');
    }

    setWorkingText(t) { this.working.querySelector('.working-text').textContent = t; }

    // ---- blocks ---------------------------------------------------------------
    renderMarkdown(block) {
      if (block.plain) {
        block.el.textContent = block.text;
        block.el.classList.add('plain');
        return;
      }
      block.el.innerHTML = DOMPurify.sanitize(marked.parse(block.text));
      block.el.querySelectorAll('pre').forEach((pre) => {
        const btn = el('button', 'copy-btn', 'Copy');
        btn.type = 'button';
        btn.addEventListener('click', () => {
          const code = pre.querySelector('code');
          window.api.copy(code ? code.innerText : pre.innerText);
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
        });
        pre.appendChild(btn);
      });
    }

    // Re-rendering markdown on every token is wasteful; batch to one per frame.
    scheduleRender(block) {
      if (!this.dirty) this.dirty = new Set();
      this.dirty.add(block);
      if (this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        const stick = this.nearBottom();
        this.dirty.forEach((b) => this.renderMarkdown(b));
        this.dirty.clear();
        if (stick) this.scrollToBottom();
      });
    }

    addUser(text) {
      const row = el('div', 'msg user');
      row.appendChild(el('div', 'bubble', text));
      this.append(row);
    }

    addNote(text, kind = '') { this.append(el('div', 'note ' + kind, text)); }

    text(ev) {
      let b = this.textBlocks.get(ev.key);
      if (!b) {
        const row = el('div', 'msg assistant');
        const body = el('div', 'md');
        row.appendChild(body);
        this.append(row);
        b = { el: body, text: '', plain: !!ev.plain };
        this.textBlocks.set(ev.key, b);
      }
      if (ev.delta != null) b.text += ev.delta; else b.text = ev.text || '';
      this.scheduleRender(b);
    }

    tool(ev) {
      if (this.toolCards.has(ev.id)) return;
      const rootEl = el('details', 'tool running');
      const summary = el('summary');
      summary.append(el('span', 'tool-state'), el('span', 'tool-name', ev.name), el('span', 'tool-arg', ev.summary || ''));
      const body = el('div', 'tool-body');
      body.appendChild(el('pre', 'tool-input', JSON.stringify(ev.input || {}, null, 2)));
      rootEl.append(summary, body);
      this.append(rootEl);
      this.toolCards.set(ev.id, { root: rootEl, body });
    }

    toolResult(ev) {
      const q = this.questionCards.get(ev.id);
      if (q) { this.settleQuestion(q, ev.output); return; }
      const card = this.toolCards.get(ev.id);
      if (!card) return;
      card.root.classList.remove('running');
      card.root.classList.add(ev.error ? 'failed' : 'done');
      let text = ev.output || '';
      if (text.length > 4000) text = text.slice(0, 4000) + `\n… (${text.length - 4000} more characters)`;
      if (text) card.body.appendChild(el('pre', 'tool-output', text));
    }

    // A turn that ended (or a replayed history) leaves no tool spinning.
    finishTools() {
      this.toolCards.forEach((c) => { if (c.root.classList.contains('running')) c.root.classList.replace('running', 'done'); });
    }

    permission(ev) {
      const card = el('div', 'permission');
      const head = el('div', 'perm-head');
      head.append(el('span', 'perm-icon', '?'), el('span', null, ev.title));
      card.appendChild(head);
      if (ev.detail) card.appendChild(el('pre', 'perm-detail', ev.detail));

      const actions = el('div', 'perm-actions');
      const close = () => actions.replaceWith(el('div', 'perm-result no', 'Cancelled'));
      let primary = null;
      ev.options.forEach((o) => {
        const b = el('button', o.primary ? 'primary' : o.kind === 'deny' ? 'danger' : null, o.label);
        b.type = 'button';
        if (o.primary) { primary = b; b.title = 'Enter'; }
        b.onclick = () => {
          window.api.chatPermission(this.host.tabId, ev.requestId, o.id);
          this.openPermissions.delete(close);
          actions.replaceWith(el('div', 'perm-result ' + (o.kind === 'deny' ? 'no' : 'ok'), o.label));
          this.setWorkingText('Working…');
          this.host.answered();
        };
        actions.appendChild(b);
      });
      if (!primary) primary = actions.querySelector('button');
      this.openPermissions.set(close, primary);
      card.appendChild(actions);
      this.append(card);
      this.scrollToBottom();
      this.setWorkingText('Waiting for your answer…');
      if (primary) primary.focus();
    }

    // Claude's AskUserQuestion. Live (requestId) it is an interactive card; in
    // history it is the compact record, filled in from the tool result.
    question(ev) {
      if (!ev.questions.length) return;
      // The assistant message shows the question before the permission request
      // that makes it answerable arrives; the interactive card replaces the static one.
      const before = this.questionCards.get(ev.id);
      if (before && (before.live || !ev.requestId)) return;
      const entry = { questions: ev.questions, settled: false, root: null, live: !!ev.requestId };
      this.questionCards.set(ev.id, entry);
      if (!ev.requestId) {
        entry.root = this.append(ChatQuestion.summary(ev.questions, null));
        return;
      }
      const card = ChatQuestion.create(ev, (answers) => {
        window.api.chatAnswer(this.host.tabId, ev.requestId, answers);
        this.openPermissions.delete(close);
        entry.settled = true;
        const compact = ChatQuestion.summary(ev.questions, answers || {});
        entry.root.replaceWith(compact);
        entry.root = compact;
        this.setWorkingText('Working…');
        this.host.answered();
      });
      const close = () => {
        if (entry.settled) return;
        card.cancel();
        entry.settled = true;
        const compact = ChatQuestion.summary(ev.questions, {}, 'Cancelled');
        entry.root.replaceWith(compact);
        entry.root = compact;
      };
      if (before) { before.root.replaceWith(card.root); entry.root = card.root; } else entry.root = this.append(card.root);
      // pendingPrimary() users call focus()/click(); an empty Enter in the composer must not pick an answer.
      this.openPermissions.set(close, { focus: () => card.focus(), click() {} });
      this.scrollToBottom();
      this.setWorkingText('Waiting for your answer…');
      card.focus();
    }

    settleQuestion(entry, output) {
      if (entry.settled) return;
      entry.settled = true;
      const answers = ChatQuestion.parseAnswers(output);
      const found = Object.keys(answers).length > 0;
      const compact = ChatQuestion.summary(entry.questions, found ? answers : {}, found ? '' : String(output || '').split('\n')[0]);
      entry.root.replaceWith(compact);
      entry.root = compact;
    }

    closePermissions() {
      this.openPermissions.forEach((_b, close) => close());
      this.openPermissions.clear();
    }

    pendingPrimary() { return [...this.openPermissions.values()].pop() || null; }
  }

  window.ChatTranscript = ChatTranscript;
})();
