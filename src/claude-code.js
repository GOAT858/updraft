// The subscription engine: Updraft runs on your own Claude plan through Claude Code.
//
// Anthropic's terms let you sign in to the official, unmodified Claude Code with
// your own subscription and script it on your own machine. They don't let other
// apps take that login or its tokens. So Updraft never touches the login: it starts
// your installed `claude` in headless mode, with every built-in tool (shell, files,
// web) turned off, and gives it exactly one set of tools, Updraft's screen tools,
// served from a localhost endpoint that only that process has the token for.
// Usage counts toward your plan's limits, not API credits.
import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, writeFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent, buildSystemPrompt, describeAction } from './agent.js';
import { AbortedError } from './conversation.js';
import { ActionError, STATE_CHANGING } from './executor.js';
import { isCommitKey, isMessagingSite } from './safety.js';
import { shellEnv } from './auth.js';

const CANDIDATES = [
  path.join(os.homedir(), '.local', 'bin', 'claude'),
  path.join(os.homedir(), '.claude', 'local', 'claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
];

export function findClaude() {
  for (const p of CANDIDATES) if (existsSync(p)) return p;
  for (const dir of shellEnv().PATH.split(':')) {
    const p = path.join(dir, 'claude');
    if (existsSync(p)) return p;
  }
  return null;
}

// Only what Updraft needs: whether Claude Code is there and signed in to a plan.
export function claudeCodeStatus() {
  const bin = findClaude();
  if (!bin) return Promise.resolve({ installed: false, loggedIn: false });
  return new Promise((resolve) => {
    execFile(bin, ['auth', 'status', '--json'], { env: shellEnv(), timeout: 15000 }, (err, stdout) => {
      try {
        const d = JSON.parse(String(stdout));
        resolve({
          installed: true, path: bin, loggedIn: !!d.loggedIn, authMethod: d.authMethod,
          plan: d.subscriptionType || d.planTier || null, viaSubscription: d.authMethod === 'claude.ai',
        });
      } catch {
        resolve({ installed: true, path: bin, loggedIn: false, error: err ? String(err.message || err) : 'unreadable status' });
      }
    });
  });
}

const num = { type: 'number' };
// The tools Claude Code sees (as mcp__updraft__<name>). Coordinates are pixels in
// the screenshots Updraft returns.
export const ENGINE_TOOLS = [
  { name: 'look', description: 'Get a fresh screenshot of the screen without acting.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'zoom', description: 'See a region of the screen at full resolution, to read small text. Coordinates stay in full-screenshot pixels.', inputSchema: { type: 'object', properties: { x0: num, y0: num, x1: num, y1: num }, required: ['x0', 'y0', 'x1', 'y1'], additionalProperties: false } },
  { name: 'click', description: 'Click at a point. Returns the screen afterwards.', inputSchema: { type: 'object', properties: { x: num, y: num, button: { type: 'string', enum: ['left', 'right', 'middle'] }, count: { type: 'integer', minimum: 1, maximum: 3 }, modifiers: { type: 'string', description: 'Keys held during the click, e.g. "cmd" or "shift+cmd"' } }, required: ['x', 'y'], additionalProperties: false } },
  { name: 'move_pointer', description: 'Move the pointer without clicking, e.g. to hover.', inputSchema: { type: 'object', properties: { x: num, y: num }, required: ['x', 'y'], additionalProperties: false } },
  { name: 'drag', description: 'Press at one point, drag to another and release.', inputSchema: { type: 'object', properties: { from_x: num, from_y: num, to_x: num, to_y: num, modifiers: { type: 'string' } }, required: ['from_x', 'from_y', 'to_x', 'to_y'], additionalProperties: false } },
  { name: 'scroll', description: 'Scroll, at a point or where the pointer is.', inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] }, amount: { type: 'integer', minimum: 1, maximum: 30 }, x: num, y: num }, required: ['direction'], additionalProperties: false } },
  { name: 'type_text', description: 'Type text at the keyboard focus.', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false } },
  { name: 'press_keys', description: 'Press a key or chord, e.g. "Return", "cmd+t", "shift+cmd+Left".', inputSchema: { type: 'object', properties: { keys: { type: 'string' }, repeat: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['keys'], additionalProperties: false } },
  { name: 'open_url', description: 'Go to a web address (in the Workspace tab, or in the default browser on the user\'s screen). Returns the page afterwards.', inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'e.g. "https://mail.google.com" or "github.com"' } }, required: ['url'], additionalProperties: false } },
  { name: 'wait', description: 'Wait while something loads, then see the screen.', inputSchema: { type: 'object', properties: { seconds: { type: 'number', minimum: 0, maximum: 30 } }, required: ['seconds'], additionalProperties: false } },
  { name: 'annotate', description: "Draw on the user's screen to show them something (circle, highlight, pointer, arrow or note). Only the user sees it; it doesn't click.", inputSchema: { type: 'object', properties: { shape: { type: 'string', enum: ['circle', 'highlight', 'pointer', 'arrow', 'note'] }, x0: num, y0: num, x1: num, y1: num, x: num, y: num, text: { type: 'string' }, color: { type: 'string', enum: ['amber', 'coral', 'sky', 'lime', 'white'] } }, required: ['shape'], additionalProperties: false } },
  { name: 'clear_annotations', description: 'Remove your drawings from the screen.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'confirm_with_user', description: 'Ask the user to approve one action before you take it. Required before sending, posting, deleting permanently, paying, publishing, sharing, submitting personal details, accepting terms, or changing security or account settings.', inputSchema: { type: 'object', properties: { action: { type: 'string', description: 'Exactly what you are about to do' }, risk: { type: 'string', enum: ['send', 'delete', 'payment', 'publish', 'share', 'personal_info', 'terms', 'settings', 'other'] } }, required: ['action', 'risk'], additionalProperties: false } },
  { name: 'remember', description: 'Save a short fact about the user for future sessions, when they ask you to remember something.', inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'], additionalProperties: false } },
];

// Map an Updraft MCP tool call to a computer-use member and its input.
export function toMember(name, a = {}) {
  switch (name) {
    case 'look': return ['screenshot', {}];
    case 'zoom': return ['zoom', { region: [a.x0, a.y0, a.x1, a.y1] }];
    case 'click': {
      const count = Math.max(1, Math.min(3, a.count || 1));
      const member = a.button === 'right' ? 'right_click' : a.button === 'middle' ? 'middle_click'
        : count === 2 ? 'double_click' : count === 3 ? 'triple_click' : 'left_click';
      return [member, { coordinate: [a.x, a.y], ...(a.modifiers ? { text: a.modifiers } : {}) }];
    }
    case 'move_pointer': return ['mouse_move', { coordinate: [a.x, a.y] }];
    case 'drag': return ['left_click_drag', { start_coordinate: [a.from_x, a.from_y], coordinate: [a.to_x, a.to_y], ...(a.modifiers ? { text: a.modifiers } : {}) }];
    case 'scroll': return ['scroll', { scroll_direction: a.direction, scroll_amount: a.amount || 3, ...(Number.isFinite(a.x) && Number.isFinite(a.y) ? { coordinate: [a.x, a.y] } : {}) }];
    case 'type_text': return ['type', { text: a.text }];
    case 'press_keys': return ['key', { text: a.keys, ...(a.repeat ? { repeat: a.repeat } : {}) }];
    case 'wait': return ['wait', { duration: a.seconds }];
    case 'open_url': return ['open_url', { url: a.url }];
    default: return [null, null];
  }
}

// Apps where Enter usually sends something. Without API credits there is no
// second model to look first, so in these apps a commit key asks you.
const MESSAGING_APPS = new Set([
  'com.apple.mail', 'com.apple.MobileSMS', 'com.tinyspeck.slackmacgap', 'com.hnc.Discord', 'com.microsoft.teams2',
  'com.microsoft.teams', 'com.microsoft.Outlook', 'net.whatsapp.WhatsApp', 'ru.keepcoder.Telegram',
  'org.whispersystems.signal-desktop', 'com.readdle.smartemail-Mac', 'com.superhuman.electron', 'us.zoom.xos',
  'com.facebook.archon', 'com.apple.iChat', 'com.mimestream.Mimestream', 'com.google.Chat',
]);

const imageContent = (img) => ({ type: 'image', data: img.data, mimeType: img.mediaType });

// One headless Claude Code process, kept alive across a session's tasks.
export class ClaudeCodeSession extends EventEmitter {
  constructor({ bin, args, env, cwd }) {
    super();
    this.bin = bin; this.args = args; this.env = env; this.cwd = cwd;
    this.proc = null;
    this.buf = '';
    this.stderr = '';
    this.pending = 0;
    this.turn = null;
    this.held = [];       // text-only assistant messages, shown unless they turn out to be the final answer
  }

  start() {
    this.proc = spawn(this.bin, this.args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', (d) => this._data(d));
    this.proc.stderr.on('data', (d) => { this.stderr = (this.stderr + d).slice(-4000); });
    this.proc.on('exit', (code, signal) => {
      const p = this.proc;
      this.proc = null;
      if (this.turn) {
        const t = this.turn;
        this.turn = null;
        t.reject(new Error(this._exitMessage(code, signal)));
      }
      this.emit('exit', { code, signal, proc: p });
    });
    this.proc.stdin.on('error', () => {});
  }

  get alive() { return !!this.proc; }

  _exitMessage(code, signal) {
    if (signal) return 'Claude Code stopped.';
    const tail = this.stderr.trim().split('\n').slice(-3).join(' ');
    return `Claude Code exited (${code})${tail ? `: ${tail}` : ''}`;
  }

  kill() {
    if (!this.proc) return;
    const p = this.proc;
    try { p.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 1500);
  }

  // Sends one user message. If no turn is running, starts one and resolves with the
  // final result; otherwise the message is queued by Claude Code (steering).
  send(content) {
    if (!this.proc) throw new Error('Claude Code is not running');
    this.pending++;
    this.proc.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n');
    if (this.turn) return this.turn.promise;
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    this.turn = { promise, resolve, reject, results: [], quietTimer: null };
    return promise;
  }

  _data(chunk) {
    this.buf += chunk;
    let nl;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      this._event(ev);
    }
  }

  _event(ev) {
    const t = this.turn;
    if (t?.quietTimer && ev.type !== 'result') { clearTimeout(t.quietTimer); t.quietTimer = null; }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') this.emit('init', ev);
        break;
      case 'stream_event': {
        const e = ev.event || {};
        if (e.type === 'content_block_delta' && e.delta?.type === 'text_delta') this.emit('delta', e.delta.text);
        if (e.type === 'content_block_start' && e.content_block?.type === 'thinking') this.emit('thinking');
        break;
      }
      case 'assistant': {
        const blocks = ev.message?.content || [];
        const texts = blocks.filter((b) => b.type === 'text' && b.text?.trim()).map((b) => b.text.trim());
        const usesTools = blocks.some((b) => b.type === 'tool_use');
        for (const h of this.held.splice(0)) this.emit('progress', h);
        if (usesTools) texts.forEach((x) => this.emit('progress', x));
        else this.held.push(...texts);
        break;
      }
      case 'result': {
        this.held = [];
        if (!t) break;
        t.results.push(ev);
        this.pending = Math.max(0, this.pending - 1);
        const finish = () => {
          if (this.turn !== t) return;
          this.turn = null;
          this.pending = 0;
          t.resolve(t.results);
        };
        // A message sent mid-turn may get its own turn, or be folded into this one.
        if (this.pending === 0) finish();
        else t.quietTimer = setTimeout(finish, 2500);
        break;
      }
      default:
        break;
    }
  }
}

