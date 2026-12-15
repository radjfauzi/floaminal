'use strict';

// Agent settings panel: per agent command, default model, effort and mode, and
// the terminal profiles. Opens over the current view (picker footer, tray),
// closes with Esc. Data and saving live in src/settings.js; a save writes
// config.json and takes effect for new tabs and conversations.
//
// Model, effort and mode are free-text fields with suggestions (<datalist>)
// from what the agent reported, so a value the list does not know still works.

const SettingsPanel = (() => {
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };

  let uid = 0;

  function create({ root, onClose }) {
    let data = null;
    let open = false;
    const fields = {};   // agent id -> { command, model, effort, mode, status }
    let profileBox = null;
    let message = null;
    const checkTimers = new Map();

    // A labelled text input. `list` = suggestions [{value,label}].
    function field(label, value, { placeholder = '', list = null, hint = '' } = {}) {
      const wrap = el('label', 'st-field');
      wrap.appendChild(el('span', 'st-label', label));
      const input = el('input');
      input.type = 'text';
      input.value = value || '';
      input.placeholder = placeholder;
      input.spellcheck = false;
      input.autocomplete = 'off';
      wrap.appendChild(input);
      if (list && list.length) {
        const dl = el('datalist');
        dl.id = `st-dl-${++uid}`;
        list.forEach((o) => {
          const opt = el('option');
          opt.value = o.value;
          if (o.label && o.label !== o.value) opt.label = o.label;
          dl.appendChild(opt);
        });
        input.setAttribute('list', dl.id);
        wrap.appendChild(dl);
      }
      if (hint) wrap.appendChild(el('span', 'st-hint', hint));
      return { wrap, input };
    }

    // Command input with a live "found on PATH" line under it.
    function commandField(label, value, placeholder) {
      const f = field(label, value, { placeholder });
      const status = el('span', 'st-status');
      status.setAttribute('role', 'status');
      f.wrap.appendChild(status);
      f.status = status;
      return f;
    }

    function showStatus(statusEl, command, found) {
      statusEl.classList.toggle('bad', !found);
      statusEl.classList.toggle('good', !!found);
      statusEl.textContent = found
        ? `Found: ${found}`
        : `Not found on PATH: ${command}`;
      statusEl.title = statusEl.textContent;
    }

    function scheduleCheck(f, fallback) {
      clearTimeout(checkTimers.get(f.input));
      checkTimers.set(f.input, setTimeout(async () => {
        const command = f.input.value.trim() || fallback;
        const r = await window.api.settingsCheck(command);
        if (open && (f.input.value.trim() || fallback) === command) showStatus(f.status, command, r.found);
      }, 250));
    }

    function section(title) {
      const s = el('section', 'st-section');
      s.appendChild(el('h3', 'st-title', title));
      return s;
    }

    // ---- agents -----------------------------------------------------------
    function chatAgent(a) {
      const box = el('fieldset', 'st-agent');
      box.appendChild(el('legend', null, a.label));
      const command = commandField('Command', a.command, a.defaultCommand);
      const model = field('Default model', a.model, { placeholder: 'agent default', list: a.models });
      const effort = field('Effort', a.effort, { placeholder: 'model default', list: a.efforts.map((v) => ({ value: v })) });
      const mode = field('Default mode', a.mode, { placeholder: 'default', list: a.modes });
      [command, model, effort, mode].forEach((f) => box.appendChild(f.wrap));
      if (!a.reported) {
        box.appendChild(el('div', 'st-hint', 'Suggestions are generic until a chat with this agent has run once.'));
      }
      fields[a.id] = { command, model, effort, mode };
      showStatus(command.status, a.command || a.defaultCommand, a.resolved);
      command.input.addEventListener('input', () => scheduleCheck(command, a.defaultCommand));
      return box;
    }

    function terminalAgents(list) {
      const sec = section('Terminal-only agents');
      sec.appendChild(el('div', 'st-hint', 'Open in a terminal tab. Leave the command empty to use the default.'));
      list.forEach((a) => {
        const command = commandField(a.label, a.command, a.defaultCommand);
        sec.appendChild(command.wrap);
        fields[a.id] = { command };
        showStatus(command.status, a.command || a.defaultCommand, a.resolved);
        command.input.addEventListener('input', () => scheduleCheck(command, a.defaultCommand));
      });
      return sec;
    }

    // ---- terminal profiles ------------------------------------------------
    function profileCard(p) {
      const card = el('fieldset', 'st-profile');
      const legend = el('legend', null, p.name || 'New profile');
      card.appendChild(legend);
      const name = field('Name', p.name);
      const command = field('Command (runs on start, optional)', p.command, { placeholder: 'plain shell' });
      const shell = field('Shell (optional)', p.shell, { placeholder: data.defaultShell });
      const args = field('Shell arguments', p.shellArgs, { placeholder: 'e.g. -NoLogo' });
      const status = el('span', 'st-status');
      shell.wrap.appendChild(status);
      [name, command, shell, args].forEach((f) => card.appendChild(f.wrap));
      name.input.addEventListener('input', () => { legend.textContent = name.input.value.trim() || 'New profile'; });
      shell.input.addEventListener('input', () => {
        clearTimeout(checkTimers.get(shell.input));
        checkTimers.set(shell.input, setTimeout(async () => {
          const c = shell.input.value.trim();
          if (!c) { status.textContent = ''; status.className = 'st-status'; return; }
          const r = await window.api.settingsCheck(c);
          if (open && shell.input.value.trim() === c) showStatus(status, c, r.found);
        }, 250));
      });
      const remove = el('button', 'st-remove', 'Remove profile');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        const next = card.nextElementSibling && card.nextElementSibling.querySelector('input');
        card.remove();
        (next || root.querySelector('.st-add')).focus();
      });
      card.appendChild(remove);
      card.profile = { name: name.input, command: command.input, shell: shell.input, args: args.input };
      return card;
    }

    function profilesSection() {
      const sec = section('Terminal profiles');
      sec.appendChild(el('div', 'st-hint', 'The Terminal row in the new-tab picker. Renaming a profile detaches tabs already open with the old name.'));
      profileBox = el('div', 'st-profiles');
      data.profiles.forEach((p) => profileBox.appendChild(profileCard(p)));
      sec.appendChild(profileBox);
      const add = el('button', 'st-add', '+ Add profile');
      add.type = 'button';
      add.addEventListener('click', () => {
        const card = profileCard({ name: '', command: '', shell: '', shellArgs: '' });
        profileBox.appendChild(card);
        card.scrollIntoView({ block: 'nearest' });
        card.profile.name.focus();
      });
      sec.appendChild(add);
      return sec;
    }

    // ---- build / read -----------------------------------------------------
    function build() {
      root.replaceChildren();
      Object.keys(fields).forEach((k) => delete fields[k]);
      const form = el('form', 'st-card');
      form.noValidate = true;

      const head = el('div', 'st-head');
      head.appendChild(el('strong', null, 'Agent settings'));
      const x = el('button', 'st-x', '✕');
      x.type = 'button';
      x.title = 'Close (Esc)';
      x.setAttribute('aria-label', 'Close');
      x.addEventListener('click', close);
      head.appendChild(x);
      form.appendChild(head);

      const scroll = el('div', 'st-scroll');
      const agents = section('Agents');
      agents.appendChild(el('div', 'st-hint', 'Saved to config.json. New tabs and conversations use these values; running ones keep theirs.'));
      data.agents.filter((a) => a.chat).forEach((a) => agents.appendChild(chatAgent(a)));
      scroll.appendChild(agents);
      const termOnly = data.agents.filter((a) => !a.chat);
      if (termOnly.length) scroll.appendChild(terminalAgents(termOnly));
      scroll.appendChild(profilesSection());
      form.appendChild(scroll);

      const foot = el('div', 'st-foot');
      message = el('span', 'st-message');
      message.setAttribute('role', 'status');
      const cfgBtn = el('button', 'st-link', 'Open config file');
      cfgBtn.type = 'button';
      cfgBtn.addEventListener('click', () => window.api.openConfig());
      const save = el('button', 'st-save', 'Save');
      save.type = 'submit';
      save.title = 'Save (Ctrl+Enter)';
      foot.append(message, cfgBtn, save);
      form.appendChild(foot);

      form.addEventListener('submit', (e) => { e.preventDefault(); submit(); });
      root.appendChild(form);
    }

    function read() {
      const agents = {};
      Object.entries(fields).forEach(([id, f]) => {
        agents[id] = { command: f.command.input.value };
        if (f.model) {
          agents[id].model = f.model.input.value;
          agents[id].effort = f.effort.input.value;
          agents[id].mode = f.mode.input.value;
        }
      });
      const profiles = [...profileBox.children].map((c) => ({
        name: c.profile.name.value, command: c.profile.command.value,
        shell: c.profile.shell.value, shellArgs: c.profile.args.value,
      }));
      return { agents, profiles };
    }

    const say = (text, bad) => {
      message.textContent = text;
      message.classList.toggle('bad', !!bad);
    };

    async function submit() {
      say('Saving…');
      const r = await window.api.settingsSave(read());
      if (!r.ok) { say(r.errors.join(' '), true); return; }
      data = r.snapshot;
      // Only commands the user set: an agent that is simply not installed is not an error.
      const missing = data.agents.filter((a) => a.command && !a.resolved);
      // Saved without a warning: nothing left to read, close (onClose returns focus to the app).
      if (!missing.length) { close(); return; }
      // Rebuild from what was saved, so the statuses reflect the new detection.
      const scrollTop = root.querySelector('.st-scroll').scrollTop;
      const focusIdx = [...root.querySelectorAll('input')].indexOf(document.activeElement);
      build();
      root.querySelector('.st-scroll').scrollTop = scrollTop;
      if (focusIdx >= 0) root.querySelectorAll('input')[focusIdx].focus();
      say(`Saved. Not found on PATH: ${missing.map((a) => a.label).join(', ')}.`, true);
    }

    // ---- open / close -----------------------------------------------------
    async function show() {
      if (open) return;
      data = await window.api.settingsGet();
      open = true;
      build();
      root.hidden = false;
      root.querySelector('input').focus();
    }

    function close() {
      if (!open) return;
      open = false;
      checkTimers.forEach((t) => clearTimeout(t));
      checkTimers.clear();
      root.hidden = true;
      root.replaceChildren();
      onClose();
    }

    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
      else if (e.key === 'Enter' && e.ctrlKey) { e.preventDefault(); submit(); }
      else if (e.key === 'Tab') {
        // Keep Tab inside the panel while it is open.
        const f = [...root.querySelectorAll('input, button')].filter((n) => !n.disabled && n.offsetParent);
        const first = f[0];
        const last = f[f.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    });
    root.addEventListener('mousedown', (e) => { if (e.target === root) close(); });

    return { open: show, close, isOpen: () => open };
  }

  return { create };
})();
