// Signing in to Claude.
//
// The main path is OAuth through Anthropic's own CLI, `ant auth login`: a browser
// sign-in to the Claude Console that stores a short-lived, auto-refreshed token under
// ~/.config/anthropic/. The Anthropic SDK reads that profile by itself, so a bare
// `new Anthropic()` works and Updraft never sees a password or a long-lived key.
//
// An API key (environment variable, or one saved in the macOS keychain via
// safeStorage) is the fallback for people who prefer it.
import Anthropic from '@anthropic-ai/sdk';
import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXTRA_PATHS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), 'go', 'bin')];

export function shellEnv() {
  const env = { ...process.env };
  const parts = (env.PATH || '').split(':').filter(Boolean);
  for (const p of EXTRA_PATHS) if (!parts.includes(p)) parts.push(p);
  env.PATH = parts.join(':');
  return env;
}

export function findAnt() {
  for (const dir of shellEnv().PATH.split(':')) {
    const p = path.join(dir, 'ant');
    if (existsSync(p)) return p;
  }
  return null;
}

function run(bin, args, { timeout = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(bin, args, { env: shellEnv(), timeout }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: String(stdout || ''), err: String(stderr || '') });
    });
  });
}

// True when `ant auth status` shows an active OAuth profile. Only the Credentials
// block counts; later blocks list "(active)" rows even when nobody is signed in.
export function parseAntStatus(text) {
  const lines = text.split('\n');
  // The section heading is a bare "Credentials" line; the summary above it has a
  // "Credentials:  <path>" line that is not the section.
  const start = lines.findIndex((l) => /^\s*Credentials\s*$/i.test(l));
  const block = [];
  for (let i = start + 1; start >= 0 && i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() && !/^\s/.test(l)) break; // next top-level heading
    block.push(l);
  }
  const active = block.find((l) => /\(active\)\s*\*/.test(l));
  if (!active) return { signedIn: false };
  return {
    signedIn: true,
    source: /ANTHROPIC_API_KEY/.test(active) ? 'api_key' : /ANTHROPIC_AUTH_TOKEN/.test(active) ? 'auth_token' : 'oauth',
    line: active.trim().replace(/sk-ant-\S+/g, '[hidden]').replace(/\s+/g, ' '),
  };
}

export class Auth {
  constructor({ store, safeStorage }) {
    this.store = store;
    this.safeStorage = safeStorage;
    this.login = null;
    this._client = null;
  }

  savedApiKey() {
    const enc = this.store.get('apiKeyEnc');
    if (!enc || !this.safeStorage?.isEncryptionAvailable()) return null;
    try { return this.safeStorage.decryptString(Buffer.from(enc, 'base64')); } catch { return null; }
  }

  saveApiKey(key) {
    const k = String(key || '').trim();
    if (!k) {
      this.store.update({ apiKeyEnc: null });
    } else {
      if (!this.safeStorage?.isEncryptionAvailable()) throw new Error('The macOS keychain is not available to store the key.');
      this.store.update({ apiKeyEnc: this.safeStorage.encryptString(k).toString('base64') });
    }
    this._client = null;
  }

  // One client per credential source. The SDK resolves the OAuth profile and
  // refreshes its token on its own.
  client() {
    if (this._client) return this._client;
    const key = process.env.ANTHROPIC_API_KEY ? undefined : this.savedApiKey();
    this._client = key ? new Anthropic({ apiKey: key, maxRetries: 2 }) : new Anthropic({ maxRetries: 2 });
    return this._client;
  }

  reset() { this._client = null; }

  async status() {
    const ant = findAnt();
    let antStatus = { signedIn: false };
    if (ant) {
      const r = await run(ant, ['auth', 'status']);
      antStatus = parseAntStatus(r.out + '\n' + r.err);
    }
    let method = 'none';
    if (process.env.ANTHROPIC_API_KEY) method = 'env_api_key';
    else if (this.savedApiKey()) method = 'saved_api_key';
    else if (antStatus.signedIn) method = antStatus.source === 'oauth' ? 'oauth' : antStatus.source;
    return {
      method,
      antInstalled: !!ant,
      antPath: ant,
      oauth: antStatus,
      brewInstalled: existsSync('/opt/homebrew/bin/brew') || existsSync('/usr/local/bin/brew'),
      loginInProgress: !!this.login,
    };
  }

