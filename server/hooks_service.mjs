import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getVaultRoot } from './vault_config.mjs';
import { resolveVaultPath } from './vault_service.mjs';

const execFileAsync = promisify(execFile);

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

const VALID_HOOK_EVENTS = new Set([
  'SessionStart',
  'PreToolUse',
  'PostToolUse',
  'PreInvocation',
  'PostInvocation',
  'Stop',
]);
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

export function getDefaultHooksConfig() {
  return {
    version: 1,
    sessionStart: {
      enabled: true,
      tokenBudget: DEFAULT_TOKEN_BUDGET,
      files: DEFAULT_L0_PATHS.map((path) => ({ path, enabled: true })),
      conditionalRules: [],
      includeMcpNote: true,
      mcpNote: DEFAULT_MCP_NOTE,
    },
    preToolGuard: {
      enabled: true,
      blockVaultDirectWrite: true,
      blockRm: true,
      logAudit: true,
      extraDeniedCmdPatterns: [],
      extraProtectedPaths: [],
    },
  };
}

function estimateTokens(chars) {
  if (!chars) return 0;
  return Math.max(1, Math.ceil(chars / 2.2));
}

function compileRegex(pattern) {
  // Validate regex syntax in JS (throws SyntaxError if invalid)
  new RegExp(pattern);
}

function runHookWithStdin(scriptPath, stdinText, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath, '--dry-run'], {
      env: { ...process.env, ...envExtra },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
    child.stdin.write(stdinText);
    child.stdin.end();
  });
}

export class HooksService {
  constructor(pluginRoot, dataDir) {
    this.pluginRoot = pluginRoot;
    this.dataDir = dataDir;
    this.configPath = join(dataDir, 'hooks_config.json');
    this.auditPath = join(dataDir, 'guard_audit.jsonl');
    this.hooksJsonPath = join(pluginRoot, 'hooks.json');
    this.hooksBackupPath = join(dataDir, 'hooks.json.bak');
    this.sessionStartScript = join(pluginRoot, 'scripts', 'session_start.mjs');
    this.preToolGuardScript = join(pluginRoot, 'scripts', 'pre_tool_guard.mjs');
  }

  readConfig() {
    const def = getDefaultHooksConfig();
    if (!existsSync(this.configPath)) return def;
    try {
      const raw = JSON.parse(readFileSync(this.configPath, 'utf8'));
      if (!raw || typeof raw !== 'object') return def;
      const ss = raw.sessionStart && typeof raw.sessionStart === 'object' ? raw.sessionStart : {};
      const ptg = raw.preToolGuard && typeof raw.preToolGuard === 'object' ? raw.preToolGuard : {};
      const parsedBudget = Number(ss.tokenBudget);
      const tokenBudget = Number.isFinite(parsedBudget) && parsedBudget >= 200 ? Math.round(parsedBudget) : DEFAULT_TOKEN_BUDGET;
      return {
        version: 1,
        sessionStart: {
          enabled: ss.enabled !== undefined ? Boolean(ss.enabled) : def.sessionStart.enabled,
          tokenBudget,
          files: Array.isArray(ss.files)
            ? ss.files
                .filter((f) => f && typeof f.path === 'string' && f.path.trim())
                .map((f) => ({ path: f.path.trim(), enabled: f.enabled !== undefined ? Boolean(f.enabled) : true }))
            : def.sessionStart.files,
          conditionalRules: Array.isArray(ss.conditionalRules)
            ? ss.conditionalRules
                .filter((r) => r && typeof r.workspacePattern === 'string' && r.workspacePattern.trim())
                .map((r, idx) => ({
                  id: String(r.id || `cond-${idx + 1}`),
                  label: String(r.label || r.workspacePattern),
                  enabled: r.enabled !== undefined ? Boolean(r.enabled) : true,
                  matchMode: r.matchMode === 'regex' ? 'regex' : 'prefix',
                  workspacePattern: r.workspacePattern.trim(),
                  files: Array.isArray(r.files) ? r.files.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : [],
                }))
            : [],
          includeMcpNote: ss.includeMcpNote !== undefined ? Boolean(ss.includeMcpNote) : true,
          mcpNote: typeof ss.mcpNote === 'string' ? ss.mcpNote : DEFAULT_MCP_NOTE,
        },
        preToolGuard: {
          enabled: ptg.enabled !== undefined ? Boolean(ptg.enabled) : true,
          blockVaultDirectWrite: ptg.blockVaultDirectWrite !== undefined ? Boolean(ptg.blockVaultDirectWrite) : true,
          blockRm: ptg.blockRm !== undefined ? Boolean(ptg.blockRm) : true,
          logAudit: ptg.logAudit !== undefined ? Boolean(ptg.logAudit) : true,
          extraDeniedCmdPatterns: Array.isArray(ptg.extraDeniedCmdPatterns) ? ptg.extraDeniedCmdPatterns : [],
          extraProtectedPaths: Array.isArray(ptg.extraProtectedPaths) ? ptg.extraProtectedPaths : [],
        },
      };
    } catch {
      return def;
    }
  }

