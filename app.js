import { PROVIDER_PRESETS, presetById } from './lib/presets.js';
import { byteLength, normalizePath, runAgentLoop } from './lib/agent-core.js';

/* ---------------- helpers ---------------- */
const $ = (id) => document.getElementById(id);
const STORAGE = {
  settings: 'rockyai.settings',
  history: 'rockyai.history',
  feed: 'rockyai.feed',
  workspace: 'rockyai.workspace',
  mode: 'rockyai.mode',
};

const DEFAULT_SETTINGS = {
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1',
  model: 'gpt-4o-mini',
  api: 'chat-completions',
  apiKey: '',
  token: '',
  temperature: '',
  maxTokens: '',
  timeout: 55000,
  maxTurns: 12,
  approval: 'ask',
  system: '',
  headers: '',
};

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch { return fallback; }
}

function save(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    toast('Penyimpanan browser penuh — data terbaru tidak ikut tersimpan.', 'error');
    return false;
  }
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}

function codeBlockHtml({ lang, code }) {
  const safeLang = String(lang || '').replace(/\W/g, '');
  return `<pre><code${safeLang ? ` data-lang="${safeLang}"` : ''}>${escapeHtml(String(code).replace(/\n$/, ''))}</code></pre>`;
}

function renderMarkdown(source) {
  const codeBlocks = [];
  let text = String(source ?? '').replace(/```([\w+-]*)\n?([\s\S]*?)```/g, (match, lang, code) => {
    codeBlocks.push({ lang, code });
    return `\u0000CB${codeBlocks.length - 1}\u0000`;
  });
  text = escapeHtml(text);
  text = text.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?]|$)/g, '$1<em>$2</em>');
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+|\/[^)\s]*)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  const lines = text.split('\n');
  const out = [];
  let list = null;
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${para.join('<br>')}</p>`); para = []; } };
  const closeList = () => { if (list) { out.push(`</${list}>`); list = null; } };
  for (const line of lines) {
    const placeholder = /^\u0000CB(\d+)\u0000$/.exec(line.trim());
    if (placeholder) {
      flushPara(); closeList();
      out.push(codeBlockHtml(codeBlocks[Number(placeholder[1])]));
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara(); closeList();
      out.push(`<h${heading[1].length}>${heading[2]}</h${heading[1].length}>`);
      continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); closeList(); out.push('<hr>'); continue; }
    if (/^\s*>\s?/.test(line)) { flushPara(); closeList(); out.push(`<blockquote>${line.replace(/^\s*>\s?/, '')}</blockquote>`); continue; }
    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushPara();
      const kind = bullet ? 'ul' : 'ol';
      if (list !== kind) { closeList(); out.push(`<${kind}>`); list = kind; }
      out.push(`<li>${(bullet || ordered)[1]}</li>`);
      continue;
    }
    closeList();
    if (!line.trim()) { flushPara(); continue; }
    para.push(line);
  }
  flushPara(); closeList();
  return out.join('').replace(/\u0000CB(\d+)\u0000/g, (match, index) => codeBlockHtml(codeBlocks[Number(index)]));
}

let toastTimer = null;
function toast(message, kind = 'ok') {
  const el = $('toast');
  el.textContent = message;
  el.dataset.kind = kind;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Two-step confirm on a button: first click arms it, second click runs action. */
function confirmAction(button, runLabel, action) {
  if (button.dataset.armed === '1') {
    delete button.dataset.armed;
    button.textContent = button.dataset.label || button.textContent;
    action();
    return;
  }
  button.dataset.label = button.textContent;
  button.dataset.armed = '1';
  button.textContent = runLabel;
  setTimeout(() => {
    if (button.dataset.armed === '1') {
      delete button.dataset.armed;
      button.textContent = button.dataset.label;
    }
  }, 3000);
}

/* ---------------- state ---------------- */
const storedSettings = load(STORAGE.settings, null);
let settings = { ...DEFAULT_SETTINGS, ...(storedSettings && typeof storedSettings === 'object' ? storedSettings : {}) };
let histories = load(STORAGE.history, { agent: [], chat: [] });
let feed = load(STORAGE.feed, []);
let workspace = load(STORAGE.workspace, {});
let mode = load(STORAGE.mode, 'agent') === 'chat' ? 'chat' : 'agent';
let busy = false;
let aborted = false;
let runtimeAuto = false;
let activeController = null;
let pendingApproval = null;
let currentFilePath = null; // null = new file modal
let feedNodes = [];

// One history per mode: tool messages never leak into plain chat requests.
if (Array.isArray(histories)) histories = { agent: histories, chat: [] };
if (!histories || typeof histories !== 'object' || Array.isArray(histories)) histories = { agent: [], chat: [] };
if (!Array.isArray(histories.agent)) histories.agent = [];
if (!Array.isArray(histories.chat)) histories.chat = [];
if (!Array.isArray(feed)) feed = [];
if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) workspace = {};

/* ---------------- DOM ---------------- */
const messagesEl = $('messages');
const streamEl = $('stream');
const promptEl = $('prompt');
const heroEl = $('hero');

function nearBottom() {
  return streamEl.scrollHeight - streamEl.scrollTop - streamEl.clientHeight < 140;
}

function scrollBottom(force = false) {
  const should = force || nearBottom();
  if (should) streamEl.scrollTop = streamEl.scrollHeight;
}

function setStatus(text, state = 'idle') {
  $('statusText').textContent = text;
  $('statusPill').dataset.state = state;
}

function setBusy(value) {
  busy = value;
  $('sendBtn').disabled = value;
  $('stopBtn').hidden = !value;
  $('modeAgentBtn').disabled = value;
  $('modeChatBtn').disabled = value;
}

function applyChrome() {
  const preset = presetById(settings.provider);
  const label = preset ? preset.label : 'Custom';
  $('providerChip').textContent = `${label} · ${settings.model || 'tanpa model'}`;
  $('providerChip').dataset.ok = settings.apiKey ? '1' : '0';
  $('providerChip').title = settings.apiKey ? 'API key tersimpan di browser ini' : 'Memakai key dari environment server (bila ada)';
  $('modelLine').textContent = `${label} · ${settings.model || '—'} · ${settings.api}`;
  promptEl.placeholder = mode === 'agent' ? 'Tulis perintah untuk RockyAI…' : 'Tulis pesan untuk RockyAI…';
  $('modeAgentBtn').classList.toggle('active', mode === 'agent');
  $('modeChatBtn').classList.toggle('active', mode === 'chat');
  $('modeAgentBtn').setAttribute('aria-selected', String(mode === 'agent'));
  $('modeChatBtn').setAttribute('aria-selected', String(mode === 'chat'));
}

function updateSessionTitle() {
  const firstUser = feed.find((item) => item.kind === 'user');
  const text = firstUser ? String(firstUser.text) : '';
  $('sessionTitle').textContent = text
    ? text.replace(/\s+/g, ' ').slice(0, 46) + (text.length > 46 ? '…' : '')
    : 'Sesi baru';
}

/* ---------------- feed rendering ---------------- */
function labelEl(text) {
  const span = document.createElement('span');
  span.className = 'role-label';
  span.textContent = text;
  return span;
}

function bodyEl(html, { markdown = false, plain = false } = {}) {
  const div = document.createElement('div');
  div.className = 'msg-body';
  if (markdown) div.classList.add('md');
  if (plain) div.style.whiteSpace = 'pre-wrap';
  if (markdown) div.innerHTML = html;
  else div.textContent = html;
  return div;
}

function renderApproval(node, item) {
  node.className = `msg approval`;
  node.dataset.state = item.state;
  node.replaceChildren();
  const head = document.createElement('div');
  head.className = 'approval-head';
  head.textContent = item.state === 'pending' ? '⚠ Permintaan persetujuan' : item.state === 'approved' ? '✓ Disetujui' : '✕ Ditolak';
  const verb = document.createElement('div');
  verb.className = 'approval-verb';
  verb.textContent = item.verb;
  const detail = document.createElement('code');
  detail.className = 'approval-detail';
  detail.textContent = item.detail;
  node.append(head, verb, detail);
  if (item.preview) {
    const preview = document.createElement('pre');
    preview.className = 'approval-preview';
    preview.textContent = item.preview;
    node.append(preview);
  }
  if (item.state === 'pending') {
    const actions = document.createElement('div');
    actions.className = 'approval-actions';
    const allow = document.createElement('button');
    allow.className = 'btn primary';
    allow.textContent = 'Izinkan';
    allow.onclick = () => settleApproval(item, true, false);
    const always = document.createElement('button');
    always.className = 'btn ghost';
    always.textContent = 'Selalu izinkan (sesi ini)';
    always.onclick = () => settleApproval(item, true, true);
    const deny = document.createElement('button');
    deny.className = 'btn danger';
    deny.textContent = 'Tolak';
    deny.onclick = () => settleApproval(item, false, false);
    actions.append(allow, always, deny);
    node.append(actions);
  } else {
    const state = document.createElement('span');
    state.className = 'approval-state';
    state.textContent = item.state === 'approved' ? 'edit dijalankan' : 'agent diminta tidak mengulang';
    node.append(state);
  }
}

function renderActivity(node, item) {
  node.className = 'msg activity';
  node.dataset.state = item.state;
  node.replaceChildren();
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'activity-row';
  const icon = document.createElement('span');
  icon.className = 'activity-icon';
  icon.textContent = '◈';
  const code = document.createElement('code');
  code.textContent = item.text;
  const state = document.createElement('span');
  state.className = 'activity-state';
  state.textContent = item.state === 'run' ? 'berjalan' : item.state === 'error' ? 'gagal' : 'selesai';
  row.append(icon, code, state);
  row.onclick = () => node.classList.toggle('open');
  node.append(row);
  if (item.output != null) {
    const out = document.createElement('div');
    out.className = 'activity-out';
    const pre = document.createElement('pre');
    pre.textContent = item.output;
    out.append(pre);
    node.append(out);
    if (item.state === 'error') node.classList.add('open');
  }
}

function renderItem(item) {
  const node = item._node;
  if (!node) return;
  if (item.kind === 'approval') return renderApproval(node, item);
  if (item.kind === 'activity') return renderActivity(node, item);
  node.className = `msg ${item.kind}`;
  node.replaceChildren();
  if (item.kind === 'user') {
    node.append(labelEl('ANDA'), bodyEl(item.text, { plain: true }));
  } else if (item.kind === 'assistant') {
    node.append(labelEl('◈ ROCKYAI'));
    const body = bodyEl(renderMarkdown(item.text), { markdown: true });
    if (item.streaming) body.classList.add('caret');
    node.append(body);
  } else {
    node.append(bodyEl(item.text, { plain: true }));
  }
}

function appendItem(item) {
  const node = document.createElement('div');
  item._node = node;
  feed.push(item);
  feedNodes.push(node);
  messagesEl.append(node);
  renderItem(item);
  heroEl.hidden = true;
  scrollBottom();
  return item;
}

function updateItem(item) {
  renderItem(item);
  scrollBottom();
}

function restoreFeed() {
  messagesEl.replaceChildren();
  feedNodes = [];
  for (const item of feed) {
    if (item.kind === 'approval' && item.state === 'pending') {
      item.state = 'denied';
      item.detail = `${item.detail} · (sesi dimuat ulang)`;
    }
    if (item.kind === 'activity' && item.state === 'run') item.state = 'done';
    const node = document.createElement('div');
    item._node = node;
    feedNodes.push(node);
    messagesEl.append(node);
    renderItem(item);
  }
  heroEl.hidden = feed.length > 0;
}

function persistFeed() {
  const slim = feed.map((item) => ({
    kind: item.kind,
    text: item.text,
    output: item.output,
    state: item.state,
    verb: item.verb,
    detail: item.detail,
    preview: item.preview,
  }));
  save(STORAGE.feed, slim);
}

function persistAll() {
  save(STORAGE.history, histories);
  persistFeed();
  save(STORAGE.workspace, workspace);
  save(STORAGE.mode, mode);
}

/* ---------------- approval ---------------- */
function settleApproval(item, approved, always) {
  if (item.state !== 'pending') return;
  item.state = approved ? 'approved' : 'denied';
  if (approved && always) {
    runtimeAuto = true;
    toast('Persetujuan otomatis aktif untuk sesi ini.');
  }
  updateItem(item);
  const resolve = item._resolve;
  item._resolve = null;
  pendingApproval = null;
  resolve(approved);
}

function askApproval(call, args) {
  return new Promise((resolve) => {
    const verb = call.name === 'write_file' ? 'Tulis / buat file' : 'Edit file';
    const detail = typeof args.path === 'string' ? args.path : '(path tidak valid)';
    let preview = '';
    if (call.name === 'write_file' && typeof args.content === 'string') {
      preview = args.content.length > 900 ? `${args.content.slice(0, 900)}\n… (${args.content.length} karakter)` : args.content;
    } else if (call.name === 'edit_file') {
      preview = `— lama:\n${String(args.old_text ?? '').slice(0, 450)}\n— baru:\n${String(args.new_text ?? '').slice(0, 450)}`;
    }
    const item = appendItem({ kind: 'approval', verb, detail, preview, state: 'pending' });
    item._resolve = resolve;
    pendingApproval = item;
    setStatus('menunggu persetujuan…', 'wait');
    scrollBottom(true);
  });
}

/* ---------------- model transport ---------------- */
function parseHeaderLines(text) {
  const headers = {};
  for (const line of String(text || '').split('\n')) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const name = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (/^[A-Za-z0-9-]{1,64}$/.test(name) && value) headers[name] = value;
  }
  return headers;
}

function payloadSettings() {
  const out = {
    endpoint: settings.endpoint,
    model: settings.model,
    api: settings.api,
    timeout: Number(settings.timeout) || 55000,
  };
  if (settings.apiKey && settings.apiKey.trim()) out.apiKey = settings.apiKey.trim();
  if (settings.token && settings.token.trim()) out.token = settings.token.trim();
  if (settings.temperature !== '' && settings.temperature != null && Number.isFinite(Number(settings.temperature))) {
    out.temperature = Number(settings.temperature);
  }
  if (settings.maxTokens && Number.isFinite(Number(settings.maxTokens))) out.maxTokens = Number(settings.maxTokens);
  const headers = parseHeaderLines(settings.headers);
  if (Object.keys(headers).length) out.headers = headers;
  return out;
}

function trimMessages(messages) {
  const list = messages.slice();
  let guard = 0;
  while (list.length > 3 && guard < 60 && JSON.stringify(list).length > 1_400_000) {
    list.splice(1, 2);
    guard += 1;
  }
  return list;
}

async function readError(res) {
  try {
    const data = await res.json();
    return data.error || `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

