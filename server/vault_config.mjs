import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

let _dataDir = '';

export function initVaultConfigStore(dataDir) {
  _dataDir = String(dataDir || '').trim() || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'chester-workflow');
  try {
    mkdirSync(_dataDir, { recursive: true });
  } catch {
    // ignore
  }
}

function getConfigPath() {
  return join(_dataDir || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'chester-workflow'), 'vault_config.json');
}

function expandHome(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/')) return join(homedir(), s.slice(2));
  return s;
}

function readStoredConfig() {
  const p = getConfigPath();
  if (!existsSync(p)) return null;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch {
    // ignore corrupt config
  }
  return null;
}

export function saveVaultConfig(cfg) {
  mkdirSync(join(_dataDir), { recursive: true });
  const target = getConfigPath();
  const tmp = `${target}.tmp`;
  const payload = {
    vaultPath: String(cfg.vaultPath || ''),
    vaultName: String(cfg.vaultName || 'Memory Vault'),
    agents: Array.isArray(cfg.agents) && cfg.agents.length > 0 ? cfg.agents : ['agy'],
    userProfile: cfg.userProfile && typeof cfg.userProfile === 'object' ? cfg.userProfile : {},
    onboarded: Boolean(cfg.onboarded),
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  renameSync(tmp, target);
  return payload;
}

function isDir(p) {
  try {
    return Boolean(p) && existsSync(p) && statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function getVaultRoot() {
  const envRoot = expandHome(process.env.MEMORY_VAULT_ROOT || process.env.VAULT_ROOT || '');
  if (isDir(envRoot)) return realpathSync(envRoot);

  const stored = readStoredConfig();
  const storedPath = stored?.vaultPath || stored?.vaultRoot;
  if (storedPath) {
    const p = expandHome(storedPath);
    if (isDir(p)) return realpathSync(p);
  }

  return null;
}

export function isVaultReady() {
  return getVaultRoot() !== null;
}

export function getVaultConfig() {
  const root = getVaultRoot();
  const stored = readStoredConfig();
  const suggested = join(homedir(), 'Documents', 'Memory Vault');
  const isGitRepo = Boolean(root && isDir(join(root, '.git')));

  return {
    ready: root !== null,
    needsOnboarding: root === null,
    vaultPath: root || '',
    vaultName: stored?.vaultName || (root ? basename(root) : 'Memory Vault'),
    agents: Array.isArray(stored?.agents) && stored.agents.length > 0 ? stored.agents : ['agy'],
    userProfile: stored?.userProfile || {},
    defaultSuggestedPath: suggested,
    isGitRepo,
  };
}

function writeIfMissing(absPath, content) {
  if (!existsSync(absPath)) {
    writeFileSync(absPath, content, 'utf8');
  }
}

function ensureVaultSkeleton(root, { agents = ['agy'], userName = '', userRole = '' } = {}) {
  const cleanAgents = Array.isArray(agents) && agents.length > 0 ? agents : ['agy'];
  mkdirSync(join(root, '00-Core'), { recursive: true });
  mkdirSync(join(root, '00-Agents'), { recursive: true });
  mkdirSync(join(root, '01-Daily'), { recursive: true });
  mkdirSync(join(root, '.locks'), { recursive: true });

  writeIfMissing(
    join(root, '.gitignore'),
    '.locks/\n.DS_Store\n.trash/\n*.tmp\n'
  );

  writeIfMissing(
    join(root, '00-Core', 'agent.md'),
    `# Agent Operating Guidelines

- Read \`00-Core/protocol.md\` before modifying shared memory.
- Keep notes concise, structured, and verifiable.
- Prefer proposing rule changes via \`vault_propose\` rather than silently overwriting core files.
`
  );

  writeIfMissing(
    join(root, '00-Core', 'protocol.md'),
    `# Memory Vault Protocol

1. **Core Rules (\`00-Core/\`)**: Long-term principles, user preferences, and shared conventions.
2. **Agent Adapters (\`00-Agents/<agent>/\`)**: Per-assistant instructions and environment notes.
3. **Daily Memory (\`01-Daily/<agent>/YYYY-MM/YYYY-MM-DD.md\`)**: Append-only session logs with project tags.
4. **Conventions**: Use \`[[Note Name]]\` wikilinks and \`#tags\` to connect concepts across notes.
`
  );

  const profileLines = ['# User Profile', ''];
  if (userName) profileLines.push(`- **Name**: ${userName}`);
  if (userRole) profileLines.push(`- **Focus**: ${userRole}`);
  if (!userName && !userRole) {
    profileLines.push('- Add your personal preferences, recurring workflows, and context here.');
  }
  writeIfMissing(join(root, '00-Core', 'user.md'), profileLines.join('\n') + '\n');

  const now = new Date();
  const yyyy = now.getFullYear();
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const dd = String(now.getDate()).padStart(2, '0');
  const hh = String(now.getHours()).padStart(2, '0');
  const mi = String(now.getMinutes()).padStart(2, '0');

  for (const ag of cleanAgents) {
    const safeAg = String(ag).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeAg) continue;
    mkdirSync(join(root, '00-Agents', safeAg), { recursive: true });
    writeIfMissing(
      join(root, '00-Agents', safeAg, 'adapter.md'),
      `# ${safeAg} Adapter\n\n- Log meaningful work sessions to \`01-Daily/${safeAg}/\` via \`vault_log\`.\n- Propose core rule updates via \`vault_propose\`.\n`
    );
    const monthDir = join(root, '01-Daily', safeAg, `${yyyy}-${mm}`);
    mkdirSync(monthDir, { recursive: true });
    writeIfMissing(
      join(monthDir, `${yyyy}-${mm}-${dd}.md`),
      `# ${yyyy}-${mm}-${dd} · ${safeAg}\n\n## Memory Vault Initialized\n<!-- t ${hh}:${mi} --> <!-- m project=general agent=${safeAg} -->\n- Initialized Memory Vault workspace.\n`
    );
  }

  writeIfMissing(
    join(root, 'Welcome.md'),
    `# Welcome to Memory Vault

Your local-first, AI-native knowledge & memory workspace is ready.

## Structure
- [[00-Core/agent]] — Core operating principles for AI assistants
- [[00-Core/protocol]] — How long-term and daily memories are organized
- [[00-Core/user]] — Your personal preferences and context
- \`01-Daily/\` — Chronological cross-agent session logs

## Tips
- Press \`⌘K\` anywhere to search notes or run quick commands.
- Open **Graph** to watch your memory tree evolve across additions, edits, and deletions.
- Use **Review** to approve AI-proposed rule updates and inspect daily logs.
`
  );
}

export async function scaffoldNewVault({
  targetPath,
  vaultName = 'Memory Vault',
  agents = ['agy'],
  userName = '',
  userRole = '',
  initGit = true,
} = {}) {
  const expanded = expandHome(targetPath || join(homedir(), 'Documents', 'Memory Vault'));
  if (!expanded) throw new Error('Vault path cannot be empty');
  mkdirSync(expanded, { recursive: true });
  const realRoot = realpathSync(expanded);

  ensureVaultSkeleton(realRoot, { agents, userName, userRole });

  if (initGit && !isDir(join(realRoot, '.git'))) {
    try {
      await execFileAsync('git', ['-C', realRoot, 'init']);
      await execFileAsync('git', ['-C', realRoot, 'add', '.']);
      await execFileAsync('git', ['-C', realRoot, 'commit', '-m', 'chore: initialize Memory Vault'], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: userName || 'Memory Vault',
          GIT_AUTHOR_EMAIL: 'vault@local',
          GIT_COMMITTER_NAME: userName || 'Memory Vault',
          GIT_COMMITTER_EMAIL: 'vault@local',
        },
      });
    } catch {
      // Git is optional; ignore if git is unavailable or commit fails
    }
  }

  saveVaultConfig({
    vaultPath: realRoot,
    vaultName: String(vaultName || basename(realRoot)).trim() || 'Memory Vault',
    agents,
    userProfile: { userName, userRole },
    onboarded: true,
  });

  // Ensure initial hooks_config.json points to the selected agent's adapter when absent
  const hooksCfgPath = join(_dataDir || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'chester-workflow'), 'hooks_config.json');
  if (!existsSync(hooksCfgPath)) {
    const primaryAgent = (Array.isArray(agents) && agents[0]) ? String(agents[0]).replace(/[^a-zA-Z0-9_-]/g, '') : 'agy';
    const initialHooks = {
      version: 1,
      sessionStart: {
        enabled: true,
        tokenBudget: 3000,
        files: [
          { path: '00-Core/agent.md', enabled: true },
          { path: '00-Core/protocol.md', enabled: true },
          { path: `00-Agents/${primaryAgent}/adapter.md`, enabled: true },
        ],
        conditionalRules: [],
        includeMcpNote: true,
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
    try {
      mkdirSync(join(_dataDir), { recursive: true });
      writeFileSync(hooksCfgPath, JSON.stringify(initialHooks, null, 2) + '\n', 'utf8');
    } catch {
      // ignore
    }
  }

  return getVaultConfig();
}

export function linkExistingVault({
  targetPath,
  vaultName = '',
  agents = ['agy'],
  addMissingDirs = true,
} = {}) {
  const expanded = expandHome(targetPath);
  if (!expanded || !isDir(expanded)) {
    throw new Error(`Directory does not exist: ${expanded || targetPath}`);
  }
  const realRoot = realpathSync(expanded);
  if (addMissingDirs) {
    ensureVaultSkeleton(realRoot, { agents });
  }

  saveVaultConfig({
    vaultPath: realRoot,
    vaultName: String(vaultName || basename(realRoot)).trim() || basename(realRoot),
    agents,
    userProfile: {},
    onboarded: true,
  });

  return getVaultConfig();
}
