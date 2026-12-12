import fs from 'node:fs';
import path from 'node:path';
import { isGptModel } from './history-compat.mjs';
import { imageCapabilities } from './image-compat.mjs';
import { usesChat, chatEndpointUnavailable } from './chat-compat.mjs';
import { modelStrengths, strengthLevels, PROBE_REASONING_LEVELS } from './model-strength.mjs';
import { officialModels, contextKey, rememberContexts } from './model-context.mjs';
import { atomicPrivate, overrideKey } from './settings.mjs';
import { requestWithAbort, releaseResponseBody } from './transport.mjs';
import { decodedStream, ssePackets } from './sse.mjs';

const unknown = () => ({ status: 'unknown', levels: [], highest: null, source: 'effort-requests' });
const read = (file, fallback = {}) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
function message(data) {
  if (typeof data?.error === 'string') return data.error;
  if (data?.error?.message) return data.error.message;
  if (typeof data?.message === 'string') return data.message;
  if (typeof data?.detail === 'string') return data.detail;
  const detail = data?.detail?.find?.(item => item.loc?.some?.(part => /reasoning|effort|complexity|quality/.test(part)));
  return detail ? detail.loc.join('.') + ' ' + detail.msg : '';
}
export function probeLevels(data, field = 'reasoning') {
  const detail = Array.isArray(data?.detail) && data.detail.find(item =>
    item.loc?.some?.(part => /reasoning|effort/i.test(part)));
  const error = data?.error || detail || data;
  if (error?.param && !new RegExp(field === 'reasoning' ? 'reasoning|effort' : field, 'i').test(error.param)) return [];
  const text = detail ? detail.loc.join('.') + ' ' + detail.msg : message(data);
  if (field === 'reasoning' && !error?.param && !/reasoning[_ .]?effort|level.+not supported.+valid levels/i.test(text)) return [];
  let values = error?.allowed_values || error?.supported_values || error?.supported_efforts || error?.ctx?.permitted;
  if (!Array.isArray(values)) {
    const patterns = [
      /(?:supported|allowed|valid) (?:reasoning[_ .]?)?efforts?(?:\s+are)?\s*[:=]\s*([^\n]+)/i,
      /(?:supported|allowed) values are\s*:\s*([^\n]+)/i,
      /valid (?:levels|values)\s*:\s*([^\n]+)/i,
      /reasoning[_ ]effort must be ([^\n]+)/i,
      /(?:only|must be one of)\s+([^\n]+?)\s+(?:is|are) allowed/i,
      /expected one of\s+([^\n]+)/i,
      /(?:supported|allowed) (?:values|levels)(?: are|:)\s*([^\n]+)/i,
      /input should be\s+([^\n]+)/i,
    ];
    const list = patterns.map(pattern => pattern.exec(text)?.[1]).find(Boolean);
    if (!list || !error?.param && !new RegExp(field === 'reasoning' ? 'reasoning|effort|level|variant' : field, 'i').test(text)) return [];
    const canonical = list.replace(/\([^)]*\balias(?:es)?\b[^)]*\)/gi, '');
    values = (canonical.match(/\b(?:none|off|minimal|low|standard|medium|high|hd|xhigh|max|ultra)\b/gi) || []).map(level => level.toLowerCase());
  }
  const levels = strengthLevels(values, 'probe')?.levels || [];
  return field === 'quality' ? levels : levels.filter(level => PROBE_REASONING_LEVELS.includes(level));
}

async function responseData(response) {
  if (!String(response.headers['content-type']).includes('text/event-stream')) {
    const text = await response.body.text();
    try { return JSON.parse(text); } catch { return { error: { message: text.slice(0, 1600) } }; }
  }
  let data = {};
  for await (const packet of ssePackets(decodedStream(response.body, response.headers['content-encoding']))) {
    if (packet.done) break;
    const event = packet.data;
    if (!event) continue;
    if (event.error || event.type === 'error') return { error: event.error || event };
    if (event.response) data = event.response;
    if (event.choices?.length) data = event;
    if (event.usage) data.usage = event.usage;
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(event.type)) break;
  }
  return data;
}

function requester(pool, model, signal) {
  const target = pool.target(model.id);
  let chat = usesChat({ model: target.model }, target.metadata);
  async function send({ effort, input = '1' } = {}) {
    const ms = effort ? 10000 : 90000;
    const timeout = AbortSignal.timeout(ms);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    requestSignal.throwIfAborted();
    const endpoint = chat ? '/chat/completions' : '/responses';
    const payload = chat ? { model: target.model, messages: [{ role: 'user', content: input }], max_tokens: 1, stream: false,
        ...(effort ? { reasoning_effort: effort } : {}) }
      : { model: target.model, input, max_output_tokens: 16, stream: false, store: false,
        ...(effort ? { reasoning: { effort } } : {}) };
    let response;
    try {
      response = await requestWithAbort(target.base + endpoint, { method: 'POST',
        headers: { authorization: 'Bearer ' + target.profile.apiKey, 'content-type': 'application/json', accept: 'application/json', 'accept-encoding': 'identity' },
        body: JSON.stringify(payload), dispatcher: target.dispatcher, signal: requestSignal, headersTimeout: ms, bodyTimeout: ms });
      const data = await responseData(response);
      if (!chat && chatEndpointUnavailable(response.statusCode, data, message(data))) {
        chat = true;
        releaseResponseBody(response.body);
        return send({ effort, input });
      }
      return { status: response.statusCode, data };
    } finally { releaseResponseBody(response?.body); }
  }
  return send;
}

function accepted({ status, data }) {
  return status >= 200 && status < 300 && data && !data.error &&
    (data.status === 'completed' || data.status === 'incomplete' && data.incomplete_details?.reason === 'max_output_tokens' ||
      data.choices?.some?.(choice => !choice.error && ['stop','length'].includes(choice.finish_reason)));
}

