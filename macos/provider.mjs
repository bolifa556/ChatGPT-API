import fs from 'node:fs';
import { once } from 'node:events';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { processIdentity, sameProcess, alive, runningClients, requireClosedClient, clientExecutable, nativeCli, officialProxy, startNativeClient } from './platform.mjs';
import { hasChatGPTLogin, nativeVersion } from './native.mjs';
import { repairThreadProviders, restoreThreadProviders } from '../src/repair-thread-providers.mjs';
import { overlayDesktopState, recoverCurrentDesktopState, restoreDesktopState } from '../src/desktop-state.mjs';
import { registerRecovery, recordRecoveryClient, unregisterRecovery, recoverPending } from '../src/recovery.mjs';
import { prepareWithRecovery, updateEnv, restoreRootLine } from '../src/gateway-recovery.mjs';
import { syncLegacySettings, userApiSettings, initializeDeferredSettings, requireApiConfiguration, atomicPrivate, normalizeBaseUrl, imageToolConfig } from '../src/settings.mjs';
import { getRoot, setRoot, getTable, setTable } from '../src/toml-edit.mjs';
export { getRoot, setRoot, getTable, setTable } from '../src/toml-edit.mjs';
export { requireClosedClient } from './platform.mjs';
export { processIdentity, alive, runningClients } from './platform.mjs';
export { restoreThreadProviders } from '../src/repair-thread-providers.mjs';