async function callChatOnce({ messages, tools }) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ settings: payloadSettings(), messages: trimMessages(messages), tools, stream: false }),
    signal: activeController?.signal,
  });
  if (!res.ok) throw new Error(await readError(res));
  const json = await res.json();
  return json.data;
}

/* ---------------- send flows ---------------- */
function pushUser(text) {
  appendItem({ kind: 'user', text });
}

async function sendAgent(text) {
  pushUser(text);
  setBusy(true);
  activeController = new AbortController();
  setStatus('menganalisis…', 'busy');
  try {
    const finalText = await runAgentLoop({
      task: text,
      history: histories.agent,
      workspace,
      settings: {
        api: settings.api,
        maxTurns: settings.maxTurns,
        approval: runtimeAuto ? 'auto' : settings.approval,
        system: settings.system,
      },
      callModel: ({ messages, tools }) => callChatOnce({ messages, tools }),
      onStatus: (status) => (status ? setStatus(status, 'busy') : setStatus('siap', 'idle')),
      onActivity: (activityText) => appendItem({ kind: 'activity', text: activityText, output: null, state: 'run' }),
      onToolResult: (name, output, info) => {
        const last = feed.at(-1);
        if (last?.kind === 'activity') {
          last.output = String(output ?? '');
          const failed = !info.approved || /^Tool error:/i.test(String(output)) || /^Unknown tool/i.test(String(output));
          last.state = failed ? 'error' : 'done';
          updateItem(last);
        }
        if (name === 'write_file' || name === 'edit_file') renderFiles();
      },
      onIntermediate: (text) => appendItem({ kind: 'assistant', text, streaming: false }),
      onApproval: askApproval,
      shouldStop: () => aborted,
    });
    appendItem({ kind: 'assistant', text: finalText });
    setStatus('siap', 'idle');
  } catch (error) {
    if (error.message === 'STOPPED' || error.name === 'AbortError') {
      appendItem({ kind: 'system', text: 'Dijeda oleh Anda. Riwayat tetap tersimpan — lanjutkan kapan saja.' });
      setStatus('dijeda', 'idle');
    } else {
      appendItem({ kind: 'error', text: `Permintaan gagal: ${error.message}` });
      setStatus('error', 'error');
    }
  } finally {
    setBusy(false);
    activeController = null;
    aborted = false;
    renderFiles();
    persistAll();
    updateSessionTitle();
  }
}

