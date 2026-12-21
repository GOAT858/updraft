// Instant commands, step approvals, password masks and the MCP server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseInstant, normalizeCombo, isStopPhrase } from '../src/instant.js';
import { Agent } from '../src/agent.js';
import { Executor } from '../src/executor.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('instant grammar: the obvious phrases match', () => {
  const k = (t) => parseInstant(t)?.steps[0];
  assert.deepEqual(k('scroll down'), { name: 'scroll', input: { scroll_direction: 'down', scroll_amount: 5 } });
  assert.deepEqual(k('Scroll up 3 times.'), { name: 'scroll', input: { scroll_direction: 'up', scroll_amount: 3 } });
  assert.equal(k('new tab').input.text, 'cmd+t');
  assert.equal(k('please reload the page').input.text, 'cmd+r');
  assert.equal(k('next tab').input.text, 'ctrl+Tab');
  assert.equal(k('zoom in').input.text, 'cmd+=');
  assert.equal(k('press command shift t').input.text, 'cmd+shift+t');
  assert.equal(k('hit enter').input.text, 'Return');
  assert.deepEqual(k('press tab 3 times').input, { text: 'Tab', repeat: 3 });
  assert.deepEqual(k('type "hello there"'), { name: 'type', input: { text: 'hello there' } });
  assert.equal(k('double click').name, 'double_click');
  assert.deepEqual(k('open Safari'), { name: 'open_app', input: { app: 'Safari' } });
  assert.deepEqual(k('open github.com'), { name: 'open_url', input: { url: 'https://github.com' } });
  assert.equal(k('scroll to the top').input.text, 'cmd+Up');
});

test('instant grammar: anything fuzzier goes to Claude', () => {
  for (const t of [
    'open settings and turn on dark mode', 'type a reply to Sam', 'open my last email', 'press the blue button',
    'scroll down until you see the pricing table', 'find the cheapest flight', 'open the downloads folder',
    'close all the tabs except this one', 'go to the top of the second section',
  ]) assert.equal(parseInstant(t), null, t);
  assert.equal(normalizeCombo('the big red one'), null);
});

test('"again" repeats the last scroll for a short while', () => {
  const last = { scroll: { direction: 'down', amount: 6 }, at: Date.now() };
  assert.equal(parseInstant('again', { last }).steps[0].input.scroll_amount, 6);
  assert.equal(parseInstant('a little more', { last }).steps[0].input.scroll_amount, 3);
  assert.equal(parseInstant('again', { last: { ...last, at: Date.now() - 60000 } }), null);
  assert.equal(parseInstant('again'), null);
});

test('stop phrases', () => {
  for (const t of ['stop', 'Stop!', 'cancel', 'never mind', 'nevermind']) assert.ok(isStopPhrase(t), t);
  for (const t of ['stop the music', "don't stop"]) assert.ok(!isStopPhrase(t), t);
});

function rig({ settings = {}, script = [] } = {}) {
  const calls = [];
  const requests = [];
  const helper = { async call(cmd, args) { calls.push({ cmd, ...args }); return cmd === 'cursor' ? { x: 10, y: 10 } : cmd === 'frontmost' ? { name: 'Safari' } : cmd === 'secure_rects' ? { rects: [{ x: 100, y: 200, w: 300, h: 40 }] } : {}; } };
  const grabs = [];
  const capture = {
    async grab(o) { grabs.push(o); return { data: 'AA', width: o.width, height: o.height, mediaType: 'image/jpeg' }; },
    async settle() {}, async info() { return { w: 2880, h: 1800 }; },
  };
  const opened = [];
  const store = {
    settings: { model: 'claude-opus-5-5', effort: 'low', speed: 'default', mode: 'do', safetyReviewer: false, maxSteps: 10, approvals: 'smart', instantCommands: true, ...settings },
    memory: [], remember() {}, addUsage() {},
  };
  const executor = new Executor({
    helper, capture, ui: { overlay: () => {}, passThroughAt: (_p, fn) => fn() },
    getSettings: () => ({ vision: 'balanced', mouseSpeed: 'fast', ...store.settings }),
    getDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
    launcher: { async openApp(n) { if (n === 'Nonexistent') throw new Error('no'); opened.push(n); }, async openUrl(u) { opened.push(u); } },
  });
  const client = {
    beta: { messages: { async create(req) {
      requests.push(structuredClone(req));
      const blocks = script.shift() || [{ type: 'text', text: 'done' }];
      const events = [{ type: 'message_start', message: { id: 'm' + requests.length, content: [], usage: {} } }];
      blocks.forEach((b, index) => {
        if (b.type === 'tool_use') {
          events.push({ type: 'content_block_start', index, content_block: { ...b, input: {} } });
          events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        } else {
          events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
          events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
        }
        events.push({ type: 'content_block_stop', index });
      });
      events.push({ type: 'message_delta', delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, usage: {} });
      return { async *[Symbol.asyncIterator]() { yield* events; } };
    } } },
  };
  const confirms = [];
  const answers = [];
  const agent = new Agent({
    auth: { client: () => client }, executor, helper, store, overlay: () => {},
    confirm: async (req) => { confirms.push(req); return answers.length ? answers.shift() : true; },
  });
  const events = [];
  for (const e of ['reply', 'error', 'done']) agent.on(e, (p) => events.push([e, p]));
  return { agent, calls, requests, opened, confirms, answers, events, grabs, store };
}

