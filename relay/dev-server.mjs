// Run Chart Desk on your own computer: serves the page and the relay together.
//
//   EODHD_API_TOKEN=your-key node charts/relay/dev-server.mjs
//
// then open http://localhost:8787, choose "EODHD through your relay" in
// Settings, leave the address empty and use the access key "local" (or set
// ACCESS_KEY). Needs Node 20 or newer; nothing to install.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './worker.js';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const PORT = Number(process.env.PORT || 8787);
const env = {
  EODHD_API_TOKEN: process.env.EODHD_API_TOKEN || '',
  ACCESS_KEY: process.env.ACCESS_KEY || 'local',
  ALLOWED_ORIGINS: process.env.ALLOWED_ORIGINS || '',
  ALPACA_KEY_ID: process.env.ALPACA_KEY_ID || '',
  ALPACA_SECRET_KEY: process.env.ALPACA_SECRET_KEY || '',
  SEC_CONTACT: process.env.SEC_CONTACT || '',
};
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };

if (!env.EODHD_API_TOKEN) console.warn('EODHD_API_TOKEN is not set: only the sample data will work.');

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname.startsWith('/api/') || url.pathname === '/usage' || url.pathname === '/ext' || url.pathname === '/bars' || url.pathname === '/news' || url.pathname === '/snap') { // the relay's routes
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const out = await worker.fetch(new Request(url, { method: req.method, headers }), env, {});
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
    return;
  }
  const path = normalize(join(ROOT, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
  if (!path.startsWith(ROOT + sep)) { res.writeHead(403).end(); return; }
  try {
    const body = await readFile(path);
    res.writeHead(200, { 'Content-Type': TYPES[extname(path)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
  }
}).listen(PORT, () => console.log(`Chart Desk: http://localhost:${PORT}  (access key: ${env.ACCESS_KEY})`));
