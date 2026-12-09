import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function checkBundle() {
  const htmlPath = join(PLUGIN_ROOT, 'dist', 'app.html');
  assert.ok(existsSync(htmlPath), 'dist/app.html must exist');
  const size = statSync(htmlPath).size;
  assert.ok(size > 10_000, `dist/app.html unexpectedly small: ${size}`);
  assert.ok(size < 2 * 1024 * 1024, `dist/app.html exceeds 2 MiB: ${size}`);
  const html = readFileSync(htmlPath, 'utf8');
  assert.ok(!/<script[^>]+src=["']https?:/i.test(html), 'Bundle must not reference external scripts');
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), 'Bundle must not reference external stylesheets');

  const serverBundlePath = join(PLUGIN_ROOT, 'dist', 'server.mjs');
  assert.ok(existsSync(serverBundlePath), 'dist/server.mjs must exist');
  const serverSize = statSync(serverBundlePath).size;
  assert.ok(serverSize > 10_000, `dist/server.mjs unexpectedly small: ${serverSize}`);

  console.log(`[PASS] Bundle check: app.html=${size} bytes (< 2 MiB, zero external assets), server.mjs=${serverSize} bytes`);
}

async function checkNodeHooksFailSafe(tempDataDir, vaultDir) {
  // 1. Corrupt hooks_config.json -> pre_tool_guard.mjs must STILL deny rm -rf
  writeFileSync(join(tempDataDir, 'hooks_config.json'), '{bad json!!!', 'utf8');
  const guardPath = join(PLUGIN_ROOT, 'scripts', 'pre_tool_guard.mjs');
  const env = { ...process.env, PLUGIN_DATA: tempDataDir, MEMORY_VAULT_ROOT: vaultDir };
  delete env.VAULT_ROOT;

  const res = await new Promise((resFn, rejFn) => {
    const child = spawn(process.execPath, [guardPath, '--dry-run'], { env });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', rejFn);
    child.on('close', (code) => resFn({ code, out: out.trim() }));
    child.stdin.write(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } } }));
    child.stdin.end();
  });
  assert.equal(res.code, 0, 'pre_tool_guard.mjs exited non-zero on corrupt config');
  const parsed = JSON.parse(res.out);
  assert.equal(parsed.decision, 'deny', 'Corrupt config must still deny rm -rf');

  // 2. session_start.mjs --dry-run with corrupt config -> must fall back to default 3 L0 files
  const ssPath = join(PLUGIN_ROOT, 'scripts', 'session_start.mjs');
  const ssOut = await execFileAsync(process.execPath, [ssPath, '--dry-run'], { env });
  const ssJson = JSON.parse(ssOut.stdout);
  assert.equal(ssJson.enabled, true);
  assert.ok(ssJson.files.length === 3, 'Default L0 fallback must have 3 files');
  console.log('[PASS] Pure-Node hooks corrupt-config fail-safe verified');
}

