#!/usr/bin/env node
// Stands in for `claude -p` in tests: reads stream-json user messages, talks to
// Updraft's MCP endpoint over HTTP like the real one, and prints stream-json events.
import { readFileSync, writeFileSync } from 'node:fs';
import readline from 'node:readline';

const args = process.argv.slice(2);
const mcpFile = args[args.indexOf('--mcp-config') + 1];
const { url, headers } = JSON.parse(readFileSync(mcpFile, 'utf8')).mcpServers.updraft;
if (process.env.FAKE_REPORT) {
  writeFileSync(process.env.FAKE_REPORT, JSON.stringify({ args, hasApiKey: 'ANTHROPIC_API_KEY' in process.env, cwd: process.cwd() }));
}
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let id = 0;
async function rpc(method, params) {
  const res = await fetch(url, { method: 'POST', headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) });
  return (await res.json()).result;
}

let started = false;
let turns = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  const msg = JSON.parse(line);
  if (msg.type !== 'user') return;
  turns++;
  if (!started) {
    started = true;
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '1' } });
    const tools = await rpc('tools/list', {});
    out({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'updraft', status: 'connected' }], tools: tools.tools.map((t) => `mcp__updraft__${t.name}`) });
  }
  const text = msg.message.content.find((b) => b.type === 'text')?.text || '';
  const sawImage = msg.message.content.some((b) => b.type === 'image');
  const mode = process.env.FAKE_MODE || 'basic';
  if (mode === 'basic' && turns === 1) {
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Opening a new tab.' }, { type: 'tool_use', id: 't1', name: 'mcp__updraft__click', input: { x: 10, y: 10 } }] } });
    const r1 = await rpc('tools/call', { name: 'click', arguments: { x: 10, y: 10 } });
    const r2 = await rpc('tools/call', { name: 'press_keys', arguments: { keys: 'cmd+t' } });
    out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Opened a tab.' }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: `Opened a tab. image=${sawImage} click=${r1.content.map((c) => c.type).join(',')} key=${r2.isError ? 'error' : 'ok'}` });
  } else if (mode === 'send') {
    const r = await rpc('tools/call', { name: 'press_keys', arguments: { keys: 'Return' } });
    out({ type: 'result', subtype: 'success', is_error: false, result: r.isError ? `blocked: ${r.content[0].text}` : 'sent' });
  } else if (mode === 'limit') {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Claude usage limit reached. Your limit resets at 7pm.' });
  } else {
    out({ type: 'result', subtype: 'success', is_error: false, result: `turn ${turns}: ${text}` });
  }
});
