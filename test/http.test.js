import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { requestApi } from '../lib/http.js';

async function withServer(handler, callback) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try { await callback(`http://127.0.0.1:${port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

test('requestApi sends auth and JSON request bodies, parses JSON response', async () => {
  await withServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer secret');
    assert.equal(req.headers['content-type'], 'application/json');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { prompt: 'hello' });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }));
  }, async (url) => {
    const result = await requestApi({ url, apiKey: 'secret', payload: { prompt: 'hello' } });
    assert.equal(result.data.choices[0].message.content, 'hi');
  });
});

test('requestApi surfaces useful HTTP errors', async () => {
  await withServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'invalid key' } }));
  }, async (url) => {
    await assert.rejects(requestApi({ url }), /HTTP 401: invalid key/);
  });
});

test('requestApi parses server-sent events into streamed text and forwards deltas to a UI callback', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"streamed"}}]}\n\ndata: [DONE]\n\n');
  }, async (url) => {
    const deltas = [];
    const result = await requestApi({ url, api: 'chat-completions', stream: true, onStream: (delta) => deltas.push(delta) });
    assert.equal(result.streamedText, 'streamed');
    assert.deepEqual(deltas, ['streamed']);
  });
});
