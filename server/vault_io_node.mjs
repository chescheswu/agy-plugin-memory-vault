import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative } from 'node:path';

function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha16(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function withFileLock(vaultRoot, absPath, fn) {
  const locksDir = join(vaultRoot, '.locks');
  mkdirSync(locksDir, { recursive: true });
  const lockFile = join(locksDir, `${sha16(absPath)}.lock`);

  const deadline = Date.now() + 5000;
  let fd = null;
  while (fd === null) {
    try {
      fd = openSync(lockFile, 'wx');
      writeFileSync(fd, `${process.pid}\n${Date.now()}\n`);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const st = statSync(lockFile);
        if (Date.now() - st.mtimeMs > 30_000) {
          unlinkSync(lockFile);
          continue;
        }
      } catch {
        // ignore race
      }
      if (Date.now() > deadline) {
        throw new Error(`File lock timeout: ${absPath}`);
      }
      await sleepMs(40);
    }
  }

  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(lockFile);
    } catch {
      // ignore
    }
  }
}

function atomicWrite(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmp = `${absPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, absPath);
}

export async function ioReplace({ vaultRoot, absPath, content, expectSha256 = '' }) {
  const text = String(content ?? '');
  if (!text.trim()) {
    return { rc: 1, out: 'FAIL 正文不能为空（至少包含非空白字符）' };
  }
  return withFileLock(vaultRoot, absPath, () => {
    const exists = existsSync(absPath) && statSync(absPath).isFile();
    if (expectSha256) {
      if (!exists) {
        return { rc: 1, out: `FAIL SHA 不符：文件不存在 (${absPath})` };
      }
      const curSha = sha256Text(readFileSync(absPath, 'utf8'));
      if (curSha !== expectSha256) {
        return { rc: 1, out: `FAIL SHA 不符：期望 ${expectSha256.slice(0, 12)}，实际 ${curSha.slice(0, 12)}` };
      }
    }
    const finalContent = text.endsWith('\n') ? text : `${text}\n`;
    atomicWrite(absPath, finalContent);
    const newSha = sha256Text(finalContent);
    return { rc: 0, out: `OK replace ${relative(vaultRoot, absPath)} (sha256=${newSha.slice(0, 12)})` };
  });
}

export async function ioAppend({ vaultRoot, absPath, content, expectSha256 = '' }) {
  const chunk = String(content ?? '');
  if (!chunk.trim()) {
    return { rc: 1, out: 'FAIL 追加内容不能为空' };
  }
  return withFileLock(vaultRoot, absPath, () => {
    const exists = existsSync(absPath) && statSync(absPath).isFile();
    const curText = exists ? readFileSync(absPath, 'utf8') : '';
    if (expectSha256 && sha256Text(curText) !== expectSha256) {
      return { rc: 1, out: 'FAIL SHA 不符：目标文件已被修改' };
    }
    const sep = !curText || curText.endsWith('\n') ? '' : '\n';
    const nextText = `${curText}${sep}${chunk}${chunk.endsWith('\n') ? '' : '\n'}`;
    atomicWrite(absPath, nextText);
    return { rc: 0, out: `OK append ${relative(vaultRoot, absPath)}` };
  });
}

export async function ioPatch({ vaultRoot, absPath, find, replace, expectSha256 = '', all = false }) {
  const needle = String(find ?? '');
  if (!needle) return { rc: 1, out: 'FAIL find 片段不能为空' };
  return withFileLock(vaultRoot, absPath, () => {
    if (!existsSync(absPath) || !statSync(absPath).isFile()) {
      return { rc: 1, out: `FAIL 文件不存在：${absPath}` };
    }
    const curText = readFileSync(absPath, 'utf8');
    if (expectSha256 && sha256Text(curText) !== expectSha256) {
      return { rc: 1, out: 'FAIL SHA 不符：目标文件已被修改' };
    }
    const idx = curText.indexOf(needle);
    if (idx === -1) {
      return { rc: 1, out: 'FAIL 未找到匹配的 find 片段' };
    }
    if (!all && curText.indexOf(needle, idx + needle.length) !== -1) {
      return { rc: 1, out: 'FAIL find 片段在文件中出现多处，请提供更精确上下文或设置 all=true' };
    }
    const rep = String(replace ?? '');
    const nextText = all ? curText.split(needle).join(rep) : curText.replace(needle, rep);
    atomicWrite(absPath, nextText);
    return { rc: 0, out: `OK patch ${relative(vaultRoot, absPath)}` };
  });
}

export async function ioDailyLog({ vaultRoot, agent = 'agy', project = 'general', title, body, date, time, dryRun = false }) {
  const cleanTitle = String(title || '').trim();
  const cleanBody = String(body || '').trim();
  if (!cleanTitle) return { rc: 1, out: 'FAIL title 不能为空' };
  if (!cleanBody) return { rc: 1, out: 'FAIL body 不能为空' };

  const now = new Date();
  const cleanDate =
    date && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date
      : `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const cleanTime =
    time && /^\d{1,2}:\d{2}$/.test(time)
      ? time
      : `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  const month = cleanDate.slice(0, 7);
  const safeAgent = String(agent || 'agy').replace(/[^a-zA-Z0-9_-]/g, '') || 'agy';
  const safeProj = String(project || 'general').trim() || 'general';

  const absPath = join(vaultRoot, '01-Daily', safeAgent, month, `${cleanDate}.md`);
  const block = `## ${cleanTitle}\n<!-- t ${cleanTime} --> <!-- m project=${safeProj} agent=${safeAgent} -->\n${cleanBody}\n`;

  if (dryRun) {
    return { rc: 0, out: `DRY-RUN ${absPath}\n${block}` };
  }

  return withFileLock(vaultRoot, absPath, () => {
    const exists = existsSync(absPath) && statSync(absPath).isFile();
    const cur = exists ? readFileSync(absPath, 'utf8') : `# ${cleanDate} · ${safeAgent}\n\n`;
    const sep = cur.endsWith('\n\n') ? '' : cur.endsWith('\n') ? '\n' : '\n\n';
    atomicWrite(absPath, `${cur}${sep}${block}`);
    return { rc: 0, out: `OK log ${absPath}  ## ${cleanTitle}` };
  });
}

