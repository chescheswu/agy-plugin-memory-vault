import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { HooksService } from './hooks_service.mjs';
import { buildMemoryGraph, getNodeDiff } from './memory_graph_service.mjs';
import { ProposalsService } from './proposals_service.mjs';
import { getDailyTimeline, quickLogDaily, searchVault } from './search_timeline.mjs';
import { getVaultConfig, getVaultRoot, initVaultConfigStore, linkExistingVault, scaffoldNewVault } from './vault_config.mjs';
import { VaultService } from './vault_service.mjs';
import { WatchService } from './watch_service.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');
const APP_URI = 'ui://memory-vault/app.html';
const APP_MIME = 'text/html;profile=mcp-app';

function parseDataDirArg() {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length).trim();
      if (val) return val;
    }
  }
  if (process.env.PLUGIN_DATA && process.env.PLUGIN_DATA.trim()) {
    return process.env.PLUGIN_DATA.trim();
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'chester-workflow');
}

function resolveAppHtmlPath() {
  const override = process.env.MEMORY_VAULT_APP_HTML;
  if (override && existsSync(override)) return override;
  return join(PLUGIN_ROOT, 'dist', 'app.html');
}

const dataDir = parseDataDirArg();
process.env.PLUGIN_DATA = dataDir;
process.env.PLUGIN_ROOT = PLUGIN_ROOT;
initVaultConfigStore(dataDir);

const vaultService = new VaultService(dataDir);
const hooksService = new HooksService(PLUGIN_ROOT, dataDir);
const proposalsService = new ProposalsService(dataDir);
const watchService = new WatchService({ vaultRoot: getVaultRoot() || '', pluginRoot: PLUGIN_ROOT, dataDir });

