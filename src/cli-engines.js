// More ways to reach a model, each through an official tool you sign in to yourself:
//
//   ChatGPT  - OpenAI's Codex CLI, signed in with your ChatGPT plan (`codex login`).
//   OpenCode - the open-source OpenCode CLI, with whatever providers you set up in it
//              (OpenRouter, Google Gemini, OpenCode's own models...). Updraft never
//              sees those keys.
//
// Like the Claude Code engine, Updraft starts the CLI headless and gives it Updraft's
// screen tools over a localhost MCP endpoint. Every action still goes through the same
// gates: teach mode, approvals, and asking before Enter in mail and chat apps.
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSystemPrompt } from './agent.js';
import { AbortedError } from './conversation.js';
import { ClaudeCodeAgent } from './claude-code.js';
import { shellEnv } from './auth.js';

const find = (candidates, name) => {
  for (const p of candidates) if (existsSync(p)) return p;
  for (const dir of shellEnv().PATH.split(':')) {
    const p = path.join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
};

export const findCodex = () => find([path.join(os.homedir(), '.local', 'bin', 'codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex'], 'codex');
export const findOpenCode = () => find([path.join(os.homedir(), '.opencode', 'bin', 'opencode'), '/opt/homebrew/bin/opencode', '/usr/local/bin/opencode'], 'opencode');
export const findGemini = () => find([path.join(os.homedir(), '.local', 'bin', 'gemini'), '/opt/homebrew/bin/gemini', '/usr/local/bin/gemini'], 'gemini');

const run = (bin, args, timeout = 20000) => new Promise((resolve) => {
  execFile(bin, args, { env: shellEnv(), timeout, maxBuffer: 8 << 20 }, (err, stdout, stderr) => resolve({ err, out: String(stdout || ''), errOut: String(stderr || '') }));
});
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

export async function codexStatus() {
  const bin = findCodex();
  if (!bin) return { installed: false, loggedIn: false };
  const r = await run(bin, ['login', 'status']);
  const text = strip(r.out + r.errOut);
  return { installed: true, path: bin, loggedIn: /logged in/i.test(text) && !/not logged in/i.test(text), viaChatGPT: /chatgpt/i.test(text) };
}

export async function openCodeStatus() {
  const bin = findOpenCode();
  if (!bin) return { installed: false, providers: [] };
  const r = await run(bin, ['auth', 'list']);
  const providers = [...strip(r.out + r.errOut).matchAll(/●\s+(.+?)\s+(api|oauth|wellknown)\b/gi)].map((m) => m[1].trim());
  return { installed: true, path: bin, providers, ready: providers.length > 0 };
}

let modelCache = null;
export async function openCodeModels() {
  if (modelCache && Date.now() - modelCache.at < 10 * 60 * 1000) return modelCache.list;
  const bin = findOpenCode();
  if (!bin) return [];
  const r = await run(bin, ['models'], 60000);
  const list = strip(r.out).split('\n').map((l) => l.trim()).filter((l) => /^[\w.-]+\/\S+$/.test(l));
  modelCache = { at: Date.now(), list };
  return list;
}

export const geminiStatus = () => ({ installed: !!findGemini() });

function usageLimit(text) {
  return /usage limit|rate limit|limit reached|quota|insufficient credits|credit balance/i.test(text);
}

// Shared by both: spawn, read JSON lines, stop cleanly.
class CliAgent extends ClaudeCodeAgent {
  constructor(opts) {
    super(opts);
    this.proc = null;
    this.steerNotes = [];
  }

  newSession() {
    if (this.running) this.stop();
    this.log = [];
    this.overlay({ type: 'clear' });
    this.emit('session', { fresh: true });
  }

  stop() {
    if (this.abort && !this.abort.signal.aborted) {
      this.abort.abort();
      this.emit('status', { state: 'stopping', text: 'Stopping…' });
      this._kill();
    }
  }

  _kill() {
    const p = this.proc;
    if (!p) return;
    try { p.kill('SIGTERM'); } catch {}
    setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, 1500);
  }

  // These CLIs can't take a message mid-turn, so what you say rides along with
  // Claude's next tool result instead.
  steer(text) {
    this.emit('steer', { text });
    this.steerNotes.push(text);
  }

  async handleTool(name, args) {
    const out = await super.handleTool(name, args);
    if (this.steerNotes.length && out?.content) {
      out.content = [...out.content, { type: 'text', text: this.steerNotes.splice(0).map((t) => `The user says: ${t}`).join('\n') }];
    }
    return out;
  }

  async _prepare() {
    mkdirSync(this.workdir, { recursive: true });
    return { url: `http://127.0.0.1:${await this.bridge.portReady()}/mcp`, token: this.bridge.engineToken() };
  }

  _system() {
    const s = this._settings();
    return buildSystemPrompt({ mode: s.mode, customInstructions: s.customInstructions, memory: this.store.memory, engine: 'claude-code', target: this.executor.target });
  }

  // Runs one CLI turn. onEvent gets each JSON line; resolves when the process exits.
  _spawn(bin, args, env, onEvent, onErrLine) {
    return new Promise((resolve, reject) => {
      const p = spawn(bin, args, { cwd: this.workdir, env, stdio: ['ignore', 'pipe', 'pipe'] });
      this.proc = p;
      let buf = '', errTail = '';
      p.stdout.setEncoding('utf8');
      p.stdout.on('data', (d) => {
        buf += d;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try { onEvent(JSON.parse(line)); } catch {}
        }
      });
      let errBuf = '';
      p.stderr.on('data', (d) => {
        errTail = (errTail + d).slice(-3000);
        if (!onErrLine) return;
        errBuf += d;
        let nl;
        while ((nl = errBuf.indexOf('\n')) >= 0) {
          const line = strip(errBuf.slice(0, nl));
          errBuf = errBuf.slice(nl + 1);
          if (line.trim()) onErrLine(line);
        }
      });
      p.on('error', reject);
      p.on('exit', (code, signal) => {
        if (this.proc === p) this.proc = null;
        resolve({ code, signal, errTail: strip(errTail) });
      });
    });
  }

  async run(task, { source = 'user' } = {}) {
    this.running = true;
    this.abort = new AbortController();
    this.task = task;
    this.allowAllSteps = false;
    this.firstActionAt = 0;
    this.steps = 0;
    this.steerNotes = [];
    const started = Date.now();
    this.startedAt = started;
    this.lastToolAt = started;
    this.emit('status', { state: 'thinking', text: this.executor.lookingText || 'Looking…' });
    this.emit('user', { text: task, source });
    let shotFile = null;
    try {
      await this.executor.beginSession();
      const conn = await this._prepare();
      const [shot, context] = await Promise.all([
        this.executor.screenshot({ settle: false }),
        this.executor.describeContext().catch(() => ''),
      ]);
      shotFile = path.join(this.workdir, `screen-${Date.now()}.jpg`);
      writeFileSync(shotFile, Buffer.from(shot.data, 'base64'), { mode: 0o600 });
      const g = this.executor.geom;
      const what = this.executor.target === 'workspace' ? 'The Workspace page' : 'The screen';
      const recap = this.log.length ? `\n\nEarlier in this session:\n${this.log.slice(-12).join('\n')}` : '';
      const see = this.attachesImage ? 'The attached image shows it now.' : 'Start by calling the updraft look tool to see it.';
      const prompt = `${task}\n\n(${context ? `${context} ` : ''}${what} is ${g.shotW}x${g.shotH} pixels in screenshots; use those coordinates. ${see}${shot.note ? ` ${shot.note}` : ''} Use only the updraft tools to act.)${recap}`;
      const result = await this._turn({ ...conn, prompt, shotFile });
      if (this.abort.signal.aborted) throw new AbortedError();
      if (result.error) this.emit('error', { text: result.error });
      else if (result.reply) { this.emit('reply', { text: result.reply }); this.log.push(`Said: ${result.reply}`); }
    } catch (e) {
      if (e instanceof AbortedError || this.abort.signal.aborted) {
        this.emit('status', { state: 'idle', text: 'Stopped. You have control.' });
      } else {
        console.error(e);
        this.emit('error', { text: e?.message || String(e) });
      }
    } finally {
      if (shotFile) rmSync(shotFile, { force: true });
      this.running = false;
      const seconds = (Date.now() - started) / 1000;
      this.store.addUsage({ seconds, costUSD: 0, tasks: 1 });
      this.emit('done', {
        seconds, costUSD: 0, onPlan: true, plan: this.planLabel, steps: this.steps, model: this.modelLabel(),
        firstActionMs: this.firstActionAt ? this.firstActionAt - started : null,
      });
      this.emit('status', { state: 'idle' });
    }
  }
}

