'use strict';

// New-tab picker: search box, a row of terminal profiles, the installed agents
// (each with a Chat / Terminal choice) and a footer. Opened by the + button,
// Ctrl+Shift+T and the tray. The agent list comes from the main process
// (src/catalog.js): the cached result is shown at once and replaced when the
// background detection finishes, so opening never waits.
//
// The header shows the folder the new tab will start in (default: the active
// tab's folder); clicking it opens a folder dialog and re-scopes the picker.
// `onPick` receives specs already carrying `cwd`.
//
// Conversations (src/history.js): `data-slot="recent"` holds the 5 newest
// conversations of the folder when the query is empty, and the matching ones
// ("Conversations") when it is not. They load per agent in the background and
// reload when the folder changes; the rest of the picker never waits for them.
// With a query the results are grouped: Open tabs, Agents & terminals,
// Conversations. `getTabs()` supplies the open tabs, `onActivateTab(id)`
// switches to one.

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

  function create({ root, anchor, onPick: pick, onOpenConfig, onClose, onFolder, getTabs, onActivateTab }) {
    const state = {
      open: false, agents: [], profiles: [], loading: false,
      query: '', row: 0, profileIdx: 0, sub: false, subIdx: 0,
      folder: '', defaultFolder: '',
      convos: {}, convoPending: 0,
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
      <button class="pk-footer" tabindex="-1">Open config file</button>`;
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
      if (changed && state.open) loadConvos();
      if (changed && onFolder) onFolder(p);
    }
    async function chooseFolder() {
      const p = await window.api.chooseFolder(state.folder);
      if (p) setFolder(p);
      if (state.open) input.focus();
    }
    folderBtn.addEventListener('click', chooseFolder);

    // ---- model ------------------------------------------------------------
    const match = (q, ...texts) => !q || texts.some((t) => String(t || '').toLowerCase().includes(q));
    const agentById = (id) => state.agents.find((a) => a.id === id) || { id, label: id };
    const RECENT_COUNT = 5;
    const FOUND_COUNT = 8;
    function visible() {
      const q = state.query.trim().toLowerCase();
      const all = Object.values(state.convos).flat().sort((a, b) => b.updatedAt - a.updatedAt);
      return {
        q,
        // Open tabs are offered by search only; Recent stands in for them otherwise.
        tabs: q && getTabs ? getTabs().filter((t) => match(q, t.label, t.fullLabel, t.profile, t.sessionTitle, t.dir)) : [],
        profiles: state.profiles.filter((p) => match(q, p.name)),
        agents: state.agents.filter((a) => match(q, a.label, a.shortLabel, a.id)),
        convos: (q ? all.filter((c) => match(q, c.title, c.firstMessage, agentById(c.agent).label)) : all).slice(0, q ? FOUND_COUNT : RECENT_COUNT),
      };
    }
    // Navigable rows in order: open tabs, the profile icons (one row), each agent,
    // conversations, the footer.
    function rows() {
      const v = visible();
      const r = [];
      v.tabs.forEach((t) => r.push({ kind: 'tab', tab: t }));
      if (v.profiles.length) r.push({ kind: 'profiles', items: v.profiles });
      v.agents.forEach((a) => r.push({ kind: 'agent', agent: a }));
      v.convos.forEach((c) => r.push({ kind: 'convo', convo: c }));
      r.push({ kind: 'footer' });
      return r;
    }
    const sessionSpec = (c) => ({ agent: c.agent, view: 'chat', sessionId: c.id, sessionTitle: c.title });

    function ago(ms) {
      const m = Math.max(0, Math.round((Date.now() - ms) / 60000));
      if (m < 1) return 'just now';
      if (m < 60) return `${m} min ago`;
      const h = Math.round(m / 60);
      if (h < 24) return `${h} h ago`;
      const d = Math.round(h / 24);
      if (d < 30) return `${d} d ago`;
      return new Date(ms).toLocaleDateString();
    }

    // One request per chat agent so a quick listing (Claude) is not held up by a
    // slow one (Antigravity starts a process). `seq` drops answers for a folder
    // the picker has since left.
    let loadSeq = 0;
    function loadConvos() {
      const seq = ++loadSeq;
      const folder = state.folder;
      const chatAgents = state.agents.filter((a) => a.chat);
      state.convos = {};
      state.convoPending = chatAgents.length;
      chatAgents.forEach((a) => {
        window.api.historyList(a.id, folder)
          .then((items) => { if (seq === loadSeq) state.convos[a.id] = items; })
          .catch(() => {})
          .finally(() => {
            if (seq !== loadSeq) return;
            state.convoPending--;
            if (state.open) render();
          });
      });
      if (state.open) render();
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
      const searching = !!v.q;
      let ri = 0;

      if (v.tabs.length) {
        const sec = el('div', 'pk-tabs');
        sec.appendChild(el('div', 'pk-head', 'Open tabs'));
        v.tabs.forEach((t) => {
          const myRow = ri++;
          const selected = state.row === myRow;
          const row = el('div', 'pk-row');
          row.setAttribute('role', 'option');
          row.dataset.row = myRow;
          row.dataset.tab = t.id;
          if (selected) row.classList.add('selected');
          row.setAttribute('aria-selected', selected ? 'true' : 'false');
          row.appendChild(t.kind === 'agent' ? logo(agentById(t.agent)) : el('span', 'pk-logo pk-letter', '>_'));
          const name = el('span', 'pk-name', t.label);
          if (t.sessionTitle) name.appendChild(el('span', 'pk-sub-title', ` · ${t.sessionTitle}`));
          row.appendChild(name);
          row.appendChild(el('span', 'pk-tag', t.kind === 'agent' && t.view === 'chat' ? 'Chat' : 'Terminal'));
          row.addEventListener('mouseenter', () => { if (state.row !== myRow) { state.row = myRow; state.sub = false; render(); } });
          row.addEventListener('click', () => onActivateTab(t.id));
          sec.appendChild(row);
        });
        body.appendChild(sec);
      }

      if (searching && (v.profiles.length || v.agents.length)) body.appendChild(el('div', 'pk-head', 'Agents & terminals'));

      if (v.profiles.length) {
        const sec = el('div', 'pk-profiles');
        if (!searching) sec.appendChild(el('div', 'pk-head', 'Terminal'));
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
      if (!searching) agentsSec.appendChild(el('div', 'pk-head', 'Agents'));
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
      // With a query, "No agents match." would sit under other groups that do match.
      const nothing = !v.tabs.length && !v.profiles.length && !v.agents.length && !v.convos.length && !state.convoPending;
      if (!searching || v.agents.length || nothing) body.appendChild(agentsSec);

      const recent = root.querySelector('[data-slot="recent"]');
      recent.replaceChildren();
      if (v.convos.length || state.convoPending || !searching) {
        recent.appendChild(el('div', 'pk-head pk-convo-head', searching ? 'Conversations' : 'Recent'));
        if (state.convoPending) {
          const sp = el('span', 'pk-spinner');
          sp.setAttribute('role', 'status');
          sp.setAttribute('aria-label', 'Loading conversations');
          recent.firstChild.appendChild(sp);
        }
        const heldBy = (c) => (getTabs ? getTabs().some((t) => t.kind === 'agent' && t.agent === c.agent && t.sessionId === c.id) : false);
        v.convos.forEach((c) => {
          const myRow = ri++;
          const selected = state.row === myRow;
          const row = el('div', 'pk-row pk-convo');
          row.setAttribute('role', 'option');
          row.dataset.row = myRow;
          row.dataset.session = c.id;
          if (selected) row.classList.add('selected');
          row.setAttribute('aria-selected', selected ? 'true' : 'false');
          row.title = [c.title, c.firstMessage && c.firstMessage !== c.title ? c.firstMessage : ''].filter(Boolean).join('\n');
          row.appendChild(logo(agentById(c.agent)));
          row.appendChild(el('span', 'pk-name', c.title || '(untitled)'));
          if (heldBy(c)) row.appendChild(el('span', 'pk-tag', 'Open'));
          row.appendChild(el('span', 'pk-time', ago(c.updatedAt)));
          row.addEventListener('mouseenter', () => { if (state.row !== myRow) { state.row = myRow; state.sub = false; render(); } });
          row.addEventListener('click', () => onPick(sessionSpec(c)));
          recent.appendChild(row);
        });
        if (!v.convos.length && !state.convoPending && !searching) {
          recent.appendChild(el('div', 'pk-empty', 'No conversations in this folder yet.'));
        }
      }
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
      else if (cur.kind === 'footer') onOpenConfig();
      else if (cur.kind === 'tab') onActivateTab(cur.tab.id);
      else if (cur.kind === 'convo') onPick(sessionSpec(cur.convo));
      else if (state.sub) {
        const s = subItems(cur.agent)[state.subIdx];
        if (s && s.enabled) onPick(specFor(cur.agent, s.id));
      } else onPick(specFor(cur.agent, cur.agent.chat ? 'chat' : 'terminal'));
    }

    input.addEventListener('input', () => {
      state.query = input.value;
      state.sub = false;
      const list = rows();
      // Prefer the first agent (as before conversations existed), else the first result of any group.
      let first = list.findIndex((r) => r.kind === 'agent');
      if (first < 0) first = list.findIndex((r) => r.kind !== 'footer');
      state.row = Math.max(0, first);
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
    footer.addEventListener('click', () => onOpenConfig());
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
      loadConvos();
      input.focus();
      const mine = state;
      window.api.pickerRefresh().then((d) => {
        mine.loading = false;
        const before = state.agents.map((a) => a.id).join();
        const chatBefore = state.agents.filter((a) => a.chat).map((a) => a.id).join();
        setData(d);
        // Detection may add an agent that has conversations to list.
        if (state.open && d.agents.filter((a) => a.chat).map((a) => a.id).join() !== chatBefore) loadConvos();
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
