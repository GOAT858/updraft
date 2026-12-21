// Lets the Updraft iPhone app control this Mac over your Wi-Fi.
//
// - The Mac advertises itself on the local network with Bonjour (_updraft._tcp).
// - A phone pairs once with a 6-digit code shown in Settings, which only works
//   while the pairing screen is open. It gets a long random token; the Mac keeps
//   only a hash of it. Remove a phone in Settings and its token stops working.
// - After that, one WebSocket carries everything: what you type or say, Stop,
//   your answers to approvals, Claude's progress, and live JPEG frames of the screen.
// - Requests from web pages are refused (any Origin header), so a site open in a
//   browser on your network can't talk to it.
import http from 'node:http';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { upgrade } from './ws.js';

export const PHONE_PORT = 47470;
const PAIR_WINDOW_MS = 5 * 60 * 1000;
const MAX_PAIR_TRIES = 5;
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

export class PhoneServer extends EventEmitter {
  constructor({ dir, getFrame, macName = 'Mac', port = PHONE_PORT, bonjour = true }) {
    super();
    this.file = path.join(dir, 'phones.json');
    this.getFrame = getFrame;   // async ({ maxWidth }) => Buffer (JPEG) | null
    this.macName = macName;
    this.wantPort = port;
    this.bonjour = bonjour;
    this.server = null;
    this.port = null;
    this.clients = new Set();
    this.pairing = null;        // { code, expiresAt, tries }
    this.devices = this._load();
    this.state = { state: 'idle', text: '' };
    this.pendingConfirm = null;
    this.videoTimer = null;
    this.dnssd = null;
  }

  _load() {
    try { if (existsSync(this.file)) return JSON.parse(readFileSync(this.file, 'utf8')); } catch {}
    return [];
  }

  _save() {
    writeFileSync(this.file, JSON.stringify(this.devices, null, 2), { mode: 0o600 });
    try { chmodSync(this.file, 0o600); } catch {}
  }

  get running() { return !!this.server; }

  listDevices() {
    return this.devices.map(({ id, name, pairedAt, lastSeen }) => {
      const live = [...this.clients].find((c) => c.deviceId === id);
      return { id, name, pairedAt, lastSeen, online: !!live, via: live?.via || null };
    });
  }

