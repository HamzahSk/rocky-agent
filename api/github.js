import { requestApi } from '../lib/http.js';
import { readBody, sendJson, statusFromUpstream } from '../lib/server.js';
import { readGithubSession } from '../lib/github-oauth.js';

const ACTIONS = new Set(['repo', 'tree', 'file', 'search', 'repos']);
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

function githubBase() {
  return (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
}

function commonHeaders(token) {
  return {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'rockyai-web',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function encodeContentPath(path) {
  return String(path).split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

/**
 * Read-only GitHub proxy so the browser (and the agent) can browse repos
 * without CORS issues and without exposing the token to third parties.
 * Token priority: GitHub OAuth session cookie (api/github-auth.js) →
 * settings.token (legacy PAT) → GITHUB_TOKEN env.
 * Body: { settings: { token? }, action: repo|tree|file|search|repos, repo, path?, ref?, query? }
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: `Invalid JSON body: ${error.message}` });
  }
  const settings = body.settings && typeof body.settings === 'object' ? body.settings : {};
  const action = String(body.action || '');
  if (!ACTIONS.has(action)) return sendJson(res, 400, { error: 'Unknown GitHub action.' });

  const oauth = readGithubSession(req);
  const token = oauth?.token || String(settings.token || '') || process.env.GITHUB_TOKEN || '';
  const headers = commonHeaders(token);
  const base = githubBase();

  if (action === 'repos') {
    if (!token) return sendJson(res, 401, { error: 'Hubungkan akun GitHub dulu (Pengaturan → Connector).' });
    try {
      const result = await requestApi({
        url: `${base}/user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member`,
        method: 'GET', api: 'custom', headers, timeout: 20000, stream: false,
      });
      const repos = (Array.isArray(result.data) ? result.data : []).map((item) => ({
        full_name: item.full_name,
        private: Boolean(item.private),
        default_branch: item.default_branch || 'main',
      }));
      return sendJson(res, 200, { data: { repos } });
    } catch (error) {
      return sendJson(res, statusFromUpstream(error.message), { error: error.message });
    }
  }

  const repo = String(body.repo || '').trim();
  if (!REPO_RE.test(repo)) return sendJson(res, 400, { error: 'repo must look like owner/name.' });
  if (action === 'search' && !token) {
    return sendJson(res, 401, { error: 'GitHub code search requires a signed-in GitHub account. Connect it in Settings → Connector.' });
  }

  let url;
  if (action === 'repo') {
    url = `${base}/repos/${repo}`;
  } else if (action === 'tree') {
    let ref = String(body.ref || '').trim();
    if (!ref) {
      try {
        const meta = await requestApi({ url: `${base}/repos/${repo}`, method: 'GET', api: 'custom', headers, timeout: 20000, stream: false });
        ref = String(meta.data?.default_branch || 'main');
      } catch (error) {
        return sendJson(res, statusFromUpstream(error.message), { error: error.message });
      }
    }
    url = `${base}/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
  } else if (action === 'file') {
    const path = String(body.path || '').trim();
    if (!path || path.includes('..')) return sendJson(res, 400, { error: 'A file path inside the repository is required.' });
    const ref = String(body.ref || '').trim();
    url = `${base}/repos/${repo}/contents/${encodeContentPath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`;
  } else {
    const query = String(body.query || '').trim();
    if (!query) return sendJson(res, 400, { error: 'query must not be empty.' });
    const scoped = `${query} repo:${repo}`;
    url = `${base}/search/code?q=${encodeURIComponent(scoped)}`;
  }

  try {
    const result = await requestApi({ url, method: 'GET', api: 'custom', headers, timeout: 25000, stream: false });

    if (action === 'repo') {
      const data = result.data || {};
      return sendJson(res, 200, {
        data: {
          full_name: data.full_name || repo,
          default_branch: data.default_branch || 'main',
          description: data.description || '',
          private: Boolean(data.private),
          html_url: data.html_url || `https://github.com/${repo}`,
          stargazers_count: data.stargazers_count ?? 0,
        },
      });
    }

    if (action === 'tree') {
      const entries = (Array.isArray(result.data?.tree) ? result.data.tree : [])
        .filter((item) => item && (item.type === 'blob' || item.type === 'tree'))
        .slice(0, 3000)
        .map((item) => ({ path: item.path, type: item.type, size: item.size ?? 0 }));
      return sendJson(res, 200, { data: { truncated: Boolean(result.data?.truncated), entries } });
    }

    if (action === 'file') {
      if (Array.isArray(result.data)) {
        return sendJson(res, 400, { error: 'That path is a directory, not a file.' });
      }
      if (result.data && typeof result.data === 'object' && typeof result.data.content === 'string') {
        const content = Buffer.from(result.data.content.replace(/\n/g, ''), 'base64').toString('utf8');
        return sendJson(res, 200, { data: { path: result.data.path, content, size: result.data.size ?? content.length, sha: result.data.sha } });
      }
      // Large files come back without content — retry with the raw media type.
      const raw = await requestApi({
        url,
        method: 'GET',
        api: 'custom',
        headers: { ...headers, Accept: 'application/vnd.github.raw+json' },
        timeout: 25000,
        stream: false,
      });
      const content = typeof raw.data === 'string' ? raw.data : JSON.stringify(raw.data);
      return sendJson(res, 200, { data: { path: String(body.path), content, size: content.length, sha: '' } });
    }

    const items = (Array.isArray(result.data?.items) ? result.data.items : []).slice(0, 60).map((item) => ({
      path: item.path,
      repository: item.repository?.full_name || repo,
      sha: item.sha,
    }));
    return sendJson(res, 200, { data: { total_count: result.data?.total_count ?? items.length, items } });
  } catch (error) {
    return sendJson(res, statusFromUpstream(error.message), { error: error.message });
  }
}
