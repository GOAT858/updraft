// Runs Claude's actions in the Workspace: Updraft's own browser window.
//
// Every click, key and scroll is delivered straight into that window's page
// through the Chrome DevTools protocol. Nothing goes through macOS input, so your
// pointer, keyboard, focus and clipboard stay yours, and the window works even
// when it's hidden or behind other windows.
//
// The driver (src/workspace.js) owns the window; this file only needs:
//   ensure(), size(), cdp(method, params), evaluate(js), shot(opts), settle(opts),
//   navigate(url), back(), forward(), reload(), info(), visible()
import { ActionError, GLIDE, shotSize } from './executor.js';
import { browserAction, keyEvents, normalizeUrl } from './workspace-input.js';

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };
const MOD_BITS = { alt: 1, ctrl: 2, meta: 4, shift: 8 };
const MOD_NAMES = { cmd: 'meta', command: 'meta', meta: 'meta', super: 'meta', ctrl: 'ctrl', control: 'ctrl', alt: 'alt', option: 'alt', shift: 'shift' };

// What is selected right now, in the focused field or the page. Password fields
// are never copied.
const SELECTION_JS = `(() => {
  let d = document, a = d.activeElement;
  while (a && a.tagName === 'IFRAME') { try { d = a.contentDocument; a = d.activeElement; } catch (e) { break; } }
  if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA') && typeof a.selectionStart === 'number') {
    if (a.type === 'password') return { secret: true };
    return { text: a.value.slice(a.selectionStart, a.selectionEnd) };
  }
  return { text: String((d.getSelection && d.getSelection()) || '') };
})()`;

// Password and card fields on the page (and in same-origin frames), in page pixels.
const SECRETS_JS = `(() => {
  const out = [];
  const sel = 'input[type=password], input[autocomplete~="cc-number"], input[autocomplete~="cc-csc"], input[autocomplete~="current-password"], input[autocomplete~="new-password"]';
  const visit = (doc, ox, oy, depth) => {
    for (const el of doc.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width > 1 && r.height > 1) out.push([ox + r.left, oy + r.top, r.width, r.height]);
    }
    if (depth > 3) return;
    for (const f of doc.querySelectorAll('iframe')) {
      let inner = null;
      try { inner = f.contentDocument; } catch (e) {}
      if (!inner) continue;
      const r = f.getBoundingClientRect();
      visit(inner, ox + r.left + f.clientLeft, oy + r.top + f.clientTop, depth + 1);
    }
  };
  visit(document, 0, 0, 0);
  return out;
})()`;

