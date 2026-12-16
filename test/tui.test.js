import test from 'node:test';
import assert from 'node:assert/strict';
import { FullscreenChat } from '../lib/tui.js';

function makeTui(args = {}) {
  const ui = new FullscreenChat({
    config: { provider: 'custom', model: 'demo', endpoint: 'http://localhost/v1', api: 'chat-completions', timeout: 1000 },
    args,
  });
  ui.draw = () => {};
  return ui;
}

test('fullscreen prompt supports cursor editing and preserves submitted history', async () => {
  const ui = makeTui();
  await ui.onKey('h', { name: 'h' });
  await ui.onKey('i', { name: 'i' });
  await ui.onKey('', { name: 'left' });
  await ui.onKey('!', { name: '!' });
  assert.equal(ui.input, 'h!i');
  await ui.onKey('', { name: 'return' });
  assert.equal((await ui.nextAction()).text, 'h!i');
  assert.deepEqual(ui.history, ['h!i']);
  await ui.onKey('', { name: 'up' });
  assert.equal(ui.input, 'h!i');
  await ui.onKey('', { name: 'down' });
  assert.equal(ui.input, '');
});

test('slash suggestions navigate with arrows and complete with Tab', async () => {
  const ui = makeTui();
  for (const char of '/m') await ui.onKey(char, { name: char });
  const suggestions = ui.suggestions();
  assert.ok(suggestions.length > 1);
  await ui.onKey('', { name: 'down' });
  assert.equal(ui.suggestIndex, 1);
  await ui.onKey('', { name: 'tab' });
  const expected = ['/model', '/endpoint', '/provider', '/api'].includes(suggestions[1]) ? `${suggestions[1]} ` : suggestions[1];
  assert.equal(ui.input, expected);
});

test('modal lists support up/down selection and Enter actions', async () => {
  const ui = makeTui();
  let selected = '';
  ui.pushModal({ kind: 'menu', title: 'test', items: [
    { label: 'one', action: () => { selected = 'one'; } },
    { label: 'two', action: () => { selected = 'two'; } },
  ] });
  await ui.onKey('', { name: 'down' });
  assert.equal(ui.modalStack[0].selected, 1);
  await ui.onKey('', { name: 'return' });
  assert.equal(selected, 'two');
});

test('session API key entry masks input and does not persist the secret', async () => {
  const ui = makeTui();
  await ui.openSetting('key');
  for (const char of 'private-token') await ui.onKey(char, { name: char });
  const rendered = ui.renderModal(60).join('\n');
  assert.doesNotMatch(rendered, /private-token/);
  assert.equal((rendered.match(/•/g) || []).length, 'private-token'.length);
  await ui.onKey('', { name: 'return' });
  assert.equal(ui.config.apiKey, 'private-token');
});

test('message rendering strips terminal control sequences from model output', () => {
  const ui = makeTui();
  ui.pushMessage('assistant', 'safe\x1b[2Jtext\rsecond line');
  assert.equal(ui.messages[0].text, 'safetext\nsecond line');
});

test('bare TTY UI starts in agent mode while explicit chat stays plain chat', () => {
  assert.equal(makeTui().mode, 'agent');
  assert.equal(makeTui({ _: ['chat'] }).mode, 'chat');
});

test('Unicode cursor editing and history draft restoration work', async () => {
  const ui = makeTui();
  for (const char of ['a', '😀', 'b']) await ui.onKey(char, { name: char });
  await ui.onKey('', { name: 'left' });
  await ui.onKey('', { name: 'backspace' });
  assert.equal(ui.input, 'ab');
  await ui.onKey('', { name: 'return' });
  assert.equal((await ui.nextAction()).text, 'ab');
  for (const char of 'draft') await ui.onKey(char, { name: char });
  await ui.onKey('', { name: 'up' });
  assert.equal(ui.input, 'ab');
  await ui.onKey('', { name: 'down' });
  assert.equal(ui.input, 'draft');
});

test('Ctrl-C cancels active requests and exits even from a modal', async () => {
  const ui = makeTui();
  const controller = new AbortController();
  ui.setActiveController(controller);
  await ui.onKey('\u0003', { name: 'c', ctrl: true });
  assert.equal(controller.signal.aborted, true);
  ui.setActiveController(null);
  const modalDone = ui.openRootMenu('settings', []);
  await ui.onKey('\u0003', { name: 'c', ctrl: true });
  await modalDone;
  assert.equal((await ui.nextAction()).type, 'exit');
  const eof = makeTui();
  await eof.onKey('\\u0004', { name: 'd', ctrl: true });
  assert.equal((await eof.nextAction()).type, 'exit');
});

test('page scrolling clamps to available content and returns to newest messages', async () => {
  const ui = makeTui();
  ui.draw = FullscreenChat.prototype.draw.bind(ui);
  const original = process.stdout.write;
  process.stdout.write = () => true;
  try {
    for (let i = 0; i < 50; i++) ui.messages.push({ role: 'user', text: `message ${i}` });
    for (let i = 0; i < 100; i++) await ui.onKey('', { name: 'pageup' });
    assert.ok(ui.scroll > 0 && ui.scroll < 800);
    for (let i = 0; i < 100; i++) await ui.onKey('', { name: 'pagedown' });
    assert.equal(ui.scroll, 0);
  } finally { process.stdout.write = original; }
});
