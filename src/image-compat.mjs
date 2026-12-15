import { requestWithAbort as request, releaseResponseBody, RESPONSE_TIMEOUTS, writeChunk, gatewayResponseHeaders } from './transport.mjs';
import { imageFormat } from './responses-images.mjs';
import { applyImageStrengths } from './model-strength.mjs';

const fail = (message, code, status = 400) => Object.assign(new Error(message), { code, status });
const ok = status => status >= 200 && status < 300;
const leaf = id => id.split('/').at(-1);
const imageFamily = id => /^(?:gpt-image(?:-|$)|dall-e(?:-|$)|imagen(?:-|\d|$)|qwen-image(?:-|$)|flux(?:[-.\d]|$)|stable-(?:diffusion|image)(?:-|$)|sdxl(?:-|$)|seedream(?:-|$)|hunyuan-image(?:-|$)|grok-imagine(?:-image|-\d|$))|^gemini-.*-image(?:-|$)/i.test(leaf(id));
const list = value => Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
const outputs = model => list(model.output_modalities ?? model.architecture?.output_modalities);

// /models often lists only IDs. Keep capability metadata when present, and
// allow an explicitly configured model for aliases with no discoverable type.
export function imageCapabilities(model) {
  const caps = model.capabilities;
  const names = caps && typeof caps === 'object' && !Array.isArray(caps)
    ? Object.keys(caps).filter(k => caps[k] === true || caps[k] && typeof caps[k] === 'object' && caps[k].enabled !== false && caps[k].supported !== false)
    : list(caps);
  const declared = [...list(model.supported_endpoints), ...names, model.model_info?.mode];
  const generation = declared.some(e => /(?:^|[/:_.-])images?[/:_.-]generations?\/?$/i.test(e));
  const editing = declared.some(e => /(?:^|[/:_.-])images?[/:_.-]edit(?:s|ing)?\/?$/i.test(e));
  if (generation || editing) return { known: true, generation, editing };
  if (model.type === 'image_edit') return { known: true, generation: false, editing: true };
  const known = model._configuredImage === true || outputs(model).includes('image') || ['image', 'image_generation'].includes(model.type) || imageFamily(model.id);
  return { known, generation: known, editing: known };
}
export function imageOnlyModel(model) {
  if (outputs(model).includes('text') || list(model.supported_endpoints).some(e => /chat|responses/i.test(e))) return false;
  return imageCapabilities(model).known;
}
function requestedImage(models, requested, nativeDefault) {
  if (!requested || requested === 'auto' || nativeDefault && requested === 'gpt-image-2') return null;
  const exact = models.find(model => model.id === requested);
  if (exact) return exact;
  const matches = models.filter(model => model._upstreamId === requested || leaf(model.id) === requested);
  if (matches.length > 1) throw fail('The image model exists at multiple API sources; specify its full source-qualified ID: ' + requested, 'ambiguous_image_model');
  return matches[0] || null;
}
export function automaticImageCandidates(models, operation, requested) {
  const capability = operation === 'edits' ? 'editing' : 'generation';
  const candidates = models.filter(m => imageCapabilities(m)[capability]);
  const exact = candidates.find(model => model.id === requested);
  if (exact?._providerId && exact._providerId !== 'default') return [exact];
  return [...candidates.filter(m => m.id === requested || leaf(m.id) === leaf(requested || '')),
    ...candidates.filter(m => m.id !== requested && leaf(m.id) !== leaf(requested || ''))];
}
export function imageCandidates(models, env, operation, requested, { nativeDefault = false } = {}) {
  const capability = operation === 'edits' ? 'editing' : 'generation';
  const explicit = requestedImage(models, requested, nativeDefault);
  if (explicit) {
    const caps = imageCapabilities(explicit);
    if (caps.known && !caps[capability]) throw fail('Selected image model does not advertise ' + operation + ': ' + explicit.id, 'unsupported_image_operation');
    return [explicit];
  }
  if (requested && requested !== 'auto' && !(nativeDefault && requested === 'gpt-image-2')) throw fail('Selected image model is not provided by this API: ' + requested, 'no_gateway_image_model');
  const configured = operation === 'edits' ? env.IMAGE_EDIT_MODEL || env.IMAGE_MODEL : env.IMAGE_MODEL;
  if (configured) {
    const model = models.find(m => m.id === configured);
    if (!model) throw fail('Configured image model is not provided by this API: ' + configured, 'no_gateway_image_model');
    const caps = imageCapabilities(model);
    if (!caps.known || caps[capability]) return [model];
    if (operation !== 'edits' || env.IMAGE_EDIT_MODEL) throw fail('Configured image model does not advertise ' + operation + ': ' + configured, 'no_gateway_image_model');
    // Editing sends the original images. Keep automatic alternatives on the selected source.
    const provider = model._providerId ?? 'default';
    return automaticImageCandidates(models.filter(m => (m._providerId ?? 'default') === provider), operation, requested);
  }
  return automaticImageCandidates(models, operation, requested);
}
export function imageModelUnavailable(status, data) {
  if (ok(status) || data?.data?.length) return false;
  const e = data?.error || data || {};
  const code = String(e.code || e.type || '');
  const message = typeof e.message === 'string' ? e.message : typeof data?.detail === 'string' ? data.detail : '';
  if (/content_policy|safety|moderation|invalid_prompt/i.test(code + ' ' + message)) return false;
  if (status === 401 || status === 404 || status === 405) return true;
  if ([400,403,429].includes(status) && /^(?:model_not_found|unknown_model|model_unavailable|model_access_denied|unsupported_model|unsupported_endpoint|endpoint_not_found|permission_denied|insufficient_quota|quota_exceeded|usage_limit_reached)$/.test(code)) return true;
  return [400,403].includes(status) && (e.param == null || e.param === 'model') &&
    /(?:model|image generation|image editing|images endpoint).*(?:not found|not available|unavailable|not supported|unsupported|no access|access denied)|(?:unknown|unsupported) model/i.test(message);
}
function imageEditNeedsMultipart(result) {
  if (result.data?.data?.length) return false;
  const error = result.data?.error || {}, code = error.code || error.type;
  if (result.status === 415) return !code || /^(unsupported_media_type|invalid_content_type|invalid_request_error)$/.test(code);
  if (result.status !== 400) return false;
  if (code && !['invalid_request_error', 'missing_required_parameter', 'missing_required_field'].includes(code)) return false;
  if (error.param && !['image', 'image[]', 'image_url'].includes(error.param)) return false;
  // Older Images endpoints reject the native JSON `images` field before
  // dispatch. Only this definitive format rejection permits one file upload.
  return /^(?:at least one image(?: or image_url)? is required|missing required parameter: ["']?image["']?\.?)$/i.test(error.message || '');
}
function responseHeaders(headers, changed = false) {
  const result = { ...headers };
  for (const name of ['connection','transfer-encoding','keep-alive']) delete result[name];
  if (changed) { delete result['content-length']; delete result['content-encoding']; result['content-type'] = 'application/json; charset=utf-8'; }
  return result;
}
async function boundedBody(stream, max = 64 * 1024 * 1024) {
  const chunks = []; let bytes = 0;
  for await (const chunk of stream) {
    bytes += chunk.length;
    if (bytes > max) { stream.destroy(); throw fail('Image response exceeds the size limit.', 'invalid_upstream_image_response', 502); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function imageBytes(reference, dispatcher, signal) {
  const match = typeof reference === 'string' && /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(reference);
  if (match) return { bytes: Buffer.from(match[2], 'base64'), type: match[1] };
  let url; try { url = new URL(reference); } catch { throw fail('Image API returned an invalid image URL.', 'invalid_upstream_image_response', 502); }
  for (let redirects = 0; redirects <= 3; redirects++) {
    if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw fail('Only HTTP(S) image URLs are supported.', 'invalid_upstream_image_response', 502);
    // Signed image URLs must never receive either the API key or ChatGPT OAuth.
    const upstream = await request(url, { dispatcher: typeof dispatcher === 'function' ? dispatcher(url.href, reference) : dispatcher,
      signal, headers: { accept: 'image/*' }, headersTimeout: 30000, bodyTimeout: 60000 });
    if ([301,302,303,307,308].includes(upstream.statusCode) && upstream.headers.location) {
      upstream.body.destroy(); url = new URL(upstream.headers.location, url); continue;
    }
    if (!ok(upstream.statusCode)) { upstream.body.destroy(); throw fail('Image download failed (HTTP ' + upstream.statusCode + ').', 'image_download_failed', 502); }
    let type = String(upstream.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type && type !== 'application/octet-stream' && !type.startsWith('image/')) { upstream.body.destroy(); throw fail('Image URL did not return an image.', 'invalid_upstream_image_response', 502); }
    const bytes = await boundedBody(upstream.body, 32 * 1024 * 1024);
    if (!type.startsWith('image/')) {
      const format = imageFormat(bytes);
      if (!format) throw fail('Image URL did not return a supported raster image.', 'invalid_upstream_image_response', 502);
      type = 'image/' + format;
    }
    return { bytes, type };
  }
  throw fail('Image URL redirected too many times.', 'image_download_failed', 502);
}
async function gatewayBody(original, model, operation, env, dispatcher, signal, resolveFile, strengths, native) {
  const payload = structuredClone(original); payload.model = model.id;
  applyImageStrengths(payload, model, strengths, native);
  // Native "auto" controls are provider defaults. Preserve explicit choices.
  if (!/^gpt-image(?:-|$)/i.test(leaf(model.id))) {
    for (const key of ['size','quality','background']) if (payload[key] === 'auto') delete payload[key];
    if (payload.background === 'opaque') delete payload.background;
  }
  if (operation === 'edits' && resolveFile) {
    const resolve = async reference => {
      if (!reference?.file_id || reference.image_url) return reference;
      const { file_id, ...fields } = reference;
      return { ...fields, image_url: await resolveFile(file_id) };
    };
    if (Array.isArray(payload.images)) {
      for (const [index, reference] of payload.images.entries()) payload.images[index] = await resolve(reference);
    }
    if (payload.mask) payload.mask = await resolve(payload.mask);
  }
  const format = env.IMAGE_EDIT_FORMAT || 'json';
  const imageOptions = { quality: payload.quality, output_format: payload.output_format };
  if (operation !== 'edits' || format === 'json') return { body: Buffer.from(JSON.stringify(payload)), contentType: 'application/json', imageOptions };
  if (format !== 'multipart') throw fail('IMAGE_EDIT_FORMAT must be json or multipart.', 'invalid_image_configuration');
  if (!Array.isArray(payload.images) || !payload.images.length) throw fail('Image editing requires image references.', 'invalid_image_request');
  if (payload.images.some(image => !image?.image_url) || payload.mask && !payload.mask.image_url) {
    throw fail('Multipart image edits require an image URL or inline image data for each reference.', 'image_reference_unavailable');
  }
  const form = new FormData();
  for (const [key,value] of Object.entries(payload)) {
    if (key === 'images' || key === 'mask') continue;
    if (value != null) form.append(key, typeof value === 'object' ? JSON.stringify(value) : String(value));
  }
  const loaded = new Map();
  const load = url => {
    if (!loaded.has(url)) loaded.set(url, imageBytes(url, dispatcher, signal));
    return loaded.get(url);
  };
  for (const [i,image] of payload.images.entries()) {
    const { bytes,type } = await load(image.image_url);
    const extension = type === 'image/jpeg' ? 'jpg' : type.split('/')[1];
    form.append(payload.images.length === 1 ? 'image' : 'image[]', new Blob([bytes], { type }), 'image-' + i + '.' + extension);
  }
  if (payload.mask) {
    const { bytes, type } = await load(payload.mask.image_url);
    form.append('mask', new Blob([bytes], { type }), 'mask.png');
  }
  const encoded = new Response(form);
  return { body: Buffer.from(await encoded.arrayBuffer()), contentType: encoded.headers.get('content-type'), imageOptions };
}
async function nativeImageResponse(data, dispatcher, signal) {
  if (!Array.isArray(data?.data) || !data.data.length) throw fail('Image API did not return image data.', 'invalid_upstream_image_response', 502);
  let changed = false;
  if (!Number.isInteger(data.created)) {
    const timestamp = Number(data.created ?? data.created_at);
    data.created = Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : Math.floor(Date.now() / 1000);
    changed = true;
  }
  for (const image of data.data) {
    if (!image || typeof image !== 'object') throw fail('Invalid image entry.', 'invalid_upstream_image_response', 502);
    if (typeof image.b64_json === 'string' && image.b64_json.startsWith('data:image/')) {
      image.b64_json = image.b64_json.replace(/^data:image\/[\w.+-]+;base64,/i, '');
      changed = true;
    }
    if (typeof image.b64_json === 'string' && image.b64_json) continue;
    if (typeof image.url !== 'string' || !image.url) throw fail('Image API returned neither b64_json nor an image URL.', 'invalid_upstream_image_response', 502);
    image.b64_json = (await imageBytes(image.url, dispatcher, signal)).bytes.toString('base64'); changed = true;
  }
  return { data,changed };
}
// Image calls are independent of the conversational model menu and adapters.
// Fallback is allowed only after a definitive rejection, never after accepted
// output, an ambiguous network failure, or a content-policy rejection.
export async function forwardImages({ req,res,url,body,operation,env,hasLogin,allowGateway = true,routing = hasLogin ? 'official' : 'custom',getModels,headersFor,targetUrl,officialDispatcher,gatewayDispatcher,imageDispatcher,imageDispatcherFor,decodeBody,resolveFile,resolveGateway,signal,log }) {
  let original; try { original = JSON.parse(body.toString('utf8')); } catch { throw fail('Images requests must contain JSON.', 'invalid_image_request'); }
  if (!original || Array.isArray(original) || typeof original !== 'object') throw fail('Invalid Images request.', 'invalid_image_request');
  // The current native image tool has no model argument and always supplies
  // gpt-image-2. Its turn header distinguishes that default from an explicit
  // model selected by an ordinary Images API caller. Never inspect the prompt.
  const nativeDefault = Boolean(req.headers['x-codex-image-turn-id']) && original.model === 'gpt-image-2';
  const nativeImage = Boolean(req.headers['x-codex-image-turn-id']);
  const links = new Map();
  const resolveNative = nativeImage && resolveFile ? id => {
    if (!links.has(id)) links.set(id, resolveFile(id));
    return links.get(id);
  } : undefined;
  const downloads = gateway => imageDispatcherFor ? (reference, original) => imageDispatcherFor(reference, gateway, original) : imageDispatcher;
  const forward = async (which, model, outgoing = { body, contentType: req.headers['content-type'] || 'application/json' }, gateway) => {
    let headers = headersFor(req.headers, which, gateway?.profile); headers['content-type'] = outgoing.contentType;
    if (which === 'gateway') {
      delete headers['x-openai-internal-codex-responses-lite'];
      headers = gatewayResponseHeaders(headers, nativeImage && /^gpt-image(?:-|$)/i.test(leaf(model)), gateway?.metadata?._nativeHeaderPrefix);
    }
    const upstream = await request(targetUrl(which, url, gateway), { method: 'POST', body: outgoing.body, headers, dispatcher: which === 'official' ? officialDispatcher : gateway?.dispatcher || gatewayDispatcher, signal, ...RESPONSE_TIMEOUTS });
    try {
      log(which + ' images operation=' + operation + ' model=' + model + ' status=' + upstream.statusCode);
      const streaming = original.stream === true && /^text\/event-stream(?:\s*;|$)/i.test(upstream.headers['content-type'] || '');
      if (ok(upstream.statusCode) && (which === 'official' || streaming)) {
        res.writeHead(upstream.statusCode, responseHeaders(upstream.headers));
        if (streaming) res.flushHeaders();
        for await (const chunk of upstream.body) { if (res.destroyed) break; await writeChunk(res, chunk); }
        res.end(); return { completed: true };
      }
      const raw = await boundedBody(upstream.body);
      const decoded = decodeBody(raw, upstream.headers['content-encoding'] || '');
      let data; try { data = JSON.parse(decoded.toString('utf8')); } catch {}
      if (which === 'gateway' && ok(upstream.statusCode)) {
        const normalized = await nativeImageResponse(data, downloads(gateway), signal);
        log('gateway image options model=' + model + ' requested=' + JSON.stringify(outgoing.imageOptions || {})
          + ' returned=' + JSON.stringify({ quality: data.quality, output_format: data.output_format }));
        res.writeHead(upstream.statusCode, responseHeaders(upstream.headers, normalized.changed));
        res.end(normalized.changed ? JSON.stringify(normalized.data) : raw); return { completed: true };
      }
      return { status: upstream.statusCode,headers: upstream.headers,raw,data };
    } finally { releaseResponseBody(upstream.body); }
  };
  if (!allowGateway || routing === 'official') {
    if (!hasLogin) throw fail('Official image generation requires ChatGPT sign-in.', 'official_sign_in_required', 401);
    const result = await forward('official', original.model);
    if (result.completed) return;
    res.writeHead(result.status, responseHeaders(result.headers)); res.end(result.raw); return;
  }
  const models = await getModels();
  const candidates = imageCandidates(models, env, operation, original.model, { nativeDefault });
  if (!candidates.length) throw fail('This custom API provides no model for image ' + (operation === 'edits' ? 'editing' : 'generation') + '. Add an image model to the API; IMAGE_MODEL / IMAGE_EDIT_MODEL can select an alias.', 'no_gateway_image_model');
  let last;
  for (const model of candidates) {
    const gateway = resolveGateway?.(model);
    const selectedModel = gateway ? { ...model, id: gateway.model } : model, settings = gateway?.env || env;
    const outgoing = await gatewayBody(original, selectedModel, operation, settings, downloads(gateway), signal, resolveNative, gateway?.strengths, nativeImage);
    let result = await forward('gateway', model.id, outgoing, gateway);
    const uploadable = image => Boolean(image?.image_url || resolveNative && image?.file_id);
    if (operation === 'edits' && outgoing.contentType === 'application/json' && Array.isArray(original.images) && original.images.length &&
        original.images.every(uploadable) && (!original.mask || uploadable(original.mask)) && imageEditNeedsMultipart(result)) {
      const multipart = await gatewayBody(original, selectedModel, operation, { ...settings, IMAGE_EDIT_FORMAT: 'multipart' }, downloads(gateway), signal, resolveNative, gateway?.strengths, nativeImage);
      log('gateway images operation=edits model=' + model.id + ' format=multipart after JSON image-field rejection');
      result = await forward('gateway', model.id, multipart, gateway);
    }
    if (result.completed) return;
    last = { ...result,model: model.id };
    if (!imageModelUnavailable(result.status, result.data)) break;
  }
  res.writeHead(last.status, responseHeaders(last.headers)); res.end(last.raw);
}
