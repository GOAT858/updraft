// The Workspace: Updraft's own browser window, where Claude works instead of on
// your screen.
//
// - One window with a small toolbar and a single page. It keeps its own cookies
//   and sign-ins (a separate, persistent browser profile), apart from your browsers.
// - Claude drives the page through the Chrome DevTools protocol (see
//   workspace-executor.js), so it works while the window is hidden, minimized or
//   behind other windows, and never moves your pointer or types on your keyboard.
// - A click-through layer over the page shows Claude's pointer and drawings.
// - Downloads, popups to other apps, and site permissions (camera, microphone,
//   location, notifications, clipboard) are off.
import { app, BrowserWindow, WebContentsView, nativeImage, screen } from 'electron';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { ActionError } from './executor.js';

export const TOOLBAR = 44;
export const PARTITION = 'persist:updraft-workspace';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, message) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(message)), ms); }),
  ]);
}

function paintMasks(img, masks, { region, width, height, view }) {
  const ox = region ? region.x : 0, oy = region ? region.y : 0;
  const kx = width / (region ? region.w : view.width), ky = height / (region ? region.h : view.height);
  const bmp = img.toBitmap(); // BGRA
  const clamp = (v, hi) => Math.max(0, Math.min(hi, v));
  for (const [x, y, w, h] of masks) {
    const ax = clamp(Math.floor((x - ox - 4) * kx), width), ay = clamp(Math.floor((y - oy - 4) * ky), height);
    const bx = clamp(Math.ceil((x + w - ox + 4) * kx), width), by = clamp(Math.ceil((y + h - oy + 4) * ky), height);
    for (let yy = ay; yy < by; yy++) for (let xx = ax; xx < bx; xx++) {
      const i = (yy * width + xx) * 4;
      bmp[i] = 0x2d; bmp[i + 1] = 0x21; bmp[i + 2] = 0x24; bmp[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(bmp, { width, height });
}

export class Workspace extends EventEmitter {
  constructor({ prefs, toolbarFile, overlayFile, homeFile }) {
    super();
    this.prefs = prefs;
    this.toolbarFile = toolbarFile;
    this.overlayFile = overlayFile;
    this.homeUrl = pathToFileURL(homeFile).href;
    this.win = null;
    this.view = null;
    this.overlayWin = null;
    this.quitting = false;
    this.task = { state: 'idle', text: '' };
    this.blocked = '';
    this._ready = null;
    this._size = null;
  }

  get alive() { return !!(this.win && !this.win.isDestroyed() && this.view && !this.view.webContents.isDestroyed()); }

  ensure() {
    if (this.alive && this._ready) return this._ready;
    this._ready = this._create();
    return this._ready;
  }

  async _create() {
    const wa = screen.getPrimaryDisplay().workArea;
    const W = Math.max(800, Math.min(1280, wa.width - 80));
    const H = Math.max(480, Math.min(800, wa.height - TOOLBAR - 70));
    this._size = { width: W, height: H };

    const win = new BrowserWindow({
      width: W, height: H + TOOLBAR, useContentSize: true,
      x: Math.round(wa.x + wa.width - W - 24), y: wa.y + 28,
      show: false, resizable: false, maximizable: false, fullscreenable: false,
      title: 'Updraft Workspace', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 15 },
      backgroundColor: '#15131c',
      webPreferences: this.prefs(),
    });
    this.win = win;
    win.loadFile(this.toolbarFile);
    // Closing only hides it: Claude can keep working, and sign-ins stay.
    win.on('close', (e) => { if (!this.quitting) { e.preventDefault(); win.hide(); } });

    const view = new WebContentsView({
      webPreferences: {
        partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, spellcheck: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    win.contentView.addChildView(view);
    view.setBounds({ x: 0, y: TOOLBAR, width: W, height: H });
    this.view = view;
    this._guard(view.webContents);

    const ov = new BrowserWindow({
      parent: win, ...this._pageRect(), frame: false, transparent: true, focusable: false, resizable: false,
      movable: false, show: false, skipTaskbar: true, hasShadow: false, fullscreenable: false,
      webPreferences: this.prefs(),
    });
    ov.setIgnoreMouseEvents(true, { forward: true });
    ov.loadFile(this.overlayFile);
    ov.webContents.once('did-finish-load', () => this.emit('overlay-ready'));
    this.overlayWin = ov;
    const place = () => { if (!ov.isDestroyed() && !win.isDestroyed()) ov.setBounds(this._pageRect()); };
    const showOverlay = () => { place(); if (!ov.isDestroyed()) ov.showInactive(); };
    win.on('move', place);
    win.on('moved', place);
    win.on('show', showOverlay);
    win.on('restore', showOverlay);
    win.on('hide', () => { if (!ov.isDestroyed()) ov.hide(); });
    win.on('minimize', () => { if (!ov.isDestroyed()) ov.hide(); });
    win.on('closed', () => { if (!ov.isDestroyed()) ov.destroy(); });

    await view.webContents.loadURL(this.homeUrl).catch(() => {});
    this._sendState();
  }

  _pageRect() {
    const cb = this.win.getContentBounds();
    return { x: cb.x, y: cb.y + TOOLBAR, width: cb.width, height: cb.height - TOOLBAR };
  }

  _allowed(url) {
    return /^https?:/i.test(url) || url === 'about:blank' || url.split('#')[0] === this.homeUrl;
  }

  _guard(wc) {
    // A single tab: links that open a new window open here instead.
    wc.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) setImmediate(() => wc.loadURL(url).catch(() => {}));
      return { action: 'deny' };
    });
    // Pages can't hand off to other apps (mailto:, zoommtg:, file:...).
    const block = (e, url) => { if (!this._allowed(url)) e.preventDefault(); };
    wc.on('will-navigate', block);
    wc.on('will-redirect', block);
    const ses = wc.session;
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'fullscreen'));
    ses.setPermissionCheckHandler((_wc, permission) => permission === 'fullscreen');
    ses.on('will-download', (e, item) => {
      e.preventDefault();
      this.blocked = `Download blocked: ${item.getFilename()}`;
      this._sendState();
    });
    // Page zoom would change what a point means; Claude has its zoom tool instead.
    wc.setVisualZoomLevelLimits(1, 1).catch(() => {});
    wc.on('zoom-changed', () => wc.setZoomFactor(1));
    for (const ev of ['did-start-loading', 'did-stop-loading', 'page-title-updated', 'did-navigate-in-page']) {
      wc.on(ev, () => this._sendState());
    }
    wc.on('did-navigate', () => {
      this.blocked = '';
      this._focusEmulation();
      this._sendState();
    });
  }

  // Pages behave as if the window were in front, even when it isn't.
  _focusEmulation() {
    const dbg = this.view?.webContents.debugger;
    if (dbg?.isAttached()) dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }

  async _attach() {
    const wc = this.view.webContents;
    if (wc.getZoomFactor() !== 1) wc.setZoomFactor(1);
    const dbg = wc.debugger;
    if (!dbg.isAttached()) {
      dbg.attach('1.3');
      await dbg.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    }
  }

  async cdp(method, params = {}) {
    await this.ensure();
    await this._attach();
    return withTimeout(this.view.webContents.debugger.sendCommand(method, params), 8000, `${method} timed out`);
  }

  // Runs in an isolated world: the page's own scripts can't tamper with it.
  async evaluate(code) {
    await this.ensure();
    return withTimeout(this.view.webContents.executeJavaScriptInIsolatedWorld(999, [{ code }]), 1500, 'The page did not answer');
  }

  async size() {
    await this.ensure();
    return { ...this._size };
  }

  visible() {
    return !!(this.win && !this.win.isDestroyed() && this.win.isVisible() && !this.win.isMinimized());
  }

  async _viewport() {
    const m = await this.cdp('Page.getLayoutMetrics');
    const v = m.cssVisualViewport || m.visualViewport || {};
    return { x: v.pageX || 0, y: v.pageY || 0, w: v.clientWidth || this._size.width, h: v.clientHeight || this._size.height };
  }

  // A frame of the page at exactly width x height, with secrets painted over.
  async shot({ width, height, region = null, masks = [], quality = 0.8 }) {
    await this.ensure();
    const wc = this.view.webContents;
    let img;
    try {
      const params = region ? { format: 'png' } : { format: 'jpeg', quality: 92 };
      if (region) {
        // Clips are in document coordinates, so add the scroll position.
        const v = await this._viewport();
        params.clip = { x: v.x + region.x, y: v.y + region.y, width: region.w, height: region.h, scale: width / region.w };
      }
      const r = await this.cdp('Page.captureScreenshot', params);
      img = nativeImage.createFromBuffer(Buffer.from(r.data, 'base64'));
    } catch (e) {
      console.error('[workspace] devtools capture failed, using capturePage:', e.message);
      const rect = region
        ? { x: Math.round(region.x), y: Math.round(region.y), width: Math.round(region.w), height: Math.round(region.h) }
        : undefined;
      img = await wc.capturePage(rect, { stayHidden: true, stayAwake: true });
    }
    if (img.isEmpty()) throw new Error('The Workspace page could not be captured');
    const sz = img.getSize();
    if (sz.width !== width || sz.height !== height) img = img.resize({ width, height, quality: 'best' });
    if (masks.length) img = paintMasks(img, masks, { region, width, height, view: this._size });
    return { data: img.toJPEG(Math.round(quality * 100)).toString('base64'), width, height, mediaType: 'image/jpeg' };
  }

  // Waits until the page stops loading and stops changing, up to maxMs.
  async settle({ quietMs = 160, maxMs = 1500 } = {}) {
    await this.ensure();
    const wc = this.view.webContents;
    const t0 = Date.now();
    let last = null, since = Date.now();
    while (Date.now() - t0 < maxMs) {
      let sig;
      try {
        const v = await this._viewport();
        const r = await this.cdp('Page.captureScreenshot', {
          format: 'jpeg', quality: 40, clip: { x: v.x, y: v.y, width: v.w, height: v.h, scale: 0.15 },
        });
        sig = r.data;
      } catch {
        break;
      }
      if (sig === last && !wc.isLoading()) {
        if (Date.now() - since >= quietMs) break;
      } else {
        last = sig;
        since = Date.now();
      }
      await sleep(70);
    }
    return { waitedMs: Date.now() - t0 };
  }

  async _waitLoad(ms) {
    const wc = this.view.webContents;
    await sleep(50);
    if (!wc.isLoading()) return;
    await Promise.race([new Promise((r) => wc.once('did-stop-loading', r)), sleep(ms)]);
  }

  async navigate(url) {
    await this.ensure();
    const wc = this.view.webContents;
    this.blocked = '';
    const load = wc.loadURL(url).catch((e) => {
      const msg = String(e?.message || e);
      if (/ERR_ABORTED|\(-3\)/.test(msg)) return; // replaced by a redirect or another load
      const code = (msg.match(/ERR_[A-Z_]+/) || [])[0] || msg;
      throw new ActionError(`Couldn't open ${url} (${code})`);
    });
    await Promise.race([load, sleep(15000)]);
  }

  async back() {
    await this.ensure();
    const h = this.view.webContents.navigationHistory;
    if (!h.canGoBack()) throw new ActionError('There is no page to go back to.');
    h.goBack();
    await this._waitLoad(8000);
  }

  async forward() {
    await this.ensure();
    const h = this.view.webContents.navigationHistory;
    if (!h.canGoForward()) throw new ActionError('There is no page to go forward to.');
    h.goForward();
    await this._waitLoad(8000);
  }

  async reload() {
    await this.ensure();
    this.view.webContents.reload();
    await this._waitLoad(10000);
  }

  async home() {
    await this.ensure();
    await this.view.webContents.loadURL(this.homeUrl).catch(() => {});
  }

  _isHome(url) { return !url || url.split('#')[0] === this.homeUrl; }

  async info() {
    await this.ensure();
    const wc = this.view.webContents;
    const url = wc.getURL();
    if (this._isHome(url)) return { url: '', title: 'Start page' };
    return { url, title: wc.getTitle() };
  }

  state() {
    if (!this.alive) return { url: '', title: '', home: true, loading: false, canBack: false, canForward: false, task: this.task, blocked: this.blocked };
    const wc = this.view.webContents;
    const url = wc.getURL();
    return {
      url, title: wc.getTitle(), home: this._isHome(url), loading: wc.isLoading(),
      canBack: wc.navigationHistory.canGoBack(), canForward: wc.navigationHistory.canGoForward(),
      task: this.task, blocked: this.blocked,
    };
  }

  _sendState() {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('ws:state', this.state());
  }

  setTask(task) {
    this.task = { state: task.state || 'idle', text: task.text || '' };
    this._sendState();
  }

  // focus: bring it forward and give it the keyboard (when you ask to see it).
  // Otherwise it appears without taking focus from what you're doing.
  async show({ focus = false } = {}) {
    await this.ensure();
    const win = this.win;
    if (focus) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      app.focus({ steal: true });
    } else if (!win.isVisible() && !win.isMinimized()) {
      win.showInactive();
    }
  }

  overlay(msg) {
    if (this.overlayWin && !this.overlayWin.isDestroyed()) this.overlayWin.webContents.send('overlay', msg);
  }

  // Signs the Workspace out of every site and forgets its history.
  async clearData() {
    await this.ensure();
    const ses = this.view.webContents.session;
    await ses.clearStorageData();
    await ses.clearCache();
    this.view.webContents.navigationHistory.clear();
    await this.home();
    this._sendState();
  }
}
