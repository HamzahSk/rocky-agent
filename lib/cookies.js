// Pure ESM: chunked session cookies. Cookies are path-scoped to the app
// document (/app) so they are never sent to /api/*, and each chunk stays well
// under the 4 KB per-cookie limit. The payload is projected and trimmed to fit.

export const SESSION_COOKIE_PREFIX = 'rockyai_sc';
export const SESSION_COOKIE_PATH = '/app';
export const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const MAX_CHUNKS = 3;
const CHUNK_CODEPOINTS = 1100; // encoded worst case ≈ 3.3 KB per cookie

const trimText = (value, max) => {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** Compact projection: bounded per item so one huge tool output can't blow the budget. */
export function projectSession(session = {}) {
  const feed = (Array.isArray(session.feed) ? session.feed : []).map((item) => ({
    kind: item?.kind,
    state: item?.state,
    verb: item?.verb,
    text: trimText(item?.text, 2000),
    output: item?.output != null && item?.output !== undefined ? trimText(item.output, 1500) : undefined,
    detail: item?.detail ? trimText(item.detail, 400) : undefined,
    preview: item?.preview ? trimText(item.preview, 600) : undefined,
  }));
  const clipMessages = (list) => (Array.isArray(list) ? list : []).map((message) => {
    const out = { role: message?.role, content: trimText(message?.content, 4000) };
    if (message?.tool_call_id) out.tool_call_id = message.tool_call_id;
    if (message?.name) out.name = message.name;
    if (Array.isArray(message?.tool_calls)) {
      out.tool_calls = message.tool_calls.map((call) => ({
        id: call?.id,
        type: 'function',
        function: {
          name: call?.function?.name,
          arguments: trimText(call?.function?.arguments, 1500),
        },
      }));
    }
    return out;
  });
  const histories = session.histories && typeof session.histories === 'object' ? session.histories : {};
  return {
    v: 2,
    mode: session.mode === 'chat' ? 'chat' : 'agent',
    histories: { agent: clipMessages(histories.agent), chat: clipMessages(histories.chat) },
    feed,
  };
}

function chunksOf(raw, chunkSize) {
  const chars = Array.from(raw);
  const chunks = [];
  for (let index = 0; index < chars.length; index += chunkSize) {
    chunks.push(encodeURIComponent(chars.slice(index, index + chunkSize).join('')));
  }
  return chunks;
}

/**
 * Pack a session into ≤ maxChunks encoded cookie values.
 * Returns [] when even the trimmed session cannot fit (caller should skip
 * cookie persistence — localStorage still holds the full session).
 * An empty session also returns [] so callers clear cookies instead.
 */
export function packSession(session, { maxChunks = MAX_CHUNKS, chunkSize = CHUNK_CODEPOINTS } = {}) {
  const hasContent = (Array.isArray(session?.feed) && session.feed.length > 0)
    || (Array.isArray(session?.histories?.agent) && session.histories.agent.length > 0)
    || (Array.isArray(session?.histories?.chat) && session.histories.chat.length > 0);
  if (!hasContent) return [];

  let candidate = projectSession(session);
  let chunks = chunksOf(JSON.stringify(candidate), chunkSize);
  let guard = 0;
  while (chunks.length > maxChunks && guard < 300) {
    guard += 1;
    if (candidate.feed.length > 4) {
      candidate = { ...candidate, feed: candidate.feed.slice(-Math.max(3, Math.floor(candidate.feed.length / 2))) };
    } else if (candidate.histories.agent.length + candidate.histories.chat.length > 6) {
      const histories = { ...candidate.histories };
      if (histories.agent.length > 3) histories.agent = histories.agent.slice(-Math.max(3, Math.floor(histories.agent.length / 2)));
      else histories.chat = histories.chat.slice(-Math.max(3, Math.floor(histories.chat.length / 2)));
      candidate = { ...candidate, histories };
    } else {
      // Last resort: shrink per-item text further.
      const project = projectSession({ ...session, feed: candidate.feed, histories: candidate.histories });
      candidate = {
        ...project,
        feed: project.feed.map((item) => ({ ...item, text: trimText(item.text, 600), output: item.output != null ? trimText(item.output, 400) : undefined })),
      };
      const next = chunksOf(JSON.stringify(candidate), chunkSize);
      if (next.length >= chunks.length && guard > 250) break;
      chunks = next;
      continue;
    }
    chunks = chunksOf(JSON.stringify(candidate), chunkSize);
  }
  return chunks.length <= maxChunks ? chunks : [];
}

/** Inverse of packSession. Returns null for anything malformed. */
export function unpackSession(chunks) {
  if (!Array.isArray(chunks) || !chunks.length) return null;
  try {
    const raw = chunks.map((chunk) => decodeURIComponent(String(chunk))).join('');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.v !== 2 || typeof parsed !== 'object') return null;
    const histories = parsed.histories && typeof parsed.histories === 'object' ? parsed.histories : {};
    return {
      v: 2,
      mode: parsed.mode === 'chat' ? 'chat' : 'agent',
      histories: {
        agent: Array.isArray(histories.agent) ? histories.agent : [],
        chat: Array.isArray(histories.chat) ? histories.chat : [],
      },
      feed: Array.isArray(parsed.feed) ? parsed.feed : [],
    };
  } catch {
    return null;
  }
}

/** Parse a Cookie request header into a plain object (server-side). */
export function parseCookieHeader(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    if (!name) continue;
    try {
      out[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      out[name] = part.slice(index + 1).trim();
    }
  }
  return out;
}
