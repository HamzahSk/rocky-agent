import { PROVIDER_PRESETS, presetById } from './lib/presets.js';
import { byteLength, normalizePath, runAgentLoop } from './lib/agent-core.js';
import { buildStreamData, createStreamAccumulator } from './lib/stream.js';
import { SESSION_COOKIE_MAX_AGE, SESSION_COOKIE_PATH, SESSION_COOKIE_PREFIX, packSession, unpackSession } from './lib/cookies.js';
import { extractText } from './lib/protocol.js';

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
  github: { on: false, repo: '', ref: '' },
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

/* ---------------- session cookies ---------------- */
function cookieJar() {
  const jar = {};
  for (const part of document.cookie.split('; ')) {
    const eq = part.indexOf('=');
    if (eq > 0) jar[part.slice(0, eq)] = part.slice(eq + 1);
  }
  return jar;
}

function clearSessionCookie(name) {
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${name}=; Path=${SESSION_COOKIE_PATH}; Max-Age=0; SameSite=Lax${secure}`;
}

function readSessionFromCookies() {
  const jar = cookieJar();
  const chunks = [];
  for (let index = 0; index < 16; index += 1) {
    const value = jar[`${SESSION_COOKIE_PREFIX}${index}`];
    if (value) chunks.push(value);
    else break;
  }
  return unpackSession(chunks);
}

function writeSessionCookies() {
  const chunks = packSession({ mode, histories, feed });
  for (let index = 0; index < 16; index += 1) clearSessionCookie(`${SESSION_COOKIE_PREFIX}${index}`);
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  chunks.forEach((value, index) => {
    document.cookie = `${SESSION_COOKIE_PREFIX}${index}=${value}; Path=${SESSION_COOKIE_PATH}; Max-Age=${SESSION_COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
  });
}

let cookieTimer = null;
function scheduleSessionCookie() {
  clearTimeout(cookieTimer);
  cookieTimer = setTimeout(() => {
    try { writeSessionCookies(); } catch { /* quota or private mode — localStorage still holds the session */ }
  }, 400);
}

/* ---------------- state ---------------- */
const storedSettings = load(STORAGE.settings, null);
let settings = { ...DEFAULT_SETTINGS, ...(storedSettings && typeof storedSettings === 'object' ? storedSettings : {}) };
if (!settings.github || typeof settings.github !== 'object') settings.github = { ...DEFAULT_SETTINGS.github };
else settings.github = { ...DEFAULT_SETTINGS.github, ...settings.github };
// Personal access tokens are no longer used (GitHub App only) — purge any stored one.
if ('token' in settings.github) {
  delete settings.github.token;
  try { localStorage.setItem(STORAGE.settings, JSON.stringify(settings)); } catch { /* ignore */ }
}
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
let fileSource = 'local'; // 'local' | 'gh'
let ghFileMeta = null;
let feedNodes = [];
// GitHub App session as reported by /api/github-auth (tokens never reach the browser).
let ghAuth = { configured: false, connected: false, login: null, avatar: null, installUrl: null, repoCount: null, accounts: '' };

// One history per mode: tool messages never leak into plain chat requests.
if (Array.isArray(histories)) histories = { agent: histories, chat: [] };
if (!histories || typeof histories !== 'object' || Array.isArray(histories)) histories = { agent: [], chat: [] };
if (!Array.isArray(histories.agent)) histories.agent = [];
if (!Array.isArray(histories.chat)) histories.chat = [];
if (!Array.isArray(feed)) feed = [];
if (!workspace || typeof workspace !== 'object' || Array.isArray(workspace)) workspace = {};

// Cookie session is the fallback when localStorage was cleared (or a new
// browser profile reuses the same cookies): restore mode/history/feed.
const hasStoredSession = localStorage.getItem(STORAGE.history) !== null || localStorage.getItem(STORAGE.feed) !== null;
if (!hasStoredSession) {
  const fromCookie = readSessionFromCookies();
  if (fromCookie && (fromCookie.feed.length || fromCookie.histories.agent.length || fromCookie.histories.chat.length)) {
    histories = fromCookie.histories;
    feed = fromCookie.feed;
    mode = fromCookie.mode;
  }
}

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

