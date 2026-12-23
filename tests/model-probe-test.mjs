import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { GatewaySources } from '../src/gateway-sources.mjs';
import { probeModels, probeLevels, measuredCapacity, contextTiers } from '../src/model-probe.mjs';
import { contextKey } from '../src/model-context.mjs';
import { startConsole } from '../src/console.mjs';
import { saveSettings, readSettings, publicSettings, overrideKey } from '../src/settings.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chatgpt-model-probe-'));
for (const name of ['data/cache', 'assets']) fs.mkdirSync(path.join(root, name), { recursive: true });
fs.writeFileSync(path.join(root, 'assets/model-contexts.json'), '{}');
fs.writeFileSync(path.join(root, 'assets/model-template.json'), JSON.stringify({ models: [{ context_window: 272000, effective_context_window_percent: 95 }] }));
fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '3.2.5' }));
const ids = ['Vendor/new', 'Vendor/chat-only', 'Vendor/legacy', 'Vendor/known-effort', 'Vendor/with-known',
  'Vendor/ignored-effort', 'Vendor/schema-only', 'Vendor/alias-case', 'Vendor/structured-error', 'Vendor/stream-error',
  'Vendor/metadata-thinking', 'Vendor/metadata-efforts', 'Vendor/manual-only', 'GPT/gpt-6.1-sol', 'Vendor/flux-dev'];
