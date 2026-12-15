'use strict';

// Claude Code adapter. Runs the official `claude` CLI headless and speaks its
// stream-json protocol (one JSON object per line on stdin/stdout); the work is
// still done by Claude Code with the user's own login.
//
//   stdin  ← {type:'user', message:{role:'user', content}}
//            {type:'control_request',  request_id, request:{subtype, ...}}
//            {type:'control_response', response:{...}}   (answer to can_use_tool)
//   stdout → system/init, stream_event (token deltas), assistant, user
//            (tool results), control_request (permission prompt),
//            control_response (answers to ours), result
//
// Everything is translated into the app's generic chat events (see
// agents/index.js) so the chat view does not depend on this protocol.
//
// Sessions: the app picks the session id. A new chat runs with
// `--session-id <id>`, a known one with `--resume <id>`; the terminal view does
// the same, which is how a conversation moves between chat and terminal.

const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { saveTempImages, withImagePaths } = require('./images');

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const PROJECTS_DIR = path.join(os.homedir(), '.claude', 'projects');

const MODES = [
  { id: 'default', label: 'Ask for approval', hint: 'Ask before edits and commands' },
  { id: 'acceptEdits', label: 'Accept edits', hint: 'Edit files without asking' },
  { id: 'plan', label: 'Plan', hint: 'Read-only: plan before changing anything' },
  { id: 'auto', label: 'Approve for me', hint: 'Claude decides what is safe to run' },
  // `danger`: only from the menu, never reached by Shift+Tab.
  { id: 'bypassPermissions', label: 'Full access', hint: 'Never asks for approval', danger: true },
];

// Context used = what the next request carries: the input and cache tokens of
// the last request. result.usage is summed over every request of a turn, so it
// cannot be used; the last assistant message's usage is that one request.
// The window size only comes with `result` (modelUsage[model].contextWindow),
// so it is remembered per model for the rest of the run.
const contextWindows = new Map();
const usedTokens = (u) => (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);

// ---------------------------------------------------------------------------
// Transcripts (~/.claude/projects/<encoded cwd>/<session id>.jsonl)
// ---------------------------------------------------------------------------
function projectDir(cwd) {
  return path.join(PROJECTS_DIR, path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'));
}

function transcriptPath(cwd, id) {
  if (!id) return null;
  const direct = path.join(projectDir(cwd), `${id}.jsonl`);
  if (fs.existsSync(direct)) return direct;
  try { // the session may have been started from another folder
    for (const dir of fs.readdirSync(PROJECTS_DIR)) {
      const p = path.join(PROJECTS_DIR, dir, `${id}.jsonl`);
      if (fs.existsSync(p)) return p;
    }
  } catch { /* no projects dir yet */ }
  return null;
}

// After the terminal view ran `claude`: which session did it end up in? The
// tab's own session if it was written to; otherwise the newest one in this
// folder (e.g. after /clear, which starts a new session id).
function detectSession(cwd, currentId, sinceMs) {
  const own = transcriptPath(cwd, currentId);
  try {
    if (own && fs.statSync(own).mtimeMs >= sinceMs) return currentId;
    const dir = projectDir(cwd);
    let best = null;
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.jsonl')) continue;
      const mtime = fs.statSync(path.join(dir, f)).mtimeMs;
      if (mtime >= sinceMs && (!best || mtime > best.mtime)) best = { id: f.slice(0, -6), mtime };
    }
    return best ? best.id : currentId;
  } catch {
    return currentId;
  }
}

function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c.type === 'text' ? c.text : c.type === 'image' ? '[image]' : '')).join('\n');
  }
  return '';
}

// Slash commands typed in the terminal are stored as tagged text.
function cleanUserText(text) {
  if (typeof text !== 'string') return '';
  const name = /<command-name>([\s\S]*?)<\/command-name>/.exec(text);
  if (name) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text);
    return `${name[1].trim()}${args && args[1].trim() ? ' ' + args[1].trim() : ''}`;
  }
  const out = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text);
  if (out) return null; // shown as the assistant-side note below
  return text;
}

// ---------------------------------------------------------------------------
// Conversation list for the picker (Recent / search)
// ---------------------------------------------------------------------------
const LIST_LIMIT = 60;               // newest transcripts looked at per folder
const READ_HEAD = 2 * 1024 * 1024;   // a huge transcript: its start (first message) ...
const READ_TAIL = 1024 * 1024;       // ... and its end (latest title line)

async function readCapped(file, size) {
  if (size <= READ_HEAD + READ_TAIL) return fs.promises.readFile(file, 'utf8');
  const fh = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(READ_HEAD);
    const tail = Buffer.alloc(READ_TAIL);
    await fh.read(head, 0, READ_HEAD, 0);
    await fh.read(tail, 0, READ_TAIL, size - READ_TAIL);
    return `${head.toString('utf8')}\n${tail.toString('utf8')}`;
  } finally { await fh.close(); }
}

// Title and first real message of one transcript, or null when it has no user
// message (a session that was opened and never used).
function summarize(text) {
  let custom = '', ai = '', summary = '', first = '', command = '';
  for (const line of branchLines(text.split('\n'))) {
    // Transcripts carry very large request/attachment lines; only parse the ones that matter.
    if (!(line.includes('"type":"user"') || line.includes('-title"') || line.includes('"type":"summary"'))) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.type === 'custom-title' && j.customTitle) custom = j.customTitle;
    else if (j.type === 'ai-title' && j.aiTitle) ai = j.aiTitle;
    else if (j.type === 'summary' && j.summary) summary = j.summary;
    else if (j.type === 'user' && !first && !j.isSidechain && !j.isMeta && j.message) {
      const c = j.message.content;
      const parts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text) : [];
      for (const raw of parts) {
        const t = cleanUserText(raw || '');
        if (!t || t.startsWith('<') || /^\[Request interrupted/.test(t)) continue;
        // A bare slash command ("/clear") only counts when nothing better exists.
        if (t.startsWith('/') && !/\s/.test(t.trim())) { if (!command) command = t.trim(); continue; }
        first = t.trim();
        break;
      }
      if (!first && Array.isArray(c) && c.some((b) => b && b.type === 'image')) first = '[Image]';
    }
  }
  const msg = first || command;
  if (!msg) return null;
  const flat = msg.replace(/\s+/g, ' ');
  return { title: custom || ai || summary || (flat.length > 80 ? `${flat.slice(0, 79)}…` : flat), firstMessage: flat.slice(0, 300) };
}

