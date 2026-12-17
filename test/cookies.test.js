import test from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_COOKIE_PATH, SESSION_COOKIE_PREFIX, packSession, parseCookieHeader, projectSession, unpackSession } from '../lib/cookies.js';

const sampleSession = () => ({
  mode: 'agent',
  histories: {
    agent: [
      { role: 'user', content: 'buat file' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'write_file', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: 'c1', name: 'write_file', content: 'Wrote a.txt.' },
      { role: 'assistant', content: 'Selesai.' },
    ],
    chat: [{ role: 'user', content: 'halo' }, { role: 'assistant', content: 'hai' }],
  },
  feed: [
    { kind: 'user', text: 'buat file' },
    { kind: 'activity', text: '◈ write_file {"path":"a.txt"}', output: 'Wrote a.txt.', state: 'done' },
    { kind: 'assistant', text: 'Selesai.' },
  ],
});

test('packSession/unpackSession round-trips a session', () => {
  const session = sampleSession();
  const chunks = packSession(session);
  assert.ok(chunks.length >= 1);
  assert.ok(chunks.length <= 3, 'stays within the cookie budget');
  for (const chunk of chunks) assert.ok(chunk.length <= 3600, 'each cookie stays under 4 KB');
  const restored = unpackSession(chunks);
  assert.equal(restored.mode, 'agent');
  assert.equal(restored.histories.agent.length, 4);
  assert.equal(restored.histories.chat.length, 2);
  assert.equal(restored.feed.length, 3);
  assert.equal(restored.feed[1].output, 'Wrote a.txt.');
  assert.equal(restored.histories.agent[1].tool_calls[0].function.name, 'write_file');
});

test('packSession trims huge sessions to fit the cookie budget', () => {
  const feed = [];
  for (let index = 0; index < 400; index += 1) {
    feed.push({ kind: 'assistant', text: `pesan ${index} `.repeat(40), output: 'x'.repeat(4000), state: 'done' });
  }
  const chunks = packSession({ mode: 'agent', histories: { agent: [], chat: [] }, feed });
  assert.ok(chunks.length <= 3, `expected ≤3 chunks, got ${chunks.length}`);
  if (chunks.length) {
    const restored = unpackSession(chunks);
    assert.ok(restored.feed.length > 0);
    assert.ok(restored.feed.length < 400, 'oldest entries were dropped');
    assert.ok(restored.feed.at(-1).text.includes('pesan 399'), 'newest entries survive');
  }
});

test('packSession returns no chunks for an empty session and rejects junk', () => {
  assert.deepEqual(packSession({ mode: 'agent', histories: { agent: [], chat: [] }, feed: [] }), []);
  assert.equal(unpackSession([]), null);
  assert.equal(unpackSession(['%7Bnot-json']), null);
  assert.equal(unpackSession([encodeURIComponent('{"v":1}')]), null);
});

test('projectSession bounds per-item sizes', () => {
  const projected = projectSession({
    mode: 'chat',
    histories: { agent: [], chat: [{ role: 'assistant', content: 'y'.repeat(20000) }] },
    feed: [{ kind: 'assistant', text: 'z'.repeat(50000), output: 'o'.repeat(50000) }],
  });
  assert.ok(projected.histories.chat[0].content.length <= 4001);
  assert.ok(projected.feed[0].text.length <= 2001);
  assert.ok(projected.feed[0].output.length <= 1501);
});

test('session cookie constants are app-scoped', () => {
  assert.equal(SESSION_COOKIE_PATH, '/app');
  assert.equal(SESSION_COOKIE_PREFIX, 'rockyai_sc');
  const parsed = parseCookieHeader('rockyai_sc0=abc%20def; other=1; broken');
  assert.equal(parsed.rockyai_sc0, 'abc def');
  assert.equal(parsed.other, '1');
  assert.equal(parsed.broken, undefined);
});
