import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const PROVIDER_PRESETS = [
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { id: 'groq', label: 'Groq', endpoint: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'together', label: 'Together AI', endpoint: 'https://api.together.xyz/v1', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
  { id: 'ollama', label: 'Ollama (local)', endpoint: 'http://localhost:11434/v1', model: 'llama3.2' },
  { id: 'custom', label: 'Custom OpenAI-compatible endpoint' },
];

const PERSISTED_KEYS = ['provider', 'endpoint', 'model', 'api', 'temperature', 'maxTokens', 'timeout', 'maxTurns', 'format'];

export function settingsFile(env = process.env) {
  if (env.ROCKYAI_CONFIG) return path.resolve(env.ROCKYAI_CONFIG);
  const configHome = env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config');
  return path.join(configHome, 'rockyai', 'config.json');
}

export async function loadSettings(env = process.env) {
  const file = settingsFile(env);
  let text;
  try { text = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw new Error(`Cannot read settings at ${file}: ${error.message}`); }
  let parsed;
  try { parsed = JSON.parse(text); }
  catch (error) { throw new Error(`Settings file ${file} contains invalid JSON: ${error.message}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`Settings file ${file} must contain a JSON object.`);
  return Object.fromEntries(PERSISTED_KEYS.filter((key) => parsed[key] !== undefined).map((key) => [key, parsed[key]]));
}

export async function saveSettings(settings, env = process.env) {
  const file = settingsFile(env);
  const persistent = Object.fromEntries(PERSISTED_KEYS.filter((key) => settings[key] !== undefined).map((key) => [key, settings[key]]));
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(persistent, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}
