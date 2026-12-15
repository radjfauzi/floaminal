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
  const HISTORY_TYPES = ['user', 'text', 'reasoning', 'tool', 'tool_result', 'question'];

  // Group summary: "Reading 4 files, running 2 commands…" while live,
  // "Read 4 files, ran 2 commands" when done. [live verb, done verb, noun, plural]
  const KIND_PHRASE = {
    read: ['Reading', 'Read', 'file', 'files'],
    search: ['Running', 'Ran', 'search', 'searches'],
    edit: ['Editing', 'Edited', 'file', 'files'],
    exec: ['Running', 'Ran', 'command', 'commands'],
    web: ['Fetching', 'Fetched', 'web page', 'web pages'],
    subagent: ['Running', 'Ran', 'subagent', 'subagents'],
    todo: ['Updating', 'Updated', 'task', 'tasks'],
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
      this.reasoningBlocks = new Map();
      this.liveReasoning = null; // block still being streamed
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
        user: (ev) => this.addUser(ev.text, ev.images),
        text: (ev) => this.text(ev),
        reasoning: (ev) => this.reasoning(ev),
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
      this.reasoningBlocks.clear();
      this.liveReasoning = null;
      this.group = null;
      this.questionCards.clear();
      this.lastAssistant = null;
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
      // Streaming re-renders replace the <pre>s, so the wrap choice is kept by
      // block position, per message only.
      if (!block.wrap) block.wrap = new Set();
      block.el.querySelectorAll('pre').forEach((pre, i) => {
        const bar = el('div', 'code-actions');
        const wrap = el('button', 'code-btn', 'Wrap lines');
        wrap.type = 'button';
        wrap.setAttribute('aria-pressed', 'false');
        const setWrap = (on) => {
          pre.classList.toggle('wrap', on);
          wrap.classList.toggle('on', on);
          wrap.setAttribute('aria-pressed', String(on));
          if (on) block.wrap.add(i); else block.wrap.delete(i);
        };
        wrap.addEventListener('click', () => setWrap(!pre.classList.contains('wrap')));
        const btn = el('button', 'code-btn', 'Copy code');
        btn.type = 'button';
        btn.addEventListener('click', () => {
          const code = pre.querySelector('code');
          window.api.copy(code ? code.innerText : pre.innerText);
          btn.textContent = 'Copied';
          setTimeout(() => { btn.textContent = 'Copy code'; }, 1200);
        });
        bar.append(wrap, btn);
        pre.appendChild(bar);
        if (block.wrap.has(i)) setWrap(true);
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

    addUser(text, images = []) {
      this.closeGroup();
      this.closeReasoning();
      const row = el('div', 'msg user');
      const bubble = el('div', 'bubble');
      if (images && images.length) {
        const pics = el('div', 'bubble-images');
        images.forEach((im, i) => {
          const img = el('img', 'bubble-image');
          img.src = `data:${im.mediaType};base64,${im.data}`;
          img.alt = `Image #${i + 1}`;
          img.title = img.alt;
          pics.appendChild(img);
        });
        bubble.appendChild(pics);
      }
      if (text) bubble.appendChild(el('div', 'bubble-text', text));
      row.appendChild(bubble);
      const actions = el('div', 'msg-actions');
      if (this.host.rewind) actions.appendChild(this.rewindAction(row, () => text));
      actions.appendChild(this.copyAction(() => text));
      row.appendChild(actions);
      this.append(row);
    }

    // "Rewind to here": the host restarts the conversation just before this message and
    // puts its text back in the composer. The row's place among the user messages
    // identifies it; the text lets the main process check it.
    rewindAction(row, source) {
      const btn = el('button', 'msg-rewind', 'Rewind');
      btn.type = 'button';
      btn.title = 'Rewind to here: edit and resend this message (files are not restored)';
      btn.addEventListener('click', () => {
        const index = [...this.ref.messages.querySelectorAll(':scope > .msg.user')].indexOf(row);
        if (index >= 0) this.host.rewind({ index, text: source() });
      });
      return btn;
    }

    // Hover action on a message; copies the markdown source, not the rendered text.
    copyAction(source) {
      const btn = el('button', 'msg-copy', 'Copy');
      btn.type = 'button';
      btn.title = 'Copy message';
      btn.addEventListener('click', () => {
        window.api.copy(source());
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      });
      return btn;
    }

    // "Fork from this response": the host opens a new tab with a copy of the
    // conversation up to here. The row's place among the assistant messages
    // identifies it; the text lets the main process check it.
    forkAction(row, source) {
      const btn = el('button', 'msg-fork', 'Fork');
      btn.type = 'button';
      btn.title = 'Fork from this response';
      btn.addEventListener('click', () => {
        const index = [...this.ref.messages.querySelectorAll(':scope > .msg.assistant')].indexOf(row);
        if (index >= 0) this.host.fork({ index, text: source() });
      });
      return btn;
    }

    addNote(text, kind = '') { this.append(el('div', 'note ' + kind, text)); }

    text(ev) {
      const sub = this.subScope(ev);
      if (sub === false) return;
      this.closeGroup(sub || this);
      if (!sub) this.closeReasoning();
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
        } else {
          const actions = el('div', 'msg-actions');
          if (!ev.plain && this.host.fork) {
            actions.appendChild(this.forkAction(row, () => b.text));
            if (this.lastAssistant) this.lastAssistant.classList.remove('last');
            row.classList.add('last');
            this.lastAssistant = row;
          }
          actions.appendChild(this.copyAction(() => b.text));
          row.appendChild(actions);
          this.append(row);
        }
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

    // ---- reasoning --------------------------------------------------------------
    // Collapsed <details>: "Reasoning" plus the latest line as a live preview
    // while it streams; opening shows everything. Like text, it ends a tool
    // group, so the order on screen is the order it happened in. The block is
    // only created once there is text: empty thinking leaves nothing behind.
    reasoning(ev) {
      const sub = this.subScope(ev);
      if (sub === false) return;
      const add = ev.delta != null ? ev.delta : ev.text || '';
      let b = this.reasoningBlocks.get(ev.key);
      if (!b) {
        if (!add.trim()) return;
        // A subagent's reasoning goes into its own row and never touches the
        // main agent's live block (which only the main agent's events close).
        this.closeGroup(sub || this);
        if (!sub) this.closeReasoning();
        const root = el('details', 'reasoning live');
        const head = el('summary');
        const preview = el('span', 'reasoning-preview');
        head.append(el('span', 'reasoning-label', 'Reasoning'), preview);
        const body = el('div', 'reasoning-body');
        root.append(head, body);
        if (sub) { root.classList.remove('live'); sub.card.children.appendChild(root); } else this.append(root);
        b = { root, preview, body, text: '' };
        this.reasoningBlocks.set(ev.key, b);
        if (!sub) this.liveReasoning = b;
      }
      if (ev.delta != null) b.text += ev.delta; else b.text = add;
      b.body.textContent = b.text;
      const lines = b.text.split('\n').map((l) => l.trim()).filter(Boolean);
      b.preview.textContent = lines[lines.length - 1] || '';
      if (this.nearBottom()) this.scrollToBottom();
    }

    closeReasoning() {
      if (!this.liveReasoning) return;
      this.liveReasoning.root.classList.remove('live');
      this.liveReasoning = null;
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
      if (!sub) this.closeReasoning();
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
      this.showDiffs(card, ev.diffs);
      this.updateGroup(group);
    }

    // Edits are shown open: the diff is what the user wants to see.
    showDiffs(card, diffs) {
      if (!diffs || !diffs.length || card.diffShown) return;
      card.diffShown = true;
      card.root.classList.add('has-diff');
      card.extra.appendChild(window.ChatDiff.render(diffs, (t) => window.api.copy(t)));
      card.root.open = true;
      card.group.root.open = true;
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
      this.showDiffs(card, ev.diffs);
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
    finishTools() { this.closeGroup(); this.closeReasoning(); }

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
