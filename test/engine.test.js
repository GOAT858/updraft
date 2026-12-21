// The subscription engine, end to end: a fake `claude` talks to Updraft's real
// MCP endpoint and drives a fake Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Bridge } from '../src/bridge.js';
import { ClaudeCodeAgent, toMember, ENGINE_TOOLS } from '../src/claude-code.js';
import { Executor } from '../src/executor.js';

import { afterEach } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const rigs = [];
afterEach(() => {
  for (const r of rigs.splice(0)) { try { r.agent.newSession(); } catch {} try { r.bridge.close(); } catch {} }
});
const FAKE = path.join(here, 'fixtures', 'fake-claude.mjs');
chmodSync(FAKE, 0o755);

async function rig({ mode = 'basic', settings = {}, frontmost = { name: 'Safari', bundleId: 'com.apple.Safari' } } = {}) {
  process.env.FAKE_MODE = mode;
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-engine-'));
  process.env.FAKE_REPORT = path.join(dir, 'report.json');
  process.env.ANTHROPIC_API_KEY = 'should-be-removed';
  const calls = [];
  const helper = { async call(cmd, args) { calls.push({ cmd, ...args }); return cmd === 'frontmost' ? frontmost : cmd === 'cursor' ? { x: 1, y: 1 } : cmd === 'secure_rects' ? { rects: [] } : {}; } };
  const capture = {
    async grab(o) { return { data: 'AA', width: o.width, height: o.height, mediaType: 'image/jpeg' }; },
    async settle() {}, async info() { return { w: 2880, h: 1800 }; },
  };
  const store = {
    settings: { mode: 'do', approvals: 'smart', instantCommands: true, ccModel: 'default', customInstructions: '', ...settings },
    memory: [], remember() {}, addUsage() {},
  };
  const executor = new Executor({
    helper, capture, ui: { overlay: () => {}, passThroughAt: (_p, fn) => fn() },
    getSettings: () => ({ vision: 'balanced', mouseSpeed: 'fast', ...store.settings }),
    getDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
    launcher: { async openApp() {}, async openUrl() {} },
  });
  const confirms = [];
  const bridge = new Bridge({ dir, agent: null, executor, auth: null, permissions: () => ({}), showPanel: () => {}, engine: () => agent });
  await bridge.listen();
  const agent = new ClaudeCodeAgent({
    auth: null, executor, helper, store, overlay: () => {}, bridge, workdir: path.join(dir, 'engine'), claudeBin: FAKE,
    confirm: async (req) => { confirms.push(req); return false; },
  });
  const events = [];
  for (const e of ['reply', 'error', 'done', 'progress']) agent.on(e, (p) => events.push([e, p]));
  const out = { agent, bridge, calls, events, confirms, report: () => JSON.parse(readFileSync(process.env.FAKE_REPORT, 'utf8')) };
  rigs.push(out);
  return out;
}

test('a task runs through Claude Code and Updraft tools, on the plan', async () => {
  const r = await rig();
  await r.agent.submit('check the weather in Lisbon');
  const reply = r.events.find(([e]) => e === 'reply')?.[1].text;
  assert.match(reply, /^Opened a tab\./);
  assert.match(reply, /image=true/);                // the first message carries the screen
  assert.match(reply, /click=text,image/);          // each action returns the settled screen
  assert.match(reply, /key=ok/);
  assert.ok(r.calls.some((c) => c.cmd === 'click'));
  assert.ok(r.calls.some((c) => c.cmd === 'key' && c.combo === 'cmd+t'));
  assert.ok(r.events.some(([e, p]) => e === 'progress' && p.text === 'Opening a new tab.'));
  assert.ok(!r.events.some(([e, p]) => e === 'progress' && p.text === 'Opened a tab.')); // the final answer isn't repeated
  const done = r.events.find(([e]) => e === 'done')[1];
  assert.equal(done.onPlan, true);
  assert.equal(done.costUSD, 0);
  const rep = r.report();
  assert.equal(rep.hasApiKey, false);               // never falls back to an API key
  const a = rep.args;
  assert.equal(a[a.indexOf('--tools') + 1], '');    // no shell, file or web tools
  assert.ok(a.includes('--strict-mcp-config'));
  assert.equal(a[a.indexOf('--allowedTools') + 1], 'mcp__updraft');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(a.includes('--no-session-persistence'));
  assert.match(a[a.indexOf('--append-system-prompt') + 1], /only with the Updraft tools/);
  r.agent.newSession();
  r.bridge.close();
});

