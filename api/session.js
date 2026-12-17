import { randomUUID } from 'node:crypto';
import { parseCookieHeader } from '../lib/cookies.js';
import { sendJson } from '../lib/server.js';

const SAFE_SID = /^[A-Za-z0-9_-]{8,64}$/;

/**
 * Issues the httpOnly session cookie (`rockyai_sid`) that identifies this
 * browser session to the serverless functions. The conversation itself lives
 * in path-scoped session cookies + localStorage (see lib/cookies.js).
 */
export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.' });
  const existing = parseCookieHeader(req.headers.cookie).rockyai_sid;
  let sid = SAFE_SID.test(existing || '') ? existing : null;
  if (!sid) {
    sid = randomUUID().replace(/-/g, '');
    const attributes = [`rockyai_sid=${sid}`, 'Path=/', `Max-Age=${60 * 60 * 24 * 365}`, 'SameSite=Lax', 'HttpOnly'];
    if (req.headers['x-forwarded-proto'] === 'https') attributes.push('Secure');
    res.setHeader('Set-Cookie', attributes.join('; '));
  }
  return sendJson(res, 200, { ok: true, sid });
}
