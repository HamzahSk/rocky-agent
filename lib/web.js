import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { requestApi } from './http.js';
import { extractText, makePayload, resolveEndpoint } from './protocol.js';

// A single local process owns the conversation; all browser tabs observe the same state.
export async function startWeb({ config, args = {}, headers = {}, port = args.port ?? 3000, host = '127.0.0.1' }) {
  port = Number(port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('--port must be an integer between 0 and 65535.');
  const html = await readFile(new URL('./web/index.html', import.meta.url));
  const messages = [];
  const clients = new Set();
  let busy = false;
  let controller;
  const state = () => ({ messages, busy, model: config.model, provider: config.provider, api: config.api });
  const broadcast = () => { const data = `data: ${JSON.stringify(state())}\n\n`; for (const res of clients) res.write(data); };
  const server = http.createServer(async (req, res) => {
    const authority = req.headers.host || '';
    // Reject DNS rebinding and cross-origin requests, including form posts.
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(authority) || (req.headers.origin && req.headers.origin !== `http://${authority}`)) {
      res.writeHead(403).end('Forbidden'); return;
    }
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    if (req.method === 'GET' && req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(html); return; }
    if (req.method === 'GET' && req.url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      clients.add(res); res.write(`data: ${JSON.stringify(state())}\n\n`); req.on('close', () => clients.delete(res)); return;
    }
    if (req.method === 'POST' && ['/api/chat', '/api/clear', '/api/cancel'].includes(req.url)) {
      if (req.headers['content-type'] !== 'application/json') { res.writeHead(415).end(); return; }
      if (req.url === '/api/cancel') { controller?.abort(new Error('Cancelled by user.')); res.writeHead(204).end(); return; }
      if (busy) { res.writeHead(409).end('A request is already in progress.'); return; }
      if (req.url === '/api/clear') { messages.length = 0; broadcast(); res.writeHead(204).end(); return; }
      let body = '';
      try {
        for await (const chunk of req) { body += chunk; if (body.length > 100000) throw new Error('Message too large'); }
        const { prompt } = JSON.parse(body);
        if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 50000) throw new Error('Invalid message');
        if (config.api === 'custom') throw new Error('Plain chat requires a supported API style.');
        if (!config.apiKey && /(^|\.)openai\.com$/i.test(new URL(config.endpoint).hostname)) throw new Error('API key required. Set ROCKYAI_API_KEY or use --api-key.');
        busy = true;
        const history = messages.filter(m => !m.failed && (m.role === 'user' || m.role === 'assistant')).map(({ role, content }) => ({ role, content }));
        messages.push({ role: 'user', content: prompt.trim() }); broadcast();
        res.writeHead(202).end();
        controller = new AbortController();
        try {
          const payload = makePayload({ api: config.api, model: config.model, messages: [...(args.system ? [{ role: 'system', content: args.system }] : []), ...history, { role: 'user', content: prompt.trim() }], prompt: prompt.trim(), system: args.system, temperature: config.temperature, maxTokens: config.maxTokens, stream: false });
          const result = await requestApi({ url: resolveEndpoint(config.endpoint, config.api), api: config.api, apiKey: config.apiKey, headers, payload, timeout: config.timeout, signal: controller.signal });
          messages.push({ role: 'assistant', content: extractText(result.data, config.api) });
        } catch (error) { messages.at(-1).failed = true; messages.push({ role: 'system', content: `Request failed: ${error.message}` }); }
        finally { busy = false; controller = null; broadcast(); }
      } catch (error) { if (!res.headersSent) res.writeHead(400).end(error.message); }
      return;
    }
    res.writeHead(404).end('Not found');
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  const address = server.address();
  console.log(`RockyAI web: http://localhost:${address.port} (Ctrl+C to stop)`);
  server.on('close', () => { controller?.abort(); for (const client of clients) client.end(); });
  return server;
}
