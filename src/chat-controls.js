'use strict';

// The bar above the transcript: session dot, model, effort, permission mode and
// "+ New". It owns the model/mode lists the agent reported and what the user
// picked; the agent is only reached through window.api.chatControl.
// Exposed as window.ChatControls.

(() => {
  const { option } = window.ChatDom;

  class ChatControls {
    // refs: { status, model, effort, mode, new }
    // host: { tabId, note(text, kind), focusPrompt(), newChat() }
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.models = [];
      this.modes = [];
      this.mode = 'default';
      this.effortHasAuto = true;
      this.typedSetting = null;
      this.ready = false;
      this.busy = false;
      this.bind();
    }

    // ---- session dot ---------------------------------------------------------------
    paintDot() {
      this.ref.status.className = 'dot ' + (this.busy ? 'busy' : this.ready ? 'ready' : 'idle');
    }

    setBusy(on) { this.busy = on; this.paintDot(); }

    setReady(on) { this.ready = on; this.paintDot(); }

    setSessionTitle(t) { this.ref.status.title = t; }

    // ---- model, effort, mode -----------------------------------------------------------
    currentModel() { return this.models.find((m) => m.value === this.ref.model.value) || null; }

    fillEffort(selected) {
      const m = this.currentModel();
      const sel = this.ref.effort;
      const levels = (m && m.efforts) || [];
      const opts = levels.map((l) => option(l, `effort: ${l}`));
      if (this.effortHasAuto) opts.unshift(option('', 'effort: auto'));
      sel.replaceChildren(...opts);
      sel.value = levels.includes(selected) ? selected : (this.effortHasAuto ? '' : levels[0] || '');
      sel.hidden = !levels.length;
    }

    showMode(id) {
      this.mode = id;
      const m = this.modes.find((x) => x.id === id) || { label: id, hint: '' };
      const b = this.ref.mode;
      b.textContent = m.label;
      b.className = `mode-btn mode-${id}`;
      b.title = `${m.hint} (Shift+Tab for next mode)`;
      b.hidden = !this.modes.length;
    }

    syncModel(resolved) {
      if (!resolved || !this.models.length) return;
      const cur = this.currentModel();
      if (cur && cur.resolved === resolved) return;
      const m = this.models.find((x) => x.resolved === resolved && x.value !== 'default')
        || this.models.find((x) => x.resolved === resolved);
      if (!m) return;
      this.ref.model.value = m.value;
      this.ref.model.title = `Model: ${m.description || m.label}`;
      this.fillEffort(this.ref.effort.value);
    }

    applyMeta(meta) {
      this.models = meta.models || [];
      this.modes = (meta.modes || []);
      this.effortHasAuto = meta.effortHasAuto !== false;
      const sel = this.ref.model;
      const want = meta.model || (this.models[0] && this.models[0].value) || '';
      sel.replaceChildren(...this.models.map((m) => option(m.value, m.label)));
      if (want && !this.models.some((m) => m.value === want)) sel.appendChild(option(want, want));
      sel.value = want;
      sel.hidden = !sel.options.length;
      sel.title = `Model: ${(this.currentModel() || {}).description || want}`;
      this.fillEffort(meta.effort || '');
      this.showMode(meta.mode || 'default');
      this.setReady(true);
    }

    async control(action, value, what) {
      const r = await window.api.chatControl(this.host.tabId, action, value);
      // Without a running session the choice is saved for the next one.
      if (!r.ok && r.error) this.host.note(`Could not change ${what}: ${r.error}`, 'error');
      return r.ok;
    }

    cycleMode() {
      const m = this.currentModel();
      const list = this.modes.filter((x) => !x.hidden && (x.id !== 'auto' || !m || m.autoMode !== false));
      if (!list.length) return;
      const i = list.findIndex((x) => x.id === this.mode);
      const next = list[(i + 1) % list.length].id;
      this.showMode(next);
      this.control('mode', next, 'mode');
    }

    // `/model x` and `/effort x` typed by hand: mirror them in the bar once the
    // turn succeeds.
    noteTypedSetting(text) {
      const m = /^\/(model|effort)\s+(\S+)\s*$/i.exec(text);
      this.typedSetting = m ? { kind: m[1].toLowerCase(), value: m[2].toLowerCase() } : null;
    }

    applyTypedSetting(ok) {
      const t = this.typedSetting;
      this.typedSetting = null;
      if (!t || !ok) return;
      if (t.kind === 'model' && this.models.some((x) => x.value === t.value)) {
        this.ref.model.value = t.value;
        this.fillEffort(this.ref.effort.value);
      } else if (t.kind === 'effort') {
        const v = t.value === 'auto' ? '' : t.value;
        if ([...this.ref.effort.options].some((o) => o.value === v)) this.ref.effort.value = v;
      }
    }

    bind() {
      const r = this.ref;
      r.new.onclick = () => this.host.newChat();
      r.mode.addEventListener('click', () => { this.cycleMode(); this.host.focusPrompt(); });
      r.model.addEventListener('change', async () => {
        const m = this.currentModel();
        r.model.title = `Model: ${(m && m.description) || r.model.value}`;
        this.fillEffort(r.effort.value);
        await this.control('model', r.model.value, 'model');
        this.host.focusPrompt();
      });
      r.effort.addEventListener('change', async () => {
        await this.control('effort', r.effort.value, 'effort');
        this.host.focusPrompt();
      });
      r.model.hidden = true;
      r.effort.hidden = true;
      r.mode.hidden = true;
    }
  }

  window.ChatControls = ChatControls;
})();
