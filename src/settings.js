'use strict';

// Agent settings panel, main-process side (renderer: src/settings-panel.js).
//
// Reads and writes the agent keys of config.json: per chat agent the command,
// default model, effort and mode (keys come from each adapter's `configKeys`),
// per Terminal-only catalog agent `agentCommands.<id>`, and `terminalProfiles`.
// Saving mutates the live config object, so tabs.js (which reads it on every
// start) and the catalog see the change without a restart.
//
// Model / effort / mode choices are what the agent last reported in its chat
// `meta` event, remembered in <userData>/agent-meta.json. Nothing is spawned to
// fill the panel; before an agent has ever run, static fallbacks are offered and
// every field still takes free text.

const fs = require('fs');
const path = require('path');
const { ipcMain } = require('electron');
const agents = require('./agents');
const { CATALOG, resolveCommand } = require('./catalog');

// Shown until the agent has reported its own lists.
const FALLBACK = {
  claude: {
    models: ['default', 'opus', 'sonnet', 'haiku'],
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    modes: ['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions'],
  },
  antigravity: {
    models: [],
    efforts: ['low', 'medium', 'high'],
    modes: ['default', 'accept-edits', 'auto', 'plan'],
  },
};

const str = (v) => (typeof v === 'string' ? v.trim() : '');

// Space-separated arguments; double quotes keep an argument with spaces together.
const splitArgs = (s) => (String(s || '').match(/"[^"]*"|\S+/g) || []).map((a) => a.replace(/^"|"$/g, ''));
const joinArgs = (a) => (a || []).map((x) => (/\s/.test(x) || x === '' ? `"${x}"` : x)).join(' ');

function createSettings({ app, getConfig, saveConfig, catalog, onChanged }) {
  const META_PATH = path.join(app.getPath('userData'), 'agent-meta.json');
  let metaCache = {};
  try { metaCache = JSON.parse(fs.readFileSync(META_PATH, 'utf8')); } catch { /* none yet */ }

  // Called for every chat `meta` event; only the lists are kept.
  function recordMeta(agentId, meta) {
    const next = {
      models: (meta.models || []).map((m) => ({ value: m.value, label: m.label, efforts: m.efforts || [] })),
      efforts: [...new Set((meta.models || []).flatMap((m) => m.efforts || []))],
      modes: (meta.modes || []).map((m) => ({ id: m.id, label: m.label })),
    };
    if (!next.models.length && !next.modes.length) return;
    if (JSON.stringify(metaCache[agentId]) === JSON.stringify(next)) return;
    metaCache[agentId] = next;
    try { fs.writeFileSync(META_PATH, JSON.stringify(metaCache, null, 2)); } catch (err) { console.error('agent-meta:', err.message); }
  }

  async function check(command) {
    const cmd = str(command);
    if (!cmd) return { command: cmd, found: null };
    return { command: cmd, found: await resolveCommand(cmd) };
  }

  function choices(agentId) {
    const fb = FALLBACK[agentId] || { models: [], efforts: [], modes: [] };
    const m = metaCache[agentId];
    const models = m && m.models.length
      ? m.models.map((x) => ({ value: x.value, label: x.label }))
      : fb.models.map((v) => ({ value: v, label: v }));
    const efforts = m && m.efforts.length ? m.efforts : fb.efforts;
    const modes = m && m.modes.length
      ? m.modes.map((x) => ({ value: x.id, label: x.label }))
      : fb.modes.map((v) => ({ value: v, label: v }));
    return { models, efforts, modes, reported: !!m };
  }

  async function snapshot() {
    const c = getConfig();
    const rows = await Promise.all(CATALOG.map(async (entry) => {
      const adapter = agents.get(entry.adapter);
      const out = { id: entry.id, label: entry.label, chat: !!adapter };
      if (adapter) {
        const k = adapter.configKeys;
        out.defaultCommand = adapter.defaultCommand;
        out.command = c[k.command] || '';
        out.model = c[k.model] || '';
        out.effort = c[k.effort] || '';
        out.mode = c[k.mode] || '';
        Object.assign(out, choices(entry.id));
      } else {
        out.defaultCommand = entry.commands[0];
        out.command = (c.agentCommands && c.agentCommands[entry.id]) || '';
      }
      // What detection will actually run: the configured command, else the default.
      out.resolved = await resolveCommand(out.command || out.defaultCommand);
      return out;
    }));
    const profiles = (Array.isArray(c.terminalProfiles) ? c.terminalProfiles : []).filter((p) => p && p.name)
      .map((p) => ({ name: p.name, command: p.command || '', shell: p.shell || '', shellArgs: joinArgs(p.shellArgs) }));
    return {
      agents: rows,
      profiles,
      defaultShell: c.shell,
    };
  }

  // `data`: { agents: { <id>: { command, model, effort, mode } }, profiles: [...] }
  async function save(data) {
    const c = getConfig();
    const errors = [];
    let commandChanged = false;

    for (const entry of CATALOG) {
      const a = data.agents && data.agents[entry.id];
      if (!a) continue;
      const adapter = agents.get(entry.adapter);
      const command = str(a.command);
      if (adapter) {
        const k = adapter.configKeys;
        if ((c[k.command] || '') !== command) commandChanged = true;
        c[k.command] = command || adapter.defaultCommand;
        c[k.model] = str(a.model) === 'default' ? '' : str(a.model);
        c[k.effort] = str(a.effort);
        c[k.mode] = str(a.mode) || 'default';
      } else {
        const map = { ...(c.agentCommands || {}) };
        if ((map[entry.id] || '') !== command) commandChanged = true;
        if (command) map[entry.id] = command; else delete map[entry.id];
        c.agentCommands = map;
      }
    }

    if (Array.isArray(data.profiles)) {
      const seen = new Set();
      const list = [];
      for (const p of data.profiles) {
        const name = str(p.name);
        if (!name) { errors.push('A terminal profile needs a name.'); continue; }
        if (seen.has(name.toLowerCase())) { errors.push(`Two profiles are called "${name}".`); continue; }
        seen.add(name.toLowerCase());
        const profile = { name };
        if (str(p.shell)) { profile.shell = str(p.shell); profile.shellArgs = splitArgs(p.shellArgs); }
        profile.command = str(p.command);
        list.push(profile);
      }
      if (!list.length && !errors.length) errors.push('Keep at least one terminal profile.');
      if (!errors.length) c.terminalProfiles = list;
    }
    if (errors.length) return { ok: false, errors };

    saveConfig();
    // A new command can make an agent appear in or vanish from the picker.
    if (commandChanged) await catalog.refresh(true);
    if (onChanged) onChanged();
    return { ok: true, snapshot: await snapshot() };
  }

  ipcMain.handle('settings:get', () => snapshot());
  ipcMain.handle('settings:check', (_e, command) => check(command));
  ipcMain.handle('settings:save', (_e, data) => save(data || {}));

  return { recordMeta };
}

module.exports = { createSettings };
