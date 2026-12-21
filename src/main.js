// Updraft: press a hotkey, say or type what you want, and Claude does it on your Mac.
import {
  app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, Menu, nativeImage,
  safeStorage, screen, session, shell, systemPreferences, Tray,
} from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import os from 'node:os';
import { appendFileSync, writeFileSync } from 'node:fs';
import { Bridge } from './bridge.js';
import { Helper, Listener } from './helper.js';
import { Store } from './settings.js';
import { Auth } from './auth.js';
import { Executor, ExecutorSwitch } from './executor.js';
import { Workspace } from './workspace.js';
import { WorkspaceExecutor } from './workspace-executor.js';
import { addressFor } from './workspace-input.js';
import { PhoneServer } from './phone.js';
import { Agent } from './agent.js';
import { ClaudeCodeAgent, claudeCodeStatus } from './claude-code.js';
import { CodexAgent, OpenCodeAgent, codexStatus, openCodeStatus, openCodeModels, cachedOpenCodeModels, geminiStatus } from './cli-engines.js';
import { assistantInfo } from './assistant.js';
import { EventEmitter } from 'node:events';
import { trayIconPng } from './icon.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const ui = (f) => path.join(here, '..', 'ui', f);
const SMOKE = process.argv.includes('--smoke');
// --selftest: check, inside the real app and with its permissions, that the helper
// tells Updraft's own input apart from yours. Moves the pointer in a small circle.
const SELFTEST = process.argv.includes('--selftest');
const PANEL_W = 560;
const PANEL_GAP = 14; // the bar sits this far above the bottom of the screen

if (!app.requestSingleInstanceLock()) app.quit();

let store, helper, listener, auth, executor, agent, tray, bridge, ccAgent, codexAgent, ocAgent, workspace, phone, screenExec, wsExec;
let panel = null, overlay = null, capture = null, settingsWin = null, connectWin = null;
let lastExternal = null;     // the app the person was using, to hand focus back to
let registeredHotkey = null;
let lastEscAt = 0;

// Where Claude works: your real screen (default), or its own Workspace window.
const onWorkspace = () => store?.get('target') === 'workspace';

// ---------- windows ----------

const prefs = (extra = {}) => ({
  preload: path.join(here, 'preload.cjs'),
  contextIsolation: true,
  nodeIntegration: false,
  sandbox: true,
  ...extra,
});

// The display Claude works on: the one picked in Settings, else the main one.
function primary() {
  const want = store?.get('display');
  if (want && want !== 'primary') {
    const d = screen.getAllDisplays().find((x) => String(x.id) === String(want));
    if (d) return d;
  }
  return screen.getPrimaryDisplay();
}

function listDisplays() {
  const main = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d, i) => ({
    id: String(d.id),
    label: `${d.label || `Display ${i + 1}`} · ${d.size.width}×${d.size.height}${d.id === main ? ' (main)' : ''}`,
  }));
}

// Moves the bar, the overlay and the screen feed to the chosen display.
function applyDisplay() {
  const d = primary();
  overlay?.setBounds(d.bounds);
  if (panel) {
    const wa = d.workArea;
    const h = panel.getBounds().height;
    panel.setPosition(Math.round(wa.x + (wa.width - PANEL_W) / 2), wa.y + wa.height - h - PANEL_GAP);
  }
  if (capture && !capture.isDestroyed()) capture.webContents.reload();
  agent?.newSession();
}

