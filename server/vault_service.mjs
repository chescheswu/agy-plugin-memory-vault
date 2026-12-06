import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function resolveVaultRoot() {
  const fromEnv = (process.env.VAULT_ROOT || process.env.CHESTER_VAULT_ROOT || '').trim();
  if (fromEnv) {
    const expanded = fromEnv.startsWith('~/') ? join(homedir(), fromEnv.slice(2)) : fromEnv;
    return realpathSync(resolve(expanded));
  }
  const dataDir = (process.env.PLUGIN_DATA || '').trim();
  if (dataDir) {
    const cfgPath = join(dataDir, 'vault_config.json');
    if (existsSync(cfgPath)) {
      try {
        const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
        if (typeof cfg.vaultRoot === 'string' && cfg.vaultRoot.trim()) {
          return realpathSync(resolve(cfg.vaultRoot.trim()));
        }
      } catch {
        /* fall through to the explicit error below */
      }
    }
  }
  throw new Error(
    'VAULT_ROOT is not configured. Set the VAULT_ROOT environment variable, or create ' +
      '${PLUGIN_DATA}/vault_config.json with {"vaultRoot": "/absolute/path/to/vault"}.'
  );
}

export const VAULT_ROOT = resolveVaultRoot();
export const TOOLS_DIR = join(VAULT_ROOT, '_tools');
export const VAULT_IO = join(TOOLS_DIR, 'vault_io.py');
export const VAULT_SEARCH = join(TOOLS_DIR, 'vault_search.py');
export const PYTHON_BIN =
  process.env.PYTHON_BIN || (existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3');
export const TRASH_BIN = '/usr/bin/trash';

const FORBIDDEN_TOP = new Set(['.git', '.locks', '.obsidian', '.workbuddy', '.DS_Store', '__pycache__']);
const INVALID_NAME_RE = /[\\/\0\r\n]|^\.\.?$/;

function isHiddenOrForbidden(name) {
  return !name || name.startsWith('.') || FORBIDDEN_TOP.has(name);
}

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

function sha16(str) {
  return createHash('sha1').update(str, 'utf8').digest('hex').slice(0, 16);
}

function resolveWithExistingAncestor(targetPath) {
  const abs = resolve(targetPath);
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const missing = [];
  let cur = abs;
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    missing.unshift(basename(cur));
    cur = parent;
  }
  const realBase = existsSync(cur) ? realpathSync(cur) : cur;
  return join(realBase, ...missing);
}

export function resolveVaultPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error('路径不能为空');
  }
  const expanded = rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath;
  const candidate = expanded.startsWith('/') ? expanded : join(VAULT_ROOT, expanded);
  const resolved = resolveWithExistingAncestor(candidate);
  const rel = relative(VAULT_ROOT, resolved);
  if (rel.startsWith('..') || rel === '..' || resolved === '..') {
    throw new Error(`路径不在主库内：${resolved}`);
  }
  return { absPath: resolved, relPath: rel.replace(/\\/g, '/') };
}

export function classifyPath(relPath) {
  const norm = (relPath || '').replace(/^\/+|\/+$/g, '');
  const parts = norm ? norm.split('/') : [];
  const top = parts[0] || '';
  const isForbidden = parts.some((p) => isHiddenOrForbidden(p));

  let zone = 'root';
  if (top === '99-Legacy') zone = 'legacy';
  else if (top === '_tools') zone = 'tools';
  else if (norm === '01-Daily/workbuddy' || norm.startsWith('01-Daily/workbuddy/')) zone = 'workbuddy_daily';
  else if (top === '01-Daily') zone = 'daily';
  else if (top === '00-Core') zone = 'core';
  else if (top === '00-Agents') zone = 'agents';
  else if (top === '02-Reviews') zone = 'reviews';

  const defaultReadOnly = zone === 'legacy' || zone === 'tools';
  const agentReadOnly = zone === 'legacy' || zone === 'workbuddy_daily' || zone === 'tools';

  let notice = '';
  if (zone === 'legacy') {
    notice = '99-Legacy 为封存只读区，默认锁定以防误改；如需修订请先临时解锁。';
  } else if (zone === 'tools') {
    notice = '_tools 为主库脚本正本区，默认只读。';
  } else if (zone === 'workbuddy_daily') {
    notice = '此目录为 WorkBuddy 日报证据区（Agent 侧只读），你本人可直接修订。';
  }

  return { zone, isForbidden, defaultReadOnly, agentReadOnly, notice };
}

