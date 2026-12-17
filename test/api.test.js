import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import chatHandler from '../api/chat.js';
import modelsHandler from '../api/models.js';
import sessionHandler from '../api/session.js';
import githubHandler from '../api/github.js';

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    writableEnded: false,
    headersSent: false,
    _events: {},
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = String(value); },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
    write(chunk) {
      if (this.writableEnded) return false;
      this.chunks.push(String(chunk));
      this.headersSent = true;
      return true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) this.chunks.push(String(chunk));
      this.writableEnded = true;
      this.headersSent = true;
    },
    on(event, handler) { this._events[event] = handler; return this; },
    flushHeaders() { this.headersSent = true; },
    get text() { return this.chunks.join(''); },
  };
}

function jsonReq(body, { method = 'POST', headers = {} } = {}) {
  return { method, headers: { 'content-type': 'application/json', ...headers }, body };
}

async function withUpstream(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await callback(`http://127.0.0.1:${port}/v1`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
  }
}

const settingsFor = (endpoint, extra = {}) => ({ provider: 'custom', endpoint, model: 'demo', api: 'chat-completions', ...extra });

test('chat proxies non-stream requests and forwards the API key', async () => {
  await withUpstream((req, res) => {
    assert.equal(req.url, '/v1/chat/completions');
    assert.equal(req.headers.authorization, 'Bearer sk-test');
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.model, 'demo');
      assert.ok(body.stream === undefined || body.stream === false);
      assert.deepEqual(body.messages.at(-1), { role: 'user', content: 'halo' });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Halo juga' } }] }));
    });
  }, async (endpoint) => {
    const res = makeRes();
    await chatHandler(jsonReq({ settings: settingsFor(endpoint, { apiKey: 'sk-test' }), messages: [{ role: 'user', content: 'halo' }] }), res);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.text);
    assert.equal(payload.data.choices[0].message.content, 'Halo juga');
  });
});

test('chat falls back to ROCKYAI_API_KEY from the environment', async () => {
  process.env.ROCKYAI_API_KEY = 'env-secret';
  try {
    await withUpstream((req, res) => {
      assert.equal(req.headers.authorization, 'Bearer env-secret');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    }, async (endpoint) => {
      const res = makeRes();
      await chatHandler(jsonReq({ settings: settingsFor(endpoint), messages: [{ role: 'user', content: 'hi' }] }), res);
      assert.equal(res.statusCode, 200);
      assert.match(res.text, /"ok"/);
    });
  } finally {
    delete process.env.ROCKYAI_API_KEY;
  }
});

test('chat rejects OpenAI endpoints without any API key', async () => {
  const res = makeRes();
  await chatHandler(jsonReq({
    settings: { endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api: 'chat-completions' },
    messages: [{ role: 'user', content: 'hi' }],
  }), res);
  assert.equal(res.statusCode, 401);
  assert.match(JSON.parse(res.text).error, /API key/i);
});

test('chat validates method and body', async () => {
  const methodRes = makeRes();
  await chatHandler({ method: 'GET', headers: {} }, methodRes);
  assert.equal(methodRes.statusCode, 405);

  const badJson = makeRes();
  await chatHandler({ method: 'POST', headers: {}, body: undefined, stream: Readable.from(['{not json']) }, badJson);
  assert.equal(badJson.statusCode, 400);

  const noMessages = makeRes();
  await chatHandler(jsonReq({ settings: { endpoint: 'http://127.0.0.1:1/v1', model: 'm' }, messages: [] }), noMessages);
  assert.equal(noMessages.statusCode, 400);

  const badToken = makeRes();
  process.env.ROCKYAI_WEB_TOKEN = 'expected';
  try {
    await chatHandler(jsonReq({ settings: { endpoint: 'http://127.0.0.1:1/v1', model: 'm', token: 'wrong' }, messages: [{ role: 'user', content: 'x' }] }), badToken);
    assert.equal(badToken.statusCode, 401);
    const goodToken = makeRes();
    await chatHandler(jsonReq({ settings: { endpoint: 'http://127.0.0.1:1/v1', model: 'm', token: 'expected' }, messages: [{ role: 'user', content: 'x' }] }), goodToken);
    assert.notEqual(goodToken.statusCode, 401); // fails later on the unreachable upstream, not the gate
  } finally {
    delete process.env.ROCKYAI_WEB_TOKEN;
  }
});

