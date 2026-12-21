// Turns the key names Claude uses ("Return", "cmd+shift+t", "Page_Down") into
// Chrome DevTools key events for the Workspace page. Events go straight into that
// page, never through macOS, so your own keyboard and apps are not touched.
import { ActionError } from './executor.js';

export const MOD = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const MOD_NAMES = {
  cmd: 'meta', command: 'meta', meta: 'meta', super: 'meta', win: 'meta',
  ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', opt: 'alt', shift: 'shift',
};
const MOD_KEYS = {
  meta: ['Meta', 'MetaLeft', 91], ctrl: ['Control', 'ControlLeft', 17],
  alt: ['Alt', 'AltLeft', 18], shift: ['Shift', 'ShiftLeft', 16],
};

// name -> [key, code, keyCode, text]
const NAMED = {
  return: ['Enter', 'Enter', 13, '\r'], enter: ['Enter', 'Enter', 13, '\r'], kp_enter: ['Enter', 'NumpadEnter', 13, '\r'],
  tab: ['Tab', 'Tab', 9], escape: ['Escape', 'Escape', 27], esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8], back_space: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46], del: ['Delete', 'Delete', 46], forwarddelete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '],
  up: ['ArrowUp', 'ArrowUp', 38], down: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37], right: ['ArrowRight', 'ArrowRight', 39],
  arrowup: ['ArrowUp', 'ArrowUp', 38], arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37], arrowright: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36], end: ['End', 'End', 35],
  page_up: ['PageUp', 'PageUp', 33], pageup: ['PageUp', 'PageUp', 33], prior: ['PageUp', 'PageUp', 33],
  page_down: ['PageDown', 'PageDown', 34], pagedown: ['PageDown', 'PageDown', 34], next: ['PageDown', 'PageDown', 34],
  insert: ['Insert', 'Insert', 45],
  minus: ['-', 'Minus', 189, '-'], equal: ['=', 'Equal', 187, '='], plus: ['=', 'Equal', 187, '='],
  comma: [',', 'Comma', 188, ','], period: ['.', 'Period', 190, '.'], slash: ['/', 'Slash', 191, '/'],
  semicolon: [';', 'Semicolon', 186, ';'], apostrophe: ["'", 'Quote', 222, "'"], quote: ["'", 'Quote', 222, "'"],
  bracketleft: ['[', 'BracketLeft', 219, '['], bracketright: [']', 'BracketRight', 221, ']'],
  backslash: ['\\', 'Backslash', 220, '\\'], grave: ['`', 'Backquote', 192, '`'],
};
for (let i = 1; i <= 12; i++) NAMED[`f${i}`] = [`F${i}`, `F${i}`, 111 + i];

const PUNCT = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190],
  '/': ['Slash', 191], '\\': ['Backslash', 220], '`': ['Backquote', 192],
};
const SHIFTED = {
  1: '!', 2: '@', 3: '#', 4: '$', 5: '%', 6: '^', 7: '&', 8: '*', 9: '(', 0: ')',
  '-': '_', '=': '+', '[': '{', ']': '}', ';': ':', "'": '"', ',': '<', '.': '>', '/': '?', '\\': '|', '`': '~',
};

