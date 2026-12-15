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
- Folder: the header button (`data-slot="header"`) shows the folder name (full path in tooltip); click -> IPC `picker:choose-folder` (native `dialog.showOpenDialog` in main.js) -> `setFolder()`, which fires `onFolder` (Recent should reload there). `picker.open({folder})` sets the start folder; the renderer passes the active tab's `dir`, and the picker data carries `defaultFolder` (config.cwd, else home) as fallback. `onPick` adds `cwd` to every spec, so all picker tabs store a folder. `Picker.current` is the newest instance (lets tests call `setFolder` without the dialog).
- Tab label: `<name> · <folder>` only when the tab's folder differs from `config.cwd` (`sameDir` in tabs.js, case-insensitive); tabs without `cwd` use `config.cwd`.
- Picker slot for a later ticket: `data-slot="recent"`.

## Agent settings panel (src/settings.js, src/settings-panel.js)

- Opened by the picker footer "Agent settings…" and tray → Agent settings… (`open-settings`); overlay `#settings`, closes with Esc, Ctrl+Enter saves, Tab stays inside it. "Open config file" is a link in its footer.
- IPC `settings:get` (snapshot: per catalog agent command/model/effort/mode + choices + resolved path; profiles), `settings:check` (resolve one command on PATH), `settings:save`. Save mutates the live `config` in place, calls `saveConfig()`, then `catalog.refresh(true)` when an agent command changed (`force` queues a second detection after one already running). Everything reads config at use time, so new tabs/conversations and the picker/tray (`onChanged` rebuilds the tray) pick it up without a restart; running chats keep their values.
- Keys: chat agents use their adapter's `configKeys`; Terminal-only agents use `agentCommands.<id>` (empty removes the key). Model `default` is stored as empty. Profiles: name unique and required, at least one; `shell` set => `shellArgs` kept (space separated, double quotes group), else both dropped.
- Model/effort/mode suggestions come from the last chat `meta` event, recorded by `settings.recordMeta` (hooked in `startChat` via `createTabs({ onMeta })`) into `<userData>/agent-meta.json`; static fallbacks until an agent has run. Free text always works. No agent process is spawned for the panel.
- A command that does not resolve on PATH is flagged inline ("Not found on PATH") but can still be saved.

## Agents (src/agents/*.js)

- Adapter contract and the generic chat event list are documented at the top of `src/agents/index.js`. The chat view only knows those events. It is split into parts loaded from `index.html` (order matters): `chat-dom.js` (`el`, `option`), `chat-transcript.js` (messages and cards; a new block type = one entry in its `renderers` map, used by live events and history replay), `chat-composer.js` (textarea, send/stop button, `/` menu and all keys typed in the box), `chat-controls.js` (session dot, model/effort/mode bar, typed `/model` mirroring), `chat-view.js` (wires the three, routes events, font size). Chat colours and fonts are tokens on `:root` in `styles.css`.
- **Tool groups** (`chat-transcript.js`): `tool` events carry `kind` (read, search, edit, exec, web, subagent, todo, question, other); Claude maps tool names (`TOOL_KINDS` in claude.js), Antigravity maps the ACP `kind` (antigravity.js). Consecutive tools form one `details.tool-group` row; a text, a user message or the turn end (`finishTools` -> `closeGroup`) ends it. Summary "Reading 4 files, running 2 commands…" while the group is open, "Read 4 files, ran 2 commands" after (`KIND_PHRASE`). Each tool is a nested `details.tool` line with empty slots `.tool-extra` (for diffs) and `.tool-children` (for a subagent's rows). Output over 2000 chars is cut with a "Show full output" button. Permission cards are appended after the group and do not end it. History replay goes through the same `render()`, so it groups the same.
- Antigravity (`agy acp`, ACP JSON-RPC, verified with agy 1.5.x): `initialize` → `session/new|load`; `session/prompt` (result `stopReason`); `session/cancel` (notification); `session/set_mode`; `session/set_config_option` (`model`, `thought_level`); permission = agent→client `session/request_permission`, answered `{outcome:{outcome:'selected', optionId}}`. We declare no fs/terminal client capabilities. In default mode agy writes files in the workspace without asking; shell commands ask.
- Not done: agy terminal does not get the chat's model/effort (it uses agy's own defaults); finding a new agy conversation started inside the terminal relies on `session/list` timestamps.

## Reasoning block (src/chat-transcript.js)

- Generic event `reasoning {key, delta | text}`; one entry in the `renderers` map. A collapsed `<details class="reasoning">`: "Reasoning" label + the latest non-empty line as a preview while `.live`; open = full text, preview hidden. Created only once there is non-blank text. It is live until the next text, tool, user message or turn end (`closeReasoning`).
- Grouping rule: reasoning behaves like text, it ends the open tool group (so on-screen order is event order). Tools before and after a reasoning block land in two groups.

## Claude chat protocol (src/agents/claude.js)

- Spawns `claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --permission-prompt-tool stdio --disallowedTools AskUserQuestion` (same approach Orca uses). One long-lived process per conversation; ＋New kills and respawns it.
- Protocol (verified against claude 2.1.x): user turn = `{type:'user',message:{role:'user',content}}`; stop = `{type:'control_request',request:{subtype:'interrupt'}}`; permission prompts arrive as `control_request` `can_use_tool` and are answered with `control_response` `{behavior:'allow',updatedInput,updatedPermissions?}` / `{behavior:'deny',message}`. A turn ends with `type:'result'`.
- **Reasoning** (probed with claude 2.1.347, agy 1.5.30): the CLI sends `thinking` blocks but with EMPTY text (only a `signature`) unless `showThinkingSummaries` is on, both in stream-json and in the transcript jsonl. The chat spawns with `--settings <tmp file {"showThinkingSummaries":true}>` (a file, because a JSON string breaks through `claude.cmd`'s shell), after which `thinking_delta` events stream the text and the transcript keeps it. Whether a model thinks at all is the model's call: haiku at effort high thought on a primality question; sonnet 5.5 at high/max thought (`thinking_tokens` > 0) on that too but not on trivial ones (`thinking_tokens: 0`, no block). Reasoning text that comes out empty is dropped, so there is no empty block. Transcripts written before the setting was on hold empty thinking and replay shows nothing for them. Antigravity: `agent_thought_chunk` arrives (one whole chunk per thought, even at `thought_level` low) and `session/load` replays it.
- Text is rendered from `stream_event` text deltas; tool cards from full `assistant` messages; results from `user` `tool_result` blocks. Messages with `parent_tool_use_id` (sub-agents) are skipped.
- On start the app sends `control_request` `initialize`; its answer (`commands`, `models` with `supportedEffortLevels` / `supportsAutoMode`, `current_permission_mode`) feeds the chat bar and the `/` menu before the first message. `terminal_slash_commands` (Term-only commands) only arrives in each turn's `system/init`.
- Live changes: `set_model {model}`, `set_permission_mode {mode}` (incl. `auto`), `apply_flag_settings {settings:{effortLevel}}` (`null` = model default). Spawn flags `--effort` / `--permission-mode auto` also work. Typed `/model x` and `/effort x` work in headless mode and are session-only.
- Raw HTML in answers is shown as text (marked `html` renderer escapes it), matching the terminal.
- `AskUserQuestion` is disabled because the chat has no picker for it; Claude asks in plain text instead.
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
