'use strict';

// Chat agents. Each adapter module exports:
//   id, label, shortLabel, defaultCommand
//   configKeys { command, model, effort, mode }   keys in config.json
//   Chat         class: new Chat({ command, cwd, env, sessionId, fork, ignoreSessions, model, effort, mode,
//                                  detectSince, tempImageDir, inlineImages, onEvent, onExit })
//                with start(), send(text, images?), interrupt(), respondPermission(id, optionId), respondQuestion(id, answers) (Claude only),
//                setModel(v), setEffort(v), setMode(id), stop()
//                `images` is optional [{ mediaType, data }] (raw base64 without data: prefix);
//                adapters send native image blocks when supported, else save temp files via agents/images.js.
//   terminalArgs({ cwd, sessionId, model, effort, mode, fork, command })  CLI args that continue
//                the same conversation in the terminal view
//   forkAt       optional: 'any' (cut at any response) | 'last' (latest response only) | null
//   fork({ cwd, sessionId, fork, chat, index, text })  optional; returns (or Promise of)
//                { sessionId, fork? } for a new Chat tab continuing a copy of the conversation
//   rewind({ cwd, sessionId, fork, rewind, index, text })  optional (Claude only); the index-th user message
//                of the shown chat -> { text, images, patch } where patch holds the tab fields to set
//                (sessionId, fork, rewind; undefined clears). rewindPending({ cwd, sessionId, rewind }) is
//                true while the rewind is not yet written by a turn (the terminal must not open then).
//                Agents without rewind() get no Rewind action.
//   detectSession(cwd, currentId, sinceMs) | null
//   newSessionId()  id for a new conversation, or null if the agent assigns it
//   listSessions({ command, cwd, env })  optional; Promise of the conversations of
//                one folder, [{ id, title, updatedAt (ms), firstMessage? }], for the
//                picker's Recent list and search (src/history.js caches it)
//
// Chat events sent to the renderer (onEvent):
//   session {id}                 conversation id in use (save it on the tab)
//   meta {models, model, effort, modes, mode, commands}
//   history {events}             earlier conversation, rendered without animation
//   user {text, images?}         a user message (history only); optional images [{ mediaType, data }]
//   text {key, delta | text, plain?, parent?}   assistant text, streamed or whole
//   reasoning {key, delta | text, parent?}   the agent's thinking, streamed or whole. Same
//                                shape as text; the transcript shows it as a
//                                collapsed block. Skip empty reasoning.
//   status {text}                what the agent is doing right now
//   tool {id, name, kind, summary, input, parent?} / tool_result {id, error, output, parent?}
//                                parent (also on text): id of the subagent tool call whose own
//                                activity this is; absent for the main agent. Always sent after
//                                the tool event of that parent.
//                                kind: read | search | edit | exec | web | subagent |
//                                todo | question | other. Claude maps tool names,
//                                Antigravity maps the ACP tool kind. The transcript
//                                groups consecutive tools between two texts by kind.
//                                A file edit may carry diffs:[{path, oldText, newText,
//                                snippet}] on the tool event (Claude: from the tool
//                                input) or on its tool_result (Antigravity: ACP diff
//                                content, only sent when the call completes). oldText
//                                null = new file; snippet = fragment, not whole file.
//   question {id, requestId, questions:[{question, header, multiSelect, options:[{label, description}]}]}
//                                 a question for the user; requestId is null in history. Answered
//                                 through respondQuestion(requestId, {question: answer} | null)
//   permission {requestId, title, detail, options:[{id,label,kind,primary}]}
//   todos {items:[{text, status, active?}]}   the agent's task list, always the whole list
//                                (the last one wins, also in history). status: pending |
//                                in_progress | completed; active = present-tense label
//                                of the task while it runs. Claude: TaskCreate/TaskUpdate
//                                (or TodoWrite); Antigravity: ACP `plan` or its update_steps tool.
//   usage {used, size}           context window fill in tokens: what the next request
//                                will carry, and the window size. Not sent while unknown.
//   mode {mode} / model_resolved {resolved} / commands {commands} / term_only {names}
//   info {model, cwd} / title {title} / notice {text, error}
//   turn_end {error, stopped}

const claude = require('./claude');
const antigravity = require('./antigravity');

const AGENTS = { claude, antigravity };

module.exports = { AGENTS, get: (id) => AGENTS[id] || null };