const launcher = {
  openApp: (name) => new Promise((resolve, reject) => {
    execFile('/usr/bin/open', ['-a', name], { timeout: 8000 }, (err) => (err ? reject(new Error(`No app called ${name}`)) : resolve()));
  }),
  openUrl: async (url) => {
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
    if (!/^https?:\/\//i.test(url)) throw new Error('Only web links can be opened');
    await shell.openExternal(url);
  },
};

function createPanel() {
  const wa = primary().workArea;
  panel = new BrowserWindow({
    width: PANEL_W, height: 64,
    x: Math.round(wa.x + (wa.width - PANEL_W) / 2), y: wa.y + wa.height - 64 - PANEL_GAP,
    frame: false, transparent: true, resizable: false, movable: true, show: false,
    alwaysOnTop: true, skipTaskbar: true, hasShadow: false, fullscreenable: false,
    webPreferences: prefs(),
  });
  panel.setAlwaysOnTop(true, 'screen-saver');
  panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  panel.setContentProtection(true); // Claude never sees its own control bar
  panel.loadFile(ui('panel.html'));
  panel.on('blur', () => panel.webContents.send('panel:focus', false));
  panel.on('focus', () => panel.webContents.send('panel:focus', true));
}

function createOverlay() {
  const b = primary().bounds;
  overlay = new BrowserWindow({
    ...b, frame: false, transparent: true, focusable: false, resizable: false, movable: false,
    show: false, skipTaskbar: true, hasShadow: false, enableLargerThanScreen: true, fullscreenable: false,
    webPreferences: prefs(),
  });
  overlay.setAlwaysOnTop(true, 'pop-up-menu');
  overlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlay.setIgnoreMouseEvents(true, { forward: true });
  overlay.setContentProtection(true); // drawings are for the person, not for Claude
  overlay.loadFile(ui('overlay.html'));
  overlay.webContents.once('did-finish-load', () => { if (!SMOKE) overlay.showInactive(); announceAssistant(); });
}

// The live screen feed runs only while Claude works on your screen. In the
// Workspace nothing captures your screen at all.
function createCapture() {
  if (capture && !capture.isDestroyed()) return;
  const win = new BrowserWindow({
    width: 320, height: 200, show: false, skipTaskbar: true,
    webPreferences: prefs({ backgroundThrottling: false }),
  });
  capture = win;
  win.on('closed', () => { if (capture === win) { capture = null; captureApi.live = false; } });
  win.loadFile(ui('capture.html'), { query: SMOKE ? { smoke: '1' } : {} });
}

function destroyCapture() {
  const win = capture;
  capture = null;
  captureApi.live = false;
  for (const r of captureApi.reqs.values()) { clearTimeout(r.timer); r.reject(new Error('The screen feed was stopped')); }
  captureApi.reqs.clear();
  if (win && !win.isDestroyed()) win.destroy(); // ends the capture stream
}

function syncCapture() {
  if (onWorkspace()) destroyCapture();
  else createCapture();
}

function openSettings(tab) {
  if (settingsWin && !settingsWin.isDestroyed()) {
    settingsWin.show();
    settingsWin.focus();
    if (tab) settingsWin.webContents.send('settings:tab', tab);
    app.focus({ steal: true });
    return;
  }
  settingsWin = new BrowserWindow({
    width: 560, height: 760, minWidth: 480, minHeight: 520, show: false,
    title: 'Updraft', titleBarStyle: 'hiddenInset', backgroundColor: '#111015',
    webPreferences: prefs(),
  });
  settingsWin.loadFile(ui('settings.html'), { query: tab ? { tab } : {} });
  settingsWin.once('ready-to-show', () => { if (SMOKE) return; settingsWin.show(); app.focus({ steal: true }); });
  settingsWin.on('closed', () => { settingsWin = null; });
}

// The Connect iPhone window: a QR code and pairing code, and your phones.
function openConnect() {
  if (connectWin && !connectWin.isDestroyed()) {
    connectWin.show();
    connectWin.focus();
    app.focus({ steal: true });
    return;
  }
  connectWin = new BrowserWindow({
    width: 420, height: 640, resizable: false, maximizable: false, fullscreenable: false, show: false,
    title: 'Connect iPhone', titleBarStyle: 'hiddenInset', backgroundColor: '#15131c',
    webPreferences: prefs(),
  });
  connectWin.loadFile(ui('connect.html'));
  connectWin.once('ready-to-show', () => { if (SMOKE) return; connectWin.show(); app.focus({ steal: true }); });
  connectWin.on('closed', () => {
    connectWin = null;
    phone?.closePairing(); // a code is only good while this window is open
  });
}

// ---------- panel focus ----------

async function showPanel() {
  try {
    const front = await helper.call('frontmost');
    if (front?.pid && front.pid !== process.pid) lastExternal = front;
  } catch {}
  panel.show();
  panel.focus();
  app.focus({ steal: true });
  panel.webContents.send('panel:shown');
}

// Hiding the bar doesn't stop Claude: the edge glow shows it's still working, and
// the hotkey brings the bar back.
function hidePanel() {
  if (!agent.running) {
    listener.stop();
    panel.webContents.send('voice:state', { listening: false });
  }
  panel.hide();
  returnFocus();
}

async function returnFocus() {
  if (!lastExternal?.pid) return;
  try { await helper.call('activate', { pid: lastExternal.pid }); } catch {}
}

function togglePanel() {
  if (!panel) return;
  if (agent.running) {
    if (panel.isVisible()) agent.stop(); // the hotkey again stops Claude
    else panel.showInactive();          // a hidden bar comes back first
    return;
  }
  if (panel.isVisible() && panel.isFocused()) hidePanel();
  else showPanel();
}

// While the person is typing in the bar, Claude's keystrokes would land in it,
// so actions wait until focus goes back to their app.
async function waitForPanelBlur(signal) {
  if (!panel?.isFocused()) return;
  agent.emit('status', { state: 'paused', text: 'Paused while you type' });
  while (panel.isFocused() && !signal?.aborted) await new Promise((r) => setTimeout(r, 80));
}

function setPanelHeight(h) {
  if (!panel) return;
  const wa = primary().workArea;
  const height = Math.max(64, Math.min(Math.round(h), 460));
  const b = panel.getBounds();
  // The bar is anchored at its bottom edge, so it grows upward.
  const bottom = Math.min(b.y + b.height, wa.y + wa.height - 4);
  panel.setBounds({ x: b.x, y: Math.max(wa.y, bottom - height), width: PANEL_W, height });
}

// A click Claude aims at the area under the (invisible to Claude) bar goes through it.
async function passThroughAt(p, fn) {
  const b = panel?.isVisible() ? panel.getBounds() : null;
  const inside = b && p.x >= b.x && p.x <= b.x + b.width && p.y >= b.y && p.y <= b.y + b.height;
  if (!inside) return fn();
  panel.setIgnoreMouseEvents(true);
  try { return await fn(); } finally { setTimeout(() => panel.setIgnoreMouseEvents(false), 150); }
}

// Claude's pointer and drawings go where Claude is working.
function sendOverlay(msg) {
  if (onWorkspace()) workspace?.overlay(msg);
  else if (overlay && !overlay.isDestroyed()) overlay.webContents.send('overlay', msg);
}

function clearOverlays() {
  for (const m of [{ type: 'active', on: false }, { type: 'clear' }, { type: 'target-clear' }]) {
    workspace?.overlay(m);
    if (overlay && !overlay.isDestroyed()) overlay.webContents.send('overlay', m);
  }
}

function sendPanel(channel, payload) {
  if (panel && !panel.isDestroyed()) panel.webContents.send(channel, payload);
}

// ---------- confirmations ----------

let pendingConfirm = null;

function confirmWithUser({ action, risk, source, allowAll = false }) {
  return new Promise((resolve) => {
    if (pendingConfirm) pendingConfirm.resolve(false);
    const id = Date.now();
    pendingConfirm = { id, resolve };
    sendPanel('confirm:show', { id, action, risk, source, allowAll });
    phone?.showConfirm({ id, action, risk, allowAll });
    if (onWorkspace()) workspace.show().catch(() => {}); // so you can see what you're approving
    panel.show();
    panel.focus();
    app.focus({ steal: true });
    const onAbort = () => { if (pendingConfirm?.id === id) answerConfirm(id, false); };
    agent.abort?.signal.addEventListener('abort', onAbort, { once: true });
  });
}

function answerConfirm(id, ok) {
  if (!pendingConfirm || pendingConfirm.id !== id) return;
  const { resolve } = pendingConfirm;
  pendingConfirm = null;
  sendPanel('confirm:hide', { id });
  phone?.clearConfirm(id);
  panel.blur();
  returnFocus().finally(() => resolve(ok === 'all' ? 'all' : !!ok));
}

// ---------- live screen capture ----------

const captureApi = {
  live: false,
  reqs: new Map(),
  next: 1,
  request(op, args = {}, timeout = 8000) {
    return new Promise((resolve, reject) => {
      const reqId = this.next++;
      const timer = setTimeout(() => { this.reqs.delete(reqId); reject(new Error(`capture ${op} timed out`)); }, timeout);
      this.reqs.set(reqId, { resolve, reject, timer });
      if (!capture || capture.isDestroyed()) { clearTimeout(timer); this.reqs.delete(reqId); reject(new Error('The screen feed is off')); return; }
      capture.webContents.send('capture:request', { reqId, op, ...args });
    });
  },
  async grab(args) {
    if (this.live) {
      try { return await this.request('grab', args); } catch (e) { console.error('live grab failed, using fallback:', e.message); }
    }
    return fallbackGrab(args);
  },
  async settle(args) {
    if (this.live) {
      try { return await this.request('settle', args, (args.maxMs || 1500) + 2000); } catch {}
    }
    await new Promise((r) => setTimeout(r, Math.min(350, args.maxMs || 350)));
    return { waitedMs: 350 };
  },
  async info() {
    if (this.live) {
      try { return await this.request('info'); } catch {}
    }
    const d = primary();
    return { w: Math.round(d.size.width * d.scaleFactor), h: Math.round(d.size.height * d.scaleFactor) };
  },
};

async function fallbackGrab({ width, height, region, quality = 0.8, masks }) {
  const d = primary();
  const full = { width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor) };
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: full });
  const src = sources.find((s) => s.display_id === String(d.id)) || sources[0];
  if (!src || src.thumbnail.isEmpty()) throw new Error('Could not capture the screen. Allow Screen Recording for Updraft in System Settings.');
  let img = src.thumbnail;
  if (region) {
    const [x0, y0, x1, y1] = region.map(Math.round);
    img = img.crop({ x: x0, y: y0, width: x1 - x0, height: y1 - y0 });
  }
  const ox = region ? region[0] : 0, oy = region ? region[1] : 0;
  const kx = width / (region ? region[2] - region[0] : full.width), ky = height / (region ? region[3] - region[1] : full.height);
  img = img.resize({ width, height, quality: 'best' });
  if (masks?.length) {
    const bmp = img.toBitmap(); // BGRA
    for (const [x0, y0, x1, y1] of masks) {
      const ax = Math.max(0, Math.floor((x0 - ox) * kx)), ay = Math.max(0, Math.floor((y0 - oy) * ky));
      const bx = Math.min(width, Math.ceil((x1 - ox) * kx)), by = Math.min(height, Math.ceil((y1 - oy) * ky));
      for (let y = ay; y < by; y++) for (let x = ax; x < bx; x++) {
        const i = (y * width + x) * 4;
        bmp[i] = 0x2d; bmp[i + 1] = 0x21; bmp[i + 2] = 0x24; bmp[i + 3] = 255;
      }
    }
    img = nativeImage.createFromBitmap(bmp, { width, height });
  }
  return { data: img.toJPEG(Math.round(quality * 100)).toString('base64'), width, height, mediaType: 'image/jpeg' };
}

