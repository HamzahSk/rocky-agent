import { sendJson } from '../lib/server.js';
import { parseCookieHeader } from '../lib/cookies.js';
import {
  GH_COOKIE,
  GH_COOKIE_MAX_AGE,
  GH_STATE_COOKIE,
  STATE_COOKIE_MAX_AGE,
  apiHeaders,
  appConfig,
  appendCookie,
  cookieString,
  getGithubSession,
  githubJson,
  installUrlFor,
  isHttps,
  newState,
  redirectUriFor,
  revokeToken,
  seal,
  sessionFromToken,
  statesMatch,
  tokenRequest,
} from '../lib/github-app.js';

const STATE_PATH = '/api/github-auth';

function queryOf(req) {
  if (req.query && typeof req.query === 'object' && Object.keys(req.query).length) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(req.query)) params.set(key, Array.isArray(value) ? value[0] : String(value));
    return params;
  }
  try {
    return new URL(req.url || '/', 'http://localhost').searchParams;
  } catch {
    return new URLSearchParams();
  }
}

function redirect(res, location) {
  res.statusCode = 302;
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

function backToApp(res, params) {
  const query = new URLSearchParams(params).toString();
  redirect(res, `/app${query ? `?${query}` : ''}`);
}

function detectAction(params) {
  if (params.get('action')) return params.get('action');
  if (params.has('code') || params.has('error')) return 'callback';
  if (params.has('installation_id') || params.has('setup_action')) return 'setup';
  return 'status';
}

/** Start a flow on GitHub with a fresh CSRF state cookie. */
function startOnGithub(res, req, url) {
  const state = newState();
  url.searchParams.set('state', state);
  appendCookie(res, cookieString(GH_STATE_COOKIE, state, { path: STATE_PATH, maxAge: STATE_COOKIE_MAX_AGE, secure: isHttps(req) }));
  redirect(res, url.toString());
}

/**
 * GitHub App connector — no personal access token.
 * Configure the GitHub App with BOTH "Callback URL" and "Setup URL" set to
 * https://<host>/api/github-auth.
 *   GET  ?action=install  → github.com/apps/<slug>/installations/new (pick repos)
 *   GET  ?action=login    → app user authorization (user-to-server token)
 *   GET  ?code&state      → authorization callback
 *   GET  ?installation_id&setup_action → post-install setup redirect
 *   GET  ?action=status   → { configured, connected, login, avatar, installUrl }
 *   POST ?action=logout   → revoke token + clear session cookie
 */
export default async function handler(req, res) {
  const config = appConfig();
  const params = queryOf(req);
  const action = detectAction(params);
  const secure = isHttps(req);
  const clearState = () => appendCookie(res, cookieString(GH_STATE_COOKIE, '', { path: STATE_PATH, maxAge: 0, secure }));

  if (action === 'status') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
    res.setHeader('Cache-Control', 'no-store');
    const session = await getGithubSession(req, res, config);
    return sendJson(res, 200, {
      configured: config.configured,
      connected: Boolean(session),
      login: session?.login || null,
      avatar: session?.avatar || null,
      installUrl: config.configured ? installUrlFor(config) || null : null,
    });
  }

  if (action === 'logout') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    const session = await getGithubSession(req, null, config);
    if (session) await revokeToken(config, session.token);
    appendCookie(res, cookieString(GH_COOKIE, '', { maxAge: 0, secure }));
    return sendJson(res, 200, { ok: true });
  }

  if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });

  if (!config.configured) {
    return backToApp(res, { github: 'error', reason: 'GitHub App belum dikonfigurasi di server (GITHUB_APP_CLIENT_ID / GITHUB_APP_CLIENT_SECRET).' });
  }

  if (action === 'login') {
    const authorize = new URL(`${config.webBase}/login/oauth/authorize`);
    authorize.searchParams.set('client_id', config.clientId);
    authorize.searchParams.set('redirect_uri', redirectUriFor(req, config));
    authorize.searchParams.set('allow_signup', 'false');
    return startOnGithub(res, req, authorize);
  }

  if (action === 'install') {
    const installUrl = installUrlFor(config);
    if (!installUrl) return backToApp(res, { github: 'error', reason: 'GITHUB_APP_SLUG belum diatur di server.' });
    return startOnGithub(res, req, new URL(installUrl));
  }

  if (action === 'setup') {
    // Arrives here after installing / changing the repo selection on GitHub.
    if (params.get('setup_action') === 'request') return backToApp(res, { github: 'requested' });
    const session = await getGithubSession(req, res, config);
    if (session) return backToApp(res, { github: 'installed' });
    return redirect(res, '/api/github-auth?action=login');
  }

  if (action === 'callback') {
    if (params.get('error')) {
      clearState();
      const reason = params.get('error') === 'access_denied' ? 'Akses ditolak di GitHub.' : String(params.get('error_description') || params.get('error')).slice(0, 160);
      return backToApp(res, { github: 'error', reason });
    }
    const expected = parseCookieHeader(req.headers?.cookie)[GH_STATE_COOKIE];
    if (!statesMatch(params.get('state'), expected)) {
      clearState();
      // "Request user authorization during installation" can land here without
      // our state — restart a proper sign-in (instant, the user already approved).
      if (params.has('installation_id')) return redirect(res, '/api/github-auth?action=login');
      return backToApp(res, { github: 'error', reason: 'State tidak cocok — coba hubungkan lagi.' });
    }
    clearState();
    const code = String(params.get('code') || '');
    if (!code) return backToApp(res, { github: 'error', reason: 'Kode otorisasi kosong.' });
    try {
      const tokenData = await tokenRequest(config, { code, redirect_uri: redirectUriFor(req, config) });
      const user = await githubJson(`${config.apiBase}/user`, { headers: apiHeaders(tokenData.access_token) });
      const session = sessionFromToken(tokenData, user);
      appendCookie(res, cookieString(GH_COOKIE, seal(session, config.secret), { maxAge: GH_COOKIE_MAX_AGE, secure }));
      return backToApp(res, { github: params.has('installation_id') ? 'installed' : 'connected' });
    } catch (error) {
      return backToApp(res, { github: 'error', reason: String(error.message).slice(0, 160) });
    }
  }

  return sendJson(res, 400, { error: 'Unknown action.' });
}