export async function runPythonScript(scriptPath, args = []) {
  try {
    const { stdout, stderr } = await execFileAsync(PYTHON_BIN, [scriptPath, ...args], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
      maxBuffer: 10 * 1024 * 1024,
    });
    const out = [stdout?.trim(), stderr?.trim()].filter(Boolean).join('\n');
    return { rc: 0, out: out || 'OK' };
  } catch (err) {
    const out = [err.stdout?.toString().trim(), err.stderr?.toString().trim(), err.message]
      .filter(Boolean)
      .join('\n');
    return { rc: typeof err.code === 'number' ? err.code : 1, out: out || 'FAIL' };
  }
}

function writeTempMarkdown(content) {
  const p = join(tmpdir(), `mv-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.md`);
  writeFileSync(p, content, 'utf8');
  return p;
}

export function extractFrontmatter(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { hasFrontmatter: false, fields: [] };
  const fields = [];
  for (const line of m[1].split('\n')) {
    const kv = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (kv) {
      fields.push({ key: kv[1], value: kv[2].trim() });
    }
  }
  return { hasFrontmatter: true, fields };
}

export function extractOutline(text) {
  const lines = text.split('\n');
  const outline = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) {
      outline.push({ level: m[1].length, text: m[2], line: i + 1 });
    }
  }
  return outline;
}