test('the session stays alive for follow-ups', async () => {
  const r = await rig({ mode: 'echo' });
  await r.agent.submit('first thing');
  const firstSession = r.agent.session;
  await r.agent.submit('second thing');
  assert.equal(r.agent.session, firstSession);
  const replies = r.events.filter(([e]) => e === 'reply').map(([, p]) => p.text);
  assert.match(replies[0], /^turn 1: first thing/);
  assert.match(replies[1], /^turn 2: second thing/);
  r.agent.newSession();
  r.bridge.close();
});

test('Enter in a messaging app asks first, without needing API credits', async () => {
  const r = await rig({ mode: 'send', frontmost: { name: 'Messages', bundleId: 'com.apple.MobileSMS' } });
  await r.agent.submit('reply ok to Sam');
  assert.equal(r.confirms.length, 1);
  assert.match(r.confirms[0].action, /Messages/);
  assert.ok(!r.calls.some((c) => c.cmd === 'key'));
  assert.match(r.events.find(([e]) => e === 'reply')[1].text, /^blocked: The user denied/);
  r.agent.newSession();
  r.bridge.close();
});

test('a plan usage limit is reported plainly', async () => {
  const r = await rig({ mode: 'limit' });
  await r.agent.submit('do something');
  assert.match(r.events.find(([e]) => e === 'error')[1].text, /usage limit/);
  r.agent.newSession();
  r.bridge.close();
});

test('tool calls outside a task are refused', async () => {
  const r = await rig();
  const res = await r.agent.handleTool('click', { x: 1, y: 1 });
  assert.equal(res.isError, true);
  assert.ok(!r.calls.some((c) => c.cmd === 'click'));
  r.bridge.close();
});

test('the MCP endpoint needs its token and refuses web pages', async () => {
  const r = await rig();
  const port = await r.bridge.portReady();
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const noToken = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body, headers: { 'content-type': 'application/json' } });
  assert.equal(noToken.status, 401);
  const auth = { authorization: `Bearer ${r.bridge.engineToken()}`, 'content-type': 'application/json' };
  const fromPage = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body, headers: { ...auth, origin: 'https://evil.example' } });
  assert.equal(fromPage.status, 403);
  const ok = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body, headers: auth });
  assert.equal((await ok.json()).result.tools.length, ENGINE_TOOLS.length);
  const note = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), headers: auth });
  assert.equal(note.status, 202);
  const rpcClosed = await fetch(`http://127.0.0.1:${port}/rpc`, { method: 'POST', body: '{}', headers: auth });
  assert.equal(rpcClosed.status, 401); // the coding-agent door stays shut unless turned on
  r.bridge.close();
});

test('tool mapping', () => {
  assert.deepEqual(toMember('click', { x: 5, y: 6, count: 2 }), ['double_click', { coordinate: [5, 6] }]);
  assert.deepEqual(toMember('click', { x: 5, y: 6, button: 'right', modifiers: 'cmd' }), ['right_click', { coordinate: [5, 6], text: 'cmd' }]);
  assert.deepEqual(toMember('press_keys', { keys: 'cmd+t', repeat: 2 }), ['key', { text: 'cmd+t', repeat: 2 }]);
  assert.deepEqual(toMember('scroll', { direction: 'down' }), ['scroll', { scroll_direction: 'down', scroll_amount: 3 }]);
  assert.deepEqual(toMember('drag', { from_x: 1, from_y: 2, to_x: 3, to_y: 4 }), ['left_click_drag', { start_coordinate: [1, 2], coordinate: [3, 4] }]);
});
