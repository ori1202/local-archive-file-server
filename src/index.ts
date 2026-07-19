import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { BASE as BROWSE_BASE, browseHandler } from './browse.ts';
import { ZIP_BASE, zipHandler } from './zip.ts';
import { SHORTCUTS_BASE, shortcutsHandler } from './shortcuts.ts';
import { ADMIN_BASE, adminRouter } from './admin.ts';
import { initDb } from './db.ts';
import { initCache } from './cache.ts';

const PORT = parseInt(process.env['PORT'] ?? '443', 10);
const HTTP_PORT = parseInt(process.env['HTTP_PORT'] ?? '80', 10);
const SERVE_DIR = path.resolve(process.env['SERVE_DIR'] ?? process.argv[2] ?? '.');
const TLS_KEY = path.resolve(process.env['TLS_KEY'] ?? 'key.pem');
const TLS_CERT = path.resolve(process.env['TLS_CERT'] ?? 'cert.pem');
// Optional bundle of intermediate CA certs. Needed when the leaf cert is
// issued by an internal CA and clients don't already have the intermediates
// cached — without it, browsers can't build the chain to the trusted root.
const TLS_CA = process.env['TLS_CA'] ? path.resolve(process.env['TLS_CA']) : undefined;

for (const f of [TLS_KEY, TLS_CERT, ...(TLS_CA ? [TLS_CA] : [])]) {
  if (!fs.existsSync(f)) {
    console.error(`TLS file not found: ${f}`);
    console.error('For an internal-CA-issued cert, point TLS_KEY/TLS_CERT (and TLS_CA for intermediates) at your files.');
    console.error('For a throwaway self-signed pair (browsers WILL warn):');
    console.error('  openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=localhost"');
    process.exit(1);
  }
}

if (!fs.existsSync(SERVE_DIR)) {
  console.error(`Directory not found: ${SERVE_DIR}`);
  process.exit(1);
}

const app = express();

// Human-facing browse UI, mounted under a reserved prefix so it can never
// shadow real archive paths that package managers request.
app.use(BROWSE_BASE, browseHandler(SERVE_DIR));
app.use(ZIP_BASE, zipHandler(SERVE_DIR));
app.use(SHORTCUTS_BASE, shortcutsHandler());
app.use(ADMIN_BASE, adminRouter(SERVE_DIR));

app.use((req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).setHeader('Allow', 'GET, HEAD').send('Method Not Allowed');
    return;
  }

  // Try the raw path first (original behavior). If it isn't found, fall back
  // to the percent-decoded path: APT and browsers encode special chars in
  // filenames (e.g. '+' -> %2b, ' ' -> %20, ':' -> %3a), and req.path is NOT
  // decoded by Express.
  let reqPath = req.path;
  let filePath = path.join(SERVE_DIR, reqPath);

  if (!fs.existsSync(filePath)) {
    try {
      const decoded = decodeURIComponent(req.path);
      if (decoded !== reqPath) {
        reqPath = decoded;
        filePath = path.join(SERVE_DIR, reqPath);
      }
    } catch {
      // malformed escape sequence; leave reqPath as-is and let the 404 below handle it
    }
  }

  // prevent path traversal
  if (!path.resolve(filePath).startsWith(SERVE_DIR + path.sep) && path.resolve(filePath) !== SERVE_DIR) {
    res.status(403).send('Forbidden');
    return;
  }

  if (!fs.existsSync(filePath)) {
    res.status(404).send('Not Found');
    return;
  }

  const stat = fs.statSync(filePath);

  if (stat.isDirectory()) {
    // console.log(`${req.method} DIR  ${req.path}`);

    if (req.method === 'HEAD') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).end();
      return;
    }

    const entries = fs.readdirSync(filePath, { withFileTypes: true })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });

    const rows = entries.map((e) => {
      const name = e.isDirectory() ? `${e.name}/` : e.name;
      const href = path.posix.join(reqPath, name);
      return `<tr><td><a href="${href}">${name}</a></td></tr>`;
    }).join('\n');

    const parent = reqPath !== '/' ? `<tr><td><a href="..">..</a></td></tr>` : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Index of ${reqPath}</title></head>
<body>
<h2>Index of ${reqPath}</h2>
<table>${parent}${rows}</table>
</body></html>`);
    return;
  }

  // console.log(`${req.method} FILE ${req.path}`);

  res.setHeader('Content-Length', stat.size);
  res.setHeader('Last-Modified', stat.mtime.toUTCString());
  res.setHeader('Accept-Ranges', 'bytes');

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  res.sendFile(filePath);
});

const tlsOptions = {
  key: fs.readFileSync(TLS_KEY),
  cert: fs.readFileSync(TLS_CERT),
  ...(TLS_CA ? { ca: fs.readFileSync(TLS_CA) } : {}),
};

// Ensure the database is reachable and the schema exists before serving, so a
// request never hits a missing table.
await initDb();
initCache();

https.createServer(tlsOptions, app).listen(PORT, () => {
  console.log(`Serving ${SERVE_DIR}`);
  console.log(`HTTPS:      https://localhost:${PORT}`);
  console.log(`HTTP:       http://localhost:${HTTP_PORT}`);
  console.log(`Browse UI:  https://localhost:${PORT}${BROWSE_BASE}`);
  console.log(`Admin:      https://localhost:${PORT}${ADMIN_BASE}`);
});

http.createServer(app).listen(HTTP_PORT, () => {
  // Plain HTTP alongside HTTPS: package managers (APT, etc.) often speak HTTP,
  // while browsers use the TLS port.
});
