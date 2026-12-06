import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { runPythonScript, VAULT_IO, VAULT_ROOT } from './vault_service.mjs';

const PROTOCOL_PROJECTS = [
  'MScGAH',
  'COMP5511',
  'COMP5541',
  'AIH5501',
  'AIH5571',
  'AIH5904',
  'AIH5035',
  'CanvasBar',
  'workflow',
  'env',
  'general',
];

const IGNORE_DIRS = new Set(['.git', '.locks', '.obsidian', '.workbuddy', '__pycache__', '_tools']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_READ_CHARS = 200_000;

function parseFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!m) return {};
  const meta = {};
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return meta;
}

function parseMetaComment(snippet) {
  const meta = {};
  const m = snippet.match(/<!--\s*m\s+(.*?)-->/);
  if (!m) return meta;
  const kvRe = /([A-Za-z_][\w-]*)=([^\s]+)/g;
  let match;
  while ((match = kvRe.exec(m[1])) !== null) {
    meta[match[1]] = match[2];
  }
  return meta;
}

function parseTimeComment(snippet) {
  const m = snippet.match(/<!--\s*t\s+(\d{1,2}:\d{2})\s*-->/);
  return m ? m[1].padStart(5, '0') : '';
}

function makeSnippet(text, terms) {
  const lines = text.split('\n');
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('<!--') || trimmed === '---') continue;
    const lower = trimmed.toLowerCase();
    if (terms.length === 0 || terms.some((t) => lower.includes(t))) {
      return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed;
    }
  }
  return '';
}

function splitSectionsWithLine(text, fallbackTitle) {
  const lines = text.split('\n');
  const sections = [];
  let curTitle = null;
  let curStartLine = 1;
  let buf = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^##\s+/.test(line)) {
      if (curTitle !== null) {
        sections.push({ title: curTitle, line: curStartLine, body: buf.join('\n') });
      }
      curTitle = line.replace(/^##\s+/, '').trim();
      curStartLine = i + 1;
      buf = [];
    } else if (curTitle !== null) {
      buf.push(line);
    }
  }
  if (curTitle !== null) {
    sections.push({ title: curTitle, line: curStartLine, body: buf.join('\n') });
  }
  if (sections.length > 0) return sections;

  const h1 = text.match(/^#\s+(.+?)\s*$/m);
  return [{ title: h1 ? h1[1].trim() : fallbackTitle, line: 1, body: text }];
}

function collectMarkdownFiles(scope) {
  const results = [];

  const walk = (absDir, relDir, defaultAgent, defaultScope) => {
    if (!existsSync(absDir)) return;
    for (const ent of readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || IGNORE_DIRS.has(ent.name)) continue;
      const r = relDir ? `${relDir}/${ent.name}` : ent.name;
      const a = join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(a, r, defaultAgent, defaultScope);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        let agent = defaultAgent;
        let date = '';
        if (r.startsWith('01-Daily/')) {
          const parts = r.split('/');
          if (parts.length >= 4) {
            agent = parts[1];
            const stem = basename(ent.name, '.md');
            if (DATE_RE.test(stem)) date = stem;
          }
        } else if (r.startsWith('99-Legacy/03-Daily/')) {
          const stem = basename(ent.name, '.md');
          if (DATE_RE.test(stem)) date = stem;
          else if (DATE_RE.test(basename(relDir))) date = basename(relDir);
        }
        results.push({ absPath: a, relPath: r, agent, date, bucket: defaultScope });
      }
    }
  };

  if (scope === 'all' || scope === 'daily') {
    walk(join(VAULT_ROOT, '01-Daily'), '01-Daily', 'agy', 'daily');
  }
  if (scope === 'all' || scope === 'core_reviews') {
    walk(join(VAULT_ROOT, '00-Core'), '00-Core', 'core', 'core_reviews');
    walk(join(VAULT_ROOT, '00-Agents'), '00-Agents', 'core', 'core_reviews');
    walk(join(VAULT_ROOT, '02-Reviews'), '02-Reviews', 'review', 'core_reviews');
    const rootReadme = join(VAULT_ROOT, 'README.md');
    if (existsSync(rootReadme)) {
      results.push({ absPath: rootReadme, relPath: 'README.md', agent: 'core', date: '', bucket: 'core_reviews' });
    }
  }
  if (scope === 'all' || scope === 'legacy') {
    walk(join(VAULT_ROOT, '99-Legacy'), '99-Legacy', 'legacy', 'legacy');
  }

  return results;
}

function cutoffDate(days) {
  const n = Number(days);
  if (!n || n <= 0) return '';
  const d = new Date();
  d.setDate(d.getDate() - (n - 1));
  return d.toISOString().slice(0, 10);
}

