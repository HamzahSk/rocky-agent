const palette = {
  cyan: '\u001b[38;2;79;221;255m',
  violet: '\u001b[38;2;176;124;255m',
  green: '\u001b[38;2;102;255;181m',
  dim: '\u001b[38;2;130;145;165m',
  red: '\u001b[38;2;255;105;125m',
  bold: '\u001b[1m',
  reset: '\u001b[0m',
};
let enabled = Boolean(process.stdout.isTTY && process.env.TERM !== 'dumb');
export const colors = Object.fromEntries(Object.entries(palette).filter(([key]) => !['reset', 'bold'].includes(key)).map(([key, value]) => [key, (text) => enabled ? `${value}${text}${palette.reset}` : String(text)]));
colors.bold = (text) => enabled ? `${palette.bold}${text}${palette.reset}` : String(text);
colors.disable = () => { enabled = false; };

export function printBanner({ compact = false, version = '' } = {}) {
  if (compact) {
    process.stdout.write(`rockyai ${version} · endpoint-agnostic AI\n`);
    return;
  }
  process.stdout.write(`\n${colors.cyan('   ◈')} ${colors.bold('ROCKYAI')} ${colors.dim(`v${version}`)}\n`);
  process.stdout.write(`${colors.dim('   terminal-native · endpoint agnostic · tiny by design')}\n`);
  process.stdout.write(`${colors.dim('   /clear clears context  ·  /exit quits')}\n\n`);
}

export function printResult(text, data, { api = '', format = 'text' } = {}) {
  if (text) {
    process.stdout.write(`${colors.violet('◆')} ${colors.dim('rockyai')}\n`);
    process.stdout.write(`${text}\n`);
    const usage = data?.usage;
    if (usage) {
      const inTokens = usage.prompt_tokens ?? usage.input_tokens;
      const outTokens = usage.completion_tokens ?? usage.output_tokens;
      const detail = [inTokens !== undefined && `${inTokens} in`, outTokens !== undefined && `${outTokens} out`].filter(Boolean).join(' · ');
      if (detail) process.stdout.write(`${colors.dim(`\n  ${detail} · ${api}`)}\n`);
    }
  } else if (data !== undefined) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  }
  if (!text && format !== 'text') return;
}

export function spinner(label) {
  if (!process.stderr.isTTY || process.env.CI || process.env.NO_COLOR) return () => {};
  const frames = ['◐', '◓', '◑', '◒'];
  let index = 0;
  const timer = setInterval(() => {
    process.stderr.write(`\r${colors.cyan(frames[index++ % frames.length])} ${label}…`);
  }, 90);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    process.stderr.write('\r\u001b[2K');
  };
}

export function printHelp() {
  process.stdout.write(`\n${colors.cyan('◈ ROCKYAI')}  ${colors.dim('tiny, flexible AI from your terminal')}\n\n`);
  process.stdout.write(`USAGE\n  rockyai [options]                      Start full-screen agent console in a TTY\n  rockyai [task] [options]               Run one coding-agent task in a TTY\n  rockyai agent [task] [options]         Coding agent, explicit / headless\n  rockyai ask [prompt] [options]         One-shot text answer\n  rockyai chat [options]                 Interactive plain chat\n  rockyai --web [--port 3000]           Start local web chat\n  rockyai request <url-or-path> [options]\n  rockyai models [options]\n\n`);
  process.stdout.write(`QUICK START\n  export ROCKYAI_API_KEY=…\n  rockyai                                  # interactive agent console\n  /settings                               # inside console: configure provider\n  /mode chat                              # switch to plain chat\n  rockyai agent "Fix the failing tests"   # one coding task\n  rockyai ask "Explain this repo"          # one-shot plain answer\n  rockyai chat --api responses             # interactive chat with Responses\n  rockyai request /health --method GET\n\n`);
  process.stdout.write(`INTERACTIVE\n  Type / for slash commands or /settings for the numbered config menu.\n  /provider offers OpenAI, OpenRouter, Groq, Together, Ollama, or custom endpoint.\n  Preferences save locally; /key is masked and session-only.\n\n`);
  process.stdout.write(`OPTIONS\n  -e, --endpoint URL    API base URL (env: ROCKYAI_ENDPOINT, OPENAI_BASE_URL)\n  -k, --api-key KEY     Bearer key (env: ROCKYAI_API_KEY, OPENAI_API_KEY)\n  -m, --model NAME      Model name (env: ROCKYAI_MODEL; default: gpt-4o-mini)\n      --provider NAME  openai | openrouter | groq | together | ollama | custom\n      --api STYLE       chat-completions | completions | responses | custom\n  -s, --system TEXT     System/instructions message\n  -p, --prompt TEXT     Prompt (or pipe via stdin)\n      --format FORMAT   text | json | raw  (default: text)\n      --json            Print the full JSON response\n      --body-file FILE  Merge JSON fields into the API request body\n      --header TEXT     Add a header; repeatable, format: Name: value\n      --temperature N   Sampling temperature\n      --max-tokens N    Output token limit\n      --timeout MS      Request timeout (default: 120000)\n      --max-turns N     Agent model/tool loops (default: 12)\n      --yes             Auto-approve file edits and shell commands (use carefully)\n      --stream / --no-stream\n      --quiet           Print only the final answer; ideal for scripts\n      --verbose         Show request URL\n  -h, --help            Show this help\n  -v, --version         Show version\n\n`);
  process.stdout.write(`HEADLESS / CI\n  # --yes gives the agent permission to edit files and run commands\n  ROCKYAI_API_KEY=… rockyai agent --yes --quiet "Fix the lint errors"\n  ROCKYAI_API_KEY=… rockyai ask --quiet --prompt "Summarize this build"\n  printf 'Hello' | rockyai ask --format json --no-stream\n  rockyai request https://api.example/v2/generate --method POST --body-file body.json --json\n\n`);
  process.stdout.write(`ENVIRONMENT\n  ROCKYAI_API_KEY, ROCKYAI_ENDPOINT, ROCKYAI_MODEL, ROCKYAI_API,\n  ROCKYAI_TIMEOUT, ROCKYAI_TEMPERATURE, ROCKYAI_MAX_TOKENS, ROCKYAI_MAX_TURNS,\n  ROCKYAI_CONFIG, XDG_CONFIG_HOME\n\n`);
  process.stdout.write(`${colors.dim('Node.js 18.17+ · zero runtime dependencies · works on Termux and CI')}\n\n`);
}
