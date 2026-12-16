import { readFile, realpath } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { requestApi, readStdin } from './http.js';
import { handleSlashCommand, runAgent, runAgentTurn } from './agent.js';
import { loadSettings, PROVIDER_PRESETS } from './settings.js';
import { extractText, makePayload, resolveEndpoint } from './protocol.js';
import { colors, printBanner, printHelp, printResult, spinner } from './ui.js';
import { FullscreenChat } from './tui.js';
import { startWeb } from './web.js';

const VERSION = '0.2.0-alpha.6';
const COMMANDS = new Set(['agent', 'ask', 'chat', 'request', 'models', 'help', 'version']);

function parseArgs(argv) {
  const args = { _: [] };
  const booleanFlags = new Set(['help', 'version', 'stream', 'no-stream', 'json', 'quiet', 'verbose', 'no-color', 'yes', 'web']);
  const aliases = { h: 'help', v: 'version', m: 'model', e: 'endpoint', k: 'api-key', s: 'system', f: 'format', p: 'prompt' };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--') { args._.push(...argv.slice(i + 1)); break; }
    if (!token.startsWith('-')) { args._.push(token); continue; }
    let key, value;
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      key = token.slice(2, eq === -1 ? undefined : eq);
      if (eq !== -1) value = token.slice(eq + 1);
    } else {
      key = aliases[token.slice(1)] || token.slice(1);
    }
    if (key === 'no-color') { args['no-color'] = true; continue; }
    if (key.startsWith('no-') && key.length > 3) {
      args[key.slice(3)] = false;
      continue;
    }
    if (booleanFlags.has(key)) args[key] = value === undefined ? true : value !== 'false';
    else {
      if (value === undefined) {
        if (i + 1 >= argv.length || (argv[i + 1] !== '-' && argv[i + 1].startsWith('-'))) throw new Error(`Option --${key} needs a value.`);
        value = argv[++i];
      }
      if (key === 'header') args.header = [...(Array.isArray(args.header) ? args.header : args.header ? [args.header] : []), value];
      else args[key] = value;
    }
  }
  return args;
}

function firstEnv(...names) {
  return names.map((name) => process.env[name]).find((value) => value !== undefined && value !== '');
}

function configFrom(args, saved = {}) {
  const requestedProvider = args.provider || firstEnv('ROCKYAI_PROVIDER');
  const preset = PROVIDER_PRESETS.find((item) => item.id === requestedProvider);
  return {
    endpoint: args.endpoint || firstEnv('ROCKYAI_ENDPOINT', 'OPENAI_BASE_URL', 'OPENAI_API_BASE') || preset?.endpoint || saved.endpoint || 'https://api.openai.com/v1',
    provider: requestedProvider || (args.endpoint || firstEnv('ROCKYAI_ENDPOINT', 'OPENAI_BASE_URL', 'OPENAI_API_BASE') ? 'custom' : saved.provider || 'custom'),
    apiKey: args['api-key'] || firstEnv('ROCKYAI_API_KEY', 'OPENAI_API_KEY'),
    model: args.model || firstEnv('ROCKYAI_MODEL', 'OPENAI_MODEL') || preset?.model || saved.model || 'gpt-4o-mini',
    api: args.api || firstEnv('ROCKYAI_API') || (preset ? 'chat-completions' : saved.api) || 'chat-completions',
    format: args.format || saved.format || 'text',
    temperature: args.temperature ?? firstEnv('ROCKYAI_TEMPERATURE') ?? saved.temperature,
    maxTokens: args['max-tokens'] ?? firstEnv('ROCKYAI_MAX_TOKENS') ?? saved.maxTokens,
    timeout: Number(args.timeout ?? firstEnv('ROCKYAI_TIMEOUT') ?? saved.timeout ?? 120000),
    maxTurns: Number(args['max-turns'] ?? firstEnv('ROCKYAI_MAX_TURNS') ?? saved.maxTurns ?? 12),
    headers: args.header || [],
  };
}

function parseHeaderPairs(values) {
  const headers = {};
  for (const value of Array.isArray(values) ? values : values ? [values] : []) {
    const index = value.indexOf(':');
    if (index <= 0) throw new Error(`Invalid --header ${JSON.stringify(value)}; expected "Name: value".`);
    headers[value.slice(0, index).trim()] = value.slice(index + 1).trim();
  }
  return headers;
}

