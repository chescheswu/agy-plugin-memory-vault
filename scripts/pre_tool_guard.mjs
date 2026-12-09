#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const PATH_KEYS = ['Path', 'path', 'TargetFile', 'targetFile', 'file_path', 'filePath'];
const CMD_KEYS = ['CommandLine', 'commandLine', 'command'];
const RM_CMD_RE = /(?:^|[;&|\n]\s*|&&\s*|\|\|\s*)(?:\/bin\/|\/usr\/bin\/)?rm(?:\s|$)/;
const RMTREE_RE = /\bshutil\.rmtree\s*\(/;
const MAX_AUDIT_LINES = 500;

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

function defaultGuardConfig() {
  return {
    enabled: true,
    blockVaultDirectWrite: true,
    blockRm: true,
    logAudit: true,
    extraDeniedCmdPatterns: [],
    extraProtectedPaths: [],
  };
}

function loadGuardConfig() {
  const cfgPath = join(getDataDir(), 'hooks_config.json');
  if (!existsSync(cfgPath)) return defaultGuardConfig();
  try {
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const ptg = raw?.preToolGuard;
    if (!ptg || typeof ptg !== 'object') return defaultGuardConfig();
    return {
      enabled: ptg.enabled !== false,
      blockVaultDirectWrite: ptg.blockVaultDirectWrite !== false,
      blockRm: ptg.blockRm !== false,
      logAudit: ptg.logAudit !== false,
      extraDeniedCmdPatterns: Array.isArray(ptg.extraDeniedCmdPatterns) ? ptg.extraDeniedCmdPatterns : [],
      extraProtectedPaths: Array.isArray(ptg.extraProtectedPaths) ? ptg.extraProtectedPaths : [],
    };
  } catch {
    // Fail conservatively on corrupt config
    return defaultGuardConfig();
  }
}

function isUnderPath(rawPath, baseDir) {
  if (!rawPath || !baseDir) return false;
  try {
    const expanded = rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath;
    const resolved = existsSync(expanded) ? realpathSync(expanded) : resolve(expanded);
    const base = existsSync(baseDir) ? realpathSync(baseDir) : resolve(baseDir);
    const rel = relative(base, resolved);
    return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
  } catch {
    return false;
  }
}

function extractField(args, keys) {
  if (!args || typeof args !== 'object') return '';
  for (const k of keys) {
    if (typeof args[k] === 'string' && args[k].trim()) return args[k].trim();
  }
  return '';
}

function evaluateToolCall(data, cfg, vaultRoot) {
  if (!cfg.enabled) return { decision: 'ask', reason: '', ruleId: '', target: '' };

  const tc = data?.toolCall || {};
  const name = String(tc.name || '').toLowerCase();
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};

  if (name === 'run_command') {
    const cmd = extractField(args, CMD_KEYS);
    if (cfg.blockRm && cmd && (RM_CMD_RE.test(cmd) || RMTREE_RE.test(cmd))) {
      return {
        decision: 'deny',
        reason: 'Protected rule: rm / shutil.rmtree is blocked. Use /usr/bin/trash instead.',
        ruleId: 'builtin-block-rm',
        target: cmd.slice(0, 200),
      };
    }
    if (cmd) {
      for (const item of cfg.extraDeniedCmdPatterns) {
        if (!item || item.enabled === false || !item.pattern) continue;
        try {
          if (new RegExp(item.pattern).test(cmd)) {
            return {
              decision: 'deny',
              reason: String(item.reason || `Blocked by custom command rule: ${item.label || item.pattern}`),
              ruleId: String(item.id || item.label || 'custom-cmd-rule'),
              target: cmd.slice(0, 200),
            };
          }
        } catch {
          // ignore invalid regex
        }
      }
    }
    return { decision: 'ask', reason: '', ruleId: '', target: cmd.slice(0, 200) };
  }

  if (name.includes('write') || name.includes('edit') || name.includes('replace_file')) {
    const targetPath = extractField(args, PATH_KEYS);
    if (cfg.blockVaultDirectWrite && targetPath && vaultRoot && isUnderPath(targetPath, vaultRoot)) {
      return {
        decision: 'deny',
        reason: 'Direct edits to Memory Vault are blocked. Use vault_log / vault_append / vault_patch / vault_replace MCP tools.',
        ruleId: 'builtin-block-vault-write',
        target: targetPath.slice(0, 200),
      };
    }
    if (targetPath) {
      for (const item of cfg.extraProtectedPaths) {
        if (!item || item.enabled === false || !item.path) continue;
        const prefix = item.path.startsWith('/') || item.path.startsWith('~/')
          ? item.path
          : vaultRoot
            ? join(vaultRoot, item.path)
            : '';
        if (prefix && isUnderPath(targetPath, prefix)) {
          return {
            decision: 'deny',
            reason: String(item.reason || `Blocked by custom protected path: ${item.path}`),
            ruleId: String(item.id || item.label || 'custom-path-rule'),
            target: targetPath.slice(0, 200),
          };
        }
      }
    }
    return { decision: 'ask', reason: '', ruleId: '', target: targetPath.slice(0, 200) };
  }

  return { decision: 'ask', reason: '', ruleId: '', target: '' };
}

function appendAuditLog(entry) {
  try {
    const dir = getDataDir();
    mkdirSync(dir, { recursive: true });
    const auditPath = join(dir, 'guard_audit.jsonl');
    let lines = [];
    if (existsSync(auditPath)) {
      lines = readFileSync(auditPath, 'utf8').split('\n').filter(Boolean);
    }
    lines.push(JSON.stringify(entry));
    if (lines.length > MAX_AUDIT_LINES) lines = lines.slice(-MAX_AUDIT_LINES);
    writeFileSync(auditPath, lines.join('\n') + '\n', 'utf8');
  } catch {
    // ignore
  }
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  let data = {};
  try {
    const rawIn = readFileSync(0, 'utf8').trim();
    if (rawIn) data = JSON.parse(rawIn);
  } catch {
    data = {};
  }

  const cfg = loadGuardConfig();
  const vaultRoot = getVaultRoot();
  const res = evaluateToolCall(data, cfg, vaultRoot);

  if (!dryRun && cfg.logAudit && res.decision === 'deny') {
    appendAuditLog({
      ts: new Date().toISOString(),
      tool: String(data?.toolCall?.name || ''),
      target: res.target,
      decision: res.decision,
      ruleId: res.ruleId,
      reason: res.reason,
    });
  }

  if (dryRun) {
    process.stdout.write(JSON.stringify({ decision: res.decision, reason: res.reason, ruleId: res.ruleId }) + '\n');
  } else {
    const out = { decision: res.decision };
    if (res.reason) out.reason = res.reason;
    process.stdout.write(JSON.stringify(out) + '\n');
  }
}

main();