// ---------- permissions ----------

function permissions() {
  return {
    accessibility: systemPreferences.isTrustedAccessibilityClient(false),
    screen: systemPreferences.getMediaAccessStatus('screen'),
    microphone: systemPreferences.getMediaAccessStatus('microphone'),
    packaged: app.isPackaged || /Updraft\.app/.test(process.execPath),
    tap: helper?.tapOk ?? false,
  };
}

const PANES = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screen: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
  microphone: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
  speech: 'x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition',
};

// ---------- hotkey ----------

function registerHotkey(accel) {
  if (registeredHotkey) globalShortcut.unregister(registeredHotkey);
  registeredHotkey = null;
  for (const a of [accel, 'Control+Space', 'Alt+Space']) {
    try {
      if (a && globalShortcut.register(a, togglePanel)) { registeredHotkey = a; break; }
    } catch {}
  }
  return registeredHotkey;
}

// ---------- IPC ----------

function wireIpc() {
  ipcMain.on('capture:reply', (_e, { reqId, ok, result, error }) => {
    const r = captureApi.reqs.get(reqId);
    if (!r) return;
    clearTimeout(r.timer);
    captureApi.reqs.delete(reqId);
    ok ? r.resolve(result) : r.reject(new Error(error));
  });
  ipcMain.on('capture:status', (e, s) => {
    if (!capture || capture.isDestroyed() || e.sender !== capture.webContents) return; // a feed that was just stopped
    captureApi.live = !!s.live;
    if (!s.live) console.log('[capture] live feed unavailable:', s.reason);
  });

  ipcMain.on('panel:submit', async (_e, text) => {
    const t = String(text || '').trim();
    if (!t) return;
    panel.blur();
    await returnFocus();
    agent.submit(t);
  });
  ipcMain.on('panel:stop', () => agent.stop());
  ipcMain.on('panel:new', () => agent.newSession());
  ipcMain.on('panel:hide', () => hidePanel());
  ipcMain.on('panel:resize', (_e, h) => setPanelHeight(h));
  ipcMain.on('panel:settings', () => openSettings());
  ipcMain.on('panel:blur', async () => { panel.blur(); await returnFocus(); });
  ipcMain.on('panel:mic', (_e, on) => toggleVoice(on));
  ipcMain.on('confirm:answer', (_e, { id, ok }) => answerConfirm(id, ok));
  ipcMain.handle('displays:list', () => listDisplays());
  ipcMain.handle('mcp:info', () => ({ ...bridge.info(), serverPath: path.join(here, '..', 'mcp', 'server.mjs') }));
  ipcMain.handle('panel:init', async () => ({
    hotkey: registeredHotkey, settings: store.publicSettings(), auth: await readiness(), permissions: permissions(),
    assistant: assistant(),
  }));

  ipcMain.on('overlay:interactive', (e, on) => {
    const w = BrowserWindow.fromWebContents(e.sender);
    if (w && !w.isDestroyed()) w.setIgnoreMouseEvents(!on, { forward: true });
  });

  // The Workspace toolbar.
  ipcMain.handle('ws:state', () => workspace.state());
  ipcMain.on('ws:go', (_e, text) => {
    const url = addressFor(text);
    if (url) workspace.navigate(url).catch((err) => console.error('[workspace]', err.message));
  });
  ipcMain.on('ws:nav', (_e, what) => {
    const fn = { back: () => workspace.back(), forward: () => workspace.forward(), reload: () => workspace.reload(), home: () => workspace.home() }[what];
    fn?.().catch(() => {});
  });
  ipcMain.on('ws:show', () => workspace.show({ focus: true }).catch(() => {}));

  // Settings → Phone.
  ipcMain.handle('phone:state', () => phoneState());
  ipcMain.handle('phone:pair', async () => {
    // The self-test shows the pairing screen without opening the network or Bluetooth.
    if (SMOKE) { phone.openPairing(); return { ...phoneState(), enabled: true, running: true }; }
    store.update({ phoneEnabled: true });
    await startPhone();
    phone.openPairing();
    return phoneState();
  });
  ipcMain.handle('phone:cancelPair', () => { phone.closePairing(); return phoneState(); });
  ipcMain.handle('phone:enable', async (_e, on) => {
    store.update({ phoneEnabled: !!on });
    if (on) await startPhone(); else stopPhone();
    return phoneState();
  });
  ipcMain.handle('phone:remove', (_e, id) => { phone.removeDevice(id); return phoneState(); });
  ipcMain.on('phone:open', () => openConnect());
  ipcMain.handle('phone:qr', async (_e, text) => {
    try { return `data:image/png;base64,${(await helper.call('qr', { text: String(text).slice(0, 500) })).png}`; } catch { return null; }
  });
  ipcMain.handle('ws:clear', async () => { await workspace.clearData(); return true; });

  ipcMain.handle('settings:get', async () => ({
    settings: store.publicSettings(), hotkey: registeredHotkey, memory: store.memory, usage: store.usage,
  }));
  ipcMain.handle('settings:update', (_e, patch) => {
    const s = store.update(patch);
    if ('hotkey' in patch) registerHotkey(patch.hotkey);
    if ('display' in patch) applyDisplay();
    if ('mcpEnabled' in patch) (patch.mcpEnabled ? bridge.start() : bridge.stop());
    if ('target' in patch) { clearOverlays(); syncCapture(); }
    if (['engine', 'ccModel', 'opencodeModel', 'mode', 'customInstructions', 'target'].some((k) => k in patch)) agent.newSession();
    sendPanel('settings:changed', store.publicSettings());
    if (['engine', 'ccModel', 'opencodeModel', 'model'].some((k) => k in patch)) {
      announceAssistant();
      modelOptions().then((o) => phone?.broadcast({ type: 'models', ...o })).catch(() => {});
    }
    return { settings: store.publicSettings(), hotkey: registeredHotkey };
  });
  ipcMain.handle('memory:forget', (_e, i) => { store.forget(i); return store.memory; });
  ipcMain.handle('memory:reset', () => { store.resetMemory(); return store.memory; });

  ipcMain.handle('auth:status', () => auth.status());
  ipcMain.handle('engine:status', () => claudeCodeStatus());
  ipcMain.handle('engines:status', async () => {
    const [claude, codex, opencode] = await Promise.all([claudeCodeStatus(), codexStatus(), openCodeStatus()]);
    return { claude, codex, opencode, gemini: geminiStatus() };
  });
  ipcMain.handle('opencode:models', () => openCodeModels());
  ipcMain.handle('models:list', (_e, fresh) => modelOptions({ fresh: !!fresh }));
  ipcMain.handle('models:set', (_e, choice) => chooseModel(choice));
  ipcMain.handle('auth:test', () => auth.test());
  ipcMain.handle('auth:installAnt', (e) => auth.installAnt((line) => e.sender.send('auth:log', line)));
  ipcMain.handle('auth:signIn', async (e) => {
    const res = await auth.signIn({
      openUrl: (url) => { shell.openExternal(url); e.sender.send('auth:url', url); },
      onLog: (line) => e.sender.send('auth:log', line),
    });
    if (res.ok) { agent.newSession(); res.test = await auth.test(); }
    sendPanel('auth:changed', await auth.status());
    return res;
  });
  ipcMain.on('auth:code', (_e, code) => auth.submitCode(code));
  ipcMain.on('auth:cancel', () => auth.cancelSignIn());
  ipcMain.handle('auth:signOut', async () => { await auth.signOut(); agent.newSession(); return auth.status(); });
  ipcMain.handle('auth:saveKey', async (_e, key) => {
    try { auth.saveApiKey(key); } catch (err) { return { ok: false, error: err.message }; }
    agent.newSession();
    const test = key ? await auth.test() : { ok: true };
    sendPanel('auth:changed', await auth.status());
    return test;
  });

  ipcMain.handle('perm:status', () => permissions());
  ipcMain.handle('perm:request', async (_e, which) => {
    if (which === 'accessibility') systemPreferences.isTrustedAccessibilityClient(true);
    else if (which === 'screen') {
      // Asking for a source triggers the macOS prompt the first time.
      await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 8, height: 8 } }).catch(() => {});
      shell.openExternal(PANES.screen);
    } else if (which === 'microphone') {
      await systemPreferences.askForMediaAccess('microphone').catch(() => false);
    }
    return permissions();
  });
  ipcMain.on('perm:open', (_e, which) => shell.openExternal(PANES[which] || PANES.accessibility));
  ipcMain.on('app:relaunch', () => { app.relaunch(); app.exit(0); });
  ipcMain.on('helper:restart', () => helper.restart().catch(() => {}));
}

