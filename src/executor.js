// Runs Claude's computer-use actions on the real Mac.
//
// Claude works in screenshot pixels; the screen works in points. Everything that
// crosses that line goes through toPoint()/toShot(), with one scale for the whole
// session, so clicks land where Claude aimed.

export const VISION = { fast: 1024, balanced: 1280, sharp: 1600 };
export const GLIDE = { fast: 0, balanced: 0.12, deliberate: 0.45 }; // seconds

export const STATE_CHANGING = new Set([
  'left_click', 'right_click', 'middle_click', 'double_click', 'triple_click', 'left_click_drag',
  'left_mouse_down', 'left_mouse_up', 'scroll', 'type', 'key', 'hold_key', 'open_url',
]);

// Fits a page or display into Claude's screenshot size and visual-token budget.
export function shotSize(pw, ph, vision) {
  const maxEdge = VISION[vision] || VISION.balanced;
  let s = Math.min(1, maxEdge / Math.max(pw, ph));
  // Stay inside Opus 5.5's visual-token budget (ceil(w/28) * ceil(h/28) <= 4784).
  while (Math.ceil((pw * s) / 28) * Math.ceil((ph * s) / 28) > 4784) s *= 0.97;
  return { shotW: Math.round(pw * s), shotH: Math.round(ph * s) };
}

export class ActionError extends Error {}

export class Executor {
  constructor({ helper, capture, ui, getSettings, getDisplay, launcher }) {
    this.helper = helper;
    this.launcher = launcher;   // { openApp(name), openUrl(url) }
    this.capture = capture;   // { grab(opts), settle(opts), info() }
    this.ui = ui;             // { overlay(msg), passThroughAt(point, fn) }
    this.getSettings = getSettings;
    this.getDisplay = getDisplay; // () => Electron Display (bounds in points)
    this.geom = null;
    this.target = 'screen';
    this.lookingText = 'Looking at your screen…';
  }

  // Fix the screenshot size for a session. Coordinates Claude sends refer to it.
  async beginSession() {
    const d = this.getDisplay();
    const { width: pw, height: ph } = d.bounds;
    this.geom = { bounds: { ...d.bounds }, ...shotSize(pw, ph, this.getSettings().vision) };
    return this.geom;
  }

  describeScreen() {
    const g = this.geom;
    return `${g.shotW}x${g.shotH} screenshot of a ${g.bounds.width}x${g.bounds.height}-point display`;
  }

  // Where Claude is: the app in front.
  async context() {
    const app = await this.helper.call('frontmost').catch(() => ({}));
    return { kind: 'app', name: app?.name || '', bundleId: app?.bundleId || '' };
  }

  async describeContext() {
    const c = await this.context();
    return c.name ? `The frontmost app is ${c.name}.` : '';
  }