export function ioStatus({ vaultRoot }) {
  const zones = { core: 0, agents: 0, daily: 0, legacy: 0, other: 0 };
  const walk = (absDir, relDir) => {
    let entries = [];
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name === '_tools') continue;
      const r = relDir ? `${relDir}/${ent.name}` : ent.name;
      const a = join(absDir, ent.name);
      if (ent.isDirectory()) walk(a, r);
      else if (ent.isFile() && ent.name.endsWith('.md')) {
        if (r.startsWith('00-Core/')) zones.core += 1;
        else if (r.startsWith('00-Agents/')) zones.agents += 1;
        else if (r.startsWith('01-Daily/')) zones.daily += 1;
        else if (r.startsWith('99-Legacy/')) zones.legacy += 1;
        else zones.other += 1;
      }
    }
  };
  walk(vaultRoot, '');
  const total = zones.core + zones.agents + zones.daily + zones.legacy + zones.other;
  return {
    rc: 0,
    out: [
      `Vault: ${vaultRoot}`,
      `Total Markdown files: ${total} (Core: ${zones.core}, Agents: ${zones.agents}, Daily: ${zones.daily}, Legacy: ${zones.legacy}, Other: ${zones.other})`,
    ].join('\n'),
  };
}

export function ioReadSection({ absPath, section = '', limit = 3000 }) {
  if (!existsSync(absPath) || !statSync(absPath).isFile()) {
    return { rc: 1, out: `FAIL 文件不存在：${absPath}` };
  }
  const text = readFileSync(absPath, 'utf8');
  const cap = Math.max(200, Math.min(Number(limit) || 3000, 12000));
  if (!section || !section.trim()) {
    return { rc: 0, out: text.slice(0, cap) };
  }
  const needle = section.trim().toLowerCase();
  const lines = text.split('\n');
  let start = -1;
  let startLevel = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s+(.+)$/);
    if (m && m[2].toLowerCase().includes(needle)) {
      start = i;
      startLevel = m[1].length;
      break;
    }
  }
  if (start === -1) {
    return { rc: 0, out: text.slice(0, cap) };
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const m = lines[i].match(/^(#{1,6})\s+/);
    if (m && m[1].length <= startLevel) {
      end = i;
      break;
    }
  }
  return { rc: 0, out: lines.slice(start, end).join('\n').slice(0, cap) };
}

function getLedgerPath(vaultRoot, dataDir) {
  const legacyPath = join(vaultRoot, '_tools', 'state', 'ledger.json');
  if (existsSync(legacyPath)) return legacyPath;
  return join(dataDir, 'ledger.json');
}

function readLedger(vaultRoot, dataDir) {
  const p = getLedgerPath(vaultRoot, dataDir);
  if (!existsSync(p)) return { candidates: {} };
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // ignore
  }
  return { candidates: {} };
}

