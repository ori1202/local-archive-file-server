import express, { type Request, type Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';

const PORT = parseInt(process.env['PORT'] ?? '3000', 10);
const SERVE_DIR = path.resolve(process.env['SERVE_DIR'] ?? process.argv[2] ?? '.');

if (!fs.existsSync(SERVE_DIR)) {
  console.error(`Directory not found: ${SERVE_DIR}`);
  process.exit(1);
}

const app = express();

app.use((req: Request, res: Response) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.status(405).setHeader('Allow', 'GET, HEAD').send('Method Not Allowed');
    return;
  }

  const filePath = path.join(SERVE_DIR, req.path);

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
      const href = path.posix.join(req.path, name);
      return `<tr><td><a href="${href}">${name}</a></td></tr>`;
    }).join('\n');

    const parent = req.path !== '/' ? `<tr><td><a href="..">..</a></td></tr>` : '';

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>Index of ${req.path}</title></head>
<body>
<h2>Index of ${req.path}</h2>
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
  console.log(`http://localhost:${PORT}`);
});
