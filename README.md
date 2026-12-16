# rockyai

**RockyAI is a tiny, terminal-native coding agent**—in the spirit of Codex/OpenCode, but with no runtime dependencies and a deliberately small feature set. It can inspect the current project, search/read files, edit files, write new files, run project commands, and iterate with the model until the task is done. It also keeps the lightweight one-shot AI/API client modes.

- npm tarball is about **17 KB** (far below the 5 MB target); zero runtime dependencies.
- Node.js 18.17+; works in Termux, regular terminals, and headless CI.
- OpenAI-compatible Chat Completions and Responses APIs; legacy Completions uses a compact JSON tool-call fallback.
- File writes and shell commands ask for approval in an interactive terminal. Headless automation must explicitly pass `--yes` to approve them.

## Install / try

From a checkout or downloaded GitHub source archive:

```sh
npm install -g .
rockyai --help
```

Set a provider endpoint and key. Secrets should go in environment variables, not project files:

```sh
export ROCKYAI_API_KEY="your-api-key"
export ROCKYAI_ENDPOINT="https://api.openai.com/v1"  # optional; this is the default
export ROCKYAI_MODEL="gpt-4o-mini"
```

A GitHub prerelease is intended for early testing. Install it by downloading the source archive from the release page and running `npm install -g .` from the extracted directory. There are no platform-specific binaries to install.

## Coding agent

```sh
# Interactive coding agent for the current directory
rockyai

# One task; approve each edit / command when asked
rockyai "Find and fix the failing tests"
rockyai agent "Add a health endpoint and update its tests"

# Review the changes yourself afterward
git diff
```

The agent has project-scoped tools to list files, read files, search text, edit a unique file snippet, write a file, and run a shell command. Reads are automatic; writes and commands require confirmation. It skips common generated directories while listing/searching. It has a 12-round default model/tool loop (`--max-turns` can raise it to 30).

```sh
# Choose provider/model/protocol
rockyai agent --endpoint https://gateway.example/v1 --model my-model \
  --api chat-completions "Refactor the configuration loader"

# Responses API (provider must support function tools)
rockyai agent --api responses "Add input validation"

# Explicitly auto-approve changes and commands (trusted CI only)
ROCKYAI_API_KEY="$ROCKYAI_API_KEY" rockyai agent --yes --quiet \
  "Fix the lint errors and run the relevant tests"
```

**Security:** `--yes` gives model-requested shell commands and file modifications automatic approval. Only use it for trusted tasks in a disposable or appropriately protected workspace. Without `--yes`, a non-interactive run refuses edits/commands and reports that approval is needed. File-operation paths are checked to stay inside the current project, including symlinks; an approved shell command still has the same filesystem access as your user account.

Inside the interactive CLI, type `/` to show available slash commands. `/settings` opens a numbered selector for model, endpoint, API style, temperature, token limit, timeout, agent turns, output format, approval mode, and API key. Settings are saved to `~/.config/rockyai/config.json` (or `$XDG_CONFIG_HOME/rockyai/config.json`) with private file permissions; `ROCKYAI_CONFIG` can point to another file. CLI flags and environment variables override saved preferences. API keys entered with `/key` are masked and kept in memory for that session only; use `ROCKYAI_API_KEY` for persistence. Approval mode chosen with `/approval` also applies only to the current session. `/clear` resets conversation context and `/exit` quits. Use `--quiet` to keep the final answer on stdout and send tool activity to stderr, useful for automation.

## Plain text / chat and generic HTTP APIs

Use `ask` when you want an answer without project tools, or `chat` for a general interactive conversation:

```sh
rockyai ask "Explain this code in one paragraph"
rockyai chat --api responses
cat prompt.txt | rockyai ask --quiet
```

Supported protocol adapters append these routes to a base URL ending in `/v1`:

```sh
rockyai ask --api chat-completions "Hello"  # /chat/completions (default)
rockyai ask --api completions "Once upon a time" # /completions
rockyai ask --api responses "Hello"         # /responses
```

For nonstandard APIs, use the generic HTTP command with a full URL or path relative to `--endpoint`. Supply an arbitrary JSON body, method, and headers; print text, JSON, or raw body:

```sh
rockyai request https://service.example/v2/generate \
  --method POST --header "X-Client: rockyai" \
  --body-file body.json --format json

rockyai request /health --method GET --endpoint https://my-service.example/api
```

The generic `request` mode works with arbitrary JSON/text HTTP endpoints. The **coding agent** needs a model API that supports the selected tool-call protocol (Chat Completions or Responses); the legacy Completions mode falls back to JSON tool instructions. Provider-specific fields can be merged into standard request bodies with `--body-file`.

## Headless and GitHub Actions

One-shot `ask` needs no TTY. For a coding task in CI, explicitly use `agent --yes` because that permits model-requested edits and commands:

```yaml
- name: RockyAI coding task
  env:
    ROCKYAI_API_KEY: ${{ secrets.ROCKYAI_API_KEY }}
  run: rockyai agent --yes --quiet "Update the changelog for this release"
```

`--quiet` emits the final answer on stdout; the process exits nonzero on API/tool-loop errors. Keep credentials in CI secrets and review resulting diffs before merging.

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
| `--body-file FILE` | Merge JSON fields into standard API requests or pass a raw body to `request` |
| `--header "Name: value"` | Extra HTTP header; repeatable |
| `--temperature N` | Sampling temperature |
| `--max-tokens N` | Output token limit |
| `--max-turns N` | Agent model/tool rounds (default 12, maximum 30) |
| `--yes` | Auto-approve agent edits and shell commands; use carefully |
| `--timeout MS` | HTTP request timeout (default 120000) |
| `--quiet` | Print final answer only to stdout |
| `--json` / `--format text\|json\|raw` | Print full JSON response or choose response format |
| `--stream` / `--no-stream` | Enable/disable streaming for ask/chat |
| `--verbose` | Show request URL (never prints API key) |

Environment variables: `ROCKYAI_API_KEY`, `ROCKYAI_ENDPOINT`, `ROCKYAI_MODEL`, `ROCKYAI_API`, `ROCKYAI_TIMEOUT`, plus fallbacks `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_API_BASE`, and `OPENAI_MODEL`.

## Development

```sh
npm test
npm pack --dry-run
```

MIT License.
