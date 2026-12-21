// Instant commands: short, unambiguous phrases that run right away, with no model call.
//
//   scroll down | scroll up 5 | page down | scroll to the top
//   again | more | a little more        (repeats the last scroll for 15 seconds)
//   new tab | close tab | reopen tab | next tab | previous tab
//   back | forward | reload | find | zoom in | zoom out | actual size
//   undo | redo | copy | paste | cut | select all | save
//   press cmd+shift+t | hit enter
//   type "hello there"                  (quoted text only, so "type a reply to Sam" goes to Claude)
//   click | double click | right click  (at the pointer)
//   open Safari | open github.com
//
// Anything longer or fuzzier ("open settings and turn on dark mode") returns null
// and goes to Claude as usual.

const KEY_NAMES = new Set([
  'return', 'enter', 'tab', 'space', 'escape', 'esc', 'backspace', 'delete', 'up', 'down', 'left', 'right',
  'home', 'end', 'page_up', 'page_down', 'f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f9', 'f10', 'f11', 'f12',
]);
const MODS = { cmd: 'cmd', command: 'cmd', '⌘': 'cmd', ctrl: 'ctrl', control: 'ctrl', '⌃': 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', '⌥': 'alt', shift: 'shift', '⇧': 'shift' };

const SHORTCUTS = [
  [/^(?:open (?:a )?)?new tab$/, 'cmd+t', 'New tab'],
  [/^close (?:the |this )?tab$/, 'cmd+w', 'Close tab'],
  [/^(?:reopen|restore) (?:the )?(?:last |closed )*tab$/, 'cmd+shift+t', 'Reopen tab'],
  [/^(?:go to (?:the )?)?next tab$/, 'ctrl+Tab', 'Next tab'],
  [/^(?:go to (?:the )?)?(?:previous|prev|last) tab$/, 'ctrl+shift+Tab', 'Previous tab'],
  [/^(?:go )?back$/, 'cmd+[', 'Back'],
  [/^(?:go )?forward$/, 'cmd+]', 'Forward'],
  [/^(?:reload|refresh)(?: (?:the |this )?page)?$/, 'cmd+r', 'Reload'],
  [/^(?:find|search (?:this|the) page|open (?:the )?find bar)$/, 'cmd+f', 'Find'],
  [/^zoom in$/, 'cmd+=', 'Zoom in'],
  [/^zoom out$/, 'cmd+-', 'Zoom out'],
  [/^(?:actual size|reset zoom)$/, 'cmd+0', 'Actual size'],
  [/^undo(?: that)?$/, 'cmd+z', 'Undo'],
  [/^redo(?: that)?$/, 'cmd+shift+z', 'Redo'],
  [/^copy(?: that| this| it)?$/, 'cmd+c', 'Copy'],
  [/^paste(?: it)?$/, 'cmd+v', 'Paste'],
  [/^cut(?: that| this| it)?$/, 'cmd+x', 'Cut'],
  [/^select all$/, 'cmd+a', 'Select all'],
  [/^save(?: it| this| the file)?$/, 'cmd+s', 'Save'],
  [/^(?:scroll to the top|go to the top|top of (?:the )?page)$/, 'cmd+Up', 'To the top'],
  [/^(?:scroll to the bottom|go to the bottom|bottom of (?:the )?page)$/, 'cmd+Down', 'To the bottom'],
  [/^page down$/, 'Page_Down', 'Page down'],
  [/^page up$/, 'Page_Up', 'Page up'],
];

const WORD_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, a: 1, once: 1, twice: 2 };

function clean(text) {
  return String(text || '')
    .trim()
    .replace(/^(?:please|can you|could you|now|ok(?:ay)?|hey)[,\s]+/i, '')
    .replace(/[.!?]+$/, '')
    .replace(/\s+please$/i, '')
    .trim();
}