test('chat streams provider deltas as SSE frames', async () => {
  await withUpstream((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      assert.equal(body.stream, true, 'streaming request must ask the provider to stream');
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"Hel"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    });
  }, async (endpoint) => {
    const res = makeRes();
    await chatHandler(jsonReq({ settings: settingsFor(endpoint, { apiKey: 'k' }), messages: [{ role: 'user', content: 'hi' }], stream: true }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers['content-type'], 'text/event-stream; charset=utf-8');
    assert.match(res.text, /data: \{"delta":"Hel"\}/);
    assert.match(res.text, /data: \{"delta":"lo"\}/);
    assert.match(res.text, /data: \[DONE\]/);
  });
});

test('chat forwards upstream HTTP status and message on failure', async () => {
  await withUpstream((req, res) => {
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'rate limited' } }));
  }, async (endpoint) => {
    const res = makeRes();
    await chatHandler(jsonReq({ settings: settingsFor(endpoint, { apiKey: 'k' }), messages: [{ role: 'user', content: 'hi' }] }), res);
    assert.equal(res.statusCode, 429);
    assert.match(JSON.parse(res.text).error, /rate limited/);
  });
});

test('completions prompts get an assistant cue and Responses extracts instructions', async () => {
  const seen = [];
  await withUpstream((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({ path: req.url, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(req.url.includes('responses')
        ? { output_text: 'ok' }
        : { choices: [{ text: 'ok' }] }));
    });
  }, async (endpoint) => {
    const completionRes = makeRes();
    await chatHandler(jsonReq({
      settings: settingsFor(endpoint, { apiKey: 'k', api: 'completions' }),
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
    }), completionRes);
    assert.equal(completionRes.statusCode, 200);
    assert.match(seen[0].body.prompt, /assistant:\s*$/);

    const responsesRes = makeRes();
    await chatHandler(jsonReq({
      settings: settingsFor(endpoint, { apiKey: 'k', api: 'responses' }),
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
    }), responsesRes);
    assert.equal(responsesRes.statusCode, 200);
    assert.equal(seen[1].path, '/v1/responses');
    assert.equal(seen[1].body.instructions, 'be brief');
    assert.deepEqual(seen[1].body.input, [{ role: 'user', content: 'hi' }]);
  });
});

test('models lists endpoint models for the settings panel', async () => {
  await withUpstream((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.method, 'GET');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'demo' }, { id: 'demo-2' }] }));
  }, async (endpoint) => {
    const res = makeRes();
    await modelsHandler(jsonReq({ settings: settingsFor(endpoint, { apiKey: 'k' }) }), res);
    assert.equal(res.statusCode, 200);
    const payload = JSON.parse(res.text);
    assert.deepEqual(payload.data.data.map((item) => item.id), ['demo', 'demo-2']);
  });
});

test('session issues an httpOnly cookie and keeps a valid existing one', async () => {
  const fresh = makeRes();
  await sessionHandler({ method: 'GET', headers: {} }, fresh);
  assert.equal(fresh.statusCode, 200);
  const setCookie = fresh.headers['set-cookie'];
  assert.match(setCookie, /^rockyai_sid=[A-Za-z0-9]{8,64}; Path=\/; Max-Age=\d+; SameSite=Lax; HttpOnly$/);
  const sid = /rockyai_sid=([^;]+)/.exec(setCookie)[1];
  assert.deepEqual(JSON.parse(fresh.text), { ok: true, sid });

  const repeat = makeRes();
  await sessionHandler({ method: 'GET', headers: { cookie: `rockyai_sid=${sid}` } }, repeat);
  assert.equal(repeat.headers['set-cookie'], undefined);
  assert.equal(JSON.parse(repeat.text).sid, sid);

  const bogus = makeRes();
  await sessionHandler({ method: 'GET', headers: { cookie: 'rockyai_sid=../evil' } }, bogus);
  assert.ok(bogus.headers['set-cookie'], 'unsafe sid values are replaced');

  const wrongMethod = makeRes();
  await sessionHandler({ method: 'DELETE', headers: {} }, wrongMethod);
  assert.equal(wrongMethod.statusCode, 405);
});