// Newest conversations of one folder: [{ id, title, firstMessage, updatedAt }].
async function listSessions({ cwd }) {
  let dir = projectDir(cwd);
  try { await fs.promises.access(dir); } catch {
    // The drive letter's case may differ from the one Claude Code used.
    try {
      const want = path.basename(dir).toLowerCase();
      const hit = (await fs.promises.readdir(PROJECTS_DIR)).find((d) => d.toLowerCase() === want);
      if (!hit) return [];
      dir = path.join(PROJECTS_DIR, hit);
    } catch { return []; }
  }
  const files = [];
  for (const f of await fs.promises.readdir(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    try { const st = await fs.promises.stat(path.join(dir, f)); files.push({ f, mtime: st.mtimeMs, size: st.size }); } catch { /* vanished */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  const out = [];
  for (const { f, mtime, size } of files.slice(0, LIST_LIMIT)) {
    try {
      const s = summarize(await readCapped(path.join(dir, f), size));
      if (s) out.push({ id: f.slice(0, -6), updatedAt: mtime, ...s });
    } catch { /* unreadable: skip */ }
  }
  return out;
}

// `showThinkingSummaries` makes the CLI send thinking text (and write it to the
// transcript); the default is empty blocks. --settings takes a file path
// without quoting trouble, which a JSON string would have through claude.cmd.
function thinkingSettingsFile() {
  const file = path.join(os.tmpdir(), 'floaminal-claude-settings.json');
  try { fs.writeFileSync(file, '{"showThinkingSummaries":true}'); } catch { /* the flag then points at a missing file; claude ignores it */ }
  return file;
}

// Chat events of transcript lines. `parent` is the id of the Task/Agent tool
// call when the lines are a subagent's own. Its first line is the prompt the
// main agent gave it, which the parent tool row already shows, so only its tool
// results and assistant output count.
function linesToEvents(lines, parent, counter) {
  const events = [];
  let usage = null; // last main-agent request of the transcript: { used, model }
  const todos = parent ? null : new TodoTracker();
  for (const line of lines) {
    if (!line.trim()) continue;
    let j;
    try { j = JSON.parse(line); } catch { continue; }
    if (j.isMeta || (!parent && j.isSidechain)) continue;
    // Mid-turn steered messages absorbed during a tool loop are recorded as
    // attachment/queued_command instead of a user line.
    if (!parent && j.type === 'attachment' && j.attachment && j.attachment.type === 'queued_command' && j.attachment.prompt) {
      const t = cleanUserText(String(j.attachment.prompt));
      if (t && !t.startsWith('<')) events.push({ type: 'user', text: t });
      continue;
    }
    if (!j.message) continue;
    const c = j.message.content;
    if (j.type === 'user') {
      if (typeof c === 'string') {
        if (parent) continue;
        const out = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(c);
        if (out) { if (out[1].trim()) events.push({ type: 'text', key: `h${counter.n++}`, text: out[1].trim(), plain: true }); continue; }
        const t = cleanUserText(c);
        if (t && !t.startsWith('<')) events.push({ type: 'user', text: t, uuid: j.uuid, parentUuid: j.parentUuid });
      } else if (Array.isArray(c)) {
        const texts = [];
        const images = [];
        c.forEach((b) => {
          if (!b) return;
          if (b.type === 'tool_result') {
            const output = contentText(b.content);
            events.push(tagged({ type: 'tool_result', id: b.tool_use_id, error: !!b.is_error, output }, parent));
            if (todos && todos.result(b.tool_use_id, output, !!b.is_error)) events.push(todos.event());
          } else if (b.type === 'text' && !parent) {
            const t = cleanUserText(b.text);
            if (t && !t.startsWith('<')) texts.push(t);
          } else if (b.type === 'image' && !parent && b.source && b.source.type === 'base64' && b.source.data) {
            images.push({ mediaType: b.source.media_type || 'image/png', data: b.source.data });
          }
        });
        if (!parent && (texts.length || images.length)) {
          events.push({ type: 'user', text: texts.join('\n'), ...(images.length ? { images } : {}), uuid: j.uuid, parentUuid: j.parentUuid });
        }
      }
    } else if (j.type === 'assistant' && Array.isArray(c)) {
      if (!parent && j.message.usage && j.message.model !== '<synthetic>') usage = { used: usedTokens(j.message.usage), model: j.message.model };
      c.forEach((b) => {
        if (b.type === 'text' && b.text) {
          events.push(tagged({
            type: 'text',
            key: `h${counter.n++}`,
            text: b.text,
            ...(parent ? {} : { uuid: j.uuid }),
            ...(j.message.model === '<synthetic>' ? { plain: true } : {}),
          }, parent));
        }
        else if (b.type === 'thinking' && b.thinking) events.push(tagged({ type: 'reasoning', key: `h${counter.n++}`, text: b.thinking }, parent));
        else if (b.type === 'tool_use') {
          events.push(toolEvent(b, parent));
          if (todos && todos.use(b)) events.push(todos.event());
        }
      });
    }
  }
  return { events, usage, todos };
}

// ---------------------------------------------------------------------------
// Todo list
// ---------------------------------------------------------------------------
// Probed with claude 2.1.347: the CLI plans with the Task* tools (TaskCreate
// {subject, description, activeForm}, TaskUpdate {taskId, status pending |
// in_progress | completed | deleted, subject?, activeForm?}); the old TodoWrite
// {todos:[{content, status, activeForm}]} is no longer offered. A headless (-p)
// run only has them with CLAUDE_CODE_ENABLE_TODO_TOOLS=1. Task ids are "1", "2"...
// and the TaskCreate result names the id ("Task #1 created successfully"). The
// tracker rebuilds the list from the tool calls, for a live run and a transcript.
class TodoTracker {
  constructor() { this.items = []; this.nextId = 1; this.creates = new Map(); }

  // Applies a tool_use block; true when the visible list changed.
  use(block) {
    const input = block.input || {};
    if (block.name === 'TodoWrite' && Array.isArray(input.todos)) {
      this.items = input.todos.map((t, i) => ({ id: String(i + 1), text: t.content || t.activeForm || '', status: t.status || 'pending', active: t.activeForm || '' }));
      return true;
    }
    if (block.name === 'TaskCreate') {
      // A new plan after a finished one starts an empty list (ids keep counting).
      if (this.items.length && this.items.every((t) => t.status === 'completed')) this.items = [];
      const item = { id: String(this.nextId++), text: input.subject || '', status: 'pending', active: input.activeForm || '' };
      this.items.push(item);
      this.creates.set(block.id, item);
      return true;
    }
    if (block.name === 'TaskUpdate') {
      const i = this.items.findIndex((t) => t.id === String(input.taskId));
      if (i < 0) return false;
      if (input.status === 'deleted') { this.items.splice(i, 1); return true; }
      const t = this.items[i];
      if (input.status) t.status = input.status;
      if (input.subject) t.text = input.subject;
      if (input.activeForm) t.active = input.activeForm;
      return true;
    }
    return false;
  }

  // Reconciles a TaskCreate id from its result, or drops the item if the call failed.
  result(toolUseId, text, error = false) {
    const item = this.creates.get(toolUseId);
    if (!item) return false;
    this.creates.delete(toolUseId);
    if (error) {
      const i = this.items.indexOf(item);
      if (i < 0) return false;
      this.items.splice(i, 1);
      return true;
    }
    const m = /Task #(\d+)/.exec(text || '');
    if (m && m[1] !== item.id) {
      item.id = m[1];
      this.nextId = Math.max(this.nextId, Number(m[1]) + 1);
    }
    return false;
  }

  event() {
    return { type: 'todos', items: this.items.map((t) => ({ text: t.text, status: t.status, ...(t.active ? { active: t.active } : {}) })) };
  }
}

// A subagent's own lines are not in the session file: Claude Code keeps them in
// <session id>/subagents/agent-<id>.jsonl, next to an agent-<id>.meta.json that
// names the Task tool call (toolUseId) they belong to.
function subagentEvents(file) {
  const dir = path.join(path.dirname(file), path.basename(file, '.jsonl'), 'subagents');
  const byTool = new Map();
  let names;
  try { names = fs.readdirSync(dir); } catch { return byTool; }
  for (const f of names) {
    if (!f.endsWith('.meta.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (!meta.toolUseId) continue;
      const lines = fs.readFileSync(path.join(dir, f.replace(/\.meta\.json$/, '.jsonl')), 'utf8').split('\n');
      byTool.set(meta.toolUseId, linesToEvents(lines, meta.toolUseId, { n: 0 }).events
        .map((e) => (e.key ? { ...e, key: `${meta.toolUseId}:${e.key}` } : e)));
    } catch { /* unreadable subagent file: the parent row still shows */ }
  }
  return byTool;
}

// A transcript is a tree: every line names its `parentUuid`. Rewinding (here, or Esc Esc
// in the terminal) resumes at an earlier message and the next turn hangs off it,
// leaving the old lines in the file. The conversation is the chain from the
// newest line (or `untilUuid`) back to the root; lines of an abandoned branch are
// dropped. Parallel tool calls also leave side lines (the 2nd tool_use and its
// tool_result hang off the 1st tool_use, off the chain), so an off-chain line is
// kept when everything between it and the chain is only tool_use / tool_result
// (or attachment / system): an abandoned branch always holds a prompt or a text.
// One more kept line: a childless off-chain human prompt hanging off the chain (directly or through side lines) whose
// continuation on the chain is not a prompt. The CLI writes a prompt typed to reject a pending
// tool permission that way (the chain goes on with a tool_result "doesn't want to
// proceed", then the reply answers it). A rewound message's old line is dropped
// because its continuation on the chain is the replacement prompt (or it has
// children), and a prompt written twice as siblings keeps the on-chain copy only.
// Lines without a uuid (titles, summaries) are kept. When the chain cannot be
// followed to a root (a capped read of a huge file) every line is kept.
const blocksOf = (j) => (j.message && Array.isArray(j.message.content) ? j.message.content : null);
function sideKind(j) {
  if (j.type === 'attachment' || j.type === 'system') return true;
  const c = blocksOf(j);
  if (!c || !c.length) return false;
  if (j.type === 'assistant') return c.every((b) => b && b.type === 'tool_use');
  if (j.type === 'user') return c.every((b) => b && b.type === 'tool_result');
  return false;
}

const isPrompt = (j) => {
  if (j.type !== 'user' || !j.message) return false;
  const c = j.message.content;
  const texts = typeof c === 'string' ? [c] : Array.isArray(c) ? (c.some((b) => b && b.type === 'tool_result') ? [] : c.filter((b) => b && b.type === 'text').map((b) => b.text || '')) : [];
  return texts.length > 0 && !texts.some((t) => /^\[Request interrupted/.test(t));
};

function parseNodes(lines) {
  const nodes = new Map();   // uuid -> { j, i }
  const byIndex = new Map(); // line index -> node
  lines.forEach((l, i) => {
    if (!l.startsWith('{"parentUuid"')) return;
    let j;
    try { j = JSON.parse(l); } catch { return; }
    if (!j.uuid) return;
    const n = { j, i };
    nodes.set(j.uuid, n);
    byIndex.set(i, n);
  });
  return { nodes, byIndex };
}

// Uuid of the newest main-chain line: the conversation's current end.
function leafOf(nodes) {
  let best = null;
  for (const n of nodes.values()) if (!n.j.isSidechain && (!best || n.i > best.i)) best = n;
  return best ? best.j.uuid : null;
}

function branchLines(lines, untilUuid) {
  const { nodes, byIndex } = parseNodes(lines);
  if (!nodes.size) return lines;
  const start = untilUuid && nodes.has(untilUuid) ? untilUuid : leafOf(nodes);
  if (!start) return lines;
  const chain = new Set();
  for (let u = start; u;) {
    if (chain.has(u)) break;
    chain.add(u);
    const j = nodes.get(u).j;
    const next = j.parentUuid || j.logicalParentUuid || null;
    if (next && !nodes.has(next)) return lines;
    u = next;
  }
  const side = new Map(); // uuid -> true when an off-chain line is only a side line
  const sideOk = (start) => {
    const path = [];
    let ok = false;
    for (let u = start; ; u = nodes.get(u).j.parentUuid) {
      if (chain.has(u)) { ok = true; break; }
      if (side.has(u)) { ok = side.get(u); break; }
      const n = nodes.get(u);
      if (!n || !sideKind(n.j)) break;
      path.push(u);
    }
    path.forEach((u) => side.set(u, ok));
    return ok;
  };
  // Chain order, and which lines have children, for the childless-prompt rule.
  const order = [];
  const seen = new Set();
  for (let u = start; u && !seen.has(u) && nodes.has(u); u = nodes.get(u).j.parentUuid || nodes.get(u).j.logicalParentUuid || null) { seen.add(u); order.push(u); }
  order.reverse();
  const pos = new Map(order.map((u, k) => [u, k]));
  const hasChild = new Set();
  nodes.forEach((n) => { if (n.j.parentUuid) hasChild.add(n.j.parentUuid); });
  // The chain line a childless prompt hangs off (directly or through side lines).
  const anchorOf = (j) => {
    let u = j.parentUuid;
    for (let hops = 0; u && !pos.has(u) && hops < 10000; hops++) {
      const n = nodes.get(u);
      if (!n || !sideKind(n.j)) return null;
      u = n.j.parentUuid;
    }
    return pos.has(u) ? u : null;
  };
  const orphanPrompt = (j) => {
    if (!isPrompt(j) || hasChild.has(j.uuid)) return false;
    const anchor = anchorOf(j);
    if (!anchor) return false;
    for (let k = pos.get(anchor) + 1; k < order.length; k++) {
      const next = nodes.get(order[k]).j;
      if (next.type !== 'user' && next.type !== 'assistant') continue;
      return !isPrompt(next);
    }
    return false;
  };
  return lines.filter((l, i) => {
    const n = byIndex.get(i);
    if (!n) return true;
    const { j } = n;
    if (j.isSidechain || chain.has(j.uuid)) return true;
    return (j.type === 'user' || j.type === 'assistant') && (sideOk(j.uuid) || orphanPrompt(j));
  });
}

// Conversation history as chat events, so a resumed session shows what came before.
// `untilUuid` ends the conversation at the line with that uuid (a pending fork or
// rewind shows the stored conversation up to its cut point); without it the
// newest chain is shown.
function readHistory(file, untilUuid) {
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return { events: [], usage: null, todos: new TodoTracker() }; }
  lines = branchLines(lines, untilUuid);
  const { events, usage, todos } = linesToEvents(lines, null, { n: 0 });
  const subs = subagentEvents(file);
  if (!subs.size) return { events, usage, todos };
  return { events: events.flatMap((e) => (e.type === 'tool' && subs.has(e.id) ? [e, ...subs.get(e.id)] : [e])), usage, todos };
}

// ---------------------------------------------------------------------------
// Tool display
// ---------------------------------------------------------------------------
function base(p) { return String(p || '').split(/[\\/]/).pop(); }

function toolSummary(name, input = {}) {
  switch (name) {
    case 'Bash': case 'PowerShell': return input.command;
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': return base(input.file_path);
    case 'NotebookEdit': return base(input.notebook_path);
    case 'Glob': case 'Grep': return input.pattern;
    case 'WebFetch': return input.url;
    case 'WebSearch': return input.query;
    case 'Task': case 'Agent': return input.description;
    case 'TodoWrite': return Array.isArray(input.todos) ? `${input.todos.length} items` : '';
    case 'TaskCreate': return input.subject;
    case 'TaskUpdate': return [input.taskId && `#${input.taskId}`, input.status || input.subject].filter(Boolean).join(' ');
    default: return Object.values(input).find((x) => typeof x === 'string') || '';
  }
}

// Generic tool kind (see src/agents/index.js) from Claude's tool name.
const TOOL_KINDS = {
  Read: 'read',
  Grep: 'search', Glob: 'search',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Bash: 'exec', PowerShell: 'exec',
  WebFetch: 'web', WebSearch: 'web',
  Task: 'subagent', Agent: 'subagent',
  TodoWrite: 'todo', TaskCreate: 'todo', TaskUpdate: 'todo', TaskGet: 'todo', TaskList: 'todo',
  AskUserQuestion: 'question',
};
const toolKind = (name) => TOOL_KINDS[name] || 'other';

// Events of a subagent carry the id of the Task tool call that launched it.
const tagged = (ev, parent) => (parent ? { ...ev, parent } : ev);

// File edits as generic diffs (see src/agents/index.js). Edit/MultiEdit carry only
// the replaced fragments; Write carries the whole new content (old one unknown).
function toolDiffs(name, input = {}) {
  const path = input.file_path;
  if (!path) return null;
  if (name === 'Edit' && typeof input.new_string === 'string') {
    return [{ path, oldText: input.old_string || '', newText: input.new_string, snippet: true }];
  }
  if (name === 'MultiEdit' && Array.isArray(input.edits)) {
    return input.edits.map((e) => ({ path, oldText: e.old_string || '', newText: e.new_string || '', snippet: true }));
  }
  if (name === 'Write' && typeof input.content === 'string') return [{ path, oldText: null, newText: input.content }];
  return null;
}

function toolEvent(block, parent) {
  // The question card draws this one, not a tool row.
  if (block.name === 'AskUserQuestion') return questionEvent(block.id, block.input, null);
  const diffs = toolDiffs(block.name, block.input);
  return tagged({
    ...(diffs ? { diffs } : {}),
    type: 'tool',
    id: block.id,
    name: block.name,
    kind: toolKind(block.name),
    summary: String(toolSummary(block.name, block.input) || '').split('\n')[0],
    input: block.input || {},
  }, parent);
}

function questionEvent(id, input, requestId) {
  const questions = ((input && input.questions) || []).map((q) => ({
    question: String(q.question || ''),
    header: String(q.header || ''),
    multiSelect: !!q.multiSelect,
    options: (q.options || []).map((o) => ({ label: String(o.label || ''), description: String(o.description || '') })),
  }));
  return { type: 'question', id, requestId, questions };
}

function suggestionLabel(s) {
  if (s.type === 'setMode' && s.mode === 'acceptEdits') return 'Allow all edits this session';
  if (s.type === 'setMode') return `Switch to ${s.mode} mode`;
  if (s.type === 'addRules' && Array.isArray(s.rules)) {
    const r = s.rules.map((x) => x.toolName + (x.ruleContent ? `(${x.ruleContent})` : '')).join(', ');
    return `Always allow ${r}`.slice(0, 80);
  }
  if (s.type === 'addDirectories') return 'Allow this folder';
  return null;
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------
class ClaudeChat {
  // opts: { command, cwd, env, sessionId, model, effort, mode, tempImageDir, inlineImages, onEvent, onExit }
  constructor(opts) {
    this.opts = opts;
    this.emit = opts.onEvent;
    this.proc = null;
    this.buf = '';
    this.inflight = false;          // a user message is written and its turn has not ended
    this.stacked = false;           // a second one was written meanwhile
    this.heldEnd = null;
    this.pending = new Map();      // our control request id -> { resolve, reject }
    this.permissions = new Map();  // their request id -> can_use_tool request
    this.streamed = new Set();     // message ids whose text arrived as deltas
    this.currentMessages = new Map(); // parent tool id ('' = main agent) -> message id being streamed
    this.streamedThinking = new Set();
    this.supportsImage = opts.inlineImages !== false;
    this.todos = new TodoTracker();
  }

  get sessionId() { return this.opts.sessionId; }

  start() {
    const { command, cwd, env, model, effort, mode } = this.opts;
    let sessionId = this.opts.sessionId || crypto.randomUUID();
    this.opts.sessionId = sessionId;
    const file = transcriptPath(cwd, sessionId);
    // A fork whose first turn has not run yet has no transcript of its own: it
    // reads the source's, cut at the fork point, until the CLI writes the copy.
    const pending = !file && this.opts.fork;
    const forkSource = pending ? transcriptPath(cwd, pending.from) : null;
    // A rewind not yet written by a turn: resume at its cut point (see rewind()).
    const cut = file ? pendingCut(file, this.opts.rewind) : null;

    const shell = /\.(cmd|bat)$/i.test(command);
    const args = [
      '-p',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      // Permission prompts come back to us as control_request/can_use_tool.
      '--permission-prompt-tool', 'stdio',
      // Lets set_permission_mode switch to bypassPermissions (Full access) in a
      // running session; without it that request fails with bypass_not_launched.
      '--allow-dangerously-skip-permissions',
      // Without this the thinking blocks arrive empty (signature only).
      '--settings', shell ? `"${thinkingSettingsFile()}"` : thinkingSettingsFile(),
      ...(file ? ['--resume', sessionId, ...(cut ? ['--resume-session-at', cut] : [])] : forkArgs(pending, sessionId) || ['--session-id', sessionId]),
    ];
    args.push('--permission-mode', cliMode(mode, command));
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);

    this.emit({ type: 'session', id: sessionId });
    if (file || forkSource) {
      const history = readHistory(file || forkSource, file ? cut : pending.at);
      if (history.events.length) this.emit({ type: 'history', events: history.events });
      this.todos = history.todos;
      const size = history.usage && contextWindows.get(history.usage.model);
      if (size) this.emit({ type: 'usage', used: history.usage.used, size });
    }

    // claude.exe (native installer) spawns directly; an npm install is a
    // claude.cmd shim, which Windows only runs through a shell.
    // Headless runs have no todo tools unless asked (see TodoTracker);
    // CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS is stripped from shared shellEnv()
    // for terminals, so headless chat opts back in to receive idle notifications.
    const proc = spawn(command, args, {
      cwd,
      env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1', ...env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
      windowsHide: true,
      shell,
    });
    this.proc = proc;
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this.read(chunk));
    let stderr = '';
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const finish = (code, error) => {
      if (this.proc !== proc) return;
      this.proc = null;
      clearTimeout(this.idleTimer);
      this.rejectPending('Claude Code exited');
      this.opts.onExit({ code, error, stderr: stderr.trim() });
    };
    proc.on('error', (err) => finish(null, err.code === 'ENOENT'
      ? `Could not find "${command}". Install Claude Code or set "claudeCommand" in config.json.`
      : err.message));
    proc.on('exit', (code) => finish(code, null));
    proc.stdin.on('error', () => { /* exit handler reports it */ });

    // Command list, models and starting mode for the chat bar and "/" menu.
    this.request('initialize').then((r) => this.emit(this.meta(r))).catch(() => {});
  }

  meta(r) {
    const models = (r.models || []).map((m) => ({
      value: m.value,
      label: m.displayName || m.value,
      description: m.description || '',
      resolved: m.resolvedModel,
      efforts: m.supportsEffort ? (m.supportedEffortLevels || []) : [],
      autoMode: !!m.supportsAutoMode,
    }));
    const mode = r.current_permission_mode || this.opts.mode || 'default';
    return {
      type: 'meta',
      models,
      model: this.opts.model || 'default',
      effort: this.opts.effort || '',
      modes: MODES,
      mode,
      commands: (r.commands || []).map((c) => ({
        name: c.name,
        description: c.description || '',
        hint: c.argumentHint || '',
        aliases: c.aliases || [],
        kind: c.builtin ? 'command' : 'skill',
      })),
    };
  }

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

  handle(msg) {
    // Answers to our own control requests settle the request's promise.
    if (msg.type === 'control_response') {
      const res = msg.response || {};
      const p = this.pending.get(res.request_id);
      if (p) {
        this.pending.delete(res.request_id);
        if (res.subtype === 'success') p.resolve(res.response || {});
        else p.reject(new Error(res.error || 'control request failed'));
      }
      return;
    }
    // A subagent's messages carry the id of the Task tool call that launched it.
    const parent = msg.parent_tool_use_id || null;
    if (parent && (msg.type === 'system' || msg.type === 'result')) return;

    switch (msg.type) {
      case 'system':
        if (msg.subtype === 'init') {
          this.emit({ type: 'info', model: msg.model, cwd: msg.cwd });
          if (msg.permissionMode) this.emit({ type: 'mode', mode: msg.permissionMode });
          if (msg.model) this.emit({ type: 'model_resolved', resolved: msg.model });
          if (Array.isArray(msg.terminal_slash_commands)) this.emit({ type: 'term_only', names: msg.terminal_slash_commands });
        } else if (msg.subtype === 'status' && msg.status === 'compacting') {
          this.emit({ type: 'status', text: 'Compacting conversation…' });
        } else if (msg.subtype === 'session_state_changed') {
          if (msg.state === 'idle') this.flushTurnEnd();
          else this.cancelHeldEnd();
        }
        break;

      case 'stream_event': {
        this.cancelHeldEnd();
        const ev = msg.event || {};
        const cur = this.currentMessages;
        if (ev.type === 'message_start') cur.set(parent || '', ev.message && ev.message.id);
        else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'text_delta') {
          const mid = cur.get(parent || '');
          this.streamed.add(mid);
          this.emit(tagged({ type: 'text', key: `${mid}:${ev.index}`, delta: ev.delta.text }, parent));
        } else if (ev.type === 'content_block_delta' && ev.delta && ev.delta.type === 'thinking_delta') {
          if (ev.delta.thinking) {
            this.streamedThinking.add(cur.get(parent || ''));
            this.emit(tagged({ type: 'reasoning', key: `${cur.get(parent || '')}:${ev.index}`, delta: ev.delta.thinking }, parent));
          }
        } else if (ev.type === 'content_block_start' && ev.content_block) {
          if (ev.content_block.type === 'thinking') this.emit({ type: 'status', text: 'Thinking…' });
          else if (ev.content_block.type === 'text') this.emit({ type: 'status', text: 'Writing…' });
        }
        break;
      }

      case 'assistant': {
        this.cancelHeldEnd();
        const m = msg.message || {};
        if (!parent && m.usage && m.model !== '<synthetic>') this.lastRequest = { used: usedTokens(m.usage), model: m.model };
        (m.content || []).forEach((block, i) => {
          if (block.type === 'tool_use') {
            this.emit(toolEvent(block, parent));
            if (!parent && this.todos.use(block)) this.emit(this.todos.event());
            this.emit({ type: 'status', text: `Running ${block.name}…` });
          } else if (block.type === 'thinking' && block.thinking && !this.streamedThinking.has(m.id)) {
            this.emit(tagged({ type: 'reasoning', key: `${m.id}:full${i}`, text: block.thinking }, parent));
          } else if (block.type === 'text' && block.text && !this.streamed.has(m.id)) {
            // Slash-command output is synthetic text, not markdown from the model.
            this.emit(tagged({ type: 'text', key: `${m.id}:full${i}`, text: block.text, plain: m.model === '<synthetic>' }, parent));
          }
        });
        break;
      }

      case 'user': {
        this.cancelHeldEnd();
        const content = msg.message && msg.message.content;
        if (Array.isArray(content)) {
          content.forEach((b) => {
            if (b.type === 'tool_result') {
              const output = contentText(b.content);
              this.emit(tagged({ type: 'tool_result', id: b.tool_use_id, error: !!b.is_error, output }, parent));
              if (!parent && this.todos.result(b.tool_use_id, output, !!b.is_error)) this.emit(this.todos.event());
            }
          });
        }
        this.emit({ type: 'status', text: 'Working…' });
        break;
      }

      case 'control_request':
        this.cancelHeldEnd();
        if (msg.request && msg.request.subtype === 'can_use_tool') this.permission(msg);
        break;

      case 'result':
        this.permissions.clear();
        Object.entries(msg.modelUsage || {}).forEach(([model, u]) => {
          if (u.contextWindow) contextWindows.set(model, u.contextWindow);
        });
        if (this.lastRequest && contextWindows.get(this.lastRequest.model)) {
          this.emit({ type: 'usage', used: this.lastRequest.used, size: contextWindows.get(this.lastRequest.model) });
        }
        this.endTurn(msg.is_error ? (msg.result || `Error: ${msg.subtype}`) : null);
        break;

      default:
        break;
    }
  }

  permission(msg) {
    const req = msg.request;
    this.permissions.set(msg.request_id, req);
    if (req.tool_name === 'AskUserQuestion') {
      this.emit(questionEvent(req.tool_use_id, req.input, msg.request_id));
      return;
    }
    const options = [{ id: 'allow', label: 'Allow', kind: 'allow', primary: true }];
    (req.permission_suggestions || []).forEach((s, i) => {
      const label = suggestionLabel(s);
      if (label) options.push({ id: `s${i}`, label, kind: 'allow' });
    });
    options.push({ id: 'deny', label: 'Deny', kind: 'deny' });
    const detail = toolSummary(req.tool_name, req.input) || req.description || '';
    this.emit({
      type: 'permission',
      requestId: msg.request_id,
      title: `Allow ${req.display_name || req.tool_name}?`,
      detail: detail.length > 1200 ? detail.slice(0, 1200) + '…' : detail,
      options,
    });
  }

  respondPermission(requestId, optionId) {
    const req = this.permissions.get(requestId);
    if (!req) return;
    this.permissions.delete(requestId);
    let response;
    if (optionId === 'deny') {
      response = { behavior: 'deny', message: 'The user denied this action.' };
    } else {
      response = { behavior: 'allow', updatedInput: req.input || {} };
      const s = /^s(\d+)$/.exec(optionId) && (req.permission_suggestions || [])[Number(optionId.slice(1))];
      if (s) {
        response.updatedPermissions = [s];
        if (s.type === 'setMode') this.emit({ type: 'mode', mode: s.mode });
      }
    }
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  // answers: { "<question text>": "<chosen label | typed text | labels joined by ', '>" }
  // goes back as updatedInput.answers (verified against claude 2.1.347); null = the
  // user skipped everything, which Claude reads as a denial with a reason.
  respondQuestion(requestId, answers) {
    const req = this.permissions.get(requestId);
    if (!req) return;
    this.permissions.delete(requestId);
    const response = answers && Object.keys(answers).length
      ? { behavior: 'allow', updatedInput: { ...(req.input || {}), answers } }
      : { behavior: 'deny', message: 'The user skipped the question without answering.' };
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } });
  }

  write(obj) {
    if (!this.proc) return false;
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }

  // Control requests used here (verified against claude 2.1.x): initialize,
  // interrupt, set_model {model}, set_permission_mode {mode},
  // apply_flag_settings {settings:{effortLevel}} (null = model default).
  request(subtype, payload = {}) {
    if (!this.proc) return Promise.reject(new Error('Claude Code is not running'));
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ type: 'control_request', request_id: id, request: { subtype, ...payload } });
    });
  }

  rejectPending(reason) {
    this.pending.forEach(({ reject }) => reject(new Error(reason)));
    this.pending.clear();
  }

  // A message written while a turn runs is either folded into that turn (one
  // `result`) or run as a follow-up turn (two `result`s), depending on timing.
  // The reply is not known in advance, so with several messages in flight
  // turn_end waits for the CLI's `session_state_changed: idle`.
  endTurn(error) {
    if (!this.stacked) { this.inflight = false; this.emit({ type: 'turn_end', error }); return; }
    this.heldEnd = { error };
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.flushTurnEnd(), 4000); // idle never came: do not stay busy forever
  }

  cancelHeldEnd() {
    if (!this.heldEnd) return;
    clearTimeout(this.idleTimer);
    this.heldEnd = null;
  }

  flushTurnEnd() {
    clearTimeout(this.idleTimer);
    const end = this.heldEnd;
    if (!end) return;
    this.heldEnd = null;
    this.stacked = false;
    this.inflight = false;
    this.emit({ type: 'turn_end', error: end.error });
  }

  send(text, images = []) {
    if (this.inflight) { this.stacked = true; this.cancelHeldEnd(); } // a result held for idle is no longer the last one
    this.inflight = true;
    const imgs = Array.isArray(images) ? images.filter((i) => i && i.data) : [];
    if (!imgs.length) return this.write({ type: 'user', message: { role: 'user', content: text } });
    const inline = [];
    const fallback = [];
    for (const img of imgs) {
      const type = typeof img.mediaType === 'string' ? img.mediaType.toLowerCase() : '';
      if (this.supportsImage && INLINE_IMAGE_TYPES.has(type)) inline.push({ mediaType: type, data: img.data });
      else fallback.push(img);
    }
    const body = fallback.length ? withImagePaths(text, saveTempImages(fallback, this.opts.tempImageDir)) : text;
    if (!inline.length) return this.write({ type: 'user', message: { role: 'user', content: body } });
    const content = inline.map((i) => ({ type: 'image', source: { type: 'base64', media_type: i.mediaType, data: i.data } }));
    if (body) content.push({ type: 'text', text: body });
    return this.write({ type: 'user', message: { role: 'user', content } });
  }

  interrupt() {
    this.permissions.clear();
    return this.request('interrupt').catch(() => {});
  }

  setModel(value) { return this.request('set_model', { model: value || 'default' }); }
  setEffort(level) { return this.request('apply_flag_settings', { settings: { effortLevel: level || null } }); }
  setMode(mode) { return this.request('set_permission_mode', { mode }); }

  stop() {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    clearTimeout(this.idleTimer);
    this.heldEnd = null;
    this.rejectPending('Session stopped');
    try { p.stdin.end(); } catch { /* ignore */ }
    try { p.kill(); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// Fork
// ---------------------------------------------------------------------------
// `claude --resume <src> --fork-session --resume-session-at <assistant uuid>
// --session-id <new>` copies the conversation up to that message into a new
// session (probed, see CLAUDE.md). The CLI only writes the copy when the fork
// runs its first turn, so the tab carries { from, at } until the transcript exists.
function forkArgs(fork, sessionId) {
  if (!fork || !fork.from || !fork.at) return null;
  return ['--resume', fork.from, '--fork-session', '--resume-session-at', fork.at, '--session-id', sessionId];
}

const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();

// Fork point for the index-th assistant text of the chat (the renderer counts
// the same blocks: one per text block, in order). The transcript is the source
// of truth, so the text is checked and a drifted index is corrected by content.
function fork({ cwd, sessionId, fork: pending, rewind: rw, index, text }) {
  const own = transcriptPath(cwd, sessionId);
  const sourceId = own ? sessionId : (pending && pending.from);
  const file = own || (pending && transcriptPath(cwd, pending.from));
  if (!file || !sourceId) throw new Error('This conversation has no saved history yet.');
  const texts = readHistory(file, own ? pendingCut(file, rw) : pending.at).events.filter((e) => e.type === 'text' && !e.parent);
  const want = normText(text);
  let hit = texts[index] && !texts[index].plain && normText(texts[index].text) === want ? texts[index] : null;
  if (!hit) hit = [...texts].reverse().find((e) => !e.plain && e.uuid && normText(e.text) === want) || null;
  if (!hit || !hit.uuid) throw new Error('Could not find that response in the saved conversation.');
  return { sessionId: crypto.randomUUID(), fork: { from: sourceId, at: hit.uuid } };
}

// ---------------------------------------------------------------------------
// Rewind
// ---------------------------------------------------------------------------
// "Rewind to a message" = the same flags as a fork without forking: restart the
// chat with `--resume <same id> --resume-session-at <uuid of the line just before
// the rewound user message>`. Probed (claude 2.1.347, see CLAUDE.md): the next
// turn only sees the conversation up to that line and writes onto the same .jsonl
// as a new branch. The tab keeps { at, leaf } until that turn is written: `leaf`
// is the newest line when the rewind was made, so the rewind is still pending
// while it is the newest line, and committed (the new branch is the history) once
// a newer one exists. Interactive `claude --resume --resume-session-at` ignores the
// flag, so a pending rewind must not be opened in the terminal (rewindPending).
function fileLeaf(file) {
  let lines;
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); } catch { return null; }
  return leafOf(parseNodes(lines).nodes);
}

