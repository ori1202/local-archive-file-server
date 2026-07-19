import { pool } from './db.ts';
import { cached, invalidate } from './cache.ts';

export interface DirGroup {
  name: string;
  members: string[];
}

// TTL is a safety net; mutations invalidate the grp: prefix immediately.
const CACHE_TTL = 300;

/** All groups with their member paths, sorted by group name then position. */
export async function listGroups(): Promise<DirGroup[]> {
  return cached('grp:list', CACHE_TTL, async () => {
    const { rows } = await pool.query<{ name: string; path: string | null }>(
      `SELECT g.name, m.path
       FROM dir_groups g
       LEFT JOIN dir_group_members m ON m.group_name = g.name
       ORDER BY g.name, m.position, m.path`,
    );
    const byName = new Map<string, string[]>();
    for (const r of rows) {
      let members = byName.get(r.name);
      if (!members) byName.set(r.name, members = []);
      if (r.path) members.push(r.path);
    }
    return [...byName].map(([name, members]) => ({ name, members }));
  });
}

/** Create a group or replace an existing group's membership, atomically. */
export async function upsertGroup(name: string, members: string[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO dir_groups (name) VALUES ($1)
       ON CONFLICT (name) DO UPDATE SET updated_at = now()`,
      [name],
    );
    await client.query('DELETE FROM dir_group_members WHERE group_name = $1', [name]);
    for (let i = 0; i < members.length; i++) {
      await client.query(
        'INSERT INTO dir_group_members (group_name, path, position) VALUES ($1, $2, $3)',
        [name, members[i], i],
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  await invalidate('grp:');
}

/** Delete a group (members cascade); returns false if no such group existed. */
export async function deleteGroup(name: string): Promise<boolean> {
  const { rowCount } = await pool.query('DELETE FROM dir_groups WHERE name = $1', [name]);
  await invalidate('grp:');
  return (rowCount ?? 0) > 0;
}
