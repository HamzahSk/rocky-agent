// Local development server: static site + /api/* serverless functions,
// mirroring how Vercel serves the project. Zero dependencies.
//   node dev.js   →   http://localhost:3000
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

async function serveStatic(pathname, res) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }
  // Never serve dotfiles (.git, .env, …) in development.
  if (rel.split('/').some((segment) => segment.startsWith('.'))) {
    res.writeHead(404).end('Not found');
    return;
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const target = path.resolve(ROOT, `.${rel}`);
  if (target !== ROOT && !target.startsWith(`${ROOT}${path.sep}`)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  let file = target;
  try {
    const info = await stat(file);
    if (info.isDirectory()) file = path.join(file, 'index.html');
  } catch {
    file = path.join(ROOT, 'index.html'); // SPA-style fallback
  }
  try {
    const data = await readFile(file);
    const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': file.endsWith('.html') ? 'no-store' : 'no-cache',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  } catch {
    res.writeHead(404).end('Not found');
  }
}

async function handleApi(pathname, req, res) {
  const name = pathname.slice('/api/'.length).replace(/[^a-z0-9_-]/gi, '');
  if (!name) {
    res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"Not found"}');
    return;
  }
  try {
    const module = await import(pathToFileURL(path.join(ROOT, 'api', `${name}.js`)).href);
    if (typeof module.default !== 'function') throw new Error('Function has no default export.');
    await module.default(req, res);
  } catch (error) {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: error.message }));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (req.method !== 'POST' && req.method !== 'GET') {
        res.writeHead(405).end('Method not allowed');
        return;
      }
      await handleApi(url.pathname, req, res);
      return;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end('Method not allowed');
      return;
    }
    await serveStatic(url.pathname, res);
  } catch (error) {
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Internal error: ${error.message}`);
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`RockyAI web → http://localhost:${PORT}  (Ctrl+C to stop)`);
});