const run = promisify(execFile), delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export const providerId = 'chatgpt_api_launcher';
export const rootKeys = ['openai_base_url', 'model_provider', 'model_catalog_json', 'model', 'model_reasoning_effort', 'model_context_window', 'model_auto_compact_token_limit', 'cli_auth_credentials_store', 'forced_login_method'];
export const entryModes = ['official', 'api', 'apionly'];
export function context(root = process.env.CHATGPT_API_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return { root, home, data: path.join(root, 'data'), config: path.join(home, 'config.toml'), node: path.join(root, 'runtime/node') };
}
export function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
export function atomic(file, value, mode = 0o600) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('Refusing to replace a symbolic link: ' + file);
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, text, { mode }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch {} }
}
export function readSettings(ctx) {
  let text = ''; try { text = fs.readFileSync(path.join(ctx.data, '.env'), 'utf8'); } catch {}
  return Object.fromEntries(text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#') && line.includes('='))
    .map(line => { const at = line.indexOf('='); return [line.slice(0, at).trim(), line.slice(at + 1).trim()]; }));
}
export function userSettings(ctx) { return userApiSettings(ctx.root, readSettings(ctx)); }
export function settingsChecked(settings) {
  let base; try { base = normalizeBaseUrl(settings.BASE_URL || ''); }
  catch (error) { throw Object.assign(error, { code: 'gateway_unavailable' }); }
  const key = (settings.API_KEY || '').trim();
  if (!key || /[\r\n]/.test(key)) throw new Error('API Key is missing or invalid. Run chatgpt-apionly configure.');
  const port = Number(settings.SHIM_PORT || 8102);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Local port must be between 1024 and 65535.');
  return { BASE_URL: base, API_KEY: key, SHIM_PORT: port };
}
function statePath(ctx, name) { return path.join(ctx.data, 'state', name + '.json'); }
async function locked(ctx, action, name = 'provider-lock') {
  const file = statePath(ctx, name), owner = processIdentity(process.pid);
  if (!owner) throw new Error('Cannot identify this provider process.');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const until = Date.now() + 20000;
  while (true) {
    try { const fd = fs.openSync(file, 'wx', 0o600); try { fs.writeFileSync(fd, JSON.stringify(owner)); } finally { fs.closeSync(fd); } break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const previous = readJson(file);
      let oldEmptyFile = false;
      if (!previous) {
        try { oldEmptyFile = Date.now() - fs.statSync(file).mtimeMs > 15000; }
        catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      }
      if ((previous && !alive(previous)) || oldEmptyFile) { try { fs.unlinkSync(file); } catch {} continue; }
      if (Date.now() > until) throw new Error('Another provider operation is still running.');
      await delay(100);
    }
  }
  try { return await action(); }
  finally { const current = readJson(file); if (current?.pid === owner.pid && current.start === owner.start) fs.unlinkSync(file); }
}
export const withLaunchLock = (ctx, action) => locked(ctx, action, 'launch-lock');
function buildId(ctx) {
  const hash = crypto.createHash('sha256');
  for (const file of ['shim.mjs','history-compat.mjs','non-gpt-compat.mjs','sse.mjs','chat-compat.mjs','image-compat.mjs','responses-images.mjs','native-web-search.mjs','search-compat.mjs','model-context.mjs','model-strength.mjs','transport.mjs','response-state.mjs','diagnostics.mjs','settings.mjs','gateway-sources.mjs']) hash.update(fs.readFileSync(path.join(ctx.root, 'src', file)));
  for (const name of ['model-contexts.json', 'model-template.json']) {
    if (fs.existsSync(path.join(ctx.root, 'assets', name))) hash.update(fs.readFileSync(path.join(ctx.root, 'assets', name)));
  }
  return hash.digest('hex');
}
export async function health(ctx, settings = readSettings(ctx)) {
  try { return await (await fetch('http://127.0.0.1:' + (settings.SHIM_PORT || 8102) + '/healthz', { signal: AbortSignal.timeout(1200) })).json(); } catch { return null; }
}
const routers = new Map();
export async function stopRouter(ctx) {
  const record = readJson(statePath(ctx, 'router'));
  const current = record && processIdentity(record.pid);
  if (!sameProcess(record, current)) return;
  const command = current.command;
  if (!command.includes(path.join(ctx.root, 'src/shim.mjs'))) throw new Error('Recorded PID is not this provider router.');
  try { process.kill(record.pid, 'SIGTERM'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  const child = routers.get(record.pid);
  if (child) {
    child.ref();
    try { await once(child, 'exit', { signal: AbortSignal.timeout(5000) }); }
    catch (error) { if (error.name !== 'AbortError') throw error; }
    finally { child.unref(); }
  } else {
    // Only a router inherited from another process needs a PID check.
    for (let i = 0; i < 50 && alive(record); i++) await delay(100);
  }
  if (alive(record)) throw new Error('Router has not finished stopping.');
  atomic(statePath(ctx, 'router'), null);
}
export async function entrySelection(ctx, entryMode = 'apionly', options = {}) {
  if (!entryModes.includes(entryMode)) throw new Error('Unknown launcher entry.');
  const signedIn = entryMode !== 'apionly' && await hasChatGPTLogin(ctx.home, options.cli);
  const mode = entryMode === 'official' || entryMode === 'api' && signedIn ? 'mixed' : 'gateway';
  return { entryMode, mode, nativeAccount: signedIn, gatewayTransport: 'direct',
    clientVersion: mode === 'mixed' || signedIn ? nativeVersion(options.cli) : '',
    officialProxy: mode === 'mixed' || signedIn ? options.officialProxy ?? officialProxy(readSettings(ctx)) : '' };
}
function routerSettings(ctx, selection) {
  const raw = readSettings(ctx);
  if (selection.entryMode !== 'official') return settingsChecked(raw);
  const port = Number(raw.SHIM_PORT || 8102);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid local router port.');
  return { BASE_URL: '', API_KEY: '', SHIM_PORT: port };
}
async function prepare(ctx, settings, selection, useCache) {
  atomic(statePath(ctx, 'route-state'), { version: 2, ...selection });
  let envPath = path.join(ctx.data, '.env');
  if (selection.entryMode === 'official') {
    envPath = path.join(ctx.data, 'state/official.env');
    const extra = readSettings(ctx).OFFICIAL_BASE;
    atomic(envPath, 'SHIM_HOST=127.0.0.1\nSHIM_PORT=' + settings.SHIM_PORT + '\n' + (extra ? 'OFFICIAL_BASE=' + extra + '\n' : ''));
  }
  const env = { ...process.env, CHATGPT_API_ROOT: ctx.root, CODEX_HOME: ctx.home, CHATGPT_API_ENV_PATH: envPath, CHATGPT_SHIM_PORT: String(settings.SHIM_PORT) };
  delete env.CHATGPT_GATEWAY_BASE;
  const result = await run(ctx.node, [path.join(ctx.root, 'src/shim.mjs'), '--prepare', '--launcher', ...(useCache ? ['--cached'] : [])], { env, timeout: 30000, maxBuffer: 2 * 1024 * 1024 });
  const prepared = JSON.parse(result.stdout);
  if (prepared.refreshOnStart) atomic(statePath(ctx, 'route-state'), { version: 2, ...selection, refreshOnStart: true });
  return { env, prepared };
}
export async function ensureRouter(ctx, refresh = false, selection, { useCache = true } = {}) {
  selection ??= await entrySelection(ctx, 'apionly');
  return locked(ctx, async () => {
    const settings = routerSettings(ctx, selection);
    const expectedSource = crypto.createHash('sha256').update(settings.BASE_URL + '\n' + settings.API_KEY).digest('hex');
    let existing = await health(ctx, settings);
    if (existing && (existing.mode !== selection.mode || existing.entryMode !== selection.entryMode || existing.sourceId !== expectedSource || existing.buildId !== buildId(ctx))) {
      requireClosedClient();
      const owner = readJson(statePath(ctx, 'router'));
      if (!alive(owner)) throw new Error('Local port is occupied by another router.');
      await stopRouter(ctx); existing = null;
    }
    if (existing) {
      if (existing.service !== 'chatgpt-api-router') throw new Error('Local port is occupied by another service.');
      if (refresh) {
        const refreshed = await (await fetch('http://127.0.0.1:' + settings.SHIM_PORT + '/readyz', { signal: AbortSignal.timeout(30000) })).json();
        const cached = readJson(path.join(ctx.data, 'cache/catalog-state.json'));
        if (selection.entryMode !== 'official' && !refreshed.gateway?.ready && !(cached?.sourceId === expectedSource && cached?.gatewayIds?.length && Date.now() - Date.parse(cached.gatewayAt) < 86400000) && !(selection.mode === 'mixed' && cached?.official?.length)) throw Object.assign(new Error('Gateway is unavailable and no recent model catalog is cached.'), { code: 'gateway_unavailable' });
        return refreshed;
      }
      return existing;
    }
    const { env, prepared } = await prepare(ctx, settings, selection, useCache);
    const logPath = path.join(ctx.data, 'logs', 'provider-start.log'); fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
    const log = fs.openSync(logPath, 'w', 0o600);
    let child;
    try {
      child = spawn(ctx.node, [path.join(ctx.root, 'src/shim.mjs'), '--notify-ready'],
        { env, cwd: ctx.root, detached: true, stdio: ['ignore', log, log, 'ipc'] });
    } finally { fs.closeSync(log); }
    await once(child, 'spawn');
    const identity = processIdentity(child.pid);
    if (!identity) {
      child.kill();
      throw new Error('Router exited during startup. See data/logs/provider-start.log.');
    }
    routers.set(child.pid, child);
    child.once('exit', () => routers.delete(child.pid));
    try {
      atomic(statePath(ctx, 'router'), identity);
      const ready = await new Promise(resolve => {
        const finish = value => {
          clearTimeout(timer);
          child.off('message', finish);
          child.off('exit', exited);
          resolve(value);
        };
        const exited = () => finish(null);
        const timer = setTimeout(exited, 6000);
        child.once('message', finish);
        child.once('exit', exited);
      });
      if (ready?.buildId !== buildId(ctx) || ready.sourceId !== expectedSource ||
          ready.mode !== selection.mode || ready.entryMode !== selection.entryMode)
        throw new Error('Router did not become ready. See data/logs/provider-start.log.');
      child.unref();
      return prepared;
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      throw error;
    }
  });
}
function rootString(text, key) {
  const value = getRoot(text, key).split('=').slice(1).join('=').trim().match(/^("(?:[^"\\]|\\.)*"|'[^']*')/)?.[0];
  if (!value) return '';
  try { return value.startsWith('"') ? JSON.parse(value) : value.slice(1, -1); } catch { return ''; }
}
export function applyConfig(ctx, selection = { entryMode: 'apionly', mode: 'gateway' }) {
  const settings = routerSettings(ctx, selection), signedIn = selection.entryMode !== 'apionly' && selection.mode === 'mixed';
  const officialOnly = selection.entryMode === 'official';
  const selectedProvider = providerId;
  const catalog = readJson(path.join(ctx.data, 'cache/catalog-state.json'), {});
  const officialIds = signedIn ? (catalog.official || []).map(model => model.slug) : [];
  const models = readJson(path.join(ctx.data, 'cache/models-smr.json'))?.models
    || readJson(path.join(ctx.data, 'cache/models-gateway.json'))?.models || [];
  const ids = selection.entryMode === 'official' ? officialIds : models.map(model => model.slug);
  if (!ids.length && selection.entryMode !== 'official') throw new Error('No models are available.');
  const configExisted = fs.existsSync(ctx.config);
  let original = ''; try { original = fs.readFileSync(ctx.config, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const remembered = readJson(statePath(ctx, 'entry-models'), {})[selection.entryMode];
  let text = original, selected = ids.includes(remembered?.model) ? remembered.model : rootString(text, 'model');
  if (!ids.includes(selected)) selected = ids[0];
  const base = 'http://127.0.0.1:' + settings.SHIM_PORT + '/v1';
  const tables = ['chatgpt_api_launcher', 'chatgpt_api_mixed', ...(getTable(original, 'model_providers.smr') || selectedProvider === 'smr' ? ['smr'] : [])];
  const tableNames = tables.flatMap(id => ['model_providers.' + id, 'model_providers.' + id + '.auth']);
  const imageHeader = signedIn ? '' : 'experimental_bearer_token = "chatgpt-api-local"\nhttp_headers = { "x-openai-actor-authorization" = "chatgpt-api-local" }\n';
  for (const id of tables) {
    const table = 'model_providers.' + id;
    const name = officialOnly && id === selectedProvider ? 'OpenAI' : 'ChatGPT API compatibility';
    const body = `[${table}]\nname = ${JSON.stringify(name)}\nbase_url = ${JSON.stringify(base)}\nwire_api = "responses"\nrequires_openai_auth = ${signedIn}\n${imageHeader}supports_websockets = ${signedIn}\n\n`;
    text = setTable(setTable(text, table + '.auth', ''), table, body);
  }
  const tool = !officialOnly && imageToolConfig(ctx, settings.SHIM_PORT, original);
  if (tool) {
    text = setTable(text, tool.name, tool.body);
    tableNames.push(tool.name);
  }
  // All entries share a runtime binding; routing still follows the entry/model.
  const values = { openai_base_url: base, model_provider: selectedProvider,
    model_catalog_json: selection.entryMode === 'official' ? null : path.join(ctx.data, 'cache/models-smr.json'), model: selected || null };
  if (!signedIn) Object.assign(values, { forced_login_method: null });
  if (!officialOnly) Object.assign(values, { model_context_window: null, model_auto_compact_token_limit: null });
  for (const [key, value] of Object.entries(values)) text = setRoot(text, key, value === null ? '' : key + ' = ' + JSON.stringify(value) + '\n');
  if (remembered?.model === selected && remembered?.effort) text = setRoot(text, 'model_reasoning_effort', 'model_reasoning_effort = ' + JSON.stringify(remembered.effort) + '\n');
  const file = statePath(ctx, 'config'), prior = readJson(file);
  if (prior && prior.configPath !== ctx.config) throw new Error('This installation is bound to another CODEX_HOME.');
  const saved = { configPath: ctx.config, configExisted: prior ? prior.configExisted !== false : configExisted, original: prior?.original ?? original, roots: { ...Object.fromEntries(rootKeys.map(key => [key, getRoot(original, key)])), ...prior?.roots },
    tables: { ...Object.fromEntries(tableNames.map(name => [name, getTable(original, name)])), ...prior?.tables } };
  atomicPrivate(file, { ...saved, active: true, entryMode: selection.entryMode, mode: selection.mode, owner: processIdentity(process.pid), sessionId: crypto.randomUUID(), applied: text }, { durable: true });
  atomicPrivate(ctx.config, text, { durable: true, temporaryPath: ctx.config + '.chatgpt-api.tmp' });
  return { models: ids.length, model: selected, provider: values.model_provider };
}
export function restoreConfig(ctx) {
  for (const file of [ctx.config + '.chatgpt-api.tmp', path.join(ctx.home, '.codex-global-state.json.chatgpt-api.tmp')]) if (fs.existsSync(file)) fs.unlinkSync(file);
  const file = statePath(ctx, 'config'), saved = readJson(file); if (!saved) { restoreDesktopState(ctx); return; }
  if (saved.configPath !== ctx.config) throw new Error('Saved configuration belongs to another CODEX_HOME.');
  let text = ''; try { text = fs.readFileSync(ctx.config, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const ownsProvider = ['openai', providerId, 'chatgpt_api_mixed', 'smr'].includes(rootString(text, 'model_provider'));
  if (saved.entryMode) {
    const memories = readJson(statePath(ctx, 'entry-models'), {});
    const previous = memories[saved.entryMode];
    const model = rootString(text, 'model'), effort = rootString(text, 'model_reasoning_effort');
    if (model && (!previous?.model || model !== rootString(saved.applied, 'model') ||
        model === previous.model && effort !== rootString(saved.applied, 'model_reasoning_effort'))) {
      atomic(statePath(ctx, 'entry-models'), { ...memories, [saved.entryMode]: { model, effort } });
    }
  }
  const exactOriginal = typeof saved.original === 'string'
    && Object.entries(saved.roots).every(([key, value]) => getRoot(saved.original, key) === value)
    && Object.entries(saved.tables).every(([name, value]) => getTable(saved.original, name) === value);
  const unmanaged = value => {
    for (const key of Object.keys(saved.roots)) value = setRoot(value, key, '');
    for (const name of Object.keys(saved.tables)) value = setTable(value, name, '');
    return value.trim();
  };
  const body = text.replace(/^[ \t]*#[^\r\n]*/gm, '').trim();
  const damaged = !body || !/^[^\r\n#]*=|^[ \t]*\[/m.test(body);
  if (typeof saved.original === 'string' && (damaged || text === saved.applied && exactOriginal && unmanaged(text) === unmanaged(saved.original))) text = saved.original;
  else {
    for (const [key, value] of Object.entries(saved.roots)) if (getRoot(text, key) === getRoot(saved.applied, key) || ['model', 'model_reasoning_effort'].includes(key) && ownsProvider) text = restoreRootLine(text, key, value, saved.original) ?? setRoot(text, key, value);
    for (const [name, value] of Object.entries(saved.tables)) if (getTable(text, name) === getTable(saved.applied, name)) text = setTable(text, name, value);
  }
  if (saved.configExisted === false && text === '') { if (fs.existsSync(ctx.config)) fs.unlinkSync(ctx.config); }
  else atomicPrivate(ctx.config, text, { durable: true, temporaryPath: ctx.config + '.chatgpt-api.tmp' });
  fs.unlinkSync(file);
  restoreDesktopState(ctx);
}
async function prompt(label, hidden = false) {
  if (!process.stdin.isTTY) throw new Error('Set CHATGPT_API_BASE_URL and CHATGPT_API_KEY for unattended installation, or run in a terminal.');
  const output = new Writable({ write(chunk, encoding, done) { if (!hidden) process.stderr.write(chunk); done(); } });
  output.isTTY = true; output.columns = process.stderr.columns || 80;
  const reader = readline.createInterface({ input: process.stdin, output, terminal: true });
  if (hidden) process.stderr.write(label);
  try { return await new Promise((resolve, reject) => { reader.once('SIGINT', () => reject(new Error('Configuration cancelled.'))); reader.question(hidden ? '' : label, resolve); }); }
  finally { reader.close(); if (hidden) process.stderr.write('\n'); }
}
export async function configure(ctx, askExisting = false, apply = true, { skipApi = false } = {}) {
  requireClosedClient();
  if (skipApi) { initializeDeferredSettings(ctx.root); return { models: 0, deferred: true }; }
  const current = userSettings(ctx);
  let base = process.env.CHATGPT_API_BASE_URL || current.BASE_URL, key = process.env.CHATGPT_API_KEY || current.API_KEY;
  if (!base || askExisting && !process.env.CHATGPT_API_BASE_URL && process.stdin.isTTY) base = (await prompt('API base URL' + (base ? ' [' + base + ']' : '') + ': ')).trim() || base;
  if (!key || askExisting && !process.env.CHATGPT_API_KEY && process.stdin.isTTY) key = (await prompt('API Key' + (key ? ' [Enter to keep existing]' : '') + ': ', true)).trim() || key;
  const settings = settingsChecked({ BASE_URL: base, API_KEY: key, SHIM_PORT: process.env.CHATGPT_API_PORT || current.SHIM_PORT });
  await locked(ctx, () => stopRouter(ctx));
  const envFile = path.join(ctx.data, '.env');
  let original = ''; try { original = fs.readFileSync(envFile, 'utf8'); } catch {}
  atomic(envFile, updateEnv(original, { ...settings, SHIM_HOST: current.SHIM_HOST || '127.0.0.1', GATEWAY_TRANSPORT: current.GATEWAY_TRANSPORT || 'direct' }));
  if (base !== current.BASE_URL || key !== current.API_KEY) syncLegacySettings(ctx.root, settings.BASE_URL, settings.API_KEY);
  if (!apply) return { configured: true };
  const selection = await entrySelection(ctx, 'apionly');
  // Explicit configuration must publish the refreshed menu before returning.
  await ensureRouter(ctx, true, selection, { useCache: false });
  return { models: readJson(path.join(ctx.data, 'cache/models-smr.json'))?.models?.length || 0 };
}

export async function launchEntry(ctx, entryMode, args = [], options = {}) {
  const clients = options.runningClients || runningClients;
  const launchClient = options.launchClient || startNativeClient;
  let client, cli, child, sessionId, recoverySession, reused = false, selection;
  await recoverPending(ctx, 'macos');
  await locked(ctx, async () => {
    const active = readJson(statePath(ctx, 'config'));
    if (clients().length || active?.active && alive(active.owner)) {
      if (!active?.active || active.configPath !== ctx.config || active.entryMode !== entryMode) throw new Error('Fully quit ChatGPT before switching launcher entries.');
      reused = true; return;
    }
    if (entryMode !== 'official') requireApiConfiguration(ctx.root, readSettings(ctx));
    client = options.client || clientExecutable();
    cli = options.cli === undefined ? nativeCli(client) : options.cli;
    restoreConfig(ctx); await restoreThreadProviders(ctx);
    selection = await entrySelection(ctx, entryMode, { cli, ...options });
    try {
      await prepareWithRecovery(() => ensureRouter(ctx, true, selection), entryMode === 'official' ? null : options.recoverGateway);
      recoverySession = await registerRecovery(ctx, 'macos', options.recovery);
      if (selection.mode === 'gateway') overlayDesktopState(ctx);
      else recoverCurrentDesktopState(ctx);
      const applied = applyConfig(ctx, selection);
      sessionId = readJson(statePath(ctx, 'config')).sessionId;
      await repairThreadProviders({ ...ctx, provider: applied.provider });
      child = await launchClient(client, args, ctx.home, { wait: true, quotaRoot: entryMode !== 'official' ? ctx.root : null });
      await recordRecoveryClient(ctx, recoverySession, child.pid);
    } catch (error) {
      if (!clients().length) {
        try { await stopRouter(ctx); }
        finally { restoreConfig(ctx); await restoreThreadProviders(ctx); }
        if (recoverySession) unregisterRecovery(ctx, recoverySession);
      }
      throw error;
    }
  }, 'launch-lock');
  if (reused) {
    client = options.client || clientExecutable();
    child = await launchClient(client, args, ctx.home, { wait: false }); child.unref();
    return { reused: true };
  }
  try {
    if (options.waitForClient) await options.waitForClient(child);
    else {
      if (child.exitCode === null && child.signalCode == null) await once(child, 'exit');
      if (child.exitCode) throw new Error('The native client exited with status ' + child.exitCode + '.');
    }
  } finally {
    await locked(ctx, async () => {
      const current = readJson(statePath(ctx, 'config'));
      if (current?.sessionId === sessionId) {
        try { await locked(ctx, () => stopRouter(ctx)); }
        finally { restoreConfig(ctx); await restoreThreadProviders(ctx); }
        unregisterRecovery(ctx, recoverySession);
      }
    }, 'launch-lock');
  }
  return { entryMode, mode: selection.mode };
}

export async function main(args = process.argv.slice(2), options = {}) {
  if (process.platform !== 'darwin') throw new Error('This provider launcher requires macOS.');
  const index = args.indexOf('--entry');
  const entryMode = index < 0 ? 'apionly' : args[index + 1];
  if (!entryModes.includes(entryMode)) throw new Error('Unknown launcher entry.');
  if (index >= 0) args = [...args.slice(0, index), ...args.slice(index + 2)];
  const ctx = context(), command = args[0] || 'launch';
  if (command === 'auth') {
    const selection = readJson(statePath(ctx, 'route-state'), { entryMode: 'apionly', mode: 'gateway' });
    if (selection.entryMode === 'official') throw new Error('The official entry uses native ChatGPT authentication.');
    await ensureRouter(ctx, false, selection); process.stdout.write(settingsChecked(readSettings(ctx)).API_KEY + '\n'); return;
  }
  if (command === 'configure') { const result = await configure(ctx, true); console.log('Provider configured; gateway models: ' + result.models); return; }
  if (command === 'stop' || command === 'restore') { requireClosedClient(); await locked(ctx, () => stopRouter(ctx)); await restoreThreadProviders(ctx); if (command === 'restore') restoreConfig(ctx); console.log('Provider ' + (command === 'restore' ? 'configuration restored.' : 'router stopped.')); return; }
  if (command === 'status') { console.log(JSON.stringify(await health(ctx), null, 2)); return; }
  if (command !== 'launch') throw new Error('Usage: chatgpt-apionly [launch | configure | status | stop | restore]');
  return launchEntry(ctx, entryMode, args.slice(1), options);
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch(error => { const key = readSettings(context()).API_KEY; process.stderr.write((key ? error.message.replaceAll(key, '[redacted]') : error.message) + '\n'); process.exitCode = 1; });
}