let lastStatus = '';
function setStatus(text, state = 'idle') {
  const key = `${state}|${text}`;
  if (key === lastStatus) return; // called on every stream delta — skip no-op DOM writes
  lastStatus = key;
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
  const ghOn = Boolean(settings.github?.on);
  $('ghLoadBtn').disabled = !ghOn;
  $('ghEmpty').textContent = ghOn
    ? (ghAuth.connected || settings.github.repo ? 'Pilih / ketik owner/repo lalu tekan ⟳.' : 'Hubungkan GitHub App, atau ketik owner/repo publik lalu tekan ⟳.')
    : 'Connector GitHub belum aktif — aktifkan di Pengaturan.';
  renderGithubAuth();
  if (settings.github.repo && !$('ghRepo').value) $('ghRepo').value = settings.github.repo;
  if (settings.github.ref && !$('ghRef').value) $('ghRef').value = settings.github.ref;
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

function renderThinking(node, item) {
  // Fast path while streaming: only the text and state change.
  if (item._pre && node.firstChild) {
    item._pre.textContent = item.text || '';
    const state = item.streaming ? 'run' : 'done';
    if (node.dataset.state !== state) {
      node.dataset.state = state;
      item._stateEl.textContent = item.streaming ? 'live' : 'selesai';
    }
    return;
  }
  node.className = `msg thinking${item._enter ? ' enter' : ''}`;
  node.dataset.state = item.streaming ? 'run' : 'done';
  node.replaceChildren();
  const row = document.createElement('button');
  row.type = 'button';
  row.className = 'activity-row';
  const icon = document.createElement('span');
  icon.className = 'activity-icon';
  icon.textContent = '🧠';
  const code = document.createElement('code');
  code.textContent = 'model sedang berpikir…';
  const state = document.createElement('span');
  state.className = 'activity-state';
  state.textContent = item.streaming ? 'live' : 'selesai';
  row.append(icon, code, state);
  row.onclick = () => node.classList.toggle('open');
  const out = document.createElement('div');
  out.className = 'activity-out';
  const pre = document.createElement('pre');
  pre.textContent = item.text || '';
  out.append(pre);
  node.append(row, out);
  item._pre = pre;
  item._stateEl = state;
  if (item.streaming) node.classList.add('open');
}

/**
 * Coalesce rapid stream deltas into one DOM update per animation frame, and
 * throttle further for long messages (re-parsing a large markdown body every
 * frame is what made long replies feel sluggish).
 */
const pendingRenders = new Set();
let renderFrame = null;
let renderTimer = null;
function renderInterval(item) {
  const length = item.text?.length || 0;
  if (length > 12000) return 220;
  if (length > 5000) return 120;
  if (length > 1500) return 60;
  return 0;
}
function flushRenders() {
  renderFrame = null;
  renderTimer = null;
  const now = performance.now();
  let wait = Infinity;
  for (const entry of [...pendingRenders]) {
    const due = (entry._lastRender || 0) + renderInterval(entry);
    if (due <= now) {
      pendingRenders.delete(entry);
      entry._lastRender = now;
      renderItem(entry);
    } else {
      wait = Math.min(wait, due - now);
    }
  }
  scrollBottom();
  if (pendingRenders.size) renderTimer = setTimeout(() => { renderFrame = requestAnimationFrame(flushRenders); }, wait);
}
function scheduleRender(item) {
  pendingRenders.add(item);
  if (renderFrame !== null || renderTimer !== null) return;
  renderFrame = requestAnimationFrame(flushRenders);
}

function renderItem(item) {
  const node = item._node;
  if (!node) return;
  if (item.kind === 'approval') return renderApproval(node, item);
  if (item.kind === 'activity') return renderActivity(node, item);
  if (item.kind === 'thinking') return renderThinking(node, item);
  if (item.kind === 'assistant' && item._body) {
    // Fast path: keep the bubble, swap only the rendered body.
    item._body.innerHTML = renderMarkdown(item.text);
    item._body.classList.toggle('caret', Boolean(item.streaming));
    return;
  }
  node.className = `msg ${item.kind}${item._enter ? ' enter' : ''}`;
  node.replaceChildren();
  if (item.kind === 'user') {
    node.append(labelEl('ANDA'), bodyEl(item.text, { plain: true }));
  } else if (item.kind === 'assistant') {
    node.append(labelEl('◈ ROCKYAI'));
    const body = bodyEl(renderMarkdown(item.text), { markdown: true });
    if (item.streaming) body.classList.add('caret');
    node.append(body);
    item._body = body;
  } else {
    node.append(bodyEl(item.text, { plain: true }));
  }
}

function appendItem(item) {
  const node = document.createElement('div');
  item._node = node;
  item._enter = true;
  feed.push(item);
  feedNodes.push(node);
  messagesEl.append(node);
  renderItem(item);
  heroEl.hidden = true;
  scrollBottom();
  return item;
}

function updateItem(item) {
  pendingRenders.delete(item);
  item._lastRender = performance.now();
  renderItem(item);
  scrollBottom();
}

function removeItem(item) {
  const index = feed.indexOf(item);
  if (index >= 0) feed.splice(index, 1);
  const nodeIndex = feedNodes.indexOf(item._node);
  if (nodeIndex >= 0) feedNodes.splice(nodeIndex, 1);
  pendingRenders.delete(item);
  item._node?.remove();
}

function restoreFeed() {
  feedNodes = [];
  const fragment = document.createDocumentFragment();
  for (const item of feed) {
    if (item.kind === 'approval' && item.state === 'pending') {
      item.state = 'denied';
      item.detail = `${item.detail} · (sesi dimuat ulang)`;
    }
    if (item.kind === 'activity' && item.state === 'run') item.state = 'done';
    const node = document.createElement('div');
    item._node = node;
    feedNodes.push(node);
    fragment.append(node);
    renderItem(item);
  }
  messagesEl.replaceChildren(fragment);
  heroEl.hidden = feed.length > 0;
  streamEl.scrollTop = streamEl.scrollHeight;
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
  scheduleSessionCookie();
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

/**
 * Stream one model call through /api/chat. Never throws: errors come back on
 * `.error`, client aborts on `.aborted`, deltas are reported via onText /
 * onReasoning as they arrive (real-time assistant text + model thinking).
 * Returns the accumulator state: { text, reasoning, toolCalls, completed }.
 */
async function streamCompletion({ messages, tools, onText, onReasoning }) {
  const accumulator = createStreamAccumulator(settings.api);
  const controller = activeController || (activeController = new AbortController());
  let res;
  try {
    res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: payloadSettings(), messages: trimMessages(messages), tools, stream: true }),
      signal: controller.signal,
    });
  } catch (error) {
    return { ...accumulator.state, aborted: error.name === 'AbortError', error: error.name === 'AbortError' ? null : error.message };
  }
  if (!res.ok || !res.body) {
    return { ...accumulator.state, error: await readError(res) };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let done = false;
  try {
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
          if (event.error) return { ...accumulator.state, error: event.error };
          const pushed = accumulator.push(event);
          if (pushed?.kind === 'text') onText?.(pushed.value);
          else if (pushed?.kind === 'reasoning') onReasoning?.(pushed.value);
        }
      }
    }
  } catch (error) {
    if (error.name === 'AbortError') return { ...accumulator.state, aborted: true };
    return { ...accumulator.state, error: error.message };
  }
  return { ...accumulator.state, error: null };
}

