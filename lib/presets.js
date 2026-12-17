// Pure ESM shared by the browser UI and the serverless functions.
export const PROVIDER_PRESETS = [
  { id: 'openai', label: 'OpenAI', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'openrouter', label: 'OpenRouter', endpoint: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { id: 'groq', label: 'Groq', endpoint: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  { id: 'together', label: 'Together AI', endpoint: 'https://api.together.xyz/v1', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' },
  { id: 'deepseek', label: 'DeepSeek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'ollama', label: 'Ollama (lokal)', endpoint: 'http://localhost:11434/v1', model: 'llama3.2', local: true },
  { id: 'custom', label: 'Custom endpoint' },
];

export function presetById(id) {
  return PROVIDER_PRESETS.find((preset) => preset.id === id);
}
