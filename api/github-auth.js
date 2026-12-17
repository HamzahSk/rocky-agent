import { sendJson } from '../lib/server.js';
import {
  GH_COOKIE,
  GH_COOKIE_MAX_AGE,
  GH_STATE_COOKIE,
  STATE_COOKIE_MAX_AGE,
  cookieString,
  isHttps,
  newState,
  oauthConfig,
  readGithubSession,
  redirectUriFor,
  seal,
  statesMatch,
} from '../lib/github-oauth.js';
import { parseCookieHeader } from '../lib/cookies.js';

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

function redirect(res, location, cookies = []) {
  res.statusCode = 302;
  if (cookies.length) res.setHeader('Set-Cookie', cookies);
  res.setHeader('Location', location);
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}

function backToApp(res, params, cookies = []) {
  const query = new URLSearchParams(params).toString();
  redirect(res, `/app${query ? `?${query}` : ''}`, cookies);
}

async function githubJson(url, init) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!response.ok) throw new Error(data.error_description || data.message || `HTTP ${response.status}`);
  return data;
}

/**
 * GitHub OAuth App flow (no personal access token needed).
 *   GET  /api/github-auth?action=login   → redirect to github.com/login/oauth/authorize
 *   GET  /api/github-auth?code&state     → OAuth callback (set this URL as the app's callback)
 *   GET  /api/github-auth?action=status  → { configured, connected, login, avatar, scope }
 *   POST /api/github-auth?action=logout  → clear the session cookie
 */
export default async function handler(req, res) {
  const config = oauthConfig();
  const params = queryOf(req);
  const action = params.get('action') || (params.has('code') || params.has('error') ? 'callback' : 'status');
  const secure = isHttps(req);

  if (action === 'status') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
    res.setHeader('Cache-Control', 'no-store');
    const session = config.configured ? readGithubSession(req, config) : null;
    return sendJson(res, 200, {
      configured: config.configured,
      connected: Boolean(session),
      login: session?.login || null,
      avatar: session?.avatar || null,
      scope: session?.scope || null,
    });
  }

  if (action === 'logout') {
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
    res.setHeader('Set-Cookie', cookieString(GH_COOKIE, '', { maxAge: 0, secure }));
    return sendJson(res, 200, { ok: true });
  }

  if (action === 'login') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
    if (!config.configured) {
      return backToApp(res, { github: 'error', reason: 'OAuth belum dikonfigurasi (GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET).' });
    }
    const state = newState();
    const authorize = new URL(`${config.oauthBase}/login/oauth/authorize`);
    authorize.searchParams.set('client_id', config.clientId);
    authorize.searchParams.set('redirect_uri', redirectUriFor(req, config));
    authorize.searchParams.set('scope', config.scope);
    authorize.searchParams.set('state', state);
    authorize.searchParams.set('allow_signup', 'false');
    return redirect(res, authorize.toString(), [
      cookieString(GH_STATE_COOKIE, state, { path: STATE_PATH, maxAge: STATE_COOKIE_MAX_AGE, secure }),
    ]);
  }

  if (action === 'callback') {
    if (req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
    const clearState = cookieString(GH_STATE_COOKIE, '', { path: STATE_PATH, maxAge: 0, secure });
    if (!config.configured) return backToApp(res, { github: 'error', reason: 'OAuth belum dikonfigurasi.' }, [clearState]);
    if (params.get('error')) {
      const reason = params.get('error') === 'access_denied' ? 'Akses ditolak di GitHub.' : String(params.get('error_description') || params.get('error')).slice(0, 160);
      return backToApp(res, { github: 'error', reason }, [clearState]);
    }
    const expected = parseCookieHeader(req.headers?.cookie)[GH_STATE_COOKIE];
    if (!statesMatch(params.get('state'), expected)) {
      return backToApp(res, { github: 'error', reason: 'State OAuth tidak cocok — coba hubungkan lagi.' }, [clearState]);
    }
    const code = String(params.get('code') || '');
    if (!code) return backToApp(res, { github: 'error', reason: 'Kode OAuth kosong.' }, [clearState]);
    try {
      const tokenData = await githubJson(`${config.oauthBase}/login/oauth/access_token`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'rockyai-web' },
        body: JSON.stringify({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code,
          redirect_uri: redirectUriFor(req, config),
        }),
      });
      if (tokenData.error || !tokenData.access_token) throw new Error(tokenData.error_description || tokenData.error || 'GitHub tidak mengembalikan access token.');
      const user = await githubJson(`${config.apiBase}/user`, {
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${tokenData.access_token}`,
          'User-Agent': 'rockyai-web',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
      const sealed = seal({
        token: tokenData.access_token,
        login: String(user.login || ''),
        avatar: String(user.avatar_url || ''),
        scope: String(tokenData.scope || ''),
        iat: Date.now(),
      }, config.secret);
      return backToApp(res, { github: 'connected' }, [
        clearState,
        cookieString(GH_COOKIE, sealed, { maxAge: GH_COOKIE_MAX_AGE, secure }),
      ]);
    } catch (error) {
      return backToApp(res, { github: 'error', reason: String(error.message).slice(0, 160) }, [clearState]);
    }
  }

  return sendJson(res, 400, { error: 'Unknown action.' });
}
