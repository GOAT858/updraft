import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressFor, browserAction, keyEvents, normalizeUrl, parseCombo } from '../src/workspace-input.js';
import { WorkspaceExecutor } from '../src/workspace-executor.js';
import { ActionError, Executor, ExecutorSwitch } from '../src/executor.js';
import { isMessagingSite } from '../src/safety.js';
import { buildSystemPrompt } from '../src/agent.js';
import { ENGINE_TOOLS, toMember } from '../src/claude-code.js';

// A Workspace window stand-in that records what reaches the page.
function fakeDriver({ selection = { text: '' }, secrets = [] } = {}) {
  const calls = [];
  return {
    calls,
    navigated: [],
    async ensure() {},
    async size() { return { width: 1280, height: 800 }; },
    async cdp(method, params) { calls.push({ method, ...params }); return {}; },
    async evaluate(js) { return js.includes('getSelection') ? selection : secrets; },
    async shot(opts) { calls.push({ method: 'shot', ...opts }); return { data: 'AAAA', width: opts.width, height: opts.height, mediaType: 'image/jpeg' }; },
    async settle() { return { waitedMs: 0 }; },
    async navigate(url) { this.navigated.push(url); },
    async back() { calls.push({ method: 'back' }); },
    async forward() {},
    async reload() {},
    async info() { return { url: 'https://mail.google.com/mail/u/0/#inbox', title: 'Inbox' }; },
    visible() { return false; },
  };
}

function ws(opts) {
  const driver = fakeDriver(opts);
  const overlay = [];
  const ex = new WorkspaceExecutor({ driver, ui: { overlay: (m) => overlay.push(m) }, getSettings: () => ({ vision: 'balanced', mouseSpeed: 'fast', maskSecrets: true }) });
  return { ex, driver, overlay };
}

test('key combos become DevTools key events', () => {
  const ret = keyEvents('Return');
  assert.equal(ret.down.length, 1);
  assert.equal(ret.down[0].type, 'keyDown');
  assert.equal(ret.down[0].text, '\r');

  const tab = keyEvents('cmd+shift+t');
  assert.deepEqual(tab.down.map((e) => e.key), ['Meta', 'Shift', 'T']);
  assert.equal(tab.down[2].modifiers, 4 | 8);
  assert.equal(tab.down[2].text, undefined, 'Command shortcuts type nothing');
  assert.deepEqual(tab.up.map((e) => e.key), ['T', 'Shift', 'Meta']);

  assert.deepEqual(keyEvents('alt+BackSpace').down.at(-1).commands, ['deleteWordBackward']);
  assert.deepEqual(keyEvents('cmd+a').down.at(-1).commands, ['selectAll']);
  assert.equal(keyEvents('Page_Down').down[0].key, 'PageDown');
  assert.equal(parseCombo('shift+1').text, '!');
  assert.throws(() => parseCombo('cmd+nope'), ActionError);
  assert.throws(() => parseCombo('hyper+a'), ActionError);
});

test('browser shortcuts are handled by the Workspace or refused', () => {
  assert.deepEqual(browserAction('cmd+c'), { action: 'copy' });
  assert.deepEqual(browserAction('cmd+['), { action: 'back' });
  assert.deepEqual(browserAction('F5'), { action: 'reload' });
  assert.match(browserAction('cmd+t').error, /single tab/);
  assert.match(browserAction('cmd+l').error, /open_url/);
  assert.match(browserAction('cmd+tab').error, /other apps/);
  assert.match(browserAction('cmd+space').error, /other apps/);
  assert.equal(browserAction('Return'), null);
  assert.equal(browserAction('cmd+Left'), null, 'line start, not back');
});

test('addresses and searches from the toolbar', () => {
  assert.equal(normalizeUrl('gmail.com'), 'https://gmail.com/');
  assert.throws(() => normalizeUrl('file:///etc/passwd'), ActionError);
  assert.throws(() => normalizeUrl('javascript:alert(1)'), ActionError);
  assert.equal(addressFor('mail.google.com'), 'https://mail.google.com/');
  assert.equal(addressFor('localhost:3000'), 'http://localhost:3000/');
  assert.equal(addressFor('weather in lisbon'), 'https://www.google.com/search?q=weather%20in%20lisbon');
});

test('a click lands in the page, scaled from screenshot pixels, without the real mouse', async () => {
  const { ex, driver, overlay } = ws();
  const g = await ex.beginSession();
  assert.deepEqual([g.shotW, g.shotH], [1280, 800]);
  await ex.run('double_click', { coordinate: [640, 400], text: 'shift' });
  const mouse = driver.calls.filter((c) => c.method === 'Input.dispatchMouseEvent');
  assert.deepEqual(mouse.map((c) => `${c.type}:${c.clickCount ?? ''}`), ['mouseMoved:', 'mousePressed:1', 'mouseReleased:1', 'mousePressed:2', 'mouseReleased:2']);
  assert.ok(mouse.every((c) => c.x === 640 && c.y === 400 && c.modifiers === 8));
  assert.ok(overlay.some((m) => m.type === 'click' && m.count === 2));
});

