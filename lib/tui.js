import { emitKeypressEvents } from 'node:readline';
import { PROVIDER_PRESETS, saveSettings } from './settings.js';

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[38;5;81m',
  violet: '\x1b[38;5;141m', green: '\x1b[38;5;114m', yellow: '\x1b[38;5;221m',
  red: '\x1b[38;5;203m', gray: '\x1b[38;5;245m', blue: '\x1b[38;5;75m',
  inverse: '\x1b[7m',
};
const COMMANDS = ['/settings', '/provider', '/model', '/endpoint', '/api', '/key', '/status', '/agent', '/mode agent', '/mode chat', '/clear', '/help', '/exit'];
const API_OPTIONS = ['chat-completions', 'responses', 'completions'];
const FORMAT_OPTIONS = ['text', 'json', 'raw'];
const APPROVAL_OPTIONS = ['ask', 'always'];
const RESET = '\x1b[0m';
const KEY_MASK = '•';

function clip(text, width) {
  if (displayWidth(text) <= width) return String(text);
  return `${fitAnsi(text, Math.max(0, width - 1))}…`;
}

function charWidth(char) {
  if (/\p{Mark}/u.test(char)) return 0;
  const point = char.codePointAt(0);
  return point >= 0x1100 && (
    point <= 0x115f || point === 0x2329 || point === 0x232a ||
    (point >= 0x2e80 && point <= 0xa4cf) || (point >= 0xac00 && point <= 0xd7a3) ||
    (point >= 0xf900 && point <= 0xfaff) || (point >= 0xfe10 && point <= 0xfe6f) ||
    (point >= 0xff00 && point <= 0xff60) || (point >= 0x1f300 && point <= 0x1faff) ||
    (point >= 0x20000 && point <= 0x3fffd)
  ) ? 2 : 1;
}

function displayWidth(text) {
  const plain = String(text).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
  return codePoints(plain).reduce((total, char) => total + charWidth(char), 0);
}

function fitAnsi(text, width) {
  const tokens = String(text).match(/\x1b\[[0-?]*[ -/]*[@-~]|[\s\S]/gu) || [];
  let result = '';
  let used = 0;
  for (const token of tokens) {
    if (token.startsWith('\x1b')) { result += token; continue; }
    const size = charWidth(token);
    if (used + size > width) break;
    result += token;
    used += size;
  }
  if (result.includes('\x1b')) result += RESET;
  return result;
}

function frameLine(text, width) {
  const innerWidth = Math.max(1, width - 4);
  const line = fitAnsi(text, innerWidth);
  const padding = Math.max(0, innerWidth - displayWidth(line));
  return `│ ${line}${' '.repeat(padding)} │`;
}

function wrapText(text, width) {
  const output = [];
  for (const paragraph of String(text || '').split('\n')) {
    if (!paragraph) { output.push(''); continue; }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const chunks = codePoints(word);
      while (displayWidth(chunks.join('')) > width) {
        if (line) { output.push(line); line = ''; }
        let part = '';
        let cells = 0;
        while (chunks.length && cells + charWidth(chunks[0]) <= width) {
          const char = chunks.shift();
          part += char;
          cells += charWidth(char);
        }
        if (!part && chunks.length) part = chunks.shift();
        output.push(part);
      }
      const part = chunks.join('');
      if (!part) continue;
      const extraSpace = line ? 1 : 0;
      if (line && displayWidth(line) + extraSpace + displayWidth(part) > width) {
        output.push(line);
        line = part;
      } else line += `${line ? ' ' : ''}${part}`;
    }
    output.push(line);
  }
  return output;
}

function codePoints(text) {
  return Array.from(String(text));
}

function spliceAt(text, cursor, inserted) {
  const chars = codePoints(text);
  chars.splice(cursor, 0, ...codePoints(inserted));
  return chars.join('');
}

function deleteAt(text, cursor, count = 1) {
  const chars = codePoints(text);
  chars.splice(cursor, count);
  return chars.join('');
}

function deleteBefore(text, cursor) {
  const chars = codePoints(text);
  if (cursor > 0) chars.splice(cursor - 1, 1);
  return chars.join('');
}

