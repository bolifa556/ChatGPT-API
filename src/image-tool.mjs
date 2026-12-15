// Opt-in stdio MCP server. Only the launcher router knows the upstream URL,
// model and credentials. Never accept paths or request options from the model.
import path from 'node:path';
import readline from 'node:readline';
import { request } from 'undici';
import { RESPONSE_TIMEOUTS, releaseResponseBody } from './transport.mjs';
import { saveGeneratedImage } from './responses-images.mjs';

const [, , port, directory] = process.argv;
if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535 || !path.isAbsolute(directory)) {
  throw new Error('Expected a local router port and an absolute image directory.');
}
const endpoint = 'http://127.0.0.1:' + port + '/v1/images/generations';
const tool = {
  name: 'generate_image',
  description: 'Generate one new image from a text prompt using the configured custom Images API. May incur charges. Returns the image and its local display path. Does not edit files.',
  inputSchema: { type: 'object', properties: { prompt: { type: 'string', minLength: 1, maxLength: 32000 } },
    required: ['prompt'], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
};
const failed = text => ({ isError: true, content: [{ type: 'text', text }] });

async function generate(args, signal) {
  if (typeof args?.prompt !== 'string' || !args.prompt.trim() || args.prompt.length > 32000 || Object.keys(args).length !== 1) {
    return failed('Provide a single, non-empty image prompt (at most 32000 characters).');
  }
  const response = await request(endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-chatgpt-api-image-tool': '1' },
    body: JSON.stringify({ prompt: args.prompt, n: 1 }), signal, ...RESPONSE_TIMEOUTS,
  });
  try {
    if (response.statusCode !== 200) return failed('Custom Images API returned HTTP ' + response.statusCode + '. No retry made.');
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 64 * 1024 * 1024) return failed('Image response exceeds the size limit.');
      chunks.push(chunk);
    }
    const { data } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!Array.isArray(data) || data.length !== 1) return failed('Expected one image from the Images API.');
    signal.throwIfAborted();
    const result = data[0].b64_json;
    const { file, format } = saveGeneratedImage(directory, result);
    return { content: [{ type: 'text', text: 'Generated image: ' + file.replaceAll('\\', '/') },
      { type: 'image', data: result, mimeType: 'image/' + format }] };
  } finally { releaseResponseBody(response.body); }
}

const active = new Map();
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const lines = readline.createInterface({ input: process.stdin });
lines.on('close', () => { for (const controller of active.values()) controller.abort(); });
lines.on('line', async line => {
  let rpc;
  try { rpc = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (rpc?.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
    return send({ id: null, error: { code: -32600, message: 'Invalid request' } });
  }
  const { method, params, id } = rpc;
  if (method === 'notifications/cancelled') { active.get(params?.requestId)?.abort(); return; }
  if (id == null) return;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return send({ id: null, error: { code: -32600, message: 'Invalid request id' } });
  if (method === 'initialize') return send({ id, result: {
    protocolVersion: ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'].includes(params?.protocolVersion)
      ? params.protocolVersion : '2025-11-25',
    capabilities: { tools: {} }, instructions: tool.description,
    serverInfo: { name: 'chatgpt_api_images', version: '1.0.0' },
  } });
  if (method === 'ping') return send({ id, result: {} });
  if (method === 'tools/list') return send({ id, result: { tools: [tool] } });
  if (method !== 'tools/call') return send({ id, error: { code: -32601, message: 'Method not found' } });
  if (params?.name !== tool.name || active.has(id)) return send({ id, error: { code: -32602, message: 'Invalid tool call' } });
  const controller = new AbortController();
  active.set(id, controller);
  try {
    const result = await generate(params.arguments, controller.signal);
    if (!controller.signal.aborted) send({ id, result });
  } catch (error) {
    if (!controller.signal.aborted) send({ id, result: failed(error.code === 'image_storage_unavailable'
      ? 'The image could not be saved.' : 'Image request failed or returned invalid image data. No retry made.') });
  } finally { active.delete(id); }
});