class McpStdioClient {
  constructor(dataDir) {
    const bundledServer = join(PLUGIN_ROOT, 'dist', 'server.mjs');
    const entry = existsSync(bundledServer) ? bundledServer : join(PLUGIN_ROOT, 'server', 'index.mjs');
    const cleanEnv = { ...process.env };
    delete cleanEnv.MEMORY_VAULT_ROOT;
    delete cleanEnv.VAULT_ROOT;

    this.proc = spawn(process.execPath, [entry, `--data-dir=${dataDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: cleanEnv,
    });
    this.nextId = 1;
    this.pending = new Map();
    let buf = '';
    this.proc.stdout.on('data', (chunk) => {
      buf += chunk.toString();
      const lines = buf.split('\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        const t = line.trim();
        if (!t) continue;
        const msg = JSON.parse(t);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const { resolve: r, reject: j } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) j(new Error(msg.error.message));
          else r(msg.result);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  close() {
    this.proc.kill();
  }
}

async function run() {
  checkBundle();

  const tempDataDir = mkdtempSync(join(tmpdir(), 'mv-verify-data-'));
  const tempVaultDir = mkdtempSync(join(tmpdir(), 'mv-verify-vault-'));
  const client = new McpStdioClient(tempDataDir);

  try {
    const init = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify', version: '1.0.0' } });
    assert.equal(init.serverInfo.name, 'chester-workflow-vault');

    // 1. Fresh-machine onboarding state check (before any vault is configured)
    const freshCfg = await client.request('tools/call', { name: 'ui_get_vault_config', arguments: {} });
    assert.equal(freshCfg.structuredContent.ready, false, 'Fresh install must report ready=false');
    assert.equal(freshCfg.structuredContent.needsOnboarding, true, 'Fresh install must trigger onboarding');

    // 2. Scaffold isolated vault via Setup Wizard API
    const initVaultRes = await client.request('tools/call', {
      name: 'ui_init_vault',
      arguments: { targetPath: tempVaultDir, vaultName: 'OSS Verify Vault', agents: ['agy'], userName: 'Tester', initGit: true },
    });
    assert.equal(initVaultRes.structuredContent.ready, true);
    assert.ok(existsSync(join(tempVaultDir, '00-Core', 'agent.md')), 'Scaffolded vault must create 00-Core/agent.md');
    assert.ok(existsSync(join(tempVaultDir, '00-Core', 'protocol.md')), 'Scaffolded vault must create 00-Core/protocol.md');
    assert.ok(existsSync(join(tempVaultDir, 'Welcome.md')), 'Scaffolded vault must create Welcome.md');

    // 3. Test pure-Node hooks fail-safe against scaffolded vault
    await checkNodeHooksFailSafe(tempDataDir, tempVaultDir);
    rmSync(join(tempDataDir, 'hooks_config.json'), { force: true });

    const { tools } = await client.request('tools/list');
    const openTool = tools.find((t) => t.name === 'open_memory_vault');
    assert.ok(openTool, 'open_memory_vault must exist');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://memory-vault/app.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'global', title: 'Memory Vault' },
    ]);

    for (const legacy of ['vault_log', 'vault_search', 'vault_read', 'vault_status', 'vault_append', 'vault_patch', 'vault_replace', 'vault_propose']) {
      assert.ok(tools.some((t) => t.name === legacy), `Missing model tool: ${legacy}`);
    }
    const uiTreeTool = tools.find((t) => t.name === 'ui_list_tree');
    assert.deepEqual(uiTreeTool?._meta?.ui?.visibility, ['app']);

    const { resources } = await client.request('resources/list');
    assert.equal(resources[0].uri, 'ui://memory-vault/app.html');
    const resRead = await client.request('resources/read', { uri: 'ui://memory-vault/app.html' });
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.contents[0].text.includes('Memory Vault'));

    // 4. Seed daily logs so timeline, search, and Insights miner have recurring signals
    await client.request('tools/call', {
      name: 'vault_log',
      arguments: {
        project: 'workflow',
        title: 'Initial Setup Verification',
        body: 'Verified #workflow pure-Node engine and rule: always use vault_propose for core edits.',
      },
    });
    await client.request('tools/call', {
      name: 'vault_log',
      arguments: {
        project: 'workflow',
        title: 'Second Session Checkpoint',
        body: 'Recurring #workflow pitfall note: keep dist/app.html under 2 MiB.',
      },
    });

    // Model tools
    const statusRes = await client.request('tools/call', { name: 'vault_status', arguments: {} });
    assert.ok(!statusRes.isError, 'vault_status should succeed');

    const multiSearchRes = await client.request('tools/call', {
      name: 'vault_search',
      arguments: { query: 'Memory Vault', limit: 3 },
    });
    assert.ok(multiSearchRes.content[0].text.length > 0, 'multi-word vault_search should execute cleanly');

    // UI tools
    const treeRes = await client.request('tools/call', { name: 'ui_list_tree', arguments: { includeTools: false } });
    assert.ok(Array.isArray(treeRes.structuredContent.tree), 'ui_list_tree must return array');
    const hasDotEntry = (nodes) => nodes.some((n) => n.name.startsWith('.') || (Array.isArray(n.children) && hasDotEntry(n.children)));
    assert.equal(hasDotEntry(treeRes.structuredContent.tree), false, 'Hidden dot-entries must not appear in tree');

    const sampleFile = '00-Core/protocol.md';
    const protoRes = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: sampleFile } });
    assert.ok(protoRes.structuredContent.sha256.length === 64, 'ui_read_file must return sha256');

    const uiSearchRes = await client.request('tools/call', { name: 'ui_search', arguments: { query: 'Memory', scope: 'all', limit: 5 } });
    assert.ok(uiSearchRes.structuredContent.total >= 1, 'ui_search should find Memory');

    const tlRes = await client.request('tools/call', { name: 'ui_daily_timeline', arguments: { days: 0, limit: 5 } });
    assert.ok(Array.isArray(tlRes.structuredContent.items) && tlRes.structuredContent.items.length >= 2, 'ui_daily_timeline must return seeded items');

    const hooksState = await client.request('tools/call', { name: 'ui_get_hooks_state', arguments: {} });
    assert.equal(hooksState.structuredContent.config.sessionStart.files.length, 3);

    const ssPreview = await client.request('tools/call', { name: 'ui_preview_session_start', arguments: {} });
    assert.ok(ssPreview.structuredContent.totalChars > 100);
    assert.ok(ssPreview.structuredContent.systemMessage.includes('vault_propose'), 'MCP_NOTE must include vault_propose');
    assert.ok(!ssPreview.structuredContent.systemMessage.includes('active.md'), 'MCP_NOTE must NOT reference active.md');
    assert.equal(ssPreview.structuredContent.tokenBudget, 3000);
    assert.ok(['ok', 'warn', 'over'].includes(ssPreview.structuredContent.budgetStatus));
    assert.ok(Array.isArray(ssPreview.structuredContent.topSections) && ssPreview.structuredContent.topSections.length > 0);

    // Conditional L0 routing & deduplication test
    const condConfig = structuredClone(hooksState.structuredContent.config);
    condConfig.sessionStart.conditionalRules = [
      {
        id: 'r-prefix',
        label: 'Demo Prefix',
        enabled: true,
        matchMode: 'prefix',
        workspacePattern: '/tmp/demo-project',
        files: ['Welcome.md', '00-Core/agent.md'], // agent.md is duplicate of base
      },
      {
        id: 'r-regex',
        label: 'Demo Regex',
        enabled: true,
        matchMode: 'regex',
        workspacePattern: 'demo-project$',
        files: ['Welcome.md'],
      },
    ];
    const condHit = await client.request('tools/call', {
      name: 'ui_preview_session_start',
      arguments: { overrideConfig: condConfig, cwd: '/tmp/demo-project/sub' },
    });
    assert.equal(condHit.structuredContent.conditionalResults[0].matched, true);
    assert.equal(condHit.structuredContent.conditionalResults[1].matched, false); // regex ends with $ on /sub
    const dupEntry = condHit.structuredContent.files.find((f) => f.source === 'rule:Demo Prefix' && f.path === '00-Core/agent.md');
    assert.equal(dupEntry?.deduplicated, true, 'Base L0 file must be deduplicated when matched in conditional rule');

    // Proposals & Audit Inbox tests
    const propCreate = await client.request('tools/call', {
      name: 'vault_propose',
      arguments: {
        file: '00-Core/protocol.md',
        mode: 'append',
        title: 'Test Proposal',
        rationale: 'Verify proposal workflow',
        content: '- test rule line\n',
      },
    });
    assert.ok(!propCreate.isError, 'vault_propose should succeed');
    const propList = await client.request('tools/call', { name: 'ui_list_proposals', arguments: { status: 'pending' } });
    assert.equal(propList.structuredContent.pendingCount, 1);
    assert.ok(Array.isArray(propList.structuredContent.items[0].diffLines) && propList.structuredContent.items[0].diffLines.length > 0);
    const propId = propList.structuredContent.items[0].id;
    await client.request('tools/call', { name: 'ui_reject_proposal', arguments: { id: propId, reason: 'verify cleanup' } });
    const propAfterReject = await client.request('tools/call', { name: 'ui_list_proposals', arguments: { status: 'rejected' } });
    assert.equal(propAfterReject.structuredContent.pendingCount, 0);
    assert.equal(propAfterReject.structuredContent.items[0].status, 'rejected');

    const badLegacyProp = await client.request('tools/call', {
      name: 'vault_propose',
      arguments: { file: '99-Legacy/archive.md', mode: 'append', title: 'Bad', rationale: 'Bad', content: 'x' },
    });
    assert.equal(badLegacyProp.isError, true, 'vault_propose must reject 99-Legacy');

    const badPatchProp = await client.request('tools/call', {
      name: 'vault_propose',
      arguments: { file: sampleFile, mode: 'patch', title: 'Bad Patch', rationale: 'Missing find', find: 'NON_EXISTENT_SNIPPET_XYZ', replace: 'abc' },
    });
    assert.equal(badPatchProp.isError, true, 'vault_propose must reject non-matching patch snippet');

    const auditInbox = await client.request('tools/call', { name: 'ui_get_audit_inbox', arguments: { days: 14 } });
    assert.ok(Array.isArray(auditInbox.structuredContent.ledger.rows), 'audit ledger rows must be array');
    assert.ok(Array.isArray(auditInbox.structuredContent.evidence.items), 'audit evidence items must be array');
    assert.ok(auditInbox.structuredContent.ledger.rows.length > 0, 'Insights miner must return recurring rows');

    assert.ok(existsSync(join(PLUGIN_ROOT, 'skills', 'memory-vault-adapter', 'SKILL.md')), 'Agent adapter skill must exist');
    assert.ok(existsSync(join(PLUGIN_ROOT, 'rules', 'AGENTS.md')), 'Plugin AGENTS.md rules must exist');

    const g1 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'run_command', commandLine: 'rm -rf /tmp/x' } });
    assert.equal(g1.structuredContent.decision, 'deny');
    const g2 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'write_file', filePath: join(tempVaultDir, 'Welcome.md') } });
    assert.equal(g2.structuredContent.decision, 'deny');
    const g3 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'run_command', commandLine: 'ls -la' } });
    assert.equal(g3.structuredContent.decision, 'ask');

    // Security & boundary checks
    const travRes = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: '../../etc/passwd' } });
    assert.equal(travRes.isError, true, 'Path traversal must be rejected');

    const roSave = await client.request('tools/call', {
      name: 'ui_save_file',
      arguments: { relPath: '99-Legacy/archive.md', content: '# test', unlockReadOnly: false },
    });
    assert.equal(roSave.isError, true, 'Locked 99-Legacy save must be rejected');

    const conflictSave = await client.request('tools/call', {
      name: 'ui_save_file',
      arguments: { relPath: sampleFile, content: '# temporary', expectSha256: '0'.repeat(64) },
    });
    assert.equal(conflictSave.structuredContent.conflict, true, 'Wrong SHA must trigger conflict without writing');

    // Draft lifecycle
    await client.request('tools/call', { name: 'ui_save_draft', arguments: { relPath: sampleFile, content: '# draft', baseSha256: 'abc' } });
    const withDraft = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: sampleFile } });
    assert.equal(withDraft.structuredContent.draft.content, '# draft');
    await client.request('tools/call', { name: 'ui_discard_draft', arguments: { relPath: sampleFile } });
    const noDraft = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: sampleFile } });
    assert.equal(noDraft.structuredContent.draft, null);

    // Sync state & auto-refresh revision tracking
    const sync0 = await client.request('tools/call', { name: 'ui_get_sync_state', arguments: { activeFileRelPath: sampleFile } });
    assert.ok(sync0.structuredContent.vaultRev >= 1);
    assert.ok(sync0.structuredContent.hooksRev >= 1);
    assert.ok(sync0.structuredContent.inboxRev >= 1);
    assert.equal(sync0.structuredContent.activeFileExists, true);
    assert.equal(sync0.structuredContent.activeFileSha256, protoRes.structuredContent.sha256);

    await client.request('tools/call', {
      name: 'vault_propose',
      arguments: { file: sampleFile, mode: 'append', title: 'Sync Test', rationale: 'Test inboxRev', content: '- sync\n' },
    });
    const sync1 = await client.request('tools/call', { name: 'ui_get_sync_state', arguments: {} });
    assert.ok(sync1.structuredContent.inboxRev > sync0.structuredContent.inboxRev, 'inboxRev must bump after vault_propose');

    await client.request('tools/call', {
      name: 'ui_save_hooks_config',
      arguments: { config: hooksState.structuredContent.config },
    });
    const sync2 = await client.request('tools/call', { name: 'ui_get_sync_state', arguments: {} });
    assert.ok(sync2.structuredContent.hooksRev > sync1.structuredContent.hooksRev, 'hooksRev must bump after ui_save_hooks_config');

    // Memory Tree Graph & Diff tests
    const graphRes = await client.request('tools/call', { name: 'ui_get_memory_graph', arguments: { maxCommits: 8 } });
    assert.ok(Array.isArray(graphRes.structuredContent.nodes), 'ui_get_memory_graph must return nodes array');
    assert.ok(graphRes.structuredContent.nodes.some((n) => n.id === 'root' && n.kind === 'root'), 'Memory graph must include root node');
    assert.ok(graphRes.structuredContent.nodes.some((n) => n.kind === 'file'), 'Memory graph must include file nodes');
    assert.ok(Array.isArray(graphRes.structuredContent.edges) && graphRes.structuredContent.edges.length > 0, 'Memory graph must include edges');
    assert.ok(typeof graphRes.structuredContent.stats?.totalFiles === 'number', 'Memory graph stats must include totalFiles');
    assert.ok(Array.isArray(graphRes.structuredContent.snapshots), 'Memory graph must include snapshots array');

    const diffRes = await client.request('tools/call', { name: 'ui_get_node_diff', arguments: { relPath: sampleFile } });
    assert.equal(diffRes.structuredContent.relPath, sampleFile);
    assert.ok(Array.isArray(diffRes.structuredContent.lines), 'ui_get_node_diff must return lines array');

    const badDiffRes = await client.request('tools/call', { name: 'ui_get_node_diff', arguments: { relPath: '../../etc/passwd' } });
    assert.equal(badDiffRes.isError, true, 'ui_get_node_diff must reject path traversal');

    console.log('[PASS] All MCP stdio integration & security boundary tests passed!');
  } finally {
    client.close();
    rmSync(tempDataDir, { recursive: true, force: true });
    rmSync(tempVaultDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