async function loadJson(source, label) {
  if (!source) return {};
  const text = source === '-' ? await readStdin() : await readFile(source, 'utf8');
  try { return JSON.parse(text); }
  catch (error) { throw new Error(`${label} is not valid JSON: ${error.message}`); }
}

async function promptFrom(args, { interactive = false } = {}) {
  const positional = args._[0] === 'ask' ? args._.slice(1).join(' ') : (args._[0] && !COMMANDS.has(args._[0]) ? args._.join(' ') : undefined);
  let prompt = args.prompt || positional;
  if (args.input) {
    const input = args.input === '-' ? await readStdin() : await readFile(args.input, 'utf8');
    prompt = prompt ? `${prompt}\n\n${input}` : input;
  } else if (!prompt && !process.stdin.isTTY) {
    prompt = await readStdin();
  }
  if (prompt) return prompt;
  if (interactive) return null;
  throw new Error('No prompt provided. Use --prompt "..." or pipe text into rockyai.');
}

function ensureApiKey(config) {
  const parsed = new URL(config.endpoint);
  if (!config.apiKey && /(^|\.)openai\.com$/i.test(parsed.hostname)) {
    throw new Error('API key required. Set ROCKYAI_API_KEY or pass --api-key.');
  }
}

function makeRequestOptions(args, config) {
  return {
    ...config,
    headers: { ...parseHeaderPairs(config.headers), ...(args['header-file'] ? {} : {}) },
    signalTimeout: config.timeout,
    stream: !args.json && config.format !== 'json' && config.format !== 'raw' && (Boolean(args.stream) || (args.stream !== false && process.stdout.isTTY && args.quiet !== true)),
    verbose: args.verbose,
  };
}

async function runOneShot(args, config, { systemPrompt, promptOverride } = {}) {
  ensureApiKey(config);
  const prompt = promptOverride ?? await promptFrom(args);
  const extra = await loadJson(args['body-file'], 'Request body');
  const payload = makePayload({
    api: config.api,
    model: config.model,
    prompt,
    system: systemPrompt ?? args.system,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    body: extra,
    stream: makeRequestOptions(args, config).stream && config.api !== 'custom',
  });
  const endpoint = resolveEndpoint(config.endpoint, config.api);
  const request = makeRequestOptions(args, config);
  const stop = request.stream && !args.quiet ? spinner('Connecting to model') : () => {};
  try {
    const result = await requestApi({
      url: endpoint,
      method: args.method || 'POST',
      api: config.api,
      apiKey: config.apiKey,
      headers: request.headers,
      payload,
      timeout: request.signalTimeout,
      stream: request.stream,
      verbose: request.verbose,
    });
    stop();
    if (args.json || config.format === 'json') {
      process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
      return;
    }
    if (config.format === 'raw') {
      process.stdout.write(`${typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2)}\n`);
      return;
    }
    if (result.streamedText !== undefined) {
      if (result.streamedText && !result.streamedText.endsWith('\n')) process.stdout.write('\n');
      return;
    }
    const text = extractText(result.data, config.api);
    if (args.quiet) process.stdout.write(`${text}\n`);
    else printResult(text, result.data, { api: config.api, format: config.format });
  } catch (error) {
    stop();
    throw error;
  }
}

class PromptQueue {
  constructor(readline) {
    this.readline = readline;
    this.lines = [];
    this.closed = false;
    this.active = false;
    Object.defineProperty(this, '_writeToOutput', {
      get: () => readline._writeToOutput,
      set: (writer) => { readline._writeToOutput = writer; },
    });
    readline.on('line', (line) => {
      if (this.active) return;
      this.lines.push(line);
    });
    readline.on('close', () => { this.closed = true; });
  }

  question(prompt, callback) {
    if (this.lines.length) {
      process.stdout.write(prompt);
      callback(this.lines.shift());
      return;
    }
    if (this.closed) {
      process.stdout.write(prompt);
      callback(null);
      return;
    }
    this.active = true;
    this.readline.question(prompt, (answer) => {
      this.active = false;
      callback(answer);
    });
  }
}

