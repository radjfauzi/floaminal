'use strict';

// The controls in the composer footer: permission mode, model, effort and the
// context meter. They own the model/mode lists the agent reported and what the
// user picked; the agent is only reached through window.api.chatControl.
// Exposed as window.ChatControls.

(() => {
  const { el, option } = window.ChatDom;

  // 16px line icons (currentColor) for the mode chip and menu, by mode id.
  const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
  const SHIELD = '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/>';
  const ICONS = {
    default: svg('<path d="M8 12V5.5a1.5 1.5 0 013 0V11m0-6.5a1.5 1.5 0 013 0V11m0-4.5a1.5 1.5 0 013 0V13m0-4a1.5 1.5 0 013 0v5c0 4-3 7-7 7h-1c-2.5 0-4-1-5.5-3L4 15.500a1.6 1.6 0 012.5-2L8 15"/>'),
    acceptEdits: svg('<path d="M14 3H7a2 2 0 00-2 2v14a2 2 0 002 2h10a2 2 0 002-2V8z"/><path d="M14 3v5h5M9 15.500l5.5-5.5 1.5 1.500L10.5 17H9z"/>'),
    plan: svg('<rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M9 11h6M9 15h4"/>'),
    auto: svg(SHIELD + '<path d="M9 12l2.2 2.200L15 10.5"/>'),
    bypassPermissions: svg(SHIELD + '<path d="M12 8.500v4M12 15.500v.1"/>'),
    other: svg('<circle cx="12" cy="12" r="8"/><path d="M12 8v4l2.5 1.5"/>'),
  };
  ICONS['accept-edits'] = ICONS.acceptEdits;
  const iconFor = (id) => ICONS[id] || ICONS.other;
  const CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 14l5-5 5 5"/></svg>';

  class ChatControls {
    // refs: { model, effort, mode, meter, 'meter-ring', 'meter-pct' }
    // host: { tabId, note(text, kind), focusPrompt() }
    constructor(refs, host) {
      this.ref = refs;
      this.host = host;
      this.models = [];
      this.modes = [];
      this.mode = 'default';
      this.effortHasAuto = true;
      this.typedSetting = null;
      this.bind();
    }

    // ---- context meter -----------------------------------------------------------------
    // Hidden until the agent reports a usage; the figure is an estimate from the
    // last response, not a live count.
    setUsage({ used, size }) {
      const m = this.ref.meter;
      if (!(size > 0) || !(used > 0)) { m.hidden = true; m.title = ''; return; }
      const frac = Math.min(1, used / size);
      const pct = Math.round(frac * 100);
      const k = (n) => `${Math.round(n / 1000)}k`;
      this.ref['meter-pct'].textContent = pct < 1 ? '<1%' : `${pct}%`;
      const ring = this.ref['meter-ring'];
      const c = 2 * Math.PI * 8;
      ring.style.strokeDasharray = `${c * frac} ${c}`;
      m.dataset.level = pct >= 95 ? 'full' : pct >= 80 ? 'high' : '';
      m.title = `Context ${k(used)} of ${k(size)} tokens, ${pct}% used · estimated from the last response`;
      m.hidden = false;
    }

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
      b.innerHTML = `${iconFor(id)}<span class="mode-label"></span>${CHEVRON}`;
      b.querySelector('.mode-label').textContent = m.label;
      b.className = `mode-btn mode-${id}`;
      b.title = `${m.hint} (click for all modes, Shift+Tab for next)`;
      b.hidden = !this.modes.length;
      if (this.menu) this.closeModeMenu(false);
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
    }

    async control(action, value, what) {
      const r = await window.api.chatControl(this.host.tabId, action, value);
      // Without a running session the choice is saved for the next one.
      if (!r.ok && r.error) this.host.note(`Could not change ${what}: ${r.error}`, 'error');
      return r.ok;
    }

    modeDisabled(x) {
      const m = this.currentModel();
      return x.id === 'auto' && !!m && m.autoMode === false
        ? `Not available for ${m.label || 'this model'}` : '';
    }

    // Shift+Tab: next mode. Modes marked `danger` (Full access) are only
    // reachable from the menu.
    cycleMode() {
      const list = this.modes.filter((x) => !x.hidden && !x.danger && !this.modeDisabled(x));
      if (!list.length) return;
      const i = list.findIndex((x) => x.id === this.mode);
      const next = list[(i + 1) % list.length].id;
      this.showMode(next);
      this.control('mode', next, 'mode');
    }

    // ---- mode menu ---------------------------------------------------------------------
    modeMenuOpen() { return !!this.menu; }

    openModeMenu() {
      if (this.menu || !this.modes.length) return;
      const menu = el('div', 'mode-menu');
      menu.setAttribute('role', 'menu');
      this.modes.filter((x) => !x.hidden).forEach((x) => {
        const why = this.modeDisabled(x);
        const it = el('button', `mode-item${x.danger ? ' danger' : ''}${x.id === this.mode ? ' current' : ''}`);
        it.type = 'button';
        it.dataset.id = x.id;
        it.setAttribute('role', 'menuitemradio');
        it.setAttribute('aria-checked', String(x.id === this.mode));
        it.innerHTML = `${iconFor(x.id)}<span class="mi-text"><span class="mi-label"></span><span class="mi-hint"></span></span><span class="mi-dot"></span>`;
        it.querySelector('.mi-label').textContent = x.label;
        const hint = it.querySelector('.mi-hint');
        hint.textContent = x.danger ? 'Never asks for approval' : '';
        hint.hidden = !x.danger;
        if (why) { it.setAttribute('aria-disabled', 'true'); it.title = why; }
        else it.title = x.hint || '';
        it.addEventListener('click', () => this.pickMode(x));
        menu.appendChild(it);
      });
      document.body.appendChild(menu);
      const r = this.ref.mode.getBoundingClientRect();
      menu.style.left = `${Math.max(4, Math.min(r.left, window.innerWidth - menu.offsetWidth - 4))}px`;
      menu.style.bottom = `${window.innerHeight - r.top + 4}px`;
      menu.addEventListener('keydown', (e) => this.modeMenuKey(e));
      this.menu = menu;
      this.ref.mode.setAttribute('aria-expanded', 'true');
      this.onOutside = (e) => {
        const t = e.target;
        if (t instanceof Node && (menu.contains(t) || this.ref.mode.contains(t))) return;
        this.closeModeMenu(t instanceof Node);
      };
      document.addEventListener('mousedown', this.onOutside, true);
      window.addEventListener('blur', this.onOutside);
      this.focusItem(menu.querySelector('.current') || this.items()[0]);
    }

    closeModeMenu(refocus = true) {
      if (!this.menu) return;
      this.menu.remove();
      this.menu = null;
      document.removeEventListener('mousedown', this.onOutside, true);
      window.removeEventListener('blur', this.onOutside);
      this.ref.mode.setAttribute('aria-expanded', 'false');
      if (refocus) this.host.focusPrompt();
    }

    items() { return this.menu ? [...this.menu.querySelectorAll('.mode-item:not([aria-disabled])')] : []; }
    focusItem(it) { if (it) it.focus(); }

    modeMenuKey(e) {
      const items = this.items();
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') this.focusItem(items[(i + 1) % items.length]);
      else if (e.key === 'ArrowUp') this.focusItem(items[(i - 1 + items.length) % items.length]);
      else if (e.key === 'Home') this.focusItem(items[0]);
      else if (e.key === 'End') this.focusItem(items[items.length - 1]);
      else if (e.key === 'Escape') this.closeModeMenu(true);
      else if (e.key === 'Tab') this.closeModeMenu(true);
      else if (e.key !== 'Enter' && e.key !== ' ') return;
      else return; // Enter/Space activate the focused button (click)
      e.preventDefault();
      e.stopPropagation(); // Esc must not also stop the agent
    }

    pickMode(x) {
      if (this.modeDisabled(x)) return;
      this.closeModeMenu(false);
      if (x.id !== this.mode) {
        this.showMode(x.id);
        this.control('mode', x.id, 'mode');
      }
      this.host.focusPrompt();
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
      r.mode.setAttribute('aria-haspopup', 'menu');
      r.mode.addEventListener('click', () => { if (this.menu) this.closeModeMenu(true); else this.openModeMenu(); });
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
      r.meter.hidden = true;
    }
  }

  window.ChatControls = ChatControls;
})();