// ---------- voice ----------

function toggleVoice(on) {
  if (on && !listener.active) listener.start();
  else if (!on) listener.stop();
  sendPanel('voice:state', { listening: !!on });
}

function wireVoice() {
  listener.on('listening', () => sendPanel('voice:state', { listening: true }));
  listener.on('partial', (m) => sendPanel('voice:partial', m.text));
  listener.on('level', (m) => sendPanel('voice:level', m.rms));
  listener.on('final', async (m) => {
    const text = String(m.text || '').trim();
    if (!text) return;
    if (store.get('voiceAutoSend')) {
      sendPanel('voice:sent', text);
      if (panel.isFocused()) { panel.blur(); await returnFocus(); }
      agent.submit(text);
    } else {
      sendPanel('voice:final', text);
    }
  });
  listener.on('error', (m) => sendPanel('voice:error', m.error));
  listener.on('stopped', ({ crashed }) => {
    sendPanel('voice:state', { listening: false });
    if (crashed) {
      sendPanel('voice:error', permissions().packaged
        ? 'Voice stopped. Check Microphone and Speech Recognition in System Settings.'
        : 'Voice needs the packaged app: run "npm run app". Or press Fn twice to use macOS dictation.');
    }
  });
}

// Can the selected engine reach Claude? method is 'none' when it can't.
async function readiness() {
  const engine = store.get('engine');
  if (engine === 'api') return auth.status();
  if (engine === 'codex') {
    const c = await codexStatus();
    return { method: c.loggedIn ? 'codex' : 'none', codex: c };
  }
  if (engine === 'opencode') {
    const o = await openCodeStatus();
    return { method: o.ready ? 'opencode' : 'none', opencode: o };
  }
  const cc = await claudeCodeStatus();
  return { method: cc.loggedIn ? 'subscription' : 'none', claudeCode: cc };
}

