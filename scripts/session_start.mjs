#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const DEFAULT_L0_PATHS = [
  '00-Core/agent.md',
  '00-Core/protocol.md',
  '00-Agents/agy/adapter.md',
];

const DEFAULT_TOKEN_BUDGET = 3000;

const DEFAULT_MCP_NOTE = [
  '## Memory Vault MCP Entrypoints',
  '- Prefer `chester-workflow-vault` MCP tools for vault reads/writes: `vault_log` (daily log), `vault_search`, `vault_read`, `vault_status`, `vault_propose` (propose changes to `00-Core/` / `00-Agents/`), `vault_append`, `vault_patch`, `vault_replace`.',
  '- Do not bulk-read `01-Daily/` or `99-Legacy/`; read `00-Core/user.md` only when personal context is needed.',
].join('\n');

function getDataDir() {
  const raw = String(process.env.PLUGIN_DATA || '').trim();
  if (raw) return raw;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'chester-workflow');
}

function isDir(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function expandHome(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/')) return join(homedir(), s.slice(2));
  return s;
}

function getVaultRoot() {
  const envRoot = expandHome(process.env.MEMORY_VAULT_ROOT || process.env.VAULT_ROOT || '');
  if (isDir(envRoot)) return realpathSync(envRoot);

  const cfgPath = join(getDataDir(), 'vault_config.json');
  if (existsSync(cfgPath)) {
    try {
      const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
      const rawPath = raw?.vaultPath || raw?.vaultRoot;
      if (rawPath) {
        const p = expandHome(rawPath);
        if (isDir(p)) return realpathSync(p);
      }
    } catch {
      // ignore
    }
  }

  return null;
}

function defaultSessionConfig() {
  return {
    enabled: true,
    tokenBudget: DEFAULT_TOKEN_BUDGET,
    files: DEFAULT_L0_PATHS.map((path) => ({ path, enabled: true })),
    conditionalRules: [],
    includeMcpNote: true,
    mcpNote: DEFAULT_MCP_NOTE,
  };
}

function loadSessionConfig() {
  const cfgPath = join(getDataDir(), 'hooks_config.json');
  if (!existsSync(cfgPath)) return defaultSessionConfig();
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const ss = raw?.sessionStart;
    if (!ss || typeof ss !== 'object') return defaultSessionConfig();
    const files = Array.isArray(ss.files)
      ? ss.files
          .filter((f) => f && typeof f.path === 'string' && f.path.trim())
          .map((f) => ({ path: f.path.trim(), enabled: f.enabled !== false }))
      : DEFAULT_L0_PATHS.map((path) => ({ path, enabled: true }));
    const conditionalRules = Array.isArray(ss.conditionalRules)
      ? ss.conditionalRules
          .filter((r) => r && typeof r.workspacePattern === 'string' && r.workspacePattern.trim())
          .map((r, idx) => ({
            id: String(r.id || `cond-${idx + 1}`),
            label: String(r.label || r.workspacePattern),
            enabled: r.enabled !== false,
            matchMode: r.matchMode === 'regex' ? 'regex' : 'prefix',
            workspacePattern: r.workspacePattern.trim(),
            files: Array.isArray(r.files) ? r.files.filter((x) => typeof x === 'string' && x.trim()) : [],
          }))
      : [];
    const budget = Number(ss.tokenBudget);
    return {
      enabled: ss.enabled !== false,
      tokenBudget: Number.isFinite(budget) && budget >= 200 ? Math.round(budget) : DEFAULT_TOKEN_BUDGET,
      files,
      conditionalRules,
      includeMcpNote: ss.includeMcpNote !== false,
      mcpNote: typeof ss.mcpNote === 'string' ? ss.mcpNote : DEFAULT_MCP_NOTE,
    };
  } catch {
    return defaultSessionConfig();
  }
}

function estimateTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 2.2));
}

function sectionBreakdown(text) {
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const out = [];
  let heading = '(Intro)';
  let buf = [];
  const flush = () => {
    const body = buf.join('\n').trim();
    if (body) out.push({ heading, chars: body.length, estTokens: estimateTokens(body) });
  };
  for (const line of lines) {
    const m = line.match(/^#{1,3}\s+(.+?)\s*$/);
    if (m) {
      flush();
      heading = m[1];
      buf = [];
    } else {
      buf.push(line);
    }
  }
  flush();
  return out;
}

function parseCliArgs(argv) {
  let dryRun = false;
  let cwd = '';
  const workspaces = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') dryRun = true;
    else if (a === '--cwd' && argv[i + 1]) {
      cwd = argv[++i];
    } else if (a === '--workspace' && argv[i + 1]) {
      workspaces.push(argv[++i]);
    }
  }
  return { dryRun, cwd, workspaces };
}

