// The Bluetooth relay in the native helper, without a radio: the helper treats a
// local TCP connection exactly like an L2CAP channel from the iPhone.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PhoneServer } from '../src/phone.js';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'build', 'updraft-helper');
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(30000, 7), Buffer.from([0xff, 0xd9])]);

const frame = (type, payload = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(payload.length, 1);
  return Buffer.concat([head, payload]);
};

test('a Bluetooth-style channel pairs, gets video and closes through the helper', { skip: !existsSync(HELPER) && 'build the helper first' }, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'updraft-ble-'));
  const server = new PhoneServer({ dir, getFrame: async ({ maxWidth, quality }) => (maxWidth === 480 && quality === 0.45 ? JPEG : null), macName: 'Test Mac', port: 0, bonjour: false });
  await server.start();
  const { code } = server.openPairing();
  const helper = spawn(HELPER, ['serve'], { stdio: ['pipe', 'pipe', 'ignore'] });
  after(() => { helper.kill(); server.stop(); rmSync(dir, { recursive: true, force: true }); });

  // The "iPhone" end of the channel.
  const got = [];
  let buf = Buffer.alloc(0);
  let wake = () => {};
  const tcp = net.createServer((sock) => {
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 5) {
        const len = buf.readUInt32BE(1);
        if (buf.length < 5 + len) break;
        got.push({ type: buf[0], payload: buf.subarray(5, 5 + len) });
        buf = buf.subarray(5 + len);
      }
      wake();
    });
    tcp.sock = sock;
  });
  await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
  after(() => tcp.close());
  const until = (pred, ms = 5000) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), ms);
    const check = () => { const hit = got.find(pred); if (hit) { clearTimeout(timer); resolve(hit); } };
    wake = check;
    check();
  });
  const json = (f) => (f.type === 1 ? JSON.parse(f.payload.toString('utf8')) : null);

  helper.stdin.write(JSON.stringify({ id: 1, cmd: 'bridge_selftest', port: server.port, framePort: tcp.address().port }) + '\n');
  await new Promise((r) => { const t = setInterval(() => { if (tcp.sock) { clearInterval(t); r(); } }, 20); });

  tcp.sock.write(frame(1, Buffer.from(JSON.stringify({ type: 'pair', code, device: 'Test iPhone' }))));
  const paired = await until((f) => json(f)?.type === 'paired');
  assert.ok(json(paired).token.length >= 40);
  await until((f) => json(f)?.type === 'welcome');

  tcp.sock.write(frame(1, Buffer.from(JSON.stringify({ type: 'video', on: true, maxWidth: 480, quality: 0.45, fps: 2 }))));
  const video = await until((f) => f.type === 2);
  assert.deepEqual(Buffer.from(video.payload), JPEG);

  const submitted = new Promise((r) => server.once('submit', r));
  tcp.sock.write(frame(1, Buffer.from(JSON.stringify({ type: 'submit', text: 'open my calendar' }))));
  assert.equal(await submitted, 'open my calendar');

  tcp.sock.write(frame(3));
  const t0 = Date.now();
  while (server.listDevices()[0].online && Date.now() - t0 < 4000) await new Promise((r) => setTimeout(r, 50));
  assert.equal(server.listDevices()[0].online, false, 'closing the channel disconnects the phone');
});