// The cut point while the rewind is pending, else null.
function pendingCut(file, rw) {
  if (!rw || !rw.at || !file) return null;
  return fileLeaf(file) === rw.leaf ? rw.at : null;
}

function rewindPending({ cwd, sessionId, rewind: rw }) {
  const file = transcriptPath(cwd, sessionId);
  return !!(file && pendingCut(file, rw));
}

// The index-th user message of the shown chat (the renderer counts the same
// rows; the text is checked and a drifted index is corrected by content).
// Returns what the tab needs: { text, images, patch } where patch holds the tab
// fields to set (undefined clears).
function rewind({ cwd, sessionId, fork: pending, rewind: rw, index, text }) {
  const own = transcriptPath(cwd, sessionId);
  const file = own || (pending && transcriptPath(cwd, pending.from));
  if (!file) throw new Error('This conversation has no saved history yet.');
  const users = readHistory(file, own ? pendingCut(file, rw) : pending.at).events.filter((e) => e.type === 'user');
  const want = normText(text);
  let hit = users[index] && normText(users[index].text) === want ? users[index] : null;
  if (!hit) hit = [...users].reverse().find((e) => normText(e.text) === want) || null;
  if (!hit || !hit.uuid) throw new Error('Could not find that message in the saved conversation.');
  const body = { text: hit.text, images: hit.images || [] };
  // First message of the file: nothing before it to cut at, so start a new session.
  if (!hit.parentUuid) return { ...body, patch: { sessionId: crypto.randomUUID(), fork: undefined, rewind: undefined, sessionTitle: null } };
  if (!own) return { ...body, patch: { fork: { from: pending.from, at: hit.parentUuid } } };
  return { ...body, patch: { rewind: { at: hit.parentUuid, leaf: fileLeaf(file) } } };
}

