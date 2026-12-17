import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import chatHandler from '../api/chat.js';
import modelsHandler from '../api/models.js';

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
