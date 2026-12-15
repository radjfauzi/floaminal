# Floating Terminal: project state

Windows 10 2004+/11 terminal that floats always-on-top and is excluded from screen capture. Tabs of agent conversations (Claude Code, Antigravity) shown as chat or terminal, plus plain shell tabs. User docs, hotkeys, and config keys: `README.md`.

## Status (2026-12-03)

- v1.3.0 released: https://github.com/radjfauzi/floating-terminal/releases/tag/v1.3.0 (repo is **public**, as are its issues and releases). It ships tabs, chat view, Antigravity and open-in-folder.
- Working: floating window, capture exclusion (verified via GDI screenshot), global toggle hotkey, tray menu, hotkey help overlay (`F1` / `?`), NSIS installer.
- Not yet tested: exclusion inside Zoom/Teams/Meet. Help overlay checked visually 2026-11-24.
- 2026-11-24: **tabs + chat view + Antigravity**. Each tab = one conversation (or a plain shell); an agent tab switches between chat and terminal on the same session. Tested in an isolated instance: Claude and Antigravity chat (streaming, tool cards, permissions, model/effort/mode), chat→terminal→chat handover both agents (history shown, agent remembers both sides), restart restores tabs and conversations, shell tab, tab hotkeys, no leftover processes after quit.
- 2026-12-03: **open in folder**. Tabs carry an optional `cwd` (`cwdOf(t)` in tabs.js; label `PowerShell · <folder>`). A folder in argv (startup or `second-instance`) opens a new plain shell tab there, always a new tab (user's choice). Tray toggle `explorerMenu` writes `HKCU\Software\Classes\Directory\{shell,Background\shell}\FloatingTerminal` with command `"<exe>" ["<appdir>"] "%V\."`; tested in an isolated instance (startup + second instance), test keys removed.
- 2026-12-15: **Orca-style UI work in progress** on branch `orca-ui` (not merged to `main`). Spec = GitHub issue #1; tickets = its sub-issues #2–#23 (milestones v1.4.0 / v1.5.0, label `ready-for-agent`, native "blocked by" edges). Workers implement tickets in separate worktrees; each ticket is verified before it is merged into `orca-ui`. Commit/push to `main` and releases only after the user's OK.
- Ideas the user declined for now: answer-style system prompt (`claude --append-system-prompt ...`), `cwd` pointing at a meeting-materials folder, minimize-to-floating-icon that tucks into the screen edge (built on 2026-11-19, then removed at the user's request).
- v1.1.0 changes: vertical window docked bottom-right, fix for the cut-off last row, fade on show/hide. v1.1.1: monochrome mode (default on, tray toggle restarts the session), fix black frame around the terminal. v1.2.0: start with Windows (tray toggle, `startWithWindows`). User config has `startupCommand: ""` (plain PowerShell; no longer read since tabs: use `terminalProfiles`) and `startWithWindows: true`. 2026-11-19: user found all-white text tiring, so monochrome default is now `false` (code + user config).

## Gotchas learned in v1.1.0

- The display runs at 125% scaling. On it, `win.setPosition()` grows the window by a pixel per call, and `setShape()` regions don't scale. Move windows with `setBounds()` and an explicit size.
- Put terminal padding on `.xterm`, not `.terminal`: the fit addon reads the parent's border-box height and subtracts only `.xterm`'s padding.
- A `transparent: true` window with `setContentProtection(true)` is still excluded from GDI capture (checked 2026-11-19).
- The PTY inherits the launcher's environment. Claude Code's PowerShell tool has `NO_COLOR=1`, so an app started from a Claude session looked monochrome while a normal launch did not. `shellEnv()` in `src/tabs.js` now sets or clears `NO_COLOR` / `FORCE_COLOR` explicitly based on `config.monochrome`.

## Design decisions

- **Terminal running the official `claude` CLI, not a custom chat app**: a subscription login may only be used by Claude Code itself. A custom chat UI would need an API key (pay-per-token).
- **Electron + xterm.js + `@lydell/node-pty`**: chosen because `@lydell/node-pty` ships N-API prebuilds for win32-x64, so no C++ build tools or Electron rebuild are needed.
- **Capture exclusion** = `win.setContentProtection(true)` (`WDA_EXCLUDEFROMCAPTURE`). It is applied before first show and re-applied on every show (`src/main.js`). Opacity uses `setOpacity`, not `transparent: true`.
- PTY lives in the main process; the renderer is sandboxed and reaches the PTY, clipboard, and window controls only through `src/preload.js` IPC.

## Tabs and handover (src/tabs.js)

- Main process owns per-tab runtimes (PTY and/or chat process). `tab:set-view` stops the current process; the renderer then mounts the other view, which starts the other process on the same session id. Never two processes on one session (Claude transcripts carry `session-owner`).
- Claude: the app picks the session id. Chat runs `--session-id <id>` (new) or `--resume <id>` (transcript exists); the terminal runs `claude --resume <id>` / `--session-id <id>` with the tab's mode/model/effort. Leaving the terminal, `detectSession` keeps the tab's id if its transcript was written since the terminal started, else takes the newest transcript in the folder (covers `/clear`).
- Antigravity: agy assigns ids (`session/new`). Terminal = `agy --conversation <id> [--mode ...]`. Back in chat, `session/list` picks a conversation updated since the terminal started if the tab's own one was not, then `session/load` replays history as `user_message_chunk` / `agent_message_chunk` / tool updates, collected into one `history` event.
- Tabs persist in `<userData>/tabs.json` (id, agent/profile, view, sessionId, mode, title).
- **Env cleanup** (`SESSION_ENV` in tabs.js): when the app is launched from inside a Claude Code session, variables like `CLAUDE_CODE_CHILD_SESSION` / `CLAUDE_CODE_SESSION_ID` are inherited and a child interactive `claude` turns **transcript saving off**, breaking handover. They are stripped for every agent/terminal process; user config vars (e.g. `CLAUDE_CODE_USE_BEDROCK`) are kept.
- Window-wide keys pass through xterm via `window.isAppKey` (renderer.js). Tab keys are `Ctrl+Shift+T/W` because Claude Code uses `Ctrl+T` in the terminal.

## New-tab picker (src/picker.js, src/catalog.js)

- `src/catalog.js` lists known agent CLIs (id, label, commands, logo path, chat adapter or none). `createCatalog().refresh()` finds installed ones asynchronously (PATH x PATHEXT; `claudeCommand` / `agyCommand` / `agentCommands.<id>` in config.json are used alone) and caches; the picker (IPC `picker:cached` then `picker:refresh`) and the tray read the cache. A Terminal-only agent opens as `{terminalAgent: id}`: a shell tab whose `command` main resolves (the renderer cannot set it).
- Picker slots for later tickets: `data-slot="header"` (folder) and `data-slot="recent"`.

## Agents (src/agents/*.js)

- Adapter contract and the generic chat event list are documented at the top of `src/agents/index.js`. The chat view only knows those events. It is split into parts loaded from `index.html` (order matters): `chat-dom.js` (`el`, `option`), `chat-transcript.js` (messages and cards; a new block type = one entry in its `renderers` map, used by live events and history replay), `chat-composer.js` (textarea, send/stop button, `/` menu and all keys typed in the box), `chat-controls.js` (session dot, model/effort/mode bar, typed `/model` mirroring), `chat-view.js` (wires the three, routes events, font size). Chat colours and fonts are tokens on `:root` in `styles.css`.
- Antigravity (`agy acp`, ACP JSON-RPC, verified with agy 1.5.x): `initialize` → `session/new|load`; `session/prompt` (result `stopReason`); `session/cancel` (notification); `session/set_mode`; `session/set_config_option` (`model`, `thought_level`); permission = agent→client `session/request_permission`, answered `{outcome:{outcome:'selected', optionId}}`. We declare no fs/terminal client capabilities. In default mode agy writes files in the workspace without asking; shell commands ask.
- Not done: agy terminal does not get the chat's model/effort (it uses agy's own defaults); finding a new agy conversation started inside the terminal relies on `session/list` timestamps.

## Claude chat protocol (src/agents/claude.js)

- Spawns `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio` (same approach Orca uses). One long-lived process per conversation; ＋New kills and respawns it.
- Protocol (verified against claude 2.1.x): user turn = `{type:'user',message:{role:'user',content}}`; stop = `{type:'control_request',request:{subtype:'interrupt'}}`; permission prompts arrive as `control_request` `can_use_tool` and are answered with `control_response` `{behavior:'allow',updatedInput,updatedPermissions?}` / `{behavior:'deny',message}`. A turn ends with `type:'result'`.
- Text is rendered from `stream_event` text deltas; tool cards from full `assistant` messages; results from `user` `tool_result` blocks. Messages with `parent_tool_use_id` (sub-agents) are skipped.
- On start the app sends `control_request` `initialize`; its answer (`commands`, `models` with `supportedEffortLevels` / `supportsAutoMode`, `current_permission_mode`) feeds the chat bar and the `/` menu before the first message. `terminal_slash_commands` (Term-only commands) only arrives in each turn's `system/init`.
- Live changes: `set_model {model}`, `set_permission_mode {mode}` (incl. `auto`), `apply_flag_settings {settings:{effortLevel}}` (`null` = model default). Spawn flags `--effort` / `--permission-mode auto` also work. Typed `/model x` and `/effort x` work in headless mode and are session-only.
- Raw HTML in answers is shown as text (marked `html` renderer escapes it), matching the terminal.
- **AskUserQuestion works** (probed 2026-12-15, claude 2.1.347, haiku). It is no longer disabled. After the `assistant` message holding the `tool_use`, a `control_request` `can_use_tool` arrives with `tool_name:'AskUserQuestion'`, `requires_user_interaction:true`, `tool_use_id`, and `input.questions[]` = `{question, header, multiSelect, options:[{label, description}]}`. "Recommended" is not a field: Claude appends ` (Recommended)` to the option label (the card strips it and shows a badge). The answer is `control_response` `{behavior:'allow', updatedInput:{...req.input, answers:{"<question text>": "<answer>"}}}`; the answer is the option label as sent, typed free text, or for `multiSelect` the labels joined by `', '`. Claude then gets the tool result `The user answered: "Q"="A", "Q2"="B". ...` and continues with it (verified: single, multi, free text, two questions in one call). No answers at all (Skip with nothing picked) is sent as `{behavior:'deny', message:'The user skipped the question without answering.'}`; Claude then says so. Partial answers (Skip and submit after question 1) are an `allow` with only the answered questions.
- Question card: `question` chat event `{id: tool_use_id, requestId, questions}` (`requestId` null in history, where `tool_use` and its `tool_result` text are turned into the compact record by parsing `"Q"="A"` pairs). The tool never shows as a tool row. Live, the assistant message draws a static card first and the later `can_use_tool` upgrades it to the interactive one. UI in `src/chat-question.js` (one question at a time, Up/Down move, Enter confirms, typing starts the free-text field), answer via `chat:answer` IPC -> `respondQuestion` on the adapter. Stop / turn end turns an open card into "Cancelled".
- History for a resumed chat is read from `~/.claude/projects/<cwd with non-alphanumerics → '-'>/<id>.jsonl` (`user` / `assistant` lines; terminal slash commands are stored as `<command-name>` tags).
- Terminal PTYs and chat processes start lazily when a tab is first shown.

## Gotchas

- **Folder argv**: `folderFromArgv` skips flags and the app folder (unpacked runs are `electron <appdir> <folder>`). The Explorer command ends in `"%V\."` so a drive root does not end in `\"`. Startup never deletes the menu keys (only the tray toggle does), so a fresh `--user-data-dir` test profile cannot remove them; it rewrites them only when `explorerMenu` is true. Menu `Icon` = the installed exe (it embeds `build/icon.png`), or `build/icon.ico` for unpacked runs (electron.exe has Electron's logo).

- **Electron binary may be missing after `npm install`** (postinstall skipped). Fix: `node node_modules\electron\install.js`.
- **Build config must keep `asarUnpack: node_modules/@lydell/**` and `npmRebuild: false`**: node-pty spawns a worker script and loads `conpty.dll` / `OpenConsole.exe`, and none of these load from inside asar.
- **Single-instance lock**: dev (`npm start`), `dist\win-unpacked`, and the installed app share one lock and one config (`%APPDATA%\floating-terminal\config.json`). Quit the running one (✕ or tray → Quit) before testing another, otherwise the launch only focuses the old window.
- **Testing beside the running app**: `electron . --user-data-dir=<dir>` gives a separate config, lock, and instance (Electron points `userData` at it). Since 2026-12-15 startup skips the "Start with Windows" entry and the Explorer menu entries when `--user-data-dir` is given, so a test copy (even from another folder or worktree) cannot repoint or delete them; before that, a test profile with `startWithWindows: false` deleted the real entry. Seed `<dir>\config.json` from a known test config anyway (e.g. `chatModel: "haiku"` keeps test turns cheap). Add `--remote-debugging-port=9333` to inspect the page over CDP. Always add `--offscreen-test` too: the window is then placed left of every display, never on top and never focused (page stays visible and paints; screenshots via CDP `Page.captureScreenshot`, focus via `Emulation.setFocusEmulationEnabled`). Without it the test window covers the user's screen and their keystrokes can land in it.
- **Screenshots cannot see the window.** To check the UI visually, toggle "hidden from share" off first (title-bar badge or `hideFromCapture: false`), then switch it back on.
- Installer is unsigned, so SmartScreen warns (More info → Run anyway).

## Release

1. Bump `version` in `package.json`.
2. `npm run dist` → `dist\FloatingTerminal-Setup-<version>.exe`.
3. Commit, push, then `gh release create v<version> dist\FloatingTerminal-Setup-<version>.exe --title "Floating Terminal v<version>" --notes "..."`.
4. Update **Status** above.
