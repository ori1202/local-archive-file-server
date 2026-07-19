import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { BASE as BROWSE_BASE, browseHandler } from './browse.ts';
import { ZIP_BASE, zipHandler } from './zip.ts';
import { SHORTCUTS_BASE, configureShortcuts, shortcutsHandler } from './shortcuts.ts';

const PORT = parseInt(process.env['PORT'] ?? '3000', 10);
const SERVE_DIR = path.resolve(process.env['SERVE_DIR'] ?? process.argv[2] ?? '.');
const SHORTCUTS_FILE = path.resolve(process.env['SHORTCUTS_FILE'] ?? 'shortcuts.json');

if (!fs.existsSync(SERVE_DIR)) {
  console.error(`Directory not found: ${SERVE_DIR}`);
  process.exit(1);
}

const app = express();

// Human-facing browse UI, mounted under a reserved prefix so it can never
// shadow real archive paths that package managers request.
app.use(BROWSE_BASE, browseHandler(SERVE_DIR));
app.use(ZIP_BASE, zipHandler(SERVE_DIR));
configureShortcuts(SHORTCUTS_FILE);
app.use(SHORTCUTS_BASE, shortcutsHandler());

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

app.listen(PORT, () => {
  console.log(`Serving ${SERVE_DIR}`);
  console.log(`Shortcuts:  ${SHORTCUTS_FILE}`);
  console.log(`Raw index:  http://localhost:${PORT}`);
  console.log(`Browse UI:  http://localhost:${PORT}${BROWSE_BASE}`);
});