  toPoint([sx, sy]) {
    const g = this.geom;
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) throw new ActionError('Coordinate must be two numbers');
    if (sx < 0 || sy < 0 || sx > g.shotW || sy > g.shotH) {
      throw new ActionError(`Coordinate [${sx}, ${sy}] is outside the ${g.shotW}x${g.shotH} screenshot`);
    }
    return {
      x: g.bounds.x + (sx * g.bounds.width) / g.shotW,
      y: g.bounds.y + (sy * g.bounds.height) / g.shotH,
    };
  }

  toShot({ x, y }) {
    const g = this.geom;
    return [
      Math.round(((x - g.bounds.x) * g.shotW) / g.bounds.width),
      Math.round(((y - g.bounds.y) * g.shotH) / g.bounds.height),
    ];
  }

  // Overlay-local coordinates (the overlay covers the display exactly).
  toLocal(p) {
    return { x: p.x - this.geom.bounds.x, y: p.y - this.geom.bounds.y };
  }

  shotToLocal(c) { return this.toLocal(this.toPoint(c)); }

  glide() { return GLIDE[this.getSettings().mouseSpeed] ?? GLIDE.balanced; }

  // Password fields and private apps (password managers) are blacked out before a
  // frame is encoded, so their contents never leave the Mac. Rects come back from
  // Accessibility in points; the capture draws them in frame pixels.
  async masks() {
    if (this.getSettings().maskSecrets === false) return { rects: [], note: '' };
    let found;
    try {
      found = await this.helper.call('secure_rects', {}, { timeout: 400 });
    } catch {
      return { rects: [], note: '' };
    }
    const info = await this.capture.info();
    const g = this.geom || { bounds: this.getDisplay().bounds }; // the phone view may ask before a session
    const fx = info.w / g.bounds.width, fy = info.h / g.bounds.height;
    const rects = [];
    for (const r of found.rects || []) {
      const x0 = Math.max(0, (r.x - g.bounds.x) * fx - 4), y0 = Math.max(0, (r.y - g.bounds.y) * fy - 4);
      const x1 = Math.min(info.w, (r.x + r.w - g.bounds.x) * fx + 4), y1 = Math.min(info.h, (r.y + r.h - g.bounds.y) * fy + 4);
      if (x1 - x0 > 2 && y1 - y0 > 2) rects.push([x0, y0, x1, y1]);
    }
    let note = '';
    if (found.private) note = `${found.private} is hidden from you because it holds passwords.`;
    else if (rects.length) note = `${rects.length === 1 ? 'A password field is' : `${rects.length} password fields are`} hidden from you.`;
    return { rects, note };
  }

  async screenshot({ settle = true } = {}) {
    const [, mask] = await Promise.all([
      settle ? this.capture.settle({ quietMs: 160, maxMs: 1200 }) : null,
      this.masks(),
    ]);
    const g = this.geom;
    const img = await this.capture.grab({ width: g.shotW, height: g.shotH, quality: 0.8, masks: mask.rects });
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
    const [, mask] = await Promise.all([this.capture.settle({ quietMs: 120, maxMs: 800 }), this.masks()]);
    const info = await this.capture.info();
    const fx = info.w / g.shotW, fy = info.h / g.shotH;
    const src = [x0 * fx, y0 * fy, x1 * fx, y1 * fy];
    const rw = src[2] - src[0], rh = src[3] - src[1];
    const fit = Math.min(g.shotW / rw, g.shotH / rh, 4);
    const width = Math.max(1, Math.round(rw * fit)), height = Math.max(1, Math.round(rh * fit));
    const img = await this.capture.grab({ width, height, region: src, quality: 0.85, masks: mask.rects });
    if (mask.note) img.note = mask.note;
    return img;
  }

  _mods(text) {
    if (!text) return [];
    return String(text).split('+').map((s) => s.trim()).filter(Boolean);
  }

  async _pointerTo(coordinate, label) {
    const p = this.toPoint(coordinate);
    const duration = this.glide();
    this.ui.overlay({ type: 'cursor', ...this.toLocal(p), duration, label });
    await this.helper.call('move', { x: p.x, y: p.y, duration });
    return p;
  }

  // Runs one toolset member. Returns a string, or an image for screenshot/zoom.
  async run(name, input = {}, { signal } = {}) {
    const glide = this.glide();
    switch (name) {
      case 'screenshot':
        return { image: await this.screenshot() };
      case 'zoom':
        return { image: await this.zoom(input.region) };
      case 'cursor_position': {
        const c = await this.helper.call('cursor');
        const [x, y] = this.toShot(c);
        return `X=${x}, Y=${y}`;
      }
      case 'mouse_move': {
        await this._pointerTo(input.coordinate);
        return 'OK';
      }
      case 'left_click': case 'right_click': case 'middle_click':
      case 'double_click': case 'triple_click': {
        const button = name === 'right_click' ? 'right' : name === 'middle_click' ? 'middle' : 'left';
        const count = name === 'double_click' ? 2 : name === 'triple_click' ? 3 : 1;
        const args = { button, count, mods: this._mods(input.text), duration: glide };
        let p;
        if (Array.isArray(input.coordinate)) {
          p = this.toPoint(input.coordinate);
          Object.assign(args, p);
          this.ui.overlay({ type: 'cursor', ...this.toLocal(p), duration: glide });
        } else {
          p = await this.helper.call('cursor');
        }
        await this.ui.passThroughAt(p, () => this.helper.call('click', args));
        this.ui.overlay({ type: 'click', ...this.toLocal(p), button, count });
        return 'OK';
      }
      case 'left_click_drag': {
        const a = this.toPoint(input.start_coordinate);
        const b = this.toPoint(input.coordinate);
        this.ui.overlay({ type: 'drag', from: this.toLocal(a), to: this.toLocal(b), duration: Math.max(glide, 0.25) });
        await this.ui.passThroughAt(a, () => this.helper.call('drag', {
          x1: a.x, y1: a.y, x2: b.x, y2: b.y, mods: this._mods(input.text), duration: glide,
        }));
        return 'OK';
      }
      case 'left_mouse_down':
        await this.helper.call('down', { button: 'left' });
        return 'OK';
      case 'left_mouse_up':
        await this.helper.call('up', { button: 'left' });
        return 'OK';
      case 'scroll': {
        const dir = input.scroll_direction;
        if (!['up', 'down', 'left', 'right'].includes(dir)) throw new ActionError('scroll_direction must be up, down, left or right');
        const args = { direction: dir, amount: Math.max(1, Math.min(50, Number(input.scroll_amount) || 3)), mods: this._mods(input.text) };
        if (Array.isArray(input.coordinate)) {
          const p = this.toPoint(input.coordinate);
          Object.assign(args, p);
          this.ui.overlay({ type: 'cursor', ...this.toLocal(p), duration: 0 });
          this.ui.overlay({ type: 'scroll', ...this.toLocal(p), direction: dir });
        }
        await this.helper.call('scroll', args);
        return 'OK';
      }
      case 'type': {
        const text = String(input.text ?? '');
        if (text.length > 20000) throw new ActionError('Text is too long to type in one go');
        const speed = this.getSettings().mouseSpeed;
        this.ui.overlay({ type: 'typing', text: text.slice(0, 80) });
        await this.helper.call('type', { text, charDelayMs: speed === 'deliberate' ? 18 : 4 });
        return 'OK';
      }
      case 'key': {
        const combo = String(input.text || '');
        const repeat = Math.max(1, Math.min(100, Number(input.repeat) || 1));
        this.ui.overlay({ type: 'key', text: combo, repeat });
        await this.helper.call('key', { combo, repeat });
        return 'OK';
      }
      case 'hold_key': {
        const duration = Math.max(0, Math.min(30, Number(input.duration) || 0.5));
        this.ui.overlay({ type: 'key', text: String(input.text || ''), hold: duration });
        await this.helper.call('hold_key', { combo: String(input.text || ''), duration });
        return 'OK';
      }
      case 'open_app': {
        this.ui.overlay({ type: 'key', text: `Opening ${input.app}` });
        await this.launcher.openApp(String(input.app));
        return 'OK';
      }
      case 'open_url': {
        this.ui.overlay({ type: 'key', text: `Opening ${input.url}` });
        await this.launcher.openUrl(String(input.url));
        return 'OK';
      }
      case 'wait': {
        const ms = Math.max(0, Math.min(60, Number(input.duration) || 1)) * 1000;
        await new Promise((r) => {
          const t = setTimeout(r, ms);
          signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
        });
        return 'OK';
      }
      default:
        throw new ActionError(`Updraft does not implement the computer action "${name}"`);
    }
  }
}

// Forwards to the screen or the Workspace, whichever Settings picks.
export class ExecutorSwitch {
  constructor(pick) { this.pick = pick; }
  get active() { return this.pick(); }
  get geom() { return this.active.geom; }
  get target() { return this.active.target; }
  get lookingText() { return this.active.lookingText; }
  beginSession() { return this.active.beginSession(); }
  describeScreen() { return this.active.describeScreen(); }
  context() { return this.active.context(); }
  describeContext() { return this.active.describeContext(); }
  screenshot(opts) { return this.active.screenshot(opts); }
  zoom(region) { return this.active.zoom(region); }
  run(name, input, opts) { return this.active.run(name, input, opts); }
  toPoint(c) { return this.active.toPoint(c); }
  toShot(p) { return this.active.toShot(p); }
  toLocal(p) { return this.active.toLocal(p); }
  shotToLocal(c) { return this.active.shotToLocal(c); }
}
