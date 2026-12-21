import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assistantInfo, brandFor } from '../src/assistant.js';
import { explainModelError, parseVerboseModels } from '../src/cli-engines.js';

test('the AI is named after what you picked, not always Claude', () => {
  const models = [{ id: 'google/gemini-3-flash-preview', name: 'Gemini 3 Flash Preview' }];
  assert.deepEqual(assistantInfo({ engine: 'opencode', opencodeModel: 'google/gemini-3-flash-preview' }, models),
    { name: 'Gemini', model: 'Gemini 3 Flash Preview', engine: 'opencode' });
  assert.equal(assistantInfo({ engine: 'opencode', opencodeModel: 'openrouter/deepseek/deepseek-v4' }).name, 'DeepSeek');
  assert.equal(assistantInfo({ engine: 'opencode', opencodeModel: 'openrouter/~anthropic/claude-sonnet-latest' }).name, 'Claude');
  assert.equal(assistantInfo({ engine: 'codex' }).name, 'ChatGPT');
  assert.equal(assistantInfo({ engine: 'api', model: 'claude-opus-5-5' }).model, 'Claude Opus 5.5');
  assert.equal(assistantInfo({ engine: 'subscription', ccModel: 'default' }).name, 'Claude');
  assert.equal(brandFor('vercel/xai/grok-5'), 'Grok');
});

test('only models that can see screenshots and use tools are usable', () => {
  const text = [
    'google/gemini-3-flash-preview', '{', '  "name": "Gemini 3 Flash Preview",', '  "providerID": "google",',
    '  "cost": { "input": 0.3, "output": 2.5 },', '  "capabilities": { "toolcall": true, "attachment": true, "input": { "image": true } }', '}',
    'opencode/big-pickle', '{', '  "name": "Big Pickle",', '  "providerID": "opencode",',
    '  "cost": { "input": 0, "output": 0 },', '  "capabilities": { "toolcall": true, "attachment": false, "input": { "image": false } }', '}',
  ].join('\n');
  const list = parseVerboseModels(text);
  assert.deepEqual(list.map((m) => [m.id, m.usable, m.free]), [
    ['google/gemini-3-flash-preview', true, false],
    ['opencode/big-pickle', false, true],
  ]);
});

test('model failures are explained in plain words', () => {
  assert.match(explainModelError('Key limit exceeded (total limit). $0.00 of $0.00 used', 'openrouter/x'), /OpenRouter key has no credit or a \$0 limit/);
  assert.match(explainModelError('Free usage limit reached. Free models work in OpenCode'), /free models have hit today's limit/);
  assert.match(explainModelError('This model does not support image input'), /can't see screenshots/);
  assert.match(explainModelError('429 Too Many Requests'), /busy/);
  assert.equal(explainModelError('something new'), 'something new');
});