// Editing on macOS runs through named commands; synthetic key events need them
// spelled out to move by word or line, or to select all.
const MAC_COMMANDS = {
  'Alt+Backspace': 'deleteWordBackward', 'Meta+Backspace': 'deleteToBeginningOfLine',
  'Alt+Delete': 'deleteWordForward', 'Meta+Delete': 'deleteToEndOfLine',
  'Shift+ArrowLeft': 'moveLeftAndModifySelection', 'Shift+ArrowRight': 'moveRightAndModifySelection',
  'Shift+ArrowUp': 'moveUpAndModifySelection', 'Shift+ArrowDown': 'moveDownAndModifySelection',
  'Alt+ArrowLeft': 'moveWordLeft', 'Alt+ArrowRight': 'moveWordRight',
  'Shift+Alt+ArrowLeft': 'moveWordLeftAndModifySelection', 'Shift+Alt+ArrowRight': 'moveWordRightAndModifySelection',
  'Meta+ArrowLeft': 'moveToLeftEndOfLine', 'Meta+ArrowRight': 'moveToRightEndOfLine',
  'Shift+Meta+ArrowLeft': 'moveToLeftEndOfLineAndModifySelection', 'Shift+Meta+ArrowRight': 'moveToRightEndOfLineAndModifySelection',
  'Meta+ArrowUp': 'moveToBeginningOfDocument', 'Meta+ArrowDown': 'moveToEndOfDocument',
  'Shift+Meta+ArrowUp': 'moveToBeginningOfDocumentAndModifySelection', 'Shift+Meta+ArrowDown': 'moveToEndOfDocumentAndModifySelection',
  'Meta+KeyA': 'selectAll', 'Meta+KeyZ': 'undo', 'Shift+Meta+KeyZ': 'redo',
};

export function parseCombo(combo) {
  const raw = String(combo || '').trim();
  if (!raw) throw new ActionError('No key given');
  // "cmd++" means Command and the plus key.
  const parts = raw.endsWith('++') ? [...raw.slice(0, -2).split('+'), '+'] : raw.split('+');
  const keyName = parts.pop().trim();
  let mods = 0;
  const modNames = [];
  for (const p of parts) {
    const m = MOD_NAMES[p.trim().toLowerCase()];
    if (!m) throw new ActionError(`Unknown modifier "${p}" in "${raw}"`);
    if (!(mods & MOD[m])) { mods |= MOD[m]; modNames.push(m); }
  }
  let key, code, keyCode, text;
  const lower = keyName.toLowerCase();
  if (NAMED[lower]) {
    [key, code, keyCode, text] = NAMED[lower];
  } else if (MOD_NAMES[lower] && !parts.length) {
    // A modifier pressed on its own.
    [key, code, keyCode] = MOD_KEYS[MOD_NAMES[lower]];
  } else if (keyName.length === 1) {
    const ch = keyName;
    if (/[a-z]/i.test(ch)) {
      code = `Key${ch.toUpperCase()}`; keyCode = ch.toUpperCase().charCodeAt(0);
      key = mods & MOD.shift ? ch.toUpperCase() : ch.toLowerCase();
      text = key;
    } else if (/[0-9]/.test(ch)) {
      code = `Digit${ch}`; keyCode = 48 + Number(ch);
      key = mods & MOD.shift ? SHIFTED[ch] : ch; text = key;
    } else if (PUNCT[ch]) {
      [code, keyCode] = PUNCT[ch];
      key = mods & MOD.shift ? SHIFTED[ch] : ch; text = key;
    } else if (ch === '+') {
      code = 'Equal'; keyCode = 187; key = '+'; text = '+';
    } else {
      key = ch; code = ''; keyCode = 0; text = ch;
    }
  } else {
    throw new ActionError(`Unknown key "${keyName}"`);
  }
  if (key === ' ' && mods & MOD.shift) text = ' ';
  return { mods, modNames, key, code, keyCode, text };
}

function commandFor(p) {
  const id = /^Key[A-Z]$/.test(p.code) ? p.code : p.key;
  const name = `${p.mods & MOD.shift ? 'Shift+' : ''}${p.mods & MOD.alt ? 'Alt+' : ''}${p.mods & MOD.meta ? 'Meta+' : ''}${id}`;
  return MAC_COMMANDS[name] ? [MAC_COMMANDS[name]] : null;
}

