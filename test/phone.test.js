import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { PhoneServer } from '../src/phone.js';
import { encodeFrame } from '../src/ws.js';

const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-phone-'));
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const server = new PhoneServer({ dir, getFrame: async () => JPEG, macName: 'Test Mac', port: 0, bonjour: false });
await server.start();
after(() => { server.stop(); rmSync(dir, { recursive: true, force: true }); });

// A phone stand-in: collects JSON messages and binary frames.
function phone() {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  ws.binaryType = 'arraybuffer';
  const msgs = [], frames = [];
  const waiters = [];
  const check = () => {
    for (const w of [...waiters]) {
      const hit = w.binary ? frames[0] : msgs.find((m) => m.type === w.type);
      if (hit) { waiters.splice(waiters.indexOf(w), 1); w.resolve(hit); }
    }
  };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') msgs.push(JSON.parse(e.data));
    else frames.push(Buffer.from(e.data));
    check();
  };
  const closed = new Promise((r) => { ws.onclose = (e) => r(e.code); });
  const open = new Promise((r) => { ws.onopen = r; });
  return {
    ws, msgs, frames, closed,
    send: async (m) => { await open; ws.send(JSON.stringify(m)); },
    next: (type) => new Promise((resolve, reject) => {
      waiters.push({ type, resolve });
      check();
      setTimeout(() => reject(new Error(`no ${type} message`)), 3000);
    }),
    frame: () => new Promise((resolve, reject) => {
      waiters.push({ binary: true, resolve });
      check();
      setTimeout(() => reject(new Error('no frame')), 3000);
    }),
  };
}

let token;

test('pairing needs the code shown on the Mac, and only while pairing is open', async () => {
  const a = phone();
  await a.send({ type: 'pair', code: '123456', device: 'iPhone' });
  assert.match((await a.next('pair-failed')).text, /Pairing is closed/);

  const { code } = server.openPairing();
  const wrong = code === '000000' ? '111111' : '000000';
  await a.send({ type: 'pair', code: wrong, device: 'iPhone' });
  await new Promise((r) => setTimeout(r, 100));
  assert.match(a.msgs.filter((m) => m.type === 'pair-failed').at(-1).text, /not right/);

  await a.send({ type: 'pair', code, device: 'Test iPhone' });
  const paired = await a.next('paired');
  token = paired.token;
  assert.equal(paired.mac, 'Test Mac');
  assert.ok(token.length >= 40);
  assert.equal((await a.next('welcome')).mac, 'Test Mac');
  // The Mac keeps only a hash of the token, in a private file.
  const saved = readFileSync(path.join(dir, 'phones.json'), 'utf8');
  assert.ok(!saved.includes(token));
  assert.equal(server.pairingInfo().code, null, 'a code works once');
  a.ws.close();
});

test('too many wrong codes close pairing', async () => {
  server.openPairing();
  const a = phone();
  for (let i = 0; i < 5; i++) await a.send({ type: 'pair', code: '99999' + i, device: 'x' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(server.pairingInfo().code, null);
  a.ws.close();
});

test('a paired phone reconnects with its token and drives the Mac', async () => {
  const b = phone();
  await b.send({ type: 'hello', token });
  await b.next('welcome');
  const got = [];
  server.on('submit', (t) => got.push(['submit', t]));
  server.on('stop', () => got.push(['stop']));
  server.on('confirm', (c) => got.push(['confirm', c.id, c.ok]));
  await b.send({ type: 'submit', text: 'open my calendar' });
  await b.send({ type: 'stop' });
  await b.send({ type: 'confirm', id: 7, ok: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(got, [['submit', 'open my calendar'], ['stop'], ['confirm', 7, true]]);

  server.setStatus({ state: 'acting', text: 'Clicking' });
  assert.equal((await b.next('status')).text, 'Clicking');
  server.showConfirm({ id: 9, action: 'Send the email to Dana', risk: 'send' });
  assert.equal((await b.next('confirm')).action, 'Send the email to Dana');

  await b.send({ type: 'video', on: true, maxWidth: 640 });
  assert.deepEqual(await b.frame(), JPEG);
  await b.send({ type: 'video', on: false });
  b.ws.close();
});

test('a wrong token is refused, and removing a phone disconnects it', async () => {
  const c = phone();
  await c.send({ type: 'hello', token: 'not-a-real-token' });
  await c.next('unpaired');
  assert.equal(await c.closed, 4001);

  const d = phone();
  await d.send({ type: 'hello', token });
  await d.next('welcome');
  const [dev] = server.listDevices();
  assert.equal(dev.online, true);
  server.removeDevice(dev.id);
  assert.equal(await d.closed, 4001);

  const e = phone();
  await e.send({ type: 'hello', token });
  await e.next('unpaired');
});

test('web pages are refused', async () => {
  const status = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.port, path: '/', headers: { Origin: 'https://evil.example' } }, (res) => resolve(res.statusCode));
  });
  assert.equal(status, 403);
});