async function runChat(args, config) {
  if (process.stdin.isTTY && process.stdout.isTTY && typeof process.stdin.setRawMode === 'function') {
    return runFullscreenChat(args, config);
  }
  const root = await realpath(process.cwd());
  const history = [];
  let first = true;
  let codingMode = Boolean(process.stdin.isTTY) && args._[0] !== 'chat';
  printBanner({ compact: false, version: VERSION });
  process.stdout.write(`${colors.dim(codingMode ? '  agent ready · type / for settings · /mode chat for plain chat' : '  chat ready · type / for settings · /mode agent for coding tools')}\n`);
  if (!config.apiKey && /(^|\.)openai\.com$/i.test(new URL(config.endpoint).hostname)) process.stdout.write(`${colors.yellow('  API key needed: set ROCKYAI_API_KEY or enter /key.')}\n`);
  process.stdout.write('\n');
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  const prompts = new PromptQueue(rl);
  try {
    while (true) {
      const prompt = await new Promise((resolve) => prompts.question(colors.cyan(codingMode ? 'you · agent › ' : 'you › '), resolve));
      if (prompt === null) break;
      const input = prompt.trim();
      if (!input) continue;
      if (input === '/agent' || input === '/mode agent') {
        codingMode = true;
        process.stdout.write(`${colors.green('  ◈ coding tools enabled for this session')}\n`);
        continue;
      }
      if (input === '/mode chat') {
        if (codingMode) history.length = 0;
        codingMode = false;
        process.stdout.write(`${colors.green('  ◈ switched to plain chat')}\n`);
        continue;
      }
      if (input.startsWith('/')) {
        const action = await handleSlashCommand(input, config, args, prompts, history, root);
        if (action === 'exit') break;
        continue;
      }
      if (codingMode) {
        try { await runAgentTurn({ task: prompt, history, root, config, args, rl: prompts }); }
        catch (error) { process.stdout.write(`${colors.red(`  agent request failed: ${error.message}`)}\n`); }
        continue;
      }
      if (config.api === 'custom') {
        process.stdout.write(`${colors.yellow('  Plain chat needs an OpenAI-compatible API style; choose /api or use `rockyai request`.')}\n`);
        continue;
      }
      const messages = [
        ...(args.system ? [{ role: 'system', content: args.system }] : []),
        ...history,
        { role: 'user', content: prompt },
      ];
      const payload = makePayload({ api: config.api, model: config.model, messages, prompt, system: args.system, temperature: config.temperature, maxTokens: config.maxTokens, stream: process.stdout.isTTY && args.stream !== false });
      const request = makeRequestOptions(args, config);
      const stop = request.stream && !args.quiet ? spinner(first ? 'Connecting to provider' : 'Thinking') : () => {};
      try {
        const result = await requestApi({ url: resolveEndpoint(config.endpoint, config.api), method: 'POST', api: config.api, apiKey: config.apiKey, headers: parseHeaderPairs(config.headers), payload, timeout: config.timeout, stream: request.stream, verbose: args.verbose });
        stop();
        const reply = result.streamedText ?? extractText(result.data, config.api);
        if (!request.stream) process.stdout.write(colors.green(`\nrockyai › `) + `${reply}\n\n`);
        else process.stdout.write('\n\n');
        history.push({ role: 'user', content: prompt }, { role: 'assistant', content: reply });
        first = false;
      } catch (error) { stop(); process.stderr.write(colors.red(`  request failed: ${error.message}\n`)); }
    }
  } finally { rl.close(); }
}

