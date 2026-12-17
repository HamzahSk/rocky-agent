import { requestApi } from '../lib/http.js';
import { extractStreamEvent, makePayload, resolveEndpoint } from '../lib/protocol.js';
import { finiteNumber, readBody, sanitizeHeaders, sanitizeMessages, sendJson, statusFromUpstream } from '../lib/server.js';

const API_STYLES = new Set(['chat-completions', 'responses', 'completions']);

/**
 * Stateless model proxy for the browser app.
 * Body: { settings, messages, tools?, stream? }
 * - non-stream: 200 { data: <provider json> }
 * - stream:      text/event-stream of structured frames, ends with `data: [DONE]`:
 *                {"delta":"…"}            assistant text (real-time)
 *                {"reasoning":"…"}        model thinking (real-time)
 *                {"tool_calls":[{…}]}     tool-call fragments to merge by index
 *                {"completed":{…}}        authoritative provider payload
 * The API key (browser-provided or env fallback) is used only to forward this
 * single request; nothing is logged or persisted between invocations.
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: `Invalid JSON body: ${error.message}` });
  }

  const settings = body.settings && typeof body.settings === 'object' ? body.settings : {};
  const expectedToken = process.env.ROCKYAI_WEB_TOKEN;
  if (expectedToken && String(settings.token || '') !== expectedToken) {
    return sendJson(res, 401, { error: 'Access token mismatch. Set the same token in web settings.' });
  }

  const api = API_STYLES.has(settings.api) ? settings.api : 'chat-completions';
  const endpoint = String(settings.endpoint || process.env.ROCKYAI_ENDPOINT || 'https://api.openai.com/v1').trim();
  let origin;
  try {
    origin = new URL(endpoint);
  } catch {
    return sendJson(res, 400, { error: 'Endpoint must be a valid http(s) URL.' });
  }
  if (!['http:', 'https:'].includes(origin.protocol)) return sendJson(res, 400, { error: 'Endpoint must use http or https.' });

  const model = String(settings.model || '').trim();
  if (!model) return sendJson(res, 400, { error: 'Model is required. Open Settings and pick a model.' });

  const apiKey = String(settings.apiKey || '') || process.env.ROCKYAI_API_KEY || process.env.OPENAI_API_KEY || '';
  if (!apiKey && /(^|\.)openai\.com$/i.test(origin.hostname)) {
    return sendJson(res, 401, { error: 'API key required. Open Settings and add your OpenAI key (stored only in your browser).' });
  }

  let messages;
  try {
    messages = sanitizeMessages(body.messages);
  } catch (error) {
    return sendJson(res, 400, { error: error.message });
  }
  if (JSON.stringify(messages).length > 2_500_000) {
    return sendJson(res, 413, { error: 'Conversation is too large for one request. Start a new session.' });
  }

  const tools = Array.isArray(body.tools) && body.tools.length ? body.tools.slice(0, 24) : undefined;
  const temperature = finiteNumber(settings.temperature, { min: 0, max: 2 });
  const maxTokens = finiteNumber(settings.maxTokens, { min: 1, max: 100000, integer: true });
  const timeout = finiteNumber(settings.timeout, { min: 1000, max: 300000, integer: true }) ?? 60000;
  const headers = sanitizeHeaders(settings.headers);
  const wantsStream = body.stream === true;

  let payload;
  if (api === 'responses') {
    const systemParts = messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => m.content);
    const rest = messages.filter((m) => m.role !== 'system' && m.role !== 'developer');
    payload = makePayload({
      api,
      model,
      messages: rest,
      system: systemParts.join('\n\n') || undefined,
      temperature,
      maxTokens,
      body: tools ? { tools } : {},
      stream: wantsStream,
    });
  } else {
    payload = makePayload({ api, model, messages, temperature, maxTokens, body: tools ? { tools } : {}, stream: wantsStream });
    if (api === 'completions' && typeof payload.prompt === 'string' && !/\bassistant:\s*$/m.test(payload.prompt)) {
      payload.prompt += '\nassistant:';
    }
  }

  const url = resolveEndpoint(endpoint, api);

  if (!wantsStream) {
    try {
      const result = await requestApi({ url, api, apiKey, headers, payload, timeout, stream: false });
      return sendJson(res, 200, { data: result.data });
    } catch (error) {
      return sendJson(res, statusFromUpstream(error.message), { error: error.message });
    }
  }

  // Streaming response: pipe provider deltas straight to the browser.
  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const controller = new AbortController();
  const abort = () => { if (!res.writableEnded) controller.abort(new Error('Client disconnected.')); };
  res.on?.('close', abort);

  const write = (frame) => {
    if (res.writableEnded) return;
    try { res.write(`data: ${JSON.stringify(frame)}\n\n`); } catch { /* client gone */ }
  };

  try {
    let forwarded = false;
    const emit = (frame) => { forwarded = true; write(frame); };
    const result = await requestApi({
      url,
      api,
      apiKey,
      headers,
      payload,
      timeout,
      stream: true,
      signal: controller.signal,
      onEvent: (raw) => {
        const event = extractStreamEvent(raw, api);
        if (event.text) emit({ delta: event.text });
        if (event.reasoning) emit({ reasoning: event.reasoning });
        if (event.tool_calls?.length) emit({ tool_calls: event.tool_calls });
        if (event.completed) emit({ completed: event.completed });
      },
    });
    if (!forwarded && result.data !== null && result.data !== undefined) {
      // Provider ignored the stream flag and returned JSON — hand it over whole.
      write({ completed: typeof result.data === 'string' ? { choices: [{ message: { content: result.data } }] } : result.data });
    }
    if (!res.writableEnded) {
      try { res.write('data: [DONE]\n\n'); } catch { /* client gone */ }
    }
  } catch (error) {
    write({ error: error.message });
  } finally {
    res.end();
  }
}
