import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadSettings, saveSettings } from '../lib/settings.js';

test('settings persist non-secret preferences with restrictive file permissions', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rockyai-settings-'));
  const file = path.join(directory, 'config.json');
  const env = { ...process.env, ROCKYAI_CONFIG: file };
  try {
    await saveSettings({ endpoint: 'https://api.example/v1', model: 'test-model', api: 'responses', apiKey: 'must-not-be-saved', maxTurns: 8 }, env);
    const stored = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(stored.model, 'test-model');
    assert.equal(stored.maxTurns, 8);
    assert.equal(Object.hasOwn(stored, 'apiKey'), false);
    assert.deepEqual(await loadSettings(env), stored);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