/* ---------------- GitHub connector ---------------- */
function githubSettings() {
  const github = settings.github || {};
  if (!github.on) return undefined;
  return {
    enabled: true,
    repo: String(github.repo || '').trim() || undefined,
    ref: String(github.ref || '').trim() || undefined,
  };
}

async function githubApi(action, params = {}) {
  const res = await fetch('/api/github', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The server reads the GitHub App session from its httpOnly cookie — no token in the body.
    body: JSON.stringify({ action, ...params }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new Error(json.error || `HTTP ${res.status}`);
    error.status = res.status;
    throw error;
  }
  return json.data;
}

/* ---- GitHub App connector (no personal access token) ---- */
function safeAvatar(url) {
  return /^https:\/\/avatars\.githubusercontent\.com\//.test(String(url || '')) ? url : '';
}

function renderGithubAuth() {
  const connected = Boolean(ghAuth.connected);
  const avatar = safeAvatar(ghAuth.avatar);
  const canInstall = Boolean(ghAuth.installUrl);
  const noRepos = connected && ghAuth.repoCount === 0;
  // Sidebar
  $('ghAccount').hidden = !connected;
  if (connected) {
    $('ghLogin').textContent = ghAuth.login || 'github';
    if (avatar && $('ghAvatar').getAttribute('src') !== avatar) $('ghAvatar').src = avatar;
    $('ghAvatar').hidden = !avatar;
  }
  $('ghConnectSideBtn').hidden = connected || !ghAuth.configured;
  $('ghInstallSideBtn').hidden = !(noRepos && canInstall);
  // Settings card
  $('ghCard').dataset.state = connected ? 'connected' : 'off';
  $('ghCardAvatar').hidden = !(connected && avatar);
  if (connected && avatar && $('ghCardAvatar').getAttribute('src') !== avatar) $('ghCardAvatar').src = avatar;
  $('ghCardTitle').textContent = connected ? `Terhubung sebagai @${ghAuth.login || 'github'}` : 'GitHub App belum terhubung';
  let sub;
  if (!ghAuth.configured) sub = 'GitHub App belum diatur di server: set GITHUB_APP_CLIENT_ID, GITHUB_APP_CLIENT_SECRET & GITHUB_APP_SLUG (lihat README).';
  else if (!connected) sub = canInstall ? 'Install RockyAI GitHub App, pilih repo, lalu login — tanpa token.' : 'Login lewat GitHub App — tanpa token.';
  else if (ghAuth.repoCount == null) sub = 'Memeriksa repo yang diizinkan…';
  else if (ghAuth.repoCount === 0) sub = 'App belum di-install di repo mana pun — tekan "Atur akses repo".';
  else sub = `${ghAuth.repoCount} repo dapat diakses lewat GitHub App${ghAuth.accounts ? ` (${ghAuth.accounts})` : ''}.`;
  $('ghCardSub').textContent = sub;
  $('ghConnectBtn').hidden = connected;
  $('ghConnectBtn').disabled = !ghAuth.configured;
  $('ghManageBtn').hidden = !(connected && canInstall);
  $('ghDisconnectBtn').hidden = !connected;
  $('ghLoginOnlyNote').hidden = connected || !ghAuth.configured || !canInstall;
}

async function refreshGithubAuth() {
  try {
    const res = await fetch('/api/github-auth?action=status', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    ghAuth = {
      configured: Boolean(data.configured),
      connected: Boolean(data.connected),
      login: data.login || null,
      avatar: data.avatar || null,
      installUrl: data.installUrl || null,
      repoCount: null,
      accounts: '',
    };
  } catch {
    ghAuth = { configured: false, connected: false, login: null, avatar: null, installUrl: null, repoCount: null, accounts: '' };
  }
  ghReposLoaded = false;
  applyChrome();
  if (ghAuth.connected) loadGithubRepoOptions();
}

/** Leave the SPA for a GitHub flow (install / login), keeping current settings. */
function goToGithub(action) {
  if (busy) { toast('Tunggu request selesai atau tekan Berhenti dulu.', 'error'); return; }
  if (!ghAuth.configured) { toast('GitHub App belum dikonfigurasi di server.', 'error'); return; }
  if (!$('settingsModal').hidden) {
    try { settings = collectSettingsForm(); } catch { /* invalid draft — keep stored settings */ }
  }
  settings.github = { ...settings.github, on: true };
  save(STORAGE.settings, settings);
  persistAll();
  window.location.assign(`/api/github-auth?action=${action}`);
}

function connectGithub() {
  // Installing first lets the user pick repositories; the setup redirect then signs them in.
  goToGithub(ghAuth.installUrl ? 'install' : 'login');
}

async function disconnectGithub() {
  try {
    await fetch('/api/github-auth?action=logout', { method: 'POST' });
  } catch { /* cookie may already be gone */ }
  ghTreeCache.clear();
  $('ghRepoList').replaceChildren();
  ghAuth = { ...ghAuth, connected: false, login: null, avatar: null, repoCount: null, accounts: '' };
  applyChrome();
  toast('GitHub App diputuskan dari browser ini.');
}

let ghReposLoaded = false;
async function loadGithubRepoOptions() {
  if (ghReposLoaded) return;
  ghReposLoaded = true;
  try {
    const data = await githubApi('repos');
    const repos = Array.isArray(data.repos) ? data.repos : [];
    const fragment = document.createDocumentFragment();
    for (const repo of repos) {
      const option = document.createElement('option');
      option.value = repo.full_name;
      if (repo.private) option.label = `${repo.full_name} · privat`;
      fragment.append(option);
    }
    $('ghRepoList').replaceChildren(fragment);
    ghAuth.repoCount = repos.length;
    ghAuth.accounts = (data.installations || []).map((item) => `@${item.account}`).join(', ');
    if (data.installUrl) ghAuth.installUrl = data.installUrl;
    // Pre-fill the sidebar with the first allowed repo when nothing is chosen yet.
    if (repos.length && !$('ghRepo').value) $('ghRepo').value = settings.github.repo || repos[0].full_name;
  } catch (error) {
    ghReposLoaded = false;
    if (error.status === 401) ghAuth = { ...ghAuth, connected: false };
  }
  applyChrome();
}

/** Handle `?github=…` after GitHub redirects back to /app. */
function handleGithubReturn() {
  const params = new URLSearchParams(window.location.search);
  const status = params.get('github');
  if (!status) return;
  const messages = {
    connected: 'GitHub App terhubung ✓',
    installed: 'GitHub App terpasang — repo yang Anda pilih siap dibaca ✓',
    requested: 'Permintaan install dikirim ke admin organisasi. Login lagi setelah disetujui.',
  };
  if (messages[status]) {
    if (status !== 'requested') {
      settings.github = { ...settings.github, on: true };
      save(STORAGE.settings, settings);
    }
    setTimeout(() => toast(messages[status]), 50);
  } else {
    const reason = params.get('reason') || 'tidak diketahui';
    setTimeout(() => toast(`GitHub gagal: ${reason}`, 'error'), 50);
  }
  params.delete('github');
  params.delete('reason');
  const rest = params.toString();
  window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
}

const ghTreeCache = new Map();
async function githubTree(repo, ref, force = false) {
  const key = `${repo}@${ref || ''}`;
  if (!force && ghTreeCache.has(key)) return ghTreeCache.get(key);
  const data = await githubApi('tree', { repo, ref });
  ghTreeCache.set(key, data);
  return data;
}

async function executeGithubTool(name, args = {}) {
  const cfg = settings.github || {};
  if (!cfg.on) return 'GitHub connector is not enabled. Ask the user to enable it in Settings → Connector.';
  const repo = String(args.repo || cfg.repo || '').trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) return 'GitHub error: a repository is required (format: owner/repo).';
  const ref = String(args.ref || cfg.ref || '').trim();
  try {
    if (name === 'github_list_files') {
      const tree = await githubTree(repo, ref);
      const rawPrefix = String(args.path || '').trim().replace(/^\.?\/+/, '').replace(/\/+$/, '');
      const paths = tree.entries
        .filter((entry) => entry.type === 'blob' && (!rawPrefix || entry.path === rawPrefix || entry.path.startsWith(`${rawPrefix}/`)))
        .map((entry) => entry.path)
        .sort((a, b) => a.localeCompare(b));
      const listed = paths.slice(0, 400);
      if (paths.length > 400) listed.push(`… (listing capped at 400 files)`);
      if (tree.truncated) listed.push('… (repository tree truncated by GitHub)');
      return listed.join('\n') || '(no files found)';
    }
    if (name === 'github_read_file') {
      if (typeof args.path !== 'string' || !args.path.trim()) throw new Error('path is required.');
      const file = await githubApi('file', { repo, ref, path: args.path });
      const content = String(file.content ?? '');
      if (byteLength(content) > 1024 * 1024) throw new Error('File exceeds 1 MB.');
      return content || '(empty file)';
    }
    if (name === 'github_search') {
      const query = String(args.query || '').trim();
      if (!query) throw new Error('query must not be empty.');
      const result = await githubApi('search', { repo, query });
      const items = Array.isArray(result.items) ? result.items : [];
      if (!items.length) return '(no matches)';
      const lines = items.map((item) => `${item.repository}:${item.path}`);
      if (Number(result.total_count) > items.length) lines.push(`… ${result.total_count} matches total`);
      return lines.join('\n');
    }
    return `Unknown GitHub tool: ${name}.`;
  } catch (error) {
    return `GitHub error: ${error.message}`;
  }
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
  let liveAssistant = null;
  let liveThinking = null;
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
        github: githubSettings(),
      },
      callModel: async ({ messages, tools }) => {
        // Finalize the previous turn's live bubbles before starting a new stream.
        if (liveAssistant) {
          liveAssistant.streaming = false;
          updateItem(liveAssistant);
        }
        if (liveThinking) {
          liveThinking.streaming = false;
          updateItem(liveThinking);
        }
        liveAssistant = null;
        liveThinking = null;
        const result = await streamCompletion({
          messages,
          tools,
          onText: (delta) => {
            if (!liveAssistant) liveAssistant = appendItem({ kind: 'assistant', text: '', streaming: true });
            liveAssistant.text += delta;
            setStatus('mengetik…', 'busy');
            scheduleRender(liveAssistant);
          },
          onReasoning: (delta) => {
            if (!liveThinking) liveThinking = appendItem({ kind: 'thinking', text: '', streaming: true });
            liveThinking.text += delta;
            setStatus('berpikir…', 'busy');
            scheduleRender(liveThinking);
          },
        });
        if (liveThinking) {
          liveThinking.streaming = false;
          updateItem(liveThinking);
          liveThinking = null;
        }
        if (result.aborted) throw new Error('STOPPED');
        if (result.error) throw new Error(result.error);
        return buildStreamData(settings.api, result);
      },
      onStatus: (status) => (status ? setStatus(status, 'busy') : setStatus('siap', 'idle')),
      onActivity: (activityText) => appendItem({ kind: 'activity', text: activityText, output: null, state: 'run' }),
      onToolResult: (name, output, info) => {
        const last = feed.at(-1);
        if (last?.kind === 'activity') {
          last.output = String(output ?? '');
          const failed = !info.approved || /^(Tool|GitHub) error:|^Unknown tool/i.test(String(output));
          last.state = failed ? 'error' : 'done';
          updateItem(last);
        }
        if (name === 'write_file' || name === 'edit_file') renderFiles();
      },
      onIntermediate: (entry) => {
        // Text streamed live is already on screen — only add when it wasn't.
        if (!(liveAssistant && liveAssistant.text)) appendItem({ kind: 'assistant', text: entry });
      },
      onApproval: askApproval,
      shouldStop: () => aborted,
      executeGithub: (name, args) => executeGithubTool(name, args),
    });
    const last = feed.at(-1);
    if (liveAssistant && last === liveAssistant && liveAssistant.text === finalText) {
      liveAssistant.streaming = false;
      updateItem(liveAssistant);
    } else {
      appendItem({ kind: 'assistant', text: finalText });
    }
    setStatus('siap', 'idle');
  } catch (error) {
    if (liveAssistant) {
      liveAssistant.streaming = false;
      updateItem(liveAssistant);
    }
    if (liveThinking) {
      liveThinking.streaming = false;
      updateItem(liveThinking);
    }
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
  let thinking = null;
  setBusy(true);
  setStatus('menghubungkan…', 'busy');
  try {
    activeController = new AbortController();
    const messages = [
      ...(settings.system ? [{ role: 'system', content: settings.system }] : []),
      ...histories.chat,
    ];
    const result = await streamCompletion({
      messages,
      onText: (delta) => {
        assistant.text += delta;
        setStatus('mengetik…', 'busy');
        scheduleRender(assistant);
      },
      onReasoning: (delta) => {
        if (!thinking) thinking = appendItem({ kind: 'thinking', text: '', streaming: true });
        thinking.text += delta;
        setStatus('berpikir…', 'busy');
        scheduleRender(thinking);
      },
    });
    if (thinking) {
      thinking.streaming = false;
      updateItem(thinking);
    }
    const finalText = result.text || (result.completed ? extractText(result.completed, settings.api) : '') || '';
    if (result.aborted) {
      if (!assistant.text && finalText) assistant.text = finalText;
      if (assistant.text) {
        assistant.streaming = false;
        updateItem(assistant);
        histories.chat.push({ role: 'assistant', content: assistant.text });
      } else {
        removeItem(assistant);
      }
      appendItem({ kind: 'system', text: 'Streaming dihentikan.' });
      setStatus('dijeda', 'idle');
    } else if (result.error && !assistant.text && !finalText) {
      removeItem(assistant);
      appendItem({ kind: 'error', text: `Permintaan gagal: ${result.error}` });
      setStatus('error', 'error');
    } else {
      if (!assistant.text) assistant.text = finalText || '(Model tidak mengembalikan teks.)';
      assistant.streaming = false;
      updateItem(assistant);
      histories.chat.push({ role: 'assistant', content: assistant.text });
      if (result.error) {
        appendItem({ kind: 'system', text: `Stream terputus: ${result.error}` });
        setStatus('error', 'error');
      } else {
        setStatus('siap', 'idle');
      }
    }
  } catch (error) {
    assistant.streaming = false;
    removeItem(assistant);
    appendItem({ kind: 'error', text: `Permintaan gagal: ${error.message}` });
    setStatus('error', 'error');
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
  try { writeSessionCookies(); } catch { /* ignore */ }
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
  const list = document.createDocumentFragment();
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
  $('fileList').replaceChildren(list);
  $('fileEmpty').hidden = paths.length > 0;
}

function updateEditorMeta() {
  const content = $('fileEditor').value;
  const lines = content ? content.split('\n').length : 0;
  $('fileMeta').textContent = `${lines} baris · ${formatBytes(byteLength(content))}`;
}

function openFile(path) {
  if (!Object.hasOwn(workspace, path)) return;
  fileSource = 'local';
  ghFileMeta = null;
  currentFilePath = path;
  $('fileTitle').textContent = path;
  $('filePathField').hidden = true;
  const editor = $('fileEditor');
  editor.readOnly = false;
  editor.value = String(workspace[path] ?? '');
  $('fileSaveBtn').hidden = false;
  $('fileDeleteBtn').hidden = false;
  $('fileDownloadBtn').hidden = false;
  $('fileCopyBtn').hidden = true;
  $('fileState').textContent = '';
  updateEditorMeta();
  openModal('fileModal');
  renderFiles();
  setTimeout(() => $('fileEditor').focus(), 60);
}

function newFile() {
  fileSource = 'local';
  ghFileMeta = null;
  currentFilePath = null;
  $('fileTitle').textContent = 'File baru';
  $('filePathField').hidden = false;
  $('filePath').value = '';
  const editor = $('fileEditor');
  editor.readOnly = false;
  editor.value = '';
  $('fileSaveBtn').hidden = false;
  $('fileDeleteBtn').hidden = true;
  $('fileDownloadBtn').hidden = true;
  $('fileCopyBtn').hidden = true;
  $('fileState').textContent = '';
  updateEditorMeta();
  openModal('fileModal');
  renderFiles();
  setTimeout(() => $('filePath').focus(), 60);
}

function openGithubViewer({ repo, ref, path, content }) {
  fileSource = 'gh';
  ghFileMeta = { repo, ref, path };
  currentFilePath = null;
  $('fileTitle').textContent = `${repo}:${path}`;
  $('filePathField').hidden = true;
  const editor = $('fileEditor');
  editor.readOnly = true;
  editor.value = String(content ?? '');
  $('fileSaveBtn').hidden = true;
  $('fileDeleteBtn').hidden = true;
  $('fileDownloadBtn').hidden = false;
  $('fileCopyBtn').hidden = false;
  $('fileState').textContent = 'baca-saja · GitHub';
  updateEditorMeta();
  openModal('fileModal');
  renderFiles();
}

async function openGithubFile(repo, ref, path) {
  try {
    const file = await githubApi('file', { repo, ref, path });
    openGithubViewer({ repo, ref, path, content: file.content });
  } catch (error) {
    toast(`Gagal membuka file: ${error.message}`, 'error');
  }
}

function copyToWorkspace() {
  if (fileSource !== 'gh' || !ghFileMeta) return;
  let target;
  try {
    target = normalizePath(ghFileMeta.path);
  } catch (error) {
    toast(error.message, 'error');
    return;
  }
  if (Object.hasOwn(workspace, target)) {
    toast(`Sudah ada di workspace: ${target}`, 'error');
    return;
  }
  workspace[target] = $('fileEditor').value;
  persistAll();
  renderFiles();
  closeModal('fileModal');
  toast(`Disalin ke workspace: ${target}`);
}

function saveFile() {
  if (fileSource === 'gh') return;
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
  const sourceName = fileSource === 'gh' && ghFileMeta ? ghFileMeta.path : currentFilePath;
  if (!sourceName) return;
  const content = $('fileEditor').value;
  const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = sourceName.split('/').pop() || 'file.txt';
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
  $('setGithubOn').checked = Boolean(settings.github?.on);
  $('setGithubRepo').value = settings.github?.repo || '';
  $('setGithubRef').value = settings.github?.ref || '';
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

  const github = {
    on: $('setGithubOn').checked,
    repo: $('setGithubRepo').value.trim(),
    ref: $('setGithubRef').value.trim(),
  };
  if (github.repo && !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(github.repo)) {
    throw new Error('Repo GitHub harus format owner/nama, contoh: facebook/react.');
  }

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
    github,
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
  ghTreeCache.clear();
  $('ghRepo').value = settings.github.repo || '';
  $('ghRef').value = settings.github.ref || '';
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
  $('fileCopyBtn').addEventListener('click', copyToWorkspace);
  $('fileDeleteBtn').addEventListener('click', () => confirmAction($('fileDeleteBtn'), 'Hapus permanen?', deleteFile));

  $('ghLoadBtn').addEventListener('click', loadGithubRepo);
  $('ghConnectBtn').addEventListener('click', connectGithub);
  $('ghConnectSideBtn').addEventListener('click', connectGithub);
  $('ghLoginOnlyBtn').addEventListener('click', () => goToGithub('login'));
  $('ghManageBtn').addEventListener('click', () => goToGithub('install'));
  $('ghInstallSideBtn').addEventListener('click', () => goToGithub('install'));
  $('ghDisconnectBtn').addEventListener('click', () => confirmAction($('ghDisconnectBtn'), 'Yakin?', disconnectGithub));
  for (const id of ['ghRepo', 'ghRef']) {
    $(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        loadGithubRepo();
      }
    });
  }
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