async function runFullscreenChat(args, config) {
  const root = await realpath(process.cwd());
  const history = { chat: [], agent: [] };
  const ui = new FullscreenChat({ config, args });
  let first = true;
  ui.start();
  try {
    if (!config.apiKey && /(^|\.)openai\.com$/i.test(new URL(config.endpoint).hostname)) {
      ui.pushMessage('system', 'API key needed. Set ROCKYAI_API_KEY or enter /key to add a masked session key.');
    }
    while (!ui.closed) {
      const action = await ui.nextAction();
      if (action.type === 'exit') break;
      const prompt = action.text || '';
      const input = prompt.trim();
      if (!input) continue;
      if (input.startsWith('/')) {
        const [name = '', ...rest] = input.slice(1).trim().split(/\s+/);
        const value = rest.join(' ');
        try {
          if (!name || name === 'settings') await ui.openSettings();
          else if (['exit', 'quit', 'q'].includes(name)) break;
          else if (name === 'agent' || name === 'mode') {
            const targetMode = name === 'agent' ? 'agent' : value;
            if (targetMode === 'agent') { ui.setMode('agent'); ui.pushMessage('system', 'Coding tools enabled.'); }
            else if (targetMode === 'chat') { ui.setMode('chat'); ui.pushMessage('system', 'Switched to plain chat.'); }
            else ui.pushMessage('system', 'Use /mode agent or /mode chat.');
          } else if (name === 'clear') {
            history.chat.length = 0;
            history.agent.length = 0;
            await ui.directCommand(name, value);
          } else if (name === 'approval') await ui.openSetting('approval');
          else if (name === 'format') await ui.openSetting('format');
          else await ui.directCommand(name, value);
        } catch (error) { ui.pushMessage('system', `Command error: ${error.message}`); }
        continue;
      }
      if (ui.mode === 'agent') {
        let answer;
        let agentError;
        const controller = new AbortController();
        const approvalPrompt = {
          question: (message, callback) => {
            ui.suspend();
            const approvalRl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
            let finished = false;
            const finish = (response) => {
              if (finished) return;
              finished = true;
              approvalRl.close();
              ui.resume();
              callback(response);
            };
            approvalRl.on('SIGINT', () => {
              controller.abort(new Error('Cancelled by user.'));
              finish('n');
            });
            approvalRl.question(message, finish);
          },
        };
        ui.pushMessage('user', prompt);
        ui.setActiveController(controller);
        ui.setStatus('starting agent…');
        try {
          answer = await runAgentTurn({
            task: prompt, history: history.agent, root, config, args, rl: approvalPrompt, signal: controller.signal,
            onStatus: (status) => ui.setStatus(status),
            onActivity: (activity) => ui.pushMessage('system', activity),
            onToolResult: (name, output) => {
              const summary = String(output || '(no output)');
              ui.pushMessage('system', `↳ ${name}: ${summary.length > 1200 ? `${summary.slice(0, 1200)}…` : summary}`);
            },
            onIntermediate: (text) => ui.pushMessage('assistant', text),
            onFinal: () => {},
          });
        } catch (error) { agentError = error; }
        finally { ui.setActiveController(null); ui.setStatus('ready'); }
        if (agentError) ui.pushMessage('system', `Agent request failed: ${agentError.message}`);
        else ui.pushMessage('assistant', answer);
        continue;
      }
      if (config.api === 'custom') {
        ui.pushMessage('system', 'Plain chat requires a supported API style. Use /api to choose chat-completions, responses, or completions.');
        continue;
      }
      const messages = [
        ...(args.system ? [{ role: 'system', content: args.system }] : []),
        ...history.chat,
        { role: 'user', content: prompt },
      ];
      const request = makeRequestOptions(args, config);
      const streaming = request.stream && config.api !== 'custom';
      const payload = makePayload({ api: config.api, model: config.model, messages, prompt, system: args.system, temperature: config.temperature, maxTokens: config.maxTokens, stream: streaming });
      ui.pushMessage('user', prompt);
      ui.pushMessage('assistant', '');
      const controller = new AbortController();
      ui.setActiveController(controller);
      ui.setStatus(first ? 'connecting…' : 'thinking…');
      try {
        ensureApiKey(config);
        const result = await requestApi({
          url: resolveEndpoint(config.endpoint, config.api), method: 'POST', api: config.api,
          apiKey: config.apiKey, headers: parseHeaderPairs(config.headers), payload,
          timeout: config.timeout, stream: streaming, verbose: false,
          signal: controller.signal, onStream: (delta) => ui.appendToLast(delta),
        });
        const reply = result.streamedText ?? extractText(result.data, config.api);
        if (!streaming) ui.appendToLast(reply);
        history.chat.push({ role: 'user', content: prompt }, { role: 'assistant', content: reply });
        first = false;
        ui.setStatus('ready');
      } catch (error) {
        const last = ui.messages.at(-1);
        if (last?.role === 'assistant' && !last.text) ui.messages.pop();
        ui.pushMessage('system', `Request failed: ${error.message}`);
        ui.setStatus('ready');
      } finally { ui.setActiveController(null); }
    }
  } finally { ui.close(); }
}

async function runRequest(args, config) {
  const path = args._[1];
  if (!path) throw new Error('Usage: rockyai request <url-or-path> [--method GET|POST] [--body-file file.json]');
  const base = new URL(config.endpoint);
  const url = /^https?:\/\//i.test(path) ? path : new URL(path.replace(/^\//, ''), `${base.toString().replace(/\/?$/, '/')}`).toString();
  const body = await loadJson(args['body-file'], 'Request body');
  let payload;
  if (args['body-file']) payload = body;
  else if (args.data !== undefined) {
    try { payload = JSON.parse(args.data); }
    catch (error) { throw new Error(`--data is not valid JSON: ${error.message}`); }
  }
  const request = makeRequestOptions(args, config);
  const result = await requestApi({ url, method: args.method || (payload !== undefined ? 'POST' : 'GET'), api: 'custom', apiKey: config.apiKey, headers: parseHeaderPairs(config.headers), payload, timeout: config.timeout, stream: false, verbose: args.verbose });
  if (args.json || config.format === 'json') process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
  else if (config.format === 'raw') process.stdout.write(`${typeof result.data === 'string' ? result.data : JSON.stringify(result.data, null, 2)}\n`);
  else {
    const text = typeof result.data === 'string' ? result.data : extractText(result.data, 'custom');
    process.stdout.write(`${text || JSON.stringify(result.data, null, 2)}\n`);
  }
}