const TOOLS = [
  // ---- Model-visible UI Entrypoint ----
  {
    name: 'open_memory_vault',
    title: 'Memory Vault',
    description:
      'Open the full-page Memory Vault workspace to edit Markdown notes, explore the Memory Tree graph, review proposals & daily journals, and manage lifecycle hooks.',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['vault', 'graph', 'review', 'settings'],
          description: 'Optional initial tab to display.',
        },
        file: {
          type: 'string',
          description: 'Optional vault-relative file path to open in the editor.',
        },
        query: {
          type: 'string',
          description: 'Optional search query to pre-fill.',
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: { resourceUri: APP_URI },
      'com.google.antigravity/ui': {
        entrypoints: [{ type: 'global', title: 'Memory Vault' }],
      },
    },
  },

  {
    name: 'vault_propose',
    title: 'Vault Propose',
    description:
      'Submit a staged change proposal (patch/append/replace) for 00-Core/ or 00-Agents/ rules into the Memory Vault review inbox for user approval.',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Vault-relative or absolute path (e.g. 00-Core/protocol.md).' },
        mode: { type: 'string', enum: ['patch', 'append', 'replace'], description: 'Change mode (default: patch).' },
        title: { type: 'string', description: 'Concise proposal title.' },
        rationale: { type: 'string', description: 'Why this rule/memory change is needed.' },
        find: { type: 'string', description: 'Exact existing snippet to replace (required for patch).' },
        replace: { type: 'string', description: 'Replacement snippet (for patch).' },
        content: { type: 'string', description: 'Content to append or replace (for append/replace).' },
        sourceRef: { type: 'string', description: 'Optional evidence reference (e.g. daily log path).' },
        agent: { type: 'string', description: 'Proposing agent name (default: agy).' },
      },
      required: ['file', 'title', 'rationale'],
    },
  },
  // ---- Legacy 7 Agent MCP Tools (exact names & contract preserved) ----
  {
    name: 'vault_log',
    title: 'Vault Log',
    description:
      'Append a structured daily log entry into 01-Daily/agy/YYYY-MM/YYYY-MM-DD.md with atomic file locking.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project keyword (e.g. MScGAH, COMP5541, workflow, env, general).' },
        title: { type: 'string', description: 'Self-contained topic heading without leading timestamp.' },
        body: { type: 'string', description: 'Markdown body text for the entry.' },
        date: { type: 'string', description: 'Optional YYYY-MM-DD override (defaults to today).' },
        time: { type: 'string', description: 'Optional HH:MM override (defaults to now).' },
        dry_run: { type: 'boolean', description: 'If true, validate without writing to disk.' },
      },
      required: ['project', 'title', 'body'],
    },
  },
  {
    name: 'vault_search',
    title: 'Vault Search',
    description:
      'Stage-1 two-step search across Memory Vault daily logs and/or 99-Legacy. Returns 1-line summaries only.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Space-separated search keywords.' },
        project: { type: 'string', description: 'Optional project tag filter.' },
        agent: { type: 'string', enum: ['all', 'workbuddy', 'agy', 'legacy'], description: 'Filter by agent source (default: all).' },
        scope: { type: 'string', enum: ['daily', 'legacy', 'all'], description: 'Search scope (default: all).' },
        days: { type: 'integer', description: 'Optional recent-days window.' },
        limit: { type: 'integer', description: 'Maximum lines to return (default: 20).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'vault_read',
    title: 'Vault Read',
    description:
      'Stage-2 single-section reader. Fetches only the matched heading section (capped at 3000 chars by default).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute or vault-relative path to the Markdown file.' },
        section: { type: 'string', description: 'Exact or unique substring of the section heading.' },
        limit: { type: 'integer', description: 'Max characters to return (default: 3000).' },
      },
      required: ['file', 'section'],
    },
  },
  {
    name: 'vault_status',
    title: 'Vault Status',
    description: 'Check Memory Vault status, file counts, and active root path.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'vault_append',
    title: 'Vault Append',
    description:
      'Append Markdown content to a writable file inside Memory Vault (blocks 99-Legacy and 01-Daily/workbuddy).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute or vault-relative path inside Memory Vault.' },
        content: { type: 'string', description: 'Markdown text to append.' },
        expect_sha256: { type: 'string', description: 'Optional expected SHA-256 hex digest for optimistic locking.' },
      },
      required: ['file', 'content'],
    },
  },
  {
    name: 'vault_patch',
    title: 'Vault Patch',
    description:
      'Exact snippet replacement in a writable Memory Vault file (blocks 99-Legacy and 01-Daily/workbuddy).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute or vault-relative path inside Memory Vault.' },
        find: { type: 'string', description: 'Exact existing text to replace.' },
        replace: { type: 'string', description: 'Replacement text.' },
        expect_sha256: { type: 'string', description: 'Optional expected SHA-256 hex digest.' },
        all: { type: 'boolean', description: 'Replace all occurrences instead of requiring a unique match.' },
      },
      required: ['file', 'find', 'replace'],
    },
  },
  {
    name: 'vault_replace',
    title: 'Vault Replace',
    description:
      'Whole-file replacement in a writable Memory Vault file (requires expect_sha256 when overwriting existing files; blocks 99-Legacy and 01-Daily/workbuddy).',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: 'Absolute or vault-relative path inside Memory Vault.' },
        content: { type: 'string', description: 'Full replacement content.' },
        expect_sha256: { type: 'string', description: 'Optional expected SHA-256 hex digest.' },
      },
      required: ['file', 'content'],
    },
  },

  // ---- App-only UI Tools (hidden from Model) ----
  ...([
    {
      name: 'ui_list_tree',
      description: 'App-only: list Vault directory tree.',
      inputSchema: {
        type: 'object',
        properties: { includeTools: { type: 'boolean' } },
      },
    },
    {
      name: 'ui_read_file',
      description: 'App-only: read a Markdown file with sha256, outline, frontmatter, and draft.',
      inputSchema: {
        type: 'object',
        properties: { relPath: { type: 'string' } },
        required: ['relPath'],
      },
    },
    {
      name: 'ui_save_file',
      description: 'App-only: save file through vault_io.py replace with expect_sha256.',
      inputSchema: {
        type: 'object',
        properties: {
          relPath: { type: 'string' },
          content: { type: 'string' },
          expectSha256: { type: 'string' },
          unlockReadOnly: { type: 'boolean' },
          forceOverwrite: { type: 'boolean' },
        },
        required: ['relPath', 'content'],
      },
    },
    {
      name: 'ui_create_entry',
      description: 'App-only: create a new markdown file or directory inside Vault.',
      inputSchema: {
        type: 'object',
        properties: {
          parentRelDir: { type: 'string' },
          name: { type: 'string' },
          kind: { type: 'string', enum: ['file', 'dir'] },
          initialContent: { type: 'string' },
          unlockReadOnly: { type: 'boolean' },
        },
        required: ['name'],
      },
    },
    {
      name: 'ui_rename_entry',
      description: 'App-only: rename a file or directory inside Vault.',
      inputSchema: {
        type: 'object',
        properties: {
          relPath: { type: 'string' },
          newName: { type: 'string' },
          unlockReadOnly: { type: 'boolean' },
        },
        required: ['relPath', 'newName'],
      },
    },
    {
      name: 'ui_trash_entry',
      description: 'App-only: move a file or directory to macOS Trash via /usr/bin/trash.',
      inputSchema: {
        type: 'object',
        properties: {
          relPath: { type: 'string' },
          unlockReadOnly: { type: 'boolean' },
        },
        required: ['relPath'],
      },
    },
    {
      name: 'ui_resolve_wikilink',
      description: 'App-only: resolve an Obsidian wikilink target to a vault relative path.',
      inputSchema: {
        type: 'object',
        properties: { target: { type: 'string' } },
        required: ['target'],
      },
    },
    {
      name: 'ui_save_draft',
      description: 'App-only: persist unsaved editor draft in PLUGIN_DATA.',
      inputSchema: {
        type: 'object',
        properties: {
          relPath: { type: 'string' },
          content: { type: 'string' },
          baseSha256: { type: 'string' },
        },
        required: ['relPath', 'content'],
      },
    },
    {
      name: 'ui_discard_draft',
      description: 'App-only: discard saved editor draft.',
      inputSchema: {
        type: 'object',
        properties: { relPath: { type: 'string' } },
        required: ['relPath'],
      },
    },
    {
      name: 'ui_search',
      description: 'App-only: structured full-vault search.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          scope: { type: 'string', enum: ['all', 'daily', 'core_reviews', 'legacy'] },
          agent: { type: 'string' },
          project: { type: 'string' },
          days: { type: 'integer' },
          limit: { type: 'integer' },
        },
      },
    },
    {
      name: 'ui_daily_timeline',
      description: 'App-only: aggregated multi-agent daily timeline.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string' },
          project: { type: 'string' },
          days: { type: 'integer' },
          limit: { type: 'integer' },
        },
      },
    },
    {
      name: 'ui_quick_log',
      description: 'App-only: write or dry-run a daily log entry via vault_io.py log.',
      inputSchema: {
        type: 'object',
        properties: {
          agent: { type: 'string', enum: ['agy', 'workbuddy', 'codebuddy'] },
          project: { type: 'string' },
          title: { type: 'string' },
          body: { type: 'string' },
          date: { type: 'string' },
          time: { type: 'string' },
          dryRun: { type: 'boolean' },
        },
        required: ['project', 'title', 'body'],
      },
    },
    {
      name: 'ui_get_hooks_state',
      description: 'App-only: load hooks_config.json, hooks.json, and L0 file stats.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'ui_save_hooks_config',
      description: 'App-only: validate and save hooks_config.json.',
      inputSchema: {
        type: 'object',
        properties: { config: { type: 'object' } },
        required: ['config'],
      },
    },
    {
      name: 'ui_preview_session_start',
      description: 'App-only: dry-run session_start.py and return injected message preview.',
      inputSchema: {
        type: 'object',
        properties: {
          overrideConfig: { type: 'object' },
          cwd: { type: 'string' },
          workspacePaths: { type: 'array', items: { type: 'string' } },
        },
      },
    },
    {
      name: 'ui_list_proposals',
      description: 'App-only: list staged agent proposals.',
      inputSchema: {
        type: 'object',
        properties: { status: { type: 'string' } },
      },
    },
    {
      name: 'ui_create_proposal',
      description: 'App-only: create a staged proposal from the UI (e.g. promoting an audit candidate).',
      inputSchema: {
        type: 'object',
        properties: {
          file: { type: 'string' },
          mode: { type: 'string' },
          title: { type: 'string' },
          rationale: { type: 'string' },
          find: { type: 'string' },
          replace: { type: 'string' },
          content: { type: 'string' },
          sourceRef: { type: 'string' },
          agent: { type: 'string' },
        },
        required: ['file', 'title', 'rationale'],
      },
    },
    {
      name: 'ui_approve_proposal',
      description: 'App-only: approve and apply a pending proposal via vault_io.py.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    {
      name: 'ui_reject_proposal',
      description: 'App-only: reject a pending proposal.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' }, reason: { type: 'string' } },
        required: ['id'],
      },
    },
    {
      name: 'ui_delete_proposal',
      description: 'App-only: delete a resolved proposal record.',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'string' } },
        required: ['id'],
      },
    },
    {
      name: 'ui_get_audit_inbox',
      description: 'App-only: read audit.py ledger candidates and recent friction evidence.',
      inputSchema: {
        type: 'object',
        properties: { days: { type: 'integer' } },
      },
    },
    {
      name: 'ui_dispose_candidate',
      description: 'App-only: record candidate disposition via audit.py disposition.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          state: { type: 'string', enum: ['closed', 'deferred', 'promoted'] },
          week: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['key', 'state'],
      },
    },
    {
      name: 'ui_test_pre_tool_guard',
      description: 'App-only: dry-run pre_tool_guard.py against a simulated tool call.',
      inputSchema: {
        type: 'object',
        properties: {
          toolName: { type: 'string' },
          commandLine: { type: 'string' },
          filePath: { type: 'string' },
          overrideConfig: { type: 'object' },
        },
        required: ['toolName'],
      },
    },
    {
      name: 'ui_get_guard_audit',
      description: 'App-only: fetch pre_tool_guard audit log entries.',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          decision: { type: 'string' },
        },
      },
    },
    {
      name: 'ui_clear_guard_audit',
      description: 'App-only: clear pre_tool_guard audit log.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'ui_save_hooks_json',
      description: 'App-only: validate, backup, and save hooks.json.',
      inputSchema: {
        type: 'object',
        properties: { rawText: { type: 'string' } },
        required: ['rawText'],
      },
    },
    {
      name: 'ui_restore_hooks_json',
      description: 'App-only: restore hooks.json from backup.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'ui_get_sync_state',
      description: 'App-only: get monotonic revision counters for vault, hooks, and inbox plus active file sha256.',
      inputSchema: {
        type: 'object',
        properties: { activeFileRelPath: { type: 'string' } },
      },
    },
    {
      name: 'ui_get_memory_graph',
      description: 'App-only: build interactive Memory Tree and keyword graph with git mutation history.',
      inputSchema: {
        type: 'object',
        properties: {
          includeLegacy: { type: 'boolean' },
          maxCommits: { type: 'number' },
        },
      },
    },
    {
      name: 'ui_get_node_diff',
      description: 'App-only: get structured git diff or preview for a vault note node.',
      inputSchema: {
        type: 'object',
        properties: {
          relPath: { type: 'string' },
          commitHash: { type: 'string' },
        },
        required: ['relPath'],
      },
    },
    {
      name: 'ui_get_vault_config',
      description: 'App-only: get active vault path, onboarding status, and suggested defaults.',
      inputSchema: { type: 'object', properties: {} },
    },
    {
      name: 'ui_init_vault',
      description: 'App-only: scaffold a brand-new Memory Vault at targetPath and activate it.',
      inputSchema: {
        type: 'object',
        properties: {
          targetPath: { type: 'string' },
          vaultName: { type: 'string' },
          agents: { type: 'array', items: { type: 'string' } },
          userName: { type: 'string' },
          userRole: { type: 'string' },
          initGit: { type: 'boolean' },
        },
      },
    },
    {
      name: 'ui_link_vault',
      description: 'App-only: link an existing Markdown/Obsidian directory as Memory Vault.',
      inputSchema: {
        type: 'object',
        properties: {
          targetPath: { type: 'string' },
          vaultName: { type: 'string' },
          agents: { type: 'array', items: { type: 'string' } },
          addMissingDirs: { type: 'boolean' },
        },
        required: ['targetPath'],
      },
    },
  ].map((t) => ({
    ...t,
    title: t.name,
    _meta: { ui: { visibility: ['app'] } },
  }))),
];