// `--permission-mode` value for an app mode id. Without the flag an interactive
// claude starts in whatever the account defaults to (auto on 2.1.347), not in
// ask mode, so every mode is passed explicitly. The CLI renamed ask mode
// "default" to "manual" (its --help lists "manual", not "default"); 2.1.347 still
// accepts "default" as an alias. Use "manual" when this CLI's help lists it,
// else "default" (older CLIs). The app keeps `default` as its own id.
const manualSupport = new Map();
function cliMode(mode, command) {
  const m = mode || 'default';
  if (m !== 'default') return m;
  const cmd = command || 'claude';
  if (!manualSupport.has(cmd)) {
    let ok = false;
    try {
      const out = require('child_process').execFileSync(cmd, ['--help'], { encoding: 'utf8', timeout: 8000, windowsHide: true, shell: /\.(cmd|bat)$/i.test(cmd), stdio: ['ignore', 'pipe', 'ignore'] });
      const i = out.indexOf('--permission-mode');
      ok = i >= 0 && /"manual"/.test(out.slice(i, i + 400));
    } catch { /* keep the old name */ }
    manualSupport.set(cmd, ok);
  }
  return manualSupport.get(cmd) ? 'manual' : 'default';
}

// Interactive CLI command for the terminal view, continuing the same session.
function terminalArgs({ cwd, sessionId, model, effort, mode, fork: forkSpec, command }) {
  const args = transcriptPath(cwd, sessionId) ? ['--resume', sessionId] : forkArgs(forkSpec, sessionId) || ['--session-id', sessionId];
  args.push('--permission-mode', cliMode(mode, command));
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  return args;
}

module.exports = {
  id: 'claude',
  label: 'Claude Code',
  shortLabel: 'Claude',
  configKeys: { command: 'claudeCommand', model: 'chatModel', effort: 'chatEffort', mode: 'chatPermissionMode' },
  defaultCommand: 'claude',
  newSessionId: () => crypto.randomUUID(),
  Chat: ClaudeChat,
  forkAt: 'any',
  fork,
  rewind,
  rewindPending,
  terminalArgs,
  detectSession,
  listSessions,
};
