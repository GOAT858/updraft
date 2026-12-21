// Runs the agent loop against a fake Claude stream and a fake Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Agent, buildSystemPrompt } from '../src/agent.js';
import { accumulate } from '../src/conversation.js';
import { Executor } from '../src/executor.js';
import { isCommitKey } from '../src/safety.js';
import { parseAntStatus } from '../src/auth.js';

// ---- fakes ----

function streamOf(blocks, { id = 'msg_' + Math.random().toString(36).slice(2), stop = 'tool_use' } = {}) {
  const events = [{ type: 'message_start', message: { id, type: 'message', role: 'assistant', model: 'claude-opus-5-5', content: [], usage: { input_tokens: 1000, output_tokens: 1 } } }];
  blocks.forEach((b, index) => {
    if (b.type === 'tool_use') {
      const { input, ...start } = b;
      events.push({ type: 'content_block_start', index, content_block: { ...start, input: {} } });
      const json = JSON.stringify(input);
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(0, 5) } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(5) } });
    } else if (b.type === 'thinking') {
      events.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } });
      if (b.thinking) events.push({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: b.thinking } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'sig' + index } });
    } else {
      events.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      events.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    }
    events.push({ type: 'content_block_stop', index });
  });
  events.push({ type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 50 } });
  events.push({ type: 'message_stop' });
  return {
    async *[Symbol.asyncIterator]() {
      for (const e of events) { await new Promise((r) => setTimeout(r, 1)); yield e; }
    },
  };
}

function fakeClient(script) {
  const requests = [];
  return {
    requests,
    beta: {
      messages: {
        async create(req) {
          requests.push(structuredClone(req));
          const next = script.shift();
          if (!next) throw new Error('script exhausted');
          if (next instanceof Error) throw next;
          return streamOf(next.blocks, next);
        },
      },
    },
  };
}

function fakeMac() {
  const calls = [];
  const helper = {
    calls,
    async call(cmd, args) { calls.push({ cmd, ...args }); return cmd === 'frontmost' ? { name: 'Safari', pid: 42 } : cmd === 'cursor' ? { x: 720, y: 450 } : {}; },
  };
  const capture = {
    grabs: 0,
    async grab({ width, height }) { this.grabs++; return { data: 'AAAA', width, height, mediaType: 'image/jpeg' }; },
    async settle() { return { waitedMs: 1 }; },
    async info() { return { w: 2880, h: 1800 }; },
  };
  const overlayMsgs = [];
  const executor = new Executor({
    helper, capture,
    ui: { overlay: (m) => overlayMsgs.push(m), passThroughAt: (_p, fn) => fn() },
    getSettings: () => ({ vision: 'balanced', mouseSpeed: 'fast' }),
    getDisplay: () => ({ bounds: { x: 0, y: 0, width: 1440, height: 900 } }),
    launcher: {
      opened: [],
      async openApp(name) { if (name === 'Nonexistent') throw new Error('No app'); this.opened.push(['app', name]); },
      async openUrl(url) { this.opened.push(['url', url]); },
    },
  });
  return { helper, capture, executor, overlayMsgs };
}

function makeAgent(script, settings = {}) {
  const client = fakeClient(script);
  const mac = fakeMac();
  const store = {
    settings: { model: 'claude-opus-5-5', effort: 'low', speed: 'default', mode: 'do', safetyReviewer: false, maxSteps: 10, customInstructions: '', ...settings },
    memory: [],
    remembered: [],
    remember(n) { this.remembered.push(n); },
    addUsage() {},
  };
  const confirms = [];
  const agent = new Agent({
    auth: { client: () => client },
    executor: mac.executor,
    helper: mac.helper,
    store,
    confirm: async (req) => { confirms.push(req); return req.action.includes('ALLOW'); },
    overlay: () => {},
  });
  const events = [];
  for (const ev of ['status', 'progress', 'reply', 'error', 'done']) agent.on(ev, (p) => events.push([ev, p]));
  return { agent, client, mac, store, events, confirms };
}

const tu = (id, name, input) => ({ type: 'tool_use', id, name, toolset_name: 'computer', input });

// ---- tests ----