export function friendlyResult(r) {
  const text = String(r?.result || '').trim();
  if (/usage limit|rate limit|limit reached|reset at|resets/i.test(text) && r?.is_error) {
    return `You've reached your Claude plan's usage limit. ${text}`;
  }
  if (/login|log in|\/login|invalid api key|not authenticated|oauth/i.test(text) && r?.is_error) {
    return 'Claude Code is not signed in. Open Terminal, run "claude", and type /login with your Claude account.';
  }
  return text;
}

export class ClaudeCodeAgent extends Agent {
  constructor({ bridge, workdir, claudeBin, ...rest }) {
    super(rest);
    this.bridge = bridge;
    this.workdir = workdir;
    this.session = null;
    this.toolChain = Promise.resolve();
    this.lastToolAt = 0;
    this.confirmedAt = 0;
    this.engineName = "claude-code";
    this.claudeBin = claudeBin;
  }

  newSession() {
    if (this.running) this.stop();
    this.session?.kill();
    this.session = null;
    this.log = [];
    this.overlay({ type: 'clear' });
    this.emit('session', { fresh: true });
  }

  stop() {
    if (this.abort && !this.abort.signal.aborted) {
      this.abort.abort();
      this.emit('status', { state: 'stopping', text: 'Stopping…' });
      // Ending the process is the reliable way to stop Claude Code mid-step.
      this.session?.kill();
      this.session = null;
    }
  }