async function runModels(args, config) {
  ensureApiKey(config);
  const endpoint = new URL(config.endpoint);
  const url = /\/v1\/?$/.test(endpoint.pathname) ? new URL('models', `${endpoint.toString().replace(/\/?$/, '/')}`).toString() : new URL('models', `${endpoint.toString().replace(/\/?$/, '/')}`).toString();
  const result = await requestApi({ url, method: 'GET', api: 'custom', apiKey: config.apiKey, headers: parseHeaderPairs(config.headers), timeout: config.timeout, stream: false });
  if (args.json || config.format === 'json') process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
  else {
    const models = result.data?.data || result.data?.models || [];
    if (!models.length) process.stdout.write(`${JSON.stringify(result.data, null, 2)}\n`);
    else for (const model of models) process.stdout.write(`${model.id || model.name || JSON.stringify(model)}\n`);
  }
}

export function chooseCommand(args, stdinIsTTY) {
  const explicitCommand = COMMANDS.has(args._[0]) ? args._[0] : null;
  if (explicitCommand) return explicitCommand;
  const hasTask = Boolean(args.prompt || args.input || args._.length);
  if (args.yes) return 'agent';
  if (!hasTask) return 'chat';
  return stdinIsTTY ? 'agent' : 'ask';
}

export async function run(argv) {
  const args = parseArgs(argv);
  if (args['no-color'] || process.env.NO_COLOR || !process.stdout.isTTY) colors.disable();
  const command = chooseCommand(args, Boolean(process.stdin.isTTY));
  if (args.help || command === 'help') { printHelp(); return; }
  if (args.version || command === 'version') { process.stdout.write(`rockyai ${VERSION}\n`); return; }
  const savedSettings = await loadSettings();
  const config = configFrom(args, savedSettings);
  if (!Number.isFinite(config.timeout) || config.timeout <= 0) throw new Error('--timeout must be a positive number of milliseconds.');
  if (config.temperature !== undefined && !Number.isFinite(Number(config.temperature))) throw new Error('--temperature must be a number.');
  if (config.maxTokens !== undefined && (!Number.isInteger(Number(config.maxTokens)) || Number(config.maxTokens) < 1)) throw new Error('--max-tokens must be a positive integer.');
  if (!PROVIDER_PRESETS.some((preset) => preset.id === config.provider)) throw new Error('--provider must be openai, openrouter, groq, together, ollama, or custom.');
  if (!['chat-completions', 'responses', 'completions', 'custom'].includes(config.api)) throw new Error('--api must be chat-completions, responses, completions, or custom.');
  if (!['text', 'json', 'raw'].includes(config.format)) throw new Error('--format must be text, json, or raw.');
  if (!Number.isInteger(config.maxTurns) || config.maxTurns < 1 || config.maxTurns > 30) throw new Error('--max-turns must be an integer from 1 to 30.');
  if (args.web) return startWeb({ config, args, headers: parseHeaderPairs(config.headers) });
  if (command === 'agent') {
    const tail = args._[0] === 'agent' ? args._.slice(1) : args._;
    let task = args.prompt || tail.join(' ') || undefined;
    if (args.input) {
      const input = args.input === '-' ? await readStdin() : await readFile(args.input, 'utf8');
      task = task ? `${task}\n\n${input}` : input;
    } else if (!task && !process.stdin.isTTY) {
      const input = await readStdin();
      if (input) task = input;
    }
    return runAgent(args, config, { interactive: !task && Boolean(process.stdin.isTTY), task });
  }
  if (command === 'chat') return runChat(args, config);
  if (command === 'request') return runRequest(args, config);
  if (command === 'models') return runModels(args, config);
  if (command === 'ask') return runOneShot(args, config);
  throw new Error(`Unknown command: ${command}`);
}
