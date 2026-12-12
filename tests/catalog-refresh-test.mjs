import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const fixture = fs.mkdtempSync(path.join(root, 'data/testing/catalog-refresh-'));
const home = path.join(fixture, 'home'), children = [], sockets = new Set(), records = [], checks = [];
for (const sub of ['assets','data/state','data/cache','home']) fs.mkdirSync(path.join(fixture, sub), { recursive: true });
for (const name of ['model-template.json','reasoning-levels.json']) fs.copyFileSync(path.join(root, 'assets', name), path.join(fixture, 'assets', name));
const template = JSON.parse(fs.readFileSync(path.join(root, 'assets/model-template.json'), 'utf8')).models[0];
const nativeInstructions = template.model_messages?.instructions_template || template.base_instructions;
const old = { ...template, slug: 'gpt-6-sol', base_instructions: nativeInstructions, model_messages: null };
const nativeMessages = {
  instructions_template: nativeInstructions,
  persistent_instructions: 'native fixture instructions',
  instructions_variables: { fixture: { original: true } },
  approvals: { fixture: true },
  future_native_field: { preserve: ['all', 'metadata'] },
};
const latest = { ...template, slug: 'gpt-6.1-sol', display_name: 'GPT-6.1-Sol', priority: 0,
  model_messages: nativeMessages, fixture_metadata: { keep: true } };