test('typing inserts text, with real Return and Tab presses', async () => {
  const { ex, driver } = ws();
  await ex.beginSession();
  await ex.run('type', { text: 'Hi Dana,\nSee you soon\tok' });
  const seq = driver.calls.map((c) => (c.method === 'Input.insertText' ? `text:${c.text}` : c.method === 'Input.dispatchKeyEvent' ? `${c.type}:${c.key}` : c.method));
  assert.deepEqual(seq, ['text:Hi Dana,', 'keyDown:Enter', 'keyUp:Enter', 'text:See you soon', 'rawKeyDown:Tab', 'keyUp:Tab', 'text:ok']);
});

test('scrolling sends a wheel event to the page', async () => {
  const { ex, driver } = ws();
  await ex.beginSession();
  await ex.run('scroll', { scroll_direction: 'up', scroll_amount: 2, coordinate: [100, 100] });
  const wheel = driver.calls.find((c) => c.type === 'mouseWheel');
  assert.equal(wheel.deltaY, -200);
  assert.equal(wheel.x, 100);
});

test('copy and paste use the Workspace clipboard, never the system one', async () => {
  const { ex, driver } = ws({ selection: { text: 'order #1234' } });
  await ex.beginSession();
  await assert.rejects(() => ex.run('key', { text: 'cmd+v' }), /clipboard is empty/);
  assert.match(await ex.run('key', { text: 'cmd+c' }), /Copied 11 characters/);
  await ex.run('key', { text: 'cmd+v' });
  assert.ok(driver.calls.some((c) => c.method === 'Input.insertText' && c.text === 'order #1234'));

  const secret = ws({ selection: { secret: true } });
  await secret.ex.beginSession();
  await assert.rejects(() => secret.ex.run('key', { text: 'cmd+c' }), /password field/);
});

test('browser keys and pages go to the Workspace; apps are refused', async () => {
  const { ex, driver } = ws();
  await ex.beginSession();
  await ex.run('key', { text: 'cmd+[' });
  assert.ok(driver.calls.some((c) => c.method === 'back'));
  await assert.rejects(() => ex.run('key', { text: 'cmd+t' }), /single tab/);
  await ex.run('open_url', { url: 'github.com' });
  assert.deepEqual(driver.navigated, ['https://github.com/']);
  await assert.rejects(() => ex.run('open_app', { app: 'Notes' }), /web browser/);
  assert.equal(await ex.describeContext(), 'The Workspace shows "Inbox" at https://mail.google.com/mail/u/0/#inbox.');
});

test('password fields are masked in Workspace screenshots', async () => {
  const { ex, driver } = ws({ secrets: [[20, 140, 200, 30]] });
  await ex.beginSession();
  const img = await ex.screenshot();
  assert.match(img.note, /password field is hidden/);
  const shot = driver.calls.find((c) => c.method === 'shot');
  assert.deepEqual(shot.masks, [[20, 140, 200, 30]]);
  assert.deepEqual([shot.width, shot.height], [1280, 800]);
});

test('the switch follows the setting', async () => {
  const { ex } = ws();
  const screen = new Executor({ helper: { call: async () => ({ name: 'Safari' }) }, capture: {}, ui: {}, getSettings: () => ({}), getDisplay: () => ({ bounds: { x: 0, y: 0, width: 100, height: 100 } }) });
  let target = 'workspace';
  const sw = new ExecutorSwitch(() => (target === 'workspace' ? ex : screen));
  assert.equal(sw.target, 'workspace');
  target = 'screen';
  assert.equal(sw.target, 'screen');
  assert.equal(await sw.describeContext(), 'The frontmost app is Safari.');
});

test('Enter in web mail and chat asks first; elsewhere it does not', () => {
  assert.ok(isMessagingSite('https://mail.google.com/mail/u/0/#inbox'));
  assert.ok(isMessagingSite('https://myteam.slack.com/messages'));
  assert.ok(isMessagingSite('https://www.linkedin.com/messaging/thread/1'));
  assert.ok(!isMessagingSite('https://www.linkedin.com/feed/'));
  assert.ok(!isMessagingSite('https://www.google.com/search?q=mail'));
  assert.ok(!isMessagingSite('not a url'));
});

test("Claude is told it works in its own window, and gets open_url", () => {
  const p = buildSystemPrompt({ mode: 'do', engine: 'claude-code', target: 'workspace' });
  assert.match(p, /your own browser window/);
  assert.match(p, /open_url/);
  assert.match(p, /sign in in the Workspace window themselves/);
  assert.doesNotMatch(p, /cmd\+space, the app name/);
  const screen = buildSystemPrompt({ mode: 'do', engine: 'api', target: 'screen' });
  assert.match(screen, /operates the user's Mac/);
  assert.ok(ENGINE_TOOLS.some((t) => t.name === 'open_url'));
  assert.deepEqual(toMember('open_url', { url: 'x.com' }), ['open_url', { url: 'x.com' }]);
});