function deleteWordBefore(text, cursor) {
  const chars = codePoints(text);
  let start = cursor;
  while (start > 0 && /\s/.test(chars[start - 1])) start -= 1;
  while (start > 0 && !/\s/.test(chars[start - 1])) start -= 1;
  chars.splice(start, cursor - start);
  return { text: chars.join(''), cursor: start };
}

function sanitizeText(text) {
  return String(text ?? '')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b./gs, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\t/g, '  ')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}
function hostLabel(endpoint) {
  try {
    const url = new URL(endpoint);
    return `${url.host}${url.pathname}${url.search ? '?…' : ''}`;
  } catch { return 'not configured'; }
}

export class FullscreenChat {
  constructor({ config, args }) {
    this.config = config;
    this.args = args;
    this.messages = [];
    this.input = '';
    this.cursor = 0;
    this.inputOffset = 0;
    this.history = [];
    this.historyIndex = -1;
    this.historyDraft = '';
    this.scroll = 0;
    this.status = 'ready';
    this.mode = args?._?.[0] === 'chat' ? 'chat' : 'agent';
    this.modalStack = [];
    this.modalResolve = null;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.suspended = false;
    this.activeController = null;
    this.drawTimer = null;
    this.color = !args?.['no-color'] && !process.env.NO_COLOR;
    this.keyHandler = (str, key = {}) => this.onKey(str, key);
    this.resizeHandler = () => this.draw();
  }

  start() {
    emitKeypressEvents(process.stdin);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.on('keypress', this.keyHandler);
    process.stdout.on('resize', this.resizeHandler);
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    this.suspended = false;
    this.draw();
  }

  suspend() {
    if (this.closed || this.suspended) return;
    process.stdin.off('keypress', this.keyHandler);
    process.stdout.off('resize', this.resizeHandler);
    process.stdin.setRawMode(false);
    process.stdout.write('\x1b[?25h\x1b[?1049l');
    this.suspended = true;
  }

  resume() {
    if (this.closed || !this.suspended) return;
    process.stdin.setRawMode(true);
    process.stdin.on('keypress', this.keyHandler);
    process.stdout.on('resize', this.resizeHandler);
    process.stdout.write('\x1b[?1049h\x1b[?25l\x1b[2J\x1b[H');
    this.suspended = false;
    this.draw();
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.drawTimer) clearTimeout(this.drawTimer);
    this.drawTimer = null;
    if (!this.suspended) {
      process.stdin.off('keypress', this.keyHandler);
      process.stdout.off('resize', this.resizeHandler);
      if (typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
      process.stdout.write('\x1b[?25h\x1b[?1049l');
    }
    process.stdin.pause();
    for (const resolve of this.waiters.splice(0)) resolve({ type: 'exit' });
    if (this.modalResolve) this.modalResolve();
  }

  colorize(name, text) {
    if (!this.color) return String(text);
    return `${C[name] || ''}${text}${RESET}`;
  }

  pushMessage(role, text) {
    this.messages.push({ role, text: sanitizeText(text || '') });
    this.scroll = 0;
    this.draw();
  }

  appendToLast(text) {
    const last = this.messages.at(-1);
    if (last) last.text += sanitizeText(text);
    if (this.drawTimer) return;
    this.drawTimer = setTimeout(() => {
      this.drawTimer = null;
      this.draw();
    }, 33);
  }

  setStatus(status) {
    this.status = sanitizeText(status);
    this.draw();
  }

  setMode(mode) {
    this.mode = mode;
    this.draw();
  }

  setActiveController(controller) {
    this.activeController = controller;
  }

