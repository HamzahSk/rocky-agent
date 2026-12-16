import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fallbackCalls, handleSlashCommand, runAgentTurn } from '../lib/agent.js';
import { loadSettings } from '../lib/settings.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('completion fallback parses nested and fenced JSON tool requests', () => {
  const raw = fallbackCalls('prefix {"tool":"write_file","arguments":{"path":"x","content":"nested } value"}} suffix');
  assert.equal(raw[0].name, 'write_file');
  assert.deepEqual(raw[0].arguments, { path: 'x', content: 'nested } value' });
  const fenced = fallbackCalls('```json\n{"tool":"read_file","arguments":{"path":"README.md"}}\n```');
  assert.equal(fenced[0].name, 'read_file');
});

test('agent turn reports progress through callbacks without writing over a full-screen UI', async () => {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done in the UI.' } }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const statuses = [];
  const finals = [];
  try {
    const { port } = server.address();
    const answer = await runAgentTurn({
      task: 'Inspect the project', history: [], root, args: {}, rl: null,
      config: { endpoint: `http://127.0.0.1:${port}/v1`, api: 'chat-completions', model: 'test-model', timeout: 5000, maxTurns: 2 },
      onStatus: (status) => statuses.push(status), onFinal: (text) => finals.push(text),
    });
    assert.equal(answer, 'Done in the UI.');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  assert.deepEqual(statuses, ['Reading project and planning']);
  assert.deepEqual(finals, ['Done in the UI.']);
});

test('slash settings selector updates and persists a preference, never the API key', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rockyai-slash-settings-'));
  const previous = process.env.ROCKYAI_CONFIG;
  const file = path.join(directory, 'config.json');
  process.env.ROCKYAI_CONFIG = file;
  const entries = ['2', 'selected-model', ''];
  const rl = { question: (_prompt, callback) => callback(entries.shift()) };
  const config = { endpoint: 'https://api.example/v1', model: 'old-model', api: 'chat-completions', timeout: 120000, maxTurns: 12, apiKey: 'keep-secret-only-in-memory' };
  try {
    await handleSlashCommand('/settings', config, {}, rl, [], root);
    assert.equal(config.model, 'selected-model');
    await handleSlashCommand('/provider ollama', config, {}, rl, [], root);
    assert.equal(config.provider, 'ollama');
    assert.equal(config.endpoint, 'http://localhost:11434/v1');
    assert.equal(config.model, 'llama3.2');
    const saved = await loadSettings();
    assert.equal(saved.model, 'llama3.2');
    assert.equal(saved.provider, 'ollama');
    assert.equal(Object.hasOwn(saved, 'apiKey'), false);
  } finally {
    if (previous === undefined) delete process.env.ROCKYAI_CONFIG;
    else process.env.ROCKYAI_CONFIG = previous;
    await rm(directory, { recursive: true, force: true });
  }
});

test('agent mode performs an approved file-writing tool call then returns a final answer', async () => {
  const project = await mkdtemp(path.join(os.tmpdir(), 'rockyai-agent-'));
  const escapeName = `${path.basename(project)}-outside.txt`;
  let requestCount = 0;
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    assert.ok(request.messages.some((message) => message.role === 'system' && message.content.includes('Project root')));
    requestCount += 1;
    const response = requestCount === 1
      ? { choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-write', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'agent created this\n' }) } },
        { id: 'call-escape', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `../${escapeName}`, content: 'must not escape project' }) } },
      ] } }] }
      : { choices: [{ message: { role: 'assistant', content: 'Created and verified hello.txt.' } }] };
    if (requestCount === 2) assert.ok(request.messages.some((message) => message.role === 'tool' && message.content.includes('Path must stay inside')));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    const result = await new Promise((resolve, reject) => {
      const childEnv = { ...process.env, ROCKYAI_CONFIG: path.join(project, '.rockyai-test-config.json'), ROCKYAI_ENDPOINT: `http://127.0.0.1:${port}/v1`, ROCKYAI_API_KEY: 'test-key' };
      delete childEnv.NODE_TEST_CONTEXT;
      const child = spawn(process.execPath, [path.join(root, 'bin/rockyai.js'), 'agent', '--yes', '--quiet', 'Create hello.txt'], {
        cwd: project,
        env: childEnv,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
      child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(requestCount, 2);
    assert.equal(result.stdout, 'Created and verified hello.txt.\n');
    assert.equal(await readFile(path.join(project, 'hello.txt'), 'utf8'), 'agent created this\n');
    await assert.rejects(readFile(path.join(path.dirname(project), escapeName)));
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(project, { recursive: true, force: true });
  }
});
