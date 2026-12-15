'use strict';

// New-tab picker: search box, a row of terminal profiles, the installed agents
// (each with a Chat / Terminal choice) and a footer. Opened by the + button,
// Ctrl+Shift+T and the tray. The agent list comes from the main process
// (src/catalog.js): the cached result is shown at once and replaced when the
// background detection finishes, so opening never waits.
//
// The header shows the folder the new tab will start in (default: the active
// tab's folder); clicking it opens a folder dialog and re-scopes the picker.
// `onPick` receives specs already carrying `cwd`. `data-slot="recent"` is left
// for the Recent / conversations section, which should reload on `onFolder`.

const Picker = (() => {
  const SVG = 'http://www.w3.org/2000/svg';

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  // Single-colour mark following the theme (currentColor); an agent without a
  // logo gets its initial in a rounded square.
  // `cls` lets the tab bar reuse it at another size.
  function logo(agent, cls = 'pk-logo') {
    if (agent.logo) {
      const svg = document.createElementNS(SVG, 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.setAttribute('class', cls);
      svg.setAttribute('aria-hidden', 'true');
      const path = document.createElementNS(SVG, 'path');
      path.setAttribute('d', agent.logo);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);
      return svg;
    }
    const s = el('span', `${cls} pk-letter`, (agent.shortLabel || agent.label || '?').charAt(0).toUpperCase());
    s.setAttribute('aria-hidden', 'true');
    return s;
  }

  const profileGlyph = (name) => {
    if (/power\s*shell|pwsh/i.test(name)) return 'PS';
    if (/^cmd|command prompt/i.test(name)) return '>_';
    return name.charAt(0).toUpperCase();
  };

  function create({ root, anchor, onPick: pick, onSettings, onClose, onFolder }) {
    const state = {
      open: false, agents: [], profiles: [], loading: false,
      query: '', row: 0, profileIdx: 0, sub: false, subIdx: 0,
      folder: '', defaultFolder: '',
    };
    const onPick = (spec) => pick({ ...spec, cwd: state.folder || undefined });

    root.innerHTML = `
      <div class="pk-slot" data-slot="header">
        <button class="pk-folder" type="button" aria-label="Folder for the new tab">
          <svg class="pk-folder-icon" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>
          <span class="pk-folder-name"></span>
        </button>
      </div>
      <input class="pk-search" type="text" spellcheck="false" autocomplete="off"
             placeholder="Search agents, tabs, conversations…" aria-label="Search">
      <div class="pk-body" role="listbox"></div>
      <div class="pk-slot" data-slot="recent"></div>
      <button class="pk-footer" tabindex="-1">Agent settings…</button>`;
    const input = root.querySelector('.pk-search');
    const body = root.querySelector('.pk-body');
    const footer = root.querySelector('.pk-footer');
    const folderBtn = root.querySelector('.pk-folder');

    // ---- folder -----------------------------------------------------------
    const baseName = (p) => p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p;
    function setFolder(p) {
      if (!p) return;
      const changed = p !== state.folder;
      state.folder = p;
      folderBtn.title = p;
      folderBtn.querySelector('.pk-folder-name').textContent = baseName(p);
      if (changed && onFolder) onFolder(p);
    }
    async function chooseFolder() {
      const p = await window.api.chooseFolder(state.folder);
      if (p) setFolder(p);
      if (state.open) input.focus();
    }
    folderBtn.addEventListener('click', chooseFolder);

    // ---- model ------------------------------------------------------------
    const match = (q, ...texts) => !q || texts.some((t) => String(t).toLowerCase().includes(q));
    function visible() {
      const q = state.query.trim().toLowerCase();
      return {
        profiles: state.profiles.filter((p) => match(q, p.name)),
        agents: state.agents.filter((a) => match(q, a.label, a.shortLabel, a.id)),
      };
    }
    // Navigable rows in order: the profile icons (one row), each agent, the footer.
    function rows() {
      const v = visible();
      const r = [];
      if (v.profiles.length) r.push({ kind: 'profiles', items: v.profiles });
      v.agents.forEach((a) => r.push({ kind: 'agent', agent: a }));
      r.push({ kind: 'footer' });
      return r;
    }
    const subItems = (a) => [
      { id: 'chat', label: 'Chat', enabled: a.chat, reason: a.chat ? '' : 'No chat yet' },
      { id: 'terminal', label: 'Terminal', enabled: true, reason: '' },
    ];
    const specFor = (a, view) => {
      if (view === 'chat') return { agent: a.id, view: 'chat' };
      return a.chat ? { agent: a.id, view: 'terminal' } : { terminalAgent: a.id };
    };

    // ---- render -----------------------------------------------------------
    function render() {
      const list = rows();
      state.row = Math.max(0, Math.min(state.row, list.length - 1));
      const cur = list[state.row];
      if (cur.kind === 'profiles') state.profileIdx = Math.max(0, Math.min(state.profileIdx, cur.items.length - 1));
      body.replaceChildren();
      const v = visible();
      let ri = 0;

      if (v.profiles.length) {
        const sec = el('div', 'pk-profiles');
        sec.appendChild(el('div', 'pk-head', 'Terminal'));
        const strip = el('div', 'pk-strip');
        const selected = cur.kind === 'profiles';
        const myRow = ri++;
        v.profiles.forEach((p, i) => {
          const b = el('button', 'pk-profile', profileGlyph(p.name));
          b.tabIndex = -1;
          b.title = p.name;
          b.dataset.profile = p.name;
          b.setAttribute('aria-label', `Terminal: ${p.name}`);
          if (selected && i === state.profileIdx) b.classList.add('selected');
          b.addEventListener('mouseenter', () => {
            if (state.row === myRow && state.profileIdx === i) return;
            state.row = myRow; state.profileIdx = i; state.sub = false; render();
          });
          b.addEventListener('click', () => onPick({ profile: p.name }));
          strip.appendChild(b);
        });
        sec.appendChild(strip);
        const cap = el('span', 'pk-caption', selected ? v.profiles[state.profileIdx].name : '');
        cap.dataset.caption = '';
        sec.appendChild(cap);
        body.appendChild(sec);
      }

      const agentsSec = el('div', 'pk-agents');
      agentsSec.appendChild(el('div', 'pk-head', 'Agents'));
      v.agents.forEach((a) => {
        const myRow = ri++;
        const selected = state.row === myRow;
        const open = selected && state.sub;
        const item = el('div', 'pk-agent');
        item.dataset.agent = a.id;
        const row = el('div', 'pk-row');
        row.setAttribute('role', 'option');
        row.dataset.row = myRow;
        if (selected && !open) row.classList.add('selected');
        row.setAttribute('aria-selected', selected ? 'true' : 'false');
        row.appendChild(logo(a));
        row.appendChild(el('span', 'pk-name', a.label));
        if (!a.chat) row.appendChild(el('span', 'pk-tag', 'Terminal'));
        const more = el('button', 'pk-more', '›');
        more.tabIndex = -1;
        more.title = 'Chat or Terminal';
        more.setAttribute('aria-label', `${a.label}: choose Chat or Terminal`);
        more.setAttribute('aria-expanded', open ? 'true' : 'false');
        row.appendChild(more);
        row.addEventListener('mouseenter', () => { if (state.row !== myRow || state.sub) { state.row = myRow; state.sub = false; render(); } });
        row.addEventListener('click', (e) => {
          if (e.target === more) {
            state.row = myRow;
            state.sub = !state.sub;
            state.subIdx = firstEnabled(a);
            render();
          } else onPick(specFor(a, a.chat ? 'chat' : 'terminal'));
        });
        item.appendChild(row);
        if (open) {
          const sub = el('div', 'pk-sub');
          sub.setAttribute('role', 'menu');
          subItems(a).forEach((s, i) => {
            const b = el('button', 'pk-subitem');
            b.tabIndex = -1;
            b.dataset.sub = s.id;
            b.setAttribute('role', 'menuitem');
            b.appendChild(el('span', 'pk-subname', s.label));
            if (s.reason) b.appendChild(el('span', 'pk-reason', s.reason));
            if (!s.enabled) { b.setAttribute('aria-disabled', 'true'); b.classList.add('disabled'); }
            if (i === state.subIdx) b.classList.add('selected');
            b.addEventListener('mouseenter', () => { if (s.enabled && state.subIdx !== i) { state.subIdx = i; render(); } });
            b.addEventListener('click', () => { if (s.enabled) onPick(specFor(a, s.id)); });
            sub.appendChild(b);
          });
          item.appendChild(sub);
        }
        agentsSec.appendChild(item);
      });
      if (!v.agents.length) {
        const q = state.query.trim();
        agentsSec.appendChild(el('div', 'pk-empty',
          state.loading && !state.agents.length ? 'Looking for installed agents…'
            : q ? 'No agents match.' : 'No agent CLIs found on PATH.'));
      }
      body.appendChild(agentsSec);
      footer.classList.toggle('selected', cur.kind === 'footer');
      footer.dataset.row = list.length - 1;
      scrollSelected();
    }

    const firstEnabled = (a) => subItems(a).findIndex((s) => s.enabled);
    function scrollSelected() {
      const s = root.querySelector('.selected');
      if (s && s.scrollIntoView) s.scrollIntoView({ block: 'nearest' });
    }

    // ---- actions ----------------------------------------------------------
    function activate() {
      const cur = rows()[state.row];
      if (cur.kind === 'profiles') onPick({ profile: cur.items[state.profileIdx].name });
      else if (cur.kind === 'footer') onSettings();
      else if (state.sub) {
        const s = subItems(cur.agent)[state.subIdx];
        if (s && s.enabled) onPick(specFor(cur.agent, s.id));
      } else onPick(specFor(cur.agent, cur.agent.chat ? 'chat' : 'terminal'));
    }

    input.addEventListener('input', () => {
      state.query = input.value;
      state.sub = false;
      const list = rows();
      state.row = Math.max(0, list.findIndex((r) => r.kind === 'agent'));
      if (list[state.row].kind !== 'agent') state.row = 0;
      render();
    });

    root.addEventListener('keydown', (e) => {
      const list = rows();
      const cur = list[state.row];
      const stop = () => { e.preventDefault(); e.stopPropagation(); };
      if (e.target === folderBtn && e.key !== 'Escape') return; // Enter / Space click the header
      if (e.key === 'Escape') { stop(); if (state.sub) { state.sub = false; render(); } else onClose(); }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        stop();
        const d = e.key === 'ArrowDown' ? 1 : -1;
        if (state.sub) {
          const items = subItems(cur.agent);
          for (let i = state.subIdx + d; i >= 0 && i < items.length; i += d) {
            if (items[i].enabled) { state.subIdx = i; break; }
          }
        } else {
          state.row = Math.max(0, Math.min(list.length - 1, state.row + d));
        }
        render();
      } else if (e.key === 'ArrowRight' && cur.kind === 'agent' && !state.sub) {
        stop(); state.sub = true; state.subIdx = firstEnabled(cur.agent); render();
      } else if (e.key === 'ArrowRight' && cur.kind === 'profiles') {
        stop(); state.profileIdx = Math.min(cur.items.length - 1, state.profileIdx + 1); render();
      } else if (e.key === 'ArrowLeft' && state.sub) {
        stop(); state.sub = false; render();
      } else if (e.key === 'ArrowLeft' && cur.kind === 'profiles') {
        stop(); state.profileIdx = Math.max(0, state.profileIdx - 1); render();
      } else if (e.key === 'Enter') { stop(); activate(); }
    });
    footer.addEventListener('click', () => onSettings());
    footer.addEventListener('mouseenter', () => {
      if (state.row === rows().length - 1) return;
      state.row = rows().length - 1; state.sub = false; render();
    });

    // ---- open / close -----------------------------------------------------
    function place() {
      const r = anchor.getBoundingClientRect();
      root.style.top = `${r.bottom + 2}px`;
    }

    function setData(d) {
      state.agents = d.agents;
      state.profiles = d.profiles;
      if (state.open) render();
    }

    // `folder`: where new tabs start; without it the active tab's folder is
    // used by the caller, and config.cwd / home when there is none.
    async function open(opts = {}) {
      if (state.open) return;
      state.open = true;
      state.query = '';
      input.value = '';
      state.sub = false;
      state.loading = true;
      root.hidden = false;
      place();
      // Show the cached list immediately, then swap in the fresh detection.
      const cached = await window.api.pickerCached();
      state.defaultFolder = cached.defaultFolder;
      setFolder(opts.folder || state.defaultFolder);
      setData(cached);
      state.row = Math.max(0, rows().findIndex((r) => r.kind === 'agent'));
      render();
      input.focus();
      const mine = state;
      window.api.pickerRefresh().then((d) => {
        mine.loading = false;
        const before = state.agents.map((a) => a.id).join();
        setData(d);
        if (state.open && d.agents.map((a) => a.id).join() !== before && !state.sub) {
          // keep the row on an agent after the list changed under the cursor
          if (rows()[state.row] && rows()[state.row].kind === 'footer') state.row = 0;
          render();
        }
      });
    }

    function close() {
      if (!state.open) return;
      state.open = false;
      root.hidden = true;
    }

    document.addEventListener('mousedown', (e) => {
      if (state.open && !root.contains(e.target) && !anchor.contains(e.target) && e.target.id !== 'tab-new') onClose();
    });

    return { open, close, isOpen: () => state.open, setFolder, folder: () => state.folder };
  }

  // `current` = the newest instance, so a test can drive setFolder() without the dialog.
  const api = { create: (o) => (api.current = create(o)), current: null, logo };
  return api;
})();
