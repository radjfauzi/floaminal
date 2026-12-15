'use strict';

// Chat agents. Each adapter module exports:
//   id, label, shortLabel, defaultCommand
//   configKeys { command, model, effort, mode }   keys in config.json
//   Chat         class: new Chat({ command, cwd, env, sessionId, model, effort, mode,
//                                  detectSince, onEvent, onExit })
//                with start(), send(text), interrupt(), respondPermission(id, optionId), respondQuestion(id, answers) (Claude only),
//                setModel(v), setEffort(v), setMode(id), stop()
//   terminalArgs({ cwd, sessionId, model, effort, mode })  CLI args that continue
//                the same conversation in the terminal view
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
//   user {text}                  a user message (history only)
//   text {key, delta | text, plain?, parent?}   assistant text, streamed or whole
//   status {text}                what the agent is doing right now
//   tool {id, name, kind, summary, input, parent?} / tool_result {id, error, output, parent?}
//                                parent (also on text): id of the subagent tool call whose own
//                                activity this is; absent for the main agent. Always sent after
//                                the tool event of that parent.
//                                kind: read | search | edit | exec | web | subagent |
//                                todo | question | other. Claude maps tool names,
//                                Antigravity maps the ACP tool kind. The transcript
//                                groups consecutive tools between two texts by kind.
//   question {id, requestId, questions:[{question, header, multiSelect, options:[{label, description}]}]}
//                                 a question for the user; requestId is null in history. Answered
//                                 through respondQuestion(requestId, {question: answer} | null)
//   permission {requestId, title, detail, options:[{id,label,kind,primary}]}
//   mode {mode} / model_resolved {resolved} / commands {commands} / term_only {names}
//   info {model, cwd} / title {title} / notice {text, error}
//   turn_end {error, stopped}

const claude = require('./claude');
const antigravity = require('./antigravity');

const AGENTS = { claude, antigravity };

module.exports = { AGENTS, get: (id) => AGENTS[id] || null };
