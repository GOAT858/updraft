// Settings, memory and usage, kept as JSON files in the app's user-data folder.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const DEFAULTS = {
  hotkey: 'Control+Space',
  model: 'claude-opus-5-5',
  // "Model speed": default, or fastest (Claude fast mode, ~2.5x output speed at 2x price).
  speed: 'default',
  // Effort controls how long Claude thinks before acting. Low keeps it snappy.
  effort: 'low',
  // How the pointer travels: fast (jumps), balanced, deliberate (easy to follow).
  mouseSpeed: 'balanced',
  // Screenshot detail sent to Claude: fast 1024px, balanced 1280px, sharp 1600px long edge.
  vision: 'balanced',
  // "do": Claude acts. "teach": Claude points and explains, and you do the clicking.
  mode: 'do',
  // A second, quick model checks Enter-style "commit" keys before they're pressed.
  safetyReviewer: true,
  // Send what you say as soon as you pause, instead of waiting for Enter.
  voiceAutoSend: true,
  customInstructions: '',
  maxSteps: 80,
  // "smart": Claude asks before risky steps. "always": you OK every click and keystroke.
  approvals: 'smart',
  // Short phrases like "scroll down" or "new tab" run locally, with no model call.
  instantCommands: true,
  // Black out password fields and password-manager windows in every frame.
  maskSecrets: true,
  // Which display Claude works on: "primary" or a display id.
  display: 'primary',
  // Let coding agents (Claude Code, Cursor...) use Updraft through MCP.
  mcpEnabled: false,
  // How Updraft reaches Claude. "subscription": your own Claude Code, signed in
  // with your Claude plan (no API credits). "api": the Claude API via Console sign-in.
  engine: 'subscription',
  // Model for the subscription engine: Claude Code's default, or opus / sonnet / haiku.
  ccModel: 'default',
  // Pause Claude when you move the mouse. Off: Claude keeps going; Esc twice or the
  // hotkey still stop it.
  takeover: false,
  // Where Claude works. "screen": your real screen, mouse and keyboard, any app.
  // "workspace": its own browser window, so your mouse, keyboard and apps are
  // never touched (web only).
  target: 'screen',
  // Bring the Workspace window up (without taking focus) when a task starts.
  workspaceShow: true,
  // OpenCode model as provider/model (e.g. openrouter/~anthropic/claude-sonnet-latest
  // or google/gemini-2.5-pro). Empty: OpenCode's own default.
  opencodeModel: '',
  // Which OpenCode models worked or failed here: { id: { ok, at, error } }.
  modelHealth: {},
  // Let paired iPhones control this Mac over the local network.
  phoneEnabled: false,
};

export class Store {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir, { recursive: true });
    this.settingsFile = path.join(dir, 'settings.json');
    this.memoryFile = path.join(dir, 'memory.json');
    this.usageFile = path.join(dir, 'usage.json');
    this.settings = { ...DEFAULTS, ...readJson(this.settingsFile, {}) };
    this.memory = readJson(this.memoryFile, []);
    this.usage = readJson(this.usageFile, { weekStart: weekStart(), activeSeconds: 0, costUSD: 0, tasks: 0 });
    this._rollUsage();
  }

  get(key) { return this.settings[key]; }

  update(patch) {
    for (const [k, v] of Object.entries(patch)) {
      if (k in DEFAULTS || k === 'apiKeyEnc') this.settings[k] = v;
    }
    writeJson(this.settingsFile, this.settings);
    return this.settings;
  }

  publicSettings() {
    const { apiKeyEnc, ...rest } = this.settings;
    return { ...rest, hasApiKey: !!apiKeyEnc };
  }

  remember(note) {
    const text = String(note || '').trim().slice(0, 500);
    if (!text) return;
    this.memory.push({ note: text, at: new Date().toISOString() });
    if (this.memory.length > 50) this.memory = this.memory.slice(-50);
    writeJson(this.memoryFile, this.memory);
  }

  forget(index) {
    this.memory.splice(index, 1);
    writeJson(this.memoryFile, this.memory);
  }

  resetMemory() {
    this.memory = [];
    writeJson(this.memoryFile, this.memory);
  }

  addUsage({ seconds = 0, costUSD = 0, tasks = 0 }) {
    this._rollUsage();
    this.usage.activeSeconds += seconds;
    this.usage.costUSD += costUSD;
    this.usage.tasks += tasks;
    writeJson(this.usageFile, this.usage);
  }

  _rollUsage() {
    const ws = weekStart();
    if (this.usage.weekStart !== ws) this.usage = { weekStart: ws, activeSeconds: 0, costUSD: 0, tasks: 0 };
  }
}

function weekStart() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
  return d.toISOString().slice(0, 10);
}

function readJson(file, fallback) {
  try {
    if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  } catch {}
  return fallback;
}

function writeJson(file, value) {
  writeFileSync(file, JSON.stringify(value, null, 2));
}
