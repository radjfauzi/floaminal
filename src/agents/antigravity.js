'use strict';

// Antigravity adapter: talks to `agy acp`, an Agent Client Protocol server
// (JSON-RPC 2.0, one message per line on stdio). Verified against agy 1.5.x:
//
//   → initialize, session/new | session/load (replays history as updates),
//     session/list, session/prompt, session/cancel (notification),
//     session/set_mode, session/set_config_option (model, thought_level)
//   ← session/update notifications: agent_message_chunk, agent_thought_chunk,
//     user_message_chunk (replay), tool_call, tool_call_update,
//     available_commands_update, current_mode_update, session_info_update, plan, ...
//   ← session/request_permission (answered with the chosen optionId)
//
// The terminal view continues the same conversation with
// `agy --conversation <id>`.

const { spawn } = require('child_process');
const { saveTempImages, withImagePaths } = require('./images');

const MODE_FLAGS = { 'accept-edits': 'accept-edits', auto: 'auto', plan: 'plan' };
const MODE_LABELS = { default: 'Ask for approval', 'accept-edits': 'Accept edits', plan: 'Plan', auto: 'Approve for me' };
// Shift+Tab order; modes agy adds later go after these.
const MODE_ORDER = Object.keys(MODE_LABELS);
const modeRank = (id) => { const i = MODE_ORDER.indexOf(id); return i < 0 ? MODE_ORDER.length : i; };

function textOf(content) {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(textOf).filter(Boolean).join('\n');
  if (content.type === 'text') return content.text || '';
  if (content.type === 'content') return textOf(content.content);
  if (content.type === 'diff') return '';
  return '';
}

function imagesOf(content) {
  if (!content) return [];
  if (Array.isArray(content)) return content.flatMap(imagesOf);
  if (content.type === 'image' && content.data) {
    return [{ mediaType: content.mimeType || content.media_type || 'image/png', data: content.data }];
  }
  if (content.type === 'content') return imagesOf(content.content);
  return [];
}

// ACP ToolKind -> generic tool kind (see src/agents/index.js).
const TOOL_KINDS = { read: 'read', search: 'search', edit: 'edit', delete: 'edit', move: 'edit', execute: 'exec', fetch: 'web' };
// agy's own todo tool (probed 1.5.30): it never sends ACP `plan` updates.
const isStepsTool = (u) => u.name === 'update_steps';
const toolKind = (u) => (isStepsTool(u) ? 'todo' : TOOL_KINDS[u.kind] || 'other');

// ACP `diff` content items. agy sends whole-file texts, oldText absent for a new file.
function diffsOf(content) {
  const items = Array.isArray(content) ? content : content ? [content] : [];
  const diffs = items.filter((c) => c && c.type === 'diff' && c.path)
    .map((c) => ({ path: c.path, oldText: c.oldText == null ? null : c.oldText, newText: c.newText || '' }));
  return diffs.length ? diffs : null;
}

// ACP plan entries {content, status pending|in_progress|completed, priority} as generic todos.
function planItems(entries) {
  return (Array.isArray(entries) ? entries : []).map((e) => ({ text: e.content || '', status: e.status || 'pending' }));
}

// update_steps {steps:[{title, status pending|in_progress|done}]} is the whole list each call.
function stepItems(steps) {
  return (Array.isArray(steps) ? steps : []).map((e) => ({ text: e.title || '', status: e.status === 'done' ? 'completed' : e.status || 'pending' }));
}

function toolSummary(u) {
  const a = u.rawInput || u.args || {};
  if (isStepsTool(u) && Array.isArray(a.steps)) return `${a.steps.length} steps`;
  return String(a.CommandLine || a.command || u.title || a.Path || a.path || '').split('\n')[0];
}

class AntigravityChat {
  // opts: { command, cwd, env, sessionId, model, effort, mode, detectSince, tempImageDir, inlineImages, onEvent, onExit }
  constructor(opts) {
    this.opts = opts;
    this.emit = opts.onEvent;
    this.proc = null;
    this.buf = '';
    this.nextId = 0;
    this.pending = new Map();      // our request id -> { resolve, reject }
    this.permissions = new Map();  // their request id -> true
    this.sessionId = opts.sessionId || null;
    this.ready = null;             // resolves once a session exists
    this.replaying = false;
    this.userBuf = '';
    this.userImages = [];
    this.textSeq = 0;
    this.thoughtSeq = 0;
    this.lastKind = null;
    this.configOptions = [];
    this.supportsImage = false;
    this.stepsCalls = new Set();
  }