async function sendChat(text) {
  pushUser(text);
  histories.chat.push({ role: 'user', content: text });
  const assistant = appendItem({ kind: 'assistant', text: '', streaming: true });
  setBusy(true);
  setStatus('menghubungkan…', 'busy');
  let gotAny = false;
  try {
    activeController = new AbortController();
    const messages = trimMessages([
      ...(settings.system ? [{ role: 'system', content: settings.system }] : []),
      ...histories.chat,
    ]);
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: payloadSettings(), messages, stream: true }),
      signal: activeController.signal,
    });
    if (!res.ok || !res.body) throw new Error(await readError(res));
    setStatus('mengetik…', 'busy');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let done = false;
    let pendingRender = false;
    const scheduleRender = () => {
      if (pendingRender) return;
      pendingRender = true;
      requestAnimationFrame(() => {
        pendingRender = false;
        updateItem(assistant);
      });
    };
    while (!done) {
      const { value, done: readerDone } = await reader.read();
      if (readerDone) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (payload === '[DONE]') { done = true; break; }
          let event;
          try { event = JSON.parse(payload); } catch { continue; }
          if (event.error) throw new Error(event.error);
          if (typeof event.delta === 'string' && event.delta) {
            assistant.text += event.delta;
            gotAny = true;
            scheduleRender();
          }
        }
      }
    }
    assistant.streaming = false;
    if (!assistant.text) assistant.text = '(Model tidak mengembalikan teks.)';
    updateItem(assistant);
    histories.chat.push({ role: 'assistant', content: assistant.text });
    setStatus('siap', 'idle');
  } catch (error) {
    assistant.streaming = false;
    if (error.name === 'AbortError') {
      if (!assistant.text) {
        const index = feed.indexOf(assistant);
        if (index >= 0) { feed.splice(index, 1); feedNodes.splice(index, 1); }
        assistant._node?.remove();
      } else {
        histories.chat.push({ role: 'assistant', content: assistant.text });
      }
      appendItem({ kind: 'system', text: 'Streaming dihentikan.' });
      setStatus('dijeda', 'idle');
    } else {
      if (!gotAny) {
        const index = feed.indexOf(assistant);
        if (index >= 0) { feed.splice(index, 1); feedNodes.splice(index, 1); }
        assistant._node?.remove();
      } else {
        histories.chat.push({ role: 'assistant', content: assistant.text });
      }
      appendItem({ kind: 'error', text: `Permintaan gagal: ${error.message}` });
      setStatus('error', 'error');
    }
  } finally {
    setBusy(false);
    activeController = null;
    aborted = false;
    persistAll();
    updateSessionTitle();
  }
}

