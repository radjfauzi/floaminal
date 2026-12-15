'use strict';

// Question card: the chat's answer to Claude's AskUserQuestion tool. One question
// at a time; each option has a description, a "Recommended" badge when Claude
// marked it so, and a free-text field takes any other answer.
// Keys: Up/Down (or Tab) move between options, Space picks, Enter confirms the
// focused option (or the typed text) and goes on; typing starts the free-text answer.
// Exposed as window.ChatQuestion.

(() => {
  const { el } = window.ChatDom;

  // Claude marks its pick by appending "(Recommended)" to the label.
  const RECOMMENDED = /\s*\(recommended\)\s*$/i;
  const plainLabel = (o) => o.label.replace(RECOMMENDED, '');
  const isRecommended = (o) => RECOMMENDED.test(o.label);

  // "Your questions have been answered: "Q"="A", "Q2"="B"." -> { Q: 'A', Q2: 'B' }
  function parseAnswers(text) {
    const out = {};
    const re = /"((?:[^"\\]|\\.)*)"="((?:[^"\\]|\\.)*)"/g;
    let m;
    while ((m = re.exec(text || ''))) out[m[1]] = m[2];
    return out;
  }

  // Compact record of what was asked and answered, shown after submitting and in
  // history replay. answers: { question: text } or null while unknown.
  function summary(questions, answers, fallback) {
    const box = el('div', 'question answered');
    questions.forEach((q) => {
      const row = el('div', 'qa-row');
      row.append(el('span', 'qa-q', q.header || q.question));
      const a = answers && answers[q.question];
      row.append(el('span', a ? 'qa-a' : 'qa-a skipped', a || (answers ? 'Skipped' : '')));
      box.appendChild(row);
    });
    if (fallback) box.appendChild(el('div', 'qa-note', fallback));
    return box;
  }

  // ev: { questions }; onSubmit(answers | null) runs once. Returns { root, focus, cancel }.
  function create(ev, onSubmit) {
    const questions = ev.questions;
    const answers = {};
    let index = 0;
    let done = false;
    let picked = new Set();

    const root = el('div', 'question');
    const head = el('div', 'q-head');
    const icon = el('span', 'perm-icon', '?');
    const chip = el('span', 'q-chip');
    const count = el('span', 'q-count');
    head.append(icon, chip, count);
    const text = el('div', 'q-text');
    const list = el('div', 'q-options');
    list.setAttribute('role', 'group');
    const other = el('input', 'q-other');
    other.type = 'text';
    other.placeholder = 'Or type your own answer';
    other.setAttribute('aria-label', 'Your own answer');
    const actions = el('div', 'q-actions');
    const next = el('button', 'primary');
    next.type = 'button';
    const skip = el('button', null, 'Skip and submit');
    skip.type = 'button';
    actions.append(next, skip);
    root.append(head, text, list, other, actions);

    let buttons = [];
    const current = () => questions[index];

    function currentAnswer() {
      const q = current();
      const typed = other.value.trim();
      const chosen = q.options.filter((_o, i) => picked.has(i)).map((o) => o.label);
      if (q.multiSelect) return [...chosen, ...(typed ? [typed] : [])].join(', ');
      return typed || chosen[0] || '';
    }

    function refresh() {
      const has = !!currentAnswer();
      next.disabled = !has;
      buttons.forEach((b, i) => {
        const on = picked.has(i);
        b.classList.toggle('selected', on);
        b.setAttribute('aria-checked', String(on));
      });
    }

    function show() {
      const q = current();
      picked = new Set();
      other.value = '';
      chip.textContent = q.header || 'Question';
      count.textContent = questions.length > 1 ? `${index + 1} of ${questions.length}` : '';
      text.textContent = q.question;
      next.textContent = index === questions.length - 1 ? 'Submit' : 'Next question';
      next.title = 'Enter';
      list.replaceChildren();
      list.setAttribute('aria-label', q.question);
      buttons = q.options.map((o, i) => {
        const b = el('button', 'q-option');
        b.type = 'button';
        b.setAttribute('role', q.multiSelect ? 'checkbox' : 'radio');
        const top = el('span', 'q-label', plainLabel(o));
        if (isRecommended(o)) top.appendChild(el('span', 'q-badge', 'Recommended'));
        b.append(el('span', 'q-mark'), el('span', 'q-body'));
        b.lastChild.append(top);
        if (o.description) b.lastChild.append(el('span', 'q-desc', o.description));
        b.onclick = () => choose(i);
        list.appendChild(b);
        return b;
      });
      refresh();
      focus();
    }

    function choose(i) {
      if (current().multiSelect) {
        if (picked.has(i)) picked.delete(i); else picked.add(i);
      } else {
        picked = new Set([i]);
        other.value = '';
      }
      refresh();
    }

    function finish(result) {
      if (done) return;
      done = true;
      onSubmit(result);
    }

    function advance() {
      const a = currentAnswer();
      if (!a) return;
      answers[current().question] = a;
      if (index === questions.length - 1) finish(answers);
      else { index++; show(); }
    }

    function skipRest() {
      const a = currentAnswer();
      if (a) answers[current().question] = a;
      finish(Object.keys(answers).length ? answers : null);
    }

    next.onclick = advance;
    skip.onclick = skipRest;
    other.addEventListener('input', () => {
      if (!current().multiSelect && other.value) picked = new Set();
      refresh();
    });

    root.addEventListener('keydown', (e) => {
      if (done || e.isComposing) return;
      const i = buttons.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        if (i < 0 && document.activeElement !== other) return;
        e.preventDefault();
        const order = [...buttons, other];
        const at = order.indexOf(document.activeElement);
        order[(at + (e.key === 'ArrowDown' ? 1 : -1) + order.length) % order.length].focus();
      } else if (i >= 0 && e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        other.focus(); // typing starts the free-text answer; the key lands in the field
      } else if (e.key === 'Enter' && !e.shiftKey) {
        if (document.activeElement === next || document.activeElement === skip) return; // the button's own click
        e.preventDefault();
        if (i >= 0 && !current().multiSelect) choose(i);
        else if (i >= 0 && !picked.size && !other.value.trim()) choose(i);
        advance();
      }
    });

    function focus() { (buttons[0] || other).focus(); }
    // A card nobody answered (turn ended, stopped, restarted).
    function cancel() { if (!done) { done = true; } }

    show();
    return { root, focus, cancel, isDone: () => done, answers: () => answers };
  }

  window.ChatQuestion = { create, summary, parseAnswers };
})();
