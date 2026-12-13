// Desktop wire compatibility. This module never executes model-generated input.
import { createHash } from 'node:crypto';
import { portableReasoning, mergeTools, applyConfigurationUpdate } from './history-compat.mjs';

export const MAX_EVENT_BYTES = 16 * 1024 * 1024;
const hash = value => createHash('sha256').update(value).digest('hex');
export function validateNonGptCompaction(payload) {
  // A remote compaction control item must not become a generation request.
  if (Array.isArray(payload?.input) && payload.input.some(item => item?.type === 'compaction_trigger')) {
    throw Object.assign(new Error('This conversation is still using the OpenAI remote-compaction provider with a non-GPT model. Fully exit ChatGPT and reopen chatgpt-api to apply the native text-compaction provider repair. No compaction request was sent to the model.'), { status: 400, code: 'incompatible_compaction_provider' });
  }
}
export function alias(name, namespace) {
  const value = (namespace || '') + '/' + name;
  return 'cx_' + value.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 36) + '_' + hash(value).slice(0, 12);
}
const prefixes = { message: 'msg_', reasoning: 'rs_gateway_', function_call: 'fc_', custom_tool_call: 'ctc_', web_search_call: 'ws_' };
function safeId(id, type, prefix = prefixes[type]) {
  if (!prefix || typeof id !== 'string' || id.startsWith(prefix)) return id;
  const suffix = id.replace(/^[a-zA-Z0-9]+_/, '');
  return prefix + (/^[a-zA-Z0-9_-]{1,80}$/.test(suffix) ? suffix : hash(id).slice(0, 48));
}
export class NonGptAdapter {
  constructor(original, { preserveReasoning = false, reasoningModel = original.model } = {}) {
    this.original = original;
    this.preserveReasoning = preserveReasoning;
    this.reasoningPrefix = reasoningModel ? 'rs_gateway_' + hash(reasoningModel).slice(0, 12) + '_' : 'rs_gateway_';
    this.mapping = new Map();
    this.names = new Map();
    this.ids = new Map();
    this.stats = { customTools: 0, namespaceTools: 0, carriersRemoved: 0, configurationsApplied: 0, reasoningSkipped: 0, reasoningConverted: 0, reasoningPreserved: 0, callsRestored: 0, argumentErrors: 0, idsCorrected: 0 };
  }
  register(name, namespace, custom) {
    if (typeof name !== 'string' || !name) throw new Error('Tool name is missing');
    const key = custom || namespace ? alias(name, namespace) : name;
    const meta = { name, namespace, custom };
    const existing = this.mapping.get(key);
    if (existing && (existing.name !== name || existing.namespace !== namespace || existing.custom !== custom)) throw new Error('Ambiguous tool definition');
    this.mapping.set(key, meta);
    // Some gateways return the original name instead of the wire alias.
    // A short name shared by multiple namespaces must never pick one by order.
    for (const label of namespace ? [name, namespace + '.' + name] : [name]) {
      const previous = this.names.get(label);
      this.names.set(label, previous === undefined || previous === key ? key : null);
    }
    return key;
  }
  resolve(name, namespace) {
    if (typeof name !== 'string' || !name) return;
    const exact = this.mapping.get(name);
    if (exact && (!namespace || exact.namespace === namespace)) return name;
    const label = namespace && !name.startsWith(namespace + '.') ? namespace + '.' + name : name;
    if (this.names.has(label)) return this.names.get(label) ?? undefined;
    // Codex displays root tools under functions, even when no namespace is sent.
    if (label.startsWith('functions.')) {
      const root = label.slice('functions.'.length);
      const key = this.mapping.has(root) ? root : this.names.get(root);
      if (key && !this.mapping.get(key).namespace) return key;
    }
  }
  historyName(name, namespace, custom) {
    const key = this.resolve(name, namespace);
    if (key && (custom === undefined || this.mapping.get(key).custom === custom)) return key;
    // Historical definitions are not permission to restore tools in this turn.
    return namespace || custom ? alias(name, namespace) : name;
  }
  tools(values, namespace) {
    return values.flatMap(original => {
      const t = structuredClone(original);
      if (t.type === 'namespace') return this.tools(t.tools || [], [namespace, t.name].filter(Boolean).join('.'));
      if (t.type === 'custom') {
        this.stats.customTools++;
        let description = t.description || '';
        if (t.format?.type === 'grammar' && t.format.definition) description += (description ? '\n' : '') + t.format.definition;
        return [{ type: 'function', name: this.register(t.name, namespace || t.namespace, true), description,
          parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false } }];
      }
      if (t.type === 'function') {
        if (namespace || t.namespace) this.stats.namespaceTools++;
        t.name = this.register(t.name, namespace || t.namespace, false);
        delete t.namespace;
      }
      return [t];
    });
  }
  choice(original) {
    if (!original || typeof original !== 'object') return original;
    const value = structuredClone(original);
    if (Array.isArray(value.tools)) value.tools = value.tools.map(t => this.choice(t));
    if (value.name && ['function', 'custom'].includes(value.type)) {
      const key = this.historyName(value.name, value.namespace, value.type === 'custom');
      if (this.mapping.has(key)) { value.type = 'function'; value.name = key; delete value.namespace; }
    }
    return value;
  }
  request({ releaseOriginal = false } = {}) {
    const original = this.original;
    if (releaseOriginal) this.original = null;
    validateNonGptCompaction(original);
    const data = releaseOriginal ? { ...original } : structuredClone(original);
    let hasCheckpoint = false;
    const carriers = [], removedIds = new Set(), renames = new Map();
    if (Array.isArray(data.input)) {
      data.input = data.input.flatMap(value => {
        // These translations edit the item envelope. Keep its message text,
        // attachment data and unchanged nested values shared until encoding.
        let item = value;
        if (releaseOriginal && item && typeof item === 'object') item = Array.isArray(item) ? [...item] : { ...item };
        // Side chats carry earlier agent replies in a native envelope.
        // Preserve the original in the history cache for a later switch back.
        if (item?.type === 'agent_message') {
          const body = item.content ?? item.text ?? item.message?.content ?? item.message ?? item.body;
          const parts = Array.isArray(body) ? body : [body];
          // Codex delivers inter-agent mail as input to the receiving agent.
          // NEW_TASK can put the literal task in a separate encrypted_content
          // part. Only unwrap that slot in addressed agent mail, never reasoning.
          const mail = typeof item.author === 'string' && item.author.startsWith('/') &&
            typeof item.recipient === 'string' && item.recipient.startsWith('/');
          const type = mail ? 'input_text' : 'output_text';
          const content = parts.map(part => {
            if (typeof part === 'string') return { type, text: part };
            if (mail && part?.type === 'encrypted_content') return { type, text: part.encrypted_content };
            return ['text', 'input_text', 'output_text'].includes(part?.type) ? { ...part, type } : part;
          });
          if (content.length && content.every(part => part?.type === type && typeof part.text === 'string'))
            return [{ type: 'message', role: mail ? 'user' : 'assistant', content,
              ...(!mail && item.id && { id: item.id }), ...(!mail && item.phase && { phase: item.phase }) }];
        }
        if (item?.type === 'compaction') {
          // Only the GPT path can reuse the opaque bytes. Keep a public
          // summary in its original position, never promote it to instructions.
          hasCheckpoint = true;
          if (item.id) removedIds.add(item.id);
          const summary = item.summary ?? item.content ?? item.text;
          const content = (Array.isArray(summary) ? summary : [summary])
            .map(part => typeof part === 'string' ? part : part?.text)
            .filter(text => typeof text === 'string' && text.trim())
            .map(text => ({ type: 'output_text', text }));
          return content.length ? [{ type: 'message', role: 'assistant', content }] : [];
        }
        if (item?.type === 'configuration_update') {
          // Native GPT keeps these controls in history for prompt caching.
          // Other protocols express the effective settings on the request.
          // Apply them in order to this outgoing copy, never as chat text.
          applyConfigurationUpdate(data, item);
          this.stats.configurationsApplied++;
        } else if (item?.type === 'additional_tools') {
          carriers.push(...(item.tools || [])); this.stats.carriersRemoved++;
        } else if (item?.type === 'reasoning') {
          if (this.preserveReasoning && original.model && item.id?.startsWith(this.reasoningPrefix)) {
            item.summary ??= [];
            this.stats.reasoningPreserved++;
            return [item];
          }
          // Foreign summaries keep their reasoning role and block boundaries.
          // Only the source-specific ID and encrypted bytes are discarded.
          if (item.id) removedIds.add(item.id);
          const reasoning = portableReasoning(item);
          if (reasoning) { this.stats.reasoningConverted++; return [reasoning]; }
          this.stats.reasoningSkipped++;
        } else return [item];
        if (item.id) removedIds.add(item.id);
        return [];
      });
      if (removedIds.size) data.input = data.input.filter(x => !(x?.type === 'item_reference' && removedIds.has(x.id)));
      if (hasCheckpoint && !data.input.some(item => item?.role === 'user' && item.content?.length ||
          ['custom_tool_call_output','function_call_output'].includes(item?.type))) {
        throw Object.assign(new Error('Restore readable context by sending a message with the next task. The GPT checkpoint contains no portable request.'), { status: 400, code: 'incompatible_compacted_history' });
      }
    }
    if (carriers.length || data.tools) data.tools = this.tools(mergeTools([...carriers, ...(data.tools || [])]));
    if (data.reasoning && Object.hasOwn(data.reasoning, 'context')) {
      data.reasoning = { ...data.reasoning };
      delete data.reasoning.context;
    }
    const history = Array.isArray(data.input) ? data.input : [];
    const references = new Set(), outputs = new Set();
    for (const item of history) {
      if (item?.type === 'item_reference') references.add(item.id);
      if (item?.type === 'function_call_output' || item?.type === 'custom_tool_call_output') outputs.add(item.call_id);
    }
    let orphaned;
    const lastUser = history.findLast(item => item?.role === 'user');
    let earlierTurn = Boolean(lastUser);
    for (const item of history) {
      if (!item || typeof item !== 'object') continue;
      if (item === lastUser) earlierTurn = false;
      const originalId = item.id;
      delete item.internal_chat_message_metadata_passthrough;
      if (item.type === 'custom_tool_call') {
        item.type = 'function_call'; item.name = this.historyName(item.name, item.namespace, true);
        let input = item.input;
        if (input === undefined && typeof item.arguments === 'string') input = this.raw(item.arguments);
        if (typeof input !== 'string') throw Object.assign(new Error('Historical custom tool input must be a string.'), { status: 400, code: 'invalid_tool_input' });
        item.arguments = JSON.stringify({ input });
        delete item.input; delete item.namespace; delete item.id;
      } else if (item.type === 'custom_tool_call_output') {
        item.type = 'function_call_output'; delete item.id;
      } else if (item.type === 'function_call') {
        const key = this.resolve(item.name, item.namespace);
        let name = this.historyName(item.name, item.namespace, false);
        // Older clients recorded some returned custom wrappers as ordinary
        // functions. Never replay an unanswered wrapper as a pending tool.
        if (key && this.mapping.get(key).custom) {
          let input;
          try { input = JSON.parse(item.arguments)?.input; } catch {}
          if (typeof input === 'string') {
            if (earlierTurn && item.name !== key && item.call_id && item.status === 'completed' && !outputs.has(item.call_id) &&
                !outputs.has(undefined) && !references.has(item.id)) {
              (orphaned ??= new Set()).add(item);
              continue;
            }
            name = key;
          }
        }
        if (item.namespace || name !== item.name) { item.name = name; delete item.namespace; delete item.id; }
      } else if (item.type === 'message' && item.id) item.id = safeId(item.id, 'message');
      if (originalId && !item.id && references.has(originalId) && ['function_call', 'function_call_output'].includes(item.type))
        item.id = safeId(originalId, item.type, item.type === 'function_call' ? 'fc_' : 'fco_');
      if (originalId && item.id && originalId !== item.id) renames.set(originalId, item.id);
      if (item.type === 'function_call_output' && item.name) {
        item.name = this.historyName(item.name, item.namespace); delete item.namespace;
      }
    }
    if (orphaned) data.input = history.filter(item => !orphaned.has(item));
    if (renames.size) data.input = data.input.map(item => item?.type === 'item_reference' && renames.has(item.id) ? { ...item, id: renames.get(item.id) } : item);
    if (data.tool_choice) data.tool_choice = this.choice(data.tool_choice);
    return data;
  }
  raw(argumentsText) {
    try {
      const value = JSON.parse(argumentsText).input;
      if (typeof value !== 'string') throw new Error('input must be a string');
      return value;
    } catch {
      this.stats.argumentErrors++;
      throw Object.assign(new Error('Upstream custom tool arguments must be a JSON object with a string input field.'), { status: 502, code: 'invalid_upstream_tool_arguments' });
    }
  }
  item(original, { partial = false, unfinished = false } = {}) {
    if (!original || typeof original !== 'object') return original;
    let item = { ...original };
    if (item.type === 'reasoning') item.summary ??= [];
    // Some Responses gateways attach an empty reasoning-only placeholder to
    // message items. It is not a message field and contains no conversation data.
    else if (Array.isArray(item.summary) && !item.summary.length) delete item.summary;
    if (item.type === 'function_call' && item.arguments && typeof item.arguments === 'object')
      item.arguments = JSON.stringify(item.arguments);
    const meta = item.type === 'function_call' && this.mapping.get(this.resolve(item.name, item.namespace));
    // An unfinished wrapper retains its raw function-call form. Its arguments
    // cannot yet be decoded into a complete native custom-tool input.
    if (meta && !(meta.custom && (unfinished || ['incomplete', 'failed', 'cancelled'].includes(item.status)))) {
      item.name = meta.name;
      if (meta.namespace) item.namespace = meta.namespace;
      else delete item.namespace;
      if (meta.custom) { item.type = 'custom_tool_call'; item.input = partial && !item.arguments ? '' : this.raw(item.arguments); delete item.arguments; }
    }
    const id = safeId(item.id, item.type, item.type === 'reasoning' ? this.reasoningPrefix : prefixes[item.type]);
    if (id && id !== item.id) {
      if (!this.ids.has(item.id)) this.stats.idsCorrected++;
      this.ids.set(item.id, id); item.id = id;
    }
    return item;
  }
  response(original) {
    return Array.isArray(original?.output) ? { ...original, output: original.output.map(x => this.item(x, {
      unfinished: ['incomplete','failed','cancelled'].includes(original.status) && x?.status !== 'completed',
    })) } : original;
  }
}

