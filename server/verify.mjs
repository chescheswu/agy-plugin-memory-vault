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
const PYTHON_BIN = process.env.PYTHON_BIN || (existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3');

function checkBundle() {
  const htmlPath = join(PLUGIN_ROOT, 'dist', 'app.html');
  assert.ok(existsSync(htmlPath), 'dist/app.html must exist');
  const size = statSync(htmlPath).size;
  assert.ok(size > 10_000, `dist/app.html unexpectedly small: ${size}`);
  assert.ok(size < 2 * 1024 * 1024, `dist/app.html exceeds 2 MiB: ${size}`);
  const html = readFileSync(htmlPath, 'utf8');
  assert.ok(!/<script[^>]+src=["']https?:/i.test(html), 'Bundle must not reference external scripts');
  assert.ok(!/<link[^>]+href=["']https?:/i.test(html), 'Bundle must not reference external stylesheets');
  console.log(`[PASS] Bundle check: ${size} bytes (< 2 MiB, zero external assets)`);
}

async function checkPythonHooksFailSafe(tempDataDir) {
  // 1. Corrupt hooks_config.json -> pre_tool_guard.py must STILL deny rm -rf
  writeFileSync(join(tempDataDir, 'hooks_config.json'), '{bad json!!!', 'utf8');
  const guardPath = join(PLUGIN_ROOT, 'scripts', 'pre_tool_guard.py');
  const res = await new Promise((resFn, rejFn) => {
    const child = spawn(PYTHON_BIN, [guardPath, '--dry-run'], {
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PLUGIN_DATA: tempDataDir },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('error', rejFn);
    child.on('close', (code) => resFn({ code, out: out.trim() }));
    child.stdin.write(JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'rm -rf /tmp/x' } } }));
    child.stdin.end();
  });
  assert.equal(res.code, 0, 'pre_tool_guard.py exited non-zero on corrupt config');
  const parsed = JSON.parse(res.out);
  assert.equal(parsed.decision, 'deny', 'Corrupt config must still deny rm -rf');

  // 2. session_start.py --dry-run with corrupt config -> must fall back to default 3 L0 files
  const ssPath = join(PLUGIN_ROOT, 'scripts', 'session_start.py');
  const ssOut = await execFileAsync(PYTHON_BIN, [ssPath, '--dry-run'], {
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', PLUGIN_DATA: tempDataDir },
  });
  const ssJson = JSON.parse(ssOut.stdout);
  assert.equal(ssJson.enabled, true);
  assert.ok(ssJson.files.length === 3, 'Default L0 fallback must have 3 files');
  console.log('[PASS] Python hooks corrupt-config fail-safe verified');
}

class McpStdioClient {
  constructor(dataDir) {
    this.proc = spawn(process.execPath, [join(PLUGIN_ROOT, 'server', 'index.mjs'), `--data-dir=${dataDir}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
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

  const tempDataDir = mkdtempSync(join(tmpdir(), 'mv-verify-'));
  const client = new McpStdioClient(tempDataDir);

  try {
    await checkPythonHooksFailSafe(tempDataDir);
    rmSync(join(tempDataDir, 'hooks_config.json'), { force: true });

    const init = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'verify', version: '1.0.0' } });
    assert.equal(init.serverInfo.name, 'chester-workflow-vault');

    const { tools } = await client.request('tools/list');
    const openTool = tools.find((t) => t.name === 'open_memory_vault');
    assert.ok(openTool, 'open_memory_vault must exist');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://memory-vault/app.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'global', title: 'Memory Vault' },
    ]);

    for (const legacy of ['vault_log', 'vault_search', 'vault_read', 'vault_status', 'vault_append', 'vault_patch', 'vault_replace']) {
      assert.ok(tools.some((t) => t.name === legacy), `Missing legacy tool: ${legacy}`);
    }
    const uiTreeTool = tools.find((t) => t.name === 'ui_list_tree');
    assert.deepEqual(uiTreeTool?._meta?.ui?.visibility, ['app']);

    const { resources } = await client.request('resources/list');
    assert.equal(resources[0].uri, 'ui://memory-vault/app.html');
    const resRead = await client.request('resources/read', { uri: 'ui://memory-vault/app.html' });
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(resRead.contents[0].text.includes('Memory Vault'));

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

    const findFirstWritableFile = (nodes) => {
      for (const n of nodes) {
        if (n.kind === 'file' && !n.defaultReadOnly) return n.relPath;
        if (n.kind === 'dir' && Array.isArray(n.children)) {
          const hit = findFirstWritableFile(n.children);
          if (hit) return hit;
        }
      }
      return '00-Core/protocol.md';
    };
    const sampleFile = findFirstWritableFile(treeRes.structuredContent.tree);

    const readmeRes = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: sampleFile } });
    assert.ok(readmeRes.structuredContent.sha256.length === 64, 'ui_read_file must return sha256');

    const uiSearchRes = await client.request('tools/call', { name: 'ui_search', arguments: { query: 'Workflow', scope: 'all', limit: 5 } });
    assert.ok(uiSearchRes.structuredContent.total >= 1, 'ui_search should find Workflow');

    const tlRes = await client.request('tools/call', { name: 'ui_daily_timeline', arguments: { days: 0, limit: 5 } });
    assert.ok(Array.isArray(tlRes.structuredContent.items), 'ui_daily_timeline must return items');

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
        files: ['00-Core/notes.md', '00-Core/agent.md'], // agent.md is duplicate of base
      },
      {
        id: 'r-regex',
        label: 'Demo Regex',
        enabled: true,
        matchMode: 'regex',
        workspacePattern: 'demo-project$',
        files: ['README.md'],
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

    // Proposals & Audit Inbox tests (zero real vault mutation)
    assert.ok(tools.some((t) => t.name === 'vault_propose'), 'vault_propose model tool must exist');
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
      arguments: { file: '99-Legacy/00-Index/README.md', mode: 'append', title: 'Bad', rationale: 'Bad', content: 'x' },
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

    const g1 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'run_command', commandLine: 'rm -rf /tmp/x' } });
    assert.equal(g1.structuredContent.decision, 'deny');
    const g2 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'write_file', filePath: join(process.env.VAULT_ROOT || '/', 'README.md') } });
    assert.equal(g2.structuredContent.decision, 'deny');
    const g3 = await client.request('tools/call', { name: 'ui_test_pre_tool_guard', arguments: { toolName: 'run_command', commandLine: 'ls -la' } });
    assert.equal(g3.structuredContent.decision, 'ask');

    // Security & boundary checks (zero real vault mutation)
    const travRes = await client.request('tools/call', { name: 'ui_read_file', arguments: { relPath: '../../etc/passwd' } });
    assert.equal(travRes.isError, true, 'Path traversal must be rejected');

    const roSave = await client.request('tools/call', {
      name: 'ui_save_file',
      arguments: { relPath: '99-Legacy/00-Index/README.md', content: '# test', unlockReadOnly: false },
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
    assert.equal(sync0.structuredContent.activeFileSha256, readmeRes.structuredContent.sha256);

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

    console.log('[PASS] All MCP stdio integration & security boundary tests passed!');
  } finally {
    client.close();
    rmSync(tempDataDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