export function ioAuditInbox({ vaultRoot, dataDir, days = 14 }) {
  const ledgerRaw = readLedger(vaultRoot, dataDir);
  const candidatesObj = ledgerRaw.candidates && typeof ledgerRaw.candidates === 'object' ? ledgerRaw.candidates : {};

  // Build map of persisted ledger rows
  const rowMap = new Map();
  for (const [key, val] of Object.entries(candidatesObj)) {
    rowMap.set(key, {
      key,
      source: 'ledger',
      first_seen: val?.first_seen || '',
      last_seen: val?.last_seen || '',
      count: Number(val?.count || 1),
      span_days: Number(val?.span_days || 1),
      ready: Boolean(val?.ready),
      closed_week: val?.closed_week || '',
      sessions: Array.isArray(val?.sessions) ? val.sessions : [],
      notes: Array.isArray(val?.notes) ? val.notes : [],
      dispositions: Array.isArray(val?.dispositions) ? val.dispositions : [],
    });
  }

  // Auto-mine 01-Daily/ within `days` for recurring projects, #tags, and rule/lesson signals
  const cutoff = new Date(Date.now() - Math.max(1, Number(days) || 14) * 86400_000).toISOString().slice(0, 10);
  const evidenceItems = [];
  const mined = new Map(); // key -> { daysSet, notes, count }
  const signalRe = /TODO|FIXME|踩坑|坑|教训|注意|规则|规范|约定|红线|pitfall|lesson|rule|always|never|prefer/i;

  const recordMined = (key, dateStr, relPath, lineNum, heading) => {
    if (!key) return;
    if (!mined.has(key)) {
      mined.set(key, { days: new Set(), notes: [], count: 0 });
    }
    const entry = mined.get(key);
    entry.count += 1;
    if (dateStr) entry.days.add(dateStr);
    if (entry.notes.length < 10) {
      entry.notes.push({ date: dateStr || '', relPath, line: lineNum, note: heading });
    }
  };

  const dailyRoot = join(vaultRoot, '01-Daily');
  if (existsSync(dailyRoot)) {
    const walkDaily = (dir) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (ent.name.startsWith('.')) continue;
        const full = join(dir, ent.name);
        if (ent.isDirectory()) walkDaily(full);
        else if (ent.isFile() && ent.name.endsWith('.md')) {
          const datePart = ent.name.slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(datePart) && datePart < cutoff) continue;
          const relPath = relative(vaultRoot, full).replace(/\\/g, '/');
          const lines = readFileSync(full, 'utf8').split('\n');

          // Split by ## headings with exact 1-based line numbers
          const sections = [];
          let cur = null;
          for (let i = 0; i < lines.length; i += 1) {
            const m = lines[i].match(/^##\s+(.+)$/);
            if (m) {
              if (cur) sections.push(cur);
              cur = { heading: m[1].trim(), line: i + 1, bodyLines: [] };
            } else if (cur) {
              cur.bodyLines.push(lines[i]);
            }
          }
          if (cur) sections.push(cur);

          for (const sec of sections) {
            const bodyText = sec.bodyLines.join('\n');
            const fullSec = `${sec.heading}\n${bodyText}`;
            const markers = [];
            const isSignal = signalRe.test(fullSec);
            if (isSignal) markers.push('signal');

            const projM = fullSec.match(/project=([^\s]+)/);
            const proj = projM ? projM[1].trim() : '';
            if (proj) markers.push(proj);

            if (proj && proj.toLowerCase() !== 'general') {
              recordMined(`project:${proj}`, datePart, relPath, sec.line, sec.heading);
            }
            if (isSignal) {
              const sigKey = proj && proj.toLowerCase() !== 'general' ? `signal:${proj}` : `signal:${sec.heading.slice(0, 28)}`;
              recordMined(sigKey, datePart, relPath, sec.line, sec.heading);
            }

            // Extract #hashtags outside code fences
            let inFence = false;
            for (const bl of sec.bodyLines) {
              if (/^\s*```/.test(bl)) {
                inFence = !inFence;
                continue;
              }
              if (inFence || /^\s*#/.test(bl)) continue;
              const htRe = /(?:^|[\s(])#([A-Za-z0-9_\u4e00-\u9fa5-]{2,24})/g;
              let hm;
              while ((hm = htRe.exec(bl)) !== null) {
                recordMined(`tag:${hm[1]}`, datePart, relPath, sec.line, sec.heading);
              }
            }

            if (markers.length > 0 && evidenceItems.length < 60) {
              evidenceItems.push({
                date: datePart,
                week: '',
                relPath,
                line: sec.line,
                section: sec.heading,
                markers,
                chars: bodyText.trim().length,
                excerpt: bodyText.replace(/<!--[\s\S]*?-->/g, '').trim().slice(0, 220),
              });
            }
          }
        }
      }
    };
    walkDaily(dailyRoot);
  }

  // Merge mined candidates into rowMap
  for (const [key, m] of mined.entries()) {
    const sortedDays = Array.from(m.days).filter(Boolean).sort();
    const firstSeen = sortedDays[0] || '';
    const lastSeen = sortedDays[sortedDays.length - 1] || '';
    const spanDays =
      firstSeen && lastSeen
        ? Math.max(1, Math.round((new Date(lastSeen).getTime() - new Date(firstSeen).getTime()) / 86400_000) + 1)
        : 1;
    const autoReady = sortedDays.length >= 2 || m.count >= 3;

    if (rowMap.has(key)) {
      const existing = rowMap.get(key);
      if (!existing.closed_week && !existing.dispositions.some((d) => d.state === 'deferred')) {
        existing.ready = existing.ready || autoReady;
      }
      existing.count = Math.max(existing.count, m.count);
      if (m.notes.length > 0 && existing.notes.length === 0) {
        existing.notes = m.notes;
      }
    } else {
      rowMap.set(key, {
        key,
        source: 'auto',
        first_seen: firstSeen,
        last_seen: lastSeen,
        count: m.count,
        span_days: spanDays,
        ready: autoReady,
        closed_week: '',
        sessions: sortedDays,
        notes: m.notes.sort((a, b) => b.date.localeCompare(a.date)),
        dispositions: [],
      });
    }
  }

  const rows = Array.from(rowMap.values()).sort((a, b) => {
    if (Boolean(b.ready) !== Boolean(a.ready)) return Number(b.ready) - Number(a.ready);
    const aClosed = Boolean(a.closed_week);
    const bClosed = Boolean(b.closed_week);
    if (aClosed !== bClosed) return Number(aClosed) - Number(bClosed);
    if (b.count !== a.count) return b.count - a.count;
    return String(b.last_seen || '').localeCompare(String(a.last_seen || ''));
  });

  evidenceItems.sort((a, b) => b.date.localeCompare(a.date));

  return {
    ledger: { rows },
    evidence: { items: evidenceItems },
  };
}

export function ioDisposeCandidate({ vaultRoot, dataDir, key, state, week, note = '' }) {
  const p = getLedgerPath(vaultRoot, dataDir);
  const ledger = readLedger(vaultRoot, dataDir);
  if (!ledger.candidates || typeof ledger.candidates !== 'object') ledger.candidates = {};
  const row = ledger.candidates[key] || { key, count: 1, span_days: 1, notes: [], dispositions: [] };
  if (!Array.isArray(row.dispositions)) row.dispositions = [];
  row.dispositions.push({
    week,
    state,
    date: new Date().toISOString().slice(0, 10),
    note: String(note || '').trim(),
  });
  if (state === 'closed') {
    row.closed_week = week;
    row.ready = false;
  } else if (state === 'deferred') {
    row.ready = false;
  }
  ledger.candidates[key] = row;
  atomicWrite(p, JSON.stringify(ledger, null, 2) + '\n');
  return { ok: true, key, state, week };
}