  // What the iPhone needs to pair from a QR code: this Mac's address and name,
  // and the current code. Scanned with the Camera, it opens the Updraft app.
  pairingLink() {
    const p = this.pairingInfo();
    if (!p.code) return null;
    const q = [['code', p.code], ['name', this.macName]];
    if (p.addresses[0]) q.push(['host', p.addresses[0]], ['port', String(this.port)]);
    return `updraft://pair?${q.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
  }

  removeDevice(id) {
    this.devices = this.devices.filter((d) => d.id !== id);
    this._save();
    for (const c of this.clients) if (c.deviceId === id) { c.send({ type: 'unpaired' }); c.close(4001, 'removed'); }
    this.emit('devices');
  }

  openPairing(fixedCode) {
    const code = /^\d{6}$/.test(String(fixedCode || '')) ? String(fixedCode) : String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    this.pairing = { code, expiresAt: Date.now() + PAIR_WINDOW_MS, tries: 0 };
    return this.pairingInfo();
  }

  closePairing() { this.pairing = null; }

  pairingInfo() {
    const p = this.pairing && this.pairing.expiresAt > Date.now() ? this.pairing : null;
    return { code: p?.code || null, expiresAt: p?.expiresAt || null, port: this.port, addresses: lanAddresses(), name: this.macName };
  }

  async start() {
    if (this.server) return this.port;
    const server = http.createServer((req, res) => {
      if (req.headers.origin) { res.writeHead(403).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Updraft\n');
    });
    server.on('upgrade', (req, socket, head) => {
      if (req.headers.origin) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
      const conn = upgrade(req, socket, head);
      if (conn) this._accept(conn, req.socket.remoteAddress);
    });
    this.port = await new Promise((resolve, reject) => {
      const tryListen = (port) => {
        server.once('error', (e) => (e.code === 'EADDRINUSE' && port !== 0 ? tryListen(0) : reject(e)));
        server.listen(port, '0.0.0.0', () => resolve(server.address().port));
      };
      tryListen(this.wantPort);
    });
    this.server = server;
    if (this.bonjour) this._advertise();
    return this.port;
  }

  // dns-sd runs under a tiny shell that stops it when Updraft goes away, even
  // after a crash: the shell's stdin closes, `read` returns, and it kills dns-sd.
  _advertise() {
    try {
      this.dnssd = spawn('/bin/sh', ['-c', '/usr/bin/dns-sd -R "$1" _updraft._tcp local "$2" v=1 >/dev/null 2>&1 & p=$!; read _; kill $p', 'sh', `Updraft on ${this.macName}`, String(this.port)], { stdio: ['pipe', 'ignore', 'ignore'] });
      this.dnssd.on('error', () => { this.dnssd = null; });
      this.dnssd.stdin.on('error', () => {});
    } catch {}
  }

  stop() {
    for (const c of this.clients) c.close(1001, 'stopped');
    this.clients.clear();
    try { this.dnssd?.stdin.end(); } catch {}
    this.dnssd = null;
    this.server?.close();
    this.server = null;
    this.port = null;
    this._videoLoop();
  }

  _accept(conn, address) {
    conn.authed = false;
    conn.video = false;
    conn.address = address;
    const timer = setTimeout(() => { if (!conn.authed) conn.close(4000, 'hello first'); }, 10000);
    conn.on('message', (m) => this._message(conn, m).catch((e) => conn.send({ type: 'error', text: e.message })));
    conn.on('close', () => {
      clearTimeout(timer);
      this.clients.delete(conn);
      this._videoLoop();
      this.emit('devices');
    });
  }

  _authed(conn, device, via) {
    conn.authed = true;
    conn.via = via === 'bluetooth' ? 'bluetooth' : 'wifi';
    conn.deviceId = device.id;
    device.lastSeen = new Date().toISOString();
    this._save();
    this.clients.add(conn);
    conn.send({ type: 'welcome', mac: this.macName, status: this.state, ...this.welcomeExtra?.() });
    if (this.pendingConfirm) conn.send({ type: 'confirm', ...this.pendingConfirm });
    this.emit('devices');
  }

  async _message(conn, m) {
    if (!m || typeof m.type !== 'string') return;
    if (!conn.authed) {
      if (m.type === 'hello') {
        const h = sha256(m.token || '');
        const device = this.devices.find((d) => d.tokenHash.length === h.length && crypto.timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(h)));
        if (!device) { conn.send({ type: 'unpaired' }); conn.close(4001, 'unpaired'); return; }
        return this._authed(conn, device, m.via);
      }
      if (m.type === 'pair') {
        const p = this.pairing;
        if (!p || p.expiresAt < Date.now()) { conn.send({ type: 'pair-failed', text: 'Pairing is closed. On your Mac, open Updraft Settings → Phone and click Pair a phone.' }); return; }
        const code = String(m.code || '').replace(/\D/g, '');
        if (code.length !== 6 || !crypto.timingSafeEqual(Buffer.from(code), Buffer.from(p.code))) {
          p.tries++;
          if (p.tries >= MAX_PAIR_TRIES) this.pairing = null;
          conn.send({ type: 'pair-failed', text: p.tries >= MAX_PAIR_TRIES ? 'Too many wrong codes. Start pairing again on your Mac.' : 'That code is not right. Check the code on your Mac.' });
          return;
        }
        this.pairing = null;
        const token = crypto.randomBytes(32).toString('base64url');
        const device = {
          id: crypto.randomUUID(), name: String(m.device || 'iPhone').slice(0, 60),
          tokenHash: sha256(token), pairedAt: new Date().toISOString(), lastSeen: null,
        };
        this.devices.push(device);
        this._save();
        conn.send({ type: 'paired', token, mac: this.macName });
        this.emit('paired', { name: device.name });
        return this._authed(conn, device, m.via);
      }
      return;
    }
    switch (m.type) {
      case 'submit': {
        const text = String(m.text || '').trim().slice(0, 4000);
        if (text) this.emit('submit', text);
        break;
      }
      case 'stop': this.emit('stop'); break;
      case 'new': this.emit('new'); break;
      case 'confirm': this.emit('confirm', { id: m.id, ok: m.ok === 'all' ? 'all' : !!m.ok }); break;
      case 'video': {
        // Wi-Fi phones get big, frequent frames; Bluetooth asks for small, slow ones.
        const clamp = (v, lo, hi, d) => Math.max(lo, Math.min(hi, Number(v) || d));
        conn.video = !!m.on;
        conn.maxWidth = clamp(m.maxWidth, 240, 1600, 960);
        conn.quality = clamp(m.quality, 0.25, 0.85, 0.6);
        conn.fps = clamp(m.fps, 1, 10, 6);
        this._videoLoop();
        break;
      }
      case 'ping': conn.send({ type: 'pong' }); break;
      default: break;
    }
  }

  broadcast(obj) {
    for (const c of this.clients) c.send(obj);
  }

  setStatus(s) {
    this.state = { state: s.state || 'idle', text: s.text || '' };
    this.broadcast({ type: 'status', ...this.state });
  }

  showConfirm(c) {
    this.pendingConfirm = c;
    this.broadcast({ type: 'confirm', ...c });
  }

  clearConfirm(id) {
    if (this.pendingConfirm?.id === id) this.pendingConfirm = null;
    this.broadcast({ type: 'confirm-clear', id });
  }

  // Live video while any phone is watching, at each phone's own size and rate
  // (about 6 a second on Wi-Fi). A phone that falls behind skips frames instead
  // of piling them up.
  _videoLoop() {
    const watchers = [...this.clients].filter((c) => c.video);
    if (!watchers.length) {
      clearTimeout(this.videoTimer);
      this.videoTimer = null;
      return;
    }
    if (this.videoTimer || this.videoBusy) return;
    const tick = async () => {
      this.videoTimer = null;
      const t = Date.now();
      const due = [...this.clients].filter((c) => c.video && c.buffered < 600000 && t - (c.lastFrameAt || 0) >= 1000 / (c.fps || 6) - 30);
      if (due.length) {
        this.videoBusy = true;
        const groups = new Map();
        for (const c of due) {
          const key = `${c.maxWidth || 960}|${c.quality || 0.6}`;
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(c);
        }
        for (const [key, list] of groups) {
          const [maxWidth, quality] = key.split('|').map(Number);
          try {
            const frame = await this.getFrame({ maxWidth, quality });
            for (const c of list) {
              c.lastFrameAt = t;
              if (frame) c.sendBinary(frame); else c.send({ type: 'novideo' });
            }
          } catch (e) {
            for (const c of list) { c.lastFrameAt = t; c.send({ type: 'novideo', text: e.message }); }
          }
        }
        this.videoBusy = false;
      }
      if ([...this.clients].some((c) => c.video)) this.videoTimer = setTimeout(tick, 80);
    };
    this.videoTimer = setTimeout(tick, 0);
  }
}
