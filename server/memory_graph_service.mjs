import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { getVaultRoot } from './vault_config.mjs';
import { classifyPath, resolveVaultPath } from './vault_service.mjs';

const execFileAsync = promisify(execFile);
const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_GRAPH_FILES = 200;
const FORBIDDEN_SEGMENTS = new Set(['.git', '.locks', '.obsidian', '.workbuddy', '.DS_Store', '__pycache__', '_tools', '.trash']);

function isHiddenOrExcluded(relPath) {
  if (!relPath) return true;
  const parts = String(relPath).replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length === 0) return true;
  return parts.some((p) => p.startsWith('.') || FORBIDDEN_SEGMENTS.has(p));
}

function isIncludedMarkdown(relPath, includeLegacy) {
  if (!relPath || !relPath.endsWith('.md')) return false;
  if (isHiddenOrExcluded(relPath)) return false;
  if (!includeLegacy && (relPath === '99-Legacy' || relPath.startsWith('99-Legacy/'))) return false;
  return true;
}

async function runGit(vaultRoot, args) {
  const { stdout } = await execFileAsync('git', ['-C', vaultRoot, '-c', 'core.quotepath=false', ...args], {
    maxBuffer: GIT_MAX_BUFFER,
  });
  return String(stdout || '');
}

function parsePorcelainStatus(raw) {
  const map = new Map();
  for (const line of raw.split('\n')) {
    if (!line || line.length < 4) continue;
    const xy = line.slice(0, 2);
    let pathPart = line.slice(3).trim();
    if (pathPart.includes(' -> ')) {
      pathPart = pathPart.split(' -> ').pop().trim();
    }
    if ((pathPart.startsWith('"') && pathPart.endsWith('"')) || (pathPart.startsWith("'") && pathPart.endsWith("'"))) {
      pathPart = pathPart.slice(1, -1);
    }
    if (!pathPart) continue;
    let op = 'modified';
    if (xy === '??' || xy.includes('A')) op = 'added';
    else if (xy.includes('D')) op = 'deleted';
    map.set(pathPart, op);
  }
  return map;
}

function parseNumstatLines(raw) {
  const stats = new Map();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const relPath = parts.slice(2).join('\t').trim();
    if (relPath) stats.set(relPath, { insertions: ins, deletions: del });
  }
  return stats;
}

function parseCommitLogNameStatus(raw) {
  const commits = new Map();
  const order = [];
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('COMMIT|')) {
      const [, hash, timestamp, ...msgParts] = line.split('|');
      cur = {
        hash,
        timestamp,
        label: msgParts.join('|').trim() || hash.slice(0, 7),
        events: new Map(),
      };
      commits.set(hash, cur);
      order.push(hash);
      continue;
    }
    if (!cur || !line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 2) continue;
    const code = parts[0].trim();
    const relPath = (parts.length >= 3 ? parts[2] : parts[1]).trim();
    if (!relPath) continue;
    let op = 'modified';
    if (code.startsWith('A')) op = 'added';
    else if (code.startsWith('D')) op = 'deleted';
    cur.events.set(relPath, { op, relPath, insertions: 0, deletions: 0 });
  }
  return { commits, order };
}

function mergeCommitNumstat(commits, raw) {
  let cur = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('COMMIT|')) {
      const [, hash] = line.split('|');
      cur = commits.get(hash) || null;
      continue;
    }
    if (!cur || !line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const ins = parts[0] === '-' ? 0 : Number.parseInt(parts[0], 10) || 0;
    const del = parts[1] === '-' ? 0 : Number.parseInt(parts[1], 10) || 0;
    const relPath = parts.slice(2).join('\t').trim();
    const ev = cur.events.get(relPath);
    if (ev) {
      ev.insertions = ins;
      ev.deletions = del;
    }
  }
}

function walkVaultMarkdown(vaultRoot, includeLegacy) {
  const files = [];
  const walk = (absDir) => {
    let entries = [];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || FORBIDDEN_SEGMENTS.has(ent.name)) continue;
      const full = join(absDir, ent.name);
      const rel = relative(vaultRoot, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (!includeLegacy && rel === '99-Legacy') continue;
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        if (isIncludedMarkdown(rel, includeLegacy)) files.push({ absPath: full, relPath: rel });
      }
    }
  };
  walk(vaultRoot);
  return files;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'your', 'note',
  'notes', 'readme', 'core', 'agent', 'agy', 'workbuddy', 'codebuddy', 'todo',
  'done', 'true', 'false', 'null', 'none', 'general', 'http', 'https',
]);

