'use strict';

// Tiny DOM helpers shared by the chat parts (transcript, composer, controls).
// Exposed as window.ChatDom.

(() => {
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function option(value, label) {
    const o = document.createElement('option');
    o.value = value;
    o.textContent = label;
    return o;
  }

  window.ChatDom = { el, option };
})();