// ---------- engines ----------

// Two ways to reach Claude, chosen in Settings:
//   "subscription": your own Claude Code, signed in with your Claude plan
//   "api":          the Claude API through your Console sign-in (uses API credits)
// The switch forwards to whichever is selected; events from both reach the UI.
class AgentSwitch extends EventEmitter {
  constructor(engines, pick) {
    super();
    this.engines = engines;
    this.pick = pick;
    for (const e of Object.values(engines)) {
      for (const ev of ['status', 'progress', 'reply', 'error', 'user', 'steer', 'done', 'session', 'remembered']) {
        e.on(ev, (payload) => this.emit(ev, payload));
      }
    }
  }
  get active() { return this.engines[this.pick()] || this.engines.subscription; }
  get running() { return Object.values(this.engines).some((e) => e.running); }
  get abort() { return Object.values(this.engines).find((e) => e.running)?.abort || this.active.abort; }
  set gate(fn) { for (const e of Object.values(this.engines)) e.gate = fn; }
  submit(text, opts) {
    const busy = Object.values(this.engines).find((e) => e.running);
    return (busy || this.active).submit(text, opts);
  }
  stop() { for (const e of Object.values(this.engines)) if (e.running) e.stop(); }
  newSession() { for (const e of Object.values(this.engines)) e.newSession(); }
  noteUserInput() { for (const e of Object.values(this.engines)) e.noteUserInput(); }
}

// ---------- agent events to the UI ----------

function wireAgent() {
  for (const ev of ['status', 'progress', 'reply', 'error', 'user', 'steer', 'done', 'session', 'remembered']) {
    agent.on(ev, (payload) => sendPanel(`agent:${ev}`, payload));
  }
  agent.on('status', ({ state }) => {
    const active = state && state !== 'idle';
    sendOverlay({ type: 'active', on: active, state });
  });
  agent.on('done', () => sendOverlay({ type: 'active', on: false }));
  // The Workspace toolbar shows what Claude is doing; a new task brings the
  // window up (without taking focus) unless you turned that off.
  agent.on('status', (s) => workspace.setTask(s));
  agent.on('done', () => workspace.setTask({ state: 'idle' }));
  agent.on('user', () => {
    if (onWorkspace() && store.get('workspaceShow') !== false && !SMOKE) workspace.show().catch(() => {});
  });
}

// ---------- tray ----------

function createTray() {
  const img = nativeImage.createFromBuffer(trayIconPng(), { scaleFactor: 2 });
  img.setTemplateImage(true);
  tray = new Tray(img);
  tray.setToolTip(`Updraft · ${assistant().model}`);
  const menu = () => Menu.buildFromTemplate([
    { label: `Open Updraft${registeredHotkey ? `  (${registeredHotkey.replace('Control', '⌃').replace('Alt', '⌥').replace('+', '')})` : ''}`, click: () => showPanel() },
    { label: phoneMenuLabel(), click: () => openConnect() },
    { label: 'Show Workspace', click: () => workspace.show({ focus: true }).catch(() => {}) },
    { label: 'New session', click: () => agent.newSession() },
    { type: 'separator' },
    { label: 'Settings…', click: () => openSettings() },
    { type: 'separator' },
    { label: 'Quit Updraft', click: () => app.quit() },
  ]);
  tray.on('click', () => tray.popUpContextMenu(menu()));
  tray.on('right-click', () => tray.popUpContextMenu(menu()));
}

function phoneMenuLabel() {
  const on = phone?.listDevices().find((d) => d.online);
  return on ? `iPhone connected (${on.via === 'bluetooth' ? 'Bluetooth' : on.via === 'web' ? 'Safari' : 'Wi-Fi'})…` : 'Connect iPhone…';
}

// ---------- choosing the AI ----------