const sleep = (ms, signal) => new Promise((r) => {
  const t = setTimeout(r, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
});

export class WorkspaceExecutor {
  constructor({ driver, ui, getSettings }) {
    this.driver = driver;
    this.ui = ui;                 // { overlay(msg) } drawn over the Workspace page
    this.getSettings = getSettings;
    this.geom = null;
    this.pointer = { x: 0, y: 0 };
    this.buttons = 0;
    this.clipboard = '';          // the Workspace's own clipboard, never the system one
    this.target = 'workspace';
    this.lookingText = 'Opening the Workspace…';
  }

  async beginSession() {
    await this.driver.ensure();
    const { width: pw, height: ph } = await this.driver.size();
    this.geom = { bounds: { x: 0, y: 0, width: pw, height: ph }, ...shotSize(pw, ph, this.getSettings().vision) };
    this.pointer = { x: Math.round(pw / 2), y: Math.round(ph / 2) };
    return this.geom;
  }

  describeScreen() {
    const g = this.geom;
    return `${g.shotW}x${g.shotH} screenshot of the Workspace, your own browser window (its page is ${g.bounds.width}x${g.bounds.height} points)`;
  }

  async context() {
    const i = await this.driver.info();
    let host = '';
    try { host = i.url ? new URL(i.url).hostname : ''; } catch {}
    return { kind: 'web', name: host || 'the Workspace', url: i.url || '', title: i.title || '' };
  }

  async describeContext() {
    const c = await this.context();
    return c.url ? `The Workspace shows "${c.title || c.name}" at ${c.url}.` : 'The Workspace is on its start page.';
  }

  toPoint([sx, sy]) {
    const g = this.geom;
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new ActionError('Coordinate must be two numbers');
    if (sx < 0 || sy < 0 || sx > g.shotW || sy > g.shotH) {
      throw new ActionError(`Coordinate [${sx}, ${sy}] is outside the ${g.shotW}x${g.shotH} screenshot`);
    }
    return { x: (sx * g.bounds.width) / g.shotW, y: (sy * g.bounds.height) / g.shotH };
  }

  toShot({ x, y }) {
    const g = this.geom;
    return [Math.round((x * g.shotW) / g.bounds.width), Math.round((y * g.shotH) / g.bounds.height)];
  }

  // The Workspace overlay covers exactly the page, so page points are local points.
  toLocal(p) { return { x: p.x, y: p.y }; }
  shotToLocal(c) { return this.toPoint(c); }

  glide() { return GLIDE[this.getSettings().mouseSpeed] ?? GLIDE.balanced; }

  async masks() {
    if (this.getSettings().maskSecrets === false) return { rects: [], note: '' };
    let rects = [];
    try { rects = (await this.driver.evaluate(SECRETS_JS)) || []; } catch {}
    const note = rects.length ? `${rects.length === 1 ? 'A password field is' : `${rects.length} password or card fields are`} hidden from you.` : '';
    return { rects, note };
  }

  async screenshot({ settle = true } = {}) {
    if (!this.geom) await this.beginSession();
    if (settle) await this.driver.settle({ quietMs: 160, maxMs: 1500 });
    const mask = await this.masks();
    const g = this.geom;
    const img = await this.driver.shot({ width: g.shotW, height: g.shotH, quality: 0.8, masks: mask.rects });
    if (mask.note) img.note = mask.note;
    return img;
  }

  async zoom(region) {
    if (!Array.isArray(region) || region.length !== 4) throw new ActionError('zoom needs region [x0, y0, x1, y1]');
    let [x0, y0, x1, y1] = region.map(Number);
    if (x1 < x0) [x0, x1] = [x1, x0];
    if (y1 < y0) [y0, y1] = [y1, y0];
    const g = this.geom;
    x0 = Math.max(0, x0); y0 = Math.max(0, y0);
    x1 = Math.min(g.shotW, x1); y1 = Math.min(g.shotH, y1);
    if (x1 - x0 < 4 || y1 - y0 < 4) throw new ActionError('zoom region is too small');
    await this.driver.settle({ quietMs: 120, maxMs: 800 });
    const mask = await this.masks();
    const a = this.toPoint([x0, y0]), b = this.toPoint([x1, y1]);
    const area = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
    const fit = Math.min(g.shotW / area.w, g.shotH / area.h, 4);
    const width = Math.max(1, Math.round(area.w * fit)), height = Math.max(1, Math.round(area.h * fit));
    const img = await this.driver.shot({ width, height, region: area, quality: 0.85, masks: mask.rects });
    if (mask.note) img.note = mask.note;
    return img;
  }

  _mods(text) {
    let bits = 0;
    for (const part of String(text || '').split('+').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
      const m = MOD_NAMES[part];
      if (!m) throw new ActionError(`Unknown modifier "${part}"`);
      bits |= MOD_BITS[m];
    }
    return bits;
  }

  _mouse(type, p, extra = {}) {
    return this.driver.cdp('Input.dispatchMouseEvent', {
      type, x: p.x, y: p.y, buttons: this.buttons, pointerType: 'mouse', ...extra,
    });
  }

  // Shows Claude's pointer gliding to the spot, then moves the page's pointer there.
  async _moveTo(p, { label, modifiers = 0, signal } = {}) {
    const duration = this.glide();
    this.ui.overlay({ type: 'cursor', ...this.toLocal(p), duration, label });
    if (duration && this.driver.visible()) await sleep(duration * 1000, signal);
    this.pointer = { x: p.x, y: p.y };
    await this._mouse('mouseMoved', p, { modifiers });
  }

  async _click(p, { button = 'left', count = 1, modifiers = 0 } = {}) {
    for (let i = 1; i <= count; i++) {
      this.buttons |= BUTTON_BITS[button];
      await this._mouse('mousePressed', p, { button, clickCount: i, modifiers });
      this.buttons &= ~BUTTON_BITS[button];
      await this._mouse('mouseReleased', p, { button, clickCount: i, modifiers });
    }
  }

  async _keys(combo, repeat = 1) {
    const { down, up } = keyEvents(combo);
    for (let i = 0; i < repeat; i++) {
      for (const e of down) await this.driver.cdp('Input.dispatchKeyEvent', e);
      for (const e of up) await this.driver.cdp('Input.dispatchKeyEvent', e);
    }
  }

  async _type(text) {
    // Plain text goes in as one insertion; Return and Tab are real key presses so
    // forms submit and focus moves.
    const parts = text.split(/(\r\n|\n|\t)/);
    for (const part of parts) {
      if (!part) continue;
      if (part === '\n' || part === '\r\n') await this._keys('Return');
      else if (part === '\t') await this._keys('Tab');
      else await this.driver.cdp('Input.insertText', { text: part });
    }
  }

  async _selection() {
    const sel = await this.driver.evaluate(SELECTION_JS).catch(() => null);
    if (sel?.secret) throw new ActionError("That's a password field. Its contents can't be copied.");
    return String(sel?.text || '');
  }

  async _browserKey(found) {
    switch (found.action) {
      case 'copy': {
        const text = await this._selection();
        if (!text) return 'Nothing is selected, so nothing was copied.';
        this.clipboard = text;
        return `Copied ${text.length} characters to the Workspace clipboard.`;
      }
      case 'cut': {
        const text = await this._selection();
        if (!text) return 'Nothing is selected, so nothing was cut.';
        this.clipboard = text;
        await this._keys('BackSpace');
        return `Cut ${text.length} characters to the Workspace clipboard.`;
      }
      case 'paste':
        if (!this.clipboard) {
          throw new ActionError("The Workspace clipboard is empty: copy something in the Workspace first. It never reads the user's own clipboard; if they want to paste something of theirs, ask them to paste it into the Workspace window.");
        }
        await this.driver.cdp('Input.insertText', { text: this.clipboard });
        return 'OK';
      case 'back': await this.driver.back(); return 'OK';
      case 'forward': await this.driver.forward(); return 'OK';
      case 'reload': await this.driver.reload(); return 'OK';
      default: return 'OK';
    }
  }

  // Runs one toolset member. Returns a string, or an image for screenshot/zoom.
  async run(name, input = {}, { signal } = {}) {
    if (!this.geom) await this.beginSession();
    await this.driver.ensure();
    switch (name) {
      case 'screenshot':
        return { image: await this.screenshot() };
      case 'zoom':
        return { image: await this.zoom(input.region) };
      case 'cursor_position': {
        const [x, y] = this.toShot(this.pointer);
        return `X=${x}, Y=${y}`;
      }
      case 'mouse_move':
        await this._moveTo(this.toPoint(input.coordinate), { signal });
        return 'OK';
      case 'left_click': case 'right_click': case 'middle_click':
      case 'double_click': case 'triple_click': {
        const button = name === 'right_click' ? 'right' : name === 'middle_click' ? 'middle' : 'left';
        const count = name === 'double_click' ? 2 : name === 'triple_click' ? 3 : 1;
        const modifiers = this._mods(input.text);
        const p = Array.isArray(input.coordinate) ? this.toPoint(input.coordinate) : this.pointer;
        await this._moveTo(p, { modifiers, signal });
        await this._click(p, { button, count, modifiers });
        this.ui.overlay({ type: 'click', ...this.toLocal(p), button, count });
        return 'OK';
      }
      case 'left_click_drag': {
        const a = this.toPoint(input.start_coordinate);
        const b = this.toPoint(input.coordinate);
        const modifiers = this._mods(input.text);
        this.ui.overlay({ type: 'drag', from: a, to: b, duration: Math.max(this.glide(), 0.25) });
        await this._mouse('mouseMoved', a, { modifiers });
        this.buttons |= 1;
        await this._mouse('mousePressed', a, { button: 'left', clickCount: 1, modifiers });
        const steps = 12;
        for (let i = 1; i <= steps; i++) {
          const p = { x: a.x + ((b.x - a.x) * i) / steps, y: a.y + ((b.y - a.y) * i) / steps };
          await this._mouse('mouseMoved', p, { button: 'left', modifiers });
          await sleep(12);
        }
        this.buttons &= ~1;
        await this._mouse('mouseReleased', b, { button: 'left', clickCount: 1, modifiers });
        this.pointer = { x: b.x, y: b.y };
        return 'OK';
      }
      case 'left_mouse_down':
        this.buttons |= 1;
        await this._mouse('mousePressed', this.pointer, { button: 'left', clickCount: 1 });
        return 'OK';
      case 'left_mouse_up':
        this.buttons &= ~1;
        await this._mouse('mouseReleased', this.pointer, { button: 'left', clickCount: 1 });
        return 'OK';
      case 'scroll': {
        const dir = input.scroll_direction;
        if (!['up', 'down', 'left', 'right'].includes(dir)) throw new ActionError('scroll_direction must be up, down, left or right');
        const amount = Math.max(1, Math.min(50, Number(input.scroll_amount) || 3));
        const p = Array.isArray(input.coordinate) ? this.toPoint(input.coordinate) : this.pointer;
        if (Array.isArray(input.coordinate)) {
          this.pointer = { x: p.x, y: p.y };
          await this._mouse('mouseMoved', p);
        }
        this.ui.overlay({ type: 'cursor', ...this.toLocal(p), duration: 0 });
        this.ui.overlay({ type: 'scroll', ...this.toLocal(p), direction: dir });
        const px = amount * 100;
        await this._mouse('mouseWheel', p, {
          deltaX: dir === 'left' ? -px : dir === 'right' ? px : 0,
          deltaY: dir === 'up' ? -px : dir === 'down' ? px : 0,
          modifiers: this._mods(input.text),
        });
        return 'OK';
      }
      case 'type': {
        const text = String(input.text ?? '');
        if (text.length > 20000) throw new ActionError('Text is too long to type in one go');
        this.ui.overlay({ type: 'typing', text: text.slice(0, 80) });
        await this._type(text);
        return 'OK';
      }
      case 'key': {
        const combo = String(input.text || '');
        const repeat = Math.max(1, Math.min(100, Number(input.repeat) || 1));
        const special = browserAction(combo);
        if (special?.error) throw new ActionError(special.error);
        this.ui.overlay({ type: 'key', text: combo, repeat });
        if (special?.action) return this._browserKey(special);
        await this._keys(combo, repeat);
        return 'OK';
      }
      case 'hold_key': {
        const duration = Math.max(0, Math.min(30, Number(input.duration) || 0.5));
        const combo = String(input.text || '');
        if (browserAction(combo)?.error) throw new ActionError(browserAction(combo).error);
        this.ui.overlay({ type: 'key', text: combo, hold: duration });
        const { down, up } = keyEvents(combo);
        for (const e of down) await this.driver.cdp('Input.dispatchKeyEvent', e);
        await sleep(duration * 1000, signal);
        for (const e of up) await this.driver.cdp('Input.dispatchKeyEvent', e);
        return 'OK';
      }
      case 'open_url': {
        const url = normalizeUrl(input.url);
        this.ui.overlay({ type: 'key', text: `Opening ${url}` });
        await this.driver.navigate(url);
        return 'OK';
      }
      case 'open_app':
        throw new ActionError(`The Workspace is a web browser, so it can't open ${input.app || 'Mac apps'}. Use the website with open_url, or tell the user this needs Updraft set to "Your screen" in Settings.`);
      case 'wait': {
        const ms = Math.max(0, Math.min(60, Number(input.duration) || 1)) * 1000;
        await sleep(ms, signal);
        return 'OK';
      }
      default:
        throw new ActionError(`Updraft does not implement the computer action "${name}"`);
    }
  }
}