test('frames are encoded with the right length headers', () => {
  assert.equal(encodeFrame(1, Buffer.alloc(10)).length, 12);
  assert.equal(encodeFrame(2, Buffer.alloc(300)).length, 304);
  assert.equal(encodeFrame(2, Buffer.alloc(70000)).length, 70010);
});

test('the QR code opens a page on the Mac that works in Safari or opens the app', async () => {
  server.openPairing('135790');
  const link = new URL(server.pairingLink());
  assert.equal(link.protocol, 'http:');
  assert.equal(link.pathname, '/pair');
  assert.equal(link.searchParams.get('code'), '135790');

  const get = async (p) => { const r = await fetch(`http://127.0.0.1:${server.port}${p}`); return { status: r.status, text: await r.text(), csp: r.headers.get('content-security-policy') }; };
  const page = await get('/pair?code=135790');
  assert.equal(page.status, 200);
  assert.match(page.text, />Start</);
  assert.ok(page.text.includes('href="/remote?code=135790"'));
  assert.ok(page.text.includes(`updraft://pair?code=135790&amp;name=Test%20Mac&amp;host=127.0.0.1&amp;port=${server.port}`));
  // Without a code in the link, the page shows none (it never reveals the current one).
  const bare = await get('/pair');
  assert.ok(!bare.text.includes('135790'));
  assert.match(bare.text, /no pairing code/);

  const remote = await get('/remote');
  assert.equal(remote.status, 200);
  assert.match(remote.text, /<script src="\/remote\.js">/);
  assert.match(remote.csp, /connect-src ws:\/\/127\.0\.0\.1:/);
  assert.match((await get('/remote.js')).text, /new WebSocket/);
  assert.equal((await get('/secret')).status, 404);
  server.closePairing();
  assert.equal(server.pairingLink(), null);
});

test('browsers may connect only from the Mac\'s own page', async () => {
  const tryUpgrade = (origin) => new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port: server.port, path: '/',
      headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...(origin ? { Origin: origin } : {}) },
    });
    req.on('upgrade', (_res, socket) => { socket.destroy(); resolve('accepted'); });
    req.on('response', (res) => resolve(res.statusCode));
    req.end();
  });
  assert.equal(await tryUpgrade(null), 'accepted', 'the iPhone app sends no Origin');
  assert.equal(await tryUpgrade(`http://127.0.0.1:${server.port}`), 'accepted', 'the remote page on this Mac');
  assert.equal(await tryUpgrade('https://evil.example'), 403);
  assert.equal(await tryUpgrade(`http://evil.example:${server.port}`), 403, 'a different host');
});

test('phones report how they are connected', async () => {
  server.openPairing('246801');
  const a = phone();
  await a.send({ type: 'pair', code: '246801', device: 'Test iPhone', via: 'bluetooth' });
  await a.next('welcome');
  assert.equal(server.listDevices().find((d) => d.online).via, 'bluetooth');
  a.ws.close();
});

test('a phone can ask for the model list and pick a model', async () => {
  const b = phone();
  await b.send({ type: 'hello', token: (await (async () => {
    server.openPairing('112233');
    const p = phone();
    await p.send({ type: 'pair', code: '112233', device: 'Model iPhone' });
    const t = (await p.next('paired')).token;
    p.ws.close();
    return t;
  })()) });
  await b.next('welcome');
  const asked = new Promise((r) => server.once('models', () => r(true)));
  const picked = new Promise((r) => server.once('set-model', (c) => r(c)));
  await b.send({ type: 'models' });
  await b.send({ type: 'set-model', engine: 'opencode', model: 'google/gemini-3-flash-preview' });
  assert.equal(await asked, true);
  assert.deepEqual(await picked, { engine: 'opencode', model: 'google/gemini-3-flash-preview' });
  b.ws.close();
});
