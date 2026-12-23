import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkUpdate, installUpdate } from './update.mjs';
import { GatewaySources } from './gateway-sources.mjs';
import { readEnvFile, readSettings, publicSettings, saveSettings, settingsRevision, atomicPrivate, overrideKey, redact } from './settings.mjs';
import { officialModels, rememberContexts, contextKey, applyContext, DEFAULT_CONTEXT_WINDOW, MAX_DEFAULT_CONTEXT_WINDOW } from './model-context.mjs';
import { imageOnlyModel, imageCapabilities, automaticImageCandidates } from './image-compat.mjs';
import { modelStrengths } from './model-strength.mjs';
import { probeModels, probeCapacity, specialModelType } from './model-probe.mjs';
import { cleanManagedLogs, createDiagnosticLog, describeError, errorDetails } from './diagnostics.mjs';
import { listenBrowserLoopback } from './transport.mjs';

const moduleRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const readJson = (file, fallback = null) => { try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); } catch { return fallback; } };
const json = (res, status, value) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); };
const BROWSER_OPEN_MS = 30000;
const LAST_PAGE_MS = 1500;
// Updated files need a fresh process because Node caches imported modules.
async function updatedConsole(root) {
  const child = spawn(process.execPath, [path.join(root, 'src/console.mjs'), '--handoff'], {
    env: { ...process.env, CHATGPT_API_ROOT: root }, detached: true, windowsHide: true,
    stdio: ['ignore', 'ignore', 'ignore', 'ipc']
  });
  try {
    const [url] = await once(child, 'message', { signal: AbortSignal.timeout(8000) });
    return url;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}
export async function openBrowser(url) {
  const command = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['/usr/bin/open', [url]] : ['xdg-open', [url]];
  const child = spawn(command[0], command[1], { detached: true, stdio: 'ignore', windowsHide: true });
  await once(child, 'spawn');
  child.unref();
}
async function requestBody(req) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > 256 * 1024) throw Object.assign(new Error('配置内容过大。'), { status: 413 }); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('配置必须是有效的 JSON。'), { status: 400 }); }
}
export async function startConsole({ root = process.env.CHATGPT_API_ROOT || moduleRoot, open = true, opener = openBrowser } = {}) {
  root = path.resolve(root);
  cleanManagedLogs(root);
  let env = readEnvFile(path.join(root, 'data/.env'));
  let measuring = false, pendingCatalog, available, installing = false;
  const runningVersion = readJson(path.join(root, 'package.json'), { version: '3.1.5' }).version;
  let version = runningVersion;
  const build = crypto.createHash('sha256');
  for (const file of ['src/console.mjs', 'src/update.mjs', 'src/model-probe.mjs', 'src/model-context.mjs', 'src/model-strength.mjs', 'src/settings.mjs', 'src/transport.mjs', 'assets/console/index.html', 'assets/console/console.js', 'assets/console/console.css']) {
    build.update(fs.readFileSync(path.join(moduleRoot, file)));
  }
  const buildId = build.digest('hex');
  const identity = crypto.createHash('sha256').update(root).digest('hex');
  const stateFile = path.join(root, 'data/state/console.json');
  const previous = readJson(stateFile);
  let reusedUrl;
  if (previous?.port && previous?.token) {
    try {
      const response = await fetch('http://127.0.0.1:' + Number(previous.port) + '/api/ping' + (open ? '?opening=1' : ''), { headers: { authorization: 'Bearer ' + previous.token }, signal: AbortSignal.timeout(700) });
      const state = await response.json();
      if (state.service === 'chatgpt-api-console' && state.identity === identity && state.version === version && state.buildId === buildId) {
        reusedUrl = 'http://127.0.0.1:' + previous.port + '/#' + previous.token;
      }
    } catch {}
  }
  if (reusedUrl) {
    if (open) await opener(reusedUrl);
    return { reused: true, url: reusedUrl, close: async () => {} };
  }
  let settings = readSettings(root, env), refresh = null, refreshRevision, activeRecheck;
  const views = new Set(), lifetime = new AbortController();
  let idleTimer, closing;
  const close = () => closing ||= new Promise(resolve => {
    clearTimeout(idleTimer);
    lifetime.abort();
    server.close(resolve);
    server.closeAllConnections();
  });
  const idle = ms => { if (open && !installing) { clearTimeout(idleTimer); idleTimer = setTimeout(close, ms); idleTimer.unref(); } };
  const token = crypto.randomBytes(32).toString('hex');
  const assetRoot = path.join(root, 'assets/console');
  async function runtime() {
    try {
      const port = Number(env.SHIM_PORT || 8102);
      const health = await (await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(600) })).json();
      if (health.service !== 'chatgpt-api-router') return { running: false };
      return { running: true, entryMode: health.entryMode, mode: health.mode, officialModels: health.officialModels, gatewayModels: health.gatewayModels,
        configurationId: health.configurationId, restartRequired: health.configurationId !== settingsRevision(settings) };
    } catch { return { running: false }; }
  }
  function models(pool) {
    const official = officialModels(root);
    const template = readJson(path.join(root, 'assets/model-template.json'), {}).models?.[0] || { context_window: 128000 };
    const capacities = rememberContexts({ file: path.join(root, 'data/cache/model-contexts.json'), pool,
      models: pool.models.filter(model => !imageOnlyModel(model) && !specialModelType(model)) });
    return pool.models.map(model => {
      const profile = pool.profile(model._providerId), record = capacities.entries[contextKey(profile.baseUrl, model._upstreamId)];
      const selected = settings.defaultImageModel;
      const configuredImage = [profile.imageModel, profile.imageEditModel].includes(model._upstreamId)
        || selected?.providerId === profile.id && selected.modelId === model._upstreamId;
      const image = imageCapabilities(configuredImage ? { ...model, _configuredImage: true } : model);
      const key = overrideKey(profile.id, model._upstreamId);
      const typeLabel = !image.known && specialModelType(model);
      if (typeLabel) return { id: model.id, name: model._upstreamId, providerId: profile.id, providerName: profile.name,
        overrideKey: key, kind: 'special', typeLabel };
      const capacity = settings.modelCapacities[key] || record?.capacity || DEFAULT_CONTEXT_WINDOW;
      const leaf = model._upstreamId.split('/').at(-1).toLowerCase();
      const native = official.find(item => item.slug?.toLowerCase() === leaf);
      const resolved = applyContext({ ...(native || template) }, record, { override: settings.contextOverrides[key], capacity: settings.modelCapacities[key] });
      return { id: model.id, name: model._upstreamId, providerId: profile.id, providerName: profile.name, overrideKey: key, kind: image.known ? 'image' : 'chat',
        image, strengths: modelStrengths(model, official, record?.strengths, settings.strengthOverrides[key]),
        ...(settings.strengthOverrides[key] && { detectedStrengths: modelStrengths(model, official, record?.strengths, {}) }),
        detectedCapacity: record?.capacity || DEFAULT_CONTEXT_WINDOW,
        capacity, capacitySource: record?.source || 'unreported', limit: resolved.context_window,
        maxDefaultContextWindow: MAX_DEFAULT_CONTEXT_WINDOW,
        effectivePercent: resolved.effective_context_window_percent ?? 95,
        effective: Math.floor(resolved.context_window * (resolved.effective_context_window_percent ?? 95) / 100) };
    });
  }
  const progress = new Map();
  function publish(value) {
    if (!views.size) return;
    const packet = 'data: ' + JSON.stringify(value) + '\n\n';
    for (const view of views) view.write(packet);
  }
  let catalogReady;
  function refreshModels(manual = false, recheck, listFirst = false) {
    const revision = settingsRevision(readSettings(root, readEnvFile(path.join(root, 'data/.env'))));
    if (refresh && (recheck !== activeRecheck || refreshRevision !== revision)) {
      const again = () => refreshModels(manual, recheck, listFirst);
      return refresh.then(again, again);
    }
    if (!refresh) {
      let listed;
      catalogReady = new Promise(resolve => { listed = resolve; });
      refresh = (async () => {
        refreshRevision = revision;
        activeRecheck = recheck;
        env = readEnvFile(path.join(root, 'data/.env'));
        const transport = process.platform === 'win32' ? env.GATEWAY_TRANSPORT : 'direct';
        const pool = new GatewaySources(root, env, { transport, tunnelPort: Number(env.GATEWAY_TUNNEL_PORT || 18003) });
        try {
          pool.loadCached(readJson(path.join(root, 'data/cache/catalog-state.json'), {}));
          if (!recheck) await pool.discover({ signal: lifetime.signal });
          else if (!pool.modelsById.has(recheck)) throw new Error('模型已变更，请刷新模型目录。');
          await probeModels(pool, { signal: lifetime.signal, manual, recheck,
            onStart(ids) {
              for (const id of ids) progress.set(id, null);
              listed();
              if (!recheck && views.size) publish({ models: models(pool), pending: ids });
            },
            onResult(id, reasoning) {
              progress.set(id, reasoning);
              publish({ id, reasoning });
            }
          });
        } finally { if (lifetime.signal.aborted) pool.destroy(); else await pool.close(); }
      })().finally(() => { progress.clear(); refresh = null; });
    }
    return listFirst ? Promise.race([catalogReady, refresh]) : refresh;
  }
  async function state(catalogOnly = false) {
    env = readEnvFile(path.join(root, 'data/.env'));
    settings = readSettings(root, env);
    const pool = new GatewaySources(root, env);
    try {
      pool.loadCached(readJson(path.join(root, 'data/cache/catalog-state.json'), {}));
      const statuses = pool.saved.statuses || [];
      const imageModels = pool.models.map(model => {
        const profile = pool.profile(model._providerId);
        return [profile.imageModel, profile.imageEditModel].includes(model._upstreamId) ? { ...model, _configuredImage: true } : model;
      });
      const health = catalogOnly ? undefined : await runtime();
      const rows = models(pool);
      for (const model of rows) if (progress.has(model.id)) {
        const effort = progress.get(model.id);
        if (effort) (model.detectedStrengths || model.strengths).reasoning = effort;
        else model.checking = true;
      }
      return { version, catalogProgress: true, checking: Boolean(refresh), officialEntryAvailable: process.platform !== 'linux', configurationSaved: fs.existsSync(path.join(root, 'data/providers.json')), settings: publicSettings(settings), models: rows, runtime: health,
        automaticImageModels: automaticImageCandidates(imageModels, 'generations', 'gpt-image-2').map(model => model.id),
        sources: settings.providers.map(profile => {
          const cached = pool.sources.find(item => item.id === profile.id);
          const { fingerprint, ...status } = statuses.find(item => item.id === profile.id && item.fingerprint === pool.identity(profile)) || { ready: false, cached: Boolean(cached), models: cached?.models.length || 0 };
          return { id: profile.id, ...status };
        }),
        note: '启动 API 入口时会检索全部启用来源；运行期间不定时轮询。设置及模型菜单在完全退出并重开客户端后应用。' };
    } finally { pool.destroy(); }
  }
  const server = http.createServer(async (req, res) => {
    const authority = '127.0.0.1:' + server.address().port;
    res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    if (req.headers.host !== authority || req.headers.origin && req.headers.origin !== 'http://' + authority) return json(res, 403, { error: '仅允许控制台本机页面访问。' });
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname.startsWith('/api/')) {
        if (req.headers.authorization !== 'Bearer ' + token) return json(res, 401, { error: '控制台连接已失效，请重新打开控制台。' });
        if (req.method === 'GET' && url.pathname === '/api/lifetime') {
          clearTimeout(idleTimer); views.add(res);
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
          res.write(': connected\n\n');
          res.once('close', () => { views.delete(res); if (!views.size && !closing) idle(LAST_PAGE_MS); });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/ping') {
          if (url.searchParams.has('opening') && !views.size) idle(BROWSER_OPEN_MS);
          return json(res, 200, { service: 'chatgpt-api-console', version: runningVersion, identity, buildId });
        }
        if (req.method === 'GET' && url.pathname === '/api/state') {
          if (url.searchParams.has('catalog')) {
            await pendingCatalog;
            return json(res, 200, await state(true));
          }
          if (url.searchParams.has('ready')) {
            await pendingCatalog;
            await refresh;
            return json(res, 200, await state(true));
          }
          return json(res, 200, await state());
        }
        if (req.method === 'POST' && url.pathname === '/api/keys/reveal') {
          if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: '需要 JSON 请求。' });
          const value = await requestBody(req);
          env = readEnvFile(path.join(root, 'data/.env'));
          const current = readSettings(root, env);
          if (!value || value.revision !== settingsRevision(current)) return json(res, 409, { error: 'API 设置已更新，请刷新控制台后查看 Key。' });
          const profile = current.providers.find(provider => provider.id === value.providerId);
          if (!profile) return json(res, 404, { error: '此 API 来源已不存在，请刷新控制台。' });
          return json(res, 200, { apiKey: profile.apiKey });
        }
        if (req.method === 'POST' && url.pathname === '/api/settings') {
          if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: '需要 JSON 配置。' });
          const value = await requestBody(req);
          env = readEnvFile(path.join(root, 'data/.env'));
          const previous = readSettings(root, env);
          settings = saveSettings(root, value, env);
          const addedIds = settings.providers.filter(profile => profile.enabled && !previous.providers.some(old =>
            old.enabled && old.id === profile.id && old.baseUrl === profile.baseUrl && old.apiKey === profile.apiKey)).map(p => p.id);
          const addedSource = addedIds.length > 0;
          if (url.searchParams.has('auto')) {
            if (addedSource) pendingCatalog = refreshModels(false, undefined, true).catch(() => {});
            return json(res, 200, { settings: publicSettings(settings), addedSource, addedIds });
          }
          if (addedSource) await refreshModels();
          return json(res, 200, await state());
        }
        if (req.method === 'POST' && url.pathname === '/api/capacity') {
          const value = await requestBody(req);
          if (measuring) return json(res, 409, { error: '正在检测另一个模型，请稍候。' });
          const currentEnv = readEnvFile(path.join(root, 'data/.env'));
          const pool = new GatewaySources(root, currentEnv, { transport: process.platform === 'win32' ? currentEnv.GATEWAY_TRANSPORT : 'direct',
            tunnelPort: Number(currentEnv.GATEWAY_TUNNEL_PORT || 18003) });
          measuring = true;
          try {
            pool.loadCached(readJson(path.join(root, 'data/cache/catalog-state.json'), {}));
            const model = pool.models.find(item => item.id === value.id);
            if (!model || imageOnlyModel(model) || specialModelType(model) || value.revision !== settingsRevision(pool.settings))
              return json(res, 409, { error: '模型或设置已变更，请刷新后再试。' });
            const capacity = await probeCapacity(pool, model, lifetime.signal);
            const key = overrideKey(model._providerId, model._upstreamId);
            if (pool.settings.modelCapacities[key]) {
              const latest = readSettings(root, currentEnv);
              const source = latest.providers.find(p => p.id === model._providerId);
              if (!source || source.baseUrl !== pool.profile(model._providerId).baseUrl ||
                  latest.modelCapacities[key] !== pool.settings.modelCapacities[key])
                return json(res, 409, { error: '检测期间设置已变更，保留最新设置。' });
              delete latest.modelCapacities[key];
              settings = saveSettings(root, latest, currentEnv);
              return json(res, 200, { capacity, revision: settingsRevision(settings) });
            }
            return json(res, 200, { capacity });
          } finally { measuring = false; pool.destroy(); }
        }
        if (req.method === 'POST' && ['/api/refresh', '/api/recheck'].includes(url.pathname)) {
          if (url.pathname === '/api/recheck') {
            const { id } = await requestBody(req);
            if (!id || typeof id !== 'string') return json(res, 400, { error: '请选择需要检测的模型。' });
            await refreshModels(true, id);
          } else if (url.searchParams.has('catalog')) {
            await refreshModels(true, undefined, true);
            return json(res, 200, await state(true));
          } else await refreshModels(true);
          return json(res, 200, await state());
        }
        if (req.method === 'POST' && url.pathname === '/api/update/check') {
          if (installing) return json(res, 409, { error: '正在更新，请稍候。' });
          available = await checkUpdate(version);
          return json(res, 200, { version: available?.version || null });
        }
        if (req.method === 'POST' && url.pathname === '/api/update/install') {
          const request = await requestBody(req);
          if (installing || !available || available.version !== request.version ||
              readJson(path.join(root, 'package.json'))?.version !== version)
            return json(res, 409, { error: '版本已变化，请重新检测更新。' });
          installing = true;
          clearTimeout(idleTimer);
          try {
            const update = available;
            await installUpdate(root, update, version);
            version = update.version;
            available = null;
            const next = await updatedConsole(root).catch(() => null);
            return json(res, 200, { version, next });
          } finally {
            installing = false;
            if (!views.size) idle(LAST_PAGE_MS);
          }
        }
        if (req.method === 'POST' && url.pathname === '/api/close') {
          if (installing) return json(res, 409, { error: '正在更新，请稍候。' });
          res.once('finish', close);
          return json(res, 200, { closed: true });
        }
        return json(res, 404, { error: '未找到操作。' });
      }
      if (req.method !== 'GET') return json(res, 405, { error: '不支持此请求。' });
      const assets = { '/': ['index.html', 'text/html; charset=utf-8'], '/console.css': ['console.css', 'text/css; charset=utf-8'], '/console.js': ['console.js', 'text/javascript; charset=utf-8'], '/icon.svg': ['icon.svg', 'image/svg+xml'] };
      const asset = assets[url.pathname]; if (!asset) return json(res, 404, { error: '未找到页面。' });
      const body = fs.readFileSync(path.join(assetRoot, asset[0]));
      res.writeHead(200, { 'content-type': asset[1], 'cache-control': 'no-store' }); res.end(body);
    } catch (error) {
      if (!res.destroyed) json(res, error.status || 400, { error: redact(error.message, settings, [env.API_KEY]) });
    }
  });
  const port = await listenBrowserLoopback(server), url = 'http://127.0.0.1:' + port + '/#' + token;
  server.on('close', () => {
    clearTimeout(idleTimer);
    if (readJson(stateFile)?.token === token) {
      try { fs.rmSync(stateFile, { force: true }); } catch {}
    }
  });
  try {
    atomicPrivate(stateFile, { pid: process.pid, port, token, version, identity });
    idle(BROWSER_OPEN_MS);
    if (open) await opener(url);
  } catch (error) {
    await close();
    throw error;
  }
  return { server, url, close };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const handoff = process.send && process.argv.includes('--handoff');
  startConsole({ open: !process.argv.includes('--no-open'), opener: handoff ? url => process.send(url) : openBrowser }).catch(error => {
    createDiagnosticLog(path.join(process.env.CHATGPT_API_ROOT || moduleRoot, 'data/logs/console-stderr.log'))(JSON.stringify(errorDetails(error)));
    console.error('无法打开控制台：' + describeError(error)); process.exitCode = 1;
  });
}
