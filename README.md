# rockyai

**`rockyai` is a tiny, terminal-native AI agent CLI.** Run `rockyai` to open a full-screen coding-agent console; describe a task and it can inspect your project, then ask before edits or commands. Use `/settings` to configure the provider/API without leaving the UI. Choose `/mode chat` or run `rockyai chat` for plain conversation. Built in Node.js with zero runtime dependencies.

- npm package is around **32 KB** compressed (under the 5 MB target).
- Node.js 18.17+; works in Termux, regular terminals, and headless CI.
- OpenAI-compatible Chat Completions and Responses; legacy Completions has a JSON tool-call fallback.
- File writes and shell commands need approval in interactive coding-agent mode. Headless automation must explicitly pass `--yes` to auto-approve.

## Install / try

From a checkout or downloaded GitHub source archive:

```sh
npm install -g .
rockyai --help
```

### Start the CLI and chat

```sh
rockyai
```

In a TTY, bare `rockyai` starts in **agent mode** in a full-screen console that adapts to terminal size. Describe a task to have the agent inspect the current project. Use ↑/↓ for prompt history and slash-command suggestions, ←/→ to edit input, Page Up/Down to scroll, and Ctrl+C to cancel a request (or exit when idle). Type `/` and use arrows, Tab, and Enter to choose commands; `/settings` opens the keyboard-navigable provider/model menu. Agent requests, tool activity, and answers stay in the full-screen UI; only approval prompts temporarily switch to the normal terminal view, then restore it. If no key is configured, enter `/key` for masked, session-only input or set `ROCKYAI_API_KEY`. Use `/mode chat` or `rockyai chat` for plain conversation. Non-TTY pipes and CI retain line-oriented/headless behavior.

Built-in compatible provider presets: OpenAI, OpenRouter, Groq, Together AI, Ollama (local), and custom endpoint. Provider/model availability and tool support depend on the provider and account.

### Slash commands

```text
/settings          numbered provider and model settings
/provider           choose a provider preset
/api                select chat-completions, responses, or completions
/model              set the model
/endpoint           set a custom API endpoint
/key                enter a hidden, session-only API key
/status             show active provider and settings
/approval           ask before edits, or auto-approve this session
/mode agent         use coding-agent tools (default in a TTY)
/mode chat          switch to normal chat
/clear              clear conversation context
/exit               quit
```

Preferences (provider, endpoint, model, API style, sampling/output limits) save to `~/.config/rockyai/config.json`, or `$XDG_CONFIG_HOME/rockyai/config.json`. The file is created with private permissions. Set `ROCKYAI_CONFIG` to use another config file. CLI flags and environment variables override saved preferences. Keys entered via `/key` and approval mode are session-only; API keys are never written to settings. For persistence of credentials, use `ROCKYAI_API_KEY` in your shell profile or secret manager.

## Coding-agent mode

Bare `rockyai` starts in agent mode in a TTY. For an explicit one-shot coding task, run:

```sh
rockyai agent "Find and fix the failing tests"
rockyai agent --endpoint https://gateway.example/v1 --model my-model \
  --api chat-completions "Refactor the configuration loader"
rockyai agent --api responses "Add input validation"
```

The agent has project-scoped tools to list files, read files, search text, edit a unique snippet, write files, and run shell commands. Reads are automatic. In the full-screen chat session, agent turns temporarily switch to the regular terminal view so you can approve writes/commands, then restore the chat UI. File-operation paths are checked to remain within the project (including symlink checks); an approved shell command still runs with your user permissions.

**Use `--yes` carefully:** it gives model-requested file modifications and shell commands automatic approval. Only use it for trusted work in a disposable or appropriately protected workspace.

```sh
# Trusted headless/CI task only
ROCKYAI_API_KEY="$ROCKYAI_API_KEY" rockyai agent --yes --quiet \
  "Fix the lint errors and run the relevant tests"
```