async function send(text) {
  if (busy || !text.trim()) return;
  const trimmed = text.trim();
  promptEl.value = '';
  autosize();
  if (mode === 'agent') await sendAgent(trimmed);
  else await sendChat(trimmed);
}

function stopEverything() {
  if (!busy) return;
  aborted = true;
  activeController?.abort();
  if (pendingApproval) settleApproval(pendingApproval, false, false);
  setStatus('menghentikan…', 'busy');
}

/* ---------------- session ---------------- */
function clearSession(message = 'Percakapan dibersihkan.') {
  if (busy) { toast('Tunggu request selesai atau tekan Berhenti dulu.', 'error'); return; }
  histories = { agent: [], chat: [] };
  feed = [];
  runtimeAuto = false;
  restoreFeed();
  persistAll();
  updateSessionTitle();
  setStatus('siap', 'idle');
  toast(message);
}

/* ---------------- files ---------------- */
function fileExt(path) {
  const name = path.split('/').pop();
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(index + 1).slice(0, 5) : 'txt';
}

function renderFiles() {
  const list = $('fileList');
  list.replaceChildren();
  const paths = Object.keys(workspace).sort((a, b) => a.localeCompare(b));
  for (const path of paths) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.title = path;
    if (path === currentFilePath) button.classList.add('active');
    const ext = document.createElement('span');
    ext.className = 'file-ext';
    ext.textContent = fileExt(path);
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = path.split('/').pop();
    button.append(ext, name);
    button.onclick = () => openFile(path);
    li.append(button);
    list.append(li);
  }
  $('fileEmpty').hidden = paths.length > 0;
}

