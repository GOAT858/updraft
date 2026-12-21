#!/usr/bin/env node
// Updraft MCP server (stdio). Lets Claude Code, Cursor and other agents look at the
// screen and hand tasks to Updraft, which runs them with Claude computer use while
// the person watches and approves risky steps.
//
//   claude mcp add updraft -- node /path/to/updraft/mcp/server.mjs
//   node mcp/server.mjs --print-config
//
// Turn on "Coding agents (MCP)" in Updraft's Settings first. This server only
// talks to the running app, through the token in its bridge.json.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const BRIDGE = process.env.UPDRAFT_BRIDGE
  || path.join(os.homedir(), 'Library', 'Application Support', 'Updraft', 'bridge.json');

if (process.argv.includes('--print-config')) {
  const me = fileURLToPath(import.meta.url);
  console.log(`Claude Code:\n  claude mcp add updraft -- node "${me}"\n\nJSON (Cursor and others):\n${JSON.stringify({ mcpServers: { updraft: { command: 'node', args: [me] } } }, null, 2)}`);
  process.exit(0);
}

const TOOLS = [
  {
    name: 'updraft_status',
    description: 'Check whether Updraft is running, signed in to Claude, allowed to see and control the screen, and free to take a task.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'updraft_screenshot',
    description: "See the user's screen right now. Password fields and password managers are blacked out.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'updraft_do',
    description:
      "Ask Updraft to do something on the user's Mac, such as \"open the staging site in Safari and check that the login page loads\". " +
      'Updraft runs it with Claude computer use while the user watches. The user approves risky steps and can stop or take over at any time. Returns what Updraft reports when it is done.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What to do, in plain words' },
        timeout_seconds: { type: 'number', description: 'Stop after this many seconds (default 300)' },
      },
      required: ['task'],
      additionalProperties: false,
    },
  },
  {
    name: 'updraft_stop',
    description: 'Stop the task Updraft is running.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function bridge(method, params = {}) {
  let conf;
  try {
    conf = JSON.parse(readFileSync(BRIDGE, 'utf8'));
  } catch {
    throw new Error('Updraft is not reachable. Open Updraft and turn on Settings > Behavior > Coding agents (MCP).');
  }
  const res = await fetch(`http://127.0.0.1:${conf.port}/rpc`, {
    method: 'POST',
    headers: { authorization: `Bearer ${conf.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ method, params }),
  }).catch(() => { throw new Error('Updraft is not running.'); });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) throw new Error('Updraft refused the token. Turn the MCP setting off and on again.');
  if (body.error) throw new Error(body.error);
  return body.result;
}

async function callTool(name, args) {
  switch (name) {
    case 'updraft_status': {
      const s = await bridge('status');
      return [{ type: 'text', text: JSON.stringify(s) }];
    }
    case 'updraft_screenshot': {
      const s = await bridge('screenshot');
      const out = [{ type: 'image', data: s.data, mimeType: s.mediaType }];
      if (s.note) out.push({ type: 'text', text: s.note });
      return out;
    }
    case 'updraft_do': {
      const r = await bridge('do', { task: args.task, timeout_seconds: args.timeout_seconds });
      const text = r.error ? `Updraft stopped with an error: ${r.error}${r.reply ? `\n${r.reply}` : ''}` : r.reply || 'Done.';
      return [{ type: 'text', text }];
    }
    case 'updraft_stop':
      await bridge('stop');
      return [{ type: 'text', text: 'Stopped.' }];
    default:
      throw new Error(`Unknown tool ${name}`);
  }
}

function reply(id, result) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n'); }
function fail(id, code, message) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'); }

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, 'Parse error'); }
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // a notification, such as notifications/initialized
  try {
    if (method === 'initialize') {
      return reply(id, {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'updraft', version: '0.2.0' },
      });
    }
    if (method === 'ping') return reply(id, {});
    if (method === 'tools/list') return reply(id, { tools: TOOLS });
    if (method === 'tools/call') {
      try {
        return reply(id, { content: await callTool(params?.name, params?.arguments || {}) });
      } catch (e) {
        return reply(id, { content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    return fail(id, -32601, `Method not found: ${method}`);
  } catch (e) {
    return fail(id, -32603, e.message);
  }
});