// The CDP Input.dispatchKeyEvent calls for one press of a combo.
export function keyEvents(combo) {
  const p = parseCombo(combo);
  const down = [], up = [];
  let held = 0;
  for (const m of p.modNames) {
    held |= MOD[m];
    const [key, code, keyCode] = MOD_KEYS[m];
    down.push({ type: 'rawKeyDown', key, code, windowsVirtualKeyCode: keyCode, modifiers: held });
  }
  // Text only when the key would type something (Command and Control shortcuts don't).
  const types = p.text && !(p.mods & (MOD.meta | MOD.ctrl));
  const commands = commandFor(p);
  down.push({
    type: types ? 'keyDown' : 'rawKeyDown', key: p.key, code: p.code, windowsVirtualKeyCode: p.keyCode, modifiers: p.mods,
    ...(types ? { text: p.text, unmodifiedText: p.text } : {}),
    ...(commands ? { commands } : {}),
  });
  up.push({ type: 'keyUp', key: p.key, code: p.code, windowsVirtualKeyCode: p.keyCode, modifiers: p.mods });
  for (const m of [...p.modNames].reverse()) {
    held &= ~MOD[m];
    const [key, code, keyCode] = MOD_KEYS[m];
    up.push({ type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode, modifiers: held });
  }
  return { down, up, parsed: p };
}

const ONE_TAB = 'The Workspace has a single tab. Use open_url to go to another page.';
const NO_APPS = "The Workspace is a browser window. It can't switch to or open other apps.";

// Browser and app shortcuts the Workspace handles itself, or refuses.
// Returns null for keys that go to the page as they are.
export function browserAction(combo) {
  const p = parseCombo(combo);
  const meta = p.mods & MOD.meta, ctrl = p.mods & MOD.ctrl, shift = p.mods & MOD.shift, alt = p.mods & MOD.alt;
  const k = p.key.length === 1 ? p.key.toLowerCase() : p.key;
  if (p.key === 'F5') return { action: 'reload' };
  if (ctrl && p.key === 'Tab') return { error: ONE_TAB };
  if (!meta) return null;
  if (!shift && !alt && !ctrl) {
    switch (k) {
      case 'c': return { action: 'copy' };
      case 'x': return { action: 'cut' };
      case 'v': return { action: 'paste' };
      case '[': return { action: 'back' };
      case ']': return { action: 'forward' };
      case 'r': return { action: 'reload' };
      case 'l': return { error: "The Workspace has no address bar to type in. Use open_url to go to a web address." };
      case 't': case 'n': case 'w': return { error: ONE_TAB };
      case 'f': case 'g': return { error: "Find isn't available in the Workspace. Scroll, or use zoom to read the page." };
      case '=': case '-': case '+': case '0': return { error: 'Page zoom is off in the Workspace. Use the zoom tool to read small text.' };
      case 'q': case 'h': case 'm': case 'Tab': case ' ': return { error: NO_APPS };
      default: return null;
    }
  }
  if (alt && (p.key === 'ArrowLeft' || p.key === 'ArrowRight')) return { error: ONE_TAB };
  if (shift && (k === 't' || k === 'n' || k === '[' || k === ']' || k === '{' || k === '}')) return { error: ONE_TAB };
  if (shift && k === 'v') return { action: 'paste' };
  if (p.key === ' ' || p.key === 'Tab') return { error: NO_APPS };
  return null;
}

// http(s) only; a bare domain gets https://.
export function normalizeUrl(input) {
  let u = String(input || '').trim();
  if (!u) throw new ActionError('open_url needs a web address');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(u)) u = `https://${u}`;
  let parsed;
  try { parsed = new URL(u); } catch { throw new ActionError(`"${input}" is not a web address`); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new ActionError('Only http and https addresses open in the Workspace');
  return parsed.href;
}

// What you type in the Workspace toolbar: an address, or words to search for.
export function addressFor(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  if (/^https?:\/\//i.test(t) || (!/\s/.test(t) && /^[^/]+\.[a-z]{2,}(?::\d+)?(\/.*)?$/i.test(t)) || /^localhost(:\d+)?(\/.*)?$/i.test(t)) {
    try { return normalizeUrl(/^localhost/i.test(t) ? `http://${t}` : t); } catch {}
  }
  return `https://www.google.com/search?q=${encodeURIComponent(t)}`;
}
