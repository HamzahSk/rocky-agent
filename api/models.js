import { requestApi } from '../lib/http.js';
import { readBody, sendJson, statusFromUpstream } from '../lib/server.js';

/** Proxy for `GET <endpoint>/models` so the settings panel can list models. */
export default async function handler(req, res) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.' });
  let body;
  try {
    body = await readBody(req);
  } catch (error) {
    return sendJson(res, 400, { error: `Invalid JSON body: ${error.message}` });
  }
  const settings = body.settings && typeof body.settings === 'object' ? body.settings : {};
  const endpoint = String(settings.endpoint || process.env.ROCKYAI_ENDPOINT || 'https://api.openai.com/v1').trim();
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    return sendJson(res, 400, { error: 'Endpoint must be a valid http(s) URL.' });
  }
  const apiKey = String(settings.apiKey || '') || process.env.ROCKYAI_API_KEY || process.env.OPENAI_API_KEY || '';
  const base = url.toString().replace(/\/+$/, '').replace(/\/(chat\/completions|completions|responses)$/, '');
  const modelsUrl = `${base}/models`;
  try {
    const result = await requestApi({ url: modelsUrl, method: 'GET', api: 'custom', apiKey, timeout: 20000, stream: false });
    return sendJson(res, 200, { data: result.data });
  } catch (error) {
    return sendJson(res, statusFromUpstream(error.message), { error: error.message });
  }
}