export class CodexAgent extends CliAgent {
  constructor(opts) {
    super(opts);
    this.engineName = 'codex';
    this.planLabel = 'ChatGPT';
    this.attachesImage = true;
  }

  modelLabel() { return 'chatgpt (codex)'; }

  async _turn({ url, token, prompt, shotFile }) {
    const bin = findCodex();
    if (!bin) throw new Error('Codex is not installed. Install it from openai.com/codex, run "codex login" with your ChatGPT account, then try again.');
    // Codex reads AGENTS.md in its working folder as standing instructions.
    writeFileSync(path.join(this.workdir, 'AGENTS.md'), this._system());
    const args = [
      'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--ignore-user-config',
      '--sandbox', 'read-only', '-C', this.workdir,
      // Codex's own computer, browser, plugins and apps stay off: it works only through Updraft.
      ...['computer_use', 'browser_use', 'browser_use_external', 'apps', 'plugins', 'image_generation', 'multi_agent', 'goals'].flatMap((f) => ['--disable', f]),
      '-c', `mcp_servers.updraft.url="${url}"`,
      '-c', 'mcp_servers.updraft.bearer_token_env_var="UPDRAFT_MCP_TOKEN"',
      '-c', 'mcp_servers.updraft.tool_timeout_sec=900',
      '-c', 'approval_policy="never"',
      '-i', shotFile, '--', prompt,
    ];
    const env = { ...shellEnv(), UPDRAFT_MCP_TOKEN: token };
    for (const k of ['OPENAI_API_KEY', 'CODEX_API_KEY']) delete env[k]; // use the ChatGPT sign-in, not an API key
    const messages = [];
    let error = '';
    const r = await this._spawn(bin, args, env, (ev) => {
      if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && ev.item.text?.trim()) {
        if (messages.length) this.emit('progress', { text: messages[messages.length - 1] });
        messages.push(ev.item.text.trim());
      } else if (ev.type === 'item.started' && ev.item?.type === 'reasoning') {
        this.emit('status', { state: 'thinking', text: 'Thinking…' });
      } else if (ev.type === 'turn.failed' || ev.type === 'error') {
        error = ev.error?.message || ev.message || 'ChatGPT stopped with an error.';
      }
    });
    if (this.abort.signal.aborted) return {};
    if (error || (r.code && !messages.length)) {
      const why = error || r.errTail.split('\n').filter(Boolean).slice(-2).join(' ') || `Codex exited (${r.code})`;
      if (usageLimit(why)) return { error: `You've reached your ChatGPT plan's usage limit. ${why}` };
      if (/log ?in|sign in|refresh token|auth|unauthori/i.test(why)) return { error: 'Codex needs you to sign in again. Open Terminal and run "codex login" with your ChatGPT account.' };
      return { error: why };
    }
    return { reply: messages[messages.length - 1] || '' };
  }
}