test('a batch runs in order, results echo toolset_name, and a fresh screen rides along', async () => {
  const { agent, client, mac, events } = makeAgent([
    { id: 'msg_1', blocks: [
      { type: 'thinking', thinking: 'Opening a new tab.' },
      tu('t1', 'key', { text: 'cmd+t' }),
      tu('t2', 'type', { text: 'weather' }),
      tu('t3', 'left_click', { coordinate: [640, 400] }),
    ] },
    { id: 'msg_2', stop: 'end_turn', blocks: [{ type: 'text', text: 'Done.' }] },
  ]);
  await agent.run('check the weather');

  const [first, second] = client.requests;
  // First request: full system + tools, a thread is created, the screen is already attached.
  assert.equal(first.thread.type, 'create');
  assert.ok(first.system.includes('Updraft'));
  assert.deepEqual(first.tools[0], { type: 'computer_toolset_20260801' });
  assert.ok(first.betas.includes('message-threads-2026-08-12'));
  assert.deepEqual(first.thinking, { type: 'adaptive', display: 'updates' });
  assert.equal(first.output_config.effort, 'low');
  assert.equal(first.fallbacks, 'default');
  const firstContent = first.messages[0].content;
  assert.equal(firstContent[0].type, 'text');      // instruction before the image
  assert.equal(firstContent[1].type, 'image');

  // Second request continues the thread with only the new message, and no system/tools.
  assert.equal(second.thread.type, 'continue');
  assert.equal(second.thread.previous_message_id, 'msg_1');
  assert.equal(second.system, undefined);
  assert.equal(second.tools, undefined);
  assert.equal(second.messages.length, 1);
  const results = second.messages[0].content;
  assert.equal(results.length, 3);
  for (const r of results) { assert.equal(r.type, 'tool_result'); assert.equal(r.toolset_name, 'computer'); assert.ok(!r.is_error); }
  assert.deepEqual(results.map((r) => r.tool_use_id), ['t1', 't2', 't3']);
  // The batch didn't end with a screenshot, so the last result carries one.
  assert.ok(results[2].content.some((b) => b.type === 'image'));

  // The Mac saw the actions in order, with screenshot pixels scaled to points.
  const acts = mac.helper.calls.filter((c) => ['key', 'type', 'click'].includes(c.cmd));
  assert.deepEqual(acts.map((c) => c.cmd), ['key', 'type', 'click']);
  assert.equal(acts[0].combo, 'cmd+t');
  const sx = 1440 / 1280;
  assert.ok(Math.abs(acts[2].x - 640 * sx) < 0.01 && Math.abs(acts[2].y - 400 * sx) < 0.01);

  assert.ok(events.some(([e, p]) => e === 'progress' && p.text === 'Opening a new tab.'));
  assert.ok(events.some(([e, p]) => e === 'reply' && p.text === 'Done.'));
  // The assistant turn was kept exactly, signature and all, for the thread replay path.
  const kept = agent.convo.history[1].content;
  assert.equal(kept[0].signature, 'sig0');
  assert.equal(kept[1].toolset_name, 'computer');
});

test('a failing action halts the rest of the batch with the exact halt text', async () => {
  const { agent, client } = makeAgent([
    { blocks: [
      tu('a', 'left_click', { coordinate: [99999, 5] }),
      tu('b', 'type', { text: 'never typed' }),
    ] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'ok' }] },
  ]);
  await agent.run('x');
  const results = client.requests[1].messages[0].content;
  assert.equal(results[0].is_error, true);
  assert.match(typeof results[0].content === 'string' ? results[0].content : results[0].content[0].text, /outside/);
  assert.equal(results[1].is_error, true);
  const halt = typeof results[1].content === 'string' ? results[1].content : results[1].content[0].text;
  assert.equal(halt, 'Not executed: an earlier computer action in this turn failed.');
});

test('steering mid-task arrives as user text after the tool results', async () => {
  const { agent, client } = makeAgent([
    { blocks: [tu('a', 'wait', { duration: 0.05 })] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'Switched.' }] },
  ]);
  const p = agent.run('open mail');
  setTimeout(() => agent.submit('actually use Outlook'), 5);
  await p;
  const content = client.requests[1].messages[0].content;
  assert.equal(content[0].type, 'tool_result');
  assert.equal(content.at(-1).type, 'text');
  assert.match(content.at(-1).text, /actually use Outlook/);
});