  getL0FilePaths() {
    const cfg = this.readConfig();
    if (!cfg.sessionStart.enabled) return [];
    return cfg.sessionStart.files.filter((f) => f.enabled).map((f) => f.path);
  }

  getHooksState() {
    const config = this.readConfig();
    const enrichedFiles = config.sessionStart.files.map((item) => {
      if (!getVaultRoot()) {
        return { ...item, exists: false, chars: 0, estTokens: 0 };
      }
      try {
        const { absPath, relPath } = resolveVaultPath(item.path);
        if (existsSync(absPath) && statSync(absPath).isFile()) {
          const text = readFileSync(absPath, 'utf8').trim();
          const chars = text.length;
          return { ...item, path: relPath, exists: true, chars, estTokens: estimateTokens(chars) };
        }
        return { ...item, exists: false, chars: 0, estTokens: 0 };
      } catch (err) {
        return { ...item, exists: false, chars: 0, estTokens: 0, error: err.message };
      }
    });

    const hooksJsonText = existsSync(this.hooksJsonPath) ? readFileSync(this.hooksJsonPath, 'utf8') : '{}';
    let hooksJsonParsed = null;
    try {
      hooksJsonParsed = JSON.parse(hooksJsonText);
    } catch {
      hooksJsonParsed = null;
    }

    return {
      config: {
        ...config,
        sessionStart: {
          ...config.sessionStart,
          files: enrichedFiles,
        },
      },
      hooksJsonText,
      hooksJsonParsed,
      hasBackup: existsSync(this.hooksBackupPath),
      pluginDataDir: this.dataDir,
    };
  }

