import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { startConsole } from '../src/console.mjs';
import { readSettings, saveSettings, publicSettings, overrideKey } from '../src/settings.mjs';
import { listenBrowserLoopback } from '../src/transport.mjs';

{
  const server = new EventEmitter(), assigned = [10080, 18150];
  let chosen, closed = 0;
  server.listen = (port, host) => {
    assert.equal(port, 0); assert.equal(host, '127.0.0.1');
    chosen = assigned.shift(); server.emit('listening');
  };
  server.address = () => ({ port: chosen });
  server.close = callback => { closed++; callback(); };
  assert.equal(await listenBrowserLoopback(server), 18150);
  assert.equal(closed, 1);
}

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
fs.mkdirSync(path.join(root, 'data/testing'), { recursive: true });
const fixture = fs.mkdtempSync(path.join(root, 'data/testing/console-sources-'));
for (const dir of ['assets', 'data/state', 'home']) fs.mkdirSync(path.join(fixture, dir), { recursive: true });
fs.cpSync(path.join(root, 'assets/console'), path.join(fixture, 'assets/console'), { recursive: true });
for (const name of ['model-template.json', 'reasoning-levels.json', 'model-contexts.json']) fs.copyFileSync(path.join(root, 'assets', name), path.join(fixture, 'assets', name));
fs.writeFileSync(path.join(fixture, 'package.json'), JSON.stringify({ version: '3.1.5' }));
const sockets = new Set(), children = [], clients = [], records = [], checks = [];
let modelRequests = 0, serial = 0, sourceBDown = false, holdModels;
const keys = { a: 'private-fixture-A-never-render', b: 'private-fixture-B-never-render' };
const models = ['GPT/gpt-6.1-sol', '词元计划/glm-5.3-flash', 'qwen-image'];
const peer = http.createServer(async (req, res) => {
  const source = req.url.split('/')[1], base = '/' + source + '/v1';
  if (req.headers.authorization !== 'Bearer ' + keys[source]) { res.writeHead(401); res.end('wrong source key'); return; }
  if (req.url === base + '/models') {
    modelRequests++;
    if (source === 'a' && holdModels) { holdModels(res); return; }
    if (source === 'b' && sourceBDown) { res.writeHead(503); res.end('{}'); return; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: models.map(id => ({ id, context_window: source === 'a' ? 128000 : 512000,
      ...(id === 'qwen-image' ? { supported_complexity_levels: source === 'a' ? ['low', 'high'] : ['low', 'medium'], supported_quality_levels: ['auto', 'low', 'high'] }
        : id === models[0] ? { supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] } : {}) })) })); return;
  }
  if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
  const chunks = []; for await (const chunk of req) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks));
  records.push({ source, url: req.url, body });
  if (req.url.includes('/images/')) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ created: 1, data: [{ b64_json: 'aW5lcnQ=' }] })); return; }
  const model = body.model; assert(models.includes(model), 'The public source alias leaked to the upstream');
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  if (req.url.endsWith('/chat/completions')) {
    const event = { id: 'chat_source_' + (++serial), model, created: 1 };
    res.write('data: ' + JSON.stringify({ ...event, choices: [{ index: 0, delta: { content: 'SOURCE_' + source, reasoning_content: 'reasoning from source ' + source } }] }) + '\n\n');
    res.end('data: ' + JSON.stringify({ ...event, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: [DONE]\n\n'); return;
  }
  const response = { id: 'resp_source_' + (++serial), object: 'response', model, status: 'completed', output: [] };
  res.end('data: ' + JSON.stringify({ type: 'response.created', response: { ...response, status: 'in_progress' } }) + '\n\ndata: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n');
});
peer.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.on('close', () => sockets.delete(socket)); });
await new Promise(resolve => peer.listen(0, '127.0.0.1', resolve));
const upstream = 'http://127.0.0.1:' + peer.address().port;
const reserve = http.createServer(); const port = await listenBrowserLoopback(reserve); await new Promise(resolve => reserve.close(resolve));
fs.writeFileSync(path.join(fixture, 'data/.env'), 'BASE_URL=' + upstream + '/a/v1\nAPI_KEY=' + keys.a + '\nSHIM_PORT=' + port + '\nIMAGE_MODEL=legacy-image-alias\nGATEWAY_TRANSPORT=vpn # existing OS route\n');
fs.writeFileSync(path.join(fixture, 'data/state/route-state.json'), JSON.stringify({ entryMode: 'apionly', mode: 'gateway' }));
const initial = readSettings(fixture), key = overrideKey('p_bbbbbbbb', models[0]);
assert.deepEqual(initial.defaultImageModel, { providerId: 'default', modelId: 'legacy-image-alias' });
saveSettings(fixture, { ...publicSettings(initial), defaultImageModel: null, contextLimit: 100000, contextOverrides: { [key]: 64000 }, providers: [
  { ...initial.providers[0], apiKey: '', imageModel: '' }, { id: 'p_bbbbbbbb', name: 'Source B', baseUrl: upstream + '/b/v1', apiKey: keys.b, enabled: true },
] });
assert.equal(readSettings(fixture).providers[0].apiKey, keys.a);
process.env.CODEX_HOME = path.join(fixture, 'home');
const env = { ...process.env, CHATGPT_API_ROOT: fixture };
function run(args) {
  const child = spawn(process.execPath, [path.join(root, 'src/shim.mjs'), ...args], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); children.push(child);
  let output = ''; child.stdout.on('data', value => { output += value; }); child.stderr.on('data', value => { output += value; });
  return { child, output: () => output };
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(read) { for (let n = 0; n < 100; n++) { const value = await read(); if (value) return value; await delay(25); } throw new Error('Fixture did not become ready'); }
async function wsTurn(model) {
  const socket = new WebSocket('ws://127.0.0.1:' + port + '/v1/responses'); clients.push(socket); socket.on('error', () => {});
  await once(socket, 'open');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fixture WS timed out')), 5000);
    socket.on('message', raw => { const event = JSON.parse(raw); if (event.type === 'error' || event.type === 'response.completed') { clearTimeout(timer); socket.close(); event.type === 'error' ? reject(new Error(JSON.stringify(event))) : resolve(event); } });
    socket.send(JSON.stringify({ type: 'response.create', model, input: [{ role: 'user', content: 'Original input' }] }));
  });
}
let consoleServer;
try {
  const prepare = run(['--prepare']); assert.equal((await once(prepare.child, 'exit'))[0], 0, prepare.output());
  const catalog = JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/models-gateway.json'))).models;
  assert.equal(catalog.length, 4); assert(catalog.some(model => model.slug === models[0]));
  const alias = '@p_bbbbbbbb/' + models[0], chatAlias = '@p_bbbbbbbb/' + models[1];
  const entry = catalog.find(model => model.slug === alias); assert(entry.display_name.includes('Source B')); assert.equal(entry.context_window, 64000);
  assert.equal(catalog.find(model => model.slug === models[0]).context_window, 500000);
  checks.push('Sources with duplicate model names keep independent stable identities and independent context settings');
  const router = run([]); await until(() => fetch('http://127.0.0.1:' + port + '/healthz').then(response => response.ok).catch(() => false));
  assert.equal((await wsTurn(alias)).response.model, alias); assert.equal(records.at(-1).source, 'b'); assert.equal(records.at(-1).body.model, models[0]);
  await wsTurn(models[0]); assert.equal(records.at(-1).source, 'a');
  assert.equal((await wsTurn(chatAlias)).response.model, chatAlias); assert(records.at(-1).url.endsWith('/b/v1/chat/completions'));
  const response = await fetch('http://127.0.0.1:' + port + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: alias, input: [], stream: true }) });
  assert((await response.text()).includes(alias)); assert.equal(records.at(-1).source, 'b');
  const image = await fetch('http://127.0.0.1:' + port + '/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model: '@p_bbbbbbbb/qwen-image', prompt: 'Fixture image' }) });
  assert.equal(image.status, 200); assert.equal(records.at(-1).source, 'b'); assert.equal(records.at(-1).body.model, 'qwen-image');
  const automaticImage = await fetch('http://127.0.0.1:' + port + '/v1/images/generations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Fixture automatic image' }) });
  assert.equal(automaticImage.status, 200, 'Clearing the image selection must not reuse a legacy .env model');
  assert.equal(records.at(-1).source, 'a'); assert.equal(records.at(-1).body.model, 'qwen-image');
  checks.push('HTTP, WS, Chat conversion and images route to the selected URL/key and restore the upstream model name');
  const shared = new WebSocket('ws://127.0.0.1:' + port + '/v1/responses'); clients.push(shared); shared.on('error', () => {});
  await once(shared, 'open');
  const sharedTurn = payload => new Promise((resolve, reject) => {
    const timer = setTimeout(() => { shared.off('message', receive); reject(new Error('Cross-source continuation timed out')); }, 5000);
    function receive(raw) {
      const event = JSON.parse(raw);
      if (event.type !== 'error' && event.type !== 'response.completed') return;
      clearTimeout(timer); shared.off('message', receive);
      event.type === 'error' ? reject(new Error(JSON.stringify(event))) : resolve(event.response);
    }
    shared.on('message', receive); shared.send(JSON.stringify({ type: 'response.create', ...payload }));
  });
  const first = await sharedTurn({ model: models[0], input: [{ role: 'user', content: 'Original source history' }] });
  const second = await sharedTurn({ model: alias, previous_response_id: first.id, input: [{ role: 'user', content: 'Second source continuation' }] });
  assert.equal(second.model, alias); assert.equal(records.at(-1).source, 'b'); assert.equal(records.at(-1).body.previous_response_id, undefined);
  assert(JSON.stringify(records.at(-1).body.input).includes('Original source history'));
  const third = await sharedTurn({ model: chatAlias, previous_response_id: second.id, input: [{ role: 'user', content: 'Chat route continuation' }] });
  assert.equal(third.model, chatAlias); assert.equal(records.at(-1).source, 'b'); assert(records.at(-1).url.endsWith('/chat/completions'));
  for (const content of ['Original source history', 'Second source continuation', 'Chat route continuation']) assert(JSON.stringify(records.at(-1).body.messages).includes(content));
  const thoughtFromB = await sharedTurn({ model: chatAlias, input: [{ role: 'user', content: 'Start a Chat history' }] });
  await sharedTurn({ model: chatAlias, previous_response_id: thoughtFromB.id, input: [{ role: 'user', content: 'Continue on source B' }] });
  assert(records.at(-1).body.messages.some(message => message.reasoning_content === 'reasoning from source b'));
  await sharedTurn({ model: models[1], previous_response_id: thoughtFromB.id, input: [{ role: 'user', content: 'Continue on source A' }] });
  assert(records.at(-1).body.messages.some(message => message.reasoning_content === 'reasoning from source b'));
  assert(!JSON.stringify(records.at(-1).body).includes(thoughtFromB.output.find(item => item.type === 'reasoning').id), 'The source-specific reasoning identity reached another API');
  assert(!records.at(-1).body.messages.some(message => String(message.content).includes('reasoning from source b')), 'Readable reasoning became ordinary assistant text');
  assert(JSON.stringify(records.at(-1).body.messages).includes('reasoning from source b'));
  shared.close();
  checks.push('A single WebSocket preserves original history across same-name API sources and Responses-to-Chat switching without foreign response IDs');
  checks.push('Source-specific reasoning identities stay isolated; readable summaries retain their reasoning channel across APIs with the same model ID');
  const before = modelRequests; await delay(100); await fetch('http://127.0.0.1:' + port + '/healthz'); assert.equal(modelRequests, before);
  checks.push('Health reads and runtime idle time never trigger periodic model discovery');
  consoleServer = await startConsole({ root: fixture, open: false });
  const consoleUrl = new URL(consoleServer.url), token = consoleUrl.hash.slice(1); consoleUrl.hash = '';
  const request = (route, body, extra = {}) => fetch(new URL('/api/' + route, consoleUrl), { method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  assert.equal((await fetch(new URL('/api/state', consoleUrl))).status, 401);
  assert.equal((await request('state', undefined, { origin: 'https://untrusted.invalid' })).status, 403);
  let state = await (await request('state')).json();
  assert(!JSON.stringify(state).includes(keys.a)); assert(!JSON.stringify(state).includes(keys.b));
  assert.equal(state.models.length, 6); assert(state.models.find(model => model.id === alias).effective === 60800);
  assert.equal(state.models.find(model => model.name === 'qwen-image').image.generation, true);
  assert.equal(state.models.find(model => model.name === 'qwen-image').image.editing, true);
  assert.equal(state.models.find(model => model.name === models[0]).image.known, false);
  assert.deepEqual(state.models.find(model => model.name === models[0]).strengths.reasoning.levels, ['low', 'high']);
  assert.equal(state.models.find(model => model.name === models[1]).strengths.reasoning.status, 'unknown');
  assert(state.models.every(model => !Object.hasOwn(model, 'fastAvailable')));
  assert(!Object.hasOwn(state.settings, 'fastModels'));
  assert.equal(state.settings.defaultImageModel, null);
  assert.deepEqual(state.automaticImageModels, ['qwen-image', '@p_bbbbbbbb/qwen-image']);
  const automaticNativeImage = await fetch('http://127.0.0.1:' + port + '/v1/images/generations', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-codex-image-turn-id': 'first-use-automatic-image' },
    body: JSON.stringify({ model: 'gpt-image-2', prompt: 'First-use image without opening image settings', complexity: 'max', quality: 'auto' }),
  });
  assert.equal(automaticNativeImage.status, 200); assert.equal(records.at(-1).source, 'a');
  assert.equal(records.at(-1).body.model, state.automaticImageModels[0]);
  assert.equal(records.at(-1).body.complexity, 'high'); assert.equal(records.at(-1).body.quality, 'high');
  checks.push('First-use native image generation needs no manual default; the console displays the same automatic model and independent source candidates');
  const revealBody = { providerId: 'p_bbbbbbbb', revision: state.settings.revision };
  assert.equal((await fetch(new URL('/api/keys/reveal', consoleUrl), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revealBody) })).status, 401);
  assert.equal((await request('keys/reveal', revealBody, { origin: 'https://untrusted.invalid' })).status, 403);
  assert.equal((await request('keys/reveal', { ...revealBody, providerId: 'p_missing' })).status, 404);
  assert.equal((await request('keys/reveal', { ...revealBody, revision: 'stale' })).status, 409);
  const settingsBeforeReveal = fs.readFileSync(path.join(fixture, 'data/providers.json'));
  const revealed = await request('keys/reveal', revealBody);
  assert.equal(revealed.status, 200); assert.equal(revealed.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await revealed.json(), { apiKey: keys.b });
  assert.deepEqual(fs.readFileSync(path.join(fixture, 'data/providers.json')), settingsBeforeReveal);
  const afterReveal = await (await request('state')).json();
  assert(!JSON.stringify(afterReveal).includes(keys.a)); assert(!JSON.stringify(afterReveal).includes(keys.b));
  checks.push('Saved keys are revealed one source at a time only after authenticated same-origin requests; ordinary state stays redacted and revealing never writes settings');
  const reuse = await startConsole({ root: fixture, open: false }); assert(reuse.reused);
  const settings = { ...state.settings, contextLimit: 90000 }; settings.providers[1].name = 'Renamed source';
  const saved = await request('settings', settings); assert.equal(saved.status, 200); assert.equal(readSettings(fixture).providers[1].apiKey, keys.b);
  assert.equal((await request('keys/reveal', revealBody)).status, 409, 'An outdated console must not reveal a changed source without refreshing');
  assert.equal((await request('settings', settings)).status, 409);
  if (process.platform !== 'win32') {
    const envFile = path.join(fixture, 'data/.env');
    fs.writeFileSync(envFile, fs.readFileSync(envFile, 'utf8').replace('GATEWAY_TRANSPORT=vpn # existing OS route', 'GATEWAY_TRANSPORT=SSH'));
  }
  state = await (await request('refresh', {})).json(); assert.equal(state.models.length, 6);
  assert.equal(state.sources.find(source => source.id === 'default').ready, true, 'Console refresh must use the platform launcher route, not just a cached catalog');
  assert.equal(state.settings.providers[1].name, 'Renamed source');
  const preferredBeforeImage = state.settings.preferredProviderId;
  const defaultImage = { providerId: 'p_bbbbbbbb', modelId: 'qwen-image' };
  const strengthKey = overrideKey('p_bbbbbbbb', 'qwen-image');
  const chatStrengthKey = overrideKey('p_bbbbbbbb', models[1]);
  assert.equal(state.settings.customImageTool, false);
  state = await (await request('settings', { ...state.settings, defaultImageModel: defaultImage, imageRouting: 'custom', customImageTool: true,
    imageStrengths: { [strengthKey]: { complexity: 'low', quality: 'low' } },
    strengthOverrides: { [chatStrengthKey]: { reasoning: ['low', 'high'] } },
    fastModels: { [overrideKey('p_bbbbbbbb', models[0])]: true } })).json();
  assert.deepEqual(readSettings(fixture).imageStrengths[strengthKey], { complexity: 'low', quality: 'low' });
  assert.deepEqual(state.settings.defaultImageModel, defaultImage);
  assert.equal(readSettings(fixture).customImageTool, true);
  assert.equal(state.automaticImageModels[0], 'qwen-image', 'Manual selection must preserve the automatic fallback independently');
  assert.equal(state.settings.preferredProviderId, preferredBeforeImage);
  assert.equal(readSettings(fixture).providers[0].apiKey, keys.a); assert.equal(readSettings(fixture).providers[1].apiKey, keys.b);
  await fetch('http://127.0.0.1:' + port + '/readyz');
  const updatedMenu = JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/models-gateway.json'))).models;
  assert.deepEqual(updatedMenu.find(model => model.slug === chatAlias).supported_reasoning_levels.map(item => item.effort), ['low', 'high']);
  assert.deepEqual(updatedMenu.find(model => model.slug === models[1]).supported_reasoning_levels, []);
  const fastRequest = (model, tier) => fetch('http://127.0.0.1:' + port + '/v1/responses', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: [], ...(tier == null ? {} : { service_tier: tier }) }) });
  let speedResponse = await fastRequest(alias, 'default'); await speedResponse.text();
  assert.equal(records.at(-1).body.service_tier, 'default', 'Obsolete console settings must not override the native speed choice');
  speedResponse = await fastRequest(alias, 'priority'); await speedResponse.text(); assert.equal(records.at(-1).body.service_tier, 'priority');
  speedResponse = await fastRequest(models[0]); await speedResponse.text(); assert.equal(records.at(-1).body.service_tier, undefined, 'A same-name model at another source inherited Fast');
  speedResponse = await fastRequest(alias, 'flex'); await speedResponse.text(); assert.equal(records.at(-1).body.service_tier, 'flex');
  await wsTurn(alias); assert.equal(records.at(-1).body.service_tier, undefined, 'WebSocket requests inherited an obsolete console preference');
  await wsTurn(chatAlias); assert.equal(records.at(-1).body.service_tier, undefined, 'Non-GPT model inherited Fast');
  checks.push('Native speed choices are preserved; obsolete console Fast settings never override default or omitted tiers');
  const imageRequest = (model, native = false) => fetch('http://127.0.0.1:' + port + '/v1/images/generations', {
    method: 'POST', headers: { 'content-type': 'application/json', ...(native ? { 'x-codex-image-turn-id': 'fixture-native-image' } : {}) },
    body: JSON.stringify({ ...(model ? { model } : {}), prompt: 'Unchanged fixture image prompt' }),
  });
  assert.equal((await imageRequest()).status, 200); assert.equal(records.at(-1).source, 'b'); assert.equal(records.at(-1).body.model, 'qwen-image');
  const toolRequest = await fetch('http://127.0.0.1:' + port + '/v1/images/generations', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-chatgpt-api-image-tool': '1' },
    body: JSON.stringify({ prompt: 'one image', n: 1 }),
  });
  assert.equal(toolRequest.status, 200); await toolRequest.text();
  assert.equal(records.at(-1).source, 'b');
  assert.deepEqual(records.at(-1).body, { model: 'qwen-image', prompt: 'one image', n: 1, quality: 'low', complexity: 'low' });
  assert.equal((await imageRequest('gpt-image-2', true)).status, 200); assert.equal(records.at(-1).source, 'b');
  assert.equal(records.at(-1).body.complexity, 'low'); assert.equal(records.at(-1).body.quality, 'low');
  assert.equal((await imageRequest('qwen-image')).status, 200); assert.equal(records.at(-1).source, 'a');
  assert.equal(records.at(-1).body.complexity, 'high', 'Other source must not inherit the same-name model selection');
  assert.equal(records.at(-1).body.prompt, 'Unchanged fixture image prompt');
  await wsTurn(models[0]); assert.equal(records.at(-1).source, 'a');
  state = await (await request('settings', { ...state.settings, defaultImageModel: null, imageRouting: 'official' })).json();
  assert.equal(state.settings.customImageTool, false);
  assert.equal(state.settings.defaultImageModel, null);
  assert.equal((await request('settings', { ...state.settings, defaultImageModel: { providerId: 'p_missing', modelId: 'qwen-image' } })).status, 400);
  await fetch('http://127.0.0.1:' + port + '/readyz');
  assert.equal((await imageRequest()).status, 200); assert.equal(records.at(-1).source, 'a');
  checks.push('An independent default image model persists across API sources, leaves chat/key preference unchanged, yields to explicit image IDs and clears back to automatic selection');
  checks.push('Console authentication, origin checks, key redaction, blank-key preservation and concurrent edit protection');
  const page = await (await fetch(consoleUrl)).text(); assert(page.includes('API 来源')); assert(!page.includes(keys.a));
  assert(page.includes('自定义 + 生图工具'));
  const script = await fetch(new URL('/console.js', consoleUrl)); assert(script.ok); assert(script.headers.get('content-security-policy').includes("frame-ancestors 'none'"));
  sourceBDown = true; await request('refresh', {});
  state = await (await request('state')).json(); assert(state.sources.find(source => source.id === 'p_bbbbbbbb').cached); assert.equal(state.models.length, 6);
  checks.push('One unavailable source retains its own matching fresh cache without blocking other APIs');
  const settingsFile = path.join(fixture, 'data/providers.json');
  const configuredSources = fs.readFileSync(settingsFile);
  fs.unlinkSync(settingsFile);
  const legacyState = await (await request('state')).json();
  fs.writeFileSync(path.join(fixture, 'data/.env'), 'BASE_URL=' + upstream + '/b/v1\nAPI_KEY=' + keys.b + '\nSHIM_PORT=' + port + '\n');
  const changedLegacy = await (await request('state')).json();
  assert.equal(changedLegacy.settings.providers[0].baseUrl, upstream + '/b/v1');
  assert.equal((await request('settings', legacyState.settings)).status, 409, 'A legacy settings update must invalidate an older console draft');
  fs.writeFileSync(settingsFile, configuredSources);
  checks.push('A reused console rereads changed legacy settings and rejects drafts from before that change');
  await consoleServer.close(); consoleServer = null;
  consoleServer = await startConsole({ root: fixture, open: true, opener: () => {} });
  const closeEvent = once(consoleServer.server, 'close');
  const consoleState = path.join(fixture, 'data/state/console.json');
  const authorization = 'Bearer ' + new URL(consoleServer.url).hash.slice(1);
  async function openView() {
    const controller = new AbortController();
    const connection = await fetch(new URL('/api/lifetime', consoleServer.url), { signal: controller.signal, headers: { authorization: 'Bearer ' + new URL(consoleServer.url).hash.slice(1) } });
    assert.equal(connection.status, 200);
    await connection.body.getReader().read();
    return controller;
  }
  const firstView = await openView(), lastView = await openView();
  firstView.abort();
  await delay(1700);
  assert(consoleServer.server.listening, 'Closing one page stopped another');
  const modelCache = path.join(fixture, 'data/cache/gateway-sources.json');
  const savedCatalog = fs.readFileSync(modelCache);
  const requested = new Promise(resolve => { holdModels = res => resolve({ closed: once(res, 'close') }); });
  const refreshing = fetch(new URL('/api/refresh', consoleServer.url), { method: 'POST', headers: { authorization } });
  const interrupted = assert.rejects(refreshing);
  const sourceRequest = await requested;
  lastView.abort();
  await closeEvent;
  await interrupted; await sourceRequest.closed;
  assert(!fs.existsSync(consoleState));
  assert.deepEqual(fs.readFileSync(modelCache), savedCatalog, 'Closing the console replaced its previously completed catalog');
  consoleServer = await startConsole({ root: fixture, open: true, opener: () => {} });
  const manualClose = once(consoleServer.server, 'close');
  await openView();
  const closeResponse = await fetch(new URL('/api/close', consoleServer.url), { method: 'POST',
    headers: { authorization: 'Bearer ' + new URL(consoleServer.url).hash.slice(1) } });
  assert.deepEqual(await closeResponse.json(), { closed: true });
  await manualClose;
  consoleServer = null;
  await assert.rejects(startConsole({ root: fixture, opener: () => { throw new Error('fixture browser unavailable'); } }), /fixture browser unavailable/);
  assert(!fs.existsSync(consoleState));
  checks.push('Last-tab exit and the close button release the server, active refresh, and state file; another tab keeps it open');
  const report = { passed: true, checks }; console.log(JSON.stringify(report, null, 2));
  fs.mkdirSync(path.join(root, 'data/diagnostics/console315'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data/diagnostics/console315/console-sources-results.json'), JSON.stringify(report, null, 2));
} finally {
  if (consoleServer) await consoleServer.close();
  for (const client of clients) client.terminate(); for (const child of children) if (child.exitCode === null) child.kill();
  for (const socket of sockets) socket.destroy(); peer.close();
}
