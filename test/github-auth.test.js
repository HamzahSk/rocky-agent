import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import authHandler from '../api/github-auth.js';
import githubHandler from '../api/github.js';
import { GH_COOKIE, GH_STATE_COOKIE, seal, unseal } from '../lib/github-app.js';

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

function req(url, { method = 'GET', cookie = '', body } = {}) {
  return { method, url, headers: { host: 'rocky.test', 'x-forwarded-proto': 'https', cookie }, body };
}

function setCookies(res) {
  const value = res.headers['set-cookie'];
  return Array.isArray(value) ? value : value ? [value] : [];
}

function cookieValue(res, name) {
  const line = setCookies(res).filter((item) => item.startsWith(`${name}=`)).at(-1);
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

const APP_ENV = {
  GITHUB_APP_CLIENT_ID: 'Iv1.cid',
  GITHUB_APP_CLIENT_SECRET: 'csecret',
  GITHUB_APP_SLUG: 'rockyai-test',
  GITHUB_CLIENT_ID: undefined,
  GITHUB_CLIENT_SECRET: undefined,
  GITHUB_TOKEN: undefined,
  ROCKYAI_SESSION_SECRET: undefined,
  GITHUB_APP_REDIRECT_URI: undefined,
  GITHUB_OAUTH_REDIRECT_URI: undefined,
};

/** Minimal fake of github.com + api.github.com for the GitHub App flow. */
async function withMockGithub(callback) {
  const seen = [];
  let tokenCounter = 0;
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString();
      const body = raw ? JSON.parse(raw) : null;
      seen.push({ url: request.url, method: request.method, auth: request.headers.authorization, body });
      response.setHeader('Content-Type', 'application/json');
      const send = (data, status = 200) => { response.statusCode = status; response.end(JSON.stringify(data)); };
      if (request.url === '/login/oauth/access_token') {
        if (body.grant_type === 'refresh_token') {
          if (body.refresh_token !== 'ghr_valid') return send({ error: 'bad_refresh_token' });
          tokenCounter += 1;
          return send({ access_token: `ghu_refreshed${tokenCounter}`, expires_in: 28800, refresh_token: 'ghr_valid', refresh_token_expires_in: 15897600 });
        }
        if (body.code !== 'good-code') return send({ error: 'bad_verification_code', error_description: 'The code is incorrect.' });
        return send({ access_token: 'ghu_first', expires_in: 28800, refresh_token: 'ghr_valid', refresh_token_expires_in: 15897600, token_type: 'bearer', scope: '' });
      }
      if (request.url === '/user') return send({ login: 'octo', avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4' });
      if (request.url.startsWith('/user/installations?')) {
        return send({ total_count: 1, installations: [{ id: 42, account: { login: 'octo-org' }, repository_selection: 'selected' }] });
      }
      if (request.url.startsWith('/user/installations/42/repositories')) {
        return send({ total_count: 2, repositories: [
          { full_name: 'octo-org/web', private: true, default_branch: 'main' },
          { full_name: 'octo-org/api', private: false, default_branch: 'dev' },
        ] });
      }
      if (request.url === '/repos/octo-org/web') return send({ full_name: 'octo-org/web', default_branch: 'main', private: true });
      if (request.url === '/applications/Iv1.cid/token' && request.method === 'DELETE') { response.statusCode = 204; return response.end(); }
      send({ message: 'Not Found' }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    await withEnv({ ...APP_ENV, GITHUB_OAUTH_BASE: base, GITHUB_API_BASE: base }, () => callback({ base, seen }));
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

test('status reports an unconfigured GitHub App and flows bounce back to the app', async () => {
  await withEnv({ ...APP_ENV, GITHUB_APP_CLIENT_ID: undefined, GITHUB_APP_CLIENT_SECRET: undefined }, async () => {
    const status = makeRes();
    await authHandler(req('/api/github-auth?action=status'), status);
    assert.deepEqual(
      { configured: status.json.configured, connected: status.json.connected, installUrl: status.json.installUrl },
      { configured: false, connected: false, installUrl: null },
    );
    for (const action of ['login', 'install']) {
      const res = makeRes();
      await authHandler(req(`/api/github-auth?action=${action}`), res);
      assert.equal(res.statusCode, 302);
      assert.match(res.headers.location, /^\/app\?github=error/);
    }
  });
});

test('install redirects to the GitHub App installation page with a CSRF state', async () => {
  await withMockGithub(async ({ base }) => {
    const res = makeRes();
    await authHandler(req('/api/github-auth?action=install'), res);
    assert.equal(res.statusCode, 302);
    const url = new URL(res.headers.location);
    assert.equal(`${url.origin}${url.pathname}`, `${base}/apps/rockyai-test/installations/new`);
    assert.equal(url.searchParams.get('state'), cookieValue(res, GH_STATE_COOKIE));
    assert.match(setCookies(res)[0], /Path=\/api\/github-auth; HttpOnly; SameSite=Lax; Max-Age=600; Secure/);
  });
});

test('full GitHub App flow: login → callback → status → installation repos → proxy → setup → logout', async () => {
  await withMockGithub(async ({ base, seen }) => {
    const login = makeRes();
    await authHandler(req('/api/github-auth?action=login'), login);
    const authorize = new URL(login.headers.location);
    assert.equal(`${authorize.origin}${authorize.pathname}`, `${base}/login/oauth/authorize`);
    assert.equal(authorize.searchParams.get('client_id'), 'Iv1.cid');
    assert.equal(authorize.searchParams.get('redirect_uri'), 'https://rocky.test/api/github-auth');
    assert.equal(authorize.searchParams.has('scope'), false, 'GitHub Apps use app permissions, not scopes');
    const state = authorize.searchParams.get('state');
    const stateCookie = `${GH_STATE_COOKIE}=${state}`;

    const forged = makeRes();
    await authHandler(req('/api/github-auth?code=good-code&state=nope', { cookie: stateCookie }), forged);
    assert.match(forged.headers.location, /github=error/);
    assert.equal(seen.length, 0, 'a forged state must not reach GitHub');

    const badCode = makeRes();
    await authHandler(req(`/api/github-auth?code=bad&state=${state}`, { cookie: stateCookie }), badCode);
    assert.match(new URL(badCode.headers.location, 'https://x').searchParams.get('reason'), /code is incorrect/);

    const callback = makeRes();
    await authHandler(req(`/api/github-auth?code=good-code&state=${state}`, { cookie: stateCookie }), callback);
    assert.equal(callback.headers.location, '/app?github=connected');
    const sealed = cookieValue(callback, GH_COOKIE);
    assert.ok(sealed && !sealed.includes('ghu_') && !sealed.includes('ghr_'), 'tokens must be encrypted');
    assert.equal(unseal(sealed, 'csecret').refresh, 'ghr_valid');
    const cookie = `${GH_COOKIE}=${sealed}`;

    const status = makeRes();
    await authHandler(req('/api/github-auth?action=status', { cookie }), status);
    assert.equal(status.json.connected, true);
    assert.equal(status.json.login, 'octo');
    assert.equal(status.json.installUrl, `${base}/apps/rockyai-test/installations/new`);

    const repos = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', cookie, body: { action: 'repos' } }), repos);
    assert.equal(repos.statusCode, 200);
    assert.deepEqual(repos.json.data.repos.map((repo) => repo.full_name), ['octo-org/api', 'octo-org/web']);
    assert.deepEqual(repos.json.data.installations, [{ id: 42, account: 'octo-org', selection: 'selected' }]);
    assert.equal(seen.at(-1).auth, 'Bearer ghu_first');

    // A stale token sent by an old client never wins over the GitHub App session.
    const meta = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', cookie, body: { action: 'repo', repo: 'octo-org/web', settings: { token: 'ghp_old' } } }), meta);
    assert.equal(meta.statusCode, 200);
    assert.equal(seen.at(-1).auth, 'Bearer ghu_first');

    const setup = makeRes();
    await authHandler(req('/api/github-auth?installation_id=42&setup_action=update', { cookie }), setup);
    assert.equal(setup.headers.location, '/app?github=installed');

    const logout = makeRes();
    await authHandler(req('/api/github-auth?action=logout', { method: 'POST', cookie }), logout);
    assert.equal(logout.statusCode, 200);
    assert.match(setCookies(logout).at(-1), new RegExp(`^${GH_COOKIE}=; Path=/api; HttpOnly; SameSite=Lax; Max-Age=0`));
    const revoke = seen.find((item) => item.method === 'DELETE');
    assert.equal(revoke.body.access_token, 'ghu_first');
    assert.match(revoke.auth, /^Basic /);
  });
});

test('expired user-to-server tokens are refreshed transparently; dead refresh tokens sign out', async () => {
  await withMockGithub(async ({ seen }) => {
    const expired = seal({ token: 'ghu_old', refresh: 'ghr_valid', exp: Date.now() - 1000, rexp: Date.now() + 86400000, login: 'octo', avatar: '' }, 'csecret');
    const res = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', cookie: `${GH_COOKIE}=${expired}`, body: { action: 'repo', repo: 'octo-org/web' } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(seen.at(-1).auth, 'Bearer ghu_refreshed1');
    const renewed = unseal(cookieValue(res, GH_COOKIE), 'csecret');
    assert.equal(renewed.token, 'ghu_refreshed1');
    assert.equal(renewed.login, 'octo');
    assert.ok(renewed.exp > Date.now());

    const dead = seal({ token: 'ghu_old', refresh: 'ghr_revoked', exp: Date.now() - 1000, login: 'octo' }, 'csecret');
    const status = makeRes();
    await authHandler(req('/api/github-auth?action=status', { cookie: `${GH_COOKIE}=${dead}` }), status);
    assert.equal(status.json.connected, false);
    assert.match(setCookies(status).at(-1), /Max-Age=0/);
  });
});

test('setup and install-time callbacks without our state restart a proper sign-in', async () => {
  await withMockGithub(async () => {
    const setup = makeRes();
    await authHandler(req('/api/github-auth?installation_id=42&setup_action=install'), setup);
    assert.equal(setup.headers.location, '/api/github-auth?action=login');

    const requested = makeRes();
    await authHandler(req('/api/github-auth?setup_action=request'), requested);
    assert.equal(requested.headers.location, '/app?github=requested');

    const stateless = makeRes();
    await authHandler(req('/api/github-auth?code=good-code&installation_id=42&setup_action=install'), stateless);
    assert.equal(stateless.headers.location, '/api/github-auth?action=login');
  });
});

test('repos action requires a connected GitHub App session', async () => {
  await withMockGithub(async () => {
    const res = makeRes();
    await githubHandler(req('/api/github', { method: 'POST', body: { action: 'repos' } }), res);
    assert.equal(res.statusCode, 401);
  });
});