  async saveHooksConfig(nextConfig) {
    if (!nextConfig || typeof nextConfig !== 'object') {
      throw new Error('配置格式无效');
    }
    const ss = nextConfig.sessionStart || {};
    const ptg = nextConfig.preToolGuard || {};

    const cleanFiles = [];
    for (const item of Array.isArray(ss.files) ? ss.files : []) {
      const rawPath = typeof item === 'string' ? item : item?.path;
      if (!rawPath || typeof rawPath !== 'string' || !rawPath.trim()) continue;
      const { relPath } = resolveVaultPath(rawPath.trim());
      cleanFiles.push({ path: relPath, enabled: item?.enabled !== undefined ? Boolean(item.enabled) : true });
    }

    const cleanCondRules = [];
    for (const rule of Array.isArray(ss.conditionalRules) ? ss.conditionalRules : []) {
      const workspacePattern = String(rule?.workspacePattern || '').trim();
      if (!workspacePattern) continue;
      const matchMode = rule?.matchMode === 'regex' ? 'regex' : 'prefix';
      if (matchMode === 'regex') {
        try {
          compileRegex(workspacePattern);
        } catch (err) {
          throw new Error(`工作区正则非法 (${workspacePattern}): ${err.message}`);
        }
      }
      const ruleFiles = [];
      for (const rf of Array.isArray(rule?.files) ? rule.files : []) {
        if (typeof rf !== 'string' || !rf.trim()) continue;
        const { relPath } = resolveVaultPath(rf.trim());
        ruleFiles.push(relPath);
      }
      cleanCondRules.push({
        id: String(rule?.id || `cond-${cleanCondRules.length + 1}`),
        label: String(rule?.label || workspacePattern),
        enabled: rule?.enabled !== undefined ? Boolean(rule.enabled) : true,
        matchMode,
        workspacePattern,
        files: ruleFiles,
      });
    }

    const rawBudget = Number(ss.tokenBudget);
    const tokenBudget = Number.isFinite(rawBudget) && rawBudget >= 200 ? Math.round(rawBudget) : DEFAULT_TOKEN_BUDGET;

    const cleanPatterns = [];
    for (const rule of Array.isArray(ptg.extraDeniedCmdPatterns) ? ptg.extraDeniedCmdPatterns : []) {
      const pattern = String(rule?.pattern || '').trim();
      if (!pattern) continue;
      try {
        compileRegex(pattern);
      } catch (err) {
        throw new Error(`命令正则非法 (${pattern}): ${err.message}`);
      }
      cleanPatterns.push({
        id: String(rule?.id || `cmd-${cleanPatterns.length + 1}`),
        label: String(rule?.label || pattern),
        pattern,
        reason: String(rule?.reason || `命中自定义禁用命令规则：${rule?.label || pattern}`),
        enabled: rule?.enabled !== undefined ? Boolean(rule.enabled) : true,
      });
    }

    const cleanPaths = [];
    for (const rule of Array.isArray(ptg.extraProtectedPaths) ? ptg.extraProtectedPaths : []) {
      const p = String(rule?.path || '').trim();
      if (!p) continue;
      cleanPaths.push({
        id: String(rule?.id || `path-${cleanPaths.length + 1}`),
        label: String(rule?.label || p),
        path: p,
        reason: String(rule?.reason || `命中自定义受保护路径：${p}`),
        enabled: rule?.enabled !== undefined ? Boolean(rule.enabled) : true,
      });
    }

    const normalized = {
      version: 1,
      sessionStart: {
        enabled: ss.enabled !== undefined ? Boolean(ss.enabled) : true,
        tokenBudget,
        files: cleanFiles,
        conditionalRules: cleanCondRules,
        includeMcpNote: ss.includeMcpNote !== undefined ? Boolean(ss.includeMcpNote) : true,
        mcpNote: typeof ss.mcpNote === 'string' ? ss.mcpNote : DEFAULT_MCP_NOTE,
      },
      preToolGuard: {
        enabled: ptg.enabled !== undefined ? Boolean(ptg.enabled) : true,
        blockVaultDirectWrite: ptg.blockVaultDirectWrite !== undefined ? Boolean(ptg.blockVaultDirectWrite) : true,
        blockRm: ptg.blockRm !== undefined ? Boolean(ptg.blockRm) : true,
        logAudit: ptg.logAudit !== undefined ? Boolean(ptg.logAudit) : true,
        extraDeniedCmdPatterns: cleanPatterns,
        extraProtectedPaths: cleanPaths,
      },
    };

    mkdirSync(this.dataDir, { recursive: true });
    const tmp = `${this.configPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
    renameSync(tmp, this.configPath);
    return this.getHooksState();
  }

  async previewSessionStart(overrideConfig = null, simContext = {}) {
    let tempDir = null;
    try {
      let dataDirEnv = this.dataDir;
      if (overrideConfig && typeof overrideConfig === 'object') {
        tempDir = mkdtempSync(join(tmpdir(), 'mv-ss-preview-'));
        writeFileSync(join(tempDir, 'hooks_config.json'), JSON.stringify(overrideConfig), 'utf8');
        dataDirEnv = tempDir;
      }
      const cmdArgs = [this.sessionStartScript, '--dry-run'];
      if (simContext?.cwd && typeof simContext.cwd === 'string' && simContext.cwd.trim()) {
        cmdArgs.push('--cwd', simContext.cwd.trim());
      }
      if (Array.isArray(simContext?.workspacePaths)) {
        for (const wp of simContext.workspacePaths) {
          if (typeof wp === 'string' && wp.trim()) {
            cmdArgs.push('--workspace', wp.trim());
          }
        }
      }
      const vaultRoot = getVaultRoot() || '';
      const { stdout, stderr, code } = await execFileAsync(
        process.execPath,
        cmdArgs,
        { env: { ...process.env, PLUGIN_DATA: dataDirEnv, ...(vaultRoot ? { MEMORY_VAULT_ROOT: vaultRoot } : {}) } }
      ).then(
        (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
        (e) => ({ code: e.code || 1, stdout: e.stdout || '', stderr: e.stderr || e.message })
      );
      if (code !== 0) {
        throw new Error(stderr || stdout || 'session_start.mjs --dry-run failed');
      }
      return JSON.parse(stdout);
    } finally {
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore temp preview cleanup
        }
      }
    }
  }

  async testPreToolGuard({ toolName = 'run_command', commandLine = '', filePath = '', overrideConfig = null }) {
    let tempDir = null;
    try {
      let dataDirEnv = this.dataDir;
      if (overrideConfig && typeof overrideConfig === 'object') {
        tempDir = mkdtempSync(join(tmpdir(), 'mv-ptg-preview-'));
        writeFileSync(join(tempDir, 'hooks_config.json'), JSON.stringify(overrideConfig), 'utf8');
        dataDirEnv = tempDir;
      }
      const args = toolName === 'run_command' ? { CommandLine: commandLine } : { Path: filePath };
      const payload = JSON.stringify({
        toolCall: { id: 'dry_run_test', name: toolName, args },
        hookEventName: 'PreToolUse',
        conversationId: 'dry-run',
      });
      const vaultRoot = getVaultRoot() || '';
      const res = await runHookWithStdin(this.preToolGuardScript, payload, {
        PLUGIN_DATA: dataDirEnv,
        ...(vaultRoot ? { MEMORY_VAULT_ROOT: vaultRoot } : {}),
      });
      if (res.code !== 0) {
        throw new Error(res.stderr || res.stdout || 'pre_tool_guard.mjs --dry-run failed');
      }
      return JSON.parse(res.stdout);
    } finally {
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  getGuardAudit({ limit = 200, decision = 'all' } = {}) {
    if (!existsSync(this.auditPath)) {
      return { total: 0, items: [] };
    }
    const lines = readFileSync(this.auditPath, 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const items = [];
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const entry = JSON.parse(lines[i]);
        if (decision !== 'all' && entry.decision !== decision) continue;
        items.push(entry);
        if (items.length >= limit) break;
      } catch {
        // skip malformed line
      }
    }
    return { total: lines.length, items };
  }

  clearGuardAudit() {
    mkdirSync(this.dataDir, { recursive: true });
    writeFileSync(this.auditPath, '', 'utf8');
    return { cleared: true };
  }

  async saveHooksJson(rawText) {
    let parsed;
    try {
      parsed = JSON.parse(String(rawText || ''));
    } catch (err) {
      throw new Error(`JSON 解析失败：${err.message}`);
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('hooks.json 顶层必须是 JSON 对象');
    }

    for (const [hookName, hookObj] of Object.entries(parsed)) {
      if (!hookObj || typeof hookObj !== 'object' || Array.isArray(hookObj)) {
        throw new Error(`Hook "${hookName}" 必须是对象`);
      }
      for (const [key, val] of Object.entries(hookObj)) {
        if (key === 'enabled') {
          if (typeof val !== 'boolean') throw new Error(`"${hookName}.enabled" 必须是布尔值`);
          continue;
        }
        if (!VALID_HOOK_EVENTS.has(key)) {
          throw new Error(`"${hookName}" 包含未知事件名 "${key}"`);
        }
        if (!Array.isArray(val)) {
          throw new Error(`"${hookName}.${key}" 必须是数组`);
        }
        if (TOOL_EVENTS.has(key)) {
          for (const grp of val) {
            if (!grp || typeof grp !== 'object') throw new Error(`"${hookName}.${key}" 分组必须是对象`);
            if (grp.matcher !== undefined) {
              try {
                compileRegex(String(grp.matcher));
              } catch (err) {
                throw new Error(`"${hookName}.${key}" matcher 正则无效: ${err.message}`);
              }
            }
            if (!Array.isArray(grp.hooks)) throw new Error(`"${hookName}.${key}" 分组缺少 hooks 数组`);
            for (const h of grp.hooks) {
              this._validateHandler(hookName, key, h);
            }
          }
        } else {
          for (const h of val) {
            this._validateHandler(hookName, key, h);
          }
        }
      }
    }

    mkdirSync(this.dataDir, { recursive: true });
    if (existsSync(this.hooksJsonPath)) {
      writeFileSync(this.hooksBackupPath, readFileSync(this.hooksJsonPath, 'utf8'), 'utf8');
    }
    const formatted = JSON.stringify(parsed, null, 2) + '\n';
    const tmp = `${this.hooksJsonPath}.tmp`;
    writeFileSync(tmp, formatted, 'utf8');
    renameSync(tmp, this.hooksJsonPath);
    return this.getHooksState();
  }

  _validateHandler(hookName, eventName, handler) {
    if (!handler || typeof handler !== 'object') {
      throw new Error(`"${hookName}.${eventName}" handler 必须是对象`);
    }
    if (typeof handler.command !== 'string' || !handler.command.trim()) {
      throw new Error(`"${hookName}.${eventName}" handler 缺少非空 command`);
    }
    if (handler.timeout !== undefined) {
      if (!Number.isInteger(handler.timeout) || handler.timeout <= 0) {
        throw new Error(`"${hookName}.${eventName}" timeout 必须是正整数`);
      }
    }
  }

  restoreHooksJson() {
    if (!existsSync(this.hooksBackupPath)) {
      throw new Error('没有可用的 hooks.json 备份');
    }
    const bak = readFileSync(this.hooksBackupPath, 'utf8');
    const tmp = `${this.hooksJsonPath}.tmp`;
    writeFileSync(tmp, bak, 'utf8');
    renameSync(tmp, this.hooksJsonPath);
    return this.getHooksState();
  }
}
