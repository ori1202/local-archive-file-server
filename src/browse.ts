import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { ZIP_BASE, MAX_ZIP_BYTES, folderSize } from './zip.ts';
import { SHORTCUTS_BASE, listShortcuts } from './shortcuts.ts';
import { listGroups } from './groups.ts';
import { cached } from './cache.ts';

export const BASE = '/-/browse';

interface RepoInfo {
  label: string;
  blurb: string;
  icon: string;
}

const KNOWN_REPOS: Record<string, RepoInfo> = {
  npm: { label: 'npm', blurb: 'Node.js packages (.tgz)', icon: '\u{1F4E6}' },
  pip: { label: 'pip', blurb: 'Python packages (.whl, .tar.gz)', icon: '\u{1F40D}' },
  cargo: { label: 'cargo', blurb: 'Rust crates (.crate)', icon: '\u{1F980}' },
  apt: { label: 'apt', blurb: 'Debian packages (.deb)', icon: '\u{1F427}' },
  yum: { label: 'yum', blurb: 'RPM packages (.rpm)', icon: '\u{1F3A9}' },
  vsix: { label: 'vsix', blurb: 'VS Code extensions (.vsix)', icon: '\u{1F9E9}' },
};

const CONTENT_TYPES: Record<string, string> = {
  '.tgz': 'application/gzip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.whl': 'application/zip',
  '.zip': 'application/zip',
  '.crate': 'application/gzip',
  '.deb': 'application/vnd.debian.binary-package',
  '.rpm': 'application/x-rpm',
  '.vsix': 'application/vsix',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.sig': 'application/pgp-signature',
  '.asc': 'application/pgp-signature',
};

function contentTypeOf(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.tar.gz')) return 'application/gzip';
  return CONTENT_TYPES[path.extname(lower)] ?? 'application/octet-stream';
}

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Encode a slash-separated path, segment by segment. */
function encodePath(rel: string): string {
  return rel.split('/').map(encodeURIComponent).join('/');
}

function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = -1;
  do { v /= 1024; i++; } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}

function fmtDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Split "name-1.2.3" into name and version (version starts at the last "-<digit>" boundary). */
function parseNameVersion(stem: string): { name: string; version: string } | null {
  const m = /^(.*)-(\d[\w.+~-]*)$/.exec(stem);
  if (!m || !m[1] || !m[2]) return null;
  return { name: m[1], version: m[2] };
}

interface UsageCmd {
  label: string;
  cmd: string;
}

function buildUsage(category: string, relSegments: string[], fileName: string, fileUrl: string): UsageCmd[] {
  const cmds: UsageCmd[] = [];
  const lower = fileName.toLowerCase();
  const stem = (ext: string) => fileName.slice(0, -ext.length);

  switch (category) {
    case 'npm': {
      const ext = lower.endsWith('.tar.gz') ? '.tar.gz' : lower.endsWith('.tgz') ? '.tgz' : null;
      if (ext) {
        const nv = parseNameVersion(stem(ext));
        if (nv) {
          // scoped packages live under an "@scope" folder, e.g. npm/@types/node-20.1.0.tgz
          const scope = relSegments.find((s) => s.startsWith('@'));
          const name = scope ? `${scope}/${nv.name}` : nv.name;
          cmds.push({ label: 'Install from registry', cmd: `npm install ${name}@${nv.version}` });
        }
        cmds.push({ label: 'Install directly from this archive', cmd: `npm install ${fileUrl}` });
      }
      break;
    }
    case 'pip': {
      if (lower.endsWith('.whl')) {
        const parts = fileName.split('-');
        if (parts.length >= 2 && parts[0] && parts[1]) {
          cmds.push({ label: 'Install from index', cmd: `pip install ${parts[0].replaceAll('_', '-')}==${parts[1]}` });
        }
      } else if (lower.endsWith('.tar.gz') || lower.endsWith('.zip')) {
        const ext = lower.endsWith('.tar.gz') ? '.tar.gz' : '.zip';
        const nv = parseNameVersion(stem(ext));
        if (nv) cmds.push({ label: 'Install from index', cmd: `pip install ${nv.name.replaceAll('_', '-')}==${nv.version}` });
      }
      cmds.push({ label: 'Install directly from this archive', cmd: `pip install ${fileUrl}` });
      break;
    }
    case 'cargo': {
      if (lower.endsWith('.crate')) {
        const nv = parseNameVersion(stem('.crate'));
        if (nv) cmds.push({ label: 'Add to Cargo.toml', cmd: `cargo add ${nv.name}@${nv.version}` });
      }
      break;
    }
    case 'apt': {
      if (lower.endsWith('.deb')) {
        // Debian naming: name_version_arch.deb
        const parts = stem('.deb').split('_');
        if (parts.length >= 2 && parts[0] && parts[1]) {
          cmds.push({ label: 'Install from repository', cmd: `sudo apt install ${parts[0]}=${parts[1]}` });
        }
        cmds.push({ label: 'Install the downloaded file', cmd: `curl -fsSLO ${fileUrl} && sudo dpkg -i ${fileName}` });
      }
      break;
    }
    case 'yum': {
      if (lower.endsWith('.rpm')) {
        // RPM naming: name-version-release.arch.rpm
        const noArch = stem('.rpm').replace(/\.[^.]+$/, '');
        const m = /^(.*)-([^-]+)-([^-]+)$/.exec(noArch);
        if (m && m[1] && m[2]) {
          cmds.push({ label: 'Install from repository', cmd: `sudo yum install ${m[1]}-${m[2]}` });
        }
        cmds.push({ label: 'Install directly from this archive', cmd: `sudo yum install ${fileUrl}` });
      }
      break;
    }
    case 'vsix': {
      if (lower.endsWith('.vsix')) {
        cmds.push({ label: 'Install into VS Code', cmd: `curl -fsSLO ${fileUrl} && code --install-extension ${fileName}` });
      }
      break;
    }
  }

  if (cmds.length === 0) {
    cmds.push({ label: 'Download', cmd: `curl -fsSLO ${fileUrl}` });
  }
  return cmds;
}

