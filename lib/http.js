import { extractDelta } from './protocol.js';

export async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function authHeaders(apiKey) {
  if (!apiKey) return {};
  return { Authorization: `Bearer ${apiKey}` };
}

function formatHttpError(status, body) {
  let detail = body;
  try {
    const parsed = JSON.parse(body);
    detail = parsed?.error?.message || parsed?.message || JSON.stringify(parsed);
  } catch { /* response body may be plain text */ }
  return `HTTP ${status}${detail ? `: ${String(detail).slice(0, 1200)}` : ''}`;
}

export async function requestApi({ url, method = 'POST', api = 'custom', apiKey, headers = {}, payload, timeout = 120000, stream = false, verbose = false, signal, onStream }) {
  const controller = new AbortController();
  const externalAbort = () => controller.abort(signal?.reason || new Error('Request cancelled.'));
  if (signal?.aborted) externalAbort();
  else signal?.addEventListener('abort', externalAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeout}ms.`)), timeout);
  timer.unref?.();
  const mergedHeaders = { ...authHeaders(apiKey) };
  for (const [name, value] of Object.entries(headers || {})) {
    const existing = Object.keys(mergedHeaders).find((key) => key.toLowerCase() === name.toLowerCase());
    if (existing) delete mergedHeaders[existing];
    mergedHeaders[name] = value;
  }
  const requestHeaders = {
    Accept: stream ? 'text/event-stream, application/json' : 'application/json, text/plain, */*',
    ...mergedHeaders,
  };
  const init = { method, headers: requestHeaders, signal: controller.signal };
  if (payload !== undefined && !['GET', 'HEAD'].includes(method.toUpperCase())) {
    if (!Object.keys(requestHeaders).some((key) => key.toLowerCase() === 'content-type')) requestHeaders['Content-Type'] = 'application/json';
    init.body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  }
  if (verbose) process.stderr.write(`→ ${method.toUpperCase()} ${url}\n`);
  try {
    const response = await fetch(url, init);
    const contentType = response.headers.get('content-type') || '';
    if (!response.ok) {
      const text = await response.text();
      throw new Error(formatHttpError(response.status, text));
    }
    if (stream && response.body && contentType.includes('text/event-stream')) {
      return { data: null, streamedText: await consumeStream(response.body, api, onStream) };
    }
    const text = await response.text();
    if (!text) return { data: {} };
    if (contentType.includes('json') || /^[\s]*[\[{]/.test(text)) {
      try { return { data: JSON.parse(text) }; }
      catch { return { data: text }; }
    }
    return { data: text };
  } catch (error) {
    if (error.name === 'AbortError' || controller.signal.aborted) {
      throw new Error(controller.signal.reason?.message || `Request timed out after ${timeout}ms.`);
    }
    if (error.cause) throw new Error(`${error.message} (${error.cause.message})`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', externalAbort);
  }
}

async function consumeStream(body, api, onStream) {
  const decoder = new TextDecoder();
  let buffer = '';
  let accumulated = '';
  const processFrame = (frame) => {
    const event = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!event) return;
    const delta = extractDelta(event, api);
    if (delta) {
      accumulated += delta;
      if (onStream) onStream(delta);
      else process.stdout.write(delta);
    }
  };
  try {
    for await (const chunk of body) {
      buffer += decoder.decode(chunk, { stream: true });
      let boundary;
      while ((boundary = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const frame = buffer.slice(0, boundary);
        const match = buffer.slice(boundary).match(/^\r?\n\r?\n/);
        buffer = buffer.slice(boundary + match[0].length);
        processFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) processFrame(buffer);
  } catch (error) {
    if (accumulated) process.stderr.write('\n');
    throw error;
  }
  return accumulated;
}