export class VaultService {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.draftsDir = join(dataDir, 'drafts');
  }

  _draftPath(relPath) {
    return join(this.draftsDir, `${sha16(relPath)}.json`);
  }

  getDraft(relPath) {
    const p = this._draftPath(relPath);
    if (!existsSync(p)) return null;
    try {
      const data = JSON.parse(readFileSync(p, 'utf8'));
      if (data && data.relPath === relPath && typeof data.content === 'string') {
        return data;
      }
    } catch {
      return null;
    }
    return null;
  }

  saveDraft({ relPath, content, baseSha256 }) {
    const { relPath: normRel } = resolveVaultPath(relPath);
    const info = classifyPath(normRel);
    if (info.isForbidden) throw new Error('禁止为系统目录保存草稿');
    mkdirSync(this.draftsDir, { recursive: true });
    const payload = {
      relPath: normRel,
      content: String(content ?? ''),
      baseSha256: baseSha256 || '',
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${this._draftPath(normRel)}.tmp`;
    writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    renameSync(tmp, this._draftPath(normRel));
    return payload;
  }

  discardDraft(relPath) {
    const { relPath: normRel } = resolveVaultPath(relPath);
    const p = this._draftPath(normRel);
    if (existsSync(p)) {
      unlinkSync(p);
    }
    return { discarded: true, relPath: normRel };
  }

  listDraftRelPaths() {
    const set = new Set();
    if (!existsSync(this.draftsDir)) return set;
    for (const f of readdirSync(this.draftsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const d = JSON.parse(readFileSync(join(this.draftsDir, f), 'utf8'));
        if (d?.relPath) set.add(d.relPath);
      } catch {
        // ignore corrupt draft
      }
    }
    return set;
  }

  listTree({ includeTools = false, l0Paths = [] } = {}) {
    const l0Set = new Set(l0Paths.map((p) => p.replace(/^\/+/, '')));
    const draftSet = this.listDraftRelPaths();

    const walk = (absDir, relDir) => {
      const entries = readdirSync(absDir, { withFileTypes: true });
      const dirs = [];
      const files = [];

      for (const ent of entries) {
        if (isHiddenOrForbidden(ent.name)) continue;
        if (!relDir && ent.name === '_tools' && !includeTools) continue;

        const childRel = relDir ? `${relDir}/${ent.name}` : ent.name;
        const childAbs = join(absDir, ent.name);

        if (ent.isDirectory()) {
          const children = walk(childAbs, childRel);
          const info = classifyPath(childRel);
          dirs.push({
            kind: 'dir',
            name: ent.name,
            relPath: childRel,
            zone: info.zone,
            defaultReadOnly: info.defaultReadOnly,
            children,
          });
        } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
          const st = statSync(childAbs);
          const info = classifyPath(childRel);
          files.push({
            kind: 'file',
            name: ent.name,
            relPath: childRel,
            zone: info.zone,
            defaultReadOnly: info.defaultReadOnly,
            isL0: l0Set.has(childRel),
            hasDraft: draftSet.has(childRel),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      }

      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
      const isDailyMonth = /^01-Daily\/[^/]+\/\d{4}-\d{2}$/.test(relDir);
      files.sort((a, b) =>
        isDailyMonth
          ? b.name.localeCompare(a.name, 'en')
          : a.name.localeCompare(b.name, 'zh-Hans-CN')
      );
      return [...dirs, ...files];
    };

    return walk(VAULT_ROOT, '');
  }

  readFileForUi(rawPath) {
    const { absPath, relPath } = resolveVaultPath(rawPath);
    const info = classifyPath(relPath);
    if (info.isForbidden) {
      throw new Error(`系统目录禁止读取：${relPath}`);
    }
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      throw new Error(`文件不存在：${relPath}`);
    }
    const buf = readFileSync(absPath);
    const content = buf.toString('utf8');
    const sha256 = createHash('sha256').update(buf).digest('hex');
    const draft = this.getDraft(relPath);
    return {
      relPath,
      absPath,
      name: basename(absPath),
      content,
      sha256,
      zone: info.zone,
      defaultReadOnly: info.defaultReadOnly,
      notice: info.notice,
      frontmatter: extractFrontmatter(content),
      outline: extractOutline(content),
      draft,
    };
  }

  async saveFileForUi({ relPath, content, expectSha256, unlockReadOnly = false, forceOverwrite = false }) {
    const { absPath, relPath: normRel } = resolveVaultPath(relPath);
    const info = classifyPath(normRel);
    if (info.isForbidden) {
      throw new Error(`系统目录禁止写入：${normRel}`);
    }
    if (info.defaultReadOnly && !unlockReadOnly) {
      throw new Error(`保护区只读（${info.zone}），请先在界面点击「临时解锁本次编辑」。`);
    }
    const text = String(content ?? '');
    if (!text.trim()) {
      throw new Error('文件内容不能为空（vault_io.py 要求正文至少包含非空白字符）。');
    }

    if (forceOverwrite && existsSync(absPath)) {
      const diskOld = readFileSync(absPath, 'utf8');
      this.saveDraft({
        relPath: `${normRel}.__conflict_backup__`,
        content: diskOld,
        baseSha256: sha256Text(diskOld),
      });
    }

    const tmp = writeTempMarkdown(text);
    try {
      const args = ['replace', '--file', absPath, '--content-file', tmp];
      if (!forceOverwrite && expectSha256) {
        args.push('--expect-sha256', expectSha256);
      }
      const { rc, out } = await runPythonScript(VAULT_IO, args);
      if (rc !== 0) {
        if (out.includes('SHA 不符') && existsSync(absPath)) {
          const diskContent = readFileSync(absPath, 'utf8');
          const diskSha256 = sha256Text(diskContent);
          return {
            ok: false,
            conflict: true,
            diskContent,
            diskSha256,
            message: out,
          };
        }
        return { ok: false, conflict: false, message: out };
      }

      this.discardDraft(normRel);
      const newSha256 = sha256File(absPath);
      return {
        ok: true,
        conflict: false,
        relPath: normRel,
        sha256: newSha256,
        frontmatter: extractFrontmatter(text),
        outline: extractOutline(text),
        message: out,
      };
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore temp cleanup failure
      }
    }
  }

  async createEntry({ parentRelDir = '', name, kind = 'file', initialContent = '', unlockReadOnly = false }) {
    const cleanName = String(name || '').trim();
    if (!cleanName || INVALID_NAME_RE.test(cleanName)) {
      throw new Error('名称不合法（不能包含路径分隔符或 ..）');
    }
    const finalName = kind === 'file' && extname(cleanName).toLowerCase() !== '.md'
      ? `${cleanName}.md`
      : cleanName;

    const parent = parentRelDir ? resolveVaultPath(parentRelDir) : { absPath: VAULT_ROOT, relPath: '' };
    if (!existsSync(parent.absPath) || !statSync(parent.absPath).isDirectory()) {
      throw new Error(`父目录不存在：${parent.relPath || '/'}`);
    }
    const targetRel = parent.relPath ? `${parent.relPath}/${finalName}` : finalName;
    const { absPath } = resolveVaultPath(targetRel);
    const info = classifyPath(targetRel);
    if (info.isForbidden || info.zone === 'tools') {
      throw new Error(`禁止在此目录创建：${targetRel}`);
    }
    if (info.defaultReadOnly && !unlockReadOnly) {
      throw new Error('保护区默认只读，请先解锁再新建。');
    }
    if (existsSync(absPath)) {
      throw new Error(`目标已存在：${targetRel}`);
    }

    if (kind === 'dir') {
      mkdirSync(absPath, { recursive: false });
      return { ok: true, kind: 'dir', relPath: targetRel };
    }

    const title = finalName.replace(/\.md$/i, '');
    const body = initialContent && initialContent.trim() ? initialContent : `# ${title}\n\n`;
    const tmp = writeTempMarkdown(body);
    try {
      const { rc, out } = await runPythonScript(VAULT_IO, ['replace', '--file', absPath, '--content-file', tmp]);
      if (rc !== 0) {
        throw new Error(out);
      }
      return { ok: true, kind: 'file', relPath: targetRel, message: out };
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }

  renameEntry({ relPath, newName, unlockReadOnly = false }) {
    const cleanName = String(newName || '').trim();
    if (!cleanName || INVALID_NAME_RE.test(cleanName)) {
      throw new Error('新名称不合法');
    }
    const { absPath, relPath: normRel } = resolveVaultPath(relPath);
    if (!normRel) throw new Error('不能重命名主库根目录');
    const info = classifyPath(normRel);
    if (info.isForbidden || info.zone === 'tools') {
      throw new Error(`禁止重命名系统或工具目录文件：${normRel}`);
    }
    if (info.defaultReadOnly && !unlockReadOnly) {
      throw new Error('保护区默认只读，请先解锁再重命名。');
    }
    if (!existsSync(absPath)) {
      throw new Error(`文件或目录不存在：${normRel}`);
    }

    const isFile = statSync(absPath).isFile();
    const finalName = isFile && extname(cleanName).toLowerCase() !== '.md' ? `${cleanName}.md` : cleanName;
    const parentRel = dirname(normRel) === '.' ? '' : dirname(normRel);
    const nextRel = parentRel ? `${parentRel}/${finalName}` : finalName;
    const { absPath: nextAbs } = resolveVaultPath(nextRel);
    if (existsSync(nextAbs)) {
      throw new Error(`目标名称已存在：${nextRel}`);
    }

    renameSync(absPath, nextAbs);
    const oldDraft = this.getDraft(normRel);
    if (oldDraft) {
      this.saveDraft({ relPath: nextRel, content: oldDraft.content, baseSha256: oldDraft.baseSha256 });
      this.discardDraft(normRel);
    }
    return { ok: true, oldRelPath: normRel, newRelPath: nextRel };
  }

  async trashEntry({ relPath, unlockReadOnly = false }) {
    const { absPath, relPath: normRel } = resolveVaultPath(relPath);
    if (!normRel) throw new Error('不能删除主库根目录');
    const info = classifyPath(normRel);
    if (info.isForbidden || info.zone === 'tools') {
      throw new Error(`系统/工具目录禁止删除：${normRel}`);
    }
    if (info.defaultReadOnly && !unlockReadOnly) {
      throw new Error('保护区默认只读，请先解锁后再移入废纸篓。');
    }
    if (!existsSync(absPath)) {
      throw new Error(`目标不存在：${normRel}`);
    }
    await execFileAsync(TRASH_BIN, [absPath]);
    this.discardDraft(normRel);
    return { ok: true, trashed: normRel };
  }

  resolveWikilink(rawTarget) {
    const cleaned = String(rawTarget || '')
      .split('|')[0]
      .split('#')[0]
      .trim()
      .replace(/^\/+/, '');
    if (!cleaned) return { found: false };

    const allFiles = [];
    const walk = (absDir, relDir) => {
      for (const ent of readdirSync(absDir, { withFileTypes: true })) {
        if (isHiddenOrForbidden(ent.name) || ent.name === '_tools') continue;
        const r = relDir ? `${relDir}/${ent.name}` : ent.name;
        const a = join(absDir, ent.name);
        if (ent.isDirectory()) walk(a, r);
        else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) allFiles.push(r);
      }
    };
    walk(VAULT_ROOT, '');

    const targetWithExt = cleaned.toLowerCase().endsWith('.md') ? cleaned : `${cleaned}.md`;
    const exact = allFiles.find((f) => f.toLowerCase() === targetWithExt.toLowerCase());
    if (exact) return { found: true, relPath: exact };

    const baseTarget = basename(targetWithExt).toLowerCase();
    const byName = allFiles.filter((f) => basename(f).toLowerCase() === baseTarget);
    if (byName.length > 0) {
      byName.sort((a, b) => a.length - b.length);
      return { found: true, relPath: byName[0] };
    }
    return { found: false };
  }

  // ---- Legacy 7 Agent MCP tools (preserve exact semantics & guardrails) ----

  async agentVaultLog(args) {
    const tmp = writeTempMarkdown(String(args.body ?? ''));
    try {
      const cmdArgs = [
        'log',
        '--agent',
        'agy',
        '--project',
        String(args.project ?? ''),
        '--title',
        String(args.title ?? ''),
        '--body-file',
        tmp,
      ];
      if (args.date) cmdArgs.push('--date', String(args.date));
      if (args.time) cmdArgs.push('--time', String(args.time));
      if (args.dry_run) cmdArgs.push('--dry-run');
      return await runPythonScript(VAULT_IO, cmdArgs);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }

  async agentVaultSearch(args) {
    const query = String(args.query ?? '').trim();
    if (!query) return { rc: 1, out: 'query 不能为空' };
    // Bugfix over old python wrapper: pass query as a single argument for argparse --query
    const cmdArgs = ['find', '--query', query];
    if (args.project) cmdArgs.push('--project', String(args.project));
    if (args.agent) cmdArgs.push('--agent', String(args.agent));
    if (args.scope) cmdArgs.push('--scope', String(args.scope));
    if (args.days !== undefined && args.days !== null) cmdArgs.push('--days', String(Number(args.days)));
    if (args.limit !== undefined && args.limit !== null) cmdArgs.push('--limit', String(Number(args.limit)));
    return await runPythonScript(VAULT_SEARCH, cmdArgs);
  }

  async agentVaultRead(args) {
    const { absPath } = resolveVaultPath(String(args.file ?? ''));
    const cmdArgs = ['read', '--file', absPath, '--section', String(args.section ?? '')];
    if (args.limit !== undefined && args.limit !== null) cmdArgs.push('--limit', String(Number(args.limit)));
    return await runPythonScript(VAULT_SEARCH, cmdArgs);
  }

  async agentVaultStatus() {
    return await runPythonScript(VAULT_IO, ['status']);
  }

  async agentVaultAppend(args) {
    const { absPath, relPath } = resolveVaultPath(String(args.file ?? ''));
    const info = classifyPath(relPath);
    if (info.agentReadOnly) {
      return { rc: 1, out: `FAIL 只读保护区禁止写入：${absPath}` };
    }
    const tmp = writeTempMarkdown(String(args.content ?? ''));
    try {
      const cmdArgs = ['append', '--file', absPath, '--content-file', tmp];
      if (args.expect_sha256) cmdArgs.push('--expect-sha256', String(args.expect_sha256));
      return await runPythonScript(VAULT_IO, cmdArgs);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }

  async agentVaultPatch(args) {
    const { absPath, relPath } = resolveVaultPath(String(args.file ?? ''));
    const info = classifyPath(relPath);
    if (info.agentReadOnly) {
      return { rc: 1, out: `FAIL 只读保护区禁止写入：${absPath}` };
    }
    const ftmp = writeTempMarkdown(String(args.find ?? ''));
    const rtmp = writeTempMarkdown(String(args.replace ?? ''));
    try {
      const cmdArgs = ['patch', '--file', absPath, '--find-file', ftmp, '--replace-file', rtmp];
      if (args.expect_sha256) cmdArgs.push('--expect-sha256', String(args.expect_sha256));
      if (args.all) cmdArgs.push('--all');
      return await runPythonScript(VAULT_IO, cmdArgs);
    } finally {
      for (const t of [ftmp, rtmp]) {
        try {
          unlinkSync(t);
        } catch {
          // ignore
        }
      }
    }
  }

  async agentVaultReplace(args) {
    const { absPath, relPath } = resolveVaultPath(String(args.file ?? ''));
    const info = classifyPath(relPath);
    if (info.agentReadOnly) {
      return { rc: 1, out: `FAIL 只读保护区禁止写入：${absPath}` };
    }
    const tmp = writeTempMarkdown(String(args.content ?? ''));
    try {
      const cmdArgs = ['replace', '--file', absPath, '--content-file', tmp];
      if (args.expect_sha256) cmdArgs.push('--expect-sha256', String(args.expect_sha256));
      return await runPythonScript(VAULT_IO, cmdArgs);
    } finally {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore
      }
    }
  }
}