/** Best-effort uploader lookup from an optional "<file>.meta.json" sidecar. */
function readUploader(absFile: string): string | null {
  try {
    const meta: unknown = JSON.parse(fs.readFileSync(`${absFile}.meta.json`, 'utf8'));
    if (meta && typeof meta === 'object' && 'uploader' in meta && typeof meta.uploader === 'string') {
      return meta.uploader;
    }
  } catch {
    // no sidecar or unreadable JSON
  }
  return null;
}

const STYLE = `
:root {
  --bg: #f6f7f9; --card: #ffffff; --fg: #1a1d21; --muted: #6b7280;
  --border: #e2e5ea; --accent: #2563eb; --code-bg: #f1f3f6; --hover: #f0f4ff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #14161a; --card: #1d2026; --fg: #e6e8eb; --muted: #9aa2ad;
    --border: #2c313a; --accent: #7aa2ff; --code-bg: #14161a; --hover: #232a38;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0; background: var(--bg); color: var(--fg);
  font: 15px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
}
main { max-width: 960px; margin: 0 auto; padding: 24px 20px 60px; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
h1 { font-size: 22px; margin: 8px 0 4px; }
.sub { color: var(--muted); margin: 0 0 24px; }
.crumbs { font-size: 13px; color: var(--muted); }
.crumbs a { color: var(--muted); }
.crumbs .sep { margin: 0 6px; opacity: 0.6; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; margin-top: 18px; }
.card {
  background: var(--card); border: 1px solid var(--border); border-radius: 10px;
  padding: 16px; display: flex; flex-direction: column; gap: 6px;
}
.card .icon { font-size: 26px; }
.card .name { font-weight: 600; font-size: 16px; }
.card .blurb { color: var(--muted); font-size: 13px; flex: 1; }
.card .links { font-size: 13px; display: flex; gap: 14px; margin-top: 6px; }
form.search { margin: 0 0 18px; }
form.search input {
  width: 100%; padding: 9px 14px; font: inherit; color: var(--fg);
  background: var(--card); border: 1px solid var(--border); border-radius: 10px; outline: none;
}
form.search input:focus { border-color: var(--accent); }
form.search input::placeholder { color: var(--muted); }
table.list { width: 100%; border-collapse: collapse; margin-top: 14px; background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
table.list th { text-align: left; font-size: 12px; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); padding: 10px 14px; border-bottom: 1px solid var(--border); }
table.list td { padding: 9px 14px; border-bottom: 1px solid var(--border); }
table.list tr:last-child td { border-bottom: none; }
table.list tr:hover td { background: var(--hover); }
td.num { text-align: right; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.toolbar { margin-top: 14px; font-size: 13px; }
table.meta { border-collapse: collapse; margin-top: 18px; background: var(--card); border: 1px solid var(--border); border-radius: 10px; overflow: hidden; width: 100%; }
table.meta th { text-align: left; color: var(--muted); font-weight: 500; padding: 10px 14px; width: 160px; vertical-align: top; border-bottom: 1px solid var(--border); }
table.meta td { padding: 10px 14px; border-bottom: 1px solid var(--border); word-break: break-all; }
table.meta tr:last-child th, table.meta tr:last-child td { border-bottom: none; }
.badge { display: inline-block; background: var(--code-bg); border: 1px solid var(--border); border-radius: 999px; padding: 1px 10px; font-size: 12px; }
h2 { font-size: 16px; margin: 28px 0 6px; }
.usage { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 4px 14px 12px; }
.usage .label { color: var(--muted); font-size: 13px; margin: 12px 0 4px; }
.cmd { display: flex; align-items: center; gap: 10px; background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 8px 12px; }
.cmd code { flex: 1; font: 13px/1.5 ui-monospace, Consolas, monospace; word-break: break-all; }
.cmd button {
  background: none; border: 1px solid var(--border); border-radius: 6px; color: var(--muted);
  font-size: 12px; padding: 2px 10px; cursor: pointer; flex-shrink: 0;
}
.cmd button:hover { color: var(--fg); border-color: var(--muted); }
`;

