import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStreamData, createStreamAccumulator, mergeToolCalls } from '../lib/stream.js';
import { normalizeCalls } from '../lib/agent-core.js';

test('mergeToolCalls accumulates fragments by index', () => {
  const acc = [];
  mergeToolCalls(acc, [{ index: 0, id: 'call-1', name: 'write_file', arguments: '{"path":' }]);
  mergeToolCalls(acc, [{ index: 0, arguments: '"a.txt"}' }]);
  mergeToolCalls(acc, [{ index: 1, name: 'read_file', arguments: '{}' }]);
  assert.equal(acc.length, 2);
  assert.equal(acc[0].id, 'call-1');
  assert.equal(acc[0].name, 'write_file');
  assert.equal(acc[0].arguments, '{"path":"a.txt"}');
  assert.equal(acc[1].name, 'read_file');
});

test('buildStreamData produces chat-completions payloads the agent can consume', () => {
  const data = buildStreamData('chat-completions', {
    text: 'hi',
    toolCalls: [{ index: 0, id: 'c1', name: 'write_file', arguments: '{"path":"x"}' }],
  });
  const { message, calls } = normalizeCalls('chat-completions', data);
  assert.equal(message.content, 'hi');
  assert.equal(calls[0].name, 'write_file');
  assert.equal(calls[0].id, 'c1');

  const textOnly = buildStreamData('chat-completions', { text: 'done' });
  assert.equal(textOnly.choices[0].message.content, 'done');
  assert.equal(textOnly.choices[0].message.tool_calls, undefined);
});

test('buildStreamData supports responses and completions shapes', () => {
  const responses = buildStreamData('responses', {
    text: 'ok',
    toolCalls: [{ index: 0, id: 'r1', name: 'list_files', arguments: '{}' }],
  });
  const normalized = normalizeCalls('responses', responses);
  assert.equal(normalized.message.content, 'ok');
  assert.equal(normalized.calls[0].name, 'list_files');

  const completions = buildStreamData('completions', { text: '{"tool":"read_file","arguments":{"path":"a"}}' });
  const legacy = normalizeCalls('completions', completions);
  assert.equal(legacy.calls[0].name, 'read_file');
});

test('buildStreamData prefers an authoritative completed payload', () => {
  const completed = { choices: [{ message: { content: 'from completed' } }] };
  const data = buildStreamData('chat-completions', { text: 'stale', toolCalls: [], completed });
  assert.equal(data, completed);
});

test('createStreamAccumulator pushes deltas into state', () => {
  const acc = createStreamAccumulator('chat-completions');
  assert.equal(acc.push({ delta: 'Hel' }).kind, 'text');
  assert.equal(acc.push({ reasoning: 'hmm' }).kind, 'reasoning');
  acc.push({ tool_calls: [{ index: 0, id: 'c1', name: 'read_file', arguments: '{"path"' }] });
  acc.push({ tool_calls: [{ index: 0, arguments: ':"a"}' }] });
  assert.equal(acc.state.text, 'Hel');
  assert.equal(acc.state.reasoning, 'hmm');
  assert.equal(acc.state.toolCalls[0].arguments, '{"path":"a"}');
  assert.equal(acc.push({}), null);
  const data = acc.data();
  assert.equal(data.choices[0].message.content, 'Hel');
  assert.equal(data.choices[0].message.tool_calls[0].function.name, 'read_file');
});
