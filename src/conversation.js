// One conversation with Claude, sent over a message thread when possible.
//
// A thread keeps the conversation on Anthropic's side for a few minutes, so each
// step uploads only the new screenshot and results instead of every screenshot so
// far: the difference between a snappy agent and one that slows down as it goes.
// We keep our own copy of everything and replay it whenever the thread is gone.

export const BETAS = {
  threads: 'message-threads-2026-08-12',
  updates: 'thinking-display-updates-2026-08-18',
  fallbacks: 'server-side-fallback-2026-07-01',
};

const FAST_MODELS = new Set(['claude-opus-5-5', 'claude-fable-5-2']);
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);
const UPDATES_MODELS = new Set(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2']);

// $ per million tokens: input, output, cache read, 5-minute cache write.
const PRICES = {
  'claude-opus-5-5': [4, 20, 0.2, 5],
  'claude-sonnet-5-5': [2, 10, 0.1, 2.5],
  'claude-haiku-5-5': [0.1, 0.5, 0.01, 0.125],
  'claude-fable-5-2': [8, 40, 0.2, 10],
};

const THREAD_RETRY = new Set(['thread_not_found', 'thread_already_continued', 'thread_continue_in_flight']);

export class AbortedError extends Error {
  constructor() { super('Stopped'); this.name = 'AbortedError'; }
}

export function errorCode(e) {
  return e?.error?.error?.details?.error_code ?? e?.error?.details?.error_code ?? null;
}

export class Conversation {
  constructor({ client, system, tools, settings, features }) {
    this.client = client;
    this.system = system;
    this.tools = tools;
    this.model = settings.model;
    this.effort = settings.effort;
    this.fast = settings.speed === 'fastest';
    this.features = {
      threads: true,
      updates: UPDATES_MODELS.has(this.model),
      fallbacks: FALLBACK_MODELS.has(this.model),
      fast: this.fast && FAST_MODELS.has(this.model),
      ...features,
    };
    this.history = [];
    this.previousId = null;
    this.needReplay = false;
    this.replayed = false;
    this.imageCount = 0;
    this.costUSD = 0;
    this.lastUsedAt = Date.now();
  }

  params() {
    const p = {
      model: this.model,
      max_tokens: 32000,
      thinking: this.features.updates ? { type: 'adaptive', display: 'updates' } : { type: 'adaptive' },
      output_config: { effort: this.effort },
      cache_control: { type: 'ephemeral' },
    };
    if (this.features.fast) p.speed = 'fast';
    if (this.features.fallbacks) p.fallbacks = 'default';
    return p;
  }

  betas() {
    return Object.entries(BETAS).filter(([k]) => this.features[k]).map(([, v]) => v);
  }

  // Sends one user message, streams the reply, and commits both on success.
  // onBlock fires as each content block completes, so actions can start early.
  async send(userMsg, { signal, onBlock, onThinking } = {}) {
    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal?.aborted) throw new AbortedError();
      const threaded = this.features.threads;
      const continuing = threaded && this.previousId && !this.needReplay;
      const req = { ...this.params(), betas: this.betas(), stream: true };
      if (continuing) {
        req.messages = [userMsg];
        req.thread = { type: 'continue', previous_message_id: this.previousId };
      } else {
        req.system = this.system;
        req.tools = this.tools;
        req.messages = [...this.history, userMsg];
        if (threaded) req.thread = { type: 'create' };
      }
      let started = false;
      try {
        const stream = await this.client.beta.messages.create(req, { signal });
        started = true;
        const message = await accumulate(stream, { onBlock, onThinking });
        this.history.push(userMsg, { role: 'assistant', content: message.content });
        this.previousId = message.id;
        this.replayed = !continuing && attempt > 0;
        this.needReplay = false;
        this.imageCount += countImages(userMsg);
        this.lastUsedAt = Date.now();
        this._addCost(message.usage);
        return message;
      } catch (e) {
        if (signal?.aborted || e?.name === 'AbortError' || e?.constructor?.name === 'APIUserAbortError') {
          this.needReplay = true; // whatever the thread holds now, our copy is the truth
          throw new AbortedError();
        }
        if (started) { this.needReplay = true; throw e; } // failed mid-stream: blocks may have run
        const code = errorCode(e);
        if (threaded && THREAD_RETRY.has(code)) {
          if (code === 'thread_not_found' && !continuing) this.features.threads = false; // can't be stored
          this.needReplay = true;
          continue;
        }
        if (code === 'thread_unsupported_request' || code === 'thread_fingerprint_mismatch') {
          this.features.threads = false;
          continue;
        }
        if (e?.status === 429 && this.features.fast) { this.features.fast = false; continue; }
        if (e?.status === 400 && this._degrade(String(e?.message || ''))) { this.needReplay = true; continue; }
        throw e;
      }
    }
    throw new Error('Could not reach Claude after several attempts.');
  }

  // If the account doesn't have a beta feature, turn that feature off and retry
  // rather than failing the whole task.
  _degrade(msg) {
    const m = msg.toLowerCase();
    const order = [
      ['threads', /thread/],
      ['updates', /display|updates/],
      ['fallbacks', /fallback/],
      ['fast', /speed|fast/],
    ];
    for (const [k, re] of order) if (this.features[k] && re.test(m)) { this.features[k] = false; return true; }
    if (/beta|anthropic-beta/.test(m)) {
      for (const k of ['threads', 'updates', 'fallbacks']) if (this.features[k]) { this.features[k] = false; return true; }
    }
    return false;
  }

  _addCost(u = {}) {
    const [pin, pout, pcr, pcw] = PRICES[this.model] || PRICES['claude-opus-5-5'];
    const mult = this.features.fast ? 2 : 1;
    const usd = ((u.input_tokens || 0) * pin + (u.output_tokens || 0) * pout +
      (u.cache_read_input_tokens || 0) * pcr + (u.cache_creation_input_tokens || 0) * pcw) / 1e6;
    this.costUSD += usd * mult;
  }
}

