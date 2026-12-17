# RockyAI — AI Agent Web Workspace

**`rockyai` is no longer a terminal CLI — it is a web app.** A futuristic, responsive chat + coding-agent workspace that runs entirely in the browser and deploys to [Vercel](https://vercel.com) with zero configuration. Bring your own OpenAI-compatible provider (OpenAI, OpenRouter, Groq, Together AI, DeepSeek, custom endpoints) and configure everything from the in-app **Pengaturan** panel.

- **Static UI + serverless API** — plain HTML/CSS/ES modules and a handful of Vercel functions. Zero runtime npm dependencies.
- **Real-time streaming** — chat *and* agent replies arrive as live SSE deltas, including the model's **thinking/reasoning** (`reasoning_content` / Responses reasoning deltas) rendered live in a dedicated bubble.
- **Agent mode** — the model can list, read, search, write, and edit files in a *virtual workspace* held in your browser, with an approval gate before any write/edit (or auto-approve for the session).
- **Chat mode** — plain streaming conversation (SSE) with the same provider settings.
- **Cookie session** — the conversation (feed + histories + mode) is mirrored into chunked `rockyai_sc*` cookies scoped to `/app`, so the session is restored even when `localStorage` was cleared. An httpOnly `rockyai_sid` identifies the browser to the functions.
- **GitHub connector (OAuth)** — *Login dengan GitHub* through a GitHub OAuth App (no personal access token to create or paste). Browse any `owner/repo` read-only from the sidebar (tree, file viewer, copy-to-workspace, picker of your own repos) and give the agent `github_*` tools (`list_files`, `read_file`, `search`) through the read-only `/api/github` proxy. The OAuth token stays server-side in an encrypted httpOnly cookie.
- **Lightweight UI** — no web-font download, no `backdrop-filter`/blur layers, no infinite background animations; streaming updates only the live bubble and throttles markdown re-rendering for long replies.
- **Settings live in the web UI** — provider preset, endpoint, model, API style, API key, temperature, max tokens, timeout, agent turn limit, approval mode, custom system prompt, extra HTTP headers, and the GitHub connector. Everything is stored in `localStorage` and never persisted on the server.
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
| `GITHUB_CLIENT_ID` | Client ID of your GitHub OAuth App (enables *Login dengan GitHub*) |
| `GITHUB_CLIENT_SECRET` | Client secret of that OAuth App |
| `ROCKYAI_SESSION_SECRET` | Optional: key used to encrypt the GitHub session cookie (defaults to a hash of the client secret) |
| `GITHUB_OAUTH_SCOPE` | Optional: OAuth scopes (default `repo read:user`; use `public_repo read:user` for public repos only) |
| `GITHUB_OAUTH_REDIRECT_URI` | Optional: force the callback URL (default `https://<host>/api/github-auth`) |

### GitHub OAuth App setup

1. GitHub → **Settings → Developer settings → OAuth Apps → New OAuth App**.
2. *Homepage URL*: `https://<your-deployment>.vercel.app/app`
3. *Authorization callback URL*: `https://<your-deployment>.vercel.app/api/github-auth`
   (for local dev create a second OAuth App with `http://localhost:3000/api/github-auth`).
4. Copy the **Client ID**, generate a **Client secret**, and add both as `GITHUB_CLIENT_ID` / `GITHUB_CLIENT_SECRET` in Vercel → Environment Variables, then redeploy.
5. In the app: **Pengaturan → Connector → Hubungkan GitHub** (or *Login dengan GitHub* in the sidebar).

Flow: `/api/github-auth?action=login` sets a short-lived `state` cookie and redirects to GitHub; GitHub redirects back to `/api/github-auth?code&state`, the function verifies `state`, exchanges the code for an access token, and stores it AES-256-GCM-encrypted in the httpOnly `rockyai_gh` cookie (`Path=/api`, `SameSite=Lax`, 30 days). The browser only ever sees `{ connected, login, avatar }`. *Putuskan* clears the cookie (revoke the grant itself in GitHub → Settings → Applications).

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

- **`lib/agent-core.js`** — pure module shared by browser and tests: tool schemas (workspace **and** GitHub tools), the workspace tool executor (path-traversal safe, size-capped), tool-call normalization for Chat Completions / Responses / legacy Completions, and `runAgentLoop` with an injected model transport.
- **`api/chat.js`** — validates the request, builds the provider payload (`lib/protocol.js`), forwards the API key for that request only, and pipes provider SSE deltas to the browser as structured frames: `{"delta"}`, `{"reasoning"}`, `{"tool_calls":[…fragments]}` (merged client-side by index), and an authoritative `{"completed":<provider json>}` (JSON fallback or `response.completed`). Terminator: `data: [DONE]`.
- **`api/session.js`** — issues/refreshes the httpOnly `rockyai_sid` cookie (`Path=/`, `SameSite=Lax`).
- **`api/github.js`** — read-only GitHub REST proxy (`tree`, `file`, `search`, `repos`, repo meta). Token priority: OAuth session cookie → legacy PAT from the request body → `GITHUB_TOKEN` env; `GITHUB_API_BASE` can point at a mock in tests.
- **`api/github-auth.js`** + **`lib/github-oauth.js`** — GitHub OAuth App flow (`login`, callback, `status`, `logout`) and the encrypted session cookie helpers; `GITHUB_OAUTH_BASE` can point at a mock in tests.
- **`lib/cookies.js`** — pure chunked-cookie session codec (`packSession`/`unpackSession`, ≤3 × 1100 codepoints, payload projected and trimmed to fit).
- **`lib/stream.js`** — pure streaming helpers shared by the browser client and tests: tool-call fragment merging, provider-payload building, SSE accumulator.
- **`lib/protocol.js`** — endpoint/payload/SSE handling shared with the functions.

### Real-time streaming & thinking

The browser never waits for the full answer: `streamCompletion()` reads the SSE stream frame by frame and updates the DOM on every animation frame. Reasoning deltas stream into a live 🧠 bubble (`reasoning_content` for chat-completions, `response.reasoning_*` deltas for the Responses API); text deltas stream into the live assistant bubble; tool-call fragments are merged by index as they arrive. When the stream ends, the accumulated pieces are turned back into a provider-shaped payload so the shared agent loop consumes them unchanged.

### Cookie session

The document is served at **`/app`** (see `vercel.json` redirects/rewrites and `dev.js`), so session cookies with `Path=/app` are never sent to `/api/*`. On every meaningful change the client mirrors `{mode, histories, feed}` into up to three `rockyai_sc*` chunk cookies (1 year, `SameSite=Lax`, `Secure` on https). If `localStorage` was cleared, the next boot restores the conversation from those cookies and mirrors it back. Settings and workspace files stay in `localStorage` only.

### GitHub connector

Enable it in **Pengaturan → Connector**, press **Hubungkan GitHub** (OAuth), and optionally set a default `owner/repo` and ref. A personal access token field is still available under *Alternatif* for deployments without an OAuth App. The sidebar panel loads the file tree through `/api/github`; clicking a file opens a read-only viewer with *Salin ke workspace*. When enabled, the agent additionally receives `github_list_files`, `github_read_file`, and `github_search` tools — executed by the browser against the same proxy, with output size-capped like workspace tools.

### Why the workspace is virtual

Vercel functions run on read-only, ephemeral sandboxes: a shell tool or real filesystem would be misleading and unsafe. The agent therefore operates on an in-memory file map that lives in your browser (persisted in `localStorage`, ~1.5 MB cap). You can create/edit/download files yourself from the sidebar; the agent asks for approval before touching them. There is deliberately **no `run_command` tool** in the web app.

## Web settings

| Group | Fields |
| --- | --- |
| Provider & model | Preset, endpoint, API style (`chat-completions`, `responses`, `completions`), model (+ fetch list), API key, access token |
| Generation | Temperature, max tokens, timeout (ms), agent turn limit (1–30) |
| Agent | Approval mode (*ask* / *auto*), extra system instructions, extra HTTP headers |
| Connector | GitHub on/off, Login dengan GitHub (OAuth) / Putuskan, default repo, default ref, fallback PAT |
| Data | Clear conversation, empty workspace, reset settings |

API keys entered in the UI are stored in `localStorage` on your device and sent only to your own deployment's `/api/*` functions, which forward them to the provider for that single request. Nothing is logged or stored server-side.

## Development notes

- `dev.js` serves the static site and dynamically imports `api/*.js`, so local behavior matches Vercel (including streaming and the `/app` prefix).
- Tests: `npm test` — `test/agent-core.test.js` (tools + loop + GitHub executor), `test/api.test.js` (functions against a local upstream: chat, models, session, github), `test/github-auth.test.js` (OAuth flow against a mock GitHub), `test/protocol.test.js`, `test/stream.test.js`, `test/cookies.test.js`, `test/http.test.js`.
- Security headers and a CSP are set in `vercel.json`.

## License

MIT
