import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { validStrength } from './model-strength.mjs';

export const settingsPath = root => path.join(root, 'data/providers.json');
export function readEnvFile(file) {
  let text; try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
  return Object.fromEntries(text.replace(/^\uFEFF/, '').split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#') && line.indexOf('=') > 0)
    .map(line => { const at = line.indexOf('='); return [line.slice(0, at).trim(), line.slice(at + 1).trim()]; }));
}
export function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) throw new Error('请输入有效的 API 基础 URL。');
  let text = value.trim().replace(/\/+$/, '').replace(/\/(?:models|responses(?:\/compact)?|chat\/completions|images\/(?:generations|edits))$/i, '');
  let url; try { url = new URL(text); } catch { throw new Error('API 基础 URL 必须以 http:// 或 https:// 开头。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('API URL 不得包含账号密码、查询参数或片段。');
  // An explicit path belongs to the supplied API. Only a bare origin needs the
  // conventional OpenAI prefix; /custom/v2 must never become /custom/v2/v1.
  if (!url.pathname || url.pathname === '/') text += '/v1';
  return text;
}
export function atomicPrivate(file, value, { durable = false, temporaryPath } = {}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) + '\n';
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) throw new Error('Refusing to replace a symbolic link: ' + file);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = temporaryPath || file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600 });
    if (durable) { const fd = fs.openSync(temporary, 'r+'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
    for (let attempt = 0; ; attempt++) {
      try { fs.renameSync(temporary, file); break; }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 2) throw error;
        // A short-lived Windows reader or antivirus handle can deny replacement.
        // Preserve atomicity instead of truncating the live JSON file.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 8 * (attempt + 1));
      }
    }
    if (process.platform !== 'win32') fs.chmodSync(file, 0o600);
    if (durable && process.platform !== 'win32') {
      const directory = fs.openSync(path.dirname(file), 'r');
      try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
    }
  }
  finally { try { fs.unlinkSync(temporary); } catch {} }
}
export const settingsRevision = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const overrideKey = (providerId, modelId) => JSON.stringify([providerId, modelId]);
const shortText = (value, fallback, max = 100) => typeof value === 'string' && value.trim() && !/[\r\n\0]/.test(value) && value.trim().length <= max ? value.trim() : fallback;
export function normalizeSettings(value, previous, { allowEmpty = false } = {}) {
  if (!value || value.version !== 1 || !Array.isArray(value.providers) || value.providers.length > 32) throw new Error('API 来源配置格式无效，最多可添加 32 个来源。');
  const ids = new Set();
  const providers = value.providers.map(item => {
    const id = item?.id;
    if (typeof id !== 'string' || !/^(?:default|p_[a-z0-9]{8,32})$/.test(id) || ids.has(id)) throw new Error('API 来源标识无效或重复。');
    ids.add(id);
    const old = previous?.providers?.find(provider => provider.id === id);
    const apiKey = typeof item.apiKey === 'string' && item.apiKey.trim() ? item.apiKey.trim() : old?.apiKey || '';
    if ((!apiKey && !allowEmpty) || apiKey.length > 8192 || /[\r\n\0]/.test(apiKey)) throw new Error('请为每个 API 来源填写有效的 Key；已有 Key 留空即可保留。');
    const baseUrl = allowEmpty && !item.baseUrl ? '' : normalizeBaseUrl(item.baseUrl);
    return { id, name: shortText(item.name, id === 'default' ? '默认 API' : '自定义 API'), baseUrl, apiKey, enabled: item.enabled !== false,
      imageModel: shortText(item.imageModel, '', 300), imageEditModel: shortText(item.imageEditModel, '', 300), imageEditFormat: item.imageEditFormat === 'multipart' ? 'multipart' : 'json' };
  });
  if (!allowEmpty && !providers.some(provider => provider.enabled)) throw new Error('请至少启用一个 API 来源。');
  const overrides = value.contextOverrides ?? {};
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides) || Object.keys(overrides).length > 2000) throw new Error('模型上下文配置无效。');
  const contextOverrides = {};
  for (const [key, raw] of Object.entries(overrides)) {
    let identity; try { identity = JSON.parse(key); } catch { throw new Error('模型上下文标识无效。'); }
    if (!Array.isArray(identity) || identity.length !== 2 || !ids.has(identity[0]) || typeof identity[1] !== 'string' || identity[1].length > 500) throw new Error('模型上下文来源无效。');
    if (raw === '' || raw === null || raw === 0) continue;
    const limit = Number(raw);
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('当前配置应为正整数 tokens。');
    contextOverrides[key] = limit;
  }
  const modelCapacities = {};
  const strengthOverrides = {};
  for (const [name, output] of [['modelCapacities', modelCapacities], ['strengthOverrides', strengthOverrides]]) {
    const entries = value[name] ?? previous?.[name] ?? {};
    if (!entries || typeof entries !== 'object' || Array.isArray(entries) || Object.keys(entries).length > 2000) throw new Error('模型能力配置无效。');
    for (const [key, raw] of Object.entries(entries)) {
      let identity; try { identity = JSON.parse(key); } catch { throw new Error('模型能力标识无效。'); }
      if (!Array.isArray(identity) || identity.length !== 2 || !ids.has(identity[0]) || typeof identity[1] !== 'string' || !identity[1] || identity[1].length > 500) throw new Error('模型能力来源无效。');
      if (name === 'modelCapacities') {
        if (!Number.isSafeInteger(raw) || raw < 1) throw new Error('已知容量应为正整数 tokens。');
        output[key] = raw;
        continue;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('思考档位配置无效。');
      const fields = {};
      for (const [field, levels] of Object.entries(raw)) {
        if (!['reasoning', 'complexity', 'quality'].includes(field) || !Array.isArray(levels) || !levels.length || levels.length > 32 || levels.some(level => !validStrength(level))) throw new Error('思考与画质档位应填写英文档位列表。');
        fields[field] = [...new Set(levels)];
      }
      if (Object.keys(fields).length) output[key] = fields;
    }
  }
  const preferredProviderId = providers.some(provider => provider.id === value.preferredProviderId && provider.enabled)
    ? value.preferredProviderId : providers.find(provider => provider.enabled)?.id || providers[0]?.id || 'default';
  const legacy = providers.find(provider => provider.id === preferredProviderId);
  const selectedImage = Object.hasOwn(value, 'defaultImageModel') ? value.defaultImageModel
    : previous && Object.hasOwn(previous, 'defaultImageModel') ? previous.defaultImageModel
    : legacy?.imageModel ? { providerId: legacy.id, modelId: legacy.imageModel } : null;
  let defaultImageModel = null;
  if (selectedImage != null) {
    if (typeof selectedImage !== 'object' || Array.isArray(selectedImage) || !ids.has(selectedImage.providerId)
      || typeof selectedImage.modelId !== 'string' || !selectedImage.modelId.trim() || selectedImage.modelId.length > 500 || /[\r\n\0]/.test(selectedImage.modelId)) {
      throw new Error('默认生图模型无效，请从模型列表重新选择。');
    }
    defaultImageModel = { providerId: selectedImage.providerId, modelId: selectedImage.modelId.trim() };
  }
  const imageRouting = value.imageRouting ?? previous?.imageRouting ?? (defaultImageModel || legacy?.imageModel ? 'custom' : 'official');
  if (!['official', 'custom'].includes(imageRouting)) throw new Error('请选择官方或自定义生图设置。');
  const customImageTool = imageRouting === 'custom' && (value.customImageTool ?? previous?.customImageTool) === true;
  const selections = value.imageStrengths ?? previous?.imageStrengths ?? {};
  if (!selections || typeof selections !== 'object' || Array.isArray(selections) || Object.keys(selections).length > 2000) throw new Error('图片强度设置无效。');
  const imageStrengths = {};
  for (const [key, choice] of Object.entries(selections)) {
    let identity; try { identity = JSON.parse(key); } catch { throw new Error('图片强度模型标识无效。'); }
    if (!Array.isArray(identity) || identity.length !== 2 || !ids.has(identity[0]) || typeof identity[1] !== 'string' || !identity[1] || identity[1].length > 500
      || !choice || typeof choice !== 'object' || Array.isArray(choice) || Object.keys(choice).some(name => !['complexity', 'quality'].includes(name))) throw new Error('图片强度设置无效。');
    const selected = {};
    for (const field of ['complexity', 'quality']) if (choice[field] != null && choice[field] !== '' && choice[field] !== 'auto') {
      if (!validStrength(choice[field])) throw new Error('图片强度档位无效。');
      selected[field] = choice[field];
    }
    if (Object.keys(selected).length) imageStrengths[key] = selected;
  }
  // Speed belongs to the native client's per-turn setting. Obsolete console
  // preferences are deliberately ignored, including when loading old files.
  return { version: 1, providers, preferredProviderId, defaultImageModel, imageRouting, customImageTool, contextOverrides, modelCapacities, strengthOverrides, imageStrengths };
}
export function readSettings(root, env = readEnvFile(path.join(root, 'data/.env'))) {
  const file = settingsPath(root);
  if (fs.existsSync(file)) {
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return normalizeSettings(value, undefined, { allowEmpty: emptyApiSettings(value) });
  }
  return normalizeSettings({ version: 1, providers: [{ id: 'default', name: '默认 API', baseUrl: env.BASE_URL || '', apiKey: env.API_KEY || '', enabled: true,
    imageModel: env.IMAGE_MODEL, imageEditModel: env.IMAGE_EDIT_MODEL, imageEditFormat: env.IMAGE_EDIT_FORMAT }], contextOverrides: {}, preferredProviderId: 'default' }, undefined, { allowEmpty: true });
}
function emptyApiSettings(value) {
  return Array.isArray(value?.providers) && value.providers.every(provider => !provider.baseUrl && !provider.apiKey);
}
export function publicSettings(value) {
  return { ...value, revision: settingsRevision(value), providers: value.providers.map(({ apiKey, ...provider }) => ({ ...provider, keyConfigured: Boolean(apiKey) })) };
}
export function userApiSettings(root, env = readEnvFile(path.join(root, 'data/.env'))) {
  const settings = readSettings(root, env);
  const profile = settings.providers.find(item => item.id === settings.preferredProviderId && item.enabled);
  return profile ? { ...env, BASE_URL: profile.baseUrl, API_KEY: profile.apiKey } : { ...env };
}
export function initializeDeferredSettings(root) {
  const file = path.join(root, 'data/.env');
  if (!fs.existsSync(file)) atomicPrivate(file, 'BASE_URL=\nAPI_KEY=\nSHIM_HOST=127.0.0.1\nSHIM_PORT=8102\nGATEWAY_TRANSPORT=direct\n');
}
export function requireApiConfiguration(root, env = readEnvFile(path.join(root, 'data/.env'))) {
  const settings = readSettings(root, env);
  if (!settings.providers.some(profile => profile.enabled && profile.baseUrl && profile.apiKey)) {
    throw Object.assign(new Error('尚未配置 API。请打开“ChatGPT API 控制台”填写 API 地址和 Key，保存后重新打开 API 入口。'), { code: 'api_not_configured' });
  }
  return settings;
}
export function saveSettings(root, value, env) {
  const previous = readSettings(root, env);
  if (value.revision && value.revision !== settingsRevision(previous)) throw Object.assign(new Error('配置已被另一个窗口修改，请重新载入后再保存。'), { status: 409 });
  // Official-only users must be able to choose a history provider without
  // adding an API key. Partial API entries still receive normal validation.
  const normalized = normalizeSettings(value, previous, { allowEmpty: emptyApiSettings(previous) && emptyApiSettings(value) });
  atomicPrivate(settingsPath(root), normalized);
  // The legacy helper authenticates only to our local bridge. Keep its existing
  // bootstrap credential stable while running; initialize it on a fresh install.
  const envFile = path.join(root, 'data/.env'), bootstrap = readEnvFile(envFile);
  const profile = normalized.providers.find(item => item.id === normalized.preferredProviderId);
  if ((!bootstrap.BASE_URL || !bootstrap.API_KEY) && profile?.baseUrl && profile.apiKey) {
    const fields = { ...bootstrap, BASE_URL: profile.baseUrl, API_KEY: profile.apiKey, SHIM_HOST: '127.0.0.1', SHIM_PORT: bootstrap.SHIM_PORT || '8102', GATEWAY_TRANSPORT: bootstrap.GATEWAY_TRANSPORT || 'direct' };
    atomicPrivate(envFile, Object.entries(fields).map(([key, val]) => key + '=' + val).join('\n') + '\n');
  }
  return normalized;
}
export function syncLegacySettings(root, baseUrl, apiKey) {
  if (!fs.existsSync(settingsPath(root))) return;
  const previous = readSettings(root), id = previous.preferredProviderId;
  const normalized = normalizeSettings({ ...previous, providers: previous.providers.map(provider => provider.id === id ? { ...provider, baseUrl, apiKey } : provider) }, previous);
  atomicPrivate(settingsPath(root), normalized);
}
export function redact(text, value, extra = []) {
  for (const key of [...(value?.providers || []).map(provider => provider.apiKey), ...extra].filter(Boolean)) text = String(text).replaceAll(key, '[redacted]');
  return String(text);
}
export const publicModelId = (providerId, modelId) => providerId === 'default' ? modelId : '@' + providerId + '/' + modelId;

// Temporary native client configuration for the macOS and Linux launchers.
// Never replace a user-owned server or extend an inline TOML map.
export function imageToolConfig(ctx, port, original) {
  if (/\bchatgpt_api_images\b|\bmcp_servers["']?\s*=/.test(original) || !fs.existsSync(settingsPath(ctx.root))) return null;
  if (!readSettings(ctx.root).customImageTool) return null;
  const name = 'mcp_servers.chatgpt_api_images';
  const args = [path.join(ctx.root, 'src/image-tool.mjs'), String(port), path.join(ctx.home, 'generated_images/chatgpt-api')];
  return { name, body: ['[' + name + ']', 'command = ' + JSON.stringify(ctx.node),
    'args = ' + JSON.stringify(args), 'tool_timeout_sec = 900', '', ''].join('\n') };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv[2] !== 'sync-legacy') throw new Error('Unknown settings command.');
    const root = path.resolve(process.argv[3]);
    const env = readEnvFile(path.join(root, 'data/.env'));
    syncLegacySettings(root, env.BASE_URL, env.API_KEY);
  } catch (error) { console.error('无法同步 API 来源设置：' + error.message); process.exitCode = 1; }
}