function normalizeKeyword(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/^#+/, '')
    .replace(/^["'`[\]()]+|["'`[\]().,:;!?]+$/g, '')
    .trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 26) return '';
  if (/^\d+$/.test(cleaned)) return '';
  if (STOP_WORDS.has(cleaned.toLowerCase())) return '';
  return cleaned;
}

function extractNoteMetadata(text) {
  const wikilinks = [];
  const keywords = new Map(); // normalizedLower -> { label, weight }
  const addKw = (raw, weight = 1) => {
    const label = normalizeKeyword(raw);
    if (!label) return;
    const key = label.toLowerCase();
    const prev = keywords.get(key);
    if (!prev) keywords.set(key, { label, weight });
    else prev.weight += weight;
  };

  // Frontmatter tags & project
  const fmMatch = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fmMatch) {
    for (const line of fmMatch[1].split('\n')) {
      const mTags = line.match(/^(tags|keywords|topics)\s*:\s*(.+)$/i);
      if (mTags) {
        const val = mTags[2].replace(/^\[|\]$/g, '');
        for (const item of val.split(/[,，]/)) addKw(item, 3);
      }
      const mProj = line.match(/^project\s*:\s*(.+)$/i);
      if (mProj) addKw(mProj[1], 3);
    }
  }

  // Meta comments: <!-- m project=X agent=Y -->
  const metaRegex = /<!--\s*m\s+([^>]+?)\s*-->/g;
  let mm;
  while ((mm = metaRegex.exec(text)) !== null) {
    const projMatch = mm[1].match(/project=([^\s]+)/);
    if (projMatch) addKw(projMatch[1], 3);
  }

  // Strip code fences before scanning hashtags, headings, and wikilinks
  const lines = text.split('\n');
  let inFence = false;
  let headingsSeen = 0;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;

    // Wikilinks [[target|alias]]
    const wlRe = /\[\[([^\]\n]+)\]\]/g;
    let wm;
    while ((wm = wlRe.exec(line)) !== null) {
      const target = wm[1].split('|')[0].split('#')[0].trim();
      if (target) wikilinks.push(target);
    }

    // Inline #hashtags (not markdown headings)
    if (!/^\s*#/.test(line)) {
      const htRe = /(?:^|[\s(])#([A-Za-z0-9_\u4e00-\u9fa5-]{2,24})/g;
      let hm;
      while ((hm = htRe.exec(line)) !== null) {
        addKw(hm[1], 2);
      }
    } else if (headingsSeen < 4) {
      const hd = line.match(/^#{1,3}\s+(.+)$/);
      if (hd) {
        headingsSeen += 1;
        const cleanHd = hd[1].replace(/<!--[\s\S]*?-->/g, '').trim();
        for (const tok of cleanHd.split(/[\s/·|:：,，()（）[\]]+/)) {
          if (tok.length >= 3 && tok.length <= 20 && /^[A-Za-z0-9_\u4e00-\u9fa5-]+$/.test(tok)) {
            addKw(tok, 1);
          }
        }
      }
    }
  }

  return {
    wikilinks: Array.from(new Set(wikilinks)),
    keywords: Array.from(keywords.values()),
  };
}