  nextAction() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.closed) return Promise.resolve({ type: 'exit' });
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  emitAction(action) {
    const resolve = this.waiters.shift();
    if (resolve) resolve(action);
    else this.queue.push(action);
  }

  suggestions() {
    if (!this.input.startsWith('/') || this.input.includes(' ')) return [];
    const matches = COMMANDS.filter((command) => command.startsWith(this.input));
    return matches;
  }

  async onKey(str, key) {
    if (this.closed) return;
    if (key.ctrl && key.name === 'c') {
      if (this.activeController) {
        this.activeController.abort(new Error('Cancelled by user.'));
        this.setStatus('cancelling request…');
      } else {
        if (this.modalStack.length) {
          this.modalStack = [];
          const resolve = this.modalResolve;
          this.modalResolve = null;
          resolve?.();
        }
        this.emitAction({ type: 'exit' });
      }
      return;
    }
    if (this.modalStack.length) {
      await this.handleModalKey(str, key);
      this.draw();
      return;
    }
    if (key.ctrl && key.name === 'd') {
      if (!this.input) this.emitAction({ type: 'exit' });
      else this.input = deleteAt(this.input, this.cursor);
      this.draw();
      return;
    }
    if (key.ctrl && key.name === 'l') { this.draw(); return; }
    if (key.name === 'up') {
      const matches = this.suggestions();
      if (matches.length) this.suggestIndex = ((this.suggestIndex || 0) - 1 + matches.length) % matches.length;
      else if (this.history.length) {
        if (this.historyIndex < 0) this.historyDraft = this.input;
        this.historyIndex = Math.min(this.history.length - 1, this.historyIndex + 1);
        this.input = this.history[this.history.length - 1 - this.historyIndex] || '';
        this.cursor = codePoints(this.input).length;
      } else this.scroll += 2;
      this.draw();
      return;
    }
    if (key.name === 'down') {
      const matches = this.suggestions();
      if (matches.length) this.suggestIndex = ((this.suggestIndex || 0) + 1) % matches.length;
      else if (this.historyIndex >= 0) {
        this.historyIndex -= 1;
        this.input = this.historyIndex >= 0 ? this.history[this.history.length - 1 - this.historyIndex] : this.historyDraft;
        this.cursor = codePoints(this.input).length;
      } else this.scroll = Math.max(0, this.scroll - 2);
      this.draw();
      return;
    }
    if (key.name === 'pageup') { this.scroll += 8; this.draw(); return; }
    if (key.name === 'pagedown') { this.scroll = Math.max(0, this.scroll - 8); this.draw(); return; }
    if (key.name === 'left') { this.cursor = Math.max(0, this.cursor - 1); this.draw(); return; }
    if (key.name === 'right') { this.cursor = Math.min(codePoints(this.input).length, this.cursor + 1); this.draw(); return; }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) { this.cursor = 0; this.draw(); return; }
    if (key.name === 'end' || (key.ctrl && key.name === 'e')) { this.cursor = codePoints(this.input).length; this.draw(); return; }
    if (key.ctrl && key.name === 'u') { this.input = codePoints(this.input).slice(this.cursor).join(''); this.cursor = 0; this.draw(); return; }
    if (key.ctrl && key.name === 'k') { this.input = codePoints(this.input).slice(0, this.cursor).join(''); this.draw(); return; }
    if (key.ctrl && key.name === 'w') { const result = deleteWordBefore(this.input, this.cursor); this.input = result.text; this.cursor = result.cursor; this.draw(); return; }
    if (key.name === 'backspace') {
      if (this.cursor) { this.input = deleteBefore(this.input, this.cursor); this.cursor -= 1; }
      this.suggestIndex = 0;
      this.draw(); return;
    }
    if (key.name === 'delete') {
      this.input = deleteAt(this.input, this.cursor);
      this.suggestIndex = 0;
      this.draw(); return;
    }
    if (key.name === 'tab') {
      const matches = this.suggestions();
      if (matches.length) this.completeCommand(matches);
      this.draw(); return;
    }
    if (key.name === 'return' || key.name === 'enter') {
      const matches = this.suggestions();
      const trimmed = this.input.trim();
      if (matches.length && trimmed !== matches[Math.max(0, this.suggestIndex || 0)]) {
        this.completeCommand(matches);
        this.draw();
        return;
      }
      const line = this.input;
      this.input = '';
      this.cursor = 0;
      this.historyIndex = -1;
      this.historyDraft = '';
      this.suggestIndex = 0;
      if (line.trim()) {
        this.history.push(line.trim());
        if (this.history.length > 100) this.history.shift();
      }
      this.emitAction({ type: 'line', text: line });
      this.draw();
      return;
    }
    if (key.name === 'escape') {
      this.input = '';
      this.cursor = 0;
      this.historyIndex = -1;
      this.historyDraft = '';
      this.suggestIndex = 0;
      this.draw();
      return;
    }
    if (str && !key.ctrl && !key.meta && str >= ' ') {
      const safe = sanitizeText(str);
      this.input = spliceAt(this.input, this.cursor, safe);
      this.cursor += codePoints(safe).length;
      this.suggestIndex = 0;
      this.draw();
    }
  }

  completeCommand(matches) {
    const index = Math.max(0, Math.min(matches.length - 1, this.suggestIndex || 0));
    const selected = matches[index];
    this.input = `${selected}${['/model', '/endpoint', '/provider', '/api'].includes(selected) ? ' ' : ''}`;
    this.cursor = codePoints(this.input).length;
    this.suggestIndex = 0;
  }

  async handleModalKey(str, key) {
    const modal = this.modalStack.at(-1);
    if (!modal) return;
    if (modal.kind === 'menu' && !modal.items.length) return;
    if (key.name === 'escape') { this.popModal(); return; }
    if (modal.kind === 'edit') {
      if (key.name === 'return' || key.name === 'enter') { await modal.commit(modal.value); return; }
      if (key.name === 'backspace') { if (modal.cursor) { modal.value = deleteBefore(modal.value, modal.cursor); modal.cursor -= 1; } return; }
      if (key.name === 'delete') { modal.value = deleteAt(modal.value, modal.cursor); return; }
      if (key.name === 'left') { modal.cursor = Math.max(0, modal.cursor - 1); return; }
      if (key.name === 'right') { modal.cursor = Math.min(codePoints(modal.value).length, modal.cursor + 1); return; }
      if (key.name === 'home') { modal.cursor = 0; return; }
      if (key.name === 'end' || (key.ctrl && key.name === 'e')) { modal.cursor = codePoints(modal.value).length; return; }
      if (key.ctrl && key.name === 'a') { modal.cursor = 0; return; }
      if (key.ctrl && key.name === 'u') { modal.value = codePoints(modal.value).slice(modal.cursor).join(''); modal.cursor = 0; return; }
      if (key.ctrl && key.name === 'k') { modal.value = codePoints(modal.value).slice(0, modal.cursor).join(''); return; }
      if (key.ctrl && key.name === 'w') { const result = deleteWordBefore(modal.value, modal.cursor); modal.value = result.text; modal.cursor = result.cursor; return; }
      if (str && !key.ctrl && !key.meta && str >= ' ') { const safe = sanitizeText(str); modal.value = spliceAt(modal.value, modal.cursor, safe); modal.cursor += codePoints(safe).length; }
      return;
    }
    if (key.name === 'up') { modal.selected = (modal.selected - 1 + modal.items.length) % modal.items.length; return; }
    if (key.name === 'down') { modal.selected = (modal.selected + 1) % modal.items.length; return; }
    if (key.name === 'return' || key.name === 'enter') {
      const selected = modal.items[modal.selected];
      if (selected?.action) await selected.action();
    }
  }

  pushModal(modal) {
    this.modalStack.push({ selected: 0, ...modal });
    this.draw();
  }

  popModal() {
    if (this.modalStack.length > 1) this.modalStack.pop();
    else {
      this.modalStack = [];
      const resolve = this.modalResolve;
      this.modalResolve = null;
      resolve?.();
    }
    this.draw();
  }

  openRootMenu(title, items) {
    return new Promise((resolve) => {
      this.modalResolve = resolve;
      this.modalStack = [{ kind: 'menu', title, items, selected: 0 }];
      this.draw();
    });
  }

  async openSettings() {
    const fields = [
      ['provider', 'Provider'], ['model', 'Model'], ['endpoint', 'Endpoint'], ['api', 'API style'],
      ['temperature', 'Temperature'], ['maxTokens', 'Max output tokens'], ['timeout', 'Timeout (ms)'],
      ['maxTurns', 'Agent turns'], ['format', 'Response format'], ['approval', 'Approval mode (session)'], ['key', 'API key (session only)'],
      ['back', 'Back to chat'],
    ];
    const items = fields.map(([id, label]) => ({
      label,
      setting: id,
      value: this.settingSummary(id),
      action: () => id === 'back' ? this.popModal() : this.openSetting(id, true),
    }));
    return this.openRootMenu('ROCKYAI SETTINGS', items);
  }

  settingSummary(name) {
    const values = {
      provider: this.config.provider || 'custom', model: this.config.model, endpoint: hostLabel(this.config.endpoint),
      api: this.config.api, temperature: this.config.temperature ?? 'auto', maxTokens: this.config.maxTokens ?? 'auto',
      timeout: `${this.config.timeout} ms`, maxTurns: this.config.maxTurns, format: this.config.format || 'text',
      approval: this.args.yes ? 'auto' : 'ask', key: this.config.apiKey ? 'configured · hidden' : 'not set',
    };
    return values[name] ?? '';
  }

  async openSetting(name, nested = false, value = '') {
    if (name === 'provider') {
      const items = PROVIDER_PRESETS.map((provider) => ({
        label: provider.label, value: provider.id === this.config.provider ? 'current' : '',
        action: async () => {
          if (provider.id === 'custom') {
            this.pushModal({ kind: 'edit', title: 'Custom OpenAI-compatible endpoint', value: this.config.endpoint, cursor: codePoints(this.config.endpoint).length, secret: false, commit: async (endpoint) => {
              try {
                await this.applySetting('endpoint', endpoint);
                this.config.provider = 'custom';
                this.popModal();
                this.popModal();
              } catch (error) { this.setStatus(error.message); }
            } });
          } else {
            this.config.provider = provider.id;
            this.config.endpoint = provider.endpoint;
            this.config.model = provider.model;
            this.config.api = 'chat-completions';
            await this.persist();
            this.popModal();
          }
        },
      }));
      this.pushModal({ kind: 'menu', title: 'SELECT PROVIDER', items });
      return;
    }
    if (name === 'api' || name === 'format' || name === 'approval') {
      const options = name === 'api' ? API_OPTIONS : name === 'format' ? FORMAT_OPTIONS : APPROVAL_OPTIONS;
      this.pushModal({ kind: 'menu', title: `SELECT ${name.toUpperCase()}`, items: options.map((option) => ({
        label: option,
        value: option === (name === 'approval' ? (this.args.yes ? 'always' : 'ask') : this.config[name]) ? 'current' : '',
        action: async () => { await this.applySetting(name, option); this.popModal(); },
      })) });
      return;
    }
    if (name === 'key' && value) {
      if (value.toLowerCase() === 'clear') { this.config.apiKey = undefined; this.setStatus('session API key cleared'); this.popModal(); return; }
      this.setStatus('Use /key without an argument so the key is masked while typing.');
      return;
    }
    const keyMap = { maxTokens: 'maxTokens', maxTurns: 'maxTurns' };
    const key = keyMap[name] || name;
    const initial = name === 'key' ? '' : String(this.config[key] ?? '');
    this.pushModal({ kind: 'edit', title: name === 'key' ? 'API KEY · SESSION ONLY' : `EDIT ${name.toUpperCase()}`, value: initial, cursor: codePoints(initial).length, secret: name === 'key', commit: async (next) => {
      try {
        await this.applySetting(name, next);
        this.popModal();
      } catch (error) { this.setStatus(error.message); }
    } });
  }

  async applySetting(name, value) {
    if (name === 'approval') {
      this.args.yes = value === 'always';
      this.setStatus(`approval ${this.args.yes ? 'automatic for this session' : 'prompt before edits/commands'}`);
      return;
    }
    if (name === 'key') {
      if (!value) throw new Error('API key cannot be empty.');
      this.config.apiKey = value;
      this.setStatus('API key set in memory for this session; not saved.');
      return;
    }
    if (name === 'endpoint') {
      const url = new URL(value.trim());
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Endpoint must use http or https.');
      this.config.endpoint = url.toString().replace(/\/$/, '');
      this.config.provider = 'custom';
    } else if (name === 'model') {
      if (!value.trim()) throw new Error('Model cannot be empty.');
      this.config.model = value.trim();
    } else if (name === 'api') {
      if (!API_OPTIONS.includes(value)) throw new Error(`API style must be one of: ${API_OPTIONS.join(', ')}.`);
      this.config.api = value;
    } else if (name === 'format') {
      if (!FORMAT_OPTIONS.includes(value)) throw new Error(`Response format must be one of: ${FORMAT_OPTIONS.join(', ')}.`);
      this.config.format = value;
    }
    else if (name === 'temperature') {
      if (['auto', 'default'].includes(value.trim().toLowerCase())) this.config.temperature = undefined;
      else { const n = Number(value); if (!Number.isFinite(n) || n < 0) throw new Error('Temperature must be a number greater than or equal to 0.'); this.config.temperature = n; }
    } else if (name === 'maxTokens') {
      if (['auto', 'default'].includes(value.trim().toLowerCase())) this.config.maxTokens = undefined;
      else { const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new Error('Token limit must be a positive integer.'); this.config.maxTokens = n; }
    } else if (name === 'timeout') {
      const n = Number(value); if (!Number.isInteger(n) || n < 1) throw new Error('Timeout must be positive milliseconds.'); this.config.timeout = n;
    } else if (name === 'maxTurns') {
      const n = Number(value); if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error('Agent turns must be 1–30.'); this.config.maxTurns = n;
    }
    await this.persist();
    this.setStatus(`${name} updated`);
  }

  async persist() {
    try { await saveSettings(this.config); }
    catch (error) { this.setStatus(`setting active this session, could not save: ${error.message}`); }
  }

  async directCommand(name, value = '') {
    if (name === 'exit' || name === 'quit' || name === 'q') this.emitAction({ type: 'exit' });
    else if (name === 'settings') await this.openSettings();
    else if (name === 'key' && value) {
      if (value.toLowerCase() === 'clear') { this.config.apiKey = undefined; this.setStatus('session API key cleared'); }
      else this.setStatus('For safety, use /key without a value to enter a masked session-only key.');
    } else if (name === 'status') {
      this.pushMessage('system', `${this.config.provider || 'custom'} · ${this.config.model}\n${hostLabel(this.config.endpoint)} · ${this.config.api}\nAPI key: ${this.config.apiKey ? 'set (hidden)' : 'not set'}`);
    } else if (name === 'clear') { this.messages = []; this.history = []; this.historyIndex = -1; }
    else if (name === 'help') this.pushMessage('system', 'Agent mode is active by default. Use /settings to configure; /mode chat switches to plain chat. Arrow keys navigate and edit the prompt.');
    else if (name === 'save') await this.persist();
    else if ((name === 'provider' || name === 'api') && !value) await this.openSetting(name);
    else if (name === 'provider') {
      const provider = PROVIDER_PRESETS.find((item) => item.id === value.toLowerCase());
      if (!provider) this.setStatus(`unknown provider: ${value}`);
      else await this.chooseProvider(provider);
    } else if (name === 'api') await this.applySetting('api', value);
    else if (['model', 'endpoint', 'temperature', 'max-tokens', 'timeout', 'max-turns', 'key'].includes(name)) {
      const mapped = name === 'max-tokens' ? 'maxTokens' : name === 'max-turns' ? 'maxTurns' : name;
      if (value) await this.applySetting(mapped, value);
      else await this.openRootEdit(mapped);
    } else this.pushMessage('system', `Unknown command /${name}. Type /help.`);
    this.draw();
  }

  chooseProvider(provider) {
    this.config.provider = provider.id;
    this.config.api = 'chat-completions';
    if (provider.id !== 'custom') { this.config.endpoint = provider.endpoint; this.config.model = provider.model; }
    return this.persist();
  }

  async openRootEdit(name) {
    const field = name === 'maxTokens' ? 'maxTokens' : name;
    const initial = name === 'key' ? '' : String(this.config[field] ?? '');
    return this.openRootMenuEdit(name, initial);
  }

  openRootMenuEdit(name, initial) {
    return new Promise((resolve) => {
      this.modalResolve = resolve;
      this.modalStack = [{ kind: 'edit', title: name === 'key' ? 'API KEY · SESSION ONLY' : `EDIT ${name.toUpperCase()}`, value: initial, cursor: codePoints(initial).length, secret: name === 'key', commit: async (value) => {
        try { await this.applySetting(name, value); this.popModal(); }
        catch (error) { this.setStatus(error.message); }
      } }];
      this.draw();
    });
  }

  draw() {
    if (this.closed) return;
    const cols = Math.max(20, process.stdout.columns || 80);
    const rows = Math.max(8, process.stdout.rows || 24);
    const width = cols - 2;
    const top = `╭${'─'.repeat(width - 2)}╮`;
    const sep = `├${'─'.repeat(width - 2)}┤`;
    const bottom = `╰${'─'.repeat(width - 2)}╯`;
    const box = (text, color = 'gray') => `│ ${this.colorize(color, clip(sanitizeText(text), width - 5).padEnd(width - 4))} │`;
    const header = [
      this.colorize('violet', top),
      box(`◈ ROCKYAI   /   ${this.mode.toUpperCase()}     ${this.config.provider || 'custom'} · ${this.config.model}`, 'cyan'),
      box(`${hostLabel(this.config.endpoint)}   ·   ${this.config.api}   ·   ${this.status}`, 'gray'),
      this.colorize('violet', sep),
    ];
    let body = this.modalStack.length ? this.renderModal(width - 4) : this.renderMessages(width - 4);
    body = body.map((line) => frameLine(line, width));
    const navHint = !this.modalStack.length && rows >= 12
      ? [this.colorize('gray', '↑↓ history  ·  PgUp/PgDn scroll  ·  Ctrl+C cancel / exit')]
      : [];
    const matches = this.modalStack.length ? [] : this.suggestions();
    const suggestionCapacity = Math.max(0, rows - header.length - 4 - navHint.length);
    const suggestionLines = matches.slice(0, Math.min(5, suggestionCapacity)).map((item, index) => `${index === (this.suggestIndex || 0) ? '›' : ' '} ${item}`);
    const footerLines = [
      this.colorize('violet', sep),
      ...navHint,
      ...suggestionLines,
      this.renderInput(width - 5),
      this.colorize('violet', bottom),
    ];
    const bodyHeight = Math.max(1, rows - header.length - footerLines.length);
    if (!this.modalStack.length) this.scroll = Math.min(this.scroll, Math.max(0, body.length - bodyHeight));
    if (!this.modalStack.length && this.scroll > 0) {
      const end = Math.max(0, body.length - this.scroll);
      body = body.slice(Math.max(0, end - bodyHeight), end);
    } else if (this.modalStack.at(-1)?.kind === 'menu' && body.length > bodyHeight) {
      const selectedLine = this.modalStack.at(-1).selected + 2;
      const start = Math.max(0, Math.min(selectedLine - Math.floor(bodyHeight / 2), body.length - bodyHeight));
      body = body.slice(start, start + bodyHeight);
    } else body = body.slice(-bodyHeight);
    while (body.length < bodyHeight) body.unshift('');
    const output = [...header, ...body, ...footerLines];
    while (output.length < rows) output.splice(output.length - footerLines.length, 0, '');
    const frame = output.slice(0, rows).map((line) => ` ${line || ''}`).join('\n');
    const inputRow = header.length + bodyHeight + 1 + navHint.length + suggestionLines.length + 1;
    const activeModal = this.modalStack.at(-1);
    const inputValue = activeModal?.kind === 'edit' ? activeModal.value : this.input;
    const inputCursor = activeModal?.kind === 'edit' ? activeModal.cursor : this.cursor;
    const prefixLength = activeModal ? 2 : 6;
    const labelLength = activeModal?.kind === 'edit' ? displayWidth(`${activeModal.title}: `) : 0;
    const inputVisual = displayWidth(codePoints(inputValue).slice(0, inputCursor).join(''));
    const inputColumn = Math.min(cols, 4 + prefixLength + Math.max(0, labelLength + inputVisual - this.inputOffset));
    const cursorVisibility = activeModal?.kind === 'menu' ? '\x1b[?25l' : '\x1b[?25h';
    process.stdout.write(`\x1b[H\x1b[2J${frame}\x1b[${Math.min(rows, inputRow)};${inputColumn}H${cursorVisibility}`);
  }

  renderInput(width) {
    const modal = this.modalStack.at(-1);
    if (modal?.kind === 'menu') {
      this.inputOffset = 0;
      return `│ ${this.colorize('gray', '  navigate options above'.padEnd(Math.max(1, width - 4)))} │`;
    }
    const isSecret = modal?.kind === 'edit' && modal.secret;
    const source = modal?.kind === 'edit' ? modal.value : this.input;
    const display = isSecret ? KEY_MASK.repeat(codePoints(source).length) : sanitizeText(source);
    const prefix = modal ? '  ' : this.colorize('green', 'you › ');
    const label = modal?.kind === 'edit' ? `${modal.title}: ` : '';
    const visible = codePoints(`${label}${display}`);
    const cursor = displayWidth(label) + displayWidth(codePoints(display).slice(0, modal?.kind === 'edit' ? modal.cursor : this.cursor).join(''));
    const available = Math.max(1, width - 10);
    const targetStart = Math.max(0, cursor - available + 1);
    let start = 0;
    let offset = 0;
    while (start < visible.length && offset + charWidth(visible[start]) <= targetStart) {
      offset += charWidth(visible[start]);
      start += 1;
    }
    this.inputOffset = offset;
    let clipped = '';
    let used = 0;
    for (const char of visible.slice(start)) {
      if (used + charWidth(char) > available) break;
      clipped += char;
      used += charWidth(char);
    }
    const padding = Math.max(0, width - 9 - used);
    return `│ ${prefix}${this.colorize('white', `${clipped}${' '.repeat(padding)}`)} │`;
  }

  renderMessages(width) {
    const lines = [];
    for (const message of this.messages) {
      const role = message.role === 'user' ? this.colorize('green', 'you › ') : message.role === 'assistant' ? this.colorize('violet', '◈ rocky › ') : this.colorize('yellow', '· ');
      const prefixWidth = message.role === 'user' ? 6 : message.role === 'assistant' ? 10 : 2;
      const wrapped = wrapText(message.text, Math.max(10, width - prefixWidth - 2));
      if (!wrapped.length) lines.push('');
      wrapped.forEach((line, index) => lines.push(`  ${index === 0 ? role : ' '.repeat(prefixWidth)}${line}`));
      lines.push('');
    }
    if (!lines.length) return [this.colorize('gray', this.mode === 'agent'
      ? '  Agent siap. Jelaskan tugas; gunakan /settings untuk memilih provider.'
      : '  Chat siap. Pilih provider lewat /settings, lalu ketik pesan.')];
    return lines;
  }

  renderModal(width) {
    const modal = this.modalStack.at(-1);
    const lines = [this.colorize('cyan', modal.title), ''];
    if (modal.kind === 'edit') {
      const value = modal.secret ? KEY_MASK.repeat(codePoints(modal.value).length) : sanitizeText(modal.value);
      lines.push(`${this.colorize('gray', 'Value:')} ${value}`);
      lines.push('', 'Enter simpan · Esc batal');
    } else {
      modal.items.forEach((item, index) => {
        const active = index === modal.selected;
        const left = `${active ? '❯ ' : '  '}${item.label}`;
        const value = item.setting ? this.settingSummary(item.setting) : item.value;
        const right = value ? `  ${value}` : '';
        const row = clip(sanitizeText(`${left}${right}`), width).padEnd(width);
        lines.push(active ? this.colorize('inverse', row) : row);
      });
      lines.push('', '↑↓ pilih · Enter buka · Esc kembali');
    }
    return lines;
  }
}