  start() {
    const { command, cwd, env } = this.opts;
    const proc = spawn(command, ['acp'], { cwd, env, windowsHide: true, shell: /\.(cmd|bat)$/i.test(command) });
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.read(chunk));
    let stderr = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const finish = (code, error) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.rejectPending('Antigravity exited');
      this.opts.onExit({ code, error, stderr: stderr.trim() });
    };
    proc.on('error', (err) => finish(null, err.code === 'ENOENT'
      ? `Could not find "${command}". Install the Antigravity CLI or set "agyCommand" in config.json.`
      : err.message));
    proc.on('exit', (code) => finish(code, null));
    proc.stdin.on('error', () => {});

    this.ready = this.open().catch((err) => {
      this.emit({ type: 'notice', text: `Antigravity: ${err.message}`, error: true });
      throw err;
    });
    this.ready.catch(() => {});
  }

  async open() {
    const { cwd } = this.opts;
    const init = await this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const caps = (init && init.agentCapabilities) || {};
    this.supportsImage = this.opts.inlineImages !== false && !!(caps.promptCapabilities && caps.promptCapabilities.image);

    // The terminal view may have moved on to another conversation (agy ignores `cwd`
    // in session/list, so filter to this folder here too).
    if (this.opts.detectSince && caps.sessionCapabilities && caps.sessionCapabilities.list) {
      try {
        const found = await this.request('session/list', { cwd });
        const since = this.opts.detectSince;
        const want = normDir(cwd);
        const recent = (found.sessions || [])
          .filter((s) => !s.cwd || normDir(s.cwd) === want)
          .map((s) => ({ id: s.sessionId, t: Date.parse(s.updatedAt || s.lastUpdated || s.updated_at || 0) || 0 }))
          .filter((s) => s.t >= since)
          .sort((a, b) => b.t - a.t);
        const held = new Set(this.opts.ignoreSessions || []);
        const next = recent.find((s) => !held.has(s.id));
        if (next && !recent.some((s) => s.id === this.sessionId)) this.sessionId = next.id;
      } catch { /* keep the tab's own id */ }
    }

    let result = null;
    if (this.sessionId && caps.loadSession) {
      this.replaying = true;
      try {
        result = await this.request('session/load', { sessionId: this.sessionId, cwd, mcpServers: [] });
      } catch (err) {
        this.emit({ type: 'notice', text: `Could not reopen the previous conversation (${err.message}); starting a new one.` });
        this.sessionId = null;
      }
      this.flushUser();
      this.replaying = false;
      if (this.historyEvents && this.historyEvents.length) this.emit({ type: 'history', events: this.historyEvents });
      this.historyEvents = null;
    }
    if (!result) {
      result = await this.request('session/new', { cwd, mcpServers: [] });
      this.sessionId = result.sessionId;
    }
    this.emit({ type: 'session', id: this.sessionId });
    this.configOptions = result.configOptions || [];

    // Saved preferences for new and reopened sessions alike.
    const { model, effort, mode } = this.opts;
    if (model && this.option('model') && this.option('model').currentValue !== model) await this.setModel(model).catch(() => {});
    if (effort && this.option('thought_level') && this.option('thought_level').currentValue !== effort) await this.setEffort(effort).catch(() => {});
    const modes = (result.modes && result.modes.availableModes) || [];
    let currentMode = (result.modes && result.modes.currentModeId) || 'default';
    if (mode && mode !== currentMode && modes.some((m) => m.id === mode)) {
      await this.setMode(mode).then(() => { currentMode = mode; }).catch(() => {});
    }
    this.emit(this.meta(modes, currentMode));
  }

  option(id) {
    return this.configOptions.find((o) => o.id === id || o.category === id) || null;
  }

  meta(modes, currentMode) {
    const modelOpt = this.option('model');
    const effortOpt = this.option('thought_level');
    const efforts = effortOpt ? effortOpt.options.map((o) => o.value) : [];
    return {
      type: 'meta',
      models: modelOpt ? modelOpt.options.map((o) => ({ value: o.value, label: o.name || o.value, description: o.description || '', efforts })) : [],
      model: modelOpt ? modelOpt.currentValue : '',
      effort: effortOpt ? effortOpt.currentValue : '',
      effortHasAuto: false,
      modes: modes.slice().sort((a, b) => modeRank(a.id) - modeRank(b.id))
        .map((m) => ({ id: m.id, label: MODE_LABELS[m.id] || m.name, hint: m.description || '' })),
      mode: currentMode,
      commands: this.commands || [],
    };
  }

  // ---- JSON-RPC ------------------------------------------------------------
  read(chunk) {
    this.buf += chunk;
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.handle(msg);
    }
  }

  write(obj) {
    if (!this.proc) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  request(method, params) {
    if (!this.proc) return Promise.reject(new Error('Antigravity is not running'));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  rejectPending(reason) {
    this.pending.forEach(({ reject }) => reject(new Error(reason)));
    this.pending.clear();
  }

  handle(msg) {
    if (msg.id != null && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || 'request failed'));
      else p.resolve(msg.result || {});
      return;
    }
    if (msg.method === 'session/update') {
      if (this.sessionId && msg.params && msg.params.sessionId && msg.params.sessionId !== this.sessionId) return;
      this.update((msg.params && msg.params.update) || {});
      return;
    }
    if (msg.method === 'session/request_permission') { this.permission(msg); return; }
    // We offer no fs/terminal capabilities; refuse anything else politely.
    if (msg.id != null) this.write({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported' } });
  }

  // During session/load the history arrives as updates; collect it as one batch.
  out(ev) {
    if (this.replaying) {
      if (!this.historyEvents) this.historyEvents = [];
      if ((ev.type === 'text' || ev.type === 'reasoning') && ev.delta != null) {
        const last = this.historyEvents[this.historyEvents.length - 1];
        if (last && last.type === ev.type && last.key === ev.key) { last.text += ev.delta; return; }
        this.historyEvents.push({ type: ev.type, key: ev.key, text: ev.delta });
        return;
      }
      if (ev.type === 'tool' || ev.type === 'tool_result' || ev.type === 'user' || ev.type === 'todos') this.historyEvents.push(ev);
      return;
    }
    this.emit(ev);
  }

  flushUser() {
    if (!this.userBuf && !this.userImages.length) return;
    this.out({ type: 'user', text: this.userBuf, ...(this.userImages.length ? { images: this.userImages } : {}) });
    this.userBuf = '';
    this.userImages = [];
  }

  update(u) {
    const kind = u.sessionUpdate;
    if (kind !== 'user_message_chunk') this.flushUser();
    switch (kind) {
      case 'user_message_chunk':
        if (this.replaying) {
          this.userBuf += textOf(u.content);
          this.userImages.push(...imagesOf(u.content));
        }
        break;
      case 'agent_message_chunk':
        if (this.lastKind !== 'agent_message_chunk') this.textSeq++;
        this.out({ type: 'text', key: `a${this.textSeq}`, delta: textOf(u.content) });
        if (!this.replaying) this.emit({ type: 'status', text: 'Writing…' });
        break;
      case 'agent_thought_chunk':
        if (this.lastKind !== 'agent_thought_chunk') this.thoughtSeq++;
        if (textOf(u.content)) this.out({ type: 'reasoning', key: `t${this.thoughtSeq}`, delta: textOf(u.content) });
        if (!this.replaying) this.emit({ type: 'status', text: 'Thinking…' });
        break;
      case 'tool_call': {
        const input = u.rawInput || u.args || {};
        this.out({ type: 'tool', id: u.toolCallId, name: u.name || u.kind || 'tool', kind: toolKind(u), summary: toolSummary(u), input });
        if (isStepsTool(u)) {
          if (Array.isArray(input.steps)) this.out({ type: 'todos', items: stepItems(input.steps) });
          if (u.status !== 'completed' && u.status !== 'failed') this.stepsCalls.add(u.toolCallId);
        }
        if (u.status === 'completed' || u.status === 'failed') this.toolDone(u);
        else if (!this.replaying) this.emit({ type: 'status', text: `Running ${u.title || u.name || 'tool'}…` });
        break;
      }
      case 'tool_call_update': {
        if (isStepsTool(u) || this.stepsCalls.has(u.toolCallId)) {
          const input = u.rawInput || u.args || {};
          if (Array.isArray(input.steps)) this.out({ type: 'todos', items: stepItems(input.steps) });
          if (u.status === 'completed' || u.status === 'failed') this.stepsCalls.delete(u.toolCallId);
        }
        if (u.status === 'completed' || u.status === 'failed') this.toolDone(u);
        break;
      }
      case 'plan':
        // ACP plan: the whole list again on every update, so the last one wins.
        this.out({ type: 'todos', items: planItems(u.entries) });
        break;
      case 'available_commands_update':
        this.commands = (u.availableCommands || []).map((c) => ({
          name: c.name,
          description: c.description || '',
          hint: (c.input && c.input.hint) || '',
          aliases: [],
          kind: 'command',
        }));
        this.emit({ type: 'commands', commands: this.commands });
        break;
      case 'current_mode_update':
        this.emit({ type: 'mode', mode: u.currentModeId });
        break;
      case 'config_option_update':
        if (Array.isArray(u.configOptions)) this.configOptions = u.configOptions;
        break;
      case 'usage_update':
        // {used, size} is already the context fill (verified with agy 1.5.30); it
        // also arrives during session/load, so it is not part of the replayed history.
        if (u.size) this.emit({ type: 'usage', used: u.used || 0, size: u.size });
        break;
      case 'session_info_update':
        if (u.title) this.emit({ type: 'title', title: u.title });
        break;
      default:
        break;
    }
    if (kind !== 'usage_update') this.lastKind = kind;
  }

  toolDone(u) {
    const diffs = diffsOf(u.content);
    // An edit's rawOutput is an empty object; the diff is its result.
    const output = textOf(u.content) || (diffs ? '' : typeof u.rawOutput === 'string' ? u.rawOutput : u.rawOutput ? JSON.stringify(u.rawOutput, null, 2) : '');
    this.out({ type: 'tool_result', id: u.toolCallId, error: u.status === 'failed', output, ...(diffs ? { diffs } : {}) });
  }

  permission(msg) {
    const p = msg.params || {};
    const tc = p.toolCall || {};
    this.permissions.set(msg.id, true);
    const options = (p.options || []).map((o, i) => ({
      id: o.optionId,
      label: o.name || o.optionId,
      kind: /^reject/.test(o.kind) ? 'deny' : 'allow',
      primary: i === 0 && /^allow/.test(o.kind),
    }));
    this.emit({
      type: 'permission',
      requestId: msg.id,
      title: `Allow ${tc.name || tc.kind || 'this action'}?`,
      detail: toolSummary(tc),
      options,
    });
  }

  respondPermission(requestId, optionId) {
    if (!this.permissions.has(requestId)) return;
    this.permissions.delete(requestId);
    this.write({ jsonrpc: '2.0', id: requestId, result: { outcome: { outcome: 'selected', optionId } } });
  }

  cancelPermissions() {
    this.permissions.forEach((_v, id) => this.write({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } }));
    this.permissions.clear();
  }

  // ---- actions -------------------------------------------------------------
  send(text, images = []) {
    const imgs = Array.isArray(images) ? images.filter((i) => i && i.data) : [];
    const sendWithFallback = (list) => {
      const paths = saveTempImages(list, this.opts.tempImageDir);
      return this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: withImagePaths(text, paths) }] });
    };
    this.ready.then(() => {
      this.lastKind = null;
      if (!imgs.length) {
        return this.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text }] });
      }
      if (!this.supportsImage) return sendWithFallback(imgs);
      const prompt = imgs.map((i) => ({ type: 'image', data: i.data, mimeType: i.mediaType || 'image/png' }));
      if (text) prompt.push({ type: 'text', text });
      return this.request('session/prompt', { sessionId: this.sessionId, prompt }).catch((err) => {
        if (this.proc && /image|unsupported/i.test(err.message || '')) {
          this.supportsImage = false;
          return sendWithFallback(imgs);
        }
        throw err;
      });
    }).then((r) => {
      this.cancelPermissions();
      this.emit({ type: 'turn_end', stopped: r.stopReason === 'cancelled', error: null });
    }).catch((err) => {
      this.cancelPermissions();
      this.emit({ type: 'turn_end', error: err.message });
    });
    return true;
  }

  interrupt() {
    this.cancelPermissions();
    if (this.sessionId) this.write({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } });
  }

  async setConfig(configId, value) {
    const r = await this.request('session/set_config_option', { sessionId: this.sessionId, configId, value });
    if (r && Array.isArray(r.configOptions)) this.configOptions = r.configOptions;
    return r;
  }

  setModel(value) { return this.setConfig((this.option('model') || { id: 'model' }).id, value); }
  setEffort(level) { return this.setConfig((this.option('thought_level') || { id: 'thought_level' }).id, level); }
  // session/fork copies the whole conversation into a new session id (probed with
  // agy 1.5.x); the ACP request has no way to cut it at an earlier response.
  // The source process closes the copy again so only the new tab's process holds it.
  async fork() {
    await this.ready;
    if (!this.sessionId) throw new Error('Start a conversation first.');
    const r = await this.request('session/fork', { sessionId: this.sessionId, cwd: this.opts.cwd, mcpServers: [] });
    if (!r || !r.sessionId) throw new Error('Antigravity did not return a new conversation.');
    await this.request('session/close', { sessionId: r.sessionId }).catch(() => {});
    return { sessionId: r.sessionId };
  }

  setMode(mode) { return this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode }); }

  stop() {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    this.rejectPending('Session stopped');
    try { p.stdin.end(); } catch { /* ignore */ }
    try { p.kill(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Conversation list for the picker (Recent / search)
// ---------------------------------------------------------------------------
// agy 1.5.x ignores the `cwd` param of session/list and returns every
// conversation ({ sessionId, cwd, title, updatedAt }), with cwd as a file-URI
// style path ("/C:/Users/me/My%20Project"). So the folder filter is ours.
const normDir = (p) => {
  let d = String(p || '');
  try { d = decodeURIComponent(d); } catch { /* keep as is */ }
  return d.replace(/^\/(?=[a-zA-Z]:)/, '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
};

// A short-lived `agy acp` process: initialize, session/list, kill. Takes a few seconds.
function listSessions({ command, cwd, env, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const proc = spawn(command, ['acp'], { cwd, env, windowsHide: true, shell: /\.(cmd|bat)$/i.test(command) });
    let buf = '';
    let nextId = 0;
    const waiting = new Map();
    const done = (err, value) => {
      clearTimeout(timer);
      try { proc.kill(); } catch { /* gone */ }
      waiting.clear();
      err ? reject(err) : resolve(value);
    };
    const timer = setTimeout(() => done(new Error('agy session/list timed out')), timeoutMs);
    const request = (method, params) => new Promise((res, rej) => {
      const id = ++nextId;
      waiting.set(id, { res, rej });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        const w = m.id != null && waiting.get(m.id);
        if (!w) continue;
        waiting.delete(m.id);
        m.error ? w.rej(new Error(m.error.message || 'agy error')) : w.res(m.result);
      }
    });
    proc.on('error', (err) => done(err));
    proc.on('exit', () => done(new Error('agy exited')));
    proc.stdin.on('error', () => {});

    (async () => {
      await request('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const all = [];
      let cursor;
      for (let page = 0; page < 5; page++) {
        const r = await request('session/list', cursor ? { cwd, cursor } : { cwd });
        all.push(...((r && r.sessions) || []));
        cursor = r && r.nextCursor;
        if (!cursor) break;
      }
      const want = normDir(cwd);
      return all
        .filter((s) => s.sessionId && normDir(s.cwd) === want)
        .map((s) => ({ id: s.sessionId, title: s.title || '', updatedAt: Date.parse(s.updatedAt || 0) || 0 }));
    })().then((v) => done(null, v), (e) => done(e));
  });
}

function terminalArgs({ sessionId, mode }) {
  const args = sessionId ? ['--conversation', sessionId] : [];
  if (MODE_FLAGS[mode]) args.push('--mode', MODE_FLAGS[mode]);
  return args;
}

module.exports = {
  forkAt: 'last',
  fork: ({ chat }) => {
    if (!chat) throw new Error('Open the chat first.');
    return chat.fork();
  },
  id: 'antigravity',
  label: 'Antigravity',
  shortLabel: 'agy',
  configKeys: { command: 'agyCommand', model: 'agyModel', effort: 'agyEffort', mode: 'agyMode' },
  defaultCommand: 'agy',
  newSessionId: () => null, // agy assigns ids (session/new)
  Chat: AntigravityChat,
  terminalArgs,
  detectSession: null,      // done on chat start via session/list
  listSessions,
};