export async function buildMemoryGraph({ l0Paths = [], proposals = [], maxCommits = 16 } = {}) {
  const vaultRoot = getVaultRoot();
  if (!vaultRoot) {
    return {
      generatedAt: new Date().toISOString(),
      gitAvailable: false,
      includeLegacy: false,
      stats: { totalFiles: 0, added: 0, modified: 0, deleted: 0, proposals: 0, keywords: 0, commits: 0 },
      nodes: [],
      edges: [],
      snapshots: [],
    };
  }
  const includeLegacy = false;
  const limitCommits = Math.max(4, Math.min(Number(maxCommits) || 16, 40));
  const l0Set = new Set(l0Paths);

  const proposalCountByPath = new Map();
  for (const p of proposals) {
    if (p && p.status === 'pending' && p.relPath) {
      proposalCountByPath.set(p.relPath, (proposalCountByPath.get(p.relPath) || 0) + 1);
    }
  }

  let gitAvailable = true;
  let workingMap = new Map();
  let workingNumstat = new Map();
  const snapshots = [];
  const fileHistoryMap = new Map(); // relPath -> [{ hash, timestamp, op, insertions, deletions, label }]

  try {
    const [statusRaw, diffNumRaw, logStatusRaw, logNumRaw] = await Promise.all([
      runGit(vaultRoot, ['status', '--porcelain=v1', '-uall']),
      runGit(vaultRoot, ['diff', '--numstat', 'HEAD']),
      runGit(vaultRoot, ['log', '-n', String(limitCommits), '--date=iso-strict', '--format=COMMIT|%H|%aI|%s', '--name-status']),
      runGit(vaultRoot, ['log', '-n', String(limitCommits), '--date=iso-strict', '--format=COMMIT|%H|%aI|%s', '--numstat']),
    ]);

    workingMap = parsePorcelainStatus(statusRaw);
    workingNumstat = parseNumstatLines(diffNumRaw);

    const { commits, order } = parseCommitLogNameStatus(logStatusRaw);
    mergeCommitNumstat(commits, logNumRaw);

    // Chronological oldest -> newest
    for (const hash of [...order].reverse()) {
      const c = commits.get(hash);
      if (!c) continue;
      const events = [];
      let added = 0;
      let modified = 0;
      let deleted = 0;
      for (const ev of c.events.values()) {
        if (!isIncludedMarkdown(ev.relPath, includeLegacy)) continue;
        events.push(ev);
        if (ev.op === 'added') added += 1;
        else if (ev.op === 'deleted') deleted += 1;
        else modified += 1;

        if (!fileHistoryMap.has(ev.relPath)) fileHistoryMap.set(ev.relPath, []);
        fileHistoryMap.get(ev.relPath).unshift({
          hash: c.hash,
          timestamp: c.timestamp,
          op: ev.op,
          insertions: ev.insertions,
          deletions: ev.deletions,
          label: c.label,
        });
      }
      if (events.length > 0) {
        snapshots.push({
          id: c.hash.slice(0, 8),
          hash: c.hash,
          timestamp: c.timestamp,
          label: c.label,
          counts: { added, modified, deleted },
          events,
        });
      }
    }
  } catch {
    gitAvailable = false;
  }

  // Walk current disk files (capped at MAX_GRAPH_FILES to keep canvas fast)
  const allDiskFiles = walkVaultMarkdown(vaultRoot, includeLegacy);
  const totalFilesCount = allDiskFiles.length;
  let diskFiles = allDiskFiles;
  if (allDiskFiles.length > MAX_GRAPH_FILES) {
    diskFiles = [...allDiskFiles]
      .sort((a, b) => {
        const score = (p) =>
          (workingMap.has(p) ? 4 : 0) +
          (l0Set.has(p) ? 3 : 0) +
          (proposalCountByPath.has(p) ? 2 : 0) +
          (p.startsWith('00-') ? 1 : 0);
        return score(b.relPath) - score(a.relPath);
      })
      .slice(0, MAX_GRAPH_FILES);
  }
  const diskPathSet = new Set(diskFiles.map((f) => f.relPath));

  // Build LIVE snapshot from working tree changes
  const liveEvents = [];
  for (const [relPath, op] of workingMap.entries()) {
    if (!isIncludedMarkdown(relPath, includeLegacy)) continue;
    let stat = workingNumstat.get(relPath);
    if (!stat && op === 'added' && existsSync(join(vaultRoot, relPath))) {
      try {
        const txt = readFileSync(join(vaultRoot, relPath), 'utf8');
        stat = { insertions: txt.split('\n').length, deletions: 0 };
      } catch {
        stat = { insertions: 0, deletions: 0 };
      }
    }
    liveEvents.push({
      op,
      relPath,
      insertions: stat?.insertions || 0,
      deletions: stat?.deletions || 0,
    });
  }

  if (liveEvents.length > 0) {
    snapshots.push({
      id: 'LIVE',
      hash: '',
      timestamp: new Date().toISOString(),
      label: 'Live Working Tree',
      counts: {
        added: liveEvents.filter((e) => e.op === 'added').length,
        modified: liveEvents.filter((e) => e.op === 'modified').length,
        deleted: liveEvents.filter((e) => e.op === 'deleted').length,
      },
      events: liveEvents,
    });
  }

  // Recent commit paths (last 2 commits) for subtle recency highlight when working tree is clean
  const recentCommitOp = new Map();
  const nonLiveSnaps = snapshots.filter((s) => s.id !== 'LIVE');
  for (const snap of nonLiveSnaps.slice(-2)) {
    for (const ev of snap.events) {
      recentCommitOp.set(ev.relPath, ev.op);
    }
  }

  const nodes = [];
  const edges = [];
  const nodeById = new Map();
  const folderChildren = new Map();

  const addNode = (node) => {
    nodes.push(node);
    nodeById.set(node.id, node);
    return node;
  };

  addNode({
    id: 'root',
    kind: 'root',
    label: 'Memory Core',
    relPath: '',
    zone: 'root',
    mutation: 'stable',
    live: false,
    depth: 0,
    hasAdded: false,
    hasModified: false,
    hasDeleted: false,
    childCount: 0,
    proposals: 0,
  });

  const ensureFolderChain = (relPath) => {
    const parts = relPath.split('/');
    parts.pop();
    let parentId = 'root';
    let acc = '';
    for (let i = 0; i < parts.length; i += 1) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      const fId = `dir:${acc}`;
      if (!nodeById.has(fId)) {
        const cls = classifyPath(acc);
        addNode({
          id: fId,
          kind: 'folder',
          label: parts[i],
          relPath: acc,
          zone: cls.zone,
          mutation: 'stable',
          live: false,
          depth: i + 1,
          parentId,
          hasAdded: false,
          hasModified: false,
          hasDeleted: false,
          childCount: 0,
          proposals: 0,
        });
        edges.push({ id: `e:${parentId}->${fId}`, source: parentId, target: fId, kind: 'tree' });
      }
      parentId = fId;
    }
    return parentId;
  };

  const fileNodes = [];
  const fileByLowerName = new Map();
  const keywordGlobal = new Map(); // lower -> { label, totalWeight, fileEdges: Map<fileId, weight> }

  let addedCount = 0;
  let modifiedCount = 0;
  let deletedCount = 0;
  let totalProposals = 0;

  for (const f of diskFiles) {
    const parentId = ensureFolderChain(f.relPath);
    const cls = classifyPath(f.relPath);
    let size = 0;
    let mtimeMs = 0;
    let lineCount = 0;
    let meta = { wikilinks: [], keywords: [] };

    try {
      const st = statSync(f.absPath);
      size = st.size;
      mtimeMs = st.mtimeMs;
      if (size <= 256 * 1024) {
        const content = readFileSync(f.absPath, 'utf8');
        lineCount = content.split('\n').length;
        meta = extractNoteMetadata(content);
      }
    } catch {
      // ignore unreadable file
    }

    const workOp = workingMap.get(f.relPath);
    const recOp = recentCommitOp.get(f.relPath);
    const mutation = workOp || (recOp && recOp !== 'deleted' ? recOp : 'stable');
    const live = Boolean(workOp);
    const stat = workingNumstat.get(f.relPath) || (workOp === 'added' ? { insertions: lineCount, deletions: 0 } : { insertions: 0, deletions: 0 });
    const proposalsForFile = proposalCountByPath.get(f.relPath) || 0;

    if (mutation === 'added') addedCount += 1;
    else if (mutation === 'modified') modifiedCount += 1;
    totalProposals += proposalsForFile;

    const fId = `file:${f.relPath}`;
    const node = addNode({
      id: fId,
      kind: 'file',
      label: basename(f.relPath, '.md'),
      relPath: f.relPath,
      zone: cls.zone,
      isL0: l0Set.has(f.relPath),
      mutation,
      live,
      existsOnDisk: true,
      insertions: stat.insertions,
      deletions: stat.deletions,
      lineCount,
      size,
      mtimeMs,
      proposals: proposalsForFile,
      depth: f.relPath.split('/').length,
      parentId,
      wikilinks: meta.wikilinks,
      history: (fileHistoryMap.get(f.relPath) || []).slice(0, 8),
    });

    fileNodes.push(node);
    const baseKey = basename(f.relPath, '.md').toLowerCase();
    fileByLowerName.set(baseKey, fId);
    fileByLowerName.set(f.relPath.toLowerCase(), fId);
    fileByLowerName.set(f.relPath.replace(/\.md$/i, '').toLowerCase(), fId);

    edges.push({ id: `e:${parentId}->${fId}`, source: parentId, target: fId, kind: 'tree' });
    folderChildren.set(parentId, (folderChildren.get(parentId) || 0) + 1);

    for (const kw of meta.keywords) {
      const k = kw.label.toLowerCase();
      if (!keywordGlobal.has(k)) {
        keywordGlobal.set(k, { label: kw.label, totalWeight: 0, files: new Map() });
      }
      const entry = keywordGlobal.get(k);
      entry.totalWeight += kw.weight;
      entry.files.set(fId, (entry.files.get(fId) || 0) + kw.weight);
    }
  }

  // Add deleted ghost nodes (working tree deleted OR deleted in recent commits and absent from disk)
  const ghostCandidates = new Set();
  for (const [relPath, op] of workingMap.entries()) {
    if (op === 'deleted' && isIncludedMarkdown(relPath, includeLegacy) && !diskPathSet.has(relPath)) {
      ghostCandidates.add(relPath);
    }
  }
  for (const snap of snapshots.slice(-4)) {
    for (const ev of snap.events) {
      if (ev.op === 'deleted' && isIncludedMarkdown(ev.relPath, includeLegacy) && !diskPathSet.has(ev.relPath)) {
        ghostCandidates.add(ev.relPath);
      }
    }
  }

  for (const relPath of ghostCandidates) {
    const parentId = ensureFolderChain(relPath);
    const cls = classifyPath(relPath);
    const stat = workingNumstat.get(relPath) || { insertions: 0, deletions: 0 };
    const fId = `file:${relPath}`;
    deletedCount += 1;
    addNode({
      id: fId,
      kind: 'file',
      label: basename(relPath, '.md'),
      relPath,
      zone: cls.zone,
      isL0: false,
      mutation: 'deleted',
      live: workingMap.get(relPath) === 'deleted',
      existsOnDisk: false,
      insertions: stat.insertions,
      deletions: stat.deletions,
      lineCount: 0,
      size: 0,
      mtimeMs: 0,
      proposals: proposalCountByPath.get(relPath) || 0,
      depth: relPath.split('/').length,
      parentId,
      wikilinks: [],
      history: (fileHistoryMap.get(relPath) || []).slice(0, 8),
    });
    edges.push({ id: `e:${parentId}->${fId}`, source: parentId, target: fId, kind: 'tree' });
  }

  // Propagate mutation badges & child counts up the folder tree
  for (const node of nodes) {
    if (node.kind !== 'file') continue;
    let curParent = node.parentId;
    while (curParent && nodeById.has(curParent)) {
      const pNode = nodeById.get(curParent);
      pNode.childCount = (pNode.childCount || 0) + 1;
      if (node.mutation === 'added') pNode.hasAdded = true;
      if (node.mutation === 'modified') pNode.hasModified = true;
      if (node.mutation === 'deleted') pNode.hasDeleted = true;
      if (node.proposals > 0) pNode.proposals = (pNode.proposals || 0) + node.proposals;
      curParent = pNode.parentId;
    }
  }

  // Wikilink edges
  const seenEdge = new Set();
  for (const fn of fileNodes) {
    for (const target of fn.wikilinks || []) {
      const norm = target.toLowerCase();
      const targetId = fileByLowerName.get(norm) || fileByLowerName.get(`${norm}.md`);
      if (targetId && targetId !== fn.id) {
        const key = `${fn.id}=>${targetId}`;
        if (!seenEdge.has(key)) {
          seenEdge.add(key);
          edges.push({ id: `wl:${key}`, source: fn.id, target: targetId, kind: 'wikilink' });
        }
      }
    }
  }

  // Select top ~28 high-signal keyword nodes
  const rankedKeywords = Array.from(keywordGlobal.values())
    .filter((k) => k.files.size >= 2 || k.totalWeight >= 6)
    .sort((a, b) => b.files.size * 3 + b.totalWeight - (a.files.size * 3 + a.totalWeight))
    .slice(0, 28);

  for (const kw of rankedKeywords) {
    const kwId = `kw:${kw.label.toLowerCase()}`;
    addNode({
      id: kwId,
      kind: 'keyword',
      label: kw.label,
      relPath: '',
      zone: 'keyword',
      mutation: 'stable',
      live: false,
      count: kw.files.size,
      depth: 99,
    });
    for (const [fileId] of kw.files.entries()) {
      edges.push({ id: `kw:${kwId}->${fileId}`, source: kwId, target: fileId, kind: 'keyword' });
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    gitAvailable,
    includeLegacy,
    stats: {
      totalFiles: totalFilesCount,
      added: addedCount,
      modified: modifiedCount,
      deleted: deletedCount,
      proposals: totalProposals,
      keywords: rankedKeywords.length,
      commits: nonLiveSnaps.length,
    },
    nodes,
    edges,
    snapshots,
  };
}

