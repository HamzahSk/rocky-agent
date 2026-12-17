import test from 'node:test';
import assert from 'node:assert/strict';
import {
  APPROVAL_TOOLS,
  assistantMessage,
  byteLength,
  executeWorkspaceTool,
  fallbackCalls,
  normalizeCalls,
  normalizePath,
  runAgentLoop,
  toolDefinitions,
  workspaceBytes,
} from '../lib/agent-core.js';
import { makePayload } from '../lib/protocol.js';

test('normalizePath cleans paths and blocks escapes', () => {
  assert.equal(normalizePath('./src//app.js'), 'src/app.js');
  assert.equal(normalizePath('src\\app.js'), 'src/app.js');
  assert.throws(() => normalizePath('../secrets'), /inside the workspace/);
  assert.throws(() => normalizePath('  '), /non-empty/);
  assert.throws(() => normalizePath(''), /non-empty/);
  assert.throws(() => normalizePath('a/../../b'), /inside the workspace/);
});

test('workspace tools list, read, search, write and edit files', () => {
  const workspace = { 'README.md': '# Title\nhello world\n', 'src/app.js': 'const x = 1;\nconsole.log(x);\n' };
  assert.match(executeWorkspaceTool(workspace, 'list_files', {}), /README\.md/);
  assert.match(executeWorkspaceTool(workspace, 'list_files', { path: 'src' }), /src\/app\.js/);
  assert.match(executeWorkspaceTool(workspace, 'read_file', { path: 'README.md', start_line: 2 }), /2: hello world/);
  assert.match(executeWorkspaceTool(workspace, 'search_text', { query: 'CONSOLE' }), /src\/app\.js:2/);

  const write = executeWorkspaceTool(workspace, 'write_file', { path: 'docs/note.md', content: 'note' });
  assert.match(write, /Wrote docs\/note\.md/);
  assert.equal(workspace['docs/note.md'], 'note');

  const edit = executeWorkspaceTool(workspace, 'edit_file', { path: 'src/app.js', old_text: 'const x = 1;', new_text: 'const x = 2;' });
  assert.match(edit, /Updated src\/app\.js/);
  assert.match(workspace['src/app.js'], /const x = 2;/);

  // non-unique old_text and missing files produce tool errors, not throws
  assert.match(executeWorkspaceTool(workspace, 'edit_file', { path: 'src/app.js', old_text: 'x', new_text: 'y' }), /more than once/);
  assert.match(executeWorkspaceTool(workspace, 'read_file', { path: 'missing.txt' }), /File not found/);
  assert.match(executeWorkspaceTool(workspace, 'write_file', { path: '../evil.txt', content: 'x' }), /Tool error/);
  assert.match(executeWorkspaceTool(workspace, 'nope', {}), /Unknown tool/);
});

test('workspace byte limits are enforced', () => {
  const workspace = {};
  const result = executeWorkspaceTool(workspace, 'write_file', { path: 'big.txt', content: 'x'.repeat(2 * 1024 * 1024) });
  assert.match(result, /Workspace limit/);
  assert.equal(workspace['big.txt'], undefined);
  assert.equal(byteLength('héllo'), 6);
  assert.equal(workspaceBytes({ a: 'abc' }), 3);
});

test('approval is required only for write and edit tools', () => {
  assert.ok(APPROVAL_TOOLS.has('write_file'));
  assert.ok(APPROVAL_TOOLS.has('edit_file'));
  assert.ok(!APPROVAL_TOOLS.has('read_file'));
  assert.ok(!APPROVAL_TOOLS.has('list_files'));
  const chat = toolDefinitions('chat-completions');
  assert.equal(chat[0].type, 'function');
  assert.ok(chat[0].function.name);
  const responses = toolDefinitions('responses');
  assert.equal(responses[0].type, 'function');
  assert.ok(responses[0].name);
  assert.equal(toolDefinitions('completions'), undefined);
});

test('fallbackCalls parses nested and fenced JSON tool requests', () => {
  const raw = fallbackCalls('prefix {"tool":"write_file","arguments":{"path":"x","content":"nested } value"}} suffix');
  assert.equal(raw[0].name, 'write_file');
  assert.deepEqual(raw[0].arguments, { path: 'x', content: 'nested } value' });
  const fenced = fallbackCalls('```json\n{"tool":"read_file","arguments":{"path":"README.md"}}\n```');
  assert.equal(fenced[0].name, 'read_file');
  assert.deepEqual(fallbackCalls('no tools here'), []);
});

test('normalizeCalls handles chat, responses and completions payloads', () => {
  const chat = normalizeCalls('chat-completions', {
    choices: [{ message: { content: 'hi', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } }] } }],
  });
  assert.equal(chat.calls[0].id, 'c1');
  assert.equal(chat.message.content, 'hi');

  const responses = normalizeCalls('responses', {
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'ok' }] },
      { type: 'function_call', call_id: 'r1', name: 'list_files', arguments: '{}' },
    ],
  });
  assert.equal(responses.message.content, 'ok');
  assert.equal(responses.calls[0].name, 'list_files');

  const completions = normalizeCalls('completions', { choices: [{ text: '{"tool":"search_text","arguments":{"query":"x"}}' }] });
  assert.equal(completions.calls[0].name, 'search_text');
});

