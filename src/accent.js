'use strict';

// Accent colour derived from the Windows accent (main process sends it as
// #RRGGBB, see `accent:get` / `accent` in main.js). The UI is dark, so the raw
// accent is not used everywhere: Windows' own dark theme uses lighter tints for
// text and strokes, and so do we. Every pair is checked against WCAG 2.x:
//   --accent        fill for buttons, badges, dots; >= 3:1 against --bg (non-text)
//   --on-accent     black or white on that fill; >= 4.5:1
//   --accent-hover  hover fill; keeps --on-accent >= 4.5:1
//   --accent-text   text / strokes / links; >= 4.5:1 against bg, bar and every
//                   composer / card / hover surface listed in SURFACES
//   --accent-soft   lighter text variant (slash-menu names); never below accent-text
//   --accent-focus  focus outline; >= 3:1 against the same surfaces
// Exposed as window.Accent; Accent.apply('#RRGGBB') sets the CSS variables and
// returns the token set (also used from tests to try other colours).

(() => {
  const FALLBACK = '#0078D4'; // Windows 11 default blue
  const BG = '#1a1a1a';
  const FG = '#e8e6e3';
  // Surfaces text sits on (values mirror :root in styles.css).
  const SURFACES = {
    bg: '#1a1a1a', bar: '#262624', user: '#2c2a27', input: '#222220', chip: '#2a2927',
    button: '#33312d', tabbar: '#1f1f1e', hover: '#2f2e2b', hoverControl: '#3d3b36', hoverMenu: '#34312e',
  };

  const parse = (s) => {
    const m = /^#?([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(String(s || '').trim());
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const hex = (c) => '#' + c.map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const luminance = (c) => 0.2126 * lin(c[0]) + 0.7152 * lin(c[1]) + 0.0722 * lin(c[2]);
  const contrast = (a, b) => {
    const la = luminance(a), lb = luminance(b);
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  };
  const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  const WHITE = [255, 255, 255];
  const BLACK = [0, 0, 0];

  // Smallest step toward white (from c) whose result passes `ok`; null-safe end at white.
  function lightenUntil(c, ok) {
    for (let t = 0; t <= 1.0001; t += 0.02) {
      const r = mix(c, WHITE, t);
      if (ok(r)) return r;
    }
    return WHITE;
  }

  function derive(input) {
    const base = parse(input) || parse(FALLBACK);
    const surf = Object.fromEntries(Object.entries(SURFACES).map(([k, v]) => [k, parse(v)]));
    const bg = surf.bg;

    // Cards tinted by the accent (permission card). Computed first so the text
    // variant is checked against them too.
    const permission = mix(surf.input, base, 0.10);
    const permissionBorder = mix(parse('#3a3936'), base, 0.40);
    const all = [...Object.values(surf), permission];

    const fill = lightenUntil(base, (c) => contrast(c, bg) >= 3);
    // White like Windows when it passes, else the app's near-black, else pure black.
    const on = [WHITE, parse(BG), BLACK].find((c) => contrast(c, fill) >= 4.5) || BLACK;
    // Hover: toward white when the label is dark, toward black when it is white.
    let hover = mix(fill, on === WHITE ? BLACK : WHITE, 0.14);
    if (contrast(on, hover) < 4.5) hover = fill;

    const text = lightenUntil(base, (c) => all.every((s) => contrast(c, s) >= 4.5));
    const soft = mix(text, WHITE, 0.25);
    const focus = lightenUntil(base, (c) => all.every((s) => contrast(c, s) >= 3));
    // Composer focus border / permission-selected stroke: a quieter tint, still >= 3:1 on bg.
    const strokeFocus = lightenUntil(mix(parse('#4a4843'), base, 0.45), (c) => contrast(c, bg) >= 3);

    return {
      colors: {
        '--accent': fill, '--on-accent': on, '--accent-hover': hover,
        '--accent-text': text, '--accent-soft': soft, '--accent-focus': focus,
        '--link': text, '--surface-permission': permission, '--border-permission': permissionBorder,
        '--border-focus': strokeFocus,
      },
      checks: {
        fillOnBg: contrast(fill, bg),
        onAccentOnFill: contrast(on, fill),
        onAccentOnHover: contrast(on, hover),
        textMinOnSurfaces: Math.min(...all.map((s) => contrast(text, s))),
        softMinOnSurfaces: Math.min(...all.map((s) => contrast(soft, s))),
        focusMinOnSurfaces: Math.min(...all.map((s) => contrast(focus, s))),
        fgOnPermission: contrast(parse(FG), permission),
        strokeFocusOnBg: contrast(strokeFocus, bg),
      },
    };
  }

  const listeners = [];
  let current = null;

  function apply(input) {
    const d = derive(input);
    const out = Object.fromEntries(Object.entries(d.colors).map(([k, v]) => [k, hex(v)]));
    for (const [k, v] of Object.entries(out)) document.documentElement.style.setProperty(k, v);
    current = { input: hex(parse(input) || parse(FALLBACK)), tokens: out, checks: d.checks };
    listeners.forEach((fn) => fn(current));
    return current;
  }

  window.Accent = { FALLBACK, derive, apply, contrast, parse, hex, onChange: (fn) => listeners.push(fn), current: () => current };
  apply(FALLBACK); // until main sends the real one
})();