const COPY_SCRIPT = `
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-copy]');
  if (!btn) return;
  navigator.clipboard.writeText(btn.getAttribute('data-copy')).then(() => {
    btn.textContent = 'copied!';
    setTimeout(() => { btn.textContent = 'copy'; }, 1200);
  });
});
`;

function page(title: string, body: string, searchValue = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<form class="search" action="${BASE}" method="get">
<input type="search" name="q" placeholder="Search the archive by file or folder name..." value="${escapeHtml(searchValue)}">
</form>
${body}
</main>
<script>${COPY_SCRIPT}</script>
</body>
</html>`;
}

const SEARCH_LIMIT = 200;
const SEARCH_MAX_VISITED = 100_000;

interface SearchHit {
  rel: string;
  isDir: boolean;
  size: number;
  mtime: Date;
}

function searchArchive(serveDir: string, query: string): { hits: SearchHit[]; truncated: boolean } {
  const needle = query.toLowerCase();
  const hits: SearchHit[] = [];
  let visited = 0;
  const stack: string[] = [''];

  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(serveDir, dir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.endsWith('.meta.json')) continue;
      if (++visited > SEARCH_MAX_VISITED) return { hits, truncated: true };
      const rel = `${dir}/${e.name}`;
      const isDir = e.isDirectory();
      if (isDir) stack.push(rel);
      if (e.name.toLowerCase().includes(needle)) {
        let stat: fs.Stats;
        try {
          stat = fs.statSync(path.join(serveDir, rel));
        } catch {
          continue;
        }
        hits.push({ rel, isDir, size: stat.size, mtime: stat.mtime });
        if (hits.length >= SEARCH_LIMIT) return { hits, truncated: true };
      }
    }
  }
  hits.sort((a, b) => (a.isDir !== b.isDir ? (a.isDir ? -1 : 1) : a.rel.localeCompare(b.rel)));
  return { hits, truncated: false };
}

function renderSearch(serveDir: string, query: string): string {
  const { hits, truncated } = searchArchive(serveDir, query);

  const rows = hits.map((h) => {
    const href = `${BASE}${encodePath(h.rel)}`;
    const icon = h.isDir ? '\u{1F4C1}' : '\u{1F4C4}';
    const label = escapeHtml(h.rel.slice(1)) + (h.isDir ? '/' : '');
    return `<tr><td>${icon} <a href="${href}">${label}</a></td><td class="num">${h.isDir ? '' : fmtSize(h.size)}</td><td class="num">${fmtDate(h.mtime)}</td></tr>`;
  }).join('\n');

  return page(`Search: ${query} - Archive browser`, `
<nav class="crumbs"><a href="${BASE}">Archive</a><span class="sep">/</span><span>Search</span></nav>
<h1>\u{1F50D} Search results</h1>
<p class="sub">${hits.length} match${hits.length === 1 ? '' : 'es'} for &quot;${escapeHtml(query)}&quot;${truncated ? ` &mdash; showing the first ${hits.length}, refine your search for more` : ''}</p>
${hits.length ? `<table class="list"><tr><th>Path</th><th>Size</th><th>Modified</th></tr>${rows}</table>` : `<p class="sub">Nothing in the archive matches that name.</p>`}`, query);
}

function breadcrumbs(segments: string[]): string {
  const parts = [`<a href="${BASE}">Archive</a>`];
  let acc = '';
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] ?? '';
    acc += `/${encodeURIComponent(seg)}`;
    const label = escapeHtml(seg);
    parts.push(i === segments.length - 1 ? `<span>${label}</span>` : `<a href="${BASE}${acc}">${label}</a>`);
  }
  return `<nav class="crumbs">${parts.join('<span class="sep">/</span>')}</nav>`;
}

function listEntries(abs: string): fs.Dirent[] {
  return fs.readdirSync(abs, { withFileTypes: true })
    .filter((e) => !e.name.endsWith('.meta.json'))
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
}

async function renderHome(serveDir: string): Promise<string> {
  const entries = listEntries(serveDir);
  const dirs = entries.filter((e) => e.isDirectory());
  const files = entries.filter((e) => !e.isDirectory());

  const cards = dirs.map((d) => {
    const repo = KNOWN_REPOS[d.name];
    let count = 0;
    try { count = fs.readdirSync(path.join(serveDir, d.name)).length; } catch { /* unreadable dir */ }
    const enc = encodeURIComponent(d.name);
    return `<div class="card">
  <span class="icon">${repo?.icon ?? '\u{1F4C1}'}</span>
  <span class="name">${escapeHtml(repo?.label ?? d.name)}</span>
  <span class="blurb">${escapeHtml(repo?.blurb ?? 'Folder')} &middot; ${count} item${count === 1 ? '' : 's'}</span>
  <span class="links"><a href="${BASE}/${enc}">Browse</a> <a href="/${enc}/">Raw folder index</a></span>
</div>`;
  }).join('\n');

  const fileRows = files.map((f) => {
    const stat = fs.statSync(path.join(serveDir, f.name));
    const enc = encodeURIComponent(f.name);
    return `<tr><td>\u{1F4C4} <a href="${BASE}/${enc}">${escapeHtml(f.name)}</a></td><td class="num">${fmtSize(stat.size)}</td><td class="num">${fmtDate(stat.mtime)}</td></tr>`;
  }).join('\n');

  const shortcuts = await listShortcuts();
  const shortcutRows = shortcuts.map(([name, target]) => {
    const browseHref = target.startsWith('/-/') ? target : `${BASE}${encodePath(target)}`;
    return `<tr><td>\u{1F517} <a href="${SHORTCUTS_BASE}/${encodeURIComponent(name)}">${escapeHtml(name)}</a></td><td><a href="${browseHref}">${escapeHtml(target)}</a></td></tr>`;
  }).join('\n');

  const groups = await listGroups();
  const groupSections = groups.map((g) => {
    const rows = g.members.map((m) =>
      `<tr><td>\u{1F4C1} <a href="${BASE}${encodePath(m)}">${escapeHtml(m)}</a></td><td class="num"><a href="${encodePath(m)}/">raw</a></td></tr>`,
    ).join('\n');
    return `<h3>\u{1F5C2}\u{FE0F} ${escapeHtml(g.name)}</h3>
<table class="list">${rows || '<tr><td class="sub">empty group</td></tr>'}</table>`;
  }).join('\n');

  return page('Archive browser', `
<h1>\u{1F4DA} Archive browser</h1>
<p class="sub">Browse the local package archive. Package managers should keep using the <a href="/">raw index</a>.</p>
<div class="grid">${cards || '<p class="sub">No folders in the archive yet.</p>'}</div>
${groups.length ? `<h2>Groups</h2>${groupSections}` : ''}
${shortcuts.length ? `<h2>Shortcuts</h2><table class="list"><tr><th>Name</th><th>Target</th></tr>${shortcutRows}</table>` : ''}
${files.length ? `<h2>Files</h2><table class="list"><tr><th>Name</th><th>Size</th><th>Modified</th></tr>${fileRows}</table>` : ''}`);
}

function renderDir(rel: string, abs: string): string {
  const segments = rel.split('/').filter(Boolean);
  const entries = listEntries(abs);

  const rows = entries.map((e) => {
    const childRel = `${rel === '/' ? '' : rel}/${e.name}`;
    const href = `${BASE}${encodePath(childRel)}`;
    if (e.isDirectory()) {
      return `<tr><td>\u{1F4C1} <a href="${href}">${escapeHtml(e.name)}/</a></td><td class="num"></td><td class="num"></td></tr>`;
    }
    const stat = fs.statSync(path.join(abs, e.name));
    return `<tr><td>\u{1F4C4} <a href="${href}">${escapeHtml(e.name)}</a></td><td class="num">${fmtSize(stat.size)}</td><td class="num">${fmtDate(stat.mtime)}</td></tr>`;
  }).join('\n');

  const size = folderSize(abs);
  const zipLink = size.exceeded
    ? `<span class="sub">zip download unavailable (folder over ${MAX_ZIP_BYTES / (1024 * 1024)} MB)</span>`
    : `<a href="${ZIP_BASE}${encodePath(rel)}">Download folder as .zip (${fmtSize(size.size)})</a>`;

  const repo = KNOWN_REPOS[segments[0] ?? ''];
  return page(`${segments.join('/')} - Archive browser`, `
${breadcrumbs(segments)}
<h1>${repo?.icon ?? '\u{1F4C1}'} ${escapeHtml(segments.join('/'))}</h1>
<p class="sub">${escapeHtml(repo?.blurb ?? 'Folder')} &middot; ${entries.length} item${entries.length === 1 ? '' : 's'}</p>
<div class="toolbar"><a href="${encodePath(rel)}/">Open raw folder index</a> &middot; ${zipLink}</div>
<table class="list"><tr><th>Name</th><th>Size</th><th>Modified</th></tr>
${rows || '<tr><td colspan="3" class="num">Empty folder</td></tr>'}
</table>`);
}

function renderFile(req: Request, rel: string, abs: string): string {
  const segments = rel.split('/').filter(Boolean);
  const fileName = segments[segments.length - 1] ?? '';
  const category = segments[0] ?? '';
  const repo = KNOWN_REPOS[category];
  const stat = fs.statSync(abs);

  const rawPath = encodePath(rel);
  const fileUrl = `${req.protocol}://${req.get('host') ?? 'localhost'}${rawPath}`;
  const uploader = readUploader(abs);
  const usage = buildUsage(category, segments.slice(0, -1), fileName, fileUrl);

  const usageBlocks = usage.map((u) => `
<p class="label">${escapeHtml(u.label)}</p>
<div class="cmd"><code>${escapeHtml(u.cmd)}</code><button data-copy="${escapeHtml(u.cmd)}">copy</button></div>`).join('\n');

  return page(`${fileName} - Archive browser`, `
${breadcrumbs(segments)}
<h1>\u{1F4C4} ${escapeHtml(fileName)}</h1>
<table class="meta">
<tr><th>Location</th><td><a href="${rawPath}">${escapeHtml(rel)}</a><br><span class="sub" style="font-size:12px">${escapeHtml(abs)}</span></td></tr>
<tr><th>Content type</th><td><span class="badge">${escapeHtml(contentTypeOf(fileName))}</span></td></tr>
<tr><th>Size</th><td>${fmtSize(stat.size)} (${stat.size.toLocaleString('en-US')} bytes)</td></tr>
<tr><th>Date</th><td>${fmtDate(stat.mtime)}</td></tr>
<tr><th>Uploader</th><td>${uploader ? escapeHtml(uploader) : '<span class="sub">unknown</span>'}</td></tr>
<tr><th>Containing repo</th><td>${repo ? `${repo.icon} <a href="${BASE}/${encodeURIComponent(category)}">${escapeHtml(repo.label)}</a> &mdash; ${escapeHtml(repo.blurb)}` : `<a href="${BASE}/${encodeURIComponent(category)}">${escapeHtml(category || '(archive root)')}</a>`}</td></tr>
</table>
<h2>Usage</h2>
<div class="usage">${usageBlocks}</div>
<p class="toolbar"><a href="${rawPath}" download>Download ${escapeHtml(fileName)}</a></p>`);
}