function main() {
  const { dryRun, cwd, workspaces } = parseCliArgs(process.argv.slice(2));
  let stdinData = {};
  if (!dryRun) {
    try {
      const rawIn = readFileSync(0, 'utf8').trim();
      if (rawIn) stdinData = JSON.parse(rawIn);
    } catch {
      stdinData = {};
    }
  }

  const cfg = loadSessionConfig();
  const vaultRoot = getVaultRoot();

  if (!cfg.enabled || !vaultRoot) {
    const res = {
      enabled: cfg.enabled,
      tokenBudget: cfg.tokenBudget,
      budgetPct: 0,
      budgetStatus: 'ok',
      files: [],
      conditionalResults: [],
      topSections: [],
      missing: [],
      totalChars: 0,
      totalEstTokens: 0,
      systemMessage: '',
    };
    process.stdout.write(JSON.stringify(dryRun ? res : {}) + '\n');
    return;
  }

  const contexts = [];
  if (cwd) contexts.push(cwd);
  if (stdinData?.cwd) contexts.push(String(stdinData.cwd));
  for (const w of workspaces) contexts.push(w);
  if (Array.isArray(stdinData?.workspacePaths)) {
    for (const w of stdinData.workspacePaths) contexts.push(String(w));
  }

  const chunks = [];
  const fileEntries = [];
  const topSections = [];
  const missing = [];
  const seenFiles = new Set();

  const injectFile = (relOrAbs, source) => {
    const abs = resolve(vaultRoot, relOrAbs);
    const rel = relative(vaultRoot, abs).replace(/\\/g, '/');
    if (rel.startsWith('..')) return;
    if (seenFiles.has(rel)) {
      fileEntries.push({ path: rel, source, exists: true, chars: 0, estTokens: 0, deduplicated: true });
      return;
    }
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      missing.push(rel);
      fileEntries.push({ path: rel, source, exists: false, chars: 0, estTokens: 0 });
      return;
    }
    seenFiles.add(rel);
    const content = readFileSync(abs, 'utf8').trim();
    const chars = content.length;
    const estTokens = estimateTokens(content);
    fileEntries.push({ path: rel, source, exists: true, chars, estTokens, deduplicated: false });
    if (content) chunks.push(content);
    for (const sec of sectionBreakdown(content)) {
      topSections.push({ path: rel, ...sec });
    }
  };

  for (const f of cfg.files) {
    if (f.enabled) injectFile(f.path, 'base');
  }

  const conditionalResults = [];
  for (const rule of cfg.conditionalRules) {
    let matched = false;
    let matchedBy = '';
    if (rule.enabled) {
      for (const ctx of contexts) {
        if (!ctx) continue;
        if (rule.matchMode === 'regex') {
          try {
            if (new RegExp(rule.workspacePattern).test(ctx)) {
              matched = true;
              matchedBy = ctx;
              break;
            }
          } catch {
            // ignore invalid regex
          }
        } else if (ctx.startsWith(rule.workspacePattern)) {
          matched = true;
          matchedBy = ctx;
          break;
        }
      }
    }
    let injectedCount = 0;
    if (matched) {
      for (const rf of rule.files) {
        injectFile(rf, `rule:${rule.label}`);
        injectedCount += 1;
      }
    }
    conditionalResults.push({
      id: rule.id,
      label: rule.label,
      matchMode: rule.matchMode,
      workspacePattern: rule.workspacePattern,
      matched,
      matchedBy,
      injectedCount,
    });
  }

  if (cfg.includeMcpNote && cfg.mcpNote.trim()) {
    chunks.push(cfg.mcpNote.trim());
  }

  const systemMessage = chunks.join('\n\n---\n\n');
  const totalChars = systemMessage.length;
  const totalEstTokens = estimateTokens(systemMessage);
  const budgetPct = Math.round((totalEstTokens / cfg.tokenBudget) * 100);
  const budgetStatus = budgetPct > 100 ? 'over' : budgetPct >= 85 ? 'warn' : 'ok';

  topSections.sort((a, b) => b.estTokens - a.estTokens);

  if (dryRun) {
    process.stdout.write(
      JSON.stringify({
        enabled: true,
        tokenBudget: cfg.tokenBudget,
        budgetPct,
        budgetStatus,
        files: fileEntries,
        conditionalResults,
        topSections: topSections.slice(0, 10),
        missing,
        totalChars,
        totalEstTokens,
        systemMessage,
      }) + '\n'
    );
  } else {
    process.stdout.write(JSON.stringify(systemMessage ? { systemMessage } : {}) + '\n');
  }
}

main();