async function reasoningProbe(send) {
  const levels = [];
  for (const effort of PROBE_REASONING_LEVELS) {
    const result = await send({ effort });
    if (accepted(result)) {
      const actual = result.data.reasoning?.effort ?? result.data.reasoning_effort;
      if (!actual || actual === effort) levels.push(effort);
    } else if (![400,422].includes(result.status)) return unknown();
  }
  if (!levels.length) return unknown();
  // A gateway ignoring the field will accept even a bogus value.
  if (levels.length === PROBE_REASONING_LEVELS.length) {
    const control = await send({ effort: 'invalid_probe' });
    if (![400,422].includes(control.status)) return unknown();
    const declared = probeLevels(control.data);
    if (declared.length) return strengthLevels(levels.filter(level => declared.includes(level)), 'effort-requests');
    if (!/reasoning|effort|invalid_probe/i.test(message(control.data) + control.data?.error?.param)) return unknown();
  }
  return strengthLevels(levels, 'effort-requests');
}

export const contextTiers = [32,64,128,256,384,512,640,768,896,1000].map(k => k * 1000);
const inputCount = data => data?.usage?.input_tokens ?? data?.usage?.prompt_tokens;
export async function measuredCapacity(send) {
  // Check tokenization and usage reporting before sending any long inputs.
  const sample = await send({ input: ' x'.repeat(256) });
  const overhead = inputCount(sample.data) - 256;
  if (!accepted(sample) || !Number.isInteger(overhead) || Math.abs(overhead) > 64)
    throw new Error('接口未提供可核对的输入用量，已停止检测。');
  let low = -1, high = contextTiers.length;
  while (low + 1 < high) {
    // Start at 128K. Eight larger outcomes fit in three more decisions.
    const mid = low === -1 && high === contextTiers.length ? 2 : Math.ceil((low + high) / 2), size = contextTiers[mid];
    const result = await send({ input: ' x'.repeat(size - overhead - 16) });
    if (accepted(result)) {
      const used = inputCount(result.data);
      if (!Number.isSafeInteger(used) || Math.abs(used + 16 - size) > 8)
        throw new Error('接口未确认完整输入，可能发生截断，已保留原容量。');
      low = mid;
    } else {
      const error = result.data?.error;
      if (![400,413,422].includes(result.status) ||
          !/context_length_exceeded|context.window|maximum context length|input.too.long|too many input tokens|上下文长度/i.test(error?.code + ' ' + message(result.data)))
        throw new Error('请求失败，无法确认容量，已保留原设置。');
      high = mid;
    }
  }
  if (low < 0) throw new Error('未通过最低 32K 档位，已保留原设置。');
  return contextTiers[low];
}

export async function probeCapacity(pool, model, signal) {
  const file = path.join(pool.root, 'data/cache/model-contexts.json');
  const key = contextKey(pool.profile(model._providerId).baseUrl, model._upstreamId);
  const capacity = await measuredCapacity(requester(pool, model, signal));
  const cache = read(file, { version: 1, entries: {} });
  cache.entries[key] = { ...cache.entries[key], capacity, source: 'context-requests' };
  atomicPrivate(file, cache);
  return capacity;
}

export async function probeModels(pool, { signal } = {}) {
  const file = path.join(pool.root, 'data/cache/model-contexts.json');
  const official = officialModels(pool.root);
  const cache = rememberContexts({ file, pool, models: pool.models.filter(model => !imageCapabilities(model).known) });
  const models = pool.models.filter(model => !isGptModel(model._upstreamId) &&
    pool.saved.statuses?.some(source => source.id === model._providerId && source.ready));
  // Reserve each URL/model once, including when two profiles share a catalog.
  const pending = [], updated = new Map();
  for (const model of models) {
    const profile = pool.profile(model._providerId);
    const key = contextKey(profile.baseUrl, model._upstreamId);
    const record = cache.entries[key] ||= { capacity: null, source: 'unreported' };
    const strengths = modelStrengths(model, official, record.strengths, {});
    const override = overrideKey(profile.id, model._upstreamId);
    const configured = pool.settings.strengthOverrides[override] || {};
    const image = imageCapabilities(model).known;
    for (const field of image ? ['complexity', 'quality'] : ['reasoning']) {
      const prior = record.strengths?.[field];
      let value = strengths[field];
      if (value.status === 'unknown' || value.source === 'model-validation') {
        if (image || configured[field] || prior && !['probe', 'probe-confirmed', 'model-validation'].includes(prior.source)) continue;
        value = unknown();
        pending.push({ model, record });
      } else if (JSON.stringify(value) === JSON.stringify(prior)) continue;
      record.strengths ||= {};
      record.strengths[field] = value;
      updated.set(key, record.strengths);
    }
  }
  let next = 0;
  async function worker() {
    while (next < pending.length) {
      signal?.throwIfAborted();
      const { model, record } = pending[next++];
      try {
        record.strengths.reasoning = await reasoningProbe(requester(pool, model, signal));
      } catch { signal?.throwIfAborted(); }
    }
  }
  try {
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, worker));
  } finally {
    // Do not mark queued models as checked when the window closes mid-refresh.
    const skipped = new Set(pending.slice(next).map(item => item.record.strengths));
    if (updated.size) {
      const latest = read(file, cache);
      for (const [key, strengths] of updated) if (!skipped.has(strengths)) {
        const record = latest.entries[key] ||= cache.entries[key];
        record.strengths = strengths;
        delete record.checkedAt;
      }
      atomicPrivate(file, latest);
    }
  }
  pool.collect(pool.saved.sources);
}