export class NonGptEvents {
  constructor(adapter) {
    this.adapter = adapter; this.calls = new Map(); this.itemIds = new Map(); this.doneItems = new Set(); this.sequence = 0; this.terminal = false;
  }
  item(original, index, options) {
    const item = this.adapter.item(original, options);
    if (item?.id && Number.isInteger(index)) {
      if (!this.itemIds.has(index)) this.itemIds.set(index, item.id);
      const stable = this.itemIds.get(index);
      if (original.id !== stable) this.adapter.ids.set(original.id, stable);
      item.id = stable;
    }
    return item;
  }
  call(index, item = {}) {
    if (!Number.isInteger(index) || index < 0) throw Object.assign(new Error('Upstream tool event is missing its output_index.'), { status: 502, code: 'invalid_upstream_tool_call' });
    if (!this.calls.has(index)) this.calls.set(index, { item: { type: 'function_call' }, arguments: '', added: false, argumentsDone: false, itemDone: false, streamed: false });
    const call = this.calls.get(index);
    for (const [key, value] of Object.entries(item)) {
      if (['id','name','call_id'].includes(key) && !value) continue;
      if (key !== 'arguments' && value !== undefined) call.item[key] = value;
    }
    if (item.name || item.namespace) {
      const key = this.adapter.resolve(call.item.name, call.item.namespace);
      if (key) { call.item.name = key; delete call.item.namespace; }
    }
    if (item.arguments) {
      call.arguments = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments);
      call.bytes = Buffer.byteLength(call.arguments);
      if (call.bytes > MAX_EVENT_BYTES) throw new Error('Tool input exceeds limit');
    }
    return call;
  }
  start(index, call) {
    if (call.added || !call.item.name || !call.item.call_id) return [];
    call.added = true;
    return [{ type: 'response.output_item.added', output_index: index,
      item: this.item({ ...call.item, arguments: '', status: 'in_progress' }, index, { partial: true }) }];
  }
  argumentsDone(index, call) {
    if (call.argumentsDone || !call.added) return [];
    call.argumentsDone = true;
    const base = { output_index: index, item_id: call.item.id };
    const meta = this.adapter.mapping.get(call.item.name);
    if (meta?.custom) {
      const input = this.adapter.raw(call.arguments);
      return [{ ...base, type: 'response.custom_tool_call_input.delta', delta: input },
        { ...base, type: 'response.custom_tool_call_input.done', input }];
    }
    return [...(!call.streamed && call.arguments ? [{ ...base, type: 'response.function_call_arguments.delta', delta: call.arguments }] : []),
      { ...base, type: 'response.function_call_arguments.done', arguments: call.arguments,
        name: meta?.name || call.item.name, ...(meta?.namespace ? { namespace: meta.namespace } : {}) }];
  }
  finishItem(index, original) {
    const call = this.call(index, original);
    // A Responses endpoint can close the item before reporting its token
    // limit. A partial wrapper is not a completed native tool invocation.
    if (original?.status && original.status !== 'completed') return { item: this.adapter.item({ ...call.item, arguments: call.arguments }, { unfinished: true }), events: [] };
    if (!call.item.name || !call.item.call_id) throw Object.assign(new Error('Upstream tool call is missing its name or call_id.'), { status: 502, code: 'invalid_upstream_tool_call' });
    const item = this.item({ ...call.item, arguments: call.arguments }, index);
    if (call.itemDone) return { item, events: [] };
    const events = [...this.start(index, call), ...this.argumentsDone(index, call), { type: 'response.output_item.done', output_index: index, item }];
    call.itemDone = true;
    if (item.type === 'custom_tool_call') this.adapter.stats.callsRestored++;
    return { item, events };
  }
  events(original) {
    let event = { ...original };
    const kind = event.type, idx = event.output_index;
    if (['response.completed','response.incomplete','response.failed','error'].includes(kind)) this.terminal = true;
    if (kind === 'response.failed' || kind === 'error') return [event];
    if (kind === 'response.output_item.added') {
      if (event.item?.type === 'function_call') return this.start(idx, this.call(idx, event.item));
      event.item = this.item(event.item, idx, { partial: true });
    } else if (kind === 'response.function_call_arguments.delta') {
      const call = this.call(idx, { id: event.item_id });
      call.arguments += event.delta || '';
      call.bytes = (call.bytes || 0) + Buffer.byteLength(event.delta || '');
      if (call.bytes > MAX_EVENT_BYTES) throw new Error('Tool input exceeds limit');
      if (!call.item.name || this.adapter.mapping.get(call.item.name)?.custom) return [];
      const added = this.start(idx, call);
      if (!call.added) return [];
      const delta = call.streamed ? event.delta : call.arguments;
      call.streamed = true;
      return [...added, { ...event, delta }];
    } else if (kind === 'response.function_call_arguments.done') {
      const call = this.call(idx, { id: event.item_id, name: event.name, call_id: event.call_id, namespace: event.namespace, arguments: event.arguments });
      return [...this.start(idx, call), ...(this.adapter.mapping.get(call.item.name)?.custom ? [] : this.argumentsDone(idx, call))];
    } else if (kind === 'response.output_item.done') {
      if (event.item?.type === 'function_call' || this.calls.has(idx)) return this.finishItem(idx, event.item).events;
      event.item = this.item(event.item, idx);
      this.doneItems.add(idx);
    } else if (event.response) {
      const response = event.response, extra = [];
      if (Array.isArray(response.output)) event.response = { ...response, output: response.output.map((item, index) => {
        if (kind === 'response.completed' && item.type === 'function_call') {
          const result = this.finishItem(index, item); extra.push(...result.events); return result.item;
        }
        if (kind === 'response.incomplete' && item.type === 'function_call' && item.status !== 'completed') return this.adapter.item(item, { unfinished: true });
        const started = this.itemIds.has(index);
        const native = this.item(item, index, { partial: !this.terminal });
        if (kind === 'response.completed' && ['message', 'reasoning'].includes(native.type) && !this.doneItems.has(index)) {
          // Some streaming gateways supply the answer only in the final
          // response.output. The desktop renders completed item events.
          if (!started) {
            const opening = native.type === 'message' ? { ...native, status: 'in_progress', content: [] } : { type: 'reasoning', id: native.id, summary: [] };
            extra.push({ type: 'response.output_item.added', output_index: index, item: opening });
          }
          extra.push({ type: 'response.output_item.done', output_index: index, item: native });
          this.doneItems.add(index);
        }
        return native;
      }) };
      return [...extra, event];
    }
    return [event];
  }
  convert(event) {
    return this.events(event).map(out => ({ ...out,
      ...(event.stream_id !== undefined && out.stream_id === undefined ? { stream_id: event.stream_id } : {}),
      ...(out.item_id && this.itemIds.has(out.output_index) ? { item_id: this.itemIds.get(out.output_index) } :
        this.adapter.ids.has(out.item_id) ? { item_id: this.adapter.ids.get(out.item_id) } : {}),
      sequence_number: this.sequence++ }));
  }
  finish() {
    if (!this.terminal) throw Object.assign(new Error('Upstream stream ended before a terminal response event.'), { status: 502, code: 'incomplete_upstream_response' });
  }
}