The agent supports model tool calls with Chat Completions and Responses. Legacy Completions uses a compact JSON tool-call fallback. The provider/model must support the selected protocol.

## Plain answers and generic HTTP APIs

Use `ask` for one-shot answers without project tools; use `chat` to enter the regular interactive chat directly:

```sh
rockyai ask "Explain this code in one paragraph"
rockyai chat --api responses
cat prompt.txt | rockyai ask --quiet
```

Protocol adapters append these routes to a base URL ending in `/v1`:

```sh
rockyai ask --api chat-completions "Hello"       # /chat/completions (default)
rockyai ask --api completions "Once upon a time" # /completions
rockyai ask --api responses "Hello"              # /responses
```

For nonstandard APIs, use the generic HTTP command with a full URL or a path relative to `--endpoint`. Supply JSON body, method, headers, and text/JSON/raw output:

```sh
rockyai request https://service.example/v2/generate \
  --method POST --header "X-Client: rockyai" \
  --body-file body.json --format json
rockyai request /health --method GET --endpoint https://my-service.example/api
```

## Headless and GitHub Actions

One-shot `ask` needs no TTY. In CI, `agent --yes` explicitly allows the model to edit files and execute commands:

```yaml
- name: RockyAI coding task
  env:
    ROCKYAI_API_KEY: ${{ secrets.ROCKYAI_API_KEY }}
  run: rockyai agent --yes --quiet "Update the changelog for this release"
```

`--quiet` writes the final answer to stdout and tool activity to stderr. Keep credentials in CI secrets and inspect changes before merging.

## Options and environment

| Option | Meaning |
| --- | --- |
| `-e, --endpoint URL` | API base URL; for `request`, also accepts the service base |
| `-k, --api-key KEY` | Bearer key; prefer `ROCKYAI_API_KEY` |
| `-m, --model NAME` | Model name |
| `--api STYLE` | `chat-completions`, `responses`, `completions`, or `custom` |
| `-p, --prompt TEXT` | Prompt/task; positional prompts and stdin also work |
| `-s, --system TEXT` | System prompt for plain ask/chat |
| `--input FILE` | Add a file to an ask prompt; `-` means stdin |
| `--body-file FILE` | Merge JSON fields into standard API requests or pass a body to `request` |
| `--header "Name: value"` | Extra HTTP header; repeatable |
| `--temperature N` | Sampling temperature |
| `--max-tokens N` | Output token limit |
| `--max-turns N` | Agent model/tool rounds (default 12, maximum 30) |
| `--timeout MS` | Request timeout (default 120000) |
| `--yes` | Automatically approve agent edits/commands; use carefully |
| `--quiet` | Final answer on stdout; tool activity on stderr |
| `--json` / `--format text\|json\|raw` | Full JSON response or response format |
| `--stream` / `--no-stream` | Enable/disable streaming for ask/chat |

Environment: `ROCKYAI_API_KEY`, `ROCKYAI_ENDPOINT`, `ROCKYAI_MODEL`, `ROCKYAI_PROVIDER`, `ROCKYAI_API`, `ROCKYAI_TIMEOUT`, `ROCKYAI_TEMPERATURE`, `ROCKYAI_MAX_TOKENS`, `ROCKYAI_MAX_TURNS`, `ROCKYAI_CONFIG`, plus fallback `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, and `OPENAI_MODEL`.

## Development

```sh
npm test
npm pack --dry-run
```

MIT License.

### Local web chat

Run `rockyai --web` and open **http://localhost:3000**. Use `--port 3001` to choose another port. The server listens on loopback only; press Ctrl+C in the terminal to stop it. It uses the same saved provider settings, environment variables and CLI options as the terminal (`--model`, `--endpoint`, etc.). API keys remain on the server and are not sent to the browser.

All tabs connected to that server share the same in-memory chat and see updates together. History is cleared when the server stops; it is not synchronized with a separate CLI session. Web mode currently supports plain chat, not coding-agent tools or terminal settings changes. Configure settings in the CLI before starting the server.
