# RockyAI — AI Agent Web Workspace

**`rockyai` is no longer a terminal CLI — it is a web app.** A futuristic, responsive chat + coding-agent workspace that runs entirely in the browser and deploys to [Vercel](https://vercel.com) with zero configuration. Bring your own OpenAI-compatible provider (OpenAI, OpenRouter, Groq, Together AI, DeepSeek, custom endpoints) and configure everything from the in-app **Pengaturan** panel.

- **Static UI + serverless API** — plain HTML/CSS/ES modules and two Vercel functions. Zero runtime npm dependencies.
- **Agent mode** — the model can list, read, search, write, and edit files in a *virtual workspace* held in your browser, with an approval gate before any write/edit (or auto-approve for the session).
- **Chat mode** — plain streaming conversation (SSE) with the same provider settings.
- **Settings live in the web UI** — provider preset, endpoint, model, API style, API key, temperature, max tokens, timeout, agent turn limit, approval mode, custom system prompt, and extra HTTP headers. Everything is stored in `localStorage` and never persisted on the server.
- **Works on Vercel** — the serverless functions are stateless proxies; each request carries the conversation and the workspace lives in your browser.

## Quick start (local)

```sh
npm run dev        # → http://localhost:3000  (zero dependencies, Node 18.17+)
npm test           # node:test suite
```

On first load the settings panel opens automatically: pick a provider, paste your API key, and start chatting. The key is saved only in this browser's `localStorage`.

## Deploy to Vercel

1. Push this repository to GitHub.
2. In Vercel: **Add New → Project → Import** the repository. Framework preset is detected as *Other* — no build step, no output directory to configure.
3. Deploy. The site is served from the repo root; `api/*.js` become serverless functions (`maxDuration: 60`).

Optional environment variables (Project Settings → Environment Variables):

| Variable | Meaning |
| --- | --- |
| `ROCKYAI_API_KEY` | Server-side fallback key used when the browser sends none |
| `ROCKYAI_ENDPOINT` | Default provider endpoint |
| `ROCKYAI_WEB_TOKEN` | If set, every API call must include the same token (web settings → *Access token*) |

> ⚠️ If you set `ROCKYAI_API_KEY` on a public deployment, anyone who finds the URL can spend your key. Prefer entering the key in the browser, or put the deployment behind Vercel Deployment Protection / `ROCKYAI_WEB_TOKEN`.

## Architecture

```
browser                                 Vercel serverless
┌──────────────────────────┐           ┌──────────────────────────────┐
│ app.js                   │  POST     │ api/chat.js                  │
│  · agent loop + approval ├──────────►│  · stateless model proxy     │
│  · streaming chat (SSE)  │◄──────────│  · SSE passthrough           │
│  · virtual workspace     │           │  · key from body or env      │
│  · settings (localStorage)│          ├──────────────────────────────┤
└──────────┬───────────────┘           │ api/models.js  (GET /models) │
           │ imports                  └──────────────┬───────────────┘
┌──────────▼───────────────┐                         │ fetch
│ lib/agent-core.js        │                         ▼
│ lib/protocol.js          │                 OpenAI-compatible API
│ lib/presets.js           │
└──────────────────────────┘
```

- **`lib/agent-core.js`** — pure module shared by browser and tests: tool schemas, the workspace tool executor (path-traversal safe, size-capped), tool-call normalization for Chat Completions / Responses / legacy Completions, and `runAgentLoop` with an injected model transport.
- **`api/chat.js`** — validates the request, builds the provider payload (`lib/protocol.js`), forwards the API key for that request only, and either returns JSON or pipes provider SSE deltas to the browser.
- **`lib/protocol.js`** — endpoint/payload/SSE handling shared with the functions.

### Why the workspace is virtual

Vercel functions run on read-only, ephemeral sandboxes: a shell tool or real filesystem would be misleading and unsafe. The agent therefore operates on an in-memory file map that lives in your browser (persisted in `localStorage`, ~1.5 MB cap). You can create/edit/download files yourself from the sidebar; the agent asks for approval before touching them. There is deliberately **no `run_command` tool** in the web app.

## Web settings

| Group | Fields |
| --- | --- |
| Provider & model | Preset, endpoint, API style (`chat-completions`, `responses`, `completions`), model (+ fetch list), API key, access token |
| Generation | Temperature, max tokens, timeout (ms), agent turn limit (1–30) |
| Agent | Approval mode (*ask* / *auto*), extra system instructions, extra HTTP headers |
| Data | Clear conversation, empty workspace, reset settings |

API keys entered in the UI are stored in `localStorage` on your device and sent only to your own deployment's `/api/*` functions, which forward them to the provider for that single request. Nothing is logged or stored server-side.

## Development notes

- `dev.js` serves the static site and dynamically imports `api/*.js`, so local behavior matches Vercel (including streaming).
- Tests: `npm test` — `test/agent-core.test.js` (tools + loop), `test/api.test.js` (functions against a local upstream), `test/protocol.test.js`, `test/http.test.js`.
- Security headers and a CSP are set in `vercel.json`.

## License

MIT
