// Node-only helpers shared by the Vercel functions in /api.
const ALLOWED_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool']);

export async function readBody(req, { limit = 3 * 1024 * 1024 } = {}) {
  // Vercel parses JSON bodies into req.body before invoking the function;
  // local development (dev.js) passes the raw stream instead.
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === 'object') return req.body;
    const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body);
    return text.trim() ? JSON.parse(text) : {};
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('Payload too large (3 MB limit).');
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text.trim() ? JSON.parse(text) : {};
}

export function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(payload));
}

export function statusFromUpstream(message, fallback = 502) {
  const match = /^HTTP (\d{3})/.exec(String(message || ''));
  if (!match) return fallback;
  const status = Number(match[1]);
  return status >= 400 && status <= 599 ? status : fallback;
}

/** Keep only the message fields a model provider expects, with sane sizes. */
export function sanitizeMessages(messages) {
  if (!Array.isArray(messages) || !messages.length) throw new Error('messages must be a non-empty array.');
  if (messages.length > 400) throw new Error('Too many messages (400 max).');
  const clean = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const role = String(message.role || '');
    if (!ALLOWED_ROLES.has(role)) continue;
    const item = { role };
    if (typeof message.content === 'string') item.content = message.content;
    else if (message.content === null) item.content = null;
    else if (role === 'assistant') item.content = null;
    else item.content = '';
    if (typeof message.tool_call_id === 'string') item.tool_call_id = message.tool_call_id.slice(0, 200);
    if (typeof message.name === 'string') item.name = message.name.slice(0, 200);
    if (Array.isArray(message.tool_calls)) {
      item.tool_calls = message.tool_calls.slice(0, 24).map((call, index) => ({
        id: String(call?.id || `call-${index}`).slice(0, 200),
        type: 'function',
        function: {
          name: String(call?.function?.name || '').slice(0, 200),
          arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call?.function?.arguments ?? {}),
        },
      }));
    }
    clean.push(item);
  }
  if (!clean.length) throw new Error('No valid messages.');
  return clean;
}

export function sanitizeHeaders(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const headers = {};
  let count = 0;
  for (const [name, value] of Object.entries(input)) {
    if (count >= 20) break;
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) continue;
    if (value === undefined || value === null) continue;
    const text = String(value);
    if (!text || text.length > 1000 || /[\r\n]/.test(text)) continue;
    headers[name] = text;
    count += 1;
  }
  return headers;
}

export function finiteNumber(value, { min, max, integer = false } = {}) {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  if (integer && !Number.isInteger(number)) return undefined;
  if (number < min || number > max) return undefined;
  return number;
}