const CLAUDE_PLAN_MODELS = [['default', 'Claude · plan default'], ['opus', 'Claude Opus'], ['sonnet', 'Claude Sonnet'], ['haiku', 'Claude Haiku · fastest']];
const CLAUDE_API_MODELS = [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-fable-5-2', 'Claude Fable 5.2']];
const PROVIDER_NAMES = { google: 'Google Gemini', openrouter: 'OpenRouter', opencode: 'OpenCode', vercel: 'Vercel', deepseek: 'DeepSeek' };

function currentChoice() {
  const s = store.settings;
  const model = { subscription: s.ccModel || 'default', opencode: s.opencodeModel || '', api: s.model || 'claude-opus-5-5', codex: '' }[s.engine] ?? '';
  return { engine: s.engine || 'subscription', model };
}

// Every AI and model you can pick, grouped, with whether it's ready to use.
let optionsCache = null;
async function modelOptions({ fresh = false } = {}) {
  if (!fresh && optionsCache && Date.now() - optionsCache.at < 60000) return { current: currentChoice(), options: optionsCache.options };
  const [cc, cx, oc, api] = await Promise.all([claudeCodeStatus(), codexStatus(), openCodeStatus(), auth.status()]);
  const options = [];
  const claudeReady = !!(cc.loggedIn && cc.viaSubscription);
  for (const [model, label] of CLAUDE_PLAN_MODELS) {
    options.push({ engine: 'subscription', model, label, group: 'Claude · your plan', ready: claudeReady, fix: claudeReady ? '' : 'On your Mac, run "claude" in Terminal and type /login.' });
  }
  options.push({ engine: 'codex', model: '', label: 'ChatGPT', group: 'ChatGPT · your plan', ready: !!cx.loggedIn, fix: cx.loggedIn ? '' : cx.installed ? 'On your Mac, run "codex login" in Terminal.' : 'Install Codex on your Mac first.' });
  if (oc.installed) {
    const health = store.get('modelHealth') || {};
    const usable = (await openCodeModels()).filter((m) => m.usable);
    const rank = (m) => (health[m.id]?.ok ? 0 : m.provider === 'google' ? 1 : m.free ? 2 : 3);
    for (const m of usable.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))) {
      options.push({
        engine: 'opencode', model: m.id, label: m.name, free: m.free,
        group: health[m.id]?.ok ? 'Worked on this Mac' : `OpenCode · ${PROVIDER_NAMES[m.provider] || m.provider}`,
        ready: !!oc.ready, worked: health[m.id] ? !!health[m.id].ok : null, note: health[m.id] && !health[m.id].ok ? health[m.id].error : '',
        fix: oc.ready ? '' : 'On your Mac, run "opencode auth login" in Terminal.',
      });
    }
  }
  const apiReady = api.method !== 'none';
  for (const [model, label] of CLAUDE_API_MODELS) {
    options.push({ engine: 'api', model, label, group: 'Claude API · credits', ready: apiReady, fix: apiReady ? '' : 'Sign in to the Claude API in Updraft Settings on your Mac.' });
  }
  optionsCache = { at: Date.now(), options };
  return { current: currentChoice(), options };
}

// Switches to an AI and model from the list (Settings or a phone).
async function chooseModel({ engine, model }) {
  const { options } = await modelOptions();
  const pick = options.find((o) => o.engine === engine && o.model === model)
    || (engine === 'opencode' && !model ? { engine, model: '' } : null);
  if (!pick) return { ok: false, error: 'That model isn’t available.' };
  const patch = { engine };
  if (engine === 'subscription') patch.ccModel = model || 'default';
  if (engine === 'opencode') patch.opencodeModel = model;
  if (engine === 'api') patch.model = model;
  store.update(patch);
  agent.newSession();
  announceAssistant();
  sendPanel('settings:changed', store.publicSettings());
  if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('settings:changed', store.publicSettings());
  phone?.broadcast({ type: 'models', ...(await modelOptions()) });
  return { ok: true, ready: pick.ready !== false, fix: pick.fix || '' };
}

// The AI doing the work, by name: "Claude", "ChatGPT", "Gemini"...
function assistant() {
  return assistantInfo(store.settings, cachedOpenCodeModels());
}

function announceAssistant() {
  const a = assistant();
  sendPanel('assistant', a);
  for (const w of [overlay, workspace?.overlayWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('overlay', { type: 'name', name: a.name });
  }
  phone?.broadcast({ type: 'assistant', ...a });
  tray?.setToolTip(`Updraft · ${a.model}`);
}

// ---------- start ----------

app.whenReady().then(async () => {
  if (process.platform === 'darwin' && app.dock) app.dock.hide();
  store = new Store(app.getPath('userData'));
  helper = new Helper();
  listener = new Listener();
  auth = new Auth({ store, safeStorage });

  session.defaultSession.setDisplayMediaRequestHandler(async (_req, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
      const src = sources.find((s) => s.display_id === String(primary().id)) || sources[0];
      callback(src ? { video: src } : {});
    } catch {
      callback({});
    }
  });
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'media' || permission === 'display-capture'));

  createPanel();
  createOverlay();
  syncCapture();
  wireIpc();

  screenExec = new Executor({
    helper,
    capture: captureApi,
    ui: { overlay: sendOverlay, passThroughAt },
    getSettings: () => store.settings,
    getDisplay: primary,
    launcher,
  });
  workspace = new Workspace({
    prefs, toolbarFile: ui('workspace.html'), overlayFile: ui('overlay.html'), homeFile: ui('workspace-home.html'),
  });
  workspace.on('overlay-ready', () => announceAssistant());
  wsExec = new WorkspaceExecutor({ driver: workspace, ui: { overlay: (m) => workspace.overlay(m) }, getSettings: () => store.settings });
  executor = new ExecutorSwitch(() => (onWorkspace() ? wsExec : screenExec));
  bridge = new Bridge({
    dir: app.getPath('userData'), agent: null, executor, auth, permissions,
    showPanel: () => { panel.showInactive(); },
    // The CLI engine that's working (or picked) answers Updraft's MCP tool calls.
    engine: () => [ccAgent, codexAgent, ocAgent].find((a) => a?.running)
      || { codex: codexAgent, opencode: ocAgent }[store.get('engine')] || ccAgent,
  });
  await bridge.listen();
  const common = { auth, executor, helper, store, confirm: confirmWithUser, overlay: sendOverlay };
  const apiAgent = new Agent(common);
  ccAgent = new ClaudeCodeAgent({ ...common, bridge, workdir: path.join(app.getPath('userData'), 'engine') });
  codexAgent = new CodexAgent({ ...common, bridge, workdir: path.join(app.getPath('userData'), 'engine-codex') });
  ocAgent = new OpenCodeAgent({ ...common, bridge, workdir: path.join(app.getPath('userData'), 'engine-opencode') });
  agent = new AgentSwitch({ api: apiAgent, subscription: ccAgent, codex: codexAgent, opencode: ocAgent }, () => store.get('engine'));
  bridge.agent = agent;
  // Typing in the bar only gets in the way on your screen; the Workspace has its own keyboard.
  agent.gate = (signal) => (onWorkspace() ? null : waitForPanelBlur(signal));
  wireAgent();
  wireVoice();
  // Local timing log: how fast each request got its first action. No task text.
  agent.on('done', (d) => {
    try {
      appendFileSync(path.join(app.getPath('userData'), 'runs.jsonl'), JSON.stringify({
        at: new Date().toISOString(), instant: !!d.instant, model: d.instant ? null : d.model || store.get('model'),
        seconds: +d.seconds.toFixed(3), firstActionMs: d.firstActionMs ?? null, steps: d.steps ?? 0, costUSD: +(d.costUSD || 0).toFixed(5),
      }) + '\n');
    } catch {}
  });
  if (store.get('mcpEnabled') && !SMOKE) bridge.start();
  setupPhone();

  helper.on('user_mouse', () => { if (store.get('takeover') && !onWorkspace()) agent.noteUserInput(); });
  helper.on('esc', () => {
    const now = Date.now();
    if (agent.running && now - lastEscAt < 1000) agent.stop();
    lastEscAt = now;
  });
  helper.on('app_activated', (m) => { if (m.pid && m.pid !== process.pid) lastExternal = m; });
  helper.on('exit', (code) => { if (!SMOKE && code !== 0) setTimeout(() => helper.start().catch(() => {}), 1000); });
  helper.start().catch((e) => console.error(e.message));

  if (SELFTEST) return selfTest();
  if (SMOKE) return smokeTest();

  createTray();
  // OpenCode's model names and the list of AI choices take a few seconds to
  // gather; load them now so Settings and phones have them right away.
  modelOptions().then(() => announceAssistant()).catch(() => {});
  registerHotkey(store.get('hotkey'));

  const status = await readiness();
  const p = permissions();
  // The Workspace needs no macOS permissions; your screen needs Accessibility and Screen Recording.
  if (status.method === 'none' || (!onWorkspace() && (!p.accessibility || p.screen !== 'granted'))) openSettings('setup');
  else showPanel();

  screen.on('display-metrics-changed', () => {
    overlay?.setBounds(primary().bounds);
    agent.newSession();
  });
  screen.on('display-removed', () => applyDisplay());
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  phone?.stop();
  bridge?.close();
  ccAgent?.session?.kill();
  codexAgent?._kill();
  ocAgent?._kill();
  helper?.stop();
  listener?.stop();
});
app.on('window-all-closed', (e) => e.preventDefault());
app.on('before-quit', () => { if (workspace) workspace.quitting = true; });
app.on('second-instance', () => showPanel());
// Opening Updraft again (Spotlight, `updraft`, Finder) brings up the bar.
app.on('activate', () => { if (panel && !SMOKE && !SELFTEST) showPanel(); });