export function searchVault({ query = '', scope = 'all', agent = 'all', project = '', days = 0, limit = 80 } = {}) {
  const terms = String(query)
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const minDate = cutoffDate(days);
  const projFilter = String(project || '').trim().toLowerCase();
  const files = collectMarkdownFiles(scope);
  const hits = [];

  for (const f of files) {
    if (agent !== 'all' && f.agent !== agent) continue;
    let text;
    try {
      text = readFileSync(f.absPath, 'utf8').slice(0, MAX_READ_CHARS);
    } catch {
      continue;
    }
    const fm = parseFrontmatter(text.slice(0, 4000));
    let fileDate = f.date;
    if (!fileDate) {
      const cand = (fm.updated || fm.date || '').slice(0, 10);
      if (DATE_RE.test(cand)) fileDate = cand;
      else {
        try {
          fileDate = new Date(statSync(f.absPath).mtimeMs).toISOString().slice(0, 10);
        } catch {
          fileDate = '0000-00-00';
        }
      }
    }
    if (minDate && fileDate < minDate) continue;

    const secs = splitSectionsWithLine(text, basename(f.relPath, '.md'));
    for (const sec of secs) {
      const mMeta = parseMetaComment(sec.body.slice(0, 400));
      const secProj = mMeta.project || fm.project || '-';
      if (projFilter && !secProj.toLowerCase().includes(projFilter)) continue;

      const haystack = `${f.relPath}\n${sec.title}\n${sec.body}`.toLowerCase();
      if (terms.length > 0 && !terms.every((t) => haystack.includes(t))) continue;

      const time = parseTimeComment(sec.body.slice(0, 400));
      hits.push({
        date: fileDate,
        time,
        agent: f.agent,
        project: secProj,
        relPath: f.relPath,
        title: sec.title,
        line: sec.line,
        snippet: makeSnippet(sec.body, terms) || '-',
      });
    }
  }

  hits.sort((a, b) => {
    const da = `${a.date} ${a.time || '00:00'}`;
    const db = `${b.date} ${b.time || '00:00'}`;
    return db.localeCompare(da) || a.relPath.localeCompare(b.relPath);
  });

  const cap = Math.max(1, Math.min(Number(limit) || 80, 300));
  return {
    total: hits.length,
    truncated: hits.length > cap,
    items: hits.slice(0, cap),
  };
}

export function getDailyTimeline({ agent = 'all', project = '', days = 30, limit = 100 } = {}) {
  const dailyRoot = join(VAULT_ROOT, '01-Daily');
  const minDate = cutoffDate(days);
  const projFilter = String(project || '').trim().toLowerCase();
  const entries = [];
  const discoveredProjects = new Set(PROTOCOL_PROJECTS);
  const agentCounts = { agy: 0, workbuddy: 0, codebuddy: 0 };

  if (existsSync(dailyRoot)) {
    for (const agentDir of readdirSync(dailyRoot, { withFileTypes: true })) {
      if (!agentDir.isDirectory()) continue;
      const ag = agentDir.name;
      const agPath = join(dailyRoot, ag);
      for (const monthDir of readdirSync(agPath, { withFileTypes: true })) {
        if (!monthDir.isDirectory() || !/^\d{4}-\d{2}$/.test(monthDir.name)) continue;
        const mPath = join(agPath, monthDir.name);
        for (const f of readdirSync(mPath, { withFileTypes: true })) {
          if (!f.isFile() || !f.name.endsWith('.md')) continue;
          const date = basename(f.name, '.md');
          if (!DATE_RE.test(date)) continue;
          if (minDate && date < minDate) continue;

          const absPath = join(mPath, f.name);
          const relPath = relative(VAULT_ROOT, absPath).replace(/\\/g, '/');
          let text;
          try {
            text = readFileSync(absPath, 'utf8').slice(0, MAX_READ_CHARS);
          } catch {
            continue;
          }
          const fm = parseFrontmatter(text.slice(0, 2000));
          const secs = splitSectionsWithLine(text, date);
          for (const sec of secs) {
            const mMeta = parseMetaComment(sec.body.slice(0, 400));
            const time = parseTimeComment(sec.body.slice(0, 400));
            const proj = mMeta.project || fm.project || 'general';
            if (proj && proj !== '-') discoveredProjects.add(proj);

            if (agent !== 'all' && ag !== agent) continue;
            if (projFilter && !proj.toLowerCase().includes(projFilter)) continue;

            if (ag in agentCounts) agentCounts[ag] += 1;
            const cleanBody = sec.body.replace(/<!--[\s\S]*?-->/g, '').trim();
            const excerpt = makeSnippet(cleanBody, []) || '(无正文)';
            entries.push({
              date,
              time,
              agent: ag,
              project: proj,
              title: sec.title,
              relPath,
              line: sec.line,
              excerpt,
              body: cleanBody.length > 2400 ? `${cleanBody.slice(0, 2400)}\n…[已截断，点打开查看全文]` : cleanBody,
            });
          }
        }
      }
    }
  }

  entries.sort((a, b) => {
    const ka = `${a.date} ${a.time || '00:00'}`;
    const kb = `${b.date} ${b.time || '00:00'}`;
    return kb.localeCompare(ka) || a.agent.localeCompare(b.agent);
  });

  const cap = Math.max(1, Math.min(Number(limit) || 100, 250));
  return {
    total: entries.length,
    truncated: entries.length > cap,
    agentCounts,
    availableProjects: Array.from(discoveredProjects),
    items: entries.slice(0, cap),
  };
}

export async function quickLogDaily({ agent = 'agy', project = 'general', title, body, date, time, dryRun = false }) {
  const allowed = new Set(['agy', 'workbuddy', 'codebuddy']);
  if (!allowed.has(agent)) {
    throw new Error(`不支持的 agent：${agent}`);
  }
  if (!String(title || '').trim()) throw new Error('主题标题不能为空');
  if (!String(body || '').trim()) throw new Error('正文不能为空');

  const tmp = join(tmpdir(), `mv-log-${process.pid}-${Date.now()}.md`);
  writeFileSync(tmp, String(body), 'utf8');
  try {
    const args = ['log', '--agent', agent, '--project', String(project || 'general'), '--title', String(title), '--body-file', tmp];
    if (date) args.push('--date', String(date));
    if (time) args.push('--time', String(time));
    if (dryRun) args.push('--dry-run');
    const { rc, out } = await runPythonScript(VAULT_IO, args);
    return { ok: rc === 0, dryRun: Boolean(dryRun), message: out };
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}