/** Express handler for the human-facing browse UI. Mount with app.use(BASE, browseHandler(SERVE_DIR)). */
export function browseHandler(serveDir: string) {
  return async (req: Request, res: Response): Promise<void> => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.status(405).setHeader('Allow', 'GET, HEAD').send('Method Not Allowed');
      return;
    }

    const q = typeof req.query['q'] === 'string' ? req.query['q'].trim() : '';
    if (q) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.method === 'HEAD') {
        res.status(200).end();
        return;
      }
      // Search walks the archive tree, so cache rendered results briefly.
      res.send(await cached(`search:${q.toLowerCase()}`, 60, () => renderSearch(serveDir, q)));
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

    res.setHeader('Content-Type', 'text/html; charset=utf-8');

    if (!fs.existsSync(abs)) {
      res.status(404).send(page('Not found - Archive browser',
        `<h1>Not found</h1><p class="sub">${escapeHtml(rel)} does not exist in the archive.</p><p><a href="${BASE}">Back to the archive</a></p>`));
      return;
    }

    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }

    const stat = fs.statSync(abs);
    if (stat.isDirectory()) {
      res.send(rel === '/' ? await renderHome(serveDir) : renderDir(rel, abs));
    } else {
      res.send(renderFile(req, rel, abs));
    }
  };
}