delete latest.base_instructions;
let currentTemplate = old;
const sol = 'GPT/gpt-6.2-sol';
const gatewayIds = ['Vendor/model', 'GPT/gpt-6.1-sol', 'GPT/gpt-6-sol', sol, 'GPT/gpt-catalog-unknown'];
const solTiers = [
  { id: 'priority', name: 'Fast', description: '2x speed, increased usage' },
  { id: 'ultrafast', name: 'Ultrafast', description: 'The fastest available responses for latency-sensitive work.' },
];
const gatewayRequests = [];
let gatewayMetadata = {};
let extra = [], modelStatus = 200, pauseOld;
const routeFile = path.join(fixture, 'data/state/route-state.json');
const menu = () => JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/models-smr.json'), 'utf8')).models;
const state = version => fs.writeFileSync(routeFile, JSON.stringify({ mode: 'mixed', officialProxy: '', clientVersion: version }));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'inert-catalog-account', account_id: 'fixture-account' } }));
fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ client_version: '0.158.0', fetched_at: '2026-09-28T00:00:00Z', models: [old] }));
const nativeCacheBefore = fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8');
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (['/v1/models', '/secondary/v1/models'].includes(url.pathname)) {
    assert.equal(req.headers.authorization, 'Bearer inert-gateway-key');
    gatewayRequests.push(url.pathname);
    const ids = url.pathname === '/v1/models' ? gatewayIds : ['Vendor/secondary'];
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: ids.map(id => ({ id, ...gatewayMetadata[id] })) })); return;
  }
  assert.equal(url.pathname, '/backend-api/codex/models');
  const version = url.searchParams.get('client_version');
  records.push({ url: req.url, version, authorization: req.headers.authorization, account: req.headers['chatgpt-account-id'], marker: req.headers['x-native-fixture'] });
  if (pauseOld && version === '0.159.0') { pauseOld.started(); await pauseOld.resume; }
  res.setHeader('content-type', 'application/json'); res.setHeader('etag', '"fixture-catalog"');
  if (req.headers['if-none-match'] === '"fixture-catalog"') { res.writeHead(304); res.end(); return; }
  if (modelStatus !== 200) { res.writeHead(modelStatus); res.end(JSON.stringify({ error: { code: 'fixture_unavailable' } })); return; }
  const models = version === '0.158.0' ? [old] : [latest, currentTemplate, ...extra];
  res.end(JSON.stringify({ models, fixture_response_metadata: { original: true, version } }));
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const upstream = 'http://127.0.0.1:' + server.address().port;
const reserve = http.createServer(); await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const port = reserve.address().port; await new Promise(resolve => reserve.close(resolve));
const base = 'http://127.0.0.1:' + port;
fs.writeFileSync(path.join(fixture, 'data/.env'), `BASE_URL=${upstream}/v1\nAPI_KEY=inert-gateway-key\nSHIM_PORT=${port}\nOFFICIAL_BASE=${upstream}/backend-api/codex\n`);
function child(args = []) {
  const processChild = spawn(process.execPath, [path.join(root, 'src/shim.mjs'), ...args], { env: { ...process.env, CODEX_HOME: home, CHATGPT_API_ROOT: fixture }, windowsHide: true, stdio: ['ignore','pipe','pipe'] });
  children.push(processChild); processChild.errorText = ''; processChild.output = '';
  processChild.stderr.on('data', data => processChild.errorText += data);
  processChild.stdout.on('data', data => processChild.output += data);
  return processChild;
}
async function prepare(...args) {
  const prep = child(['--prepare', ...args]);
  assert.equal((await once(prep, 'close'))[0], 0, prep.errorText);
  return JSON.parse(prep.output);
}
try {
  state(''); await prepare();
  assert.equal(records.at(-1).version, '0.158.0');
  checks.push('Windows cold start uses the version in the native model catalog until the client supplies its own');
  state('0.159.0'); await prepare();
  assert.deepEqual(menu().slice(0, 2), [latest, old]);
  assert.equal(records.at(-1).version, '0.159.0');
  assert.equal(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'), nativeCacheBefore);
  checks.push('Installed client version overrides stale native-cache version without editing native cache');
  const modernAlias = menu().find(model => model.slug === 'GPT/gpt-6.1-sol');
  assert.equal(modernAlias.base_instructions, undefined);
  assert.deepEqual(modernAlias.model_messages, latest.model_messages);
  assert.deepEqual(modernAlias.fixture_metadata, latest.fixture_metadata);
  const legacyAlias = menu().find(model => model.slug === 'GPT/gpt-6-sol');
  assert.equal(legacyAlias.base_instructions, old.base_instructions);
  assert.deepEqual(legacyAlias.model_messages, old.model_messages);
  const gatewayMenu = JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/models-gateway.json'))).models;
  assert.deepEqual(gatewayMenu, menu().slice(2));
  assert(menu().every(model => model.base_instructions || model.model_messages?.instructions_template));
  checks.push('Modern GPT aliases retain the complete native instructions object; legacy aliases retain base instructions in both menu files');
  for (const gatewayModel of gatewayMenu) {
    const gpt = gatewayModel.slug.startsWith('GPT/');
    if (gatewayModel.slug === sol) {
      assert.deepEqual(gatewayModel.service_tiers, solTiers);
      assert.deepEqual(gatewayModel.additional_speed_tiers, ['fast', 'ultrafast']);
      assert.equal(gatewayModel.default_service_tier, null);
      continue;
    }
    assert.deepEqual(gatewayModel.service_tiers.map(tier => tier.id), gpt ? ['priority'] : []);
    assert.deepEqual(gatewayModel.additional_speed_tiers, gpt ? ['fast'] : []);
    assert(!gatewayModel.service_tiers.some(tier => /\d(?:\.\d+)?x speed/.test(tier.description)));
    assert.equal(gatewayModel.default_service_tier, null);
  }
  assert.deepEqual(menu().slice(0, 2), [latest, old]);
  checks.push('ID-only GPT gateways expose the native Fast request without invented speed guarantees; non-GPT has no Fast menu and official metadata is unchanged');
  const running = child();
  let ready = false;
  for (let n = 0; n < 80; n++) { try { if ((await fetch(base + '/healthz')).ok) { ready = true; break; } } catch {} await delay(40); }
  assert(ready, running.errorText);
  gatewayMetadata = { 'Vendor/model': { default_service_tier: 'priority',
    service_tiers: [{ id: 'priority', name: 'Upstream Fast', description: 'Original upstream description' }],
    additional_speed_tiers: ['fast'] } };
  await (await fetch(base + '/readyz')).json();
  const advertised = menu().find(model => model.slug === 'Vendor/model');
  assert.deepEqual(advertised.service_tiers, []); assert.deepEqual(advertised.additional_speed_tiers, []); assert.equal(advertised.default_service_tier, null);
  const cachedMetadata = JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/catalog-state.json'))).gatewayModels.find(model => model.id === 'Vendor/model');
  for (const key of Object.keys(gatewayMetadata['Vendor/model'])) assert.deepEqual(cachedMetadata[key], gatewayMetadata['Vendor/model'][key]);
  gatewayMetadata = {};
  await (await fetch(base + '/readyz')).json();
  assert.deepEqual(menu().find(model => model.slug === 'Vendor/model').service_tiers, []);
  checks.push('Raw upstream Fast metadata stays in the cache, but non-GPT never inherits a native Fast control');
  gatewayMetadata = { [sol]: { service_tiers: [solTiers[0]], additional_speed_tiers: ['fast'] },
    'GPT/gpt-6.1-sol': { service_tiers: [], additional_speed_tiers: [] },
    'GPT/gpt-6-sol': { service_tiers: [{ id: 'fast', name: 'Gateway Fast', description: 'Gateway description' }], additional_speed_tiers: ['fast'] } };
  await (await fetch(base + '/readyz')).json();
  assert.deepEqual(menu().find(model => model.slug === 'GPT/gpt-6.1-sol').service_tiers, []);
  assert.deepEqual(menu().find(model => model.slug === 'GPT/gpt-6.1-sol').additional_speed_tiers, []);
  assert.deepEqual(menu().find(model => model.slug === 'GPT/gpt-6-sol').service_tiers, gatewayMetadata['GPT/gpt-6-sol'].service_tiers);
  assert.deepEqual(menu().find(model => model.slug === sol).service_tiers, [solTiers[0]]);
  assert.deepEqual(menu().find(model => model.slug === sol).additional_speed_tiers, ['fast']);
  gatewayMetadata = {};
  await (await fetch(base + '/readyz')).json();
  assert.equal(menu().find(model => model.slug === 'GPT/gpt-6.1-sol').service_tiers[0].id, 'priority');
  checks.push('GPT gateway speed declarations override the fallback, including explicit disablement; removing a declaration restores the request option');
  extra = [{ ...template, slug: 'gpt-catalog-refresh-fixture' }];
  await (await fetch(base + '/readyz')).json();
  assert.deepEqual(menu().slice(0, 3), [latest, old, ...extra]);
  assert.equal(menu().at(-1).slug, 'Vendor/model');
  checks.push('Runtime refresh updates official and merged gateway menu files, retaining full official metadata');
  state(undefined); const priorCount = records.length;
  const noVersion = await (await fetch(base + '/readyz')).json();
  assert.equal(noVersion.official.ready, false); assert.match(noVersion.official.error, /version is unavailable/);
  assert.equal(records.length, priorCount); assert(menu().some(model => model.slug === latest.slug));
  checks.push('Unknown current version retains cached models but never requests a hardcoded or stale version');
  state('0.159.0');
  let oldStarted, releaseOld;
  const waiting = new Promise(resolve => oldStarted = resolve);
  pauseOld = { started: oldStarted, resume: new Promise(resolve => releaseOld = resolve) };
  const periodic = fetch(base + '/readyz').then(response => response.json());
  await waiting;
  const nativeHeaders = { authorization: 'Bearer inert-native-refreshed', 'chatgpt-account-id': 'native-account', 'x-native-fixture': 'preserve-header' };
  const nativeQuery = '/v1/models?client_version=0.160.0&native_capability=preserve-query';
  let nativeData;
  try {
    const nativeResponse = await fetch(base + nativeQuery, { headers: nativeHeaders, signal: AbortSignal.timeout(2000) });
    assert.equal(nativeResponse.status, 200); assert.equal(nativeResponse.headers.get('etag'), '"fixture-catalog"');
    nativeData = await nativeResponse.json();
  } finally { releaseOld(); await periodic; pauseOld = null; }
  assert.deepEqual(nativeData, { models: [latest, old, ...extra], fixture_response_metadata: { original: true, version: '0.160.0' } });
  const forwarded = records.findLast(record => record.version === '0.160.0');
  assert.equal(forwarded.url, '/backend-api/codex/models?client_version=0.160.0&native_capability=preserve-query');
  assert.equal(forwarded.authorization, nativeHeaders.authorization); assert.equal(forwarded.account, 'native-account'); assert.equal(forwarded.marker, 'preserve-header');
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture, 'data/cache/catalog-state.json'))).officialClientVersion, '0.160.0');
  await (await fetch(base + '/readyz')).json(); assert.equal(records.at(-1).version, '0.160.0');
  checks.push('Native model-list responds without waiting for the background refresh; query, auth, body and ETag pass through, and the older refresh cannot overwrite it');
  const unchanged = await fetch(base + nativeQuery, { headers: { ...nativeHeaders, 'if-none-match': '"fixture-catalog"' } });
  assert.equal(unchanged.status, 304); assert.equal(await unchanged.text(), '');
  modelStatus = 503; const unavailable = await fetch(base + nativeQuery, { headers: nativeHeaders });
  assert.equal(unavailable.status, 503); assert.equal((await unavailable.json()).error.code, 'fixture_unavailable'); modelStatus = 200;
  checks.push('Native 304 and server errors are not replaced by a fake cached 200 response');
  const menuFile = path.join(fixture, 'data/cache/models-smr.json');
  const savedMenu = fs.readFileSync(menuFile);
  fs.unlinkSync(menuFile); fs.mkdirSync(menuFile);
  try {
    const cacheFailure = await fetch(base + nativeQuery, { headers: nativeHeaders });
    assert.equal(cacheFailure.status, 200); assert.deepEqual(await cacheFailure.json(), nativeData);
  } finally { fs.rmdirSync(menuFile); fs.writeFileSync(menuFile, savedMenu); }
  checks.push('A local menu write failure cannot turn a successful native model-list response into an error');
  state('0.161.0'); await (await fetch(base + '/readyz')).json(); assert.equal(records.at(-1).version, '0.161.0');
  checks.push('A subsequent installed-client version update supersedes a previously observed request version');
  currentTemplate = { ...old, model_messages: nativeMessages };
  delete currentTemplate.base_instructions;
  await (await fetch(base + '/readyz')).json();
  assert.deepEqual(menu().slice(0, 3), [latest, currentTemplate, ...extra]);
  for (const id of ['GPT/gpt-6-sol', 'GPT/gpt-catalog-unknown']) {
    const alias = menu().find(model => model.slug === id);
    assert.equal(alias.base_instructions, undefined);
    assert.deepEqual(alias.model_messages, nativeMessages);
  }
  const nonGpt = menu().find(model => model.slug === 'Vendor/model');
  assert.equal(nonGpt.base_instructions, undefined);
  assert.deepEqual(nonGpt.model_messages, nativeMessages);
  assert.equal(nonGpt.tool_mode, 'code_mode_only');
  assert(menu().every(model => model.base_instructions || model.model_messages?.instructions_template));
  checks.push('Non-GPT and unmatched GPT models preserve every updated native instruction field, including future fields and variables');
  const settings = path.join(fixture, 'data/providers.json');
  const profile = { baseUrl: upstream + '/v1', apiKey: 'inert-gateway-key', enabled: true };
  fs.writeFileSync(settings, JSON.stringify({ version: 1, providers: [
    { ...profile, id: 'default', name: 'Primary' },
    { ...profile, id: 'p_secondary', name: 'Secondary', baseUrl: upstream + '/secondary/v1' },
  ] }));
  await prepare();
  const complete = menu().map(model => model.slug);
  assert(complete.includes('@p_secondary/Vendor/secondary'));
  const gatewayCallsBefore = gatewayRequests.length, officialCallsBefore = records.length;
  assert.equal((await prepare('--cached')).refreshOnStart, true);
  assert.equal(gatewayRequests.length, gatewayCallsBefore);
  assert.equal(records.length, officialCallsBefore);
  assert.deepEqual(menu().map(model => model.slug), complete);
  checks.push('A complete fresh menu is ready for the first client read without any network wait');
  const changed = JSON.parse(fs.readFileSync(settings, 'utf8'));
  changed.providers[1].name = 'Renamed source';
  fs.writeFileSync(settings, JSON.stringify(changed));
  const local = await prepare('--cached', '--launcher');
  assert.equal(local.refreshOnStart, true);
  assert.deepEqual(local.modelIds, complete);
  assert.equal(gatewayRequests.length, gatewayCallsBefore);
  assert.equal(records.length, officialCallsBefore);
  assert.match(menu().find(item => item.slug === '@p_secondary/Vendor/secondary').display_name, /Renamed source/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(fixture,'data/cache/catalog-state.json'))).configurationId, local.configurationId);
  checks.push('Local settings changes rebuild the menu from matching credentials without network requests');
  const sourcesFile = path.join(fixture, 'data/cache/gateway-sources.json');
  const cachedSources = JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));
  cachedSources.sources.find(source => source.id === 'p_secondary').checkedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
  fs.writeFileSync(sourcesFile, JSON.stringify(cachedSources));
  assert.equal((await prepare('--cached')).refreshOnStart, false, 'A cache missing an enabled source is not ready');
  assert(gatewayRequests.slice(gatewayCallsBefore).includes('/secondary/v1/models'));
  assert.deepEqual(menu().map(model => model.slug), complete);
  checks.push('A missing or expired enabled source is discovered before the first menu read');
  const mismatched = JSON.parse(fs.readFileSync(sourcesFile, 'utf8'));
  mismatched.sources.find(source => source.id === 'p_secondary').fingerprint = 'old-url-or-key';
  fs.writeFileSync(sourcesFile, JSON.stringify(mismatched));
  assert.equal((await prepare('--cached')).refreshOnStart, false);
  assert.deepEqual(menu().map(model => model.slug), complete);
  checks.push('A mismatched URL or key never reuses a cached source');
  fs.unlinkSync(settings);

  fs.unlinkSync(path.join(home, 'auth.json'));
  fs.unlinkSync(path.join(home, 'models_cache.json'));
  fs.writeFileSync(routeFile, JSON.stringify({ mode: 'gateway', officialProxy: '', clientVersion: '0.162.0' }));
  const officialCalls = records.length; await prepare();
  assert.equal(records.length, officialCalls);
  assert.deepEqual(new Set(menu().map(model => model.slug)), new Set(gatewayIds));
  assert(menu().filter(model => model.slug.startsWith('GPT/')).every(model => model.service_tiers[0]?.id === 'priority' && model.additional_speed_tiers.includes('fast') && model.default_service_tier === null));
  assert.deepEqual(menu().find(model => model.slug === sol).service_tiers, solTiers);
  assert.deepEqual(menu().find(model => model.slug === sol).additional_speed_tiers, ['fast', 'ultrafast']);
  assert.deepEqual(menu().find(model => model.slug === 'Vendor/model').service_tiers, []);
  assert.equal(fs.existsSync(path.join(home, 'auth.json')), false);
  assert(menu().every(model => JSON.stringify(model.model_messages) === JSON.stringify(template.model_messages)));
  assert(menu().every(model => model.base_instructions === template.base_instructions));
  checks.push('Fresh API-only catalogs retain the complete bundled native template without official login or extra instructions');
  checks.push('API-only GPT Fast works without official credentials or official model requests; other models still require upstream speed metadata');
  fs.writeFileSync(path.join(home, 'models_cache.json'), JSON.stringify({ client_version: '0.177.0', fetched_at: '2026-12-01T00:00:00Z', models: [old] }));
  fs.writeFileSync(routeFile, JSON.stringify({ mode: 'gateway', entryMode: 'apionly', officialProxy: '', clientVersion: '' }));
  assert.equal((await prepare('--cached')).clientVersion, null);
  fs.writeFileSync(routeFile, JSON.stringify({ mode: 'mixed', officialProxy: '', clientVersion: '' }));
  assert.equal((await prepare('--cached')).clientVersion, '0.177.0');
  checks.push('API-only entries report no native client version; the official channel falls back to the native catalog version');
  const report = { passed: true, checks };
  fs.writeFileSync(path.join(root, 'data/diagnostics/catalog-refresh-result.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally {
  for (const p of children) if (p.exitCode === null) p.kill();
  for (const socket of sockets) socket.destroy(); server.close(); server.closeAllConnections?.();
}