function updateEditorMeta() {
  const content = $('fileEditor').value;
  const lines = content ? content.split('\n').length : 0;
  $('fileMeta').textContent = `${lines} baris · ${formatBytes(byteLength(content))}`;
}

function openFile(path) {
  if (!Object.hasOwn(workspace, path)) return;
  currentFilePath = path;
  $('fileTitle').textContent = path;
  $('filePathField').hidden = true;
  $('fileEditor').value = String(workspace[path] ?? '');
  $('fileDeleteBtn').hidden = false;
  $('fileDownloadBtn').hidden = false;
  $('fileState').textContent = '';
  updateEditorMeta();
  openModal('fileModal');
  renderFiles();
  setTimeout(() => $('fileEditor').focus(), 60);
}

function newFile() {
  currentFilePath = null;
  $('fileTitle').textContent = 'File baru';
  $('filePathField').hidden = false;
  $('filePath').value = '';
  $('fileEditor').value = '';
  $('fileDeleteBtn').hidden = true;
  $('fileDownloadBtn').hidden = true;
  $('fileState').textContent = '';
  updateEditorMeta();
  openModal('fileModal');
  renderFiles();
  setTimeout(() => $('filePath').focus(), 60);
}

function saveFile() {
  const content = $('fileEditor').value;
  let path = currentFilePath;
  if (!path) {
    try {
      path = normalizePath($('filePath').value);
    } catch (error) {
      toast(error.message, 'error');
      return;
    }
    if (Object.hasOwn(workspace, path)) {
      toast(`File sudah ada: ${path}`, 'error');
      return;
    }
  }
  workspace[path] = content;
  currentFilePath = path;
  persistAll();
  renderFiles();
  closeModal('fileModal');
  toast(`Tersimpan: ${path}`);
}