  steer(text) {
    this.emit('steer', { text });
    try { this.session?.send([{ type: 'text', text: `The user says: ${text}` }]); } catch {}
  }

  async _ensureSession() {
    if (this.session?.alive && Date.now() - (this.session.lastUsedAt || 0) < 10 * 60 * 1000) return this.session;
    this.session?.kill();
    const bin = this.claudeBin || findClaude();
    if (!bin) throw new Error('Claude Code is not installed. Install it from claude.com/claude-code, sign in with your Claude account, then try again.');
    const s = this._settings();
    const token = this.bridge.engineToken();
    mkdirSync(this.workdir, { recursive: true });
    const mcpFile = path.join(this.workdir, 'mcp.json');
    writeFileSync(mcpFile, JSON.stringify({
      mcpServers: { updraft: { type: 'http', url: `http://127.0.0.1:${await this.bridge.portReady()}/mcp`, headers: { Authorization: `Bearer ${token}` } } },
    }), { mode: 0o600 });
    try { chmodSync(mcpFile, 0o600); } catch {}
    const system = buildSystemPrompt({ mode: s.mode, customInstructions: s.customInstructions, memory: this.store.memory, engine: 'claude-code', target: this.executor.target });
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--mcp-config', mcpFile, '--strict-mcp-config',
      '--tools', '',                       // no shell, file or web tools
      '--allowedTools', 'mcp__updraft',    // Updraft's own tools run without prompts; they gate themselves
      '--permission-mode', 'dontAsk',      // anything else is refused, never prompted
      '--no-session-persistence',          // screenshots are not saved to disk
      '--append-system-prompt', system,
    ];
    if (s.ccModel && s.ccModel !== 'default') args.push('--model', s.ccModel);
    const env = { ...shellEnv(), MCP_TOOL_TIMEOUT: '900000', MCP_TIMEOUT: '20000' };
    // Make sure Claude Code uses your plan, not an API key or a Console sign-in.
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE']) delete env[k];
    const session = new ClaudeCodeSession({ bin, args, env, cwd: this.workdir });
    session.on('progress', (text) => { this.emit('progress', { text }); this.log.push(`Note: ${text}`); });
    session.on('delta', () => {});
    session.on('thinking', () => this.emit('status', { state: 'thinking', text: 'Thinking…' }));
    session.on('init', (ev) => {
      const srv = (ev.mcp_servers || []).find((m) => m.name === 'updraft');
      if (srv && srv.status !== 'connected') this.emit('error', { text: `Claude Code couldn't reach Updraft's tools (${srv.status}).` });
    });
    session.on('exit', () => { if (this.session === session) this.session = null; });
    session.start();
    this.session = session;
    return session;
  }

  async run(task, { source = 'user' } = {}) {
    this.running = true;
    this.abort = new AbortController();
    this.task = task;
    this.allowAllSteps = false;
    this.firstActionAt = 0;
    this.steps = 0;
    const started = Date.now();
    this.startedAt = started;
    this.lastToolAt = started;
    this.emit('status', { state: 'thinking', text: this.executor.lookingText || 'Looking…' });
    this.emit('user', { text: task, source });
    let results = [];
    try {
      if (!this.executor.geom || !this.session?.alive) await this.executor.beginSession();
      const session = await this._ensureSession();
      const [shot, context] = await Promise.all([
        this.executor.screenshot({ settle: false }),
        this.executor.describeContext().catch(() => ''),
      ]);
      const g = this.executor.geom;
      const where = context ? `${context} ` : '';
      const what = this.executor.target === 'workspace' ? 'The Workspace page' : 'The screen';
      const content = [
        { type: 'text', text: `${task}\n\n(${where}${what} is ${g.shotW}x${g.shotH} pixels in these screenshots; use those coordinates.${shot.note ? ` ${shot.note}` : ''})` },
        { type: 'image', source: { type: 'base64', media_type: shot.mediaType, data: shot.data } },
      ];
      const aborted = new Promise((_, reject) => this.abort.signal.addEventListener('abort', () => reject(new AbortedError()), { once: true }));
      results = await Promise.race([session.send(content), aborted]);
      session.lastUsedAt = Date.now();
      for (const r of results) {
        const text = friendlyResult(r);
        if (r.is_error) this.emit('error', { text: text || `Claude Code stopped (${r.subtype}).` });
        else if (text) { this.emit('reply', { text }); this.log.push(`Claude said: ${text}`); }
      }
    } catch (e) {
      if (e instanceof AbortedError || this.abort.signal.aborted) {
        this.emit('status', { state: 'idle', text: 'Stopped. You have control.' });
      } else {
        console.error(e);
        this.emit('error', { text: e?.message || String(e) });
      }
    } finally {
      this.running = false;
      const seconds = (Date.now() - started) / 1000;
      this.store.addUsage({ seconds, costUSD: 0, tasks: 1 });
      this.emit('done', {
        seconds, costUSD: 0, onPlan: true, steps: this.steps, model: this._settings().ccModel || 'claude-code',
        firstActionMs: this.firstActionAt ? this.firstActionAt - started : null,
      });
      this.emit('status', { state: 'idle' });
    }
  }

  // Called by the bridge for each MCP tool call from Claude Code. Calls run one at a
  // time, in the order they arrive.
  handleTool(name, args) {
    const next = this.toolChain.then(() => this._tool(name, args || {}));
    this.toolChain = next.catch(() => {});
    return next;
  }

  async _tool(name, a) {
    const err = (text) => ({ content: [{ type: 'text', text }], isError: true });
    if (!this.running || !this.abort || this.abort.signal.aborted) return err('Not executed: there is no active task (the user stopped it).');
    const signal = this.abort.signal;
    try {
      // Updraft's own tools first.
      switch (name) {
        case 'annotate': {
          const input = { shape: a.shape, text: a.text, color: a.color };
          if ([a.x0, a.y0, a.x1, a.y1].every(Number.isFinite)) input.region = [a.x0, a.y0, a.x1, a.y1];
          if ([a.x, a.y].every(Number.isFinite)) input.coordinate = [a.x, a.y];
          this.overlay({ type: 'annotate', ...this._localAnnotation(input) });
          this.emit('status', { state: 'acting', text: a.text ? `Pointing: ${a.text}` : 'Pointing it out' });
          return { content: [{ type: 'text', text: 'Shown to the user.' }] };
        }
        case 'clear_annotations':
          this.overlay({ type: 'clear' });
          return { content: [{ type: 'text', text: 'Cleared.' }] };
        case 'confirm_with_user': {
          this.emit('status', { state: 'waiting', text: 'Waiting for you to approve' });
          const ok = await this.confirm({ action: String(a.action || 'Continue'), risk: a.risk || 'other', source: 'claude' });
          if (signal.aborted) throw new AbortedError();
          if (!ok) return err('The user denied this. Do not do it. Ask what they would like instead.');
          this.confirmedAt = Date.now();
          return { content: [{ type: 'text', text: 'The user approved. Go ahead.' }] };
        }
        case 'remember':
          this.store.remember(a.note);
          this.emit('remembered', { note: a.note });
          return { content: [{ type: 'text', text: 'Saved for future sessions.' }] };
        default:
          break;
      }

      const [member, input] = toMember(name, a);
      if (!member) return err(`Unknown tool ${name}`);
      if (STATE_CHANGING.has(member)) {
        if (this._settings().mode === 'teach') throw new ActionError('Teach mode is on: the user does the clicking and typing. Show them with annotate instead.');
        await this._respectUser({ startedAt: this.lastToolAt });
        if (this.gate) await this.gate(signal);
        if (signal.aborted) throw new AbortedError();
        if (member === 'key' && isCommitKey(input.text) && Date.now() - this.confirmedAt > 120000) await this._checkCommitKey(input.text);
        if (this._settings().approvals === 'always' && !this.allowAllSteps) await this._approveStep(member, input);
      }
      const label = describeAction(member, input);
      this.emit('status', { state: 'acting', text: label });
      this.log.push(label);
      const out = await this.executor.run(member, input, { signal });
      if (signal.aborted) throw new AbortedError();
      this.steps++;
      this.lastToolAt = Date.now();
      if (STATE_CHANGING.has(member) && !this.firstActionAt) this.firstActionAt = Date.now();
      if (out && typeof out === 'object' && out.image) {
        return { content: [imageContent(out.image), ...(out.image.note ? [{ type: 'text', text: out.image.note }] : [])] };
      }
      // Every action returns the settled screen, so Claude rarely needs to ask.
      const shot = await this.executor.screenshot();
      return { content: [{ type: 'text', text: `Done. The screen now:${shot.note ? ` (${shot.note})` : ''}` }, imageContent(shot)] };
    } catch (e) {
      if (e instanceof AbortedError) return err('Not executed: the user stopped the task.');
      const text = e instanceof ActionError ? e.message : `Error: ${e?.message || e}`;
      // After a takeover or a failure, show Claude where things stand.
      try {
        const shot = await this.executor.screenshot();
        return { content: [{ type: 'text', text }, imageContent(shot)], isError: true };
      } catch {
        return err(text);
      }
    }
  }

  // Enter-style keys in apps or sites where they usually send something: ask first.
  async _checkCommitKey(combo) {
    const where = await this.executor.context().catch(() => ({}));
    const key = String(combo).split('+').pop().toLowerCase();
    const destructive = key === 'delete' || key === 'backspace' || key === 'back_space';
    // Plain Backspace and Delete in the Workspace just edit text in a field.
    if (destructive && where.kind === 'web' && !String(combo).includes('+')) return;
    const messaging = where.kind === 'web' ? isMessagingSite(where.url) : MESSAGING_APPS.has(where.bundleId);
    if (!destructive && !messaging) return;
    const action = destructive ? `Press ${combo} (this can delete something)` : `Press ${combo} in ${where.name || 'this app'} (this may send a message)`;
    const ok = await this.confirm({ action, risk: destructive ? 'delete' : 'send', source: 'reviewer' });
    if (this.abort.signal.aborted) throw new AbortedError();
    if (!ok) throw new ActionError(`The user denied this: ${action}. Do not do it. Ask what they would like instead.`);
    this.confirmedAt = Date.now();
  }
}
