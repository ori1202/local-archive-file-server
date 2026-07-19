import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ZipArchive } from 'archiver';

export const ZIP_BASE = '/-/zip';
export const MAX_ZIP_BYTES = 200 * 1024 * 1024;

/** Recursive folder size, stopping the walk as soon as the cap is exceeded. */
export function folderSize(abs: string, cap: number = MAX_ZIP_BYTES): { size: number; exceeded: boolean } {
  let total = 0;
  const stack: string[] = [abs];
  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        stack.push(p);
      } else if (e.isFile()) {
        try {
          total += fs.statSync(p).size;
        } catch {
          // file vanished mid-walk
        }
        if (total > cap) return { size: total, exceeded: true };
      }
    }
  }
  return { size: total, exceeded: false };
}

/** Streams a folder of the archive as a zip download. Mount with app.use(ZIP_BASE, zipHandler(SERVE_DIR)). */
export function zipHandler(serveDir: string) {
  return (req: Request, res: Response): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).setHeader('Allow', 'GET, HEAD').send('Method Not Allowed');
      return;
    }

    let rel = req.path;
    try {
      rel = decodeURIComponent(rel);
    } catch {
      // malformed escape sequence; use the raw path
    }

    const abs = path.resolve(path.join(serveDir, rel));
    if (abs !== serveDir && !abs.startsWith(serveDir + path.sep)) {
      res.status(403).send('Forbidden');
      return;
    }

    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      res.status(404).send('Not Found');
      return;
    }

    const { exceeded } = folderSize(abs);
    if (exceeded) {
      res.status(413).send(`Folder exceeds the ${MAX_ZIP_BYTES / (1024 * 1024)} MB zip download limit`);
      return;
    }

    const name = rel === '/' ? 'archive' : path.basename(rel);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${name.replaceAll('"', '')}.zip"`);

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    // store-only: package files are already compressed, deflating them again is pure CPU waste
    const archive = new ZipArchive({ store: true });
    archive.on('error', (err) => {
      console.error(`zip stream failed for ${abs}:`, err.message);
      res.destroy(err);
    });
    archive.pipe(res);
    archive.directory(abs, name);
    void archive.finalize();
  };
}