function deleteFile() {
  if (!currentFilePath) return;
  const path = currentFilePath;
  delete workspace[path];
  currentFilePath = null;
  persistAll();
  renderFiles();
  closeModal('fileModal');
  toast(`Dihapus: ${path}`);
}

function downloadFile() {
  if (!currentFilePath) return;
  const content = $('fileEditor').value;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = currentFilePath.split('/').pop() || 'file.txt';
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ---------------- modals ---------------- */
function openModal(id) {
  $(id).hidden = false;
  document.body.style.overflow = 'hidden';
}

function closeModal(id) {
  $(id).hidden = true;
  if ($('settingsModal').hidden && $('fileModal').hidden) document.body.style.overflow = '';
}

/* ---------------- settings ---------------- */
function fillSettingsForm() {
  const presetSelect = $('setPreset');
  presetSelect.replaceChildren();
  for (const preset of PROVIDER_PRESETS) {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = preset.label + (preset.local ? ' · hanya lokal' : '');
    presetSelect.append(option);
  }
  presetSelect.value = settings.provider;
  $('setEndpoint').value = settings.endpoint;
  $('setModel').value = settings.model;
  $('setApi').value = settings.api;
  $('setKey').value = settings.apiKey;
  $('setToken').value = settings.token;
  $('setTemperature').value = settings.temperature;
  $('setMaxTokens').value = settings.maxTokens;
  $('setTimeoutMs').value = settings.timeout;
  $('setMaxTurns').value = settings.maxTurns;
  $('setApproval').value = settings.approval;
  $('setSystem').value = settings.system;
  $('setHeaders').value = settings.headers;
  updateApprovalNote();
}

function updateApprovalNote() {
  $('approvalNote').textContent = $('setApproval').value === 'auto'
    ? 'Semua edit file dijalankan tanpa konfirmasi. Hanya aktif di perangkat ini.'
    : 'Tiap write_file / edit_file akan diminta konfirmasi di chat.';
}

function collectSettingsForm() {
  const provider = $('setPreset').value;
  const endpoint = $('setEndpoint').value.trim();
  const model = $('setModel').value.trim();
  const api = $('setApi').value;
  const temperature = $('setTemperature').value.trim();
  const maxTokens = $('setMaxTokens').value.trim();
  const timeout = Number($('setTimeoutMs').value);
  const maxTurns = Number($('setMaxTurns').value);
  const approval = $('setApproval').value;

  if (!endpoint) throw new Error('Endpoint wajib diisi.');
  let url;
  try { url = new URL(endpoint); } catch { throw new Error('Endpoint harus URL valid, contoh: https://api.openai.com/v1'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Endpoint harus http atau https.');
  if (!model) throw new Error('Model wajib diisi.');
  if (!['chat-completions', 'responses', 'completions'].includes(api)) throw new Error('API style tidak dikenal.');
  if (temperature !== '' && (!Number.isFinite(Number(temperature)) || Number(temperature) < 0 || Number(temperature) > 2)) {
    throw new Error('Temperature harus antara 0 dan 2 (atau kosongkan).');
  }
  if (maxTokens !== '' && (!Number.isInteger(Number(maxTokens)) || Number(maxTokens) < 1)) throw new Error('Max tokens harus bilangan bulat positif.');
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 300000) throw new Error('Timeout harus 1000–300000 ms.');
  if (!Number.isInteger(maxTurns) || maxTurns < 1 || maxTurns > 30) throw new Error('Putaran agent harus 1–30.');
  if (!['ask', 'auto'].includes(approval)) throw new Error('Mode persetujuan tidak dikenal.');

  return {
    provider,
    endpoint,
    model,
    api,
    apiKey: $('setKey').value.trim(),
    token: $('setToken').value.trim(),
    temperature,
    maxTokens,
    timeout,
    maxTurns,
    approval,
    system: $('setSystem').value,
    headers: $('setHeaders').value,
  };
}

function openSettings() {
  fillSettingsForm();
  openModal('settingsModal');
  setTimeout(() => $('setPreset').focus(), 60);
}

function saveSettingsFromForm() {
  let next;
  try {
    next = collectSettingsForm();
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  settings = next;
  save(STORAGE.settings, settings);
  applyChrome();
  closeModal('settingsModal');
  toast('Pengaturan tersimpan.');
}

async function fetchModels() {
  const button = $('fetchModelsBtn');
  if (button.disabled) return;
  let draft;
  try { draft = collectSettingsForm(); } catch (error) { toast(error.message, 'error'); return; }
  button.disabled = true;
  button.textContent = 'Mengambil…';
  try {
    const res = await fetch('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        settings: {
          endpoint: draft.endpoint,
          apiKey: draft.apiKey || undefined,
          token: draft.token || undefined,
        },
      }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
    const data = json.data;
    const ids = (Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [])
      .map((item) => item.id || item.name)
      .filter(Boolean);
    if (!ids.length) throw new Error('Endpoint tidak mengembalikan daftar model.');
    const list = $('modelList');
    list.replaceChildren();
    for (const id of ids.slice(0, 400)) {
      const option = document.createElement('option');
      option.value = id;
      list.append(option);
    }
    toast(`${ids.length} model tersedia — pilih dari daftar.`);
  } catch (error) {
    toast(`Gagal mengambil model: ${error.message}`, 'error');
  } finally {
    button.disabled = false;
    button.textContent = 'Ambil daftar model';
  }
}

/* ---------------- composer ---------------- */
function autosize() {
  promptEl.style.height = 'auto';
  promptEl.style.height = `${Math.min(promptEl.scrollHeight, 200)}px`;
}

/* ---------------- drawer ---------------- */
function openDrawer() {
  $('sidebar').classList.add('open');
  $('scrim').hidden = false;
}

function closeDrawer() {
  $('sidebar').classList.remove('open');
  $('scrim').hidden = true;
}

/* ---------------- wiring ---------------- */
function wire() {
  $('composer').addEventListener('submit', (event) => {
    event.preventDefault();
    send(promptEl.value);
  });
  promptEl.addEventListener('input', autosize);
  promptEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      $('composer').requestSubmit();
    }
  });

  $('stopBtn').addEventListener('click', stopEverything);
  $('clearBtn').addEventListener('click', () => confirmAction($('clearBtn'), 'Konfirmasi?', clearSession));
  $('newChatBtn').addEventListener('click', () => {
    if (busy) { toast('Sedang berjalan — tekan Berhenti dulu.', 'error'); return; }
    clearSession();
    closeDrawer();
    promptEl.focus();
  });

  for (const button of document.querySelectorAll('#suggestions .card')) {
    button.addEventListener('click', () => send(button.dataset.prompt));
  }

  $('modeAgentBtn').addEventListener('click', () => setMode('agent'));
  $('modeChatBtn').addEventListener('click', () => setMode('chat'));

  $('settingsBtn').addEventListener('click', () => { openSettings(); closeDrawer(); });
  $('closeSettingsBtn').addEventListener('click', () => closeModal('settingsModal'));
  $('cancelSettingsBtn').addEventListener('click', () => closeModal('settingsModal'));
  $('saveSettingsBtn').addEventListener('click', saveSettingsFromForm);
  $('fetchModelsBtn').addEventListener('click', fetchModels);
  $('setPreset').addEventListener('change', () => {
    const preset = presetById($('setPreset').value);
    if (preset?.endpoint) {
      $('setEndpoint').value = preset.endpoint;
      $('setModel').value = preset.model;
    }
    if (preset?.local) toast('Endpoint localhost hanya jalan saat dev lokal, bukan di Vercel.');
  });
  $('setApproval').addEventListener('change', updateApprovalNote);
  $('toggleKeyBtn').addEventListener('click', () => {
    const input = $('setKey');
    const showing = input.type === 'text';
    input.type = showing ? 'password' : 'text';
    $('toggleKeyBtn').textContent = showing ? 'Tampil' : 'Sembunyi';
  });

  $('resetConversationBtn').addEventListener('click', () => confirmAction($('resetConversationBtn'), 'Yakin?', clearSession));
  $('resetWorkspaceBtn').addEventListener('click', () => confirmAction($('resetWorkspaceBtn'), 'Kosongkan?', () => {
    workspace = {};
    persistAll();
    renderFiles();
    toast('Workspace dikosongkan.');
  }));
  $('resetSettingsBtn').addEventListener('click', () => confirmAction($('resetSettingsBtn'), 'Reset?', () => {
    settings = { ...DEFAULT_SETTINGS };
    save(STORAGE.settings, settings);
    fillSettingsForm();
    applyChrome();
    toast('Pengaturan direset ke default.');
  }));

  for (const root of document.querySelectorAll('.modal-root')) {
    root.querySelector('.modal-backdrop')?.addEventListener('click', () => closeModal(root.id));
  }
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!$('fileModal').hidden) closeModal('fileModal');
      else if (!$('settingsModal').hidden) closeModal('settingsModal');
      else closeDrawer();
    }
    if ((event.ctrlKey || event.metaKey) && event.key === ',') {
      event.preventDefault();
      openSettings();
    }
  });

  $('addFileBtn').addEventListener('click', newFile);
  $('fileCloseBtn').addEventListener('click', () => closeModal('fileModal'));
  $('fileCancelBtn').addEventListener('click', () => closeModal('fileModal'));
  $('fileSaveBtn').addEventListener('click', saveFile);
  $('fileDownloadBtn').addEventListener('click', downloadFile);
  $('fileDeleteBtn').addEventListener('click', () => confirmAction($('fileDeleteBtn'), 'Hapus permanen?', deleteFile));
  $('fileEditor').addEventListener('input', updateEditorMeta);
  $('fileEditor').addEventListener('keydown', (event) => {
    if (event.key === 'Tab') {
      event.preventDefault();
      const editor = event.target;
      const { selectionStart, selectionEnd } = editor;
      editor.value = `${editor.value.slice(0, selectionStart)}  ${editor.value.slice(selectionEnd)}`;
      editor.selectionStart = editor.selectionEnd = selectionStart + 2;
      updateEditorMeta();
    }
  });

  $('menuBtn').addEventListener('click', openDrawer);
  $('sidebarClose').addEventListener('click', closeDrawer);
  $('scrim').addEventListener('click', closeDrawer);

  window.addEventListener('beforeunload', persistAll);
}

function setMode(next) {
  if (busy) { toast('Sedang berjalan — tekan Berhenti dulu.', 'error'); return; }
  mode = next;
  save(STORAGE.mode, mode);
  applyChrome();
  promptEl.focus();
}

/* ---------------- init ---------------- */
function init() {
  wire();
  applyChrome();
  updateSessionTitle();
  restoreFeed();
  renderFiles();
  setStatus('siap', 'idle');
  if (!storedSettings) {
    setTimeout(() => {
      openSettings();
      toast('Hubungkan provider Anda untuk mulai (key disimpan di browser).');
    }, 350);
  }
  promptEl.focus();
}

init();
