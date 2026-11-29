// Local preview: serves the phone app and the API (in-memory data) on http://localhost:8899
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { makeApi } from '../lib/api.mjs';
import { memoryStore } from '../lib/store.mjs';
const api = makeApi(memoryStore(), { origin: 'http://localhost:8899' });
const types = { html: 'text/html', png: 'image/png', webmanifest: 'application/manifest+json' };
http.createServer(async (req, res) => {
  if (req.url.startsWith('/api/')) {
    const chunks = []; for await (const c of req) chunks.push(c);
    const r = await api(new Request('http://localhost:8899' + req.url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }));
    res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer())); return;
  }
  const p = req.url.split('?')[0].split('#')[0];
  try { const f = await readFile(new URL('../public' + (p === '/' ? '/index.html' : p), import.meta.url)); res.writeHead(200, { 'content-type': types[p.split('.').pop()] || 'text/html' }); res.end(f); }
  catch (e) { res.writeHead(404); res.end('not found'); }
}).listen(8899, () => console.log('ready'));
