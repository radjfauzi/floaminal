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

  // Group summary: "Reading 4 files, running 2 commands…" while live,
  // "Read 4 files, ran 2 commands" when done. [live verb, done verb, noun, plural]
  const KIND_PHRASE = {
    read: ['Reading', 'Read', 'file', 'files'],
    search: ['Running', 'Ran', 'search', 'searches'],
    edit: ['Editing', 'Edited', 'file', 'files'],
    exec: ['Running', 'Ran', 'command', 'commands'],
    web: ['Fetching', 'Fetched', 'web page', 'web pages'],
    subagent: ['Running', 'Ran', 'subagent', 'subagents'],
    todo: ['Updating', 'Updated', 'task list', 'task lists'],
    question: ['Asking', 'Asked', 'question', 'questions'],
    other: ['Using', 'Used', 'tool', 'tools'],
  };

  function toolSummaryText(tools, live) {
    const counts = new Map();
    tools.forEach((t) => counts.set(t.kind, (counts.get(t.kind) || 0) + 1));
    const parts = [];
    counts.forEach((n, kind) => {
      const [now, past, one, many] = KIND_PHRASE[kind] || KIND_PHRASE.other;
      const verb = live ? now : past;
      parts.push(`${parts.length ? verb.toLowerCase() : verb} ${n} ${n === 1 ? one : many}`);
    });
    return parts.join(', ') + (live ? '…' : '');
  }

  class ChatTranscript {
    // refs: { messages, empty }
    // host: { tabId, answered() }  answered() runs after a permission card is answered
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.hasContent = false;
      this.textBlocks = new Map();
      this.toolCards = new Map();
      this.group = null; // open tool group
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
      this.group = null;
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
      this.closeGroup();
      const row = el('div', 'msg user');
      row.appendChild(el('div', 'bubble', text));
      this.append(row);
    }

    addNote(text, kind = '') { this.append(el('div', 'note ' + kind, text)); }

    text(ev) {
      const sub = this.subScope(ev);
      if (sub === false) return;
      this.closeGroup(sub || this);
      let b = this.textBlocks.get(ev.key);
      if (!b) {
        const body = el('div', 'md');
        let row = el('div', 'msg assistant');
        row.appendChild(body);
        if (sub) {
          // A subagent's prose stays folded; the first line says what it is.
          row = el('details', 'sub-text');
          const head = el('summary');
          head.append(el('span', 'tool-name', 'Text'), el('span', 'tool-arg'));
          row.append(head, body);
          sub.card.children.appendChild(row);
        } else this.append(row);
        b = { el: body, text: '', plain: !!ev.plain, peek: sub ? row.querySelector('.tool-arg') : null };
        this.textBlocks.set(ev.key, b);
      }
      if (ev.delta != null) b.text += ev.delta; else b.text = ev.text || '';
      if (b.peek) b.peek.textContent = b.text.trim().split('\n')[0].slice(0, 120);
      this.scheduleRender(b);
    }

    // The nested scope of a subagent event: null for the main agent, false when
    // its parent row is unknown (the event is dropped rather than mixed into
    // the main agent's rows). A scope is { card, group } like the transcript
    // itself, so groups open and close the same way in both.
    subScope(ev) {
      if (!ev.parent) return null;
      const card = this.toolCards.get(ev.parent);
      if (!card) return false;
      return card.sub || (card.sub = { card, group: null, tools: 0 });
    }

    // ---- tool groups ------------------------------------------------------------
    // Consecutive tools between two pieces of text share one row. The row is a
    // <details>; each tool is a nested <details> line with two empty slots for
    // later tickets: `.tool-extra` (diff of an edit) and `.tool-children`
    // (a subagent's own tool rows).
    tool(ev) {
      if (this.toolCards.has(ev.id)) return;
      const sub = this.subScope(ev);
      if (sub === false) return;
      const scope = sub || this;
      const group = scope.group || this.openGroup(scope);
      const line = el('details', 'tool running');
      const summary = el('summary');
      const subagent = ev.kind === 'subagent';
      summary.append(el('span', 'tool-state'), el('span', 'tool-name', subagent ? 'Subagent:' : ev.name), el('span', 'tool-arg', ev.summary || ''));
      if (subagent) summary.appendChild(el('span', 'tool-count'));
      if (sub) {
        sub.tools++;
        sub.card.root.querySelector(':scope > summary .tool-count').textContent = `${sub.tools} ${sub.tools === 1 ? 'tool' : 'tools'}`;
      }
      const body = el('div', 'tool-body');
      body.appendChild(el('pre', 'tool-input', JSON.stringify(ev.input || {}, null, 2)));
      const extra = el('div', 'tool-extra');
      const children = el('div', 'tool-children');
      line.append(summary, body, extra, children);
      group.list.appendChild(line);
      const card = { root: line, body, extra, children, group, kind: ev.kind || 'other', state: 'running', sub: null };
      group.tools.push(card);
      this.toolCards.set(ev.id, card);
      this.updateGroup(group);
    }

    toolResult(ev) {
      const q = this.questionCards.get(ev.id);
      if (q) { this.settleQuestion(q, ev.output); return; }
      const card = this.toolCards.get(ev.id);
      if (!card) return;
      card.state = ev.error ? 'failed' : 'done';
      if (card.sub) this.closeGroup(card.sub); // the subagent is finished
      card.root.classList.remove('running');
      card.root.classList.add(card.state);
      if (ev.output) card.body.appendChild(this.outputBlock(ev.output));
      this.updateGroup(card.group);
    }

    // Long output stays out of the way until asked for.
    outputBlock(text) {
      const LIMIT = 2000;
      const box = el('div', 'tool-output-box');
      const pre = el('pre', 'tool-output');
      box.appendChild(pre);
      if (text.length <= LIMIT) { pre.textContent = text; return box; }
      pre.textContent = text.slice(0, LIMIT) + '\n…';
      const btn = el('button', 'tool-more', `Show full output (${text.length - LIMIT} more characters)`);
      btn.type = 'button';
      btn.onclick = () => { pre.textContent = text; btn.remove(); };
      box.appendChild(btn);
      return box;
    }

    // scope: the transcript (main agent) or a subagent's nested scope.
    openGroup(scope) {
      const root = el('details', 'tool-group running');
      const head = el('summary');
      head.append(el('span', 'tool-state'), el('span', 'group-text'));
      const list = el('div', 'tool-group-list');
      root.append(head, list);
      if (scope.card) scope.card.children.appendChild(root); else this.append(root);
      scope.group = { root, text: head.querySelector('.group-text'), list, tools: [], live: true };
      return scope.group;
    }

    // The group ends at the next text or user message, or when the turn ends.
    closeGroup(scope = this) {
      const g = scope.group;
      if (!g) return;
      scope.group = null;
      g.live = false;
      g.tools.forEach((t) => {
        if (t.state === 'running') { t.state = 'done'; t.root.classList.replace('running', 'done'); }
        if (t.sub) this.closeGroup(t.sub);
      });
      this.updateGroup(g);
    }

    updateGroup(g) {
      const failed = g.tools.filter((t) => t.state === 'failed').length;
      const running = g.live;
      g.root.classList.toggle('running', running);
      g.root.classList.toggle('failed', !running && failed > 0);
      g.root.classList.toggle('done', !running && !failed);
      g.text.textContent = toolSummaryText(g.tools, running) + (failed ? ` (${failed} failed)` : '');
    }

    // A turn that ended (or a replayed history) leaves no tool spinning.
    finishTools() { this.closeGroup(); }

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
      // A question splits the turn like text does: later tools start a new group.
      this.closeGroup();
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