test('an instant command runs locally: no request to Claude', async () => {
  const r = rig();
  await r.agent.submit('new tab');
  assert.equal(r.requests.length, 0);
  assert.ok(r.calls.some((c) => c.cmd === 'key' && c.combo === 'cmd+t'));
  const done = r.events.find(([e]) => e === 'done')[1];
  assert.equal(done.instant, true);
  assert.ok(done.firstActionMs < 200);
});

test('an unknown app falls back to Claude', async () => {
  const r = rig();
  await r.agent.submit('open Nonexistent');
  assert.equal(r.requests.length, 1);
  assert.match(r.requests[0].messages[0].content[0].text, /open Nonexistent/);
});

test('instant commands are off in teach mode and when disabled', async () => {
  const r = rig({ settings: { mode: 'teach' } });
  await r.agent.submit('scroll down');
  assert.equal(r.requests.length, 1);
  const r2 = rig({ settings: { instantCommands: false } });
  await r2.agent.submit('new tab');
  assert.equal(r2.requests.length, 1);
});

test('"every step" approvals ask before each action, until "allow for this task"', async () => {
  const tu = (id, name, input) => ({ type: 'tool_use', id, name, toolset_name: 'computer', input });
  const r = rig({
    settings: { approvals: 'always' },
    script: [[tu('a', 'left_click', { coordinate: [100, 100] }), tu('b', 'type', { text: 'hi' }), tu('c', 'key', { text: 'Return' })]],
  });
  r.answers.push(true, 'all');
  await r.agent.submit('do the thing');
  assert.equal(r.confirms.length, 2); // click asked, type asked + "all", Return ran without asking
  assert.equal(r.confirms[0].action, 'Click the marked spot');
  assert.equal(r.confirms[1].action, 'Type “hi”');
  assert.ok(r.calls.some((c) => c.cmd === 'key' && c.combo === 'Return'));
});

test('a denied step is not performed', async () => {
  const tu = (id, name, input) => ({ type: 'tool_use', id, name, toolset_name: 'computer', input });
  const r = rig({ settings: { approvals: 'always' }, script: [[tu('a', 'left_click', { coordinate: [5, 5] })]] });
  r.answers.push(false);
  await r.agent.submit('click it somewhere');
  assert.ok(!r.calls.some((c) => c.cmd === 'click'));
  assert.equal(r.requests[1].messages[0].content[0].is_error, true);
});

test('password fields are masked in frame pixels and Claude is told', async () => {
  const r = rig();
  await r.agent.submit('log me in');
  const g = r.grabs[0];
  // A 300x40-point field at (100,200) on a 1440x900 display captured at 2880x1800.
  assert.deepEqual(g.masks[0].map(Math.round), [196, 396, 804, 484]);
  assert.match(r.requests[0].messages[0].content[0].text, /password field is hidden/);
});

test('masking can be turned off', async () => {
  const r = rig({ settings: { maskSecrets: false } });
  await r.agent.submit('look');
  assert.deepEqual(r.grabs[0].masks, []);
});

test('MCP server: handshake, tools and a call through the bridge', async () => {
  const token = 'test-token';
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ auth: req.headers.authorization, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json');
    const { method } = JSON.parse(body);
    if (method === 'status') res.end(JSON.stringify({ result: { busy: false, signedIn: true } }));
    else if (method === 'do') res.end(JSON.stringify({ result: { reply: 'Opened it.', error: null } }));
    else if (method === 'screenshot') res.end(JSON.stringify({ result: { data: 'AA', mediaType: 'image/jpeg', note: 'A password field is hidden from you.' } }));
    else res.end(JSON.stringify({ error: 'nope' }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-mcp-'));
  const bridgeFile = path.join(dir, 'bridge.json');
  writeFileSync(bridgeFile, JSON.stringify({ port: server.address().port, token }));
  const child = spawn(process.execPath, [path.join(here, '..', 'mcp', 'server.mjs')], { env: { ...process.env, UPDRAFT_BRIDGE: bridgeFile } });
  let buf = '';
  const waiting = new Map();
  child.stdout.on('data', (d) => {
    buf += d;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
      waiting.get(m.id)?.(m);
    }
  });
  let id = 0;
  const rpc = (method, params) => new Promise((resolve) => {
    const n = ++id;
    waiting.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.equal(init.result.serverInfo.name, 'updraft');
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const list = await rpc('tools/list', {});
  assert.deepEqual(list.result.tools.map((t) => t.name), ['updraft_status', 'updraft_screenshot', 'updraft_do', 'updraft_stop']);
  const done = await rpc('tools/call', { name: 'updraft_do', arguments: { task: 'open the staging site' } });
  assert.equal(done.result.content[0].text, 'Opened it.');
  const shot = await rpc('tools/call', { name: 'updraft_screenshot', arguments: {} });
  assert.equal(shot.result.content[0].type, 'image');
  assert.equal(shot.result.content[0].mimeType, 'image/jpeg');
  assert.equal(seen[0].auth, `Bearer ${token}`);
  assert.equal(seen[0].body.params.task, 'open the staging site');
  child.kill();
  server.close();
});