test('assistant messages convert cleanly to the Responses payload shape', () => {
  const message = assistantMessage({ content: 'thinking' }, [{ id: 'c9', name: 'write_file', arguments: '{"path":"f"}' }]);
  const payload = makePayload({
    api: 'responses',
    model: 'm',
    messages: [
      { role: 'user', content: 'do it' },
      message,
      { role: 'tool', tool_call_id: 'c9', name: 'write_file', content: 'Wrote f.' },
    ],
    body: { tools: toolDefinitions('responses') },
  });
  const kinds = payload.input.map((item) => item.type || item.role);
  assert.deepEqual(kinds, ['user', 'assistant', 'function_call', 'function_call_output']);
  assert.equal(payload.input[2].call_id, 'c9');
  assert.equal(payload.tools[0].type, 'function');
});

test('runAgentLoop drives tools with approval and stops on final text', async () => {
  const workspace = {};
  const history = [];
  const activity = [];
  const responses = [
    { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: JSON.stringify({ path: 'hello.txt', content: 'hi' }) } }] } }] },
    { choices: [{ message: { content: 'Created hello.txt.' } }] },
  ];
  let calls = 0;
  const finalText = await runAgentLoop({
    task: 'make a file',
    history,
    workspace,
    settings: { api: 'chat-completions', maxTurns: 5, approval: 'ask' },
    callModel: async () => responses[calls++],
    onActivity: (text) => activity.push(text),
    onApproval: async () => true,
  });
  assert.equal(finalText, 'Created hello.txt.');
  assert.equal(workspace['hello.txt'], 'hi');
  assert.match(activity[0], /write_file/);
  assert.equal(history.at(-1).role, 'assistant');
  assert.equal(calls, 2);
});

test('runAgentLoop denies approval-requiring tools without an approval hook', async () => {
  const workspace = {};
  const history = [];
  const responses = [
    { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'write_file', arguments: '{"path":"x.txt","content":"y"}' } }] } }] },
    { choices: [{ message: { content: 'done' } }] },
  ];
  let calls = 0;
  const finalText = await runAgentLoop({
    task: 'write',
    history,
    workspace,
    settings: { api: 'chat-completions', approval: 'ask' },
    callModel: async () => responses[calls++],
  });
  assert.equal(workspace['x.txt'], undefined);
  assert.equal(finalText, 'done');
  assert.match(history.find((entry) => entry.role === 'tool').content, /not approved/);
});

test('runAgentLoop honors shouldStop between turns', async () => {
  let stopped = false;
  await assert.rejects(
    runAgentLoop({
      task: 'x',
      history: [],
      workspace: {},
      settings: { api: 'chat-completions' },
      callModel: async () => {
        stopped = true;
        return { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a"}' } }] } }] };
      },
      shouldStop: () => stopped,
    }),
    /STOPPED/,
  );
});

test('github tools join the tool list only when the connector is enabled', () => {
  const off = toolDefinitions('chat-completions');
  assert.ok(!off.some((tool) => tool.function.name.startsWith('github_')));
  const on = toolDefinitions('chat-completions', { github: { enabled: true, repo: 'acme/site' } });
  assert.ok(on.some((tool) => tool.function.name === 'github_read_file'));
  assert.ok(on.some((tool) => tool.function.name === 'github_list_files'));
  const responses = toolDefinitions('responses', { github: { enabled: true } });
  assert.ok(responses.some((tool) => tool.name === 'github_search'));
});

test('runAgentLoop routes github tools to the external executor and caps output', async () => {
  const seenTools = [];
  const responses = [
    { choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'github_list_files', arguments: '{"repo":"acme/site"}' } }] } }] },
    { choices: [{ message: { content: 'done reading' } }] },
  ];
  let index = 0;
  const history = [];
  const finalText = await runAgentLoop({
    task: 'baca repo',
    history,
    workspace: {},
    settings: { api: 'chat-completions', github: { enabled: true, repo: 'acme/site' } },
    callModel: async ({ tools }) => { seenTools.push(tools); return responses[index++]; },
    executeGithub: async (name, args) => `${name}:${args.repo} ${'x'.repeat(25000)}`,
  });
  assert.equal(finalText, 'done reading');
  assert.ok(seenTools[0].some((tool) => tool.function.name === 'github_list_files'));
  const toolMessage = history.find((entry) => entry.role === 'tool');
  assert.ok(toolMessage.content.length < 20000, 'tool output is capped');
  assert.match(toolMessage.content, /output truncated/);
  // workspace executor never ran for the github tool
  assert.deepEqual(history.filter((entry) => entry.role === 'user').map((entry) => entry.content), ['baca repo']);
});

test('runAgentLoop forwards stream hooks into callModel', async () => {
  const streamed = { text: [], reasoning: [] };
  const responses = [{ choices: [{ message: { content: 'jawaban' } }] }];
  let index = 0;
  const finalText = await runAgentLoop({
    task: 'tanya',
    history: [],
    workspace: {},
    settings: { api: 'chat-completions' },
    callModel: async ({ onText, onReasoning }) => {
      onText?.('partial ');
      onReasoning?.('berpikir dulu…');
      return responses[index++];
    },
    onStreamText: (delta) => streamed.text.push(delta),
    onStreamReasoning: (delta) => streamed.reasoning.push(delta),
  });
  assert.equal(finalText, 'jawaban');
  assert.deepEqual(streamed.text, ['partial ']);
  assert.deepEqual(streamed.reasoning, ['berpikir dulu…']);
});
