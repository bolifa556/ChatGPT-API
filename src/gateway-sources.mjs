import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { requestWithAbort as request, normalizeGatewayTransport, gatewayDispatcherFor } from './transport.mjs';
import { contextFields, contextKey } from './model-context.mjs';
import { strengthMetadataFields } from './model-strength.mjs';
import { searchProtocols } from './search-compat.mjs';
import { readSettings, settingsRevision, publicModelId, atomicPrivate, overrideKey, redact } from './settings.mjs';
import { describeError, errorDetails } from './diagnostics.mjs';

const TTL = 24 * 60 * 60 * 1000;
const fields = ['id', 'type', 'capabilities', 'supported_endpoints', 'supported_parameters', 'input_modalities', 'output_modalities', 'architecture', 'supports_websockets', 'use_responses_lite',
  'service_tiers', 'additional_speed_tiers', 'default_service_tier', 'default_reasoning_level', ...contextFields, ...strengthMetadataFields];
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const fingerprint = profile => crypto.createHash('sha256').update(profile.baseUrl + '\n' + profile.apiKey).digest('hex');
export class GatewaySources {
  constructor(root, env, { transport = 'direct', tunnelPort = 18003, baseOverride = '' } = {}) {
    this.root = root; this.env = env; this.transport = normalizeGatewayTransport(transport); this.tunnelPort = tunnelPort;
    this.baseOverride = baseOverride;
    this.agents = new Map(); this.settings = readSettings(root, env); this.revision = settingsRevision(this.settings);
    this.secrets = new Set(this.settings.providers.map(profile => profile.apiKey).filter(Boolean));
    this.file = path.join(root, 'data/cache/gateway-sources.json');
    this.saved = readJson(this.file) || { version: 1, sources: [] };
    this.models = []; this.modelsById = new Map(); this.sources = [];
    this.protocols = new WeakMap();
    this.wsCompatibilityFile = path.join(root, 'data/cache/websocket-compatibility.json');
    this.wsUnavailable = new Map();
    const savedCompatibility = readJson(this.wsCompatibilityFile);
    for (const [key, expires] of Object.entries(savedCompatibility?.unavailable || {})) {
      if (/^[a-f0-9]{64}$/.test(key) && Number.isFinite(expires) && expires > Date.now()) this.wsUnavailable.set(key, expires);
    }
    this.standardResponsesOnly = new Set();
  }
  profiles() {
    return this.settings.providers.filter(provider => provider.enabled).sort((a, b) => Number(b.id === this.settings.preferredProviderId) - Number(a.id === this.settings.preferredProviderId));
  }
  profile(id) { return this.settings.providers.find(provider => provider.id === id && provider.enabled); }
  base(profile) { return profile.id === 'default' && this.baseOverride ? this.baseOverride.replace(/\/+$/, '') : profile.baseUrl; }
  alternateBase(profile) {
    const base = this.base(profile);
    if (/\/v1$/i.test(base)) return base.slice(0, -3);
    return /\/v\d+(?:beta\d*)?$/i.test(base) ? null : base + '/v1';
  }
  identity(profile) { return fingerprint({ ...profile, baseUrl: this.base(profile) }); }
  dispatcher(profile) {
    const key = profile.baseUrl + '\n' + (profile.id === 'default' ? this.transport : 'direct');
    if (!this.agents.has(key)) {
      this.agents.set(key, gatewayDispatcherFor(profile.baseUrl, profile.id === 'default' ? this.transport : 'direct', this.tunnelPort));
    }
    return this.agents.get(key);
  }
  target(model) {
    const metadata = this.modelsById.get(model);
    const profile = this.profile(metadata?._providerId || 'default');
    if (!profile || !metadata) throw Object.assign(new Error('The selected API model or source is no longer enabled.'), { status: 400, code: 'unknown_model' });
    const modelId = metadata._upstreamId || metadata.id;
    const protocol = this.protocols.get(profile)?.get(modelId);
    return { profile, metadata: protocol ? { ...metadata, _protocol: protocol } : metadata,
      base: metadata._alternateBase ? this.alternateBase(profile) : this.base(profile), dispatcher: this.dispatcher(profile), model: modelId };
  }
  sourceKey(profile) { return profile.id + '\n' + this.identity(profile); }
  transportKey({ profile, model }) { return this.sourceKey(profile) + '\n' + model; }
  websocketUnavailable(key) {
    const id = crypto.createHash('sha256').update(key).digest('hex');
    return (this.wsUnavailable.get(id) || 0) > Date.now();
  }
  rememberWebsocketUnavailable(key) {
    const id = crypto.createHash('sha256').update(key).digest('hex');
    if (this.websocketUnavailable(key)) return;
    const now = Date.now();
    const records = [...this.wsUnavailable].filter(([, expires]) => expires > now).slice(-511);
    this.wsUnavailable = new Map([...records, [id, now + TTL]]);
    try { atomicPrivate(this.wsCompatibilityFile, { unavailable: Object.fromEntries(this.wsUnavailable) }); } catch {}
  }
  rememberChat({ profile, model }) {
    if (!this.protocols.has(profile)) this.protocols.set(profile, new Map());
    this.protocols.get(profile).set(model, 'chat');
    const saved = readJson(this.file) || this.saved;
    const source = saved.sources?.find(s => s.id === profile.id && s.fingerprint === this.identity(profile));
    const entry = source?.models.find(m => m.id === model);
    if (!entry || entry._protocol === 'chat') return;
    entry._protocol = 'chat';
    this.saved = saved;
    try { atomicPrivate(this.file, saved); } catch {} // Reuse the in-memory decision if the cache is locked.
  }
  searchProtocol({ profile, model }) {
    const record = this.saved.sources?.find(source => source.id === profile.id && source.fingerprint === this.identity(profile));
    const protocol = record?.searchProtocols?.[model];
    return searchProtocols.has(protocol) ? protocol : null;
  }
  rememberSearch({ profile, model }, protocol) {
    if (this.searchProtocol({ profile, model }) === protocol) return;
    const saved = readJson(this.file) || this.saved;
    const record = saved.sources?.find(source => source.id === profile.id && source.fingerprint === this.identity(profile));
    if (!record || !searchProtocols.has(protocol)) return;
    this.saved = saved;
    if (record.searchProtocols?.[model] === protocol) return;
    record.searchProtocols = { ...record.searchProtocols, [model]: protocol };
    // A cache-write failure must not discard an already completed search.
    try { atomicPrivate(this.file, saved); } catch {}
  }
  adoptLegacy(catalog) {
    const profile = this.profile('default');
    if (!profile || this.saved.sources.some(source => source.id === 'default') || catalog?.sourceId !== this.identity(profile)) return;
    const models = (catalog.gatewayModels?.length ? catalog.gatewayModels : (catalog.gatewayIds || []).map(id => ({ id })));
    this.saved.sources.push({ id: 'default', fingerprint: this.identity(profile), checkedAt: catalog.gatewayAt, models });
  }
  collect(records) {
    const capabilities = readJson(path.join(this.root, 'data/cache/model-contexts.json'))?.entries || {};
    const byId = new Map(), models = [], sources = [];
    for (const profile of this.profiles()) {
      const record = records.find(source => source.id === profile.id && source.fingerprint === this.identity(profile));
      if (!record || !Number.isFinite(Date.parse(record.checkedAt)) || Date.now() - Date.parse(record.checkedAt) >= TTL) continue;
      sources.push(record);
      for (const original of record.models || []) {
        const id = publicModelId(profile.id, original.id);
        if (byId.has(id)) throw new Error('Duplicate public model identity: ' + id);
        const model = { ...original, id, _providerId: profile.id, _upstreamId: original.id,
          _alternateBase: record.alternateBase === true,
          _probedStrengths: capabilities[contextKey(profile.baseUrl, original.id)]?.strengths,
          _strengthOverrides: this.settings.strengthOverrides[overrideKey(profile.id, original.id)],
          // Older caches used this extension for every native request. Keep
          // that behavior until the existing one-shot discovery identifies the
          // endpoint; newly discovered ordinary APIs get no proprietary headers.
          _nativeHeaderPrefix: record.nativeHeaderPrefix ?? 'x-bf-eh-', _nativeProxy: Boolean(record.nativeHeaderPrefix) };
        byId.set(id, model); models.push(model);
      }
    }
    this.models = models; this.modelsById = byId; this.sources = sources;
    return models;
  }
  loadCached(legacy) { this.adoptLegacy(legacy); return this.collect(this.saved.sources || []); }
  async discover({ signal } = {}) {
    signal?.throwIfAborted();
    this.settings = readSettings(this.root, this.env); this.revision = settingsRevision(this.settings);
    for (const profile of this.settings.providers) if (profile.apiKey) this.secrets.add(profile.apiKey);
    const records = [], statuses = [];
    await Promise.all(this.profiles().map(async profile => {
      const previous = (this.saved.sources || []).find(source => source.id === profile.id && source.fingerprint === this.identity(profile));
      const status = { id: profile.id, name: profile.name, fingerprint: this.identity(profile), ready: false, models: 0, checkedAt: new Date().toISOString() };
      try {
        if (!profile.apiKey || !profile.baseUrl) throw new Error('API URL or Key is missing.');
        const timeout = AbortSignal.timeout(12000);
        const fetchCatalog = base => request(base + '/models', { dispatcher: this.dispatcher(profile),
          headers: { authorization: 'Bearer ' + profile.apiKey, accept: 'application/json', 'accept-encoding': 'identity' },
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headersTimeout: 12000, bodyTimeout: 12000 });
        const base = this.base(profile), alternate = this.alternateBase(profile);
        let alternateBase = Boolean(previous?.alternateBase && alternate);
        let up = await fetchCatalog(alternateBase ? alternate : base);
        let body = await up.body.text();
        // Resolve the prefix on the read-only catalog, never by replaying a generation.
        if (alternate && ([404,405].includes(up.statusCode) || up.statusCode === 200 && /^\s*<(?:!doctype|html)/i.test(body))) {
          alternateBase = !alternateBase;
          up = await fetchCatalog(alternateBase ? alternate : base);
          body = await up.body.text();
        }
        if (up.statusCode < 200 || up.statusCode >= 300) throw Object.assign(new Error('HTTP ' + up.statusCode), { code: 'model_catalog_http_error', status: up.statusCode });
        const data = JSON.parse(body), ids = new Set();
        const models = (data.data || []).filter(item => typeof item?.id === 'string' && item.id && item.id.length <= 500 && !ids.has(item.id) && ids.add(item.id))
          .map(item => Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, item[key]])));
        if (!models.length) throw Object.assign(new Error('Gateway returned no models.'), { code: 'model_catalog_empty' });
        const nativeHeaderPrefix = Object.keys(up.headers).some(name => /^x-bifrost-/i.test(name)) ? 'x-bf-eh-' : '';
        const record = { id: profile.id, fingerprint: this.identity(profile), checkedAt: new Date().toISOString(), models, nativeHeaderPrefix };
        if (alternateBase) record.alternateBase = true;
        records.push(record); Object.assign(status, { ready: true, checkedAt: record.checkedAt, models: models.length });
      } catch (error) {
        if (signal?.aborted) return;
        status.error = redact(describeError(error), this.settings);
        status.failure = errorDetails(error, text => redact(text, this.settings));
        if (previous && Date.now() - Date.parse(previous.checkedAt) < TTL) {
          records.push(previous); Object.assign(status, { cached: true, cachedAt: previous.checkedAt, models: previous.models.length });
        }
      }
      statuses.push(status);
    }));
    signal?.throwIfAborted();
    const latest = readJson(this.file) || this.saved;
    for (const record of records) {
      const previous = latest.sources?.find(source => source.id === record.id && source.fingerprint === record.fingerprint);
      const ids = new Set(record.models.map(model => model.id));
      const protocols = Object.entries(previous?.searchProtocols || {}).filter(([model, protocol]) => ids.has(model) && searchProtocols.has(protocol));
      if (protocols.length) record.searchProtocols = Object.fromEntries(protocols);
    }
    this.saved = { version: 1, revision: this.revision, sources: records, statuses };
    atomicPrivate(this.file, this.saved); this.collect(records);
    const ordered = this.profiles().map(profile => statuses.find(status => status.id === profile.id));
    return { ready: statuses.some(status => status.ready), checkedAt: new Date().toISOString(), models: this.models.length,
      ...(statuses.some(status => status.cached) ? { cached: true } : {}), sources: ordered,
      ...(!statuses.some(status => status.ready) ? { error: statuses.map(status => status.name + ': ' + status.error).join('; ') } : {}) };
  }
  async close() { await Promise.all([...this.agents.values()].map(agent => agent.close())); }
  destroy() { for (const agent of this.agents.values()) agent.destroy(); }
}