test('confirm_with_user: a denial stops the send that follows in the same batch', async () => {
  const { agent, client, mac, confirms } = makeAgent([
    { blocks: [
      { type: 'tool_use', id: 'c1', name: 'confirm_with_user', input: { action: 'Send the email to Dana', risk: 'send' } },
      tu('k1', 'key', { text: 'cmd+Return' }),
    ] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'Okay, not sent.' }] },
  ]);
  await agent.run('email dana');
  assert.equal(confirms.length, 1);
  const results = client.requests[1].messages[0].content;
  assert.equal(results[0].is_error, true);
  assert.equal(results[0].toolset_name, undefined); // custom tools don't carry it
  assert.equal(results[1].is_error, true);
  assert.ok(!mac.helper.calls.some((c) => c.cmd === 'key'));
});

test('teach mode refuses to click but still annotates', async () => {
  const { agent, client, mac } = makeAgent([
    { blocks: [
      { type: 'tool_use', id: 'n1', name: 'annotate', input: { shape: 'circle', region: [10, 10, 100, 50], text: 'Click here' } },
    ] },
    { blocks: [tu('c', 'left_click', { coordinate: [20, 20] })] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'Your turn.' }] },
  ], { mode: 'teach' });
  await agent.run('how do I make a folder?');
  assert.equal(client.requests[1].messages[0].content[0].content, 'Shown to the user.');
  const r = client.requests[2].messages[0].content[0];
  assert.equal(r.is_error, true);
  assert.ok(!mac.helper.calls.some((c) => c.cmd === 'click'));
  assert.match(buildSystemPrompt({ mode: 'teach' }), /Teach mode is on/);
});

test('moving the mouse mid-batch pauses Claude and makes it look again', async () => {
  const { agent, client } = makeAgent([
    { blocks: [tu('a', 'wait', { duration: 0.02 }), tu('b', 'left_click', { coordinate: [5, 5] })] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'ok' }] },
  ]);
  const p = agent.run('x');
  setTimeout(() => agent.noteUserInput(), 15);
  await p;
  const results = client.requests[1].messages[0].content;
  const text = (r) => (typeof r.content === 'string' ? r.content : r.content.find((b) => b.type === 'text')?.text);
  assert.match(text(results[1]), /took over/);
  assert.ok(results[1].content.some?.((b) => b.type === 'image'));
});

test('stopping keeps the conversation valid: unanswered calls lead the next message', async () => {
  const { agent, client } = makeAgent([
    { id: 'm1', blocks: [tu('a', 'wait', { duration: 0.2 }), tu('b', 'type', { text: 'x' })] },
    { id: 'm2', stop: 'end_turn', blocks: [{ type: 'text', text: 'Fine.' }] },
  ]);
  const p = agent.run('long task');
  setTimeout(() => agent.stop(), 60);
  await p;
  assert.equal(agent.carry.length, 2);
  assert.ok(agent.carry.every((r) => r.type === 'tool_result'));
  await agent.run('do something else');
  const req = client.requests[1];
  // Claude's reply had fully arrived before the stop, so the thread is intact.
  assert.equal(req.thread.type, 'continue');
  assert.equal(req.thread.previous_message_id, 'm1');
  assert.equal(req.messages.length, 1);
  const content = req.messages[0].content;
  assert.deepEqual(content.slice(0, 2).map((b) => b.tool_use_id), ['a', 'b']);
  assert.match(content[1].content, /stopped/);
  assert.equal(content[2].type, 'text');
  assert.match(content[2].text, /do something else/);
});

test('stopping while Claude is still writing replays from our own copy', async () => {
  let release;
  const slow = {
    async *[Symbol.asyncIterator]() {
      yield { type: 'message_start', message: { id: 'm2', content: [], usage: {} } };
      await new Promise((r) => { release = r; });
    },
  };
  const client = fakeClient([
    { id: 'm1', blocks: [tu('a', 'screenshot', {})] },
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'next' }] },
  ]);
  const realCreate = client.beta.messages.create;
  let n = 0;
  client.beta.messages.create = async (req, opts) => {
    n++;
    if (n === 2) {
      client.requests.push(structuredClone(req));
      opts.signal.addEventListener('abort', () => release?.());
      return { async *[Symbol.asyncIterator]() { for await (const e of slow) yield e; throw Object.assign(new Error('aborted'), { name: 'AbortError' }); } };
    }
    return realCreate(req, opts);
  };
  const { agent } = makeAgent([]);
  agent.auth = { client: () => client };
  const p = agent.run('first');
  setTimeout(() => agent.stop(), 40);
  await p;
  assert.deepEqual(agent.carry.map((r) => r.tool_use_id), ['a']); // answers to m1's call survive
  await agent.run('second');
  const req = client.requests.at(-1);
  assert.equal(req.thread.type, 'create');
  assert.equal(req.messages.length, 3); // user, assistant m1, user (results + new task)
  assert.equal(req.messages[2].content[0].tool_use_id, 'a');
});

