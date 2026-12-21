// Talks to the native helper (build/updraft-helper) over JSON lines.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export function helperPath() {
  const candidates = [
    path.join(here, '..', 'build', 'updraft-helper'),
    path.join(process.resourcesPath || '', 'app', 'build', 'updraft-helper'),
  ];
  return candidates.find((p) => existsSync(p)) || candidates[0];
}

export class Helper extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
    this.ready = null;
    this.tapOk = false;
  }

  start() {
    if (this.proc) return this.ready;
    const bin = helperPath();
    if (!existsSync(bin)) {
      this.ready = Promise.reject(new Error(`Native helper not found at ${bin}. Run "npm run build:helper".`));
      return this.ready;
    }
    this.proc = spawn(bin, ['serve'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Native helper did not start')), 5000);
      this.once('ready', (info) => { clearTimeout(timer); resolve(info); });
    });
    this.ready.catch(() => {});
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => this._onData(chunk));
    this.proc.stderr.on('data', (d) => console.error('[helper]', String(d).trim()));
    this.proc.on('exit', (code) => {
      this.proc = null;
      for (const { reject } of this.pending.values()) reject(new Error(`Native helper exited (${code})`));
      this.pending.clear();
      this.emit('exit', code);
    });
    return this.ready;
  }

  restart() {
    this.stop();
    return this.start();
  }

  stop() {
    if (this.proc) {
      this.proc.stdin.end();
      this.proc.kill();
      this.proc = null;
    }
  }

  _onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.event) {
        if (msg.event === 'tap') this.tapOk = !!msg.ok;
        this.emit(msg.event, msg);
        this.emit('event', msg);
      } else if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.ok === false && msg.error) reject(new Error(msg.error));
        else resolve(msg);
      }
    }
  }

  async call(cmd, args = {}, { timeout = 0 } = {}) {
    await this.start();
    if (!this.proc) throw new Error('Native helper is not running');
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (timeout) {
        timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${cmd} timed out`)); }, timeout);
      }
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
    });
  }
}

// Speech: a separate process, so a problem with the microphone can't take down control.
export class Listener extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
  }

  get active() { return !!this.proc; }

  start() {
    if (this.proc) return;
    const bin = helperPath();
    this.proc = spawn(bin, ['listen'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let buf = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { const m = JSON.parse(line); this.emit(m.event, m); } catch {}
      }
    });
    this.proc.on('exit', (code, signal) => {
      const crashed = code !== 0 && code !== null && signal == null;
      this.proc = null;
      this.emit('stopped', { code, signal, crashed });
    });
  }

  stop() {
    if (!this.proc) return;
    try { this.proc.stdin.write('stop\n'); } catch {}
    const p = this.proc;
    setTimeout(() => { try { p.kill(); } catch {} }, 300);
    this.proc = null;
  }
}
