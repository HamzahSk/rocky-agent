import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startWeb } from '../lib/web.js';

test('web chat shares state, uses configured provider and rejects cross-origin requests', async () => {
  const upstream = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    assert.equal(JSON.parse(body).model, 'demo');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'Hello from model' } }] }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const server = await startWeb({ port: 0, config: { endpoint: `http://127.0.0.1:${upstream.address().port}/v1`, model: 'demo', provider: 'custom', api: 'chat-completions', timeout: 3000 } });
  const url = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  try {
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(`${url}/api/clear`, { method: 'POST', headers: { origin: 'http://evil.test', 'content-type': 'application/json' }, body: '{}' })).status, 403);
    const events = await fetch(`${url}/api/events`, { signal: controller.signal });
    const reader = events.body.getReader();
    const initial = await reader.read(); assert.match(new TextDecoder().decode(initial.value), /"messages":\[\]/);
    const response = await fetch(`${url}/api/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ prompt: 'Hi' }) });
    assert.equal(response.status, 202);
    let text = '';
    while (!text.includes('Hello from model')) { const chunk = await reader.read(); text += new TextDecoder().decode(chunk.value); }
    assert.match(text, /"content":"Hi"/); assert.match(text, /Hello from model/);
    assert.equal((await fetch(`${url}/api/clear`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 204);
  } finally { controller.abort(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); upstream.closeAllConnections(); await new Promise(resolve => upstream.close(resolve)); }
});