const special = ['词元计划/decision','词元计划/smart/default','词元计划/smart/reasoning','词元计划/unlimited-ocr'];
ids.push(...special);
const counts = new Map();
let holdProbe;
let allowCapacity = false, detailRequests = 0, catalogs = 0, active = 0, peak = 0, interrupted;
const server = http.createServer(async (req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url.endsWith('/models')) {
    catalogs++;
    res.end(JSON.stringify({ data: ids.map(id => ({ id,
      ...(id === 'Vendor/with-known' ? { context_window: 900000, supported_reasoning_efforts: ['low'] } : {}),
      ...(id === 'Vendor/known-effort' ? { supported_reasoning_efforts: ['low', 'high'] } : {}),
      ...(id === 'Vendor/metadata-thinking' ? { thinking: { levels: ['none', 'low', 'high', 'max'] } } : {}),
      ...(id === 'Vendor/metadata-efforts' ? { reasoning_effort_levels: ['low', 'high', 'xhigh'] } : {}),
    })) }));
    return;
  }
  if (req.method === 'GET' && req.url.includes('/models/')) {
    detailRequests++;
    const id = decodeURIComponent(req.url.split('/models/')[1]);
    res.end(JSON.stringify(['Vendor/new', 'Vendor/known-effort'].includes(id) ? { id, max_input_tokens: '1M' } : { id }));
    return;
  }
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = JSON.parse(Buffer.concat(parts)), id = body.model;
  assert(!req.url.includes('/images/'), 'Capability discovery generated an image');
  const text = body.input || body.messages?.[0]?.content;
  if (text.startsWith(' x')) {
    assert(allowCapacity, 'Refresh must not send long prompts');
    const input_tokens = text.length / 2 + 6;
    res.end(JSON.stringify({ status: 'completed', usage: { input_tokens } }));
    return;
  }
  assert.equal(text, '1');
  assert.equal(body.max_output_tokens ?? body.max_tokens, body.input ? 16 : 1);
  const effort = body.reasoning?.effort || body.reasoning_effort;
  assert(['low','medium','high','xhigh','max','invalid_probe'].includes(effort));
  counts.set(id, (counts.get(id) || 0) + 1);
  if (id.startsWith('Vendor/slow')) await holdProbe;
  active++; peak = Math.max(peak, active);
  res.once('close', () => { active--; });
  await new Promise(resolve => setTimeout(resolve, 15));
  if (id === 'Vendor/interrupted') { interrupted?.(); return; }
  const reject = (status, error) => { res.writeHead(status); res.end(JSON.stringify({ error })); };
  if (id === 'Vendor/limited' && counts.get(id) === 1) {
    res.setHeader('Retry-After', '120');
    return reject(429, { message: 'rate limit' });
  }
  if (id === 'Vendor/rpm') {
    res.setHeader('x-ratelimit-limit-requests', '3000');
    if (counts.get(id) === 3) {
      res.setHeader('Retry-After', '0.3');
      return reject(429, { message: 'rate limit' });
    }
    if (counts.get(id) === 4) assert.equal(effort, 'high');
  }
  if (id === 'Vendor/chat-only' && req.url.endsWith('/responses')) return reject(404, { message: 'Cannot POST /v1/responses' });
  if (id === 'Vendor/ignored-effort' || (id !== 'Vendor/schema-only' &&
      (id === 'Vendor/alias-case' ? ['low','high','xhigh'] : ['low','high','max']).includes(effort))) {
    res.end(JSON.stringify(body.input ? { status: 'completed' } : { choices: [{ finish_reason: 'length' }] }));
    return;
  }
  if (id === 'Vendor/schema-only') return reject(400, { message: 'unknown variant, expected one of none, low, medium, high, xhigh, max' });
  if (id === 'Vendor/structured-error') return reject(422, { param: 'reasoning.effort', allowed_values: ['low', 'high', 'max'] });
  if (id === 'Vendor/alias-case') return reject(400, { message: 'level invalid_probe not supported, valid levels: none, low, high, xhigh (medium and max aliases are accepted)' });
  const error = { message: 'level invalid_probe not supported, valid levels: none, low, high, max' };
  if (id === 'Vendor/stream-error') {
    res.writeHead(400, { 'content-type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify({ type: 'error', error }) + '\n\n');
    return;
  }
  reject(400, error);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = 'http://127.0.0.1:' + server.address().port + '/v1';
const env = { BASE_URL: base, API_KEY: 'fixture-key' };
fs.writeFileSync(path.join(root, 'data/.env'), 'BASE_URL=' + base + '\nAPI_KEY=fixture-key\n');
const pool = new GatewaySources(root, env), file = path.join(root, 'data/cache/model-contexts.json');
const legacy = { status: 'known', levels: ['low', 'high'], highest: 'high', source: 'probe-confirmed' };
fs.writeFileSync(file, JSON.stringify({ version: 1, entries: {
  [contextKey(base, 'Vendor/legacy')]: { capacity: 262000, source: 'probe-fallback', strengths: { reasoning: legacy } },
  [contextKey(base, 'Vendor/known-effort')]: { capacity: 262000, source: 'default-context-window', strengths: { reasoning: legacy } },
} }));
saveSettings(root, { ...publicSettings(readSettings(root)), contextOverrides: { [overrideKey('default', 'Vendor/legacy')]: 500000 },
  strengthOverrides: { [overrideKey('default', 'Vendor/manual-only')]: { reasoning: ['medium'] } } });
let consoleServer;
try {
  assert.deepEqual(probeLevels({ error: { param: 'reasoning.effort', message: 'Allowed values are: low, medium, high' } }), ['low','medium','high']);
  assert.deepEqual(probeLevels({ error: { param: 'quality', message: 'Allowed values are: low, high' } }), []);
  assert.deepEqual(probeLevels({ error: { message: 'unknown variant, expected one of none, low, high' } }), []);
  assert.deepEqual(probeLevels({ error: { param: 'reasoning.effort', allowed_values: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] } }), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(probeLevels({ error: { message: 'level invalid_probe not supported, valid levels: low, high, max (minimal and medium aliases are accepted)' } }), ['low', 'high', 'max']);
  assert.deepEqual(probeLevels({ error: { message: 'complexity invalid; valid values: none, low, high, ultra' } }, 'complexity'), ['low', 'high']);
  assert.deepEqual(probeLevels({ error: { message: 'quality invalid; valid values: standard, hd' } }, 'quality'), ['standard', 'hd']);
  assert.deepEqual(contextTiers, [32000,64000,128000,256000,384000,512000,640000,768000,896000,1000000]);
  for (const limit of contextTiers) {
    let requests = 0;
    const result = await measuredCapacity(async ({input}) => {
      requests++;
      const tokens = input.length / 2 + 6;
      return tokens + 16 > limit ? { status: 400, data: { error: { code: 'context_length_exceeded' } } }
        : { status: 200, data: { status: 'completed', usage: { input_tokens: tokens } } };
    });
    assert.equal(result, limit); assert(requests <= 5);
  }
  for (const bad of [{ status: 429 }, { status: 502 }, { status: 200, data: { status: 'completed', usage: { input_tokens: 100 } } }]) {
    await assert.rejects(measuredCapacity(async ({input}) => input.length === 512 ?
      { status: 200, data: { status: 'completed', usage: { input_tokens: 256 } } } : bad));
  }
  await pool.discover();
  await probeModels(pool);
  const reloaded = new GatewaySources(root, env);
  reloaded.loadCached();
  assert.equal(reloaded.target('Vendor/chat-only').metadata._protocol, 'chat');
  assert.equal(reloaded.target('Vendor/new').metadata._protocol, undefined);
  await reloaded.close();
  let records = JSON.parse(fs.readFileSync(file)).entries;
  const record = id => records[contextKey(base, id)];
  for (const id of ['Vendor/new', 'Vendor/chat-only', 'Vendor/legacy', 'Vendor/structured-error', 'Vendor/stream-error']) {
    assert.deepEqual(record(id).strengths.reasoning.levels, ['low', 'high', 'max']);
    assert.equal(record(id).strengths.reasoning.source, 'effort-requests');
    assert.equal(counts.get(id), id === 'Vendor/chat-only' ? 6 : 5);
  }
  for (const id of ['Vendor/ignored-effort', 'Vendor/schema-only']) {
    assert.equal(record(id).strengths.reasoning.status, 'unknown');
    assert.equal(counts.get(id), id === 'Vendor/ignored-effort' ? 6 : 5);
  }
  assert.deepEqual(record('Vendor/alias-case').strengths.reasoning.levels, ['low', 'high', 'xhigh']);
  assert.deepEqual(record('Vendor/metadata-thinking').strengths.reasoning.levels, ['low', 'high', 'max']);
  assert.deepEqual(record('Vendor/metadata-efforts').strengths.reasoning.levels, ['low', 'high', 'xhigh']);
  for (const id of ['Vendor/known-effort', 'Vendor/with-known', 'Vendor/metadata-thinking', 'Vendor/metadata-efforts', 'Vendor/manual-only', 'GPT/gpt-6.1-sol', 'Vendor/flux-dev']) assert(!counts.has(id));
  assert.equal(record('Vendor/manual-only').strengths?.reasoning, undefined, 'A manual setting became a shared model capability');
  assert.equal(record('Vendor/with-known').capacity, 1000000);
  assert.equal(record('Vendor/new').capacity, 1000000);
  assert.equal(record('Vendor/legacy').capacity, 262000);
  assert.equal(readSettings(root).contextOverrides[overrideKey('default', 'Vendor/legacy')], 500000, 'A missing capacity cannot reset a manual window');
  assert.equal(peak, 2);
  assert.equal(record('Vendor/known-effort').capacity, 262000);
  assert.equal(detailRequests, 0);
  const before = [...counts], lookups = detailRequests;
  await pool.discover(); await probeModels(pool);
  assert.equal(detailRequests, lookups);
  assert.deepEqual([...counts], before, 'A completed validation ran again');
  ids.push('Vendor/added');
  await pool.discover(); await probeModels(pool);
  for (const [id, count] of before) assert.equal(counts.get(id), count);
  assert.equal(counts.get('Vendor/added'), 5);
  ids.push('Vendor/limited');
  await pool.discover(); await probeModels(pool);
  records = JSON.parse(fs.readFileSync(file)).entries;
  assert.equal(record('Vendor/limited').strengths.reasoning.reason, 'limited');
  assert.equal(record('Vendor/ignored-effort').strengths.reasoning.reason, 'ignored');
  await probeModels(pool);
  assert.equal(counts.get('Vendor/limited'), 1);
  await probeModels(pool, { manual: true });
  records = JSON.parse(fs.readFileSync(file)).entries;
  assert.deepEqual(record('Vendor/limited').strengths.reasoning.levels, ['low','high','max']);
  assert.equal(counts.get('Vendor/limited'), 6);
  assert.equal(counts.get('Vendor/ignored-effort'), 6);
  ids.push('Vendor/rpm');
  const start = Date.now();
  await pool.discover(); await probeModels(pool);
  assert(Date.now() - start >= 300);
  assert.equal(counts.get('Vendor/rpm'), 6);
  records = JSON.parse(fs.readFileSync(file)).entries;
  assert.deepEqual(record('Vendor/rpm').strengths.reasoning.levels, ['low','high','max']);
  ids.push('Vendor/interrupted');
  await pool.discover();
  const controller = new AbortController(), started = new Promise(resolve => { interrupted = resolve; });
  const pending = probeModels(pool, { signal: controller.signal });
  await started; controller.abort();
  await assert.rejects(pending);
  await probeModels(pool);
  assert.equal(counts.get('Vendor/interrupted'), 1);
  ids.pop();
  await pool.discover();
  records = JSON.parse(fs.readFileSync(file)).entries;
  for (const entry of Object.values(records)) {
    assert(!('checkedAt' in entry)); assert(!('history' in entry)); assert(!('requests' in entry));
  }
  const current = readSettings(root), key = overrideKey('default', 'Vendor/new');
  saveSettings(root, { ...publicSettings(current), contextOverrides: { [key]: 2000000 },
    modelCapacities: { [key]: 64000 }, strengthOverrides: { ...current.strengthOverrides, [key]: { reasoning: ['low', 'high'] } } });
  consoleServer = await startConsole({ root, open: false });
  const token = new URL(consoleServer.url).hash.slice(1);
  const api = (name, body) => fetch(new URL('/api/' + name, consoleServer.url), {
    method: body ? 'POST' : 'GET', headers: { authorization: 'Bearer ' + token, ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}) });
  let state = await (await api('state')).json();
  assert.deepEqual(state.models.filter(m => m.kind === 'special').map(m => m.typeLabel), ['决策','智能路由','推理路由','文字识别']);
  for (const id of special) {
    assert(!counts.has(id));
    assert.equal((await api('capacity', { id, revision: state.settings.revision })).status, 409);
  }
  const beforeRetry = catalogs;
  assert.equal((await api('recheck', {})).status, 400);
  const retry = await api('recheck', { id: 'Vendor/ignored-effort' });
  assert.equal(retry.status, 200);
  assert.equal(catalogs, beforeRetry);
  assert.equal(counts.get('Vendor/ignored-effort'), 12);
  assert.equal(counts.get('Vendor/rpm'), 6);
  assert.equal(counts.get('Vendor/new'), 5);
  assert.equal(counts.get('Vendor/schema-only'), 5);
  assert.equal((await api('recheck', { id: 'Vendor/rpm' })).status, 200);
  assert.equal(counts.get('Vendor/rpm'), 11);
  assert.equal(catalogs, beforeRetry);
  const connection = await api('lifetime');
  const reader = connection.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  async function event() {
    for (;;) {
      while (!buffer.includes('\n\n')) buffer += (await reader.read()).value;
      const cut = buffer.indexOf('\n\n'), packet = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 2);
      if (packet.startsWith('data: ')) return JSON.parse(packet.slice(6));
    }
  }
  let release;
  holdProbe = new Promise(resolve => { release = resolve; });
  ids.push('Vendor/slow', 'Vendor/quick');
  const refreshing = api('refresh', {});
  try {
    const listing = await event();
    assert.deepEqual(listing.pending, ['Vendor/slow', 'Vendor/quick']);
    assert.equal(listing.models.length, ids.length);
    assert.equal((await event()).id, 'Vendor/quick');
    const during = (await (await api('state')).json()).models;
    assert.equal(during.find(m => m.id === 'Vendor/slow').checking, true);
    assert.equal(during.find(m => m.id === 'Vendor/quick').strengths.reasoning.status, 'known');
  } finally { release(); }
  assert.equal((await event()).id, 'Vendor/slow');
  assert.equal((await refreshing).status, 200);
  await reader.cancel();
  // The list must arrive even without the progress stream.
  ids.push('Vendor/slow-second');
  holdProbe = new Promise(resolve => { release = resolve; });
  try {
    const first = await (await api('refresh?catalog', {})).json();
    assert(first.catalogProgress && first.checking);
    assert.equal(first.models.find(m => m.id === 'Vendor/slow-second').checking, true);
    assert.equal(first.models.find(m => m.id === 'Vendor/quick').checking, undefined);
  } finally { release(); }
  const complete = await (await api('state?ready')).json();
  assert(!complete.checking);
  assert.equal(complete.models.find(m => m.id === 'Vendor/slow-second').strengths.reasoning.status, 'known');
  const configured = state.models.find(model => model.name === 'Vendor/new');
  assert.equal(configured.capacity, 64000); assert.equal(configured.limit, 2000000); assert.equal(configured.effective, 1900000);
  assert.deepEqual(configured.strengths.reasoning.levels, ['low', 'high']);
  const measured = state.models.find(model => model.name === 'Vendor/with-known');
  assert.equal(measured.capacity, 1000000); assert.equal(measured.limit, 500000); assert.equal(measured.effective, 475000);
  allowCapacity = true;
  const test = await api('capacity', { id: measured.id, revision: state.settings.revision });
  assert.deepEqual(await test.json(), { capacity: 1000000 });
  const checked = (await (await api('state')).json()).models.find(model => model.id === measured.id);
  assert.equal(checked.capacity, 1000000); assert.equal(checked.limit, 500000);
  const replaced = await (await api('capacity', { id: configured.id, revision: state.settings.revision })).json();
  assert.equal(replaced.capacity, 1000000);
  state = await (await api('state')).json();
  assert.equal(replaced.revision, state.settings.revision);
  assert.equal(readSettings(root).modelCapacities[key], undefined);
  assert.equal((await api('capacity', { id: measured.id, revision: state.settings.revision })).status, 200);
  allowCapacity = false;
  const manual = (await (await api('state')).json()).models.find(model => model.id === configured.id);
  assert.equal(manual.capacity, 1000000); assert.equal(manual.capacitySource, 'context-requests');
  assert.equal(manual.limit, 2000000);
  const previousCatalogs = catalogs;
  state = await (await api('settings', { ...state.settings, providers: [...state.settings.providers,
    { id: 'p_12345678', name: 'Added', baseUrl: base, apiKey: 'another-fixture-key', enabled: true }] })).json();
  assert.equal(state.models.length, ids.length * 2); assert(catalogs > previousCatalogs);
  assert.deepEqual(state.models.find(model => model.name === 'Vendor/manual-only' && model.providerId === 'default').strengths.reasoning.levels, ['medium']);
  assert.deepEqual(state.models.find(model => model.name === 'Vendor/manual-only' && model.providerId === 'p_12345678').strengths.reasoning.levels, ['low', 'high', 'max']);
  console.log(JSON.stringify({ passed: true, checks: ['native levels from metadata and per-model validation', 'aliases excluded', 'global schema enums stay unknown', 'legacy result upgrades once', 'single validation per new model', 'five short effort requests', 'all ten binary search outcomes', 'truncation and rate limits rejected', 'bounded parallel requests', 'GPT exclusion', 'Chat fallback', 'manual capability and context edits', 'automatic source discovery'] }));
} finally {
  await consoleServer?.close(); await pool.close(); await new Promise(resolve => server.close(resolve));
  assert(root.startsWith(path.join(os.tmpdir(), 'chatgpt-model-probe-')));
  fs.rmSync(root, { recursive: true, force: true });
}