test('an expired thread replays the whole conversation', async () => {
  const gone = Object.assign(new Error('not found'), { status: 404, error: { error: { details: { error_code: 'thread_not_found' } } } });
  const { agent, client } = makeAgent([
    { id: 'm1', blocks: [tu('a', 'screenshot', {})] },
    gone,
    { id: 'm2', stop: 'end_turn', blocks: [{ type: 'text', text: 'done' }] },
  ]);
  await agent.run('x');
  assert.equal(client.requests[1].thread.type, 'continue');
  assert.equal(client.requests[2].thread.type, 'create');
  assert.equal(client.requests[2].messages.length, 3);
  assert.ok(client.requests[2].system);
});

test('an account without a beta feature degrades instead of failing', async () => {
  const bad = Object.assign(new Error('400 thread: unknown field'), { status: 400 });
  const { agent, client } = makeAgent([
    bad,
    { stop: 'end_turn', blocks: [{ type: 'text', text: 'hi' }] },
  ]);
  await agent.run('x');
  assert.equal(client.requests[1].thread, undefined);
  assert.ok(!client.requests[1].betas.includes('message-threads-2026-08-12'));
});

test('stream accumulator keeps unknown block fields and marks cut-off tool calls', async () => {
  const events = [
    { type: 'message_start', message: { id: 'x', content: [], usage: {} } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'type', toolset_name: 'computer', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"text": "hel' } },
    { type: 'message_delta', delta: { stop_reason: 'max_tokens' } },
  ];
  const msg = await accumulate({ async *[Symbol.asyncIterator]() { yield* events; } });
  assert.equal(msg.content[0].toolset_name, 'computer');
  assert.equal(msg.stop_reason, 'max_tokens');
});

test('commit-key detection', () => {
  for (const k of ['Return', 'enter', 'cmd+Return', 'cmd+Delete', 'shift+cmd+BackSpace', 'ctrl+Enter']) assert.ok(isCommitKey(k), k);
  for (const k of ['BackSpace', 'Delete', 'cmd+t', 'Tab', 'a']) assert.ok(!isCommitKey(k), k);
});

test('ant auth status parsing only trusts the Credentials block', () => {
  const signedIn = `Profile: default\nConfig: ~/.config/anthropic/configs/default.json\nCredentials\n  (active) * Profile (user_oauth)  expires 2026-12-20\nBase URL\n  (active) * default\n`;
  const out = `Profile: default\nCredentials\n  (profile "default" configured but not logged in)\nBase URL\n  (active) * default\n`;
  assert.deepEqual(parseAntStatus(signedIn).signedIn, true);
  assert.equal(parseAntStatus(signedIn).source, 'oauth');
  assert.equal(parseAntStatus(out).signedIn, false);
  // Real ant 2.22 output starts with a "Credentials:  <path>" summary line.
  const real = (creds) => `Active profile:  default\nConfig dir:      /Users/x/.config/anthropic\nCredentials:     /Users/x/.config/anthropic/credentials/default.json\n\nCredentials\n  ${creds}\n\nBase URL\n  (active) * ANTHROPIC_BASE_URL env   https://api.anthropic.com\n`;
  assert.equal(parseAntStatus(real('(profile "default" not configured — run `ant auth login` to set it up)')).signedIn, false);
  assert.equal(parseAntStatus(real('(active) * Profile (user_oauth)   expires 2026-12-20T03:00:00Z')).signedIn, true);
});

test('screenshots stay inside the image budget on big displays', async () => {
  const { executor } = fakeMac();
  executor.getDisplay = () => ({ bounds: { x: 0, y: 0, width: 2560, height: 1440 } });
  executor.getSettings = () => ({ vision: 'sharp', mouseSpeed: 'fast' });
  const g = await executor.beginSession();
  assert.ok(Math.max(g.shotW, g.shotH) <= 1600);
  assert.ok(Math.ceil(g.shotW / 28) * Math.ceil(g.shotH / 28) <= 4784);
  const p = executor.toPoint([g.shotW / 2, g.shotH / 2]);
  assert.ok(Math.abs(p.x - 1280) < 1 && Math.abs(p.y - 720) < 1);
  assert.deepEqual(executor.toShot(p), [Math.round(g.shotW / 2), Math.round(g.shotH / 2)]);
});
