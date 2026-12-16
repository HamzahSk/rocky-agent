import test from 'node:test';
import assert from 'node:assert/strict';
import { extractDelta, extractText, makePayload, resolveEndpoint } from '../lib/protocol.js';

test('resolveEndpoint builds standard endpoint routes', () => {
  assert.equal(resolveEndpoint('https://api.example/v1', 'chat-completions'), 'https://api.example/v1/chat/completions');
  assert.equal(resolveEndpoint('https://api.example/v1/', 'completions'), 'https://api.example/v1/completions');
  assert.equal(resolveEndpoint('https://api.example/v1', 'responses'), 'https://api.example/v1/responses');
  assert.equal(resolveEndpoint('https://api.example/custom/path', 'custom'), 'https://api.example/custom/path');
  assert.equal(resolveEndpoint('https://api.example/v1/chat/completions', 'chat-completions'), 'https://api.example/v1/chat/completions');
});

test('makePayload supports chat, completions, responses, custom and provider fields', () => {
  const chat = makePayload({ api: 'chat-completions', model: 'm', prompt: 'hello', system: 'be concise', body: { top_p: 0.8 }, stream: true });
  assert.deepEqual(chat.messages, [{ role: 'system', content: 'be concise' }, { role: 'user', content: 'hello' }]);
  assert.equal(chat.top_p, 0.8);
  assert.equal(chat.stream, true);
  const completion = makePayload({ api: 'completions', model: 'm', prompt: 'hello', system: 'system' });
  assert.equal(completion.prompt, 'system\n\nhello');
  const response = makePayload({ api: 'responses', model: 'm', prompt: 'hello', system: 'rules', maxTokens: '80' });
  assert.equal(response.input, 'hello');
  assert.equal(response.instructions, 'rules');
  assert.equal(response.max_output_tokens, 80);
  const custom = makePayload({ api: 'custom', model: 'm', prompt: 'hello', body: { input: 'custom' } });
  assert.deepEqual(custom, { input: 'custom', prompt: 'hello' });
  const responseTools = makePayload({ api: 'responses', model: 'm', messages: [
    { role: 'user', content: 'make a file' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: '{"path":"x","content":"y"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'Wrote x.' },
  ], body: { tools: [{ type: 'function', function: { name: 'write_file', parameters: { type: 'object' } } }] } });
  assert.deepEqual(responseTools.tools, [{ type: 'function', name: 'write_file', parameters: { type: 'object' } }]);
  assert.deepEqual(responseTools.input.slice(1), [
    { type: 'function_call', call_id: 'c1', name: 'write_file', arguments: '{"path":"x","content":"y"}' },
    { type: 'function_call_output', call_id: 'c1', output: 'Wrote x.' },
  ]);
});

test('extractText recognizes common response schemas', () => {
  assert.equal(extractText({ choices: [{ message: { content: 'chat' } }] }), 'chat');
  assert.equal(extractText({ choices: [{ text: 'completion' }] }), 'completion');
  assert.equal(extractText({ output_text: 'response' }, 'responses'), 'response');
  assert.equal(extractText({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }] }, 'responses'), 'hello');
  assert.equal(extractText({ content: [{ text: 'vision' }] }), 'vision');
});

test('extractDelta recognizes Chat Completions and Responses SSE payloads', () => {
  assert.equal(extractDelta('{"choices":[{"delta":{"content":"hi"}}]}'), 'hi');
  assert.equal(extractDelta('{"type":"response.output_text.delta","delta":"there"}', 'responses'), 'there');
  assert.equal(extractDelta('[DONE]'), '');
});
