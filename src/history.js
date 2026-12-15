'use strict';

// Conversation lists for the picker (Recent and search), per agent and folder.
// Listing belongs to each adapter (`listSessions`, see agents/index.js); this
// module only caches. Claude reads transcripts and answers in milliseconds,
// Antigravity starts `agy acp` and takes seconds, so the renderer asks per
// agent and shows each list when it arrives. Nothing here is awaited by the
// picker's own open path.

const path = require('path');
const agents = require('./agents');

const TTL_MS = 30 * 1000;
const MAX_ITEMS = 50;

function createHistory({ getConfig, env }) {
  const cache = new Map(); // "agent|folder" -> { at, promise }

  const keyOf = (agent, folder) => `${agent}|${path.resolve(folder).replace(/[\\/]+$/, '').toLowerCase()}`;

  // `force` skips the cache (a test, or a future refresh button).
  function list(agentId, folder, force = false) {
    const agent = agents.get(agentId);
    if (!agent || !agent.listSessions || typeof folder !== 'string' || !folder) return Promise.resolve([]);
    const key = keyOf(agentId, folder);
    const hit = cache.get(key);
    if (hit && !force && Date.now() - hit.at < TTL_MS) return hit.promise;
    const c = getConfig();
    const promise = agent.listSessions({
      command: c[agent.configKeys.command] || agent.defaultCommand,
      cwd: path.resolve(folder),
      env: env(),
    }).then((items) => items
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, MAX_ITEMS)
      .map((s) => ({ ...s, agent: agentId })))
      .catch((err) => {
        // A failed listing must not be remembered for 30 s (agy may just be slow to start).
        if (cache.get(key) === entry) cache.delete(key);
        console.error(`History for ${agentId} failed:`, err.message);
        return [];
      });
    const entry = { at: Date.now(), promise };
    cache.set(key, entry);
    return promise;
  }

  // A conversation was created or written in this folder: the next list() asks again.
  function invalidate(agentId, folder) {
    if (typeof folder === 'string' && folder) cache.delete(keyOf(agentId, folder));
  }

  return { list, invalidate };
}

module.exports = { createHistory };
