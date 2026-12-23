const $ = selector => document.querySelector(selector);
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const contextNumber = value => (value / 1000).toLocaleString('en-US', { maximumFractionDigits: 3 });
const contextText = value => contextNumber(value ?? 1000000) + 'K';
let token = location.hash.slice(1) || sessionStorage.getItem('console-token') || '';
if (token) sessionStorage.setItem('console-token', token);
let lifetime;
function connectLifetime() {
  lifetime = new AbortController();
  fetch('/api/lifetime', { headers: { authorization: 'Bearer ' + token }, signal: lifetime.signal }).then(async response => {
    if (!response.ok) return;
    const reader = response.body.getReader(), decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const packets = (buffer + decoder.decode(value, { stream: true })).split('\n\n');
      buffer = packets.pop();
      for (const packet of packets) if (data && packet.startsWith('data: ')) progressEvent(JSON.parse(packet.slice(6)));
    }
  }).catch(() => {});
}
connectLifetime();
window.addEventListener('pagehide', () => {
  document.activeElement?.blur();
  flush();
  lifetime.abort();
});
window.addEventListener('pageshow', event => { if (event.persisted) connectLifetime(); });
const justUpdated = location.search === '?updated';
history.replaceState(null, '', location.pathname);
let data, draft, dirty = false, saving, saveTimer, toastTimer, refreshing = 0;
const savedKeyMask = '••••••••••••••••';
const icon = (paths, className = '') => '<svg class="' + className + '" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + paths + '</svg>';
const pencilIcon = icon('<path d="m15 5 4 4M5 19l4-1L20 7a2.8 2.8 0 0 0-4-4L5 14l-1 6Z"/>');
const eyeIcon = visible => icon('<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>' + (visible ? '<path d="m3 3 18 18"/>' : ''));
const chevronIcon = icon('<path d="m7 10 5 5 5-5"/>', 'choice-chevron');
const checkIcon = icon('<path d="m5 12 4 4L19 6"/>', 'choice-check');
let openChoice, choiceSequence = 0;
function closeChoice(focus = false) {
  if (!openChoice) return;
  const { button, menu } = openChoice; openChoice = null;
  button.setAttribute('aria-expanded', 'false'); menu.remove();
  if (focus && button.isConnected) button.focus();
}
function setChoices(button, choices, value = '') {
  button._choiceOptions = choices; button.value = value;
  const selected = choices.find(item => item.value === value) || choices[0];
  button.innerHTML = '<span class="choice-value">' + escape(selected?.displayLabel || selected?.label || '') + '</span>' + chevronIcon;
  button.type = 'button'; button.setAttribute('aria-haspopup', 'listbox'); button.setAttribute('aria-expanded', 'false');
  button.onclick = () => showChoices(button);
  button.onkeydown = event => {
    if (['ArrowDown', 'ArrowUp'].includes(event.key)) { event.preventDefault(); showChoices(button, event.key === 'ArrowUp'); }
  };
}
function showChoices(button, last = false) {
  const same = openChoice?.button === button; closeChoice(); if (same) return;
  const choices = button._choiceOptions || [], menu = document.createElement('div');
  menu.className = 'choice-menu'; menu.id = 'choice-menu-' + (++choiceSequence); menu.setAttribute('role', 'listbox');
  menu.setAttribute('aria-label', button.getAttribute('aria-label') || '选择设置');
  button.setAttribute('aria-controls', menu.id); button.setAttribute('aria-expanded', 'true');
  menu.innerHTML = choices.map((choice, index) => '<button type="button" role="option" tabindex="-1" class="choice-option" data-index="' + index + '" aria-selected="' + (choice.value === button.value) + '"><span>' + escape(choice.label) + '</span>' + (choice.value === button.value ? checkIcon : '') + '</button>').join('');
  document.body.append(menu); openChoice = { button, menu };
  const bounds = button.getBoundingClientRect(), width = Math.max(bounds.width, 178);
  menu.style.width = width + 'px'; menu.style.left = Math.max(8, Math.min(bounds.left, innerWidth - width - 8)) + 'px';
  menu.style.top = (bounds.bottom + menu.offsetHeight + 8 > innerHeight ? Math.max(8, bounds.top - menu.offsetHeight - 5) : bounds.bottom + 5) + 'px';
  const options = [...menu.querySelectorAll('.choice-option')];
  for (const option of options) option.onclick = () => {
    const choice = choices[Number(option.dataset.index)]; setChoices(button, choices, choice.value);
    closeChoice(true); button.dispatchEvent(new Event('change', { bubbles: true }));
  };
  menu.onkeydown = event => {
    const index = options.indexOf(document.activeElement);
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      options[next]?.focus();
    } else if (event.key === 'Escape') { event.preventDefault(); closeChoice(true); }
    else if (event.key === 'Tab') closeChoice(true);
  };
  (last ? options.at(-1) : options.find(item => item.getAttribute('aria-selected') === 'true') || options[0])?.focus();
}
document.addEventListener('pointerdown', event => { if (openChoice && !openChoice.menu.contains(event.target) && !openChoice.button.contains(event.target)) closeChoice(); });
window.addEventListener('resize', () => closeChoice());
window.addEventListener('scroll', event => { if (openChoice && !openChoice.menu.contains(event.target)) closeChoice(); }, true);
const helpAnchors = [...document.querySelectorAll('.help-anchor')];
for (const anchor of helpAnchors) {
  const reveal = () => {
    anchor.classList.remove('help-dismissed');
    if (!anchor.classList.contains('table-help')) return;
    const tooltip = anchor.querySelector('.help-tooltip'), bounds = anchor.getBoundingClientRect();
    tooltip.style.left = Math.max(12, Math.min(bounds.left, innerWidth - tooltip.offsetWidth - 12)) + 'px';
    tooltip.style.top = (bounds.bottom + tooltip.offsetHeight + 12 > innerHeight ? Math.max(12, bounds.top - tooltip.offsetHeight - 8) : bounds.bottom + 8) + 'px';
  };
  anchor.addEventListener('pointerenter', reveal);
  anchor.addEventListener('focusin', reveal);
  anchor.querySelector('.help-label').onclick = reveal;
}
document.addEventListener('keydown', event => { if (event.key === 'Escape') for (const anchor of helpAnchors) anchor.classList.add('help-dismissed'); });
async function api(route, body) {
  const content = body === undefined ? undefined : JSON.stringify(body);
  const response = await fetch('/api/' + route, { keepalive: route === 'settings?auto' && new Blob([content]).size < 64000, method: body === undefined ? 'GET' : 'POST', headers: { authorization: 'Bearer ' + token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: content });
  const result = await response.json(); if (!response.ok) throw new Error(result.error || '操作未完成。'); return result;
}
function toast(message) { clearTimeout(toastTimer); $('#toast').textContent = message; $('#toast').hidden = false; toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 5500); }
function ask(title, body, action, target = '', danger = false) {
  const dialog = $('#app-dialog');
  if (dialog.open) return Promise.resolve(false);
  closeChoice();
  hideHint();
  $('#dialog-title').textContent = title;
  $('#dialog-body').textContent = body;
  $('#dialog-target').textContent = target;
  $('#dialog-target').hidden = !target;
  dialog.querySelector('.secondary').hidden = !action;
  dialog.querySelector('.primary').textContent = action || '知道了';
  dialog.classList.toggle('destructive', danger);
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'accept'), { once: true }));
}
const hint = $('#hint');
function hideHint() { hint.hidden = true; }
function showHint(event) {
  const anchor = event.target.closest('[data-hint]');
  if (!anchor || (event.type === 'focusin' && !anchor.matches(':focus-visible'))) return;
  const clipped = anchor.scrollWidth > anchor.clientWidth;
  const text = clipped && anchor.matches('.strength-levels') ? anchor.textContent : anchor.dataset.hint;
  if (!text || (!clipped && anchor.matches('td,td strong'))) return;
  const rect = anchor.getBoundingClientRect();
  hint.textContent = text;
  hint.hidden = false;
  hint.style.left = Math.max(8, Math.min(innerWidth - hint.offsetWidth - 8, rect.left + (rect.width - hint.offsetWidth) / 2)) + 'px';
  hint.style.top = (rect.top > hint.offsetHeight + 12 ? rect.top - hint.offsetHeight - 7 : rect.bottom + 7) + 'px';
}
for (const name of ['pointerover', 'focusin']) document.addEventListener(name, showHint);
for (const name of ['pointerout', 'focusout', 'pointerdown', 'keydown', 'scroll']) document.addEventListener(name, hideHint, true);
function changed() {
  dirty = true;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, 250);
}
async function flush() {
  clearTimeout(saveTimer);
  if (saving) return saving;
  if (!dirty) return true;
  saving = saveChanges();
  try { return await saving; } finally { saving = null; }
}
async function saveChanges() {
  while (dirty) {
    dirty = false;
    const body = structuredClone(draft);
    // An unfinished source must not block edits to existing models.
    body.providers = body.providers.flatMap(p => {
      if (p.baseUrl.trim() && (p.apiKey?.trim() || p.keyConfigured)) return [p];
      const previous = data.settings.providers.find(old => old.id === p.id);
      return previous?.keyConfigured ? [previous] : [];
    });
    if (!body.providers.length && data.settings.providers.every(p => !p.keyConfigured)) body.providers = data.settings.providers;
    if (!body.providers.length) continue;
    try {
      const result = await api('settings?auto', body);
      data.settings = result.settings;
      draft.revision = result.settings.revision;
      draft.preferredProviderId = result.settings.preferredProviderId;
      for (const saved of result.settings.providers) {
        const provider = draft.providers.find(p => p.id === saved.id);
        const sent = body.providers.find(p => p.id === saved.id);
        if (!provider || !sent) continue;
        provider.keyConfigured = saved.keyConfigured;
        if (sent.apiKey && sent.apiKey === provider.apiKey) delete provider.apiKey;
      }
      if (result.addedSource) refreshCatalog(false, result.addedIds);
    } catch (error) { dirty = true; toast(error.message); return false; }
  }
  return true;
}
const checkingSources = new Set();
function updateBadges() {
  for (const card of document.querySelectorAll('.source-card')) {
    const provider = draft.providers.find(p => p.id === card.dataset.id);
    if (provider) showSourceStatus(card, provider);
  }
}
async function refreshCatalog(manual, ids = []) {
  const button = $('#refresh-models');
  const ticket = ++refreshing;
  button.disabled = true;
  for (const id of ids) checkingSources.add(id);
  if (ids.length) updateBadges();
  try {
    let result = manual ? await api('refresh?catalog', {}) : await api('state?catalog');
    if (ticket !== refreshing) return;
    checkingSources.clear();
    const display = () => {
      Object.assign(data, { models: result.models, sources: result.sources, automaticImageModels: result.automaticImageModels });
      if (!$('#sources').contains(document.activeElement)) renderSources();
      else updateBadges();
      if (!$('.model-editor')) renderModels();
      updateCounts();
    };
    display();
    if (result.checking) {
      result = await api('state?ready');
      if (ticket === refreshing) display();
    }
  } catch (error) { toast(error.message); }
  finally {
    if (ticket === refreshing) {
      checkingSources.clear();
      updateBadges();
      button.disabled = false;
    }
  }
}
function field(provider, name, label, placeholder = '', full = false) {
  const secret = name === 'apiKey';
  if (secret) {
    const masked = Boolean(provider.keyConfigured && !provider.apiKey), id = 'key-' + provider.id;
    return '<div class="field full"><label for="' + id + '">API Key</label><div class="key-input"><input id="' + id + '" data-field="apiKey" data-masked="' + masked + '" type="password" autocomplete="new-password" spellcheck="false" value="' + escape(masked ? savedKeyMask : provider.apiKey || '') + '" placeholder="输入 API Key" aria-label="' + escape('API Key · ' + provider.name) + '"><button class="icon-button reveal" type="button" aria-label="' + escape('显示 API Key · ' + provider.name) + '" data-hint="显示 Key" aria-pressed="false">' + eyeIcon(false) + '</button></div></div>';
  }
  return '<label class="field' + (full ? ' full' : '') + '"><span>' + label + '</span><input data-field="' + name + '" type="text" autocomplete="off" value="' + escape(provider[name] || '') + '" placeholder="' + escape(placeholder) + '" aria-label="' + escape(label + ' · ' + provider.name) + '"></label>';
}
function sourceTitle(provider) {
  return '<strong class="source-name" data-hint="' + escape(provider.name) + '">' + escape(provider.name) + '</strong><button class="quiet-action rename-source" type="button" aria-label="' + escape('重命名 ' + provider.name) + '">' + pencilIcon + '<span>重命名</span></button>';
}
function renderSourceFilters() {
  const filter = $('#model-source-filter'), selected = filter.value;
  setChoices(filter, [{ value: '', label: '所有来源' }, ...draft.providers.map(provider => ({ value: provider.id, label: provider.name }))], draft.providers.some(provider => provider.id === selected) ? selected : '');
}
function bindSourceTitle(card, provider) {
  const title = card.querySelector('.source-title');
  title.innerHTML = sourceTitle(provider);
  title.querySelector('.rename-source').onclick = () => {
    title.innerHTML = '<form class="rename-form"><input class="rename-input" type="text" value="' + escape(provider.name) + '" aria-label="来源名称" maxlength="100" autocomplete="off"><button class="quiet-action rename-confirm" type="submit">确定</button><button class="quiet-action rename-cancel" type="button">取消</button></form>';
    const form = title.querySelector('form'), input = form.querySelector('input');
    let finished = false;
    const close = () => { finished = true; bindSourceTitle(card, provider); };
    form.onfocusout = event => {
      if (finished || form.contains(event.relatedTarget)) return;
      if (input.value.trim()) form.requestSubmit(); else close();
    };
    form.onsubmit = event => {
      event.preventDefault(); const name = input.value.trim();
      if (!name) { toast('请输入来源名称。'); input.focus(); return; }
      if (provider.name !== name) { provider.name = name; changed(); renderSourceFilters(); renderModels(); }
      card.querySelector('[data-field=baseUrl]').setAttribute('aria-label', 'API 地址 · ' + name);
      card.querySelector('[data-field=apiKey]').setAttribute('aria-label', 'API Key · ' + name);
      const reveal = card.querySelector('.reveal'), visible = card.querySelector('[data-field=apiKey]').type === 'text';
      reveal.setAttribute('aria-label', (visible ? '隐藏' : '显示') + ' API Key · ' + name);
      card.querySelector('[data-field=enabled]').setAttribute('aria-label', '启用 ' + name);
      card.querySelector('.remove').setAttribute('aria-label', '移除 ' + name);
      close();
    };
    form.querySelector('.rename-cancel').onclick = close;
    form.onkeydown = event => { if (event.key === 'Escape') { event.preventDefault(); close(); } };
    input.focus(); input.select();
  };
}
function imageDefault() {
  if (draft.defaultImageModel) return draft.defaultImageModel;
  const model = (data.automaticImageModels || []).map(id => data.models.find(item => item.id === id))
    .find(model => model && draft.providers.some(provider => provider.id === model.providerId && provider.enabled));
  return model ? { providerId: model.providerId, modelId: model.name } : null;
}
function bindKey(card, provider) {
  const input = card.querySelector('[data-field=apiKey]'), button = card.querySelector('.reveal');
  const update = () => {
    const visible = input.type === 'text'; button.innerHTML = eyeIcon(visible);
    button.setAttribute('aria-pressed', String(visible)); button.dataset.hint = visible ? '隐藏 Key' : '显示 Key';
    button.setAttribute('aria-label', (visible ? '隐藏' : '显示') + ' API Key · ' + provider.name);
  };
  const hide = () => {
    input.type = 'password';
    if (!provider.apiKey && provider.keyConfigured) { input.value = savedKeyMask; input.dataset.masked = 'true'; }
    update();
  };
  input.addEventListener('beforeinput', () => {
    if (input.dataset.masked === 'true') { input.value = ''; input.dataset.masked = 'false'; }
  });
  input.addEventListener('focus', () => { if (input.dataset.masked === 'true') input.select(); });
  input.addEventListener('blur', () => { if (!input.value && provider.keyConfigured) hide(); });
  button.onclick = async () => {
    if (input.type === 'text') { hide(); return; }
    button.disabled = true; button.setAttribute('aria-busy', 'true');
    try {
      if (!provider.apiKey && provider.keyConfigured) {
        const revision = data.settings.revision, result = await api('keys/reveal', { providerId: provider.id, revision });
        if (!input.isConnected || data.settings.revision !== revision) return;
        if (!provider.apiKey) { input.value = result.apiKey; input.dataset.masked = 'false'; }
      }
      input.type = 'text'; update();
    } catch (error) { toast(error.message); }
    finally { button.disabled = false; button.removeAttribute('aria-busy'); }
  };
}
function showSourceStatus(card, provider) {
  const state = data.sources.find(source => source.id === provider.id);
  const badge = card.querySelector('.status-pill');
  if (provider.enabled && checkingSources.has(provider.id)) {
    badge.textContent = '检测中…';
    badge.classList.remove('failed');
    card.querySelector('.source-error').textContent = '';
    return;
  }
  badge.textContent = !provider.enabled ? '已停用' : state?.models ? state.models + ' 个模型' + (state.cached ? ' · 缓存' : '') : state?.error ? '连接失败' : '未加载';
  badge.classList.toggle('failed', Boolean(provider.enabled && state?.error));
  card.querySelector('.source-error').textContent = provider.enabled && state?.error || '';
}
function renderSources() {
  $('#sources').innerHTML = draft.providers.map(provider => {
    return `<article class="source-card" data-id="${provider.id}">
      <div class="source-head"><div class="source-title">${sourceTitle(provider)}</div><div class="source-tools"><span class="status-pill"></span><label class="toggle"><input type="checkbox" data-field="enabled" aria-label="启用 ${escape(provider.name)}" ${provider.enabled ? 'checked' : ''}><span></span></label><button class="icon-button danger remove" aria-label="移除 ${escape(provider.name)}">×</button></div></div>
      <div class="field-grid">${field(provider, 'baseUrl', 'API 地址', 'https://api.example.com/v1', true)}${field(provider, 'apiKey', 'API Key')}</div>
      <p class="source-error"></p></article>`;
  }).join('');
  for (const card of document.querySelectorAll('.source-card')) {
    const provider = draft.providers.find(item => item.id === card.dataset.id);
    showSourceStatus(card, provider);
    card.addEventListener('keydown', event => {
      if (event.key === 'Enter' && event.target.dataset.field) event.target.blur();
    });
    card.addEventListener('input', event => {
      const input = event.target;
      if (input.dataset.field !== 'apiKey' || input.dataset.masked === 'true') return;
      provider.apiKey = input.value;
      changed();
    });
    card.addEventListener('change', event => {
      const input = event.target, name = input.dataset.field; if (!name) return;
      if (name === 'enabled' && !input.checked && !draft.providers.some(p => p !== provider && p.enabled)) {
        input.checked = true; toast('请至少启用一个 API 来源。'); return;
      }
      if (name === 'apiKey') return;
      provider[name] = input.type === 'checkbox' ? input.checked : input.value;
      if (name === 'enabled') {
        showSourceStatus(card, provider);
        if (!provider.enabled && draft.defaultImageModel?.providerId === provider.id) draft.defaultImageModel = null;
        renderModels();
      }
      changed(); updateCounts();
    });
    card.querySelector('.remove').onclick = async () => {
      if (!draft.providers.some(p => p !== provider && p.enabled)) { toast('请至少保留一个启用的 API 来源。'); return; }
      if (!await ask('移除 API 来源？', '此来源的密钥和模型设置将从控制台移除。已有聊天记录会保留。', '移除来源', provider.name, true)) return;
      draft.providers = draft.providers.filter(item => item.id !== provider.id);
      for (const key of Object.keys(draft.contextOverrides)) if (JSON.parse(key)[0] === provider.id) delete draft.contextOverrides[key];
      for (const key of Object.keys(draft.imageStrengths || {})) if (JSON.parse(key)[0] === provider.id) delete draft.imageStrengths[key];
      for (const name of ['modelCapacities', 'strengthOverrides']) for (const key of Object.keys(draft[name] || {})) if (JSON.parse(key)[0] === provider.id) delete draft[name][key];
      if (draft.preferredProviderId === provider.id) draft.preferredProviderId = draft.providers.find(item => item.enabled)?.id || '';
      if (draft.defaultImageModel?.providerId === provider.id) draft.defaultImageModel = null;
      changed(); renderSources(); renderSourceFilters(); renderModels(); updateCounts();
    };
    bindSourceTitle(card, provider); bindKey(card, provider);
  }
}
function updateCounts() {
  $('#source-count').textContent = draft.providers.length;
  $('#model-count').textContent = data.models.filter(model => draft.providers.some(provider => provider.id === model.providerId && provider.enabled)).length;
}
const strengthLabel = value => value;
const explicitStrengths = capability => (capability?.levels || []).filter(level => level !== 'auto');
function capabilityFor(model, field) {
  const levels = draft.strengthOverrides?.[model.overrideKey]?.[field];
  if (!levels) return (model.detectedStrengths || model.strengths)?.[field];
  const ranks = { auto: -1, none: 0, off: 0, minimal: 1, low: 2, standard: 2, medium: 3, high: 4, hd: 4, xhigh: 5, max: 6, ultra: 7, persistent: 8 };
  const ordered = levels.every(level => Object.hasOwn(ranks, level.toLowerCase()));
  const values = ordered ? [...levels].sort((a, b) => ranks[a.toLowerCase()] - ranks[b.toLowerCase()]) : levels;
  return { status: 'known', levels: values, highest: ordered ? values.at(-1) : null, source: 'manual' };
}
function editable(model, field, content, className = '', hint = '') {
  return '<button type="button" class="model-value ' + className + '" data-edit="' + field + '" data-key="' + escape(model.overrideKey) + '" aria-label="' + escape('修改 ' + model.name + ' ' + ({ context: '当前配置', capacity: '已知容量', reasoning: '思考档位', complexity: '图片思考档位', quality: '画质档位' })[field]) + '" data-hint="' + escape(hint) + '">' + escape(content) + '</button>';
}
function configuredWindow(model, capacity) {
  return draft.contextOverrides[model.overrideKey] || Math.min(capacity, model.maxDefaultContextWindow);
}
function parseContextK(value) {
  const text = value.trim().replace(/k$/i, '').replaceAll(',', '').trim();
  if (!/^\d+(?:\.\d{1,3})?$/.test(text)) return null;
  const tokens = Math.round(Number(text) * 1000);
  return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : null;
}
function editModel(button, model) {
  const field = button.dataset.edit, numeric = ['context', 'capacity'].includes(field);
  const input = document.createElement('input');
  input.type = 'text'; input.className = 'model-editor' + (numeric ? ' numeric' : '');
  input.setAttribute('aria-label', button.getAttribute('aria-label'));
  input.autocomplete = 'off'; input.spellcheck = false;
  let initial;
  if (numeric) {
    const capacity = draft.modelCapacities?.[model.overrideKey] || model.detectedCapacity || model.capacity;
    initial = field === 'context' ? configuredWindow(model, capacity) : capacity;
    input.inputMode = 'decimal'; input.value = initial == null ? '' : String(initial / 1000);
    input.placeholder = '留空恢复默认';
  } else input.value = (capabilityFor(model, field)?.levels || []).join(' / ');
  button.replaceWith(input); input.focus(); input.select();
  let cancelled = false;
  input.onkeydown = event => {
    if (event.key === 'Escape') { cancelled = true; input.blur(); }
    else if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
  };
  input.oninput = () => {
    if (field !== 'context') return;
    const value = parseContextK(input.value);
    if (value !== null) input.closest('tr').querySelector('[data-effective]').textContent = contextText(Math.floor(value * (model.effectivePercent ?? 95) / 100));
  };
  input.onblur = () => {
    if (!cancelled) {
      const key = model.overrideKey;
      if (numeric) {
        const value = parseContextK(input.value);
        if (field === 'capacity' && !input.value.trim()) {
          if (Object.hasOwn(draft.modelCapacities || {}, key)) {
            delete draft.modelCapacities[key]; changed();
          }
        } else if (field === 'context' && !input.value.trim()) {
          if (Object.hasOwn(draft.contextOverrides, key)) {
            delete draft.contextOverrides[key];
            changed();
          }
        } else if (value === null) toast('请填写有效的 K 数值。');
        else if (value !== initial) {
          const target = field === 'context' ? draft.contextOverrides : draft.modelCapacities ||= {};
          target[key] = value; changed();
        }
      } else {
        const levels = [...new Set(input.value.trim().toLowerCase().split(/[\s,/|]+/).filter(Boolean))];
        if (!input.value.trim() && draft.strengthOverrides?.[key]?.[field]) {
          delete draft.strengthOverrides[key][field];
          if (!Object.keys(draft.strengthOverrides[key]).length) delete draft.strengthOverrides[key];
          changed();
        } else if (levels.length && levels.length <= 32 && levels.every(level => /^[a-z0-9][a-z0-9_-]{0,31}$/i.test(level))) {
          draft.strengthOverrides ||= {}; draft.strengthOverrides[key] ||= {}; draft.strengthOverrides[key][field] = levels; changed();
        } else toast('请填写英文档位，用斜线或逗号分隔。');
      }
    }
    renderModels();
  };
}
const rechecking = new Set();
function updateEffort(model) {
  const row = document.querySelector('.effort-row[data-id="' + CSS.escape(model.id) + '"]');
  if (row && !row.querySelector('.model-editor')) row.outerHTML = strengthCell(model);
}
function progressEvent(event) {
  if (event.models) {
    const pending = new Set(event.pending);
    data.models = event.models;
    for (const model of data.models) model.checking = pending.has(model.id);
    if (!$('.model-editor')) renderModels();
    updateCounts();
    return;
  }
  const model = data.models.find(item => item.id === event.id);
  if (!model) return;
  model.checking = false;
  (model.detectedStrengths || model.strengths).reasoning = event.reasoning;
  updateEffort(model);
}
async function recheckModel(id) {
  if (!await flush() || rechecking.has(id)) return;
  const model = data.models.find(item => item.id === id);
  if (!model || model.checking) return;
  rechecking.add(id);
  updateEffort(model);
  try {
    const result = await api('recheck', { id });
    const fresh = result.models.find(item => item.id === id);
    if (fresh) progressEvent({ id, reasoning: (fresh.detectedStrengths || fresh.strengths).reasoning });
  } catch (error) { toast(error.message); }
  finally {
    rechecking.delete(id);
    updateEffort(data.models.find(item => item.id === id) || model);
  }
}
function strengthCell(model) {
  const title = capability => ({ catalog: '接口声明', 'native-catalog': '官方模型目录', documentation: '官方型号规格', 'model-validation': '接口声明', 'effort-requests': '请求测试', manual: '手动设置' })[capability?.source] || '';
  const text = capability => capability?.status === 'known' ? capability.levels.map(strengthLabel).join(' / ') : capability?.status === 'unsupported' ? '不支持' : '无法检测';
  if (model.kind !== 'image') {
    const effort = capabilityFor(model, 'reasoning');
    const hint = {
      limited: '可自行填写或稍后点击检测。', unavailable: '可自行填写或稍后点击检测。',
      denied: '请求被拒绝，请检查 Key 和模型权限后刷新目录。', ignored: '接口连无效档位也接受，无法确认设置是否生效。',
      rejected: '接口拒绝了测试请求，无法确认思考档位。', 'no-levels': '没有确认可用的思考档位。'
    }[effort?.reason];
    const busy = model.checking || rechecking.has(model.id);
    const value = editable(model, 'reasoning', text(effort), 'strength-levels', hint || (effort?.status === 'unknown' ? '接口返回的信息不足以确认档位。' : ''));
    return '<div class="effort-row" data-id="' + escape(model.id) + '">' + (busy ? '<span role="status" class="model-note">检测中…</span>' :
      value + '<button type="button" class="measure" data-recheck aria-label="检测 ' + escape(model.name) + ' 的思考强度">检测</button>') + '</div>';
  }
  const choice = draft.imageStrengths?.[model.overrideKey] || {};
  return '<div class="image-strengths">' + ['complexity', 'quality'].map(field => {
    const capability = capabilityFor(model, field), name = field === 'complexity' ? '思考' : '画质';
    if (capability?.status !== 'known') return '<div class="strength-control"><span>' + name + '</span>' + editable(model, field, text(capability), 'model-note') + '</div>';
    const levels = explicitStrengths(capability);
    if (!levels.length) return '<div class="strength-control"><span>' + name + '</span><span class="model-note">无法检测</span></div>';
    const value = levels.includes(choice[field]) ? choice[field] : levels.includes(capability.highest) ? capability.highest : '';
    return '<div class="strength-control" data-hint="' + escape(title(capability)) + '">' + editable(model, field, name, 'strength-name') + '<button type="button" class="choice-trigger compact image-strength" data-key="' + escape(model.overrideKey) + '" data-field="' + field + '" value="' + escape(value) + '" aria-label="' + escape(model.name + ' ' + name + '强度') + '"></button></div>';
  }).join('') + '</div>';
}
let measuringId;
async function measureModel(model) {
  if (measuringId || !await ask('检测上下文容量？', '最多发送 4 次长文本请求，合计最多约 267 万输入 Token，可能产生费用。检测不会发送你的聊天记录。', '开始检测', model.name)) return;
  if (!await flush()) return;
  measuringId = model.id;
  const previous = draft.modelCapacities?.[model.overrideKey];
  renderModels();
  try {
    const result = await api('capacity', { id: model.id, revision: draft.revision });
    const current = data.models.find(item => item.id === model.id);
    if (result.revision) {
      draft.revision = data.settings.revision = result.revision;
      delete data.settings.modelCapacities[model.overrideKey];
    }
    if (current) Object.assign(current, { capacity: result.capacity, detectedCapacity: result.capacity, capacitySource: 'context-requests' });
    if (previous && draft.modelCapacities[model.overrideKey] === previous) {
      delete draft.modelCapacities[model.overrideKey];
      // A console started before the update only writes the measurement cache.
      if (!result.revision) {
        dirty = true;
        if (!await flush()) return;
      }
    }
    toast('实测容量 ' + contextText(result.capacity) + '。');
  } catch (error) { toast(error.message); }
  finally { measuringId = null; if (!$('.model-editor')) renderModels(); }
}
function capacityCell(model, capacity) {
  const manual = Boolean(draft.modelCapacities?.[model.overrideKey]);
  const measured = !manual && model.capacitySource === 'context-requests';
  const label = manual ? '手动设置' : measured ? '已实测' : '默认值';
  return '<div class="capacity-row">' + editable(model, 'capacity', contextText(capacity), measured ? 'measured' : '', label) + measureButton(model) + '</div>';
}
function measureButton(model) {
  return '<button class="measure" data-measure="' + escape(model.id) + '" type="button" ' + (measuringId ? 'disabled ' : '') +
    'aria-label="检测 ' + escape(model.name) + ' 容量">' + (measuringId === model.id ? '检测中' : '检测') + '</button>';
}
const modelTypes = {
  '智能路由': ['<path d="M3 12h4c5 0 5-7 10-7h4m-4-3 4 3-4 3M7 12c5 0 5 7 10 7h4m-4-3 4 3-4 3"/>', '智能路由是多个模型共用的入口。它根据任务内容自动选择合适的模型来回答。'],
  '推理路由': ['<circle cx="5" cy="18" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M7.5 18H17a3 3 0 0 0 0-6H7a3 3 0 0 1 0-6h8.5"/>', '推理路由是面向复杂问题的模型入口。它会为数学推导、逻辑分析等任务选择合适的推理模型。'],
  '文字识别': ['<path d="M3 8V4h4m10 0h4v4M3 16v4h4m10 0h4v-4M8 9h8m-4 0v7m-2 0h4"/>', '文字识别（OCR）是把图中文字转成文本的技术。它可以提取截图、照片或扫描件中的文字，方便复制和编辑。'],
  '决策': ['<path d="m12 3 9 9-9 9-9-9zM9 12l2 2 4-4"/>', '决策模型用于在多个选项中做出判断。它可以根据输入内容和给定条件，选择下一步操作。'],
  '图片': ['<rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="9.5" r="1.5"/><path d="m4 18 5-5 3 3 4-5 5 6"/>', '图片模型专门用于生成和编辑图像。它可以根据文字描述绘图，也可以按要求修改已有图片。']
};
function typeMark(label) {
  const [symbol, description] = modelTypes[label];
  return '<span class="model-kind" tabindex="0" data-hint="' + escape(description) + '" aria-description="' + escape(description) + '">' + icon(symbol) + escape(label) + '</span>';
}
function renderModels() {
  if (!data) return;
  closeChoice();
  const defaultImage = imageDefault();
  const search = $('#model-search').value.toLowerCase(), source = $('#model-source-filter').value;
  const models = data.models.filter(model => draft.providers.some(provider => provider.id === model.providerId && provider.enabled) && (!source || model.providerId === source) && (model.name + (draft.providers.find(provider => provider.id === model.providerId)?.name || model.providerName)).toLowerCase().includes(search));
  $('#filtered-count').textContent = models.length + ' 个模型'; $('#models-empty').hidden = models.length > 0;
  $('#model-rows').innerHTML = models.map(model => {
    const capacity = draft.modelCapacities?.[model.overrideKey] || model.detectedCapacity || model.capacity;
    const providerName = draft.providers.find(provider => provider.id === model.providerId)?.name || model.providerName;
    const cells = '<tr><td><strong data-hint="' + escape(model.name) + '">' + escape(model.name) + '</strong></td><td data-hint="' + escape(providerName) + '">' + escape(providerName) + '</td><td>';
    if (model.kind === 'special') return cells + typeMark(model.typeLabel) + '</td><td></td><td></td></tr>';
    if (model.kind === 'image') {
      const selected = defaultImage?.providerId === model.providerId && defaultImage.modelId === model.name;
      const automatic = selected && !draft.defaultImageModel;
      const control = model.image?.generation
        ? '<label class="image-default-choice' + (selected ? ' selected' : '') + '"><input type="checkbox" class="image-default" data-automatic="' + automatic + '" data-id="' + escape(model.id) + '" ' + (selected ? 'checked ' : '') + (automatic ? 'disabled ' : '') + 'aria-label="' + escape(model.name + ' · ' + providerName + ' 默认生图') + '"><span>默认生图' + (automatic ? '（自动）' : '') + '</span></label>'
        : '<span class="model-note">仅图片编辑</span>';
      return cells + typeMark('图片') + '</td><td>' + control + '</td><td class="model-strength">' + strengthCell(model) + '</td></tr>';
    }
    const actual = configuredWindow(model, capacity);
    return cells + capacityCell(model, capacity) + '</td><td><div class="model-current">' + editable(model, 'context', contextText(actual)) + '<svg class="context-arrow" width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true"><path d="M3 10h13M11 5l5 5-5 5"/></svg><span class="context-effective" data-effective="' + escape(model.overrideKey) + '">' + contextText(Math.floor(actual * (model.effectivePercent ?? 95) / 100)) + '</span></div></td><td class="model-strength">' + strengthCell(model) + '</td></tr>';
  }).join('');
  for (const button of document.querySelectorAll('[data-measure]')) button.onclick = () => measureModel(models.find(model => model.id === button.dataset.measure));
  for (const select of document.querySelectorAll('.image-strength')) {
    const capability = capabilityFor(models.find(item => item.overrideKey === select.dataset.key), select.dataset.field);
    setChoices(select, explicitStrengths(capability).map(level => ({ value: level, label: strengthLabel(level) })), select.value);
    // Unknown ordering must not display an invented default as the saved choice.
    if (!select.value) select.querySelector('.choice-value').textContent = '未指定';
    select.onchange = () => {
      draft.imageStrengths ||= {};
      const key = select.dataset.key, field = select.dataset.field, choice = draft.imageStrengths[key] ||= {};
      if (select.value) choice[field] = select.value; else delete choice[field];
      if (!Object.keys(choice).length) delete draft.imageStrengths[key];
      changed();
    };
  }
  for (const input of document.querySelectorAll('.image-default')) input.onchange = () => {
    const model = models.find(item => item.id === input.dataset.id);
    draft.defaultImageModel = input.checked ? { providerId: model.providerId, modelId: model.name } : null;
    changed(); renderModels();
    [...document.querySelectorAll('.image-default')].find(item => item.dataset.id === model.id)?.focus();
  };

}
function render(result) {
  data = result; draft = structuredClone(result.settings); dirty = false;
  $('#version').textContent = 'v' + result.version;
  $('#add-source').disabled = $('#refresh-models').disabled = $('#check-update').disabled = false;
  renderSourceFilters();
  setChoices($('#image-routing'), [{ value: 'official', label: '官方生图设置' }, { value: 'custom', label: '自定义生图设置' }], draft.imageRouting);
  renderSources(); renderModels(); updateCounts();
}
function view(name) {
  closeChoice();
  for (const button of document.querySelectorAll('[data-view]')) button.classList.toggle('active', button.dataset.view === name);
  for (const item of document.querySelectorAll('.view')) item.hidden = item.id !== 'view-' + name;
  $('#page-name').textContent = ({ sources: 'API 来源', models: '模型与上下文', about: '使用说明' })[name];
}
for (const button of document.querySelectorAll('[data-view]')) button.onclick = () => view(button.dataset.view);
for (const button of document.querySelectorAll('[data-theme]')) if (button.tagName === 'BUTTON') button.onclick = () => theme(button.dataset.theme);
function theme(value) { document.documentElement.dataset.theme = value; localStorage.setItem('console-theme', value); for (const button of document.querySelectorAll('button[data-theme]')) button.classList.toggle('selected', button.dataset.theme === value); }
theme(localStorage.getItem('console-theme') || 'auto');
$('#add-source').onclick = () => {
  if (!draft) return;
  const id = 'p_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12);
  draft.providers.push({ id, name: 'API 来源 ' + (draft.providers.length + 1), baseUrl: '', apiKey: '', enabled: true, imageModel: '', imageEditModel: '', imageEditFormat: 'json' });
  renderSources(); renderSourceFilters(); updateCounts(); $('.source-card:last-child [data-field=baseUrl]').focus();
};
$('#model-search').oninput = renderModels; $('#model-source-filter').onchange = renderModels;
$('#image-routing').onchange = () => { draft.imageRouting = $('#image-routing').value; changed(); };
$('#refresh-models').onclick = async () => {
  if (await flush() && !$('#refresh-models').disabled) await refreshCatalog(true);
};
$('#model-rows').onclick = event => {
  const button = event.target.closest('button');
  if (button?.hasAttribute('data-recheck')) recheckModel(button.closest('.effort-row').dataset.id);
  else if (button?.dataset.edit) editModel(button, data.models.find(model => model.overrideKey === button.dataset.key));
};
$('#check-update').onclick = async () => {
  const button = $('#check-update'), label = button.querySelector('span');
  button.disabled = true;
  try {
    if (!await flush()) return;
    label.textContent = '正在检测…';
    const result = await api('update/check', {});
    if (!result.version) { await ask('已是最新版', '当前版本 ' + $('#version').textContent + '，无需更新。'); return; }
    if (!await ask('更新至 v' + result.version + '？', '现有设置和数据会保留。更新完成后，请完全退出客户端再重新打开。', '立即更新')) return;
    label.textContent = '正在更新…';
    const installed = await api('update/install', { version: result.version });
    $('#version').textContent = 'v' + installed.version;
    if (installed.next) {
      const next = new URL(installed.next);
      next.search = '?updated';
      location.replace(next);
      return;
    }
    await ask('已更新至 v' + installed.version, '请关闭所有控制台标签页，重新打开控制台。完全退出 ChatGPT 后再从原入口启动。');
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; label.textContent = '检测更新'; }
};
api('state').then(result => {
  if (!result.catalogProgress) throw new Error('控制台后台仍在运行旧版本。请关闭所有控制台标签页，再从控制台入口重新打开。');
  render(result);
  if (justUpdated) ask('已更新至 v' + result.version, '请完全退出 ChatGPT，再从原入口启动。');
  if (result.checking) refreshCatalog(false);
}).catch(error => { $('#load-error').textContent = error.message; $('#load-error').hidden = false; });
