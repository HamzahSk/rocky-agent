// GitHub OAuth App helpers (Node-only, used by api/github-auth.js and api/github.js).
// The access token never reaches the browser: it lives in an AES-256-GCM
// encrypted, httpOnly cookie scoped to /api.
import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseCookieHeader } from './cookies.js';

export const GH_COOKIE = 'rockyai_gh';
export const GH_STATE_COOKIE = 'rockyai_gh_state';
export const GH_COOKIE_PATH = '/api';
export const GH_COOKIE_MAX_AGE = 60 * 60 * 24 * 30; // 30 days
const STATE_MAX_AGE = 600;

export function oauthConfig(env = process.env) {
  const clientId = String(env.GITHUB_CLIENT_ID || '').trim();
  const clientSecret = String(env.GITHUB_CLIENT_SECRET || '').trim();
  return {
    configured: Boolean(clientId && clientSecret),
    clientId,
    clientSecret,
    scope: String(env.GITHUB_OAUTH_SCOPE || 'repo read:user').trim(),
    redirectUri: String(env.GITHUB_OAUTH_REDIRECT_URI || '').trim(),
    oauthBase: String(env.GITHUB_OAUTH_BASE || 'https://github.com').replace(/\/+$/, ''),
    apiBase: String(env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, ''),
    secret: String(env.ROCKYAI_SESSION_SECRET || '').trim() || clientSecret,
  };
}

function keyFrom(secret) {
  if (!secret) throw new Error('No secret available to encrypt the GitHub session.');
  return createHash('sha256').update(`rockyai-gh:${secret}`).digest();
}

/** Encrypt a JSON-serializable value into a cookie-safe base64url string. */
export function seal(value, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secret), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

/** Inverse of seal. Returns null for tampered, malformed, or foreign values. */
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

export function isHttps(req) {
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  if (proto) return proto === 'https';
  return Boolean(req.socket?.encrypted);
}

export function requestOrigin(req) {
  const host = String(req.headers?.['x-forwarded-host'] || req.headers?.host || 'localhost').split(',')[0].trim();
  return `${isHttps(req) ? 'https' : 'http'}://${host}`;
}

export function redirectUriFor(req, config = oauthConfig()) {
  return config.redirectUri || `${requestOrigin(req)}/api/github-auth`;
}

export function cookieString(name, value, { path = GH_COOKIE_PATH, maxAge, secure = false } = {}) {
  const parts = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax'];
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function newState() {
  return randomBytes(18).toString('base64url');
}

export function statesMatch(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

export const STATE_COOKIE_MAX_AGE = STATE_MAX_AGE;

/** Read the OAuth session ({ token, login, avatar, scope }) from the request cookies. */
export function readGithubSession(req, config = oauthConfig()) {
  if (!config.secret) return null;
  const value = parseCookieHeader(req.headers?.cookie)[GH_COOKIE];
  if (!value) return null;
  const session = unseal(value, config.secret);
  if (!session || typeof session.token !== 'string' || !session.token) return null;
  return session;
}
