import crypto from 'node:crypto';
import fs from 'node:fs';
import express, { Router, type Request, type Response, type NextFunction } from 'express';
import { SHORTCUTS_BASE, listShortcuts, upsertShortcut, deleteShortcut } from './shortcuts.ts';
import { listGroups, upsertGroup, deleteGroup, type DirGroup } from './groups.ts';
import { BASE as BROWSE_BASE } from './browse.ts';

export const ADMIN_BASE = '/-/admin';

const ADMIN_USER = process.env['ADMIN_USER'] ?? 'admin';
const ADMIN_PASSWORD = process.env['ADMIN_PASSWORD'] ?? '';

const SESSION_COOKIE = 'admin_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12h

// In-memory sessions: token -> expiry. A restart logs everyone out, which is
// fine for a single-operator admin panel.
const sessions = new Map<string, number>();

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Constant-time credential check (hash both sides so lengths always match). */
function credentialsOk(user: string, password: string): boolean {
  const h = (s: string) => crypto.createHash('sha256').update(s).digest();
  const userOk = crypto.timingSafeEqual(h(user), h(ADMIN_USER));
  const passOk = crypto.timingSafeEqual(h(password), h(ADMIN_PASSWORD));
  return userOk && passOk;
}

function getCookie(req: Request, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function isAuthed(req: Request): boolean {
  const token = getCookie(req, SESSION_COOKIE);
  if (!token) return false;
  const expiry = sessions.get(token);
  if (expiry === undefined) return false;
  if (Date.now() > expiry) {
    sessions.delete(token);
    return false;
  }
  return true;
}

function setSessionCookie(req: Request, res: Response, token: string, maxAgeSec: number): void {
  // Secure only when the request came over TLS, so login still works on the
  // plain-HTTP port if an operator needs it (air-gapped LAN).
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${SESSION_COOKIE}=${token}; Path=${ADMIN_BASE}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`);
}

function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  body { font: 15px/1.5 system-ui, sans-serif; max-width: 720px; margin: 40px auto; padding: 0 16px; color: #1a1a2e; }
  h1 { font-size: 22px; } .sub { color: #667; }
  table { border-collapse: collapse; width: 100%; margin: 12px 0; }
  th, td { text-align: left; padding: 6px 10px; border-bottom: 1px solid #dde; }
  input[type=text], input[type=password] { padding: 6px 8px; border: 1px solid #bbc; border-radius: 4px; font: inherit; width: 100%; box-sizing: border-box; }
  button { padding: 6px 14px; border: 1px solid #99a; border-radius: 4px; background: #f0f1f5; font: inherit; cursor: pointer; }
  button:hover { background: #e2e4ec; }
  form.inline { display: inline; }
  .row { display: flex; gap: 8px; margin: 8px 0; } .row > * { flex: 1; } .row > button { flex: 0 0 auto; }
  .msg { padding: 8px 12px; border-radius: 4px; margin: 12px 0; background: #e6f4e6; border: 1px solid #9c9; }
  .err { background: #fae6e6; border-color: #c99; }
  nav a { margin-right: 12px; }
  .checks { display: flex; flex-wrap: wrap; gap: 4px 16px; margin: 8px 0; }
  .chk { display: inline-flex; gap: 5px; align-items: center; white-space: nowrap; }
  .group { border: 1px solid #dde; border-radius: 6px; padding: 10px 14px; margin: 12px 0; }
  .group h3 { margin: 0 0 4px; }
  @media (prefers-color-scheme: dark) {
    body { background: #16161e; color: #dcdce4; }
    th, td { border-color: #333345; } .sub { color: #99a; }
    input[type=text], input[type=password] { background: #1e1e2a; color: inherit; border-color: #444457; }
    button { background: #262634; color: inherit; border-color: #444457; }
    button:hover { background: #303042; }
    .msg { background: #1d2e1d; border-color: #375f37; } .err { background: #33201f; border-color: #6b3634; }
    .group { border-color: #333345; }
  }
</style></head><body>${body}</body></html>`;
}

function loginPage(err?: string): string {
  return page('Admin login - Archive', `
<h1>\u{1F510} Admin login</h1>
${err ? `<div class="msg err">${escapeHtml(err)}</div>` : ''}
<form method="post" action="${ADMIN_BASE}/login">
  <div class="row"><input type="text" name="user" placeholder="Username" autocomplete="username" required></div>
  <div class="row"><input type="password" name="password" placeholder="Password" autocomplete="current-password" required></div>
  <div class="row"><button type="submit">Log in</button></div>
</form>
<p class="sub"><a href="${BROWSE_BASE}">Back to the archive browser</a></p>`);
}

/** Top-level archive directories, as absolute archive paths ("/pool", ...). */
function topLevelDirs(serveDir: string): string[] {
  try {
    return fs.readdirSync(serveDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `/${e.name}`)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Create/edit form for one group: checkboxes for the archive's top-level
 * directories, plus a free-text field for nested paths (e.g. /pool/main).
 */
function groupForm(dirs: string[], group?: DirGroup): string {
  const selected = new Set(group?.members ?? []);
  const checks = dirs.map((d) =>
    `<label class="chk"><input type="checkbox" name="members" value="${escapeHtml(d)}"${selected.has(d) ? ' checked' : ''}> ${escapeHtml(d)}</label>`,
  ).join('\n');
  const extras = (group?.members ?? []).filter((m) => !dirs.includes(m));
  return `<form method="post" action="${ADMIN_BASE}/groups">
${group
    ? `<input type="hidden" name="name" value="${escapeHtml(group.name)}">`
    : `<div class="row"><input type="text" name="name" placeholder="group name (letters, digits, . _ @ -)" required></div>`}
<div class="checks">${checks || '<span class="sub">No folders in the archive.</span>'}</div>
<div class="row"><input type="text" name="extra" placeholder="extra paths, comma-separated (e.g. /pool/main, /public/dists)" value="${escapeHtml(extras.join(', '))}"></div>
<div class="row"><button type="submit">${group ? 'Save' : 'Create group'}</button></div>
</form>`;
}

async function adminPage(serveDir: string, msg?: string, err?: string): Promise<string> {
  const shortcuts = await listShortcuts();
  const groups = await listGroups();
  const dirs = topLevelDirs(serveDir);
  const rows = shortcuts.map(([name, target]) => `
<tr>
  <td><a href="${SHORTCUTS_BASE}/${encodeURIComponent(name)}">${escapeHtml(name)}</a></td>
  <td>
    <form class="inline" method="post" action="${ADMIN_BASE}/shortcuts">
      <input type="hidden" name="name" value="${escapeHtml(name)}">
      <span class="row"><input type="text" name="target" value="${escapeHtml(target)}">
      <button type="submit">Save</button></span>
    </form>
  </td>
  <td>
    <form class="inline" method="post" action="${ADMIN_BASE}/shortcuts/delete">
      <input type="hidden" name="name" value="${escapeHtml(name)}">
      <button type="submit">Delete</button>
    </form>
  </td>
</tr>`).join('\n');

  return page('Shortcuts admin - Archive', `
<h1>\u{2699}\u{FE0F} Shortcuts admin</h1>
<nav><a href="${BROWSE_BASE}">Archive browser</a>
<form class="inline" method="post" action="${ADMIN_BASE}/logout"><button type="submit">Log out</button></form></nav>
${msg ? `<div class="msg">${escapeHtml(msg)}</div>` : ''}
${err ? `<div class="msg err">${escapeHtml(err)}</div>` : ''}
<h2>Add shortcut</h2>
<form method="post" action="${ADMIN_BASE}/shortcuts">
  <div class="row">
    <input type="text" name="name" placeholder="name (letters, digits, . _ @ -)" required>
    <input type="text" name="target" placeholder="/target/path" required>
    <button type="submit">Add</button>
  </div>
</form>
<h2>Existing (${shortcuts.length})</h2>
${shortcuts.length
    ? `<table><tr><th>Name</th><th>Target</th><th></th></tr>${rows}</table>`
    : '<p class="sub">No shortcuts yet.</p>'}
<p class="sub">Opening <code>${SHORTCUTS_BASE}/&lt;name&gt;</code> redirects to the target path. Changes apply immediately.</p>
<h2>Directory groups</h2>
<p class="sub">Group archive folders into named sections shown on the browse page.</p>
<div class="group"><h3>New group</h3>${groupForm(dirs)}</div>
${groups.map((g) => `<div class="group">
<h3>\u{1F5C2}\u{FE0F} ${escapeHtml(g.name)} <span class="sub">(${g.members.length} member${g.members.length === 1 ? '' : 's'})</span></h3>
${groupForm(dirs, g)}
<form method="post" action="${ADMIN_BASE}/groups/delete">
  <input type="hidden" name="name" value="${escapeHtml(g.name)}">
  <button type="submit">Delete group</button>
</form>
</div>`).join('\n')}`);
}

function requireAuth(req: Request, res: Response, next: NextFunction): void {
  if (isAuthed(req)) { next(); return; }
  res.redirect(302, `${ADMIN_BASE}/login`);
}

const NAME_RE = /^[A-Za-z0-9._@-]+$/;

export function adminRouter(serveDir: string): Router {
  const router = Router();
  router.use(express.urlencoded({ extended: false }));

  // Refuse to run with no password configured rather than accepting "".
  if (!ADMIN_PASSWORD) {
    router.use((_req, res) => {
      res.status(503).type('text/plain')
        .send('Admin panel disabled: set ADMIN_PASSWORD (and optionally ADMIN_USER) to enable it.');
    });
    return router;
  }

  router.get('/login', (req, res) => {
    if (isAuthed(req)) { res.redirect(302, ADMIN_BASE); return; }
    res.type('html').send(loginPage());
  });

  router.post('/login', (req, res) => {
    const user = typeof req.body?.user === 'string' ? req.body.user : '';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!credentialsOk(user, password)) {
      res.status(401).type('html').send(loginPage('Wrong username or password.'));
      return;
    }
    const token = crypto.randomBytes(32).toString('hex');
    sessions.set(token, Date.now() + SESSION_TTL_MS);
    setSessionCookie(req, res, token, SESSION_TTL_MS / 1000);
    res.redirect(302, ADMIN_BASE);
  });

  router.post('/logout', (req, res) => {
    const token = getCookie(req, SESSION_COOKIE);
    if (token) sessions.delete(token);
    setSessionCookie(req, res, '', 0);
    res.redirect(302, `${ADMIN_BASE}/login`);
  });

  router.use(requireAuth);

  router.get('/', (_req, res, next) => {
    const msg = typeof _req.query['msg'] === 'string' ? _req.query['msg'] : undefined;
    const err = typeof _req.query['err'] === 'string' ? _req.query['err'] : undefined;
    adminPage(serveDir, msg, err).then((html) => res.type('html').send(html)).catch(next);
  });

  router.post('/shortcuts', (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const target = typeof req.body?.target === 'string' ? req.body.target.trim() : '';
    if (!NAME_RE.test(name)) {
      res.redirect(302, `${ADMIN_BASE}?err=${encodeURIComponent('Invalid name: use letters, digits, . _ @ -')}`);
      return;
    }
    if (!target.startsWith('/')) {
      res.redirect(302, `${ADMIN_BASE}?err=${encodeURIComponent('Invalid target: must start with /')}`);
      return;
    }
    upsertShortcut(name, target)
      .then(() => res.redirect(302, `${ADMIN_BASE}?msg=${encodeURIComponent(`Saved "${name}" \u{2192} ${target}`)}`))
      .catch(next);
  });

  router.post('/shortcuts/delete', (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    deleteShortcut(name)
      .then((deleted) => res.redirect(302, deleted
        ? `${ADMIN_BASE}?msg=${encodeURIComponent(`Deleted "${name}"`)}`
        : `${ADMIN_BASE}?err=${encodeURIComponent(`No such shortcut: ${name}`)}`))
      .catch(next);
  });

  router.post('/groups', (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    if (!NAME_RE.test(name)) {
      res.redirect(302, `${ADMIN_BASE}?err=${encodeURIComponent('Invalid group name: use letters, digits, . _ @ -')}`);
      return;
    }
    // Checkboxes arrive as a string (one) or array (many); the extra field is
    // a comma-separated list for nested paths the checkboxes don't cover.
    const raw = req.body?.members;
    const boxes = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
    const extra = typeof req.body?.extra === 'string' ? req.body.extra.split(',') : [];
    const members = [...new Set([...boxes, ...extra].map((s) => s.trim()).filter(Boolean))];
    const bad = members.find((m) => !m.startsWith('/'));
    if (bad !== undefined) {
      res.redirect(302, `${ADMIN_BASE}?err=${encodeURIComponent(`Invalid path "${bad}": must start with /`)}`);
      return;
    }
    upsertGroup(name, members)
      .then(() => res.redirect(302, `${ADMIN_BASE}?msg=${encodeURIComponent(`Saved group "${name}" (${members.length} member${members.length === 1 ? '' : 's'})`)}`))
      .catch(next);
  });

  router.post('/groups/delete', (req, res, next) => {
    const name = typeof req.body?.name === 'string' ? req.body.name : '';
    deleteGroup(name)
      .then((deleted) => res.redirect(302, deleted
        ? `${ADMIN_BASE}?msg=${encodeURIComponent(`Deleted group "${name}"`)}`
        : `${ADMIN_BASE}?err=${encodeURIComponent(`No such group: ${name}`)}`))
      .catch(next);
  });

  return router;
}