export class OpenCodeAgent extends CliAgent {
  constructor(opts) {
    super(opts);
    this.engineName = 'opencode';
    this.planLabel = 'OpenCode';
    // Attaching a file makes headless OpenCode wait on a permission prompt, so the
    // model looks with Updraft's look tool instead.
    this.attachesImage = false;
    this.sessionId = null;
    this.sessionAt = 0;
  }

  modelLabel() { return this._settings().opencodeModel || 'opencode default'; }

  newSession() {
    super.newSession();
    this.sessionId = null;
  }

  async _turn({ url, token, prompt }) {
    const bin = findOpenCode();
    if (!bin) throw new Error('OpenCode is not installed. Install it from opencode.ai and add a provider with "opencode auth login".');
    // A config just for Updraft's runs: one agent whose only tools are Updraft's.
    const cfgFile = path.join(this.workdir, 'opencode.json');
    writeFileSync(cfgFile, JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      mcp: { updraft: { type: 'remote', url, headers: { Authorization: `Bearer ${token}` }, enabled: true, timeout: 900000 } },
      agent: {
        updraft: {
          mode: 'primary', description: 'Operates the Mac through Updraft', prompt: this._system(),
          tools: { '*': false, 'updraft_*': true },
        },
      },
    }), { mode: 0o600 });
    try { chmodSync(cfgFile, 0o600); } catch {}
    const model = this._settings().opencodeModel;
    const fresh = !this.sessionId || Date.now() - this.sessionAt > 10 * 60 * 1000;
    const args = [
      'run', '--format', 'json', '--agent', 'updraft', '--print-logs', '--log-level', 'ERROR',
      ...(model ? ['--model', model] : []),
      ...(fresh ? [] : ['--session', this.sessionId]),
      '--', prompt,
    ];
    const env = { ...shellEnv(), OPENCODE_CONFIG: cfgFile };
    const texts = [];
    let error = '';
    const r = await this._spawn(bin, args, env, (ev) => {
      if (ev.sessionID) this.sessionId = ev.sessionID;
      const part = ev.part || {};
      if (ev.type === 'text' && part.text?.trim()) {
        if (texts.length) this.emit('progress', { text: texts[texts.length - 1] });
        texts.push(part.text.trim());
      } else if (ev.type === 'error') {
        error = ev.error?.data?.message || ev.error?.message || 'OpenCode stopped with an error.';
      }
    }, (line) => {
      // OpenCode retries a failing model quietly; its error log says why. Stop
      // there and report it instead of waiting forever.
      if (!/message="stream error"/.test(line) || /agent=title/.test(line)) return;
      const m = line.match(/error\.error="([^"]+)/);
      error = (m ? m[1] : 'The model stopped with an error.').replace(/^AI_APICallError:\s*/, '');
      this._kill();
    });
    this.sessionAt = Date.now();
    if (this.abort.signal.aborted) return {};
    if (error || (r.code && !texts.length)) {
      const why = error || r.errTail.split('\n').filter(Boolean).slice(-2).join(' ') || `OpenCode exited (${r.code})`;
      if (usageLimit(why)) return { error: `Your model provider says you're out of credits or over a limit. ${why}` };
      return { error: why };
    }
    return { reply: texts[texts.length - 1] || '' };
  }
}
