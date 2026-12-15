'use strict';

// Window shell: title bar, tab bar, and one view per tab (ChatView for agent
// tabs shown as chat, TermView for terminals). Processes live in the main
// process (src/tabs.js); this file only mounts views and routes events.

(async () => {
  const $ = (id) => document.getElementById(id);
  const cfg = await window.api.getConfig();
  TermView.setMonochrome(cfg.monochrome);
  Accent.apply(await window.api.getAccent());
  window.api.onAccent((hex) => Accent.apply(hex));
  ChatView.initFont(cfg);

  const init = await window.api.tabsInit();
  const viewsEl = $('views');
  const tabsEl = $('tabs');
  const entries = new Map(); // tab id -> { tab, view, btn }
  let order = [];
  let activeId = null;

  const viewKind = (tab) => (tab.kind === 'shell' ? 'terminal' : tab.view);
  const active = () => entries.get(activeId) || null;

  // ---- views ------------------------------------------------------------------
  function mount(entry) {
    const { tab } = entry;
    if (viewKind(tab) === 'chat') {
      entry.view = new ChatView(tab, viewsEl, { cfg, command: tab.agent === 'antigravity' ? 'agy acp' : 'claude', onFork: openForked });
      entry.view.start();
    } else {
      entry.view = new TermView(tab, viewsEl, { cfg });
    }
  }

  // A fork arrives as a ready tab from main; show it like a newly opened one.
  function openForked(tab) {
    if (!entries.has(tab.id)) addEntry(tab);
    activate(tab.id);
  }

  function unmount(entry) {
    if (entry.view) entry.view.dispose();
    entry.view = null;
  }

  function focusCurrent() {
    const e = active();
    if (e && e.view) e.view.focus();
  }

  function activate(id) {
    const entry = entries.get(id);
    if (!entry) return;
    activeId = id;
    entries.forEach((e) => {
      if (e.view) e.view.el.hidden = e !== entry;
      e.btn.classList.toggle('active', e === entry);
      e.btn.setAttribute('aria-selected', e === entry ? 'true' : 'false');
    });
    if (!entry.view) mount(entry);
    entry.view.el.hidden = false;
    if (entry.view instanceof TermView && !entry.view.started) entry.view.start();
    entry.btn.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    updateSwitch();
    window.api.activateTab(id);
    requestAnimationFrame(focusCurrent);
    $('no-tabs').hidden = true;
  }

  // Same conversation, other view: main stops one process, the new view starts
  // the other on the same session id.
  async function setView(id, view) {
    const entry = entries.get(id);
    if (!entry || entry.tab.kind !== 'agent' || entry.tab.view === view || entry.switching) return;
    entry.switching = true;
    try {
      const tab = await window.api.setTabView(id, view);
      if (tab.blocked) {
        if (entry.view && entry.view.transcript) entry.view.transcript.addNote(tab.blocked);
        return;
      }
      unmount(entry);
      entry.tab = tab;
      renderTabButton(entry);
      if (activeId === id) activate(id); else mount(entry);
    } finally {
      entry.switching = false;
    }
  }

  const toggleView = () => {
    const e = active();
    if (e && e.tab.kind === 'agent') setView(e.tab.id, e.tab.view === 'chat' ? 'terminal' : 'chat');
  };

  // New conversation: a mounted chat resets itself; an agent tab that is not shown
  // as chat has nothing to reset, so the action is not offered there.
  const canNewChat = (e) => !!e && e.tab.kind === 'agent' && viewKind(e.tab) === 'chat';
  function newConversation(id) {
    const e = entries.get(id);
    if (!canNewChat(e)) return;
    if (activeId !== id) activate(id);
    if (e.view instanceof ChatView) e.view.newChat();
  }

  function updateSwitch() {
    const e = active();
    const sw = $('view-switch');
    sw.hidden = !e || e.tab.kind !== 'agent';
    $('btn-new-chat').hidden = !canNewChat(e);
    if (!e) return;
    $('view-chat').classList.toggle('active', viewKind(e.tab) === 'chat');
    $('view-term').classList.toggle('active', viewKind(e.tab) === 'terminal');
  }

  // ---- tab bar ------------------------------------------------------------------
  // Agent tabs show the catalog logo (the picker's own helper); shells a terminal
  // glyph. A terminal-view agent tab carries a small terminal badge on the logo.
  const GLYPH = '<path d="M5 7l5 5-5 5M12 18h7" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>';
  function renderTabIcon(icon, tab, isChat) {
    icon.replaceChildren();
    if (tab.kind === 'agent') {
      icon.appendChild(Picker.logo({ logo: tab.logo, shortLabel: tab.fullLabel }, 'tab-logo'));
    } else {
      icon.insertAdjacentHTML('beforeend', `<svg class="tab-logo" viewBox="0 0 24 24" aria-hidden="true">${GLYPH}</svg>`);
    }
    if (tab.kind === 'agent' && !isChat) {
      icon.insertAdjacentHTML('beforeend', `<svg class="tab-badge" viewBox="0 0 24 24" aria-hidden="true">${GLYPH}</svg>`);
    }
    icon.classList.toggle('term', tab.kind === 'agent' && !isChat);
  }

  function renderTabButton(entry) {
    const { tab, btn } = entry;
    const isChat = viewKind(tab) === 'chat';
    renderTabIcon(btn.querySelector('.tab-icon'), tab, isChat);
    btn.querySelector('.tab-label').textContent = tab.label;
    const where = tab.kind === 'agent' ? (isChat ? 'chat' : 'terminal') : 'terminal';
    btn.title = [tab.fullLabel + ` (${where})`, tab.dir, tab.sessionTitle].filter(Boolean).join('\n');
    btn.classList.toggle('agent', tab.kind === 'agent');
  }

  function addEntry(tab, index = order.length) {
    const btn = document.createElement('div');
    btn.className = 'tab';
    btn.setAttribute('role', 'tab');
    btn.innerHTML = '<span class="tab-icon"></span><span class="tab-label"></span><button class="tab-close" title="Close tab (Ctrl+Shift+W)">×</button>';
    const entry = { tab, view: null, btn };
    entries.set(tab.id, entry);
    order.splice(index, 0, tab.id);
    btn.addEventListener('mousedown', (e) => {
      if (e.button === 1) { e.preventDefault(); closeTab(tab.id); }
    });
    btn.addEventListener('click', (e) => {
      if (e.target.classList.contains('tab-close')) closeTab(tab.id);
      else activate(tab.id);
    });
    btn.addEventListener('contextmenu', (e) => { e.preventDefault(); showTabMenu(tab.id, e.clientX, e.clientY); });
    btn.addEventListener('dblclick', (e) => {
      if (!e.target.classList.contains('tab-close') && entry.tab.kind === 'agent') toggleView();
    });
    tabsEl.insertBefore(btn, tabsEl.children[index] || null);
    renderTabButton(entry);
    return entry;
  }

  // Right-click menu of a tab: kept to the three things a tab needs.
  const tabMenu = $('tab-menu');
  function hideTabMenu() {
    if (tabMenu.hidden) return;
    tabMenu.hidden = true;
    focusCurrent();
  }
  function showTabMenu(id, x, y) {
    const e = entries.get(id);
    if (!e) return;
    const items = [];
    if (canNewChat(e)) items.push(['New conversation', 'Ctrl+N', () => newConversation(id)]);
    if (e.tab.kind === 'agent') {
      items.push([viewKind(e.tab) === 'chat' ? 'Switch to terminal' : 'Switch to chat', 'Ctrl+`', () => setView(id, viewKind(e.tab) === 'chat' ? 'terminal' : 'chat')]);
    }
    items.push(['Close', 'Ctrl+Shift+W', () => closeTab(id)]);
    tabMenu.replaceChildren(...items.map(([label, keys, run]) => {
      const b = document.createElement('button');
      b.setAttribute('role', 'menuitem');
      b.innerHTML = '<span></span><kbd></kbd>';
      b.firstChild.textContent = label;
      b.lastChild.textContent = keys;
      b.onclick = () => { hideTabMenu(); run(); };
      return b;
    }));
    tabMenu.hidden = false;
    tabMenu.style.left = `${Math.max(0, Math.min(x, window.innerWidth - tabMenu.offsetWidth - 4))}px`;
    tabMenu.style.top = `${Math.min(y, window.innerHeight - tabMenu.offsetHeight - 4)}px`;
    tabMenu.firstChild.focus();
  }
  document.addEventListener('mousedown', (e) => { if (!tabMenu.contains(e.target)) hideTabMenu(); }, true);
  window.addEventListener('blur', () => { tabMenu.hidden = true; });
  tabMenu.addEventListener('keydown', (e) => {
    const btns = [...tabMenu.children];
    const i = btns.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); hideTabMenu(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length].focus();
    }
  });

  function closeTab(id) {
    const entry = entries.get(id);
    if (!entry) return;
    const i = order.indexOf(id);
    window.api.closeTab(id);
    unmount(entry);
    ChatQueue.forget(id);
    entry.btn.remove();
    entries.delete(id);
    order.splice(i, 1);
    if (activeId === id) {
      activeId = null;
      const next = order[i] || order[i - 1];
      if (next) activate(next);
      else { updateSwitch(); $('no-tabs').hidden = false; }
    }
  }

  async function newTab(spec) {
    hidePicker();
    const tab = await window.api.newTab(spec);
    if (!tab) return;
    if (!entries.has(tab.id)) addEntry(tab);
    activate(tab.id);
  }

  function cycleTab(step) {
    if (!order.length) return;
    const i = order.indexOf(activeId);
    activate(order[(i + step + order.length) % order.length]);
  }

  // ---- new-tab picker -----------------------------------------------------------
  const picker = Picker.create({
    root: $('picker'),
    anchor: $('tabbar'),
    onPick: (spec) => newTab(spec),
    // Open tabs for the search results; picking one just activates it.
    getTabs: () => order.map((id) => entries.get(id).tab),
    onActivateTab: (id) => { hidePicker(); activate(id); },
    onOpenConfig: () => { hidePicker(); window.api.openConfig(); },
    onClose: () => hidePicker(),
  });
  // New tabs start in the active tab's folder (tab.dir already falls back to config.cwd).
  const showPicker = () => picker.open({ folder: active() ? active().tab.dir : undefined });
  function hidePicker() {
    if (!picker.isOpen()) return;
    picker.close();
    focusCurrent();
  }
  $('tab-new').addEventListener('click', () => (picker.isOpen() ? hidePicker() : showPicker()));
  window.api.onOpenPicker(showPicker);
  // Explorer / command-line folder: open the picker there (or re-scope it if already open).
  const showPickerIn = (folder) => {
    if (picker.isOpen()) picker.setFolder(folder);
    else picker.open({ folder });
  };
  window.api.onOpenPickerIn(showPickerIn);

  // ---- events from main ----------------------------------------------------------
  window.api.onPtyData((tabId, data) => {
    const e = entries.get(tabId);
    if (e && e.view instanceof TermView) e.view.data(data);
  });
  window.api.onPtyExit((tabId, code) => {
    const e = entries.get(tabId);
    if (e && e.view instanceof TermView) e.view.exited(code);
  });
  window.api.onPtyRestart((tabId) => {
    const e = entries.get(tabId);
    if (e && e.view instanceof TermView) { e.view.applyTheme(); e.view.restart(); }
  });
  window.api.onTerminalTheme(({ monochrome }) => {
    TermView.setMonochrome(monochrome);
    entries.forEach((e) => { if (e.view instanceof TermView) e.view.applyTheme(); });
  });
  window.api.onChatEvent((tabId, ev) => {
    const e = entries.get(tabId);
    if (e && e.view instanceof ChatView) e.view.handle(ev);
  });
  window.api.onTabAdded((tab) => {
    addEntry(tab);
    activate(tab.id);
  });
  window.api.onTabChanged((tab) => {
    const e = entries.get(tab.id);
    if (!e) return;
    e.tab = { ...e.tab, ...tab };
    if (e.view) e.view.tab = e.tab;
    renderTabButton(e);
  });
  window.api.onToggleView(toggleView);

  // ---- help overlay -----------------------------------------------------------------
  const help = $('help');
  const toggleHelp = (show = help.hidden) => {
    help.hidden = !show;
    if (!show) focusCurrent();
  };
  $('btn-help').onclick = () => toggleHelp();
  $('help-close').onclick = () => toggleHelp(false);
  help.addEventListener('click', (e) => { if (e.target === help) toggleHelp(false); });
  window.api.onShowHelp(() => toggleHelp(true));

  // ---- keys ---------------------------------------------------------------------------
  // Window-wide keys. Terminals pass these through (TermView.key asks isAppKey)
  // so they reach the document listener below.
  window.isAppKey = (e) => {
    const k = e.key;
    if (k === 'F1' || (k === 'Escape' && !help.hidden)) return true;
    if (!e.ctrlKey) return false;
    if (k === '`' || k === 'Tab') return true;
    if (e.shiftKey && (k === 'ArrowUp' || k === 'ArrowDown')) return true;
    if (e.shiftKey && /^[tw]$/i.test(k)) return true;
    if (!e.shiftKey && !e.altKey && /^[1-9]$/.test(k)) return true;
    return false;
  };

  document.addEventListener('keydown', (e) => {
    const key = e.key.toLowerCase();
    const cur = active();
    const chat = cur && cur.view instanceof ChatView ? cur.view : null;
    if (e.key === 'F1') { e.preventDefault(); toggleHelp(); }
    else if (e.key === 'Escape' && !help.hidden) { e.preventDefault(); toggleHelp(false); }
    else if (e.key === 'Escape' && !tabMenu.hidden) { e.preventDefault(); hideTabMenu(); }
    else if (e.ctrlKey && e.key === '`') { e.preventDefault(); toggleView(); }
    else if (e.ctrlKey && e.shiftKey && e.key === 'ArrowUp') { e.preventDefault(); window.api.opacity(0.05); }
    else if (e.ctrlKey && e.shiftKey && e.key === 'ArrowDown') { e.preventDefault(); window.api.opacity(-0.05); }
    else if (e.ctrlKey && e.shiftKey && key === 't') { e.preventDefault(); picker.isOpen() ? hidePicker() : showPicker(); }
    else if (e.ctrlKey && e.shiftKey && key === 'w') { e.preventDefault(); if (activeId) closeTab(activeId); }
    else if (e.ctrlKey && e.key === 'Tab') { e.preventDefault(); cycleTab(e.shiftKey ? -1 : 1); }
    else if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      e.preventDefault();
      const id = order[Math.min(order.length, Number(e.key)) - 1];
      if (id) activate(id);
    }
    else if (!chat || picker.isOpen()) { /* terminal keys are handled by xterm; the picker owns its keys */ }
    else if (e.key === 'Escape' && chat.findOpen()) { e.preventDefault(); chat.closeFind(); }
    else if (e.key === 'Escape' && chat.menuOpen()) { e.preventDefault(); chat.closeMenu(); }
    else if (e.key === 'Escape' && chat.cardFocused()) { e.preventDefault(); chat.focusPrompt(); }
    else if (e.ctrlKey && !e.shiftKey && key === 'f') { e.preventDefault(); chat.openFind(); }
    else if (e.key === 'Escape' && chat.busy) { e.preventDefault(); chat.stop(); }
    else if (e.ctrlKey && key === 'n') { e.preventDefault(); newConversation(activeId); }
    else if (e.ctrlKey && (key === '=' || key === '+')) { e.preventDefault(); ChatView.fontBigger(); }
    else if (e.ctrlKey && key === '-') { e.preventDefault(); ChatView.fontSmaller(); }
    else if (e.ctrlKey && key === '0') { e.preventDefault(); ChatView.fontReset(); }
  });

  window.api.onFocus(focusCurrent);

  // ---- title bar ------------------------------------------------------------------------
  $('btn-op-up').onclick = () => window.api.opacity(0.05);
  $('btn-op-down').onclick = () => window.api.opacity(-0.05);
  $('btn-new-chat').onclick = () => newConversation(activeId);
  $('btn-hide').onclick = () => window.api.hide();
  $('btn-quit').onclick = () => window.api.quit();
  $('btn-capture').onclick = () => window.api.toggleCapture();
  $('btn-top').onclick = () => window.api.toggleTop();
  $('view-chat').onclick = () => { const e = active(); if (e) setView(e.tab.id, 'chat'); };
  $('view-term').onclick = () => { const e = active(); if (e) setView(e.tab.id, 'terminal'); };

  // Title-bar capture state: eye-off = hidden from share (OK), eye = VISIBLE (warning colour).
  const svg = (body) => `<svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  const EYE = svg('<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>');
  const EYE_OFF = svg('<path d="M2 12s3.6-7 10-7c2 0 3.8.7 5.3 1.7M22 12s-3.6 7-10 7c-2 0-3.8-.7-5.3-1.7M9.9 9.9a3 3 0 004.2 4.2M3 3l18 18"/>');
  window.api.onState((s) => {
    $('opacity').textContent = `${Math.round(s.opacity * 100)}%`;
    const cap = $('btn-capture');
    cap.innerHTML = s.hideFromCapture ? EYE_OFF : EYE;
    cap.setAttribute('aria-label', s.hideFromCapture ? 'Hidden from screen share' : 'Visible in screen share');
    cap.title = s.hideFromCapture
      ? 'Hidden from screen share (click to make visible)'
      : 'VISIBLE in screen share (click to hide)';
    cap.className = 'badge ' + (s.hideFromCapture ? 'on' : 'off-state');
    $('btn-top').classList.toggle('off', !s.alwaysOnTop);
    const pretty = s.shortcut.replace(/CommandOrControl|CmdOrCtrl/g, 'Ctrl');
    $('btn-hide').title = `Hide (${pretty} brings it back)`;
    $('help-shortcut').textContent = pretty;
  });
  window.api.requestState();

  document.querySelectorAll('#titlebar button').forEach((b) =>
    b.addEventListener('mouseup', () => setTimeout(focusCurrent, 0)));

  // ---- start ------------------------------------------------------------------------------
  const empty = document.createElement('div');
  empty.id = 'no-tabs';
  empty.innerHTML = '<div class="empty-mark">▸</div><div>No tabs open.</div><div class="muted-text">Press <kbd>Ctrl+Shift+T</kbd> or ＋ to open one.</div>';
  empty.hidden = true;
  viewsEl.appendChild(empty);

  init.tabs.forEach((t) => addEntry(t));
  if (init.active && entries.has(init.active)) activate(init.active);
  else if (order.length) activate(order[0]);
  else { updateSwitch(); empty.hidden = false; }

  // Saved tabs are restored; a folder queued at startup opens the picker now.
  const queued = await window.api.pickerReady();
  if (queued) showPickerIn(queued);
})();