async function selfTest() {
  const out = path.join(app.getPath('userData'), 'selftest.json');
  let result;
  try {
    await helper.ready;
    await new Promise((r) => setTimeout(r, 500));
    result = { permissions: permissions(), tap: helper.tapOk, test: await helper.call('selftest', {}, { timeout: 8000 }) };
  } catch (e) {
    result = { error: e.message, permissions: permissions() };
  }
  writeFileSync(out, JSON.stringify(result, null, 2));
  setTimeout(() => app.quit(), 200);
}

async function smokeTest() {
  const waitLoad = (w) => new Promise((r) => (w.webContents.isLoading() ? w.webContents.once('did-finish-load', r) : r()));
  await Promise.all([waitLoad(panel), waitLoad(overlay), ...(capture ? [waitLoad(capture)] : [])]);
  // The screen feed follows the setting: off for the Workspace, on for your screen.
  // Checked in memory only; the settings file isn't touched.
  const feedAtStart = !!capture;
  const saved = store.settings.target;
  store.settings.target = 'screen';
  syncCapture();
  const feedOnScreen = !!capture;
  store.settings.target = 'workspace';
  syncCapture();
  const feedInWorkspace = !!capture;
  store.settings.target = saved;
  syncCapture();
  openSettings('setup');
  await waitLoad(settingsWin);
  openConnect();
  await waitLoad(connectWin);
  if (process.env.UPDRAFT_SMOKE_SHOTS) {
    await new Promise((r) => setTimeout(r, 1500));
    writeFileSync(path.join(app.getPath('userData'), 'connect-smoke.png'), (await connectWin.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
    await new Promise((r) => setTimeout(r, 9000));
    writeFileSync(path.join(app.getPath('userData'), 'settings-smoke.png'), (await settingsWin.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
    await panel.webContents.executeJavaScript(`document.getElementById('line').hidden = false; document.getElementById('line').textContent = 'Clicking the search box'; document.getElementById('stop').hidden = false;`);
    await new Promise((r) => setTimeout(r, 300));
    writeFileSync(path.join(app.getPath('userData'), 'panel-smoke.png'), (await panel.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
  }
  const result = {
    connect: await connectWin.webContents.executeJavaScript('!!document.getElementById("qr")'),
    panel: await panel.webContents.executeJavaScript('!!document.getElementById("input")'),
    overlay: await overlay.webContents.executeJavaScript('!!document.getElementById("layer")'),
    settings: await settingsWin.webContents.executeJavaScript('!!document.getElementById("providers")'),
    helper: await helper.ready.then(() => true).catch((e) => e.message),
    auth: await auth.status(),
    engine: store.get('engine'),
    readiness: await readiness(),
    bridgePort: bridge.port,
    permissions: permissions(),
    target: store.get('target'),
    workspace: await workspaceSmoke().catch((e) => ({ error: e.message })),
    models: await modelOptions({ fresh: true }).then((o) => ({
      count: o.options.length, current: o.current,
      engines: [...new Set(o.options.map((x) => x.engine))],
      ready: [...new Set(o.options.filter((x) => x.ready).map((x) => x.engine))],
    })).catch((e) => ({ error: e.message })),
    screenFeed: { atStart: feedAtStart, onScreen: feedOnScreen, inWorkspace: feedInWorkspace },
  };
  console.log('SMOKE', JSON.stringify(result));
  setTimeout(() => app.quit(), 300);
}

// Drives a test page in the hidden Workspace exactly as Claude would, and checks
// the page saw it. The window is never shown.
async function workspaceSmoke() {
  const wsExec = new WorkspaceExecutor({ driver: workspace, ui: { overlay: () => {} }, getSettings: () => ({ ...store.settings, mouseSpeed: 'fast' }) });
  const page = `<!doctype html><body style="margin:0;font:16px sans-serif">
    <input id=q style="position:absolute;left:20px;top:20px;width:300px;height:30px">
    <button id=b style="position:absolute;left:20px;top:80px;width:140px;height:40px" onclick="this.textContent='clicked'">Click me</button>
    <input id=pw type=password value=hunter2 style="position:absolute;left:20px;top:140px;width:200px;height:30px">
    <div style="height:3000px"></div></body>`;
  await workspace.ensure();
  await workspace.view.webContents.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page));
  const g = await wsExec.beginSession();
  const at = (x, y) => wsExec.toShot({ x, y });
  await wsExec.run('left_click', { coordinate: at(90, 100) });
  await wsExec.run('left_click', { coordinate: at(100, 35) });
  await wsExec.run('type', { text: 'hello from Claude' });
  await wsExec.run('key', { text: 'cmd+a' });
  await wsExec.run('key', { text: 'cmd+c' });
  await wsExec.run('key', { text: 'Right' });
  await wsExec.run('key', { text: 'cmd+v' });
  await wsExec.run('scroll', { scroll_direction: 'down', scroll_amount: 3, coordinate: at(400, 300) });
  const wc = workspace.view.webContents;
  await new Promise((r) => setTimeout(r, 500)); // wheel scrolling is animated
  const dom = await wc.executeJavaScript('({ button: b.textContent, input: q.value, scrollY })');
  await wc.executeJavaScript('scrollTo(0, 0)');
  const shot = await wsExec.screenshot();
  writeFileSync(path.join(app.getPath('userData'), 'workspace-smoke.jpg'), Buffer.from(shot.data, 'base64'));
  const zoom = await wsExec.zoom([...at(10, 10), ...at(340, 190)]);
  let refused = null;
  try { await wsExec.run('key', { text: 'cmd+t' }); } catch (e) { refused = e.message; }
  await workspace.home();
  return {
    geom: g, dom, shot: { w: shot.width, h: shot.height, bytes: shot.data.length, note: shot.note || '' },
    zoom: { w: zoom.width, h: zoom.height }, refused, visible: workspace.visible(),
  };
}

// ---------- phone ----------

function macName() {
  try { return execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim() || os.hostname(); }
  catch { return os.hostname(); }
}

let bluetooth = { state: 'starting', connections: 0 };

function phoneState() {
  return {
    enabled: !!store.get('phoneEnabled'), running: phone.running, pairing: phone.pairingInfo(),
    link: phone.pairingLink(), devices: phone.listDevices(), bluetooth,
  };
}

// Bluetooth rides on the phone server: the helper advertises it and relays each
// Bluetooth channel to the server on localhost.
async function startPhone() {
  await phone.start();
  helper.call('ble_start', { port: phone.port, name: `Updraft on ${phone.macName}` }).catch(() => {});
}

function stopPhone() {
  phone.stop();
  helper.call('ble_stop').catch(() => {});
}

// What the phone shows: the screen Claude works on, about 6 times a second.
// Password fields are blacked out here too.
let phoneMasks = { at: 0, rects: [] };
async function phoneFrame({ maxWidth = 960, quality = 0.6 }) {
  if (onWorkspace()) {
    if (!workspace.alive) return null;
    const { width, height } = await workspace.size();
    const w = Math.min(maxWidth, width), h = Math.round((height * w) / width);
    const masks = (await wsExec.masks()).rects;
    const img = await workspace.shot({ width: w, height: h, masks, quality });
    return Buffer.from(img.data, 'base64');
  }
  const b = primary().bounds;
  const w = Math.min(maxWidth, b.width), h = Math.round((b.height * w) / b.width);
  if (Date.now() - phoneMasks.at > 700) phoneMasks = { at: Date.now(), rects: (await screenExec.masks()).rects };
  const img = await captureApi.grab({ width: w, height: h, quality, masks: phoneMasks.rects });
  return Buffer.from(img.data, 'base64');
}

function setupPhone() {
  phone = new PhoneServer({ dir: app.getPath('userData'), getFrame: phoneFrame, macName: macName() });
  phone.welcomeExtra = () => ({ engine: store.get('engine'), target: store.get('target'), assistant: assistant() });
  phone.on('submit', (text) => agent.submit(text, { source: 'phone' }));
  phone.on('stop', () => agent.stop());
  phone.on('new', () => agent.newSession());
  phone.on('confirm', ({ id, ok }) => answerConfirm(id, ok));
  phone.on('authed', (conn) => modelOptions().then((o) => conn.send({ type: 'models', ...o })).catch(() => {}));
  phone.on('models', (conn) => modelOptions({ fresh: true }).then((o) => conn.send({ type: 'models', ...o })).catch(() => {}));
  phone.on('set-model', async (choice, conn) => {
    const r = await chooseModel(choice).catch((e) => ({ ok: false, error: e.message }));
    if (!r.ok) conn.send({ type: 'error', text: r.error });
    else if (!r.ready) conn.send({ type: 'error', text: `Switched, but it isn't ready yet. ${r.fix}` });
  });
  const tell = () => {
    for (const w of [settingsWin, connectWin]) if (w && !w.isDestroyed()) w.webContents.send('phone:changed', phoneState());
  };
  phone.on('devices', tell);
  phone.on('paired', (d) => {
    if (connectWin && !connectWin.isDestroyed()) connectWin.webContents.send('phone:paired', d);
    tell();
  });
  agent.on('status', (s) => phone.setStatus(s));
  for (const ev of ['progress', 'reply', 'error', 'user', 'steer', 'done', 'remembered']) {
    agent.on(ev, (payload) => phone.broadcast({ type: ev, ...payload }));
  }
  helper.on('ble', (m) => {
    bluetooth = { state: m.state, connections: m.connections || 0, error: m.error };
    tell();
  });
  // A restarted helper forgets Bluetooth; start it again.
  helper.on('ready', () => { if (phone.running) helper.call('ble_start', { port: phone.port, name: `Updraft on ${phone.macName}` }).catch(() => {}); });
  if (store.get('phoneEnabled') && !SMOKE && !SELFTEST) startPhone().catch((e) => console.error('[phone]', e.message));
}
