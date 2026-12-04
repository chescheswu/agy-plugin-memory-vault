import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyPath,
  resolveVaultPath,
  runPythonScript,
  TOOLS_DIR,
  VAULT_IO,
} from './vault_service.mjs';

const AUDIT_PY = join(TOOLS_DIR, 'audit.py');

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function currentIsoWeek(date = new Date()) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil(((d - yearStart) / 86400000 + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

function writeTmpText(text) {
  const p = join(tmpdir(), `mv-prop-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.md`);
  writeFileSync(p, text, 'utf8');
  return p;
}

export function computeSimpleLineDiff(beforeText, afterText, maxLines = 120) {
  const a = String(beforeText ?? '').split('\n');
  const b = String(afterText ?? '').split('\n');
  const m = a.length;
  const n = b.length;

  // For very large files, fall back to compact changed-window diff
  if (m * n > 250_000) {
    let prefix = 0;
    while (prefix < m && prefix < n && a[prefix] === b[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < m - prefix && suffix < n - prefix && a[m - 1 - suffix] === b[n - 1 - suffix]) suffix += 1;
    const out = [];
    for (let i = Math.max(0, prefix - 2); i < prefix; i += 1) {
      out.push({ type: 'ctx', text: `  ${a[i]}` });
    }
    for (let i = prefix; i < m - suffix; i += 1) {
      out.push({ type: 'del', text: `- ${a[i]}` });
    }
    for (let i = prefix; i < n - suffix; i += 1) {
      out.push({ type: 'add', text: `+ ${b[i]}` });
    }
    for (let i = m - suffix; i < Math.min(m, m - suffix + 2); i += 1) {
      out.push({ type: 'ctx', text: `  ${a[i]}` });
    }
    return out.slice(0, maxLines);
  }

  // Standard LCS diff with 2-line context filtering
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      if (a[i] === b[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const ops = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      ops.push({ type: 'ctx', text: `  ${a[i]}` });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ type: 'del', text: `- ${a[i]}` });
      i += 1;
    } else {
      ops.push({ type: 'add', text: `+ ${b[j]}` });
      j += 1;
    }
  }
  while (i < m) {
    ops.push({ type: 'del', text: `- ${a[i]}` });
    i += 1;
  }
  while (j < n) {
    ops.push({ type: 'add', text: `+ ${b[j]}` });
    j += 1;
  }

  const keep = new Set();
  for (let k = 0; k < ops.length; k += 1) {
    if (ops[k].type !== 'ctx') {
      for (let d = Math.max(0, k - 2); d <= Math.min(ops.length - 1, k + 2); d += 1) {
        keep.add(d);
      }
    }
  }

  const compact = [];
  let lastKept = -1;
  for (let k = 0; k < ops.length; k += 1) {
    if (!keep.has(k)) continue;
    if (lastKept !== -1 && k > lastKept + 1) {
      compact.push({ type: 'ctx', text: '  ...' });
    }
    compact.push(ops[k]);
    lastKept = k;
    if (compact.length >= maxLines) break;
  }
  return compact;
}

function computeProposedResult(currentText, proposal) {
  if (proposal.mode === 'patch') {
    if (!proposal.find) {
      return { applicable: false, reason: 'find 片段为空', afterText: currentText };
    }
    const idx = currentText.indexOf(proposal.find);
    if (idx === -1) {
      return { applicable: false, reason: '目标文件已不包含匹配片段', afterText: currentText };
    }
    const secondIdx = currentText.indexOf(proposal.find, idx + proposal.find.length);
    if (secondIdx !== -1) {
      return { applicable: false, reason: 'find 片段在目标文件中出现多处，请更精确指定上下文', afterText: currentText };
    }
    return {
      applicable: true,
      afterText: currentText.replace(proposal.find, proposal.replace || ''),
    };
  }
  if (proposal.mode === 'append') {
    const sep = !currentText || currentText.endsWith('\n') ? '' : '\n';
    return {
      applicable: true,
      afterText: `${currentText}${sep}${proposal.content}`,
    };
  }
  if (proposal.mode === 'replace') {
    return {
      applicable: true,
      afterText: proposal.content,
    };
  }
  return { applicable: false, reason: `未知模式: ${proposal.mode}`, afterText: currentText };
}

export class ProposalsService {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.proposalsDir = join(dataDir, 'proposals');
  }

  _propPath(id) {
    return join(this.proposalsDir, `${id}.json`);
  }

  _saveProposalObj(obj) {
    mkdirSync(this.proposalsDir, { recursive: true });
    const target = this._propPath(obj.id);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    renameSync(tmp, target);
  }

  _readProposalObj(id) {
    const cleanId = String(id || '').trim();
    if (!cleanId || cleanId.includes('/') || cleanId.includes('..')) {
      throw new Error('提案 ID 不合法');
    }
    const p = this._propPath(cleanId);
    if (!existsSync(p)) {
      throw new Error(`提案不存在：${cleanId}`);
    }
    return JSON.parse(readFileSync(p, 'utf8'));
  }

  createProposal({
    file,
    mode = 'patch',
    title,
    rationale,
    sourceRef = '',
    agent = 'agy',
    find = '',
    replace = '',
    content = '',
  }) {
    const { absPath, relPath } = resolveVaultPath(String(file || ''));
    const info = classifyPath(relPath);
    if (info.isForbidden || info.zone === 'legacy' || info.zone === 'tools') {
      throw new Error(`禁止对受保护区域提交提案：${relPath}`);
    }
    const cleanTitle = String(title || '').trim();
    const cleanRationale = String(rationale || '').trim();
    if (!cleanTitle) throw new Error('提案标题不能为空');
    if (!cleanRationale) throw new Error('提案理由不能为空');
    if (!['patch', 'append', 'replace'].includes(mode)) {
      throw new Error(`不支持的变更模式：${mode}（仅支持 patch / append / replace）`);
    }

    const exists = existsSync(absPath) && statSync(absPath).isFile();
    const currentText = exists ? readFileSync(absPath, 'utf8') : '';
    const baseSha256 = exists ? sha256Text(currentText) : '';

    if (mode === 'patch') {
      if (!exists) throw new Error(`patch 目标文件不存在：${relPath}`);
      if (!find) throw new Error('patch 模式必须提供非空的 find 片段');
      const evalRes = computeProposedResult(currentText, { mode, find, replace });
      if (!evalRes.applicable) {
        throw new Error(`patch 预检失败：${evalRes.reason}`);
      }
    } else {
      if (!String(content || '').trim()) {
        throw new Error(`${mode} 模式必须提供非空 content`);
      }
    }

    const id = `prop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    const obj = {
      id,
      status: 'pending',
      createdAt: new Date().toISOString(),
      resolvedAt: '',
      agent: String(agent || 'agy'),
      relPath,
      mode,
      title: cleanTitle,
      rationale: cleanRationale,
      sourceRef: String(sourceRef || '').trim(),
      baseSha256,
      find: mode === 'patch' ? String(find) : '',
      replace: mode === 'patch' ? String(replace ?? '') : '',
      content: mode !== 'patch' ? String(content) : '',
      rejectReason: '',
      applyOutput: '',
    };
    this._saveProposalObj(obj);
    return obj;
  }

  listProposals({ status = 'all' } = {}) {
    if (!existsSync(this.proposalsDir)) {
      return { pendingCount: 0, total: 0, items: [] };
    }
    const all = [];
    for (const f of readdirSync(this.proposalsDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const obj = JSON.parse(readFileSync(join(this.proposalsDir, f), 'utf8'));
        if (obj && obj.id) all.push(obj);
      } catch {
        // skip corrupt proposal
      }
    }
    all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const pendingCount = all.filter((p) => p.status === 'pending').length;

    const filtered = status === 'all' ? all : all.filter((p) => p.status === status);
    const enriched = filtered.map((p) => {
      let stale = false;
      let applicable = true;
      let applyError = '';
      let diffLines = [];
      try {
        const { absPath } = resolveVaultPath(p.relPath);
        const curText = existsSync(absPath) ? readFileSync(absPath, 'utf8') : '';
        const curSha = existsSync(absPath) ? sha256Text(curText) : '';
        stale = Boolean(p.baseSha256 && curSha !== p.baseSha256);
        if (p.status === 'pending') {
          const evalRes = computeProposedResult(curText, p);
          applicable = evalRes.applicable;
          applyError = evalRes.reason || '';
          if (evalRes.applicable) {
            diffLines = computeSimpleLineDiff(curText, evalRes.afterText);
          }
        }
      } catch (err) {
        applicable = false;
        applyError = err.message;
      }
      return { ...p, stale, applicable, applyError, diffLines };
    });

    return {
      pendingCount,
      total: all.length,
      items: enriched,
    };
  }

  async approveProposal({ id }) {
    const p = this._readProposalObj(id);
    if (p.status !== 'pending') {
      throw new Error(`提案状态为 ${p.status}，无法重复批准`);
    }
    const { absPath } = resolveVaultPath(p.relPath);
    const tmps = [];
    try {
      let res;
      if (p.mode === 'patch') {
        const ftmp = writeTmpText(p.find);
        const rtmp = writeTmpText(p.replace);
        tmps.push(ftmp, rtmp);
        const args = ['patch', '--file', absPath, '--find-file', ftmp, '--replace-file', rtmp];
        if (p.baseSha256) args.push('--expect-sha256', p.baseSha256);
        res = await runPythonScript(VAULT_IO, args);
      } else if (p.mode === 'append') {
        const ctmp = writeTmpText(p.content);
        tmps.push(ctmp);
        const args = ['append', '--file', absPath, '--content-file', ctmp];
        if (p.baseSha256) args.push('--expect-sha256', p.baseSha256);
        res = await runPythonScript(VAULT_IO, args);
      } else {
        const ctmp = writeTmpText(p.content);
        tmps.push(ctmp);
        const args = ['replace', '--file', absPath, '--content-file', ctmp];
        if (p.baseSha256) args.push('--expect-sha256', p.baseSha256);
        res = await runPythonScript(VAULT_IO, args);
      }

      if (res.rc !== 0) {
        throw new Error(res.out || 'vault_io.py 执行失败');
      }

      p.status = 'approved';
      p.resolvedAt = new Date().toISOString();
      p.applyOutput = res.out;
      this._saveProposalObj(p);
      return { ok: true, proposal: p, message: res.out };
    } finally {
      for (const t of tmps) {
        try {
          unlinkSync(t);
        } catch {
          // ignore
        }
      }
    }
  }

  rejectProposal({ id, reason = '' }) {
    const p = this._readProposalObj(id);
    if (p.status !== 'pending') {
      throw new Error(`提案状态为 ${p.status}，无法拒绝`);
    }
    p.status = 'rejected';
    p.resolvedAt = new Date().toISOString();
    p.rejectReason = String(reason || '').trim();
    this._saveProposalObj(p);
    return { ok: true, proposal: p };
  }

  deleteProposal({ id }) {
    const p = this._readProposalObj(id);
    if (p.status === 'pending') {
      throw new Error('待审阅提案请先批准或拒绝，再删除记录');
    }
    unlinkSync(this._propPath(p.id));
    return { ok: true, deleted: p.id };
  }

  async getAuditInbox({ days = 14 } = {}) {
    const d = Math.max(1, Math.min(Number(days) || 14, 90));
    const [ledgerRes, evRes] = await Promise.all([
      runPythonScript(AUDIT_PY, ['ledger']),
      runPythonScript(AUDIT_PY, ['evidence', '--days', String(d)]),
    ]);

    if (ledgerRes.rc !== 0) throw new Error(`audit.py ledger 失败：${ledgerRes.out}`);
    if (evRes.rc !== 0) throw new Error(`audit.py evidence 失败：${evRes.out}`);

    const ledger = JSON.parse(ledgerRes.out);
    const evidence = JSON.parse(evRes.out);
    const rows = Array.isArray(ledger?.rows) ? ledger.rows : [];
    const readyCount = rows.filter((r) => Boolean(r.ready)).length;

    return {
      currentWeek: currentIsoWeek(),
      readyCount,
      ledger,
      evidence,
    };
  }

  async disposeCandidate({ key, state, week, note = '' }) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) throw new Error('候选 key 不能为空');
    if (!['closed', 'deferred', 'promoted'].includes(state)) {
      throw new Error(`无效处置状态：${state}`);
    }
    const targetWeek = String(week || '').trim() || currentIsoWeek();
    const args = ['disposition', '--key', cleanKey, '--week', targetWeek, '--state', state];
    if (String(note || '').trim()) {
      args.push('--note', String(note).trim());
    }
    const res = await runPythonScript(AUDIT_PY, args);
    if (res.rc !== 0) {
      throw new Error(res.out || 'audit.py disposition 失败');
    }
    return JSON.parse(res.out);
  }
}
