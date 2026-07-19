import type { Request, Response } from 'express';
import { pool } from './db.ts';

export const SHORTCUTS_BASE = '/-/s';

/** Look up a single shortcut target by name, or null if it doesn't exist. */
async function getShortcut(name: string): Promise<string | null> {
  const { rows } = await pool.query<{ target: string }>(
    'SELECT target FROM shortcuts WHERE name = $1',
    [name],
  );
  return rows[0]?.target ?? null;
}

/** All shortcuts as [name, target] pairs, sorted by name (for the browse UI). */
export async function listShortcuts(): Promise<Array<[string, string]>> {
  const { rows } = await pool.query<{ name: string; target: string }>(
    'SELECT name, target FROM shortcuts ORDER BY name',
  );
  return rows.map((r) => [r.name, r.target]);
}

function encodeTarget(target: string): string {
  return target.split('/').map(encodeURIComponent).join('/');
}

/** Redirects /-/s/<name> to the archive path stored in Postgres. */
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

    getShortcut(name)
      .then((target) => {
        if (!target) {
          res.status(404).type('text/plain').send(`Unknown shortcut: ${name}`);
          return;
        }
        res.redirect(302, encodeTarget(target));
      })
      .catch((err) => {
        console.error(`Shortcut lookup failed for "${name}":`, err);
        res.status(500).type('text/plain').send('Internal Server Error');
      });
  };
}
