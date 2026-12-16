import { emitKeypressEvents } from 'node:readline';
import { PROVIDER_PRESETS, saveSettings } from './settings.js';

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', cyan: '\x1b[38;5;81m',
  violet: '\x1b[38;5;141m', green: '\x1b[38;5;114m', yellow: '\x1b[38;5;221m',
  red: '\x1b[38;5;203m', gray: '\x1b[38;5;245m', blue: '\x1b[38;5;75m',
  inverse: '\x1b[7m',
};
const COMMANDS = ['/settings', '/provider', '/model', '/endpoint', '/api', '/key', '/status', '/mode agent', '/mode chat', '/clear', '/help', '/exit'];
const API_OPTIONS = ['chat-completions', 'responses', 'completions'];
const FORMAT_OPTIONS = ['text', 'json', 'raw'];
const APPROVAL_OPTIONS = ['ask', 'always'];
const RESET = '\x1b[0m';
const KEY_MASK = '•';

function clip(text, width) {
  const chars = Array.from(String(text));
  if (chars.length <= width) return chars.join('');
  return `${chars.slice(0, Math.max(0, width - 1)).join('')}…`;
}

function wrapText(text, width) {
  const output = [];
  for (const paragraph of String(text || '').split('\n')) {
    if (!paragraph) { output.push(''); continue; }
    let line = '';
    for (const word of paragraph.split(/\s+/)) {
      const chunks = Array.from(word);
      while (chunks.length > width) {
        if (line) { output.push(line); line = ''; }
        output.push(chunks.splice(0, width).join(''));
      }
      const part = chunks.join('');
      if (!part) continue;
      if (line && Array.from(line).length + 1 + Array.from(part).length > width) {
        output.push(line);
        line = part;
      } else line += `${line ? ' ' : ''}${part}`;
    }
    output.push(line);
  }
  return output;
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
    this.history = [];
    this.historyIndex = -1;
    this.scroll = 0;
    this.status = 'ready';
    this.mode = 'chat';
    this.modalStack = [];
    this.modalResolve = null;
    this.queue = [];
    this.waiters = [];
    this.closed = false;
    this.suspended = false;
    this.activeController = null;
    this.color = process.env.NO_COLOR !== '1' && !process.env.NO_COLOR;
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
    if (!this.suspended) {
      process.stdin.off('keypress', this.keyHandler);
      process.stdout.off('resize', this.resizeHandler);
      if (typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(false);
      process.stdout.write('\x1b[?25h\x1b[?1049l');
    }
    for (const resolve of this.waiters.splice(0)) resolve({ type: 'exit' });
    if (this.modalResolve) this.modalResolve();
  }

  colorize(name, text) {
    if (!this.color) return String(text);
    return `${C[name] || ''}${text}${RESET}`;
  }

  pushMessage(role, text) {
    this.messages.push({ role, text: String(text || '') });
    this.scroll = 0;
    this.draw();
  }

  appendToLast(text) {
    const last = this.messages.at(-1);
    if (last) last.text += String(text);
    this.draw();
  }

  setStatus(status) {
    this.status = status;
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
        this.activeController.abort();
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
    if (key.ctrl && key.name === 'l') { this.draw(); return; }
    if (key.name === 'up') {
      const matches = this.suggestions();
      if (matches.length) this.suggestIndex = ((this.suggestIndex || 0) - 1 + matches.length) % matches.length;
      else if (this.history.length) {
        this.historyIndex = Math.min(this.history.length - 1, this.historyIndex + 1);
        this.input = this.history[this.history.length - 1 - this.historyIndex] || '';
        this.cursor = this.input.length;
      } else this.scroll += 2;
      this.draw();
      return;
    }
    if (key.name === 'down') {
      const matches = this.suggestions();
      if (matches.length) this.suggestIndex = ((this.suggestIndex || 0) + 1) % matches.length;
      else if (this.historyIndex >= 0) {
        this.historyIndex -= 1;
        this.input = this.historyIndex >= 0 ? this.history[this.history.length - 1 - this.historyIndex] : '';
        this.cursor = this.input.length;
      } else this.scroll = Math.max(0, this.scroll - 2);
      this.draw();
      return;
    }
    if (key.name === 'pageup') { this.scroll += 8; this.draw(); return; }
    if (key.name === 'pagedown') { this.scroll = Math.max(0, this.scroll - 8); this.draw(); return; }
    if (key.name === 'left') { this.cursor = Math.max(0, this.cursor - 1); this.draw(); return; }
    if (key.name === 'right') { this.cursor = Math.min(this.input.length, this.cursor + 1); this.draw(); return; }
    if (key.name === 'home' || (key.ctrl && key.name === 'a')) { this.cursor = 0; this.draw(); return; }
    if (key.name === 'end' || (key.ctrl && key.name === 'e')) { this.cursor = this.input.length; this.draw(); return; }
    if (key.name === 'backspace') {
      if (this.cursor) { this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor); this.cursor -= 1; }
      this.draw(); return;
    }
    if (key.name === 'delete') {
      this.input = this.input.slice(0, this.cursor) + this.input.slice(this.cursor + 1);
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
      this.draw();
      return;
    }
    if (str && !key.ctrl && !key.meta && str >= ' ') {
      this.input = this.input.slice(0, this.cursor) + str + this.input.slice(this.cursor);
      this.cursor += str.length;
      this.suggestIndex = 0;
      this.draw();
    }
  }

  completeCommand(matches) {
    const index = Math.max(0, Math.min(matches.length - 1, this.suggestIndex || 0));
    const selected = matches[index];
    this.input = `${selected}${['/model', '/endpoint', '/provider', '/api'].includes(selected) ? ' ' : ''}`;
    this.cursor = this.input.length;
    this.suggestIndex = 0;
  }

  async handleModalKey(str, key) {
    const modal = this.modalStack.at(-1);
    if (!modal) return;
    if (key.name === 'escape') { this.popModal(); return; }
    if (modal.kind === 'edit') {
      if (key.name === 'return' || key.name === 'enter') { await modal.commit(modal.value); return; }
      if (key.name === 'backspace') { if (modal.cursor) { modal.value = modal.value.slice(0, modal.cursor - 1) + modal.value.slice(modal.cursor); modal.cursor -= 1; } return; }
      if (key.name === 'delete') { modal.value = modal.value.slice(0, modal.cursor) + modal.value.slice(modal.cursor + 1); return; }
      if (key.name === 'left') { modal.cursor = Math.max(0, modal.cursor - 1); return; }
      if (key.name === 'right') { modal.cursor = Math.min(modal.value.length, modal.cursor + 1); return; }
      if (key.name === 'home') { modal.cursor = 0; return; }
      if (key.name === 'end') { modal.cursor = modal.value.length; return; }
      if (str && !key.ctrl && !key.meta && str >= ' ') { modal.value = modal.value.slice(0, modal.cursor) + str + modal.value.slice(modal.cursor); modal.cursor += str.length; }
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
        label: provider.label, value: provider.id,
        action: async () => {
          if (provider.id === 'custom') {
            this.pushModal({ kind: 'edit', title: 'Custom OpenAI-compatible endpoint', value: this.config.endpoint, cursor: this.config.endpoint.length, secret: false, commit: async (endpoint) => {
              try { await this.applySetting('endpoint', endpoint); this.config.provider = 'custom'; this.popModal(); }
              catch (error) { this.setStatus(error.message); }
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
    this.pushModal({ kind: 'edit', title: name === 'key' ? 'API KEY · SESSION ONLY' : `EDIT ${name.toUpperCase()}`, value: initial, cursor: initial.length, secret: name === 'key', commit: async (next) => {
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
    else if (name === 'help') this.pushMessage('system', 'Use /settings or /provider to configure. /mode agent enables project tools. Arrow keys move through menus and prompt history.');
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
      this.modalStack = [{ kind: 'edit', title: name === 'key' ? 'API KEY · SESSION ONLY' : `EDIT ${name.toUpperCase()}`, value: initial, cursor: initial.length, secret: name === 'key', commit: async (value) => {
        try { await this.applySetting(name, value); this.popModal(); }
        catch (error) { this.setStatus(error.message); }
      } }];
      this.draw();
    });
  }

  draw() {
    if (this.closed) return;
    const cols = Math.max(40, process.stdout.columns || 80);
    const rows = Math.max(12, process.stdout.rows || 24);
    const width = cols - 2;
    const top = `╭${'─'.repeat(width - 2)}╮`;
    const sep = `├${'─'.repeat(width - 2)}┤`;
    const bottom = `╰${'─'.repeat(width - 2)}╯`;
    const box = (text, color = 'gray') => `│ ${this.colorize(color, clip(text, width - 5).padEnd(width - 4))} │`;
    const header = [
      this.colorize('violet', top),
      box(`⚡ ROCKYAI  /  ${this.mode.toUpperCase()}     ${this.config.provider || 'custom'} · ${this.config.model}`, 'cyan'),
      box(`${hostLabel(this.config.endpoint)}   ·   ${this.config.api}   ·   ${this.status}`, 'gray'),
      this.colorize('violet', sep),
    ];
    let body = this.modalStack.length ? this.renderModal(width - 5) : this.renderMessages(width - 5);
    const modalFooter = this.modalStack.length ? ['↑↓ navigate  ·  Enter select/save  ·  Esc back'] : [];
    const matches = this.modalStack.length ? [] : this.suggestions();
    const suggestionLines = matches.slice(0, 5).map((item, index) => `${index === (this.suggestIndex || 0) ? '›' : ' '} ${item}`);
    const footerLines = [
      this.colorize('violet', sep),
      ...modalFooter,
      ...suggestionLines,
      this.renderInput(width - 5),
      this.colorize('violet', bottom),
    ];
    const bodyHeight = Math.max(1, rows - header.length - footerLines.length);
    if (!this.modalStack.length && this.scroll > 0) {
      const end = Math.max(0, body.length - this.scroll);
      body = body.slice(Math.max(0, end - bodyHeight), end);
    } else body = body.slice(-bodyHeight);
    while (body.length < bodyHeight) body.unshift('');
    const output = [...header, ...body, ...footerLines];
    while (output.length < rows) output.splice(output.length - footerLines.length, 0, '');
    const frame = output.slice(0, rows).map((line) => line || '').join('\n');
    const inputRow = header.length + bodyHeight + 1 + modalFooter.length + suggestionLines.length + 1;
    const activeModal = this.modalStack.at(-1);
    const inputValue = activeModal?.kind === 'edit' ? activeModal.value : this.input;
    const inputCursor = activeModal?.kind === 'edit' ? activeModal.cursor : this.cursor;
    const prefixLength = activeModal ? 2 : 6;
    const labelLength = activeModal?.kind === 'edit' ? Array.from(`${activeModal.title}: `).length : 0;
    const inputVisual = Array.from(inputValue.slice(0, inputCursor)).length;
    const inputColumn = Math.min(cols, 3 + prefixLength + labelLength + Math.max(0, inputVisual));
    process.stdout.write(`\x1b[H\x1b[2J${frame}\x1b[${Math.min(rows, inputRow)};${inputColumn}H\x1b[?25h`);
  }

  renderInput(width) {
    const modal = this.modalStack.at(-1);
    if (modal?.kind === 'menu') return `│ ${this.colorize('gray', '  navigate options above'.padEnd(Math.max(1, width - 4)))} │`;
    const isSecret = modal?.kind === 'edit' && modal.secret;
    const source = modal?.kind === 'edit' ? modal.value : this.input;
    const display = isSecret ? KEY_MASK.repeat(Array.from(source).length) : source;
    const prefix = modal ? '  ' : this.colorize('green', 'you › ');
    const label = modal?.kind === 'edit' ? `${modal.title}: ` : '';
    const visible = Array.from(`${label}${display}`);
    const clipped = visible.slice(-Math.max(1, width - 10)).join('');
    return `│ ${prefix}${this.colorize('white', clipped.padEnd(Math.max(1, width - 9)))} │`;
  }

  renderMessages(width) {
    const lines = [];
    for (const message of this.messages) {
      const role = message.role === 'user' ? this.colorize('green', 'you › ') : message.role === 'assistant' ? this.colorize('violet', '◈ rocky › ') : this.colorize('yellow', '· ');
      const prefixWidth = message.role === 'user' ? 6 : message.role === 'assistant' ? 10 : 2;
      const wrapped = wrapText(message.text, Math.max(12, width - prefixWidth));
      if (!wrapped.length) lines.push('');
      wrapped.forEach((line, index) => lines.push(`  ${index === 0 ? role : ' '.repeat(prefixWidth)}${line}`));
      lines.push('');
    }
    if (!lines.length) return [this.colorize('gray', '  Chat siap. Pilih provider lewat /settings, lalu ketik pesan.')];
    return lines;
  }

  renderModal(width) {
    const modal = this.modalStack.at(-1);
    const lines = [`  ${this.colorize('cyan', modal.title)}`, ''];
    if (modal.kind === 'edit') {
      const value = modal.secret ? KEY_MASK.repeat(Array.from(modal.value).length) : modal.value;
      lines.push(`  ${this.colorize('gray', 'Value:')} ${value}`);
      lines.push('', '  Enter simpan · Esc batal');
    } else {
      modal.items.forEach((item, index) => {
        const active = index === modal.selected;
        const left = `${active ? '❯ ' : '  '}${item.label}`;
        const right = item.value ? `  ${item.value}` : '';
        const row = clip(`${left}${right}`, width - 2).padEnd(width - 2);
        lines.push(`  ${active ? this.colorize('inverse', row) : row}`);
      });
      lines.push('', '  ↑↓ pilih · Enter buka · Esc kembali');
    }
    return lines;
  }
}