  // A real, free request: proves the credential works.
  async test() {
    try {
      const page = await this.client().models.list({ limit: 1 });
      return { ok: true, model: page.data?.[0]?.id };
    } catch (e) {
      return { ok: false, error: friendlyError(e) };
    }
  }

  // Installs Anthropic's CLI from its official Homebrew tap, on the person's click.
  installAnt(onLog) {
    return new Promise((resolve) => {
      const brew = ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => existsSync(p));
      if (!brew) return resolve({ ok: false, error: 'Homebrew is not installed. See https://brew.sh, or run: go install github.com/anthropics/anthropic-cli/v2/cmd/ant@latest' });
      const p = spawn(brew, ['install', 'anthropics/tap/ant'], { env: shellEnv() });
      p.stdout.on('data', (d) => onLog?.(String(d)));
      p.stderr.on('data', (d) => onLog?.(String(d)));
      p.on('exit', (code) => resolve(code === 0 ? { ok: true } : { ok: false, error: `brew exited with ${code}` }));
    });
  }

  // OAuth sign-in. `--no-browser --callback-port` makes ant print the authorize URL
  // and wait for the browser to come back to localhost, so we open the URL ourselves
  // and no code needs pasting. If ant asks for a code anyway, submitCode() feeds it.
  signIn({ openUrl, onLog }) {
    if (this.login) return this.login.promise;
    const ant = findAnt();
    if (!ant) return Promise.resolve({ ok: false, error: 'Install the Claude CLI (ant) first.' });
    const proc = spawn(ant, ['auth', 'login', '--no-browser', '--callback-port', '8765'], { env: shellEnv() });
    let opened = false;
    let transcript = '';
    const onOut = (d) => {
      const s = String(d);
      transcript += s;
      onLog?.(s.replace(/(access|refresh)_token\S*/gi, '[hidden]'));
      const m = transcript.match(/https:\/\/\S+/);
      if (m && !opened) {
        opened = true;
        openUrl(m[0].replace(/[)\].,'"]+$/, ''));
      }
    };
    proc.stdout.on('data', onOut);
    proc.stderr.on('data', onOut);
    const promise = new Promise((resolve) => {
      const timer = setTimeout(() => { proc.kill(); }, 6 * 60 * 1000);
      proc.on('exit', (code) => {
        clearTimeout(timer);
        this.login = null;
        this._client = null;
        if (code === 0) resolve({ ok: true });
        else if (/timed out/i.test(transcript)) resolve({ ok: false, error: 'Nobody approved the sign-in in time. Try again.' });
        else resolve({ ok: false, error: `Sign-in did not finish (ant exited with ${code}).` });
      });
    });
    this.login = { proc, promise };
    return promise;
  }

  submitCode(code) {
    if (this.login?.proc?.stdin?.writable) this.login.proc.stdin.write(String(code).trim() + '\n');
  }

  cancelSignIn() {
    this.login?.proc?.kill();
  }

  async signOut() {
    const ant = findAnt();
    if (ant) await run(ant, ['auth', 'logout']);
    this._client = null;
  }
}

export function friendlyError(e) {
  const msg = e?.error?.error?.message || e?.message || String(e);
  if (/Could not resolve authentication/i.test(msg)) return 'Not signed in. Open Settings and sign in with Claude.';
  if (e?.status === 401 || /invalid_grant/i.test(msg)) return 'Your Claude sign-in has expired. Sign in again in Settings.';
  if (/credit balance is too low/i.test(msg)) return 'Your Claude Console organization has no API credits left. Add credits under Billing in the Console.';
  if (e?.status === 429) return 'Claude is rate-limiting this account right now. Wait a moment and try again.';
  if (e?.status === 529 || e?.status === 503) return 'Claude is busy right now. Try again in a moment.';
  return msg;
}
