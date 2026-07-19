import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';

export const SHORTCUTS_BASE = '/-/s';

let shortcutsFile = path.resolve('shortcuts.json');
let cache: Record<string, string> = {};
let cachedMtimeMs = -1;

export function configureShortcuts(filePath: string): void {
  shortcutsFile = filePath;
  cachedMtimeMs = -1;
}

/**
 * Current shortcut map, re-read from disk whenever the file's mtime changes.
 * Invalid entries are skipped; a file that fails to parse keeps the last good map.
 */
export function getShortcuts(): Record<string, string> {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(shortcutsFile).mtimeMs;
  } catch {
    cache = {};
    cachedMtimeMs = -1;
    return cache;
  }
  if (mtimeMs === cachedMtimeMs) return cache;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(shortcutsFile, 'utf8'));
  } catch (err) {
    console.warn(`Ignoring unparseable ${shortcutsFile}: ${err instanceof Error ? err.message : err}`);
    return cache;
  }

  const next: Record<string, string> = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [name, target] of Object.entries(raw)) {
      if (name.startsWith('_')) continue; // documentation keys
      if (!/^[A-Za-z0-9._@-]+$/.test(name) || typeof target !== 'string' || !target.startsWith('/')) {
        console.warn(`Skipping invalid shortcut "${name}" in ${shortcutsFile} (name must be [A-Za-z0-9._@-]+, target must start with "/")`);
        continue;
      }
      next[name] = target;
    }
  } else {
    console.warn(`Ignoring ${shortcutsFile}: expected a JSON object of "name": "/target" pairs`);
    return cache;
  }

  cache = next;
  cachedMtimeMs = mtimeMs;
  return cache;
}

function encodeTarget(target: string): string {
  return target.split('/').map(encodeURIComponent).join('/');
}

/** Redirects /-/s/<name> to the archive path defined in the shortcuts file. */
export function shortcutsHandler() {
  return (req: Request, res: Response): void => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).setHeader('Allow', 'GET, HEAD').send('Method Not Allowed');
      return;
    }

    let name = req.path.replace(/^\/+/, '');
    try {
      name = decodeURIComponent(name);
    } catch {
      // malformed escape sequence; use the raw name
    }

    if (!name) {
      res.redirect(302, '/-/browse');
      return;
    }

    const target = getShortcuts()[name];
    if (!target) {
      res.status(404).type('text/plain').send(`Unknown shortcut: ${name}`);
      return;
    }

    res.redirect(302, encodeTarget(target));
  };
}