// "cmd shift t", "command+T", "⌘⇧T" -> "cmd+shift+t"
export function normalizeCombo(raw) {
  let s = String(raw).trim().toLowerCase().replace(/[⌘⌃⌥⇧]/g, (m) => ` ${m} `);
  const parts = s.split(/[\s+-]+/).filter(Boolean);
  if (!parts.length) return null;
  const mods = [];
  for (let i = 0; i < parts.length - 1; i++) {
    const m = MODS[parts[i]];
    if (!m) return null;
    if (!mods.includes(m)) mods.push(m);
  }
  let key = parts[parts.length - 1].replace(/^page(up|down)$/, 'page_$1');
  if (MODS[key]) return null;
  if (key.length === 1 && /[a-z0-9`\-=[\];',./\\]/.test(key)) { /* a single key */ }
  else if (!KEY_NAMES.has(key)) return null;
  if (key === 'enter') key = 'return';
  if (key === 'esc') key = 'escape';
  const pretty = { return: 'Return', tab: 'Tab', space: 'space', escape: 'Escape', backspace: 'BackSpace', delete: 'Delete', up: 'Up', down: 'Down', left: 'Left', right: 'Right', home: 'Home', end: 'End', page_up: 'Page_Up', page_down: 'Page_Down' }[key] || key;
  return [...mods, pretty].join('+');
}

function looksLikeUrl(s) {
  return /^(?:https?:\/\/)?(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/?#]\S*)?$/i.test(s) && !/\s/.test(s);
}

// Returns { label, steps: [{ name, input }] } or null. `last` holds the previous
// scroll, for "again" and "a little more".
export function parseInstant(text, { last } = {}) {
  const raw = clean(text);
  if (!raw || raw.length > 80) return null;
  const t = raw.toLowerCase();

  // Scrolling
  let m = t.match(/^scroll(?: (up|down|left|right))?(?: by)?(?: (\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|a|once|twice))?(?: (?:times?|notches?|clicks?|bits?|lines?))?(?: (?:more|a bit|a little))?$/);
  if (m) {
    const direction = m[1] || 'down';
    const amount = m[2] ? (Number(m[2]) || WORD_NUMBERS[m[2]] || 3) * (m[2] === 'a' ? 3 : 1) : 5;
    const n = Math.max(1, Math.min(30, amount));
    return { label: `Scroll ${direction}`, scroll: { direction, amount: n }, steps: [{ name: 'scroll', input: { scroll_direction: direction, scroll_amount: n } }] };
  }
  m = t.match(/^(again|more|keep going|keep scrolling|a (?:little|bit) more|a little|one more (?:time|page)|another page)$/);
  if (m && last?.scroll && Date.now() - last.at < 15000) {
    const half = /little|bit/.test(m[1]);
    const amount = Math.max(1, Math.round(last.scroll.amount * (half ? 0.5 : 1)));
    const { direction } = last.scroll;
    return { label: `Scroll ${direction}`, scroll: { direction, amount }, steps: [{ name: 'scroll', input: { scroll_direction: direction, scroll_amount: amount } }] };
  }

  // Shortcuts
  for (const [re, combo, label] of SHORTCUTS) {
    if (re.test(t)) return { label, steps: [{ name: 'key', input: { text: combo } }] };
  }

  // press / hit <keys>
  m = raw.match(/^(?:press|hit|tap)\s+(.+?)(?:\s+(\d{1,2})\s+times)?$/i);
  if (m) {
    const combo = normalizeCombo(m[1].replace(/\b(?:the|key|keys|button)\b/gi, ''));
    if (combo) {
      const repeat = m[2] ? Math.min(20, Number(m[2])) : 1;
      return { label: `Press ${combo}`, steps: [{ name: 'key', input: { text: combo, ...(repeat > 1 ? { repeat } : {}) } }] };
    }
    return null;
  }

  // type "quoted text"
  m = raw.match(/^type\s+(["“'‘])([\s\S]{1,500})["”'’]$/i);
  if (m) return { label: `Type “${m[2].slice(0, 30)}”`, steps: [{ name: 'type', input: { text: m[2] } }] };

  // Clicks at the pointer
  if (/^(?:left )?click(?: here| it| that)?$/.test(t)) return { label: 'Click', steps: [{ name: 'left_click', input: {} }] };
  if (/^double[- ]click(?: here| it| that)?$/.test(t)) return { label: 'Double-click', steps: [{ name: 'double_click', input: {} }] };
  if (/^right[- ]click(?: here| it| that)?$/.test(t)) return { label: 'Right-click', steps: [{ name: 'right_click', input: {} }] };

  // open <app or site>
  m = raw.match(/^(?:open|launch|start|go to)\s+(?:the\s+)?(.+?)(?:\s+app)?$/i);
  if (m) {
    const target = m[1].trim();
    if (looksLikeUrl(target)) {
      const url = /^https?:\/\//i.test(target) ? target : `https://${target}`;
      return { label: `Open ${target}`, steps: [{ name: 'open_url', input: { url } }] };
    }
    // App names are short and have no instructions in them.
    const words = target.split(/\s+/);
    if (!/^(?:go to)/i.test(raw) && words.length <= 3 && !/\b(?:and|then|to|with|my|the|a|an|settings?|folder|file|tab|window|page|email|message)\b/i.test(target) && /^[\p{L}\p{N} .&'-]+$/u.test(target)) {
      return { label: `Open ${target}`, steps: [{ name: 'open_app', input: { app: target } }] };
    }
  }
  return null;
}

// Words that stop Claude when said or typed mid-task.
export function isStopPhrase(text) {
  return /^(?:stop|stop it|stop that|cancel|halt|never ?mind|wait,? stop|pause)[.!]*$/i.test(String(text || '').trim());
}