/* ---------------- GitHub sidebar ---------------- */
async function loadGithubRepo() {
  const button = $('ghLoadBtn');
  if (button.disabled || button.dataset.busy === '1') return;
  const repo = $('ghRepo').value.trim();
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo)) {
    toast('Format repo: owner/nama — contoh: facebook/react', 'error');
    return;
  }
  const ref = $('ghRef').value.trim();
  button.dataset.busy = '1';
  $('ghStatus').textContent = 'memuat…';
  try {
    const tree = await githubTree(repo, ref, true);
    renderGithubList(repo, ref, tree);
    toast(`Repo ${repo} dimuat.`);
  } catch (error) {
    $('ghStatus').textContent = 'gagal';
    toast(`GitHub: ${error.message}`, 'error');
  } finally {
    delete button.dataset.busy;
  }
}

function renderGithubList(repo, ref, tree) {
  const list = document.createDocumentFragment();
  const blobs = tree.entries
    .filter((entry) => entry.type === 'blob')
    .sort((a, b) => a.path.localeCompare(b.path))
    .slice(0, 400);
  for (const entry of blobs) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.title = entry.path;
    const ext = document.createElement('span');
    ext.className = 'file-ext';
    ext.textContent = fileExt(entry.path);
    const name = document.createElement('span');
    name.className = 'file-name';
    name.textContent = entry.path;
    button.append(ext, name);
    button.onclick = () => openGithubFile(repo, ref, entry.path);
    li.append(button);
    list.append(li);
  }
  $('ghList').replaceChildren(list);
  $('ghEmpty').hidden = blobs.length > 0;
  $('ghEmpty').textContent = blobs.length
    ? (tree.truncated ? 'Tree dipotong GitHub — sebagian file tidak terdaftar.' : '')
    : 'Tidak ada file di repo ini.';
  $('ghStatus').textContent = `${blobs.length} file${tree.truncated ? ' (potong)' : ''}`;
}

/* ---------------- init ---------------- */
function init() {
  handleGithubReturn();
  wire();
  applyChrome();
  updateSessionTitle();
  restoreFeed();
  renderFiles();
  setStatus('siap', 'idle');
  if (!hasStoredSession && feed.length) {
    // Session came from cookies — mirror it back into localStorage.
    save(STORAGE.history, histories);
    persistFeed();
    save(STORAGE.mode, mode);
  }
  // Issue/refresh the httpOnly session cookie (identity for the functions).
  fetch('/api/session', { method: 'POST' }).catch(() => {});
  refreshGithubAuth();
  if (!storedSettings) {
    setTimeout(() => {
      openSettings();
      toast('Hubungkan provider Anda untuk mulai (key disimpan di browser).');
    }, 350);
  }
  promptEl.focus();
}

init();