function okJson(structured, textSummary) {
  return {
    content: [{ type: 'text', text: textSummary || JSON.stringify(structured) }],
    structuredContent: structured,
  };
}

function legacyResult(res) {
  return {
    content: [{ type: 'text', text: res.out }],
    isError: res.rc !== 0,
  };
}

const server = new Server(
  { name: 'chester-workflow-vault', version: '3.0.0' },
  { capabilities: { tools: {}, resources: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: 'Memory Vault UI',
      description: 'Interactive Memory Vault editor, timeline, and Hooks manager',
      mimeType: APP_MIME,
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  if (request.params.uri !== APP_URI) {
    throw new Error(`Unknown resource: ${request.params.uri}`);
  }
  const htmlPath = resolveAppHtmlPath();
  if (!existsSync(htmlPath)) {
    throw new Error(`UI bundle missing at ${htmlPath}. Run npm run build:ui first.`);
  }
  return {
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME,
        text: readFileSync(htmlPath, 'utf8'),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments || {};

  try {
    // ---- Model tools ----
    if (name === 'open_memory_vault') {
      const vaultConfig = getVaultConfig();
      const status = await vaultService.agentVaultStatus();
      const props = proposalsService.listProposals({ status: 'pending' });
      let readyCandidatesCount = 0;
      try {
        const audit = await proposalsService.getAuditInbox({ days: 7 });
        readyCandidatesCount = audit.readyCount;
      } catch {
        readyCandidatesCount = 0;
      }
      let initialTab = args.tab || 'vault';
      if (initialTab === 'inbox' || initialTab === 'timeline') initialTab = 'review';
      if (initialTab === 'hooks') initialTab = 'settings';

      const payload = {
        initialTab,
        initialFile: args.file || '',
        initialQuery: args.query || '',
        needsOnboarding: vaultConfig.needsOnboarding,
        vaultConfig,
        vaultStatus: status.out,
        draftCount: vaultService.listDraftRelPaths().size,
        pendingProposalsCount: props.pendingCount,
        readyCandidatesCount,
      };
      return okJson(payload, `Memory Vault opened (tab=${payload.initialTab}).`);
    }
    if (name === 'vault_propose') {
      const prop = proposalsService.createProposal(args);
      watchService.bump('inbox');
      return okJson(prop, `OK proposed ${prop.id} -> ${prop.relPath} (${prop.mode})`);
    }
    if (name === 'vault_log') {
      const res = await vaultService.agentVaultLog(args);
      if (res.rc === 0) { watchService.bump('vault'); watchService.bump('inbox'); }
      return legacyResult(res);
    }
    if (name === 'vault_search') return legacyResult(await vaultService.agentVaultSearch(args));
    if (name === 'vault_read') return legacyResult(await vaultService.agentVaultRead(args));
    if (name === 'vault_status') return legacyResult(await vaultService.agentVaultStatus());
    if (name === 'vault_append') {
      const res = await vaultService.agentVaultAppend(args);
      if (res.rc === 0) watchService.bump('vault');
      return legacyResult(res);
    }
    if (name === 'vault_patch') {
      const res = await vaultService.agentVaultPatch(args);
      if (res.rc === 0) watchService.bump('vault');
      return legacyResult(res);
    }
    if (name === 'vault_replace') {
      const res = await vaultService.agentVaultReplace(args);
      if (res.rc === 0) watchService.bump('vault');
      return legacyResult(res);
    }

    // ---- App-only tools ----
    if (name === 'ui_list_tree') {
      if (!getVaultRoot()) {
        return okJson({ tree: [], l0Paths: [], draftCount: 0, needsOnboarding: true });
      }
      const l0Paths = hooksService.getL0FilePaths();
      const tree = vaultService.listTree({ includeTools: Boolean(args.includeTools), l0Paths });
      return okJson({ tree, l0Paths, draftCount: vaultService.listDraftRelPaths().size, needsOnboarding: false });
    }
    if (name === 'ui_read_file') {
      const data = vaultService.readFileForUi(args.relPath);
      return okJson(data, `Read ${data.relPath}`);
    }
    if (name === 'ui_save_file') {
      const data = await vaultService.saveFileForUi(args);
      if (data.ok) watchService.bump('vault');
      return okJson(data, data.message || (data.ok ? 'Saved' : 'Failed'));
    }
    if (name === 'ui_create_entry') {
      const data = await vaultService.createEntry(args);
      watchService.bump('vault');
      return okJson(data, `Created ${data.relPath}`);
    }
    if (name === 'ui_rename_entry') {
      const data = vaultService.renameEntry(args);
      watchService.bump('vault');
      return okJson(data, `Renamed to ${data.newRelPath}`);
    }
    if (name === 'ui_trash_entry') {
      const data = await vaultService.trashEntry(args);
      watchService.bump('vault');
      return okJson(data, `Moved ${data.trashed} to Trash`);
    }
    if (name === 'ui_resolve_wikilink') {
      return okJson(vaultService.resolveWikilink(args.target));
    }
    if (name === 'ui_save_draft') {
      return okJson(vaultService.saveDraft(args), 'Draft saved');
    }
    if (name === 'ui_discard_draft') {
      return okJson(vaultService.discardDraft(args.relPath), 'Draft discarded');
    }
    if (name === 'ui_search') {
      return okJson(searchVault(args));
    }
    if (name === 'ui_daily_timeline') {
      return okJson(getDailyTimeline(args));
    }
    if (name === 'ui_quick_log') {
      return okJson(await quickLogDaily(args));
    }
    if (name === 'ui_get_hooks_state') {
      return okJson(hooksService.getHooksState());
    }
    if (name === 'ui_save_hooks_config') {
      const res = await hooksService.saveHooksConfig(args.config);
      watchService.bump('hooks');
      watchService.bump('vault');
      return okJson(res, 'Hooks config saved');
    }
    if (name === 'ui_preview_session_start') {
      return okJson(
        await hooksService.previewSessionStart(args.overrideConfig || null, {
          cwd: args.cwd || '',
          workspacePaths: Array.isArray(args.workspacePaths) ? args.workspacePaths : [],
        })
      );
    }
    if (name === 'ui_list_proposals') {
      return okJson(proposalsService.listProposals(args));
    }
    if (name === 'ui_create_proposal') {
      const res = proposalsService.createProposal(args);
      watchService.bump('inbox');
      return okJson(res, 'Proposal created');
    }
    if (name === 'ui_approve_proposal') {
      const res = await proposalsService.approveProposal(args);
      watchService.bump('inbox');
      watchService.bump('vault');
      return okJson(res, 'Proposal approved');
    }
    if (name === 'ui_reject_proposal') {
      const res = proposalsService.rejectProposal(args);
      watchService.bump('inbox');
      return okJson(res, 'Proposal rejected');
    }
    if (name === 'ui_delete_proposal') {
      const res = proposalsService.deleteProposal(args);
      watchService.bump('inbox');
      return okJson(res, 'Proposal deleted');
    }
    if (name === 'ui_get_audit_inbox') {
      return okJson(await proposalsService.getAuditInbox(args));
    }
    if (name === 'ui_dispose_candidate') {
      const res = await proposalsService.disposeCandidate(args);
      watchService.bump('inbox');
      return okJson(res, 'Candidate disposed');
    }
    if (name === 'ui_test_pre_tool_guard') {
      return okJson(await hooksService.testPreToolGuard(args));
    }
    if (name === 'ui_get_guard_audit') {
      return okJson(hooksService.getGuardAudit(args));
    }
    if (name === 'ui_clear_guard_audit') {
      return okJson(hooksService.clearGuardAudit());
    }
    if (name === 'ui_save_hooks_json') {
      const res = await hooksService.saveHooksJson(args.rawText);
      watchService.bump('hooks');
      return okJson(res, 'hooks.json saved');
    }
    if (name === 'ui_restore_hooks_json') {
      const res = hooksService.restoreHooksJson();
      watchService.bump('hooks');
      return okJson(res, 'hooks.json restored');
    }
    if (name === 'ui_get_sync_state') {
      return okJson(watchService.getSyncState({ activeFileRelPath: args.activeFileRelPath || '' }));
    }
    if (name === 'ui_get_memory_graph') {
      const l0Paths = hooksService.getL0FilePaths();
      const proposals = proposalsService.listProposals({ status: 'pending' }).items;
      const graph = await buildMemoryGraph({
        l0Paths,
        proposals,
        includeLegacy: Boolean(args.includeLegacy),
        maxCommits: Number(args.maxCommits) || 16,
      });
      return okJson(graph, `Memory graph built (${graph.stats.totalFiles} files, ${graph.stats.keywords} keywords).`);
    }
    if (name === 'ui_get_node_diff') {
      const diff = await getNodeDiff({
        relPath: args.relPath,
        commitHash: args.commitHash || '',
      });
      return okJson(diff, `Diff loaded for ${diff.relPath}`);
    }
    if (name === 'ui_get_vault_config') {
      return okJson(getVaultConfig());
    }
    if (name === 'ui_init_vault') {
      const cfg = await scaffoldNewVault(args);
      watchService.rebindVaultRoot(cfg.vaultPath);
      return okJson(cfg, `Vault initialized at ${cfg.vaultPath}`);
    }
    if (name === 'ui_link_vault') {
      const cfg = linkExistingVault(args);
      watchService.rebindVaultRoot(cfg.vaultPath);
      return okJson(cfg, `Vault linked to ${cfg.vaultPath}`);
    }

    return {
      content: [{ type: 'text', text: `Unknown tool: ${name}` }],
      isError: true,
    };
  } catch (err) {
    return {
      content: [{ type: 'text', text: `FAIL ${err.message}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
