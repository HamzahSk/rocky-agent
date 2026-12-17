import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import authHandler from '../api/github-auth.js';
import githubHandler from '../api/github.js';
import { GH_COOKIE, GH_STATE_COOKIE, seal, unseal } from '../lib/github-oauth.js';

function makeRes() {
  return {
    statusCode: 200,
    headers: {},
    chunks: [],
    writableEnded: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
    end(chunk) { if (chunk != null) this.chunks.push(String(chunk)); this.writableEnded = true; },
    get text() { return this.chunks.join(''); },
    get json() { return JSON.parse(this.text); },
  };
}

function req(url, { method = 'GET', cookie = '', body, headers = {} } = {}) {
  return { method, url, headers: { host: 'rocky.test', 'x-forwarded-proto': 'https', cookie, ...headers }, body };
}

function setCookies(res) {
  const value = res.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}

function cookieValue(res, name) {
  const line = setCookies(res).find((item) => item.startsWith(`${name}=`));
  return line ? line.slice(name.length + 1).split(';')[0] : undefined;
}

async function withEnv(vars, callback) {
  const saved = {};
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try { await callback(); } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function withMockGithub(callback) {
  const seen = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
      seen.push({ url: request.url, method: request.method, auth: request.headers.authorization, body });
      response.setHeader('Content-Type', 'application/json');
      if (request.url === '/login/oauth/access_token') {
        if (body.code !== 'good-code') return response.end(JSON.stringify({ error: 'bad_verification_code', error_description: 'The code is incorrect.' }));
        return response.end(JSON.stringify({ access_token: 'gho_oauth', scope: 'repo,read:user', token_type: 'bearer' }));
      }
      if (request.url === '/user') return response.end(JSON.stringify({ login: 'octo', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' }));
      if (request.url.startsWith('/user/repos')) return response.end(JSON.stringify([{ full_name: 'octo/private', private: true, default_branch: 'dev' }]));
      if (request.url === '/repos/octo/private') return response.end(JSON.stringify({ full_name: 'octo/private', default_branch: 'dev', private: true }));
      response.statusCode = 404;
      response.end(JSON.stringify({ message: 'Not Found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await withEnv({
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'csecret',
      GITHUB_OAUTH_BASE: base,
      GITHUB_API_BASE: base,
      GITHUB_TOKEN: undefined,
      ROCKYAI_SESSION_SECRET: undefined,
      GITHUB_OAUTH_REDIRECT_URI: undefined,
    }, () => callback({ base, seen }));
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('seal/unseal round-trips and rejects tampering or a wrong secret', () => {
  const sealed = seal({ token: 'abc', login: 'me' }, 's1');
  assert.deepEqual(unseal(sealed, 's1'), { token: 'abc', login: 'me' });
  assert.equal(unseal(sealed, 's2'), null);
  const tampered = `${sealed.slice(0, -2)}${sealed.endsWith('AA') ? 'BB' : 'AA'}`;
  assert.equal(unseal(tampered, 's1'), null);
  assert.equal(unseal('garbage', 's1'), null);
});

test('status reports unconfigured OAuth and login bounces back to the app', async () => {
  await withEnv({ GITHUB_CLIENT_ID: undefined, GITHUB_CLIENT_SECRET: undefined }, async () => {
    const status = makeRes();
    await authHandler(req('/api/github-auth?action=status'), status);
    assert.equal(status.statusCode, 200);
    assert.equal(status.json.configured, false);
    assert.equal(status.json.connected, false);

    const login = makeRes();
    await authHandler(req('/api/github-auth?action=login'), login);
    assert.equal(login.statusCode, 302);
    assert.match(login.headers.location, /^\/app\?github=error/);
  });
});

test('full OAuth flow: login → callback → status → proxy uses the session token → logout', async () => {
  await withMockGithub(async ({ base, seen }) => {
    const login = makeRes();
    await authHandler(req('/api/github-auth?action=login'), login);
    assert.equal(login.statusCode, 302);
    const authorize = new URL(login.headers.location);
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${base}/login/oauth/authorize`);
    assert.equal(authorize.searchParams.get('client_id'), 'cid');
    assert.equal(authorize.searchParams.get('redirect_uri'), 'https://rocky.test/api/github-auth');
    const state = authorize.searchParams.get('state');
    assert.ok(state && state.length >= 20);
    assert.equal(cookieValue(login, GH_STATE_COOKIE), state);
    assert.match(setCookies(login)[0], /HttpOnly/);
    assert.match(setCookies(login)[0], /Secure/);

    // Wrong state is rejected without talking to GitHub.
    const forged = makeRes();
    await authHandler(req(`/api/github-auth?code=good-code&state=nope`, { cookie: `${GH_STATE_COOKIE}=${state}` }), forged);
    assert.match(forged.headers.location, /github=error/);
    assert.equal(seen.length, 0);

    // Bad code surfaces GitHub's error.
    const badCode = makeRes();
    await authHandler(req(`/api/github-auth?code=bad&state=${state}`, { cookie: `${GH_STATE_COOKIE}=${state}` }), badCode);
    assert.match(new URL(badCode.headers.location, 'https://x').searchParams.get('reason'), /code is incorrect/);

    const callback = makeRes();
    await authHandler(req(`/api/github-auth?code=good-code&state=${state}`, { cookie: `${GH_STATE_COOKIE}=${state}` }), callback);
    assert.equal(callback.statusCode, 302);
    assert.equal(callback.headers.location, '/app?github=connected');
    const exchange = seen.find((item) => item.url === '/login/oauth/access_token' && item.body.code === 'good-code');
    assert.equal(exchange.body.client_secret, 'csecret');
    const session = cookieValue(callback, GH_COOKIE);
    assert.ok(session);
    assert.ok(!session.includes('gho_oauth'), 'token must be encrypted');
    assert.match(setCookies(callback).find((line) => line.startsWith(`${GH_COOKIE}=`)), /Path=\/api; HttpOnly/);

    const cookie = `${GH_COOKIE}=${session}`;
    const status = makeRes();
    await authHandler(req('/api/github-auth?action=status', { cookie }), status);
    assert.deepEqual(
      { connected: status.json.connected, login: status.json.login },
      { connected: true, login: 'octo' },
    );

    const repos = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', cookie, body: { action: 'repos', settings: {} } }), repos);
    assert.equal(repos.statusCode, 200);
    assert.deepEqual(repos.json.data.repos, [{ full_name: 'octo/private', private: true, default_branch: 'dev' }]);
    assert.equal(seen.at(-1).auth, 'Bearer gho_oauth');

    // OAuth token wins over a stale browser PAT.
    const meta = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', cookie, body: { action: 'repo', repo: 'octo/private', settings: { token: 'ghp_old' } } }), meta);
    assert.equal(meta.statusCode, 200);
    assert.equal(seen.at(-1).auth, 'Bearer gho_oauth');

    const logout = makeRes();
    await authHandler(req('/api/github-auth?action=logout', { method: 'POST', cookie }), logout);
    assert.equal(logout.statusCode, 200);
    assert.match(setCookies(logout)[0], new RegExp(`^${GH_COOKIE}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0`));
  });
});

test('repos action requires a signed-in account', async () => {
  await withMockGithub(async () => {
    const res = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', body: { action: 'repos', settings: {} } }), res);
    assert.equal(res.statusCode, 401);
  });
});
