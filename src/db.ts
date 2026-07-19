import { Pool } from 'pg';

/**
 * Shared Postgres connection pool. Configured entirely from the environment so
 * the same build runs locally and in Docker:
 *   - DATABASE_URL (preferred), e.g. postgres://app:app@db:5432/archive
 *   - or the standard PG* vars (PGHOST, PGUSER, PGPASSWORD, PGDATABASE, PGPORT)
 */
export const pool = new Pool(
  process.env['DATABASE_URL'] ? { connectionString: process.env['DATABASE_URL'] } : {},
);

/**
 * Create the schema if it isn't there yet and seed the example shortcut on a
 * fresh database. Safe to run on every boot; only the first run does anything.
 *
 * The shortcuts table intentionally carries created_at/updated_at from day one
 * so it can grow (ownership, hit counts, descriptions, ...) without a painful
 * migration later.
 */
export async function initDb(): Promise<void> {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shortcuts (
      name       TEXT PRIMARY KEY,
      target     TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT shortcuts_name_valid   CHECK (name ~ '^[A-Za-z0-9._@-]+$'),
      CONSTRAINT shortcuts_target_valid CHECK (target LIKE '/%')
    );
  `);

  // Named groups of archive directories, curated in the admin panel and
  // rendered as sections on the browse home page.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dir_groups (
      name       TEXT PRIMARY KEY,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT dir_groups_name_valid CHECK (name ~ '^[A-Za-z0-9._@-]+$')
    );
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS dir_group_members (
      group_name TEXT NOT NULL REFERENCES dir_groups(name) ON DELETE CASCADE ON UPDATE CASCADE,
      path       TEXT NOT NULL,
      position   INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (group_name, path),
      CONSTRAINT dir_group_members_path_valid CHECK (path LIKE '/%')
    );
  `);

  // Seed the example shortcut only if the table is empty, so operator edits are
  // never clobbered on restart.
  await pool.query(`
    INSERT INTO shortcuts (name, target)
    SELECT 'cargo', '/.cargo'
    WHERE NOT EXISTS (SELECT 1 FROM shortcuts);
  `);
}
