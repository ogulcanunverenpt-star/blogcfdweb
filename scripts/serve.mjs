import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const envPath = join(root, '.env');
const mime = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript',
  '.json': 'application/json', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.webp': 'image/webp',
};

async function startupSite() {
  try {
    const text = await readFile(envPath, 'utf8');
    const line = text.split(/\r?\n/).find(item => /^\s*STARTUP_SITE\s*=/.test(item));
    const value = line ? line.replace(/^\s*STARTUP_SITE\s*=\s*/, '').trim().replace(/^['"]|['"]$/g, '') : '';
    if (!value) return '';
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.href : '';
  } catch {
    return '';
  }
}

createServer(async (request, response) => {
  try {
    const requestPath = decodeURIComponent((request.url || '/').split('?')[0]);
    if (requestPath === '/__env') {
      response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(JSON.stringify({ STARTUP_SITE: await startupSite() }));
      return;
    }
    const relative = requestPath === '/' ? '/index.html' : normalize(requestPath);
    const file = resolve(join(root, relative.replace(/^[/\\]+/, '')));
    if (!file.startsWith(root)) { response.writeHead(403); response.end('Forbidden'); return; }
    const info = await stat(file);
    if (!info.isFile()) throw new Error('Not a file');
    response.writeHead(200, { 'Content-Type': mime[extname(file).toLowerCase()] || 'application/octet-stream' });
    response.end(await readFile(file));
  } catch {
    response.writeHead(404);
    response.end('Not found');
  }
}).listen(Number(process.env.PORT) || 8080, () => {
  console.log(`macos-web listening on http://localhost:${process.env.PORT || 8080}`);
});
