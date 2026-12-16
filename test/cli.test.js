import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { chooseCommand } from '../lib/cli.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('bare rockyai enters the interactive shell, while explicit tasks can enter one-shot agent mode', () => {
  assert.equal(chooseCommand({ _: [] }, true), 'chat');
  assert.equal(chooseCommand({ _: [] }, false), 'chat');
  assert.equal(chooseCommand({ _: ['agent', 'task'] }, false), 'agent');
  assert.equal(chooseCommand({ _: ['task'] }, true), 'agent');
  assert.equal(chooseCommand({ _: ['ask', 'question'] }, true), 'ask');
  assert.equal(chooseCommand({ _: [], prompt: 'headless question' }, false), 'ask');
});

function execute(args, env, input = '') {
  return new Promise((resolvePromise, reject) => {
    const childEnv = { ...process.env, ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, ['bin/rockyai.js', ...args], { cwd: root, env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test('bare rockyai enters the chat loop even without TTY and sends piped chat input', async () => {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    let body = '';
    for await (const chunk of req) body += chunk;
    assert.equal(JSON.parse(body).messages.at(-1).content, 'hello from console');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'console is ready' } }] }));
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    const { port } = server.address();
    const result = await execute([], {
      ROCKYAI_CONFIG: path.join(os.tmpdir(), `rockyai-chat-test-${process.pid}.json`),
      ROCKYAI_ENDPOINT: `http://127.0.0.1:${port}/v1`, ROCKYAI_API_KEY: 'test-key',
    }, 'hello from console\n');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /console is ready/);
    assert.doesNotMatch(result.stdout, /No prompt provided/);
  } finally {
    await new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  }
});

test('headless ask sends a chat request and prints only the answer with --quiet', async () => {
  const server = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer test-key');
    let body = '';
    for await (const chunk of req) body += chunk;
    const parsed = JSON.parse(body);
    assert.equal(parsed.messages.at(-1).content, 'hello cli');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'hello from model' } }] }));
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  try {
    const { port } = server.address();
    const result = await execute(['--quiet', '--no-stream', 'hello cli'], {
      ROCKYAI_CONFIG: path.join(os.tmpdir(), `rockyai-cli-test-${process.pid}.json`), ROCKYAI_ENDPOINT: `http://127.0.0.1:${port}/v1`, ROCKYAI_API_KEY: 'test-key',
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, 'hello from model\n');
  } finally {
    await new Promise((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  }
});
