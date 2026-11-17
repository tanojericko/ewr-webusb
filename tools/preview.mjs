// Serves dist/ on http://localhost:8080 with Brotli/gzip, close to how Cloudflare Pages serves it.
// Run `npm run build` first. Local testing only.

import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { join, extname, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const PORT = Number(process.env.PORT) || 8080;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.txt': 'text/plain; charset=utf-8',
};
const COMPRESS = new Set(['.html', '.js', '.css', '.json', '.svg', '.txt']);

if (!existsSync(DIST)) { console.error('dist/ not found. Run `npm run build` first.'); process.exit(1); }

createServer((req, res) => {
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
  if (path === '' || path === '.') path = 'index.html';
  const file = join(DIST, path);
  if (!file.startsWith(DIST) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end('Not found'); return; }
  const ext = extname(file);
  let body = readFileSync(file);
  const headers = { 'Content-Type': TYPES[ext] || 'application/octet-stream', Vary: 'Accept-Encoding' };
  const accept = req.headers['accept-encoding'] || '';
  if (COMPRESS.has(ext) && /\bbr\b/.test(accept)) { body = brotliCompressSync(body); headers['Content-Encoding'] = 'br'; }
  else if (COMPRESS.has(ext) && /\bgzip\b/.test(accept)) { body = gzipSync(body); headers['Content-Encoding'] = 'gzip'; }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers).end(body);
}).listen(PORT, '127.0.0.1', () => console.log(`Serving dist/ on http://localhost:${PORT}  (Ctrl+C to stop)`));
