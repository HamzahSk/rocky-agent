// GitHub App helpers (Node-only, used by api/github-auth.js and api/github.js).
//
// RockyAI connects to GitHub as a **GitHub App** — no personal access token:
//   1. the user installs the app on the account/org and picks which repositories
//      it may read (fine-grained, read-only permissions);
//   2. the user signs in through the app's "user authorization" flow, which
//      yields a short-lived user-to-server token (ghu_…, 8 h) + refresh token.
// Both tokens live only server-side, AES-256-GCM encrypted in an httpOnly
// cookie scoped to /api, and are refreshed transparently when they expire.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseCookieHeader } from './cookies.js';

export const GH_COOKIE = 'rockyai_gh';
export const GH_STATE_COOKIE = 'rockyai_gh_state';
export const GH_COOKIE_PATH = '/api';
export const GH_COOKIE_MAX_AGE = 60 * 60 * 24 * 180; // refresh tokens last ~6 months
export const STATE_COOKIE_MAX_AGE = 600;
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

export function appConfig(env = process.env) {
  const clientId = String(env.GITHUB_APP_CLIENT_ID || env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = String(env.GITHUB_APP_CLIENT_SECRET || env.GITHUB_CLIENT_SECRET || '').trim();
  const slug = String(env.GITHUB_APP_SLUG || '').trim().toLowerCase();
  const webBase = String(env.GITHUB_OAUTH_BASE || 'https://github.com').replace(/\/+$/, '');
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    slug: /^[a-z0-9-]{1,100}$/.test(slug) ? slug : '',
    redirectUri: String(env.GITHUB_APP_REDIRECT_URI || env.GITHUB_OAUTH_REDIRECT_URI || '').trim(),
    webBase,
    apiBase: String(env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
    secret: String(env.ROCKYAI_SESSION_SECRET || '').trim() || clientSecret,
  };
}

/** Public URL where users install the app / change which repos it can read. */
export function installUrlFor(config = appConfig()) {
  return config.slug ? `${config.webBase}/apps/${config.slug}/installations/new` : '';
}

/* ---------------- encrypted cookie ---------------- */
function keyFrom(secret) {
  if (!secret) throw new Error('No secret available to encrypt the GitHub session.');
  return createHash('sha256').update(`rockyai-gh:${secret}`).digest();
}

export function seal(value, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

export function unseal(text, secret) {
  try {
    const raw = Buffer.from(String(text || ''), 'base64url');
    if (raw.length < 29) return null;
    const decipher = createDecipheriv('aes-256-gcm', keyFrom(secret), raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    return JSON.parse(plain);
  } catch {
    return null;
  }
}

/* ---------------- request helpers ---------------- */
export function isHttps(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto) return proto === 'https';
  return Boolean(req.socket?.encrypted);
}

export function requestOrigin(req) {
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost').split(',')[0].trim();
  return `${isHttps(req) ? 'https' : 'http'}://${host}`;
}

export function redirectUriFor(req, config = appConfig()) {
  return config.redirectUri || `${requestOrigin(req)}/api/github-auth`;
}

export function cookieString(name, value, { path = GH_COOKIE_PATH, maxAge, secure = false } = {}) {
  const parts = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax'];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Append a Set-Cookie header without clobbering ones already set. */
export function appendCookie(res, value) {
  const existing = res.getHeader?.('Set-Cookie');
  const list = Array.isArray(existing) ? existing : existing ? [String(existing)] : [];
  res.setHeader('Set-Cookie', [...list, value]);
}

export function newState() {
  return randomBytes(18).toString('base64url');
}

export function statesMatch(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

/* ---------------- GitHub calls ---------------- */
export async function githubJson(url, init = {}) {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20000) });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch { data = { message: text }; }
  if (!response.ok) {
    const error = new Error(data.error_description || data.message || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

export function apiHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'rockyai-web',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

/** POST /login/oauth/access_token (authorization_code or refresh_token grant). */
export async function tokenRequest(config, params) {
  const data = await githubJson(`${config.webBase}/login/oauth/access_token`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'rockyai-web' },
    body: JSON.stringify({ client_id: config.clientId, client_secret: config.clientSecret, ...params }),
  });
  if (data.error || !data.access_token) {
    throw new Error(data.error_description || data.error || 'GitHub did not return an access token.');
  }
  return data;
}

/** Normalize a token response into the stored session shape. */
export function sessionFromToken(data, user = {}, previous = {}) {
  const now = Date.now();
  return {
    token: data.access_token,
    refresh: data.refresh_token || previous.refresh || '',
    exp: data.expires_in ? now + Number(data.expires_in) * 1000 : null,
    rexp: data.refresh_token_expires_in ? now + Number(data.refresh_token_expires_in) * 1000 : (previous.rexp ?? null),
    login: String(user.login || previous.login || ''),
    avatar: String(user.avatar_url || previous.avatar || ''),
  };
}

function readSealedSession(req, config) {
  if (!config.secret) return null;
  const value = parseCookieHeader(req.headers?.cookie)[GH_COOKIE];
  if (!value) return null;
  const session = unseal(value, config.secret);
  if (!session || typeof session.token !== 'string' || !session.token) return null;
  return session;
}

/**
 * Resolve the GitHub App user session for this request. Refreshes an expired
 * (or nearly expired) user-to-server token and re-issues the cookie on `res`.
 * Returns null when signed out, or when the refresh token is gone/expired.
 */
export async function getGithubSession(req, res, config = appConfig()) {
  if (!config.configured) return null;
  const session = readSealedSession(req, config);
  if (!session) return null;
  if (!session.exp || session.exp - REFRESH_MARGIN_MS > Date.now()) return session;
  const secure = isHttps(req);
  if (!session.refresh || (session.rexp && session.rexp < Date.now())) {
    if (res) appendCookie(res, cookieString(GH_COOKIE, '', { maxAge: 0, secure }));
    return null;
  }
  try {
    const data = await tokenRequest(config, { grant_type: 'refresh_token', refresh_token: session.refresh });
    const next = sessionFromToken(data, {}, session);
    if (res) appendCookie(res, cookieString(GH_COOKIE, seal(next, config.secret), { maxAge: GH_COOKIE_MAX_AGE, secure }));
    return next;
  } catch {
    if (res) appendCookie(res, cookieString(GH_COOKIE, '', { maxAge: 0, secure }));
    return null;
  }
}

/** Repositories the signed-in user can reach through the app's installations. */
export async function listInstallationRepos(config, token) {
  const headers = apiHeaders(token);
  const data = await githubJson(`${config.apiBase}/user/installations?per_page=100`, { headers });
  const installations = (Array.isArray(data.installations) ? data.installations : []).slice(0, 20);
  const repos = [];
  const summary = [];
  for (const installation of installations) {
    summary.push({
      id: installation.id,
      account: installation.account?.login || '',
      selection: installation.repository_selection || 'selected',
    });
    for (let page = 1; page <= 3; page += 1) {
      const list = await githubJson(`${config.apiBase}/user/installations/${encodeURIComponent(installation.id)}/repositories?per_page=100&page=${page}`, { headers });
      const items = Array.isArray(list.repositories) ? list.repositories : [];
      for (const repo of items) {
        repos.push({ full_name: repo.full_name, private: Boolean(repo.private), default_branch: repo.default_branch || 'main' });
      }
      if (items.length < 100) break;
    }
  }
  repos.sort((a, b) => a.full_name.localeCompare(b.full_name));
  return { installations: summary, repos };
}

/** Best-effort revocation of a user-to-server token (DELETE /applications/{client_id}/token). */
export async function revokeToken(config, token) {
  try {
    const basic = Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64');
    await fetch(`${config.apiBase}/applications/${encodeURIComponent(config.clientId)}/token`, {
      method: 'DELETE',
      headers: { ...apiHeaders(), Authorization: `Basic ${basic}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(10000),
    });
  } catch { /* the cookie is cleared regardless */ }
}
