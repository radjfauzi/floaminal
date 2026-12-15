'use strict';

// Tabs: each tab is one conversation (agent tab) or one plain shell (shell tab).
//
// An agent tab shows its conversation either as a chat (headless agent process)
// or as a terminal (the agent's interactive CLI in a PTY). Switching view stops
// one process and starts the other on the same session id, so the conversation
// carries on; only one process holds a session at a time.
//
// Tabs persist in <userData>/tabs.json and are reopened on the next start,
// agent tabs continuing their conversation.

const { ipcMain } = require('electron');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const pty = require('@lydell/node-pty');
const agents = require('./agents');
const { CATALOG } = require('./catalog');
const { createHistory } = require('./history');

const SESSION_ENV = [
  'CLAUDECODE', 'CLAUDE_PID', 'CLAUDE_AGENT_SDK_VERSION',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_CHILD_NOTES_DIR',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS', 'CLAUDE_CODE_ARTIFACT',
];

function createTabs({ app, getConfig, saveConfig, send, catalog, onMeta }) {
  const TABS_PATH = path.join(app.getPath('userData'), 'tabs.json');
  const runtimes = new Map(); // tab id -> { pty, chat, termStartedAt, detectSince }
  let tabs = [];
  let active = null;
  const history = createHistory({ getConfig: () => getConfig(), env: () => shellEnv() });

  const config = () => getConfig();
  const rt = (id) => {
    if (!runtimes.has(id)) runtimes.set(id, { pty: null, chat: null, termStartedAt: 0, detectSince: 0 });
    return runtimes.get(id);
  };
  const find = (id) => tabs.find((t) => t.id === id) || null;
  // A tab opened on a folder (Explorer "Open in Floating Terminal", or a folder
  // passed on the command line) keeps that folder; other tabs use config.cwd.
  const isDir = (p) => { try { return !!p && fs.statSync(p).isDirectory(); } catch { return false; } };
  const defaultCwd = () => (isDir(config().cwd) ? config().cwd : os.homedir());
  const cwdOf = (t) => (t && isDir(t.cwd) ? t.cwd : defaultCwd());
  const sameDir = (a, b) => path.resolve(a).replace(/[\\/]+$/, '').toLowerCase() === path.resolve(b).replace(/[\\/]+$/, '').toLowerCase();

  function profiles() {
    const list = Array.isArray(config().terminalProfiles) && config().terminalProfiles.length
      ? config().terminalProfiles
      : [{ name: 'PowerShell', command: '' }];
    return list.filter((p) => p && p.name);
  }

  // ---- persistence -----------------------------------------------------------
  function save() {
    try {
      const data = {
        active,
        tabs: tabs.map(({ id, kind, agent, profile, command, view, sessionId, mode, sessionTitle, cwd, fork, rewind, forked }) =>
          ({ id, kind, agent, profile, command, view, sessionId, mode, sessionTitle, cwd, fork, rewind, forked })),
      };
      fs.writeFileSync(TABS_PATH, JSON.stringify(data, null, 2));
    } catch (err) {
      console.error('Failed to save tabs:', err);
    }
  }

  function load() {
    try {
      const data = JSON.parse(fs.readFileSync(TABS_PATH, 'utf8'));
      tabs = (data.tabs || []).filter((t) => (t.kind === 'agent' && agents.get(t.agent)) || t.kind === 'shell');
      active = data.active;
    } catch { tabs = []; }
    if (!tabs.length) {
      const startup = Array.isArray(config().startupTabs) && config().startupTabs.length
        ? config().startupTabs
        : [{ agent: 'claude', view: config().view === 'terminal' ? 'terminal' : 'chat' }];
      startup.forEach((spec) => tabs.push(makeTab(spec)));
    }
    if (!find(active)) active = tabs[0] && tabs[0].id;
    save();
  }

  const isSessionId = (v) => typeof v === 'string' && /^[\w.-]{4,100}$/.test(v);

  function makeTab(spec) {
    const id = crypto.randomUUID();
    const cwd = spec.cwd && isDir(spec.cwd) ? path.resolve(spec.cwd) : undefined;
    if (spec.profile || spec.kind === 'shell') {
      const profile = spec.profile || profiles()[0].name;
      // `command` is set for a Terminal-only agent from the picker: a shell tab
      // that runs the agent's command (no session continuity).
      return { id, kind: 'shell', profile, command: spec.command || undefined, view: 'terminal', cwd };
    }
    const agent = agents.get(spec.agent) || agents.get('claude');
    return {
      id,
      kind: 'agent',
      agent: agent.id,
      view: spec.view === 'terminal' ? 'terminal' : 'chat',
      // A conversation chosen in the picker resumes with its own id and title.
      sessionId: isSessionId(spec.sessionId) ? spec.sessionId : agent.newSessionId(),
      sessionTitle: isSessionId(spec.sessionId) && typeof spec.sessionTitle === 'string' ? spec.sessionTitle.slice(0, 200) : undefined,
      mode: null,
      cwd,
      // A tab made by Fork: its label carries a marker.
      forked: spec.forked === true ? true : undefined,
      // Claude fork not yet written to disk: { from, at } (see agents/claude.js).
      fork: spec.fork && isSessionId(spec.fork.from) && isSessionId(spec.fork.at) ? { from: spec.fork.from, at: spec.fork.at } : undefined,
      // Claude rewind not yet written by a turn: { at, leaf } (see agents/claude.js).
      rewind: spec.rewind && isSessionId(spec.rewind.at) && isSessionId(spec.rewind.leaf) ? { at: spec.rewind.at, leaf: spec.rewind.leaf } : undefined,
    };
  }

  function publicTab(t) {
    const agent = t.kind === 'agent' ? agents.get(t.agent) : null;
    const dir = cwdOf(t);
    const name = (agent ? agent.shortLabel : t.profile) + (t.forked ? ' · fork' : '');
    const entry = agent ? CATALOG.find((c) => c.id === t.agent) : null;
    return {
      ...t,
      forkAt: agent ? agent.forkAt || null : null,
      rewindable: !!(agent && agent.rewind),
      // Tab icon: the catalog's mark (null = initial-letter fallback).
      logo: entry ? entry.logo : null,
      dir,
      // The folder name is added only when it differs from config.cwd,
      // e.g. "PowerShell · my-project".
      label: t.cwd && !sameDir(dir, defaultCwd()) ? `${name} · ${path.basename(dir) || dir}` : name,
      fullLabel: agent ? agent.label : t.profile,
    };
  }

  function changed(t) {
    save();
    send('tab:changed', publicTab(t));
  }

  // ---- agent settings ----------------------------------------------------------
  function agentPrefs(t) {
    const agent = agents.get(t.agent);
    const c = config();
    const k = agent.configKeys;
    return {
      agent,
      command: c[k.command] || agent.defaultCommand,
      model: c[k.model] || '',
      effort: c[k.effort] || '',
      mode: t.mode || c[k.mode] || 'default',
    };
  }

  // ---- terminal ----------------------------------------------------------------
  function shellEnv() {
    const env = { ...process.env, TERM_PROGRAM: 'floating-terminal' };
    // When this app is started from inside a Claude Code session (e.g. `npm
    // start` from a chat), that session's identity variables are inherited.
    // A child `claude` then thinks it is a sub-session: it turns transcript
    // saving off, which breaks moving a conversation between chat and terminal.
    // User configuration such as CLAUDE_CODE_USE_BEDROCK is left alone.
    for (const name of SESSION_ENV) delete env[name];
    // Claude Code sends 24-bit colours, which a terminal theme cannot remap, so
    // monochrome asks programs not to colour at all: NO_COLOR plus FORCE_COLOR=0.
    // Both are set or cleared explicitly so the result never depends on what the
    // launching process happened to have in its environment.
    if (config().monochrome) {
      env.NO_COLOR = '1';
      env.FORCE_COLOR = '0';
      delete env.COLORTERM;
    } else {
      delete env.NO_COLOR;
      delete env.FORCE_COLOR;
      env.COLORTERM = 'truecolor';
    }
    return env;
  }

  const isPowerShell = (sh) => /(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(sh);

  function commandLine(shell, command, args) {
    if (isPowerShell(shell)) {
      const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
      return `& ${q(command)} ${args.map((a) => (/^[\w.:\\/-]+$/.test(a) ? a : q(a))).join(' ')}`.trim();
    }
    const q = (s) => `"${String(s).replace(/"/g, '')}"`;
    return `${q(command)} ${args.map((a) => (/^[\w.:\\/-]+$/.test(a) ? a : q(a))).join(' ')}`.trim();
  }

  function startPty(t, cols, rows) {
    stopPty(t);
    const c = config();
    let shell = c.shell;
    let args = [...(c.shellArgs || [])];
    let startup = '';

    if (t.kind === 'shell') {
      const p = profiles().find((x) => x.name === t.profile) || profiles()[0];
      if (p.shell) { shell = p.shell; args = [...(p.shellArgs || [])]; }
      startup = t.command ? commandLine(shell, t.command, []) : (p.command || '');
    } else {
      const prefs = agentPrefs(t);
      if (!t.sessionId) t.sessionId = prefs.agent.newSessionId();
      const agentArgs = prefs.agent.terminalArgs({ cwd: cwdOf(t), sessionId: t.sessionId, model: prefs.model, effort: prefs.effort, mode: prefs.mode, fork: t.fork });
      startup = commandLine(shell, prefs.command, agentArgs);
      save();
    }
    if (startup) {
      if (isPowerShell(shell)) args.push('-NoExit', '-Command', startup);
      else args.push('/K', startup); // cmd.exe
    }

    const term = pty.spawn(shell, args, {
      name: 'xterm-256color',
      cols: cols || 100,
      rows: rows || 30,
      cwd: cwdOf(t),
      env: shellEnv(),
    });
    const r = rt(t.id);
    r.pty = term;
    r.termStartedAt = Date.now();
    term.onData((data) => send('pty:data', t.id, data));
    term.onExit(({ exitCode }) => {
      if (r.pty !== term) return;
      r.pty = null;
      send('pty:exit', t.id, exitCode);
    });
  }

  // Leaving the terminal: note which conversation it ended up in.
  function stopPty(t) {
    const r = rt(t.id);
    if (!r.pty) return;
    const old = r.pty;
    r.pty = null;
    if (t.kind === 'agent') {
      const agent = agents.get(t.agent);
      if (agent.detectSession) {
        const id = agent.detectSession(cwdOf(t), t.sessionId, r.termStartedAt);
        if (id && id !== t.sessionId) { t.sessionId = id; t.forked = undefined; t.fork = undefined; t.rewind = undefined; changed(t); }
      } else {
        r.detectSince = r.termStartedAt;
      }
    }
    try { old.kill(); } catch { /* already gone */ }
  }

  // ---- chat ----------------------------------------------------------------------
  function startChat(t) {
    stopChat(t);
    const prefs = agentPrefs(t);
    const r = rt(t.id);
    const session = new prefs.agent.Chat({
      command: prefs.command,
      cwd: cwdOf(t),
      env: shellEnv(),
      sessionId: t.sessionId,
      fork: t.fork,
      rewind: t.rewind,
      ignoreSessions: tabs.filter((x) => x.id !== t.id && x.kind === 'agent' && x.agent === t.agent && x.sessionId).map((x) => x.sessionId),
      model: prefs.model,
      effort: prefs.effort,
      mode: t.mode || prefs.mode,
      detectSince: r.detectSince,
      inlineImages: config().inlineImages !== false,
      onEvent: (ev) => {
        if (r.chat !== session) return;
        if (ev.type === 'session' && ev.id && ev.id !== t.sessionId) { t.sessionId = ev.id; t.fork = undefined; t.rewind = undefined; changed(t); history.invalidate(t.agent, cwdOf(t)); }
        // A conversation created here shows in the picker's Recent without waiting for the cache.
        if (ev.type === 'turn_end') history.invalidate(t.agent, cwdOf(t));
        // The first turn after a rewind wrote its branch: the rewind is history now.
        if (ev.type === 'turn_end' && t.rewind && !prefs.agent.rewindPending({ cwd: cwdOf(t), sessionId: t.sessionId, rewind: t.rewind })) { t.rewind = undefined; save(); }
        if (ev.type === 'mode' || (ev.type === 'meta' && ev.mode)) t.mode = ev.mode;
        if (ev.type === 'meta' && onMeta) onMeta(t.agent, ev);
        if (ev.type === 'title' && ev.title && ev.title !== t.sessionTitle) { t.sessionTitle = ev.title; changed(t); }
        send('chat:event', t.id, ev);
      },
      onExit: (info) => {
        if (r.chat !== session) return;
        r.chat = null;
        send('chat:event', t.id, { type: 'exit', ...info });
      },
    });
    r.chat = session;
    r.detectSince = 0;
    session.start();
  }

  function stopChat(t) {
    const r = rt(t.id);
    if (!r.chat) return;
    const old = r.chat;
    r.chat = null;
    old.stop();
  }

  function stopTab(t) {
    stopChat(t);
    stopPty(t);
  }

  // The picker asks for a Terminal-only agent by catalog id; the command comes
  // from detection in the main process, never from the renderer.
  function resolveSpec(spec) {
    const s = { ...(spec || {}) };
    delete s.command;
    if (s.terminalAgent) {
      const a = catalog.get(s.terminalAgent);
      if (!a) return null;
      return { kind: 'shell', profile: a.shortLabel, command: a.command, cwd: s.cwd };
    }
    return s;
  }

  // ---- tab operations ------------------------------------------------------------
  function addTab(spec, activate = true) {
    const t = makeTab(spec);
    tabs.push(t);
    if (activate) active = t.id;
    save();
    return t;
  }

  function closeTab(id) {
    const t = find(id);
    if (!t) return;
    stopTab(t);
    runtimes.delete(id);
    const i = tabs.indexOf(t);
    tabs.splice(i, 1);
    if (active === id) active = (tabs[i] || tabs[i - 1] || {}).id || null;
    save();
  }

  function setView(id, view) {
    const t = find(id);
    if (!t || t.kind !== 'agent' || (view !== 'chat' && view !== 'terminal')) return t && publicTab(t);
    // Interactive claude ignores --resume-session-at, so a rewind that no turn has
    // written yet would show (and continue from) the old messages in the terminal.
    if (view === 'terminal' && t.view !== view && t.rewind) {
      const agent = agents.get(t.agent);
      if (agent.rewindPending && agent.rewindPending({ cwd: cwdOf(t), sessionId: t.sessionId, rewind: t.rewind })) {
        return { ...publicTab(t), blocked: 'Send the rewound message first: the terminal would still show the old messages.' };
      }
    }
    if (t.view !== view) {
      stopTab(t);
      t.view = view;
      save();
    }
    return publicTab(t);
  }

  function newConversation(id) {
    const t = find(id);
    if (!t || t.kind !== 'agent') return;
    stopTab(t);
    t.sessionId = agents.get(t.agent).newSessionId();
    t.sessionTitle = null;
    t.forked = undefined;
    t.fork = undefined;
    t.rewind = undefined;
    t.mode = null;
    rt(t.id).detectSince = 0;
    changed(t);
  }

  // Fork from a response: a new Chat tab (same agent and folder) that continues a
  // copy of the conversation. The source tab and its session are not touched; the
  // copy gets its own session id, so no two processes share one.
  async function forkTab(id, req) {
    const t = find(id);
    if (!t || t.kind !== 'agent') throw new Error('Only agent conversations can be forked.');
    const agent = agents.get(t.agent);
    if (!agent.fork) throw new Error(`${agent.label} cannot fork a conversation.`);
    const r = rt(t.id);
    const out = await agent.fork({ cwd: cwdOf(t), sessionId: t.sessionId, fork: t.fork, rewind: t.rewind, chat: r.chat, index: Number(req && req.index), text: String((req && req.text) || '') });
    const nt = addTab({
      agent: t.agent, view: 'chat', cwd: t.cwd, sessionId: out.sessionId, fork: out.fork, forked: true,
      sessionTitle: t.sessionTitle ? (t.sessionTitle.startsWith('Fork: ') ? t.sessionTitle : `Fork: ${t.sessionTitle}`) : undefined,
    });
    return publicTab(nt);
  }

  // Rewind to a user message: the chat restarts on the cut (stopChat; the renderer
  // then starts it again) and the message text goes back to the composer.
  // The agent's patch sets the tab's session / fork / rewind fields.
  async function rewindTab(id, req) {
    const t = find(id);
    if (!t || t.kind !== 'agent') throw new Error('Only agent conversations can be rewound.');
    const agent = agents.get(t.agent);
    if (!agent.rewind) throw new Error(`${agent.label} cannot rewind a conversation.`);
    const r = rt(t.id);
    if (r.chat && r.chat.inflight) throw new Error('Wait for the agent to finish first.');
    const out = await agent.rewind({ cwd: cwdOf(t), sessionId: t.sessionId, fork: t.fork, rewind: t.rewind, index: Number(req && req.index), text: String((req && req.text) || '') });
    stopChat(t);
    Object.assign(t, out.patch);
    changed(t);
    return { tab: publicTab(t), text: out.text, images: out.images };
  }

  // ---- IPC -------------------------------------------------------------------------
  ipcMain.handle('tabs:init', () => ({
    tabs: tabs.map(publicTab),
    active,
  }));
  // Picker data: the cached detection result comes back at once; the renderer
  // then awaits picker:refresh for a fresh one. Nothing here waits on disk.
  const pickerData = () => ({
    agents: catalog.list().map(({ command, adapter, ...a }) => a),
    profiles: profiles().map((p) => ({ name: p.name })),
    // Picker folder when the active tab has none: config.cwd, else home.
    defaultFolder: defaultCwd(),
  });
  ipcMain.handle('picker:cached', () => pickerData());
  ipcMain.handle('picker:refresh', async () => { await catalog.refresh(); return pickerData(); });
  // Recent conversations of a folder; the picker asks once per agent.
  ipcMain.handle('history:list', (_e, { agent, folder }) => history.list(agent, folder));
  ipcMain.handle('tab:new', async (_e, spec) => {
    // A conversation another tab already holds is never opened twice (one process per session).
    if (spec && spec.agent && isSessionId(spec.sessionId)) {
      const held = tabs.find((x) => x.kind === 'agent' && x.agent === spec.agent && x.sessionId === spec.sessionId);
      if (held) { active = held.id; save(); return { ...publicTab(held), existing: true }; }
    }
    if (spec && spec.terminalAgent && !catalog.get(spec.terminalAgent)) await catalog.refresh();
    const resolved = resolveSpec(spec);
    return resolved ? publicTab(addTab(resolved)) : null;
  });
  ipcMain.on('tab:close', (_e, id) => closeTab(id));
  ipcMain.on('tab:activate', (_e, id) => { if (find(id)) { active = id; save(); } });
  ipcMain.on('tab:move', (_e, { id, to }) => {
    const t = find(id);
    if (!t) return;
    tabs.splice(tabs.indexOf(t), 1);
    tabs.splice(Math.max(0, Math.min(to, tabs.length)), 0, t);
    save();
  });
  ipcMain.handle('tab:set-view', (_e, { id, view }) => setView(id, view));
  ipcMain.handle('tab:fork', async (_e, { id, index, text }) => {
    try { return { tab: await forkTab(id, { index, text }) }; } catch (err) { return { error: err.message }; }
  });
  ipcMain.handle('tab:rewind', async (_e, { id, index, text }) => {
    try { return await rewindTab(id, { index, text }); } catch (err) { return { error: err.message }; }
  });
  ipcMain.on('tab:new-conversation', (_e, id) => newConversation(id));

  ipcMain.on('pty:start', (_e, { tabId, cols, rows }) => { const t = find(tabId); if (t) startPty(t, cols, rows); });
  ipcMain.on('pty:input', (_e, { tabId, data }) => { const r = runtimes.get(tabId); if (r && r.pty) r.pty.write(data); });
  ipcMain.on('pty:resize', (_e, { tabId, cols, rows }) => {
    const r = runtimes.get(tabId);
    if (r && r.pty && cols > 0 && rows > 0) { try { r.pty.resize(cols, rows); } catch { /* ignore */ } }
  });

  ipcMain.on('chat:start', (_e, tabId) => { const t = find(tabId); if (t && t.kind === 'agent') startChat(t); });
  ipcMain.on('chat:send', (_e, { tabId, text, images }) => {
    const t = find(tabId);
    if (!t || t.kind !== 'agent') return;
    if (!rt(t.id).chat) startChat(t);
    const imgs = Array.isArray(images)
      ? images.filter((i) => i && typeof i.data === 'string' && i.data).map((i) => ({ mediaType: String(i.mediaType || 'image/png'), data: i.data }))
      : [];
    rt(t.id).chat.send(String(text || ''), imgs);
  });
  ipcMain.on('chat:interrupt', (_e, tabId) => { const r = runtimes.get(tabId); if (r && r.chat) r.chat.interrupt(); });
  ipcMain.on('chat:permission', (_e, { tabId, requestId, optionId }) => {
    const r = runtimes.get(tabId);
    if (r && r.chat) r.chat.respondPermission(requestId, optionId);
  });

  ipcMain.on('chat:answer', (_e, { tabId, requestId, answers }) => {
    const r = runtimes.get(tabId);
    if (r && r.chat && r.chat.respondQuestion) r.chat.respondQuestion(requestId, answers);
  });

  // Live changes from the chat bar. Model and effort are remembered for the
  // agent's next session; the mode stays with this conversation (like Shift+Tab).
  ipcMain.handle('chat:control', async (_e, { tabId, action, value }) => {
    const t = find(tabId);
    if (!t || t.kind !== 'agent') return { ok: false };
    const keys = agents.get(t.agent).configKeys;
    if (action === 'model') config()[keys.model] = value === 'default' ? '' : value;
    if (action === 'effort') config()[keys.effort] = value;
    if (action === 'mode') t.mode = value;
    if (action !== 'mode') saveConfig(); else save();
    const r = runtimes.get(tabId);
    if (!r || !r.chat) return { ok: false }; // applies to the next session
    try {
      if (action === 'model') await r.chat.setModel(value);
      else if (action === 'effort') await r.chat.setEffort(value);
      else if (action === 'mode') await r.chat.setMode(value);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  load();

  return {
    // From the tray / main process: open a tab and show it in the window.
    openTab(spec) {
      const resolved = resolveSpec(spec);
      if (!resolved) return;
      const t = addTab(resolved);
      send('tab:added', publicTab(t));
    },
    profiles,
    dirOf(id) { const t = find(id); return t ? cwdOf(t) : null; },
    // Monochrome changes the environment, so running terminals restart (agent
    // terminals continue their conversation).
    restartTerminals() {
      tabs.forEach((t) => {
        const r = runtimes.get(t.id);
        if (r && r.pty) { stopPty(t); send('pty:restart', t.id); }
      });
    },
    stopAll() { tabs.forEach(stopTab); },
  };
}

module.exports = { createTabs };