test('github proxy lists trees, reads files and searches with token auth', async () => {
  const seen = [];
  const upstream = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    seen.push({ path: url.pathname + url.search, auth: req.headers.authorization, accept: req.headers.accept });
    const send = (status, body) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/repos/acme/site/git/trees/main') {
      send(200, { truncated: false, tree: [{ path: 'src', type: 'tree' }, { path: 'src/app.js', type: 'blob', size: 10 }, { path: 'README.md', type: 'blob', size: 5 }] });
    } else if (url.pathname === '/repos/acme/site/contents/README.md') {
      send(200, { path: 'README.md', content: Buffer.from('# Halo\nIsi repo.\n').toString('base64'), size: 15, sha: 'abc' });
    } else if (url.pathname === '/search/code') {
      send(200, { total_count: 1, items: [{ path: 'src/app.js', repository: { full_name: 'acme/site' }, sha: 's1' }] });
    } else {
      send(404, { message: 'Not Found' });
    }
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${upstream.address().port}`;
  process.env.GITHUB_API_BASE = base;
  process.env.GITHUB_TOKEN = 'env-gh-token';
  try {
    const treeRes = makeRes();
    await githubHandler(jsonReq({ action: 'tree', repo: 'acme/site', ref: 'main', settings: {} }), treeRes);
    assert.equal(treeRes.statusCode, 200);
    const tree = JSON.parse(treeRes.text).data;
    assert.deepEqual(tree.entries.map((entry) => entry.path), ['src', 'src/app.js', 'README.md']);
    assert.deepEqual(tree.entries.map((entry) => entry.type), ['tree', 'blob', 'blob']);
    assert.equal(seen.at(-1).auth, 'Bearer env-gh-token');

    const fileRes = makeRes();
    await githubHandler(jsonReq({ action: 'file', repo: 'acme/site', path: 'README.md', ref: 'main', settings: { token: 'browser-token' } }), fileRes);
    const file = JSON.parse(fileRes.text).data;
    assert.match(file.content, /# Halo/);
    assert.equal(seen.at(-1).auth, 'Bearer browser-token');

    const searchRes = makeRes();
    await githubHandler(jsonReq({ action: 'search', repo: 'acme/site', query: 'render', settings: {} }), searchRes);
    assert.equal(JSON.parse(searchRes.text).data.items[0].path, 'src/app.js');
    assert.match(decodeURIComponent(seen.at(-1).path), /q=render repo%3Aacme%2Fsite|render repo:acme\/site/);

    const missing = makeRes();
    await githubHandler(jsonReq({ action: 'file', repo: 'acme/site', path: 'nope.txt', settings: {} }), missing);
    assert.equal(missing.statusCode, 404);
    assert.match(JSON.parse(missing.text).error, /Not Found/);

    const badRepo = makeRes();
    await githubHandler(jsonReq({ action: 'tree', repo: 'not-a-repo', settings: {} }), badRepo);
    assert.equal(badRepo.statusCode, 400);
  } finally {
    delete process.env.GITHUB_API_BASE;
    delete process.env.GITHUB_TOKEN;
    await new Promise((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});

test('github search without any token is rejected before hitting the API', async () => {
  const res = makeRes();
  await githubHandler(jsonReq({ action: 'search', repo: 'acme/site', query: 'x', settings: {} }), res);
  assert.equal(res.statusCode, 401);
  assert.match(JSON.parse(res.text).error, /GitHub account/i);
});

test('chat streaming forwards tool-call fragments and falls back to completed JSON', async () => {
  const sse = (frame) => `data: ${JSON.stringify(frame)}\n\n`;
  const parseFrames = (text) => text
    .split('\n\n')
    .filter((part) => part.startsWith('data: ') && !part.includes('[DONE]'))
    .map((part) => JSON.parse(part.slice(6)));

  // Provider streams tool_call fragments as SSE.
  await withUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c9', function: { name: 'write_file', arguments: '{"path"' } }] } }] }));
    res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ':"a.txt"}' } }] } }] }));
    res.write('data: [DONE]\n\n');
    res.end();
  }, async (endpoint) => {
    const res = makeRes();
    await chatHandler(jsonReq({
      settings: settingsFor(endpoint, { apiKey: 'k' }),
      messages: [{ role: 'user', content: 'write' }],
      tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }],
      stream: true,
    }), res);
    assert.equal(res.statusCode, 200);
    const frames = parseFrames(res.text);
    const toolFrames = frames.filter((frame) => frame.tool_calls);
    assert.equal(toolFrames.length, 2, 'both tool_call fragments are forwarded');
    assert.equal(toolFrames[0].tool_calls[0].id, 'c9');
    assert.equal(toolFrames[0].tool_calls[0].name, 'write_file');
    assert.equal(toolFrames[0].tool_calls[0].arguments, '{"path"');
    assert.equal(toolFrames[1].tool_calls[0].arguments, ':"a.txt"}');
    assert.match(res.text, /data: \[DONE\]/);
    assert.ok(!frames.some((frame) => frame.completed), 'streamed providers do not need the fallback');
  });

  // Provider ignores stream+tools and returns plain JSON → completed frame.
  await withUpstream((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }] } }] }));
  }, async (endpoint) => {
    const res = makeRes();
    await chatHandler(jsonReq({
      settings: settingsFor(endpoint, { apiKey: 'k' }),
      messages: [{ role: 'user', content: 'read' }],
      tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
      stream: true,
    }), res);
    assert.match(res.text, /"completed":\{"choices"/);
    assert.match(res.text, /data: \[DONE\]/);
  });
});