function parseUnifiedDiff(raw, maxLines = 180) {
  const all = String(raw || '').split('\n');
  const lines = [];
  let insertions = 0;
  let deletions = 0;
  let inHunk = false;

  for (const line of all) {
    if (line.startsWith('@@')) {
      inHunk = true;
      if (lines.length < maxLines) lines.push({ type: 'hunk', text: line });
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) {
      insertions += 1;
      if (lines.length < maxLines) lines.push({ type: 'add', text: line });
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      deletions += 1;
      if (lines.length < maxLines) lines.push({ type: 'del', text: line });
    } else if (lines.length < maxLines) {
      lines.push({ type: 'ctx', text: line });
    }
  }

  return {
    lines,
    insertions,
    deletions,
    truncated: lines.length >= maxLines && all.length > maxLines,
  };
}

export async function getNodeDiff({ relPath, commitHash = '' } = {}) {
  const vaultRoot = getVaultRoot();
  if (!vaultRoot) throw new Error('Vault 尚未初始化');
  const raw = String(relPath || '').trim();
  if (!raw || raw.startsWith('/') || raw.includes('..')) {
    throw new Error('路径不合法');
  }
  const { absPath, relPath: safeRel } = resolveVaultPath(raw);
  if (isHiddenOrExcluded(safeRel)) {
    throw new Error(`禁止访问受保护路径：${safeRel}`);
  }

  const hash = String(commitHash || '').trim();
  if (hash && !/^[0-9a-f]{7,40}$/i.test(hash)) {
    throw new Error('commitHash 格式不合法');
  }

  const existsOnDisk = existsSync(absPath) && statSync(absPath).isFile();

  if (hash) {
    const rawDiff = await runGit(vaultRoot, ['show', '--format=', '--unified=3', hash, '--', safeRel]);
    const parsed = parseUnifiedDiff(rawDiff);
    return {
      relPath: safeRel,
      commitHash: hash,
      status: 'commit',
      existsOnDisk,
      ...parsed,
    };
  }

  // Check if tracked in Git
  let tracked = false;
  try {
    await runGit(vaultRoot, ['ls-files', '--error-unmatch', '--', safeRel]);
    tracked = true;
  } catch {
    tracked = false;
  }

  if (tracked) {
    const workDiff = await runGit(vaultRoot, ['diff', '--unified=3', 'HEAD', '--', safeRel]);
    if (workDiff.trim()) {
      const parsed = parseUnifiedDiff(workDiff);
      return {
        relPath: safeRel,
        commitHash: '',
        status: existsOnDisk ? 'modified' : 'deleted',
        existsOnDisk,
        ...parsed,
      };
    }

    // Clean relative to HEAD: check most recent commit touching this file
    const lastHash = (await runGit(vaultRoot, ['log', '-n', '1', '--format=%H', '--', safeRel])).trim();
    if (lastHash) {
      const lastDiff = await runGit(vaultRoot, ['show', '--format=', '--unified=3', lastHash, '--', safeRel]);
      const parsed = parseUnifiedDiff(lastDiff);
      if (parsed.lines.length > 0) {
        return {
          relPath: safeRel,
          commitHash: lastHash,
          status: 'recent',
          existsOnDisk,
          ...parsed,
        };
      }
    }
  }

  // Untracked added file or fallback preview
  if (existsOnDisk) {
    const text = readFileSync(absPath, 'utf8');
    const allLines = text.split('\n');
    const slice = allLines.slice(0, 120);
    const isAdded = !tracked;
    return {
      relPath: safeRel,
      commitHash: '',
      status: isAdded ? 'added' : 'stable',
      existsOnDisk: true,
      lines: slice.map((l) => ({ type: isAdded ? 'add' : 'ctx', text: isAdded ? `+ ${l}` : `  ${l}` })),
      insertions: isAdded ? allLines.length : 0,
      deletions: 0,
      truncated: allLines.length > 120,
    };
  }

  return {
    relPath: safeRel,
    commitHash: '',
    status: 'deleted',
    existsOnDisk: false,
    lines: [],
    insertions: 0,
    deletions: 0,
    truncated: false,
  };
}
