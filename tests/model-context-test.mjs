import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { DEFAULT_CONTEXT_WINDOW, reportedCapacity, tokenCount, contextKey, rememberContexts, applyContext, officialContext } from '../src/model-context.mjs';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-context-'));
const file = path.join(fixture, 'context.json'), base = 'https://gateway.invalid/v1';
try {
  assert.equal(reportedCapacity({ context_window: '256K', max_input_tokens: '1M' }), 1000000);
  assert.equal(reportedCapacity({ context_window: '256K', capabilities: { max_context_length: '1M' } }), 1000000);
  assert.equal(reportedCapacity({ max_context_length: '1M', limits: { max_input_tokens: 64000 } }), 64000);
  assert.equal(reportedCapacity({ contextWindow: '256K', maxContextWindow: '1M' }), 1000000);
  assert.equal(reportedCapacity({ model_info: { max_context_tokens: '1M' }, inputTokenLimit: 128000 }), 128000);
  assert.equal(DEFAULT_CONTEXT_WINDOW, 1000000);
  assert.equal(tokenCount('1M'), 1000000); assert.equal(tokenCount('256k'), 256000);
  assert.equal(tokenCount('1.001K'), 1001);
  for (const bad of [0, -1, Infinity, 'unlimited', {}, '128K tokens', 1.5]) assert.equal(tokenCount(bad), null);
  assert.equal(reportedCapacity({ context_length: 1000000, max_model_len: 32768 }), 32768);
  assert.equal(reportedCapacity({ context_window: '256K', max_context_window: '1000K' }), 1000000);
  assert.equal(reportedCapacity({ context_window: '256K', model_info: { max_context_window: '1000K' } }), 1000000);
  assert.equal(reportedCapacity({ context_length: 1000000, limits: { max_model_len: 32768 } }), 32768);
  assert.equal(reportedCapacity({ max_output_tokens: 8192, max_tokens: 16384 }), null);
  assert.equal(reportedCapacity({ architecture: { context_length: 131072 } }), 131072);
  assert.equal(contextKey(base + '/', 'model'), contextKey(base, 'model'));
  const known = { models: { large: { tokens: 1000000, source: 'official-fixture' } } };
  const models = [{ id: 'Vendor/small', context_length: 64000 }, { id: 'Vendor/large' },
    { id: 'GPT/gpt-fixture' }, { id: 'vllm/large', max_model_len: 32768 }];
  const official = [{ slug: 'gpt-fixture', context_window: 272000, max_context_window: 1000000 }];
  const originalOfficial = structuredClone(official);
  assert.equal(officialContext(official, '[profile]\nmodel_context_window = 500000'), official);
  const thresholdOnly = officialContext(official, 'model_auto_compact_token_limit = 175_000 # custom');
  assert.deepEqual(thresholdOnly, [{ ...official[0], auto_compact_token_limit: 175000 }]);
  const windows = officialContext([...official, { slug: 'gpt-6.3-astra', context_window: 272000 }],
    'model_context_window = 720000', 'model_context_window = 631000\nmodel_auto_compact_token_limit = 492000');
  assert.deepEqual(windows.map(m => [m.context_window, m.auto_compact_token_limit]), [[720000,492000],[720000,492000]]);
  assert.equal(windows[0].max_context_window, 1000000);
  let cache = rememberContexts({ file, base, models, official, known });
  for (const { id } of models) {
    const record = cache.entries[contextKey(base, id)];
    assert.equal(record.capacity, 1000000);
    const result = applyContext({ context_window: 272000, auto_compact_token_limit: 258400 }, record);
    assert.equal(result.context_window, 500000); assert.equal(result.max_context_window, 500000);
    assert.equal(result.auto_compact_token_limit, null);
  }
  assert.deepEqual(official, originalOfficial);
  for (const [id, capacity, source] of [['Vendor/small', 64000, 'gateway-model-metadata'],
    ['Vendor/large', 384000, 'context-requests'], ['previous', 262000, 'default-context-window']]) {
    cache.entries[contextKey(base,id)] = { capacity, source };
  }
  const stored = JSON.stringify(cache);
  fs.writeFileSync(file, stored);
  rememberContexts({ file, base, models: [...models, { id: 'previous', context_length: 1000000 }] });
  assert.equal(fs.readFileSync(file, 'utf8'), stored);
  cache = rememberContexts({ file, base: 'https://other.invalid/v1', models: [{ id: 'Vendor/small', context_length: 16000 }] });
  assert.equal(cache.entries[contextKey('https://other.invalid/v1', 'Vendor/small')].capacity, 1000000);
  assert.equal(cache.entries[contextKey(base, 'Vendor/small')].capacity, 64000);
  assert.equal(applyContext({}, { capacity: 64000 }).context_window, 64000);
  assert.equal(applyContext({}, { capacity: 64000 }, { override: 3000000 }).context_window, 3000000);
  assert.equal(applyContext({}, {}).context_window, 500000);
  assert.equal(applyContext({}, { capacity: 64000 }, { capacity: 800000 }).context_window, 500000);
  console.log('New model defaults, existing capacity preservation and manual overrides passed');
} finally { fs.rmSync(fixture, { recursive: true, force: true }); }
