// Updraft's localhost bridge. It listens on 127.0.0.1 only, on a random port, and
// refuses anything a web page could send. It serves two separate doors, each with
// its own random token:
//
//  /mcp  MCP over HTTP for the Claude Code engine: Updraft's screen tools. The
//        token goes only to the Claude Code process Updraft starts.
//  /rpc  For coding agents (mcp/server.mjs), only while "Coding agents (MCP)" is on.
//        Its token is written to bridge.json, readable only by you.
//
// Tasks that arrive either way follow your rules: approvals, confirmations, mouse
// takeover and Stop all still apply, and they show in the bar.
import http from 'node:http';
import crypto from 'node:crypto';
import { chmodSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ENGINE_TOOLS } from './claude-code.js';

const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function tokenOk(header, token) {
  if (!token) return false;
  const got = Buffer.from(String(header || ''));
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export class Bridge {
  constructor({ dir, agent, executor, auth, permissions, showPanel, engine }) {
    this.file = path.join(dir, 'bridge.json');
    this.agent = agent;          // the active agent (either engine)
    this.engine = engine;        // () => the Claude Code agent, for /mcp tool calls
    this.executor = executor;
    this.auth = auth;
    this.permissions = permissions;
    this.showPanel = showPanel;
    this.server = null;
    this.port = null;
    this.agentToken = null;
    this._engineToken = null;
    this._ready = null;
  }

  info() {
    return { running: !!this.agentToken, file: this.file, port: this.port };
  }

  listen() {
    if (this._ready) return this._ready;
    this.server = http.createServer((req, res) => this._handle(req, res).catch((e) => {
      try { res.writeHead(500); res.end(String(e?.message || e)); } catch {}
    }));
    this._ready = new Promise((resolve) => {
      this.server.listen(0, '127.0.0.1', () => { this.port = this.server.address().port; resolve(this.port); });
    });
    return this._ready;
  }

  portReady() { return this.listen(); }

  engineToken() {
    if (!this._engineToken) this._engineToken = crypto.randomBytes(24).toString('hex');
    return this._engineToken;
  }

  // Coding agents: write the token file only while the setting is on.
  async start() {
    await this.listen();
    this.agentToken = crypto.randomBytes(24).toString('hex');
    writeFileSync(this.file, JSON.stringify({ port: this.port, token: this.agentToken, pid: process.pid }), { mode: 0o600 });
    try { chmodSync(this.file, 0o600); } catch {}
  }

  stop() {
    this.agentToken = null;
    try { unlinkSync(this.file); } catch {}
  }

  close() {
    this.stop();
    this.server?.close();
    this.server = null;
    this._ready = null;
  }

  async _body(req, limit = 256 * 1024) {
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > limit) throw new Error('too large');
    }
    return raw;
  }

  async _handle(req, res) {
    const send = (code, body, headers = {}) => {
      res.writeHead(code, { 'content-type': 'application/json', ...headers });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    // Browsers attach Origin; local tools don't. Refuse anything a page could send.
    if (req.headers.origin) return send(403, { error: 'forbidden' });
    const url = (req.url || '').split('?')[0];

    if (url === '/mcp') {
      if (!tokenOk(req.headers.authorization, this._engineToken)) return send(401, { error: 'unauthorized' });
      if (req.method === 'GET') return send(405, { error: 'no event stream' }, { allow: 'POST' });
      if (req.method === 'DELETE') return send(200, {});
      if (req.method !== 'POST') return send(405, { error: 'method not allowed' });
      let msg;
      try { msg = JSON.parse(await this._body(req)); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      const batch = Array.isArray(msg) ? msg : [msg];
      const replies = (await Promise.all(batch.map((m) => this._mcp(m)))).filter(Boolean);
      if (!replies.length) return send(202);
      return send(200, Array.isArray(msg) ? replies : replies[0]);
    }

    if (url === '/rpc' && req.method === 'POST') {
      if (!tokenOk(req.headers.authorization, this.agentToken)) return send(401, { error: 'unauthorized' });
      let msg;
      try { msg = JSON.parse(await this._body(req, 64 * 1024)); } catch { return send(400, { error: 'bad json' }); }
      try {
        return send(200, { result: await this.call(msg.method, msg.params || {}) });
      } catch (e) {
        return send(200, { error: e?.message || String(e) });
      }
    }
    return send(404, { error: 'not found' });
  }

  // One JSON-RPC message from Claude Code. Notifications get no reply.
  async _mcp(m) {
    if (!m || m.id === undefined || m.id === null) return null;
    const ok = (result) => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize': {
        const asked = m.params?.protocolVersion;
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
          capabilities: { tools: {} },
          serverInfo: { name: 'updraft', version: '0.3.0' },
          instructions: "Updraft's tools see and control the user's Mac screen. Coordinates are pixels in the screenshots they return.",
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: ENGINE_TOOLS });
      case 'tools/call': {
        const engine = this.engine?.();
        if (!engine) return ok({ content: [{ type: 'text', text: 'Updraft is not ready.' }], isError: true });
        return ok(await engine.handleTool(m.params?.name, m.params?.arguments || {}));
      }
      default:
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } };
    }
  }

  async call(method, params) {
    switch (method) {
      case 'status': {
        const a = await this.auth.status();
        const p = this.permissions();
        return { busy: this.agent.running, signedIn: a.method !== 'none', canSee: p.screen === 'granted', canAct: !!p.accessibility };
      }
      case 'screenshot': {
        if (!this.executor.geom) await this.executor.beginSession();
        const img = await this.executor.screenshot();
        return { data: img.data, mediaType: img.mediaType, width: img.width, height: img.height, note: img.note || '' };
      }
      case 'do':
        return this._do(String(params.task || ''), Number(params.timeout_seconds) || 300);
      case 'stop':
        this.agent.stop();
        return { stopped: true };
      default:
        throw new Error(`Unknown method ${method}`);
    }
  }

  async _do(task, timeoutSec) {
    if (!task.trim()) throw new Error('task is empty');
    if (this.agent.running) throw new Error('Updraft is busy with another task. Try again when it finishes.');
    this.showPanel();
    const replies = [];
    let error = null;
    let done = null;
    const onReply = (r) => replies.push(r.text);
    const onError = (e) => { error = e.text; };
    const onDone = (d) => { done = d; };
    this.agent.on('reply', onReply);
    this.agent.on('error', onError);
    this.agent.on('done', onDone);
    const timer = setTimeout(() => this.agent.stop(), Math.min(timeoutSec, 1800) * 1000);
    try {
      await this.agent.submit(task, { source: 'agent' });
    } finally {
      clearTimeout(timer);
      this.agent.off('reply', onReply);
      this.agent.off('error', onError);
      this.agent.off('done', onDone);
    }
    return { reply: replies.join('\n'), error, seconds: done?.seconds ?? null };
  }
}
