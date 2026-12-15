'use strict';

// Chat view for one agent tab. It draws the generic chat events produced by the
// agent adapters (see src/agents/index.js), so it works the same for every agent.
// This file only wires the three parts together and routes events to them:
//   ChatTranscript  (chat-transcript.js)  the scrolling messages and cards
//   ChatComposer    (chat-composer.js)    the message box, "/" menu and its keys
//   ChatNav         (chat-nav.js)         find in chat, jump to latest
//   ChatControls    (chat-controls.js)    mode, model, effort, context meter (composer footer)
// Exposed as window.ChatView.

(() => {
  let baseFont = 13;
  const root = document.documentElement;
  const setFont = (px) => root.style.setProperty('--chat-font', `${Math.min(28, Math.max(9, px))}px`);
  const getFont = () => parseInt(getComputedStyle(root).getPropertyValue('--chat-font'), 10) || baseFont;

  class ChatView {
    // tab: { id, agent, fullLabel }, parent: element, cfg: { cwd }, command: CLI name
    constructor(tab, parent, { cfg, command, onFork }) {
      this.tab = tab;
      const frag = document.getElementById('chat-template').content.cloneNode(true);
      this.el = frag.querySelector('.chat');
      const ref = {};
      this.el.querySelectorAll('[data-ref]').forEach((n) => { ref[n.dataset.ref] = n; });
      parent.appendChild(this.el);

      ref['empty-title'].textContent = `Ask ${tab.fullLabel} anything.`;
      ref['empty-cmd'].textContent = command;
      ref.cwd.textContent = tab.dir || cfg.cwd || '~';

      this.busy = false;
      this.stopping = false;

      this.transcript = new ChatTranscript(ref, {
        tabId: tab.id,
        answered: () => this.composer.focus(),
        fork: (info) => this.fork(info),
      });
      // Antigravity can only fork the whole conversation: the action stays on the latest response.
      this.el.dataset.forkAt = tab.forkAt || '';
      this.onFork = onFork;
      this.nav = new ChatNav(this.el, ref.messages, this.transcript);
      this.composer = new ChatComposer(ref, {
        submit: (text) => this.send(text),
        stop: () => this.stop(),
        cycleMode: () => this.controls.cycleMode(),
      });
      this.controls = new ChatControls(ref, {
        tabId: tab.id,
        note: (text, kind) => this.transcript.addNote(text, kind),
        focusPrompt: () => this.composer.focus(),
      });
      // Short enough for one line at the minimum width; a wrapped placeholder adds a scrollbar.
      this.composer.setPlaceholder(`Message ${tab.fullLabel}…`);
      ref.prompt.title = 'Enter to send, Shift+Enter for a new line';
    }

    // ---- lifecycle -----------------------------------------------------------
    start() { window.api.chatStart(this.tab.id); }

    dispose() {
      this.el.remove();
    }

    focus() {
      const allow = this.transcript.pendingPrimary();
      if (allow) allow.focus(); else this.composer.focus();
    }

    setBusy(on) {
      this.busy = on;
      this.el.classList.toggle('busy', on);
      this.transcript.setWorking(on);
      this.composer.setBusy(on);
      if (!on) this.stopping = false;
    }

    // ---- events from the agent --------------------------------------------------
    handle(ev) {
      if (this.transcript.render(ev)) return;
      switch (ev.type) {
        case 'meta':
          this.controls.applyMeta(ev);
          if (ev.commands && ev.commands.length) this.composer.setCommands(ev.commands);
          break;
        case 'history': this.transcript.replay(ev.events || []); break;
        case 'status': if (this.busy) this.transcript.setWorkingText(ev.text); break;
        case 'usage': this.controls.setUsage(ev); break;
        case 'mode': this.controls.showMode(ev.mode); break;
        case 'model_resolved': this.controls.syncModel(ev.resolved); break;
        case 'commands': this.composer.setCommands(ev.commands); break;
        case 'term_only': this.composer.setTermOnly(ev.names); break;
        case 'turn_end':
          this.transcript.closePermissions();
          this.transcript.finishTools();
          this.controls.applyTypedSetting(!ev.error && !this.stopping && !ev.stopped);
          if (this.stopping || ev.stopped) this.transcript.addNote('Stopped.');
          else if (ev.error) this.transcript.addNote(ev.error, 'error');
          this.setBusy(false);
          break;
        case 'exit': this.exited(ev); break;
        default: break;
      }
    }

    exited({ code, error, stderr }) {
      this.transcript.closePermissions();
      const wasBusy = this.busy;
      this.setBusy(false);
      if (error) this.transcript.addNote(error, 'error');
      else if (wasBusy || code) {
        const tail = stderr ? `\n${stderr.split('\n').slice(-4).join('\n')}` : '';
        this.transcript.addNote(`${this.tab.fullLabel} exited (code ${code}). Your next message continues the conversation.${tail}`, 'error');
      }
    }

    openFind() { this.nav.openFind(); }
    findOpen() { return this.nav.isFindOpen(); }
    closeFind() { this.nav.closeFind(); }

    // ---- user actions ---------------------------------------------------------------
    send(text) {
      const allow = this.transcript.pendingPrimary();
      if (!text && allow) { allow.click(); return; }
      if (!text || this.busy || this.forking) return;
      this.transcript.addUser(text);
      this.transcript.scrollToBottom();
      this.controls.noteTypedSetting(text);
      this.composer.clear();
      this.setBusy(true);
      window.api.chatSend(this.tab.id, text);
    }

    stop() {
      if (!this.busy) return;
      this.stopping = true;
      this.transcript.closePermissions();
      this.transcript.setWorkingText('Stopping…');
      window.api.chatInterrupt(this.tab.id);
    }

    async fork(info) {
      if (this.busy || this.forking) return;
      this.forking = true;
      try {
        const r = await window.api.forkTab(this.tab.id, info);
        if (r.error) this.transcript.addNote(`Could not fork: ${r.error}`, 'error');
        else if (this.onFork) this.onFork(r.tab);
      } catch (err) {
        this.transcript.addNote(`Could not fork: ${err.message}`, 'error');
      } finally {
        this.forking = false;
      }
    }

    newChat() {
      this.transcript.closePermissions();
      window.api.newConversation(this.tab.id);
      this.transcript.clear();
      this.controls.setUsage({});
      this.setBusy(false);
      this.start();
      this.composer.focus();
    }
  }

  ChatView.initFont = (cfg) => {
    baseFont = Math.max(11, Math.round((cfg.fontSize || 14) * 0.93));
    setFont(baseFont);
  };
  ChatView.fontBigger = () => setFont(getFont() + 1);
  ChatView.fontSmaller = () => setFont(getFont() - 1);
  ChatView.fontReset = () => setFont(baseFont);

  window.ChatView = ChatView;
})();