function countImages(msg) {
  let n = 0;
  const walk = (c) => {
    if (!Array.isArray(c)) return;
    for (const b of c) {
      if (b.type === 'image') n++;
      if (b.type === 'tool_result') walk(b.content);
    }
  };
  walk(msg.content);
  return n;
}

const invalidInput = new WeakSet();
export function hasInvalidInput(block) { return invalidInput.has(block); }

// Builds the final message from raw stream events, keeping every block exactly as
// sent (thinking signatures, toolset_name) so it can be echoed back unchanged.
export async function accumulate(stream, { onBlock, onThinking } = {}) {
  let msg = null;
  const blocks = [];
  const json = [];
  const stopped = new Set();
  for await (const ev of stream) {
    switch (ev.type) {
      case 'message_start':
        msg = { ...ev.message, content: [] };
        break;
      case 'content_block_start':
        blocks[ev.index] = structuredClone(ev.content_block);
        json[ev.index] = '';
        break;
      case 'content_block_delta': {
        const b = blocks[ev.index];
        const d = ev.delta;
        if (!b) break;
        if (d.type === 'text_delta') b.text = (b.text || '') + d.text;
        else if (d.type === 'thinking_delta') { b.thinking = (b.thinking || '') + d.thinking; onThinking?.(b.thinking); }
        else if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
        else if (d.type === 'input_json_delta') json[ev.index] += d.partial_json;
        else if (d.type === 'citations_delta') (b.citations ||= []).push(d.citation);
        break;
      }
      case 'content_block_stop': {
        const b = blocks[ev.index];
        if (!b) break;
        stopped.add(ev.index);
        if (b.type === 'tool_use' || b.type === 'server_tool_use') {
          if (json[ev.index]) {
            try { b.input = JSON.parse(json[ev.index]); } catch { b.input = {}; invalidInput.add(b); }
          } else if (b.input == null) b.input = {};
        }
        onBlock?.(b);
        break;
      }
      case 'message_delta':
        if (msg) {
          Object.assign(msg, ev.delta);
          if (ev.usage) msg.usage = { ...msg.usage, ...ev.usage };
        }
        break;
      default:
        break;
    }
  }
  if (!msg) throw new Error('Empty response from Claude');
  // A tool call cut off by max_tokens never got content_block_stop.
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b && b.type === 'tool_use' && !stopped.has(i)) { b.input = b.input || {}; invalidInput.add(b); }
  }
  msg.content = blocks.filter(Boolean);
  return msg;
}
