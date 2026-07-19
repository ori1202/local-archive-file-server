import type { Request, Response } from 'express';
import { pool } from './db.ts';
import { cached, invalidate } from './cache.ts';

export const SHORTCUTS_BASE = '/-/s';

// Cache keys: sc:one:<name> and sc:list. The TTL is only a safety net —
// mutations invalidate the whole sc: prefix immediately.
const CACHE_TTL = 300;

/** Look up a single shortcut target by name, or null if it doesn't exist. */
async function getShortcut(name: string): Promise<string | null> {
  return cached(`sc:one:${name}`, CACHE_TTL, async () => {
    const { rows } = await pool.query<{ target: string }>(
      'SELECT target FROM shortcuts WHERE name = $1',
      [name],
    );
    return rows[0]?.target ?? null;
  });
}

/** All shortcuts as [name, target] pairs, sorted by name (for the browse UI). */
export async function listShortcuts(): Promise<Array<[string, string]>> {
  return cached('sc:list', CACHE_TTL, async () => {
    const { rows } = await pool.query<{ name: string; target: string }>(
      'SELECT name, target FROM shortcuts ORDER BY name',
    );
    return rows.map((r) => [r.name, r.target] as [string, string]);
  });
}

/** Create or update a shortcut. Format validation is enforced by the DB CHECKs. */
export async function upsertShortcut(name: string, target: string): Promise<void> {
  await pool.query(
    `INSERT INTO shortcuts (name, target) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET target = EXCLUDED.target, updated_at = now()`,
    [name, target],
  );
  await invalidate('sc:');
}

/** Delete a shortcut; returns false if no such name existed. */
export async function deleteShortcut(name: string): Promise<boolean> {
  const { rowCount } = await pool.query('DELETE FROM shortcuts WHERE name = $1', [name]);
  await invalidate('sc:');
  return (rowCount ?? 0) > 0;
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
