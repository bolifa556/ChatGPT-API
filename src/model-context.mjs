import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_CONTEXT_WINDOW = 262000;
export const MAX_DEFAULT_CONTEXT_WINDOW = 500000;
export const contextFields = ['context_window', 'max_context_window', 'context_length', 'max_model_len',
  'max_input_tokens', 'max_input_length', 'max_sequence_length', 'max_context_length', 'max_context_tokens', 'contextWindow', 'maxContextWindow', 'inputTokenLimit', 'max_position_embeddings', 'input_token_limit', 'limits', 'model_info', 'architecture', 'top_provider'];
export function tokenCount(value) {
  if (typeof value === 'string') {
    const match = value.trim().replaceAll(',', '').match(/^(\d+(?:\.\d+)?)\s*([kKmM]?)$/);
    if (!match) return null;
    const exponent = { k: 3, m: 6 }[match[2].toLowerCase()] ?? 0;
    value = Number(match[1] + 'e' + exponent);
  }
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}
export function reportedCapacity(model) {
  const objects = [model, model?.limits, model?.model_info, model?.architecture, model?.top_provider, model?.capabilities];
  // Catalogs can publish the deployment limit alongside the model description.
  const deployed = tokenCount(model?.max_model_len) || tokenCount(model?.limits?.max_model_len) ||
    tokenCount(model?.model_info?.max_model_len);
  if (deployed) return deployed;
  const maxWindow = objects.map(object => tokenCount(object?.max_context_window) || tokenCount(object?.max_context_length) ||
    tokenCount(object?.max_context_tokens) || tokenCount(object?.maxContextWindow)).find(Boolean);
  const contextLength = objects.map(object => tokenCount(object?.context_length)).find(Boolean);
  const defaultWindow = objects.map(object => tokenCount(object?.context_window) || tokenCount(object?.contextWindow)).find(Boolean);
  const explicitInput = objects.flatMap(object => ['max_sequence_length', 'max_input_tokens', 'max_input_length', 'input_token_limit', 'inputTokenLimit']
    .map(key => tokenCount(object?.[key]))).filter(Boolean);
  const window = maxWindow || contextLength;
  if (explicitInput.length) return Math.min(...explicitInput, window ?? Infinity);
  return window || defaultWindow || objects.map(object => tokenCount(object?.max_position_embeddings)).find(Boolean) || null;
}
export function officialModels(root) {
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const native = read(path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'models_cache.json'));
  const saved = read(path.join(root, 'data/cache/catalog-state.json'));
  if (!Array.isArray(native.models) || !native.models.length ||
      saved.official?.length && Date.parse(saved.officialAt) > Date.parse(native.fetched_at)) return saved.official || [];
  return native.models;
}
export function contextKey(base, id) {
  const url = new URL(base);
  url.pathname = url.pathname.replace(/\/+$/, '');
  return JSON.stringify([url.href.replace(/\/$/, ''), id]);
}
function documentedCapacity(id, known) {
  const leaf = id.split('/').at(-1), prefix = id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '';
  if (/^vllm$/i.test(prefix)) return null;
  // Match specifications without rewriting the case-sensitive upstream ID or cache key.
  const alias = Object.entries(known.aliases || {}).find(([name]) => name.toLowerCase() === id.toLowerCase())?.[1];
  const entry = Object.entries(known.models || {}).find(([name]) => name.toLowerCase() === (alias || leaf).toLowerCase())?.[1];
  return entry && { capacity: tokenCount(entry.tokens), source: entry.source, ...(alias ? { aliasOf: alias } : {}) };
}
export function rememberContexts({ file, base, models, official = [], known = {}, write }) {
  let saved; try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
  const cache = saved?.version === 1 && saved.entries && !Array.isArray(saved.entries)
    ? saved : { version: 1, entries: {} };
  let changed = false;
  for (const model of models) {
    const key = contextKey(base, model.id), previous = cache.entries[key];
    const documented = documentedCapacity(model.id, known);
    const fallback = ['unreported', 'probe-fallback', 'default-context-window'].includes(previous?.source);
    let found, capacity = reportedCapacity(model);
    if (capacity) found = { capacity, source: 'gateway-model-metadata' };
    if (!found && previous?.source === 'gateway-model-metadata' && tokenCount(previous.capacity)) continue;
    const leaf = model.id.split('/').at(-1);
    if (!found && (/^gpt(?:-|\d)/i.test(leaf) || /^gpt\//i.test(model.id))) {
      const native = official.find(item => item.slug?.toLowerCase() === leaf.toLowerCase());
      capacity = tokenCount(native?.max_context_window);
      if (capacity) found = { capacity, source: 'native-model-catalog-max' };
    }
    if (!found && previous?.source !== 'native-model-catalog-max' && documented?.capacity) found = documented;
    if (!found && previous && tokenCount(previous.capacity) && !fallback) continue;
    const next = found || { capacity: DEFAULT_CONTEXT_WINDOW, source: 'default-context-window' };
    if (Object.entries(next).every(([field, value]) => previous?.[field] === value)) continue;
    const { aliasOf, ...savedFields } = previous || {};
    cache.entries[key] = { ...savedFields, ...next };
    changed = true;
  }
  if (changed) {
    if (write) write(file, cache);
    else {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = file + '.' + process.pid + '.tmp';
      fs.writeFileSync(temporary, JSON.stringify(cache, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, file);
    }
  }
  return cache;
}
export function applyContext(model, record, { override, capacity } = {}) {
  const known = tokenCount(capacity) || tokenCount(record?.capacity) || DEFAULT_CONTEXT_WINDOW;
  const limit = tokenCount(override) || Math.min(known, MAX_DEFAULT_CONTEXT_WINDOW);
  model.context_window = limit;
  model.max_context_window = limit;
  // Let the native client derive its compaction threshold from this model's window.
  model.auto_compact_token_limit = null;
  return model;
}
