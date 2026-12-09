import { ICONS } from './icons.js';
import { infoTipHtml } from './tooltip.js';

export interface HooksPanelCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onConfigSaved: () => void;
  openFile?: (relPath: string) => void;
  openOnboarding?: () => void;
  getIncludeTools?: () => boolean;
  setIncludeTools?: (next: boolean) => void;
  toast: (msg: string) => void;
}

interface L0FileEntry {
  path: string;
  enabled: boolean;
  exists?: boolean;
  chars?: number;
  estTokens?: number;
  error?: string;
}

interface CustomCmdRule {
  id: string;
  label: string;
  pattern: string;
  reason: string;
  enabled: boolean;
}

interface CustomPathRule {
  id: string;
  label: string;
  path: string;
  reason: string;
  enabled: boolean;
}

interface ConditionalRule {
  id: string;
  label: string;
  enabled: boolean;
  matchMode: 'prefix' | 'regex';
  workspacePattern: string;
  files: string[];
}

interface HooksConfig {
  version: number;
  sessionStart: {
    enabled: boolean;
    tokenBudget: number;
    files: L0FileEntry[];
    conditionalRules: ConditionalRule[];
    includeMcpNote: boolean;
    mcpNote: string;
  };
  preToolGuard: {
    enabled: boolean;
    blockVaultDirectWrite: boolean;
    blockRm: boolean;
    logAudit: boolean;
    extraDeniedCmdPatterns: CustomCmdRule[];
    extraProtectedPaths: CustomPathRule[];
  };
}

interface AuditEntry {
  ts: string;
  tool: string;
  target: string;
  decision: string;
  ruleId: string;
  reason: string;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createHooksPanelController(container: HTMLElement, cb: HooksPanelCallbacks) {
  let subTab: 'session' | 'guard' = 'session';
  let advOpen = false;
  let config: HooksConfig | null = null;
  let hooksJsonText = '';
  let hasBackup = false;
  let isDirty = false;
  let simCwd = '';
  let previewData: {
    enabled: boolean;
    tokenBudget: number;
    budgetPct: number;
    budgetStatus: 'ok' | 'warn' | 'over';
    systemMessage: string;
    totalChars: number;
    totalEstTokens: number;
    missing: string[];
    conditionalResults?: Array<{
      id: string;
      label: string;
      matchMode: string;
      workspacePattern: string;
      matched: boolean;
      matchedBy: string;
      injectedCount: number;
    }>;
    topSections?: Array<{ path: string; heading: string; chars: number; estTokens: number }>;
  } | null = null;

  let testTool = 'run_command';
  let testInput = 'rm -rf /tmp/demo';
  let testResult: { decision: string; reason: string; ruleId: string } | null = null;

  let auditFilter = 'all';
  let auditItems: AuditEntry[] = [];
  let vaultInfo: { vaultPath?: string; vaultName?: string; isGitRepo?: boolean } = {};

  async function loadState() {
    const [res, vCfg] = await Promise.all([
      cb.callTool('ui_get_hooks_state', {}),
      cb.callTool('ui_get_vault_config', {}),
    ]);
    vaultInfo = vCfg as typeof vaultInfo;
    config = res.config as HooksConfig;
    hooksJsonText = String(res.hooksJsonText || '{}');
    hasBackup = Boolean(res.hasBackup);
    isDirty = false;
    await loadAudit();
    render();
  }

  async function loadAudit() {
    const res = await cb.callTool('ui_get_guard_audit', { limit: 200, decision: auditFilter });
    auditItems = (res.items as AuditEntry[]) || [];
  }

  async function saveConfig() {
    if (!config) return;
    try {
      const res = await cb.callTool('ui_save_hooks_config', { config });
      config = res.config as HooksConfig;
      isDirty = false;
      cb.toast('Settings saved and active');
      cb.onConfigSaved();
      render();
    } catch (err) {
      cb.toast(`Failed to save: ${(err as Error).message}`);
    }
  }

  async function runPreview() {
    if (!config) return;
    const res = await cb.callTool('ui_preview_session_start', {
      overrideConfig: config,
      cwd: simCwd.trim(),
    });
    previewData = res as unknown as typeof previewData;
    render();
  }

  async function runGuardTest() {
    if (!config) return;
    const args: Record<string, unknown> = {
      toolName: testTool,
      overrideConfig: config,
    };
    if (testTool === 'run_command') args.commandLine = testInput;
    else args.filePath = testInput;
    const res = await cb.callTool('ui_test_pre_tool_guard', args);
    testResult = res as unknown as typeof testResult;
    render();
  }

  function renderSessionTab(): string {
    if (!config) return '<div class="mv-empty">Loading...</div>';
    const ss = config.sessionStart;
    const totalChars = ss.files.reduce((acc, f) => acc + (f.enabled && f.exists ? f.chars || 0 : 0), 0);
    const totalTokens = ss.files.reduce((acc, f) => acc + (f.enabled && f.exists ? f.estTokens || 0 : 0), 0);
    const budget = ss.tokenBudget || 3000;
    const pct = Math.min(100, Math.round((totalTokens / budget) * 100));
    const status = totalTokens > budget ? 'over' : totalTokens >= budget * 0.8 ? 'warn' : 'ok';

    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <label style="display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;">
            <input type="checkbox" id="hk-ss-enabled" ${ss.enabled ? 'checked' : ''} />
            Auto-load startup notes for new chats
          </label>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            ${isDirty ? '<span class="mv-pill warn">Unsaved</span>' : ''}
            <span class="mv-pill ${status === 'over' ? 'draft' : status === 'warn' ? 'warn' : 'ok'}">${totalChars} chars · ~${totalTokens} / ${budget} size</span>
            ${infoTipHtml('tip-ss-l0', 'About Startup Notes (L0)', 'These Markdown notes are automatically injected into the AI assistant context at the start of every new session (up to your token budget).')}
            <button class="mv-btn primary" id="hk-ss-save">Save Settings</button>
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
          <span style="font-size:12.5px;color:var(--fg-2);white-space:nowrap;">Startup size limit:</span>
          <input class="mv-input" id="hk-ss-budget" type="number" min="200" step="100" value="${budget}" style="width:96px;" />
          <div class="mv-progress-bar" style="flex:1;">
            <div class="mv-progress-fill ${status}" style="width:${pct}%;"></div>
          </div>
          <span style="font-size:12px;color:var(--fg-2);">${pct}%</span>
        </div>

        <div class="mv-table-wrap" tabindex="0" role="region" aria-label="Startup notes table">
        <table class="mv-table">
          <thead>
            <tr>
              <th style="width:48px;">On</th>
              <th>Note Path</th>
              <th style="width:140px;">Status / Size</th>
              <th style="width:140px;">Actions</th>
            </tr>
          </thead>
          <tbody>
            ${ss.files
              .map(
                (f, idx) => `
              <tr>
                <td><input type="checkbox" data-ss-toggle="${idx}" ${f.enabled ? 'checked' : ''} /></td>
                <td style="font-family:var(--mono);">${esc(f.path)}</td>
                <td>
                  ${
                    f.exists === false
                      ? '<span class="mv-pill draft">Missing</span>'
                      : `<span class="mv-pill ok">${f.chars ?? '-'} chars · ~${f.estTokens ?? '-'}</span>`
                  }
                </td>
                <td>
                  <button class="mv-btn sm" data-ss-up="${idx}" ${idx === 0 ? 'disabled' : ''}>↑</button>
                  <button class="mv-btn sm" data-ss-down="${idx}" ${idx === ss.files.length - 1 ? 'disabled' : ''}>↓</button>
                  <button class="mv-btn sm danger" data-ss-del="${idx}">Remove</button>
                </td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
        </div>

        <div style="display:flex;gap:8px;margin-top:10px;">
          <input class="mv-input" id="hk-ss-add-path" placeholder="Add note path, e.g. 00-Agents/agy/video-workflow-env.md" style="flex:1;" />
          <button class="mv-btn" id="hk-ss-add-btn">+ Add Note</button>
        </div>

        <div style="margin-top:16px;">
          <div class="mv-card-head" style="margin-bottom:6px;">
            <span style="display:inline-flex;align-items:center;gap:6px;">
              <strong>Folder-specific notes</strong>
              ${infoTipHtml('tip-ss-cond', 'About Folder-specific Rules', 'Injects extra notes only when your active workspace path matches a prefix or regex pattern, keeping startup context lean.')}
            </span>
            <button class="mv-btn sm" id="hk-cond-add">+ Add Rule</button>
          </div>
          <div class="mv-list">
            ${
              (ss.conditionalRules || []).length === 0
                ? '<div style="color:var(--fg-3);font-size:12.5px;">No folder-specific rules yet. Add one to load extra notes for a specific project folder.</div>'
                : (ss.conditionalRules || [])
                    .map(
                      (r, idx) => `
                  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                    <input type="checkbox" data-cond-on="${idx}" ${r.enabled ? 'checked' : ''} />
                    <input class="mv-input" data-cond-label="${idx}" value="${esc(r.label)}" placeholder="Rule name" style="width:120px;" />
                    <select class="mv-select" data-cond-mode="${idx}" style="width:86px;">
                      <option value="prefix" ${r.matchMode === 'prefix' ? 'selected' : ''}>prefix</option>
                      <option value="regex" ${r.matchMode === 'regex' ? 'selected' : ''}>regex</option>
                    </select>
                    <input class="mv-input" data-cond-pat="${idx}" value="${esc(r.workspacePattern)}" placeholder="Folder path prefix or pattern" style="flex:1;min-width:160px;font-family:var(--mono);" />
                    <input class="mv-input" data-cond-files="${idx}" value="${esc((r.files || []).join(', '))}" placeholder="Note paths (comma-separated)" style="flex:1;min-width:180px;font-family:var(--mono);" />
                    <button class="mv-btn sm danger" data-cond-del="${idx}">Remove</button>
                  </div>
                `
                    )
                    .join('')
            }
          </div>
        </div>

        <div style="margin-top:14px;">
          <label style="display:flex;align-items:center;gap:8px;margin-bottom:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ss-mcpnote-on" ${ss.includeMcpNote ? 'checked' : ''} />
            <strong>Include assistant helper note</strong>
          </label>
          <textarea class="mv-textarea" id="hk-ss-mcpnote" rows="4" style="width:100%;font-family:var(--mono);font-size:12px;">${esc(ss.mcpNote)}</textarea>
        </div>

        <div style="display:flex;gap:8px;margin-top:14px;align-items:center;">
          <input class="mv-input" id="hk-ss-sim-cwd" value="${esc(simCwd)}" placeholder="Optional folder path to test (e.g. ~/Projects/my-app)" style="flex:1;font-family:var(--mono);" />
          <button class="mv-btn primary" id="hk-ss-preview">Preview Startup</button>
        </div>
      </div>

      ${
        previewData
          ? `
        <div class="mv-card">
          <div class="mv-card-head">
            <strong>Startup Preview</strong>
            <span class="mv-pill ${previewData.budgetStatus === 'over' ? 'draft' : previewData.budgetStatus === 'warn' ? 'warn' : 'l0'}">Total ${previewData.totalChars} chars · ~${previewData.totalEstTokens} / ${previewData.tokenBudget} (${previewData.budgetPct}%)</span>
          </div>
          ${
            previewData.conditionalResults && previewData.conditionalResults.length > 0
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">${previewData.conditionalResults
                  .map(
                    (cr) =>
                      `<span class="mv-pill ${cr.matched ? 'ok' : ''}">${esc(cr.label)}: ${cr.matched ? `Matched (${esc(cr.matchedBy)}) +${cr.injectedCount} notes` : 'Not matched'}</span>`
                  )
                  .join('')}</div>`
              : ''
          }
          ${
            previewData.topSections && previewData.topSections.length > 0
              ? `
            <details style="margin-bottom:10px;">
              <summary style="cursor:pointer;font-weight:600;margin-bottom:6px;">Largest Sections (Top ${previewData.topSections.length})</summary>
              <div class="mv-table-wrap" tabindex="0" role="region" aria-label="Top sections table">
              <table class="mv-table">
                <thead><tr><th>Note</th><th>Section</th><th>Chars</th><th>Est. Size</th><th></th></tr></thead>
                <tbody>
                  ${previewData.topSections
                    .map(
                      (s) => `
                    <tr>
                      <td style="font-family:var(--mono);font-size:12px;">${esc(s.path)}</td>
                      <td>${esc(s.heading)}</td>
                      <td>${s.chars}</td>
                      <td>~${s.estTokens}</td>
                      <td><button class="mv-btn sm" data-topsec-open="${esc(s.path)}">Open Note</button></td>
                    </tr>
                  `
                    )
                    .join('')}
                </tbody>
              </table>
              </div>
            </details>
          `
              : ''
          }
          <div class="mv-code-box">${esc(previewData.systemMessage || '(Disabled or empty)')}</div>
        </div>
      `
          : ''
      }
    `;
  }

  function renderGuardTab(): string {
    if (!config) return '<div class="mv-empty">Loading...</div>';
    const ptg = config.preToolGuard;

    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <label style="display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-enabled" ${ptg.enabled ? 'checked' : ''} />
            Enable Safety Guard
            ${infoTipHtml('tip-ptg-main', 'About Safety Guard', 'Intercepts dangerous tool calls (PreToolUse hook) before execution—blocking permanent rm deletions and direct file edits that bypass Memory Vault locks.')}
          </label>
          <div style="display:flex;gap:8px;align-items:center;">
            ${isDirty ? '<span class="mv-pill warn">Unsaved</span>' : ''}
            <button class="mv-btn primary" id="hk-ptg-save">Save Guard</button>
          </div>
        </div>

        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px;">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-vault" ${ptg.blockVaultDirectWrite ? 'checked' : ''} />
            Protect notes from direct overwrites
            ${infoTipHtml('tip-ptg-vault', 'Direct Write Protection', 'Forces AI assistants to edit vault notes through vault_log / vault_patch / vault_propose MCP tools instead of raw write_file, preserving file locks and SHA checks.')}
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-rm" ${ptg.blockRm ? 'checked' : ''} />
            Block rm / permanent delete
            ${infoTipHtml('tip-ptg-rm', 'Trash-Only Deletion', 'Denies rm / rm -rf / shutil.rmtree commands so AI agents move files to Trash instead of permanently deleting data.')}
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-audit" ${ptg.logAudit ? 'checked' : ''} />
            Keep a log of blocked actions
          </label>
        </div>

        <div style="margin-top:12px;">
          <strong>Blocked Command Patterns</strong>
          <div class="mv-list" style="margin-top:6px;">
            ${ptg.extraDeniedCmdPatterns
              .map(
                (r, i) => `
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="checkbox" data-cmd-on="${i}" ${r.enabled ? 'checked' : ''} />
                <input class="mv-input" data-cmd-label="${i}" value="${esc(r.label)}" placeholder="Label" style="width:130px;" />
                <input class="mv-input" data-cmd-pat="${i}" value="${esc(r.pattern)}" placeholder="Pattern" style="flex:1;font-family:var(--mono);" />
                <input class="mv-input" data-cmd-reason="${i}" value="${esc(r.reason)}" placeholder="Reason shown when blocked" style="flex:1;" />
                <button class="mv-btn sm danger" data-cmd-del="${i}">Remove</button>
              </div>
            `
              )
              .join('')}
            <button class="mv-btn sm" id="hk-cmd-add" style="align-self:flex-start;">+ Add Command Rule</button>
          </div>
        </div>

        <div style="margin-top:14px;">
          <strong>Protected Folders &amp; Files</strong>
          <div class="mv-list" style="margin-top:6px;">
            ${ptg.extraProtectedPaths
              .map(
                (r, i) => `
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="checkbox" data-path-on="${i}" ${r.enabled ? 'checked' : ''} />
                <input class="mv-input" data-path-label="${i}" value="${esc(r.label)}" placeholder="Label" style="width:130px;" />
                <input class="mv-input" data-path-val="${i}" value="${esc(r.path)}" placeholder="File or folder path" style="flex:1;font-family:var(--mono);" />
                <input class="mv-input" data-path-reason="${i}" value="${esc(r.reason)}" placeholder="Reason shown when blocked" style="flex:1;" />
                <button class="mv-btn sm danger" data-path-del="${i}">Remove</button>
              </div>
            `
              )
              .join('')}
            <button class="mv-btn sm" id="hk-path-add" style="align-self:flex-start;">+ Add Path Rule</button>
          </div>
        </div>
      </div>

      <div class="mv-card">
        <div class="mv-card-head">
          <strong>Test Safety Rules</strong>
          ${
            testResult
              ? `<span class="mv-pill ${testResult.decision === 'deny' ? 'draft' : 'ok'}">Result: ${esc(testResult.decision)}${testResult.ruleId ? ` (${esc(testResult.ruleId)})` : ''}</span>`
              : ''
          }
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <select class="mv-select" id="hk-test-tool">
            <option value="run_command" ${testTool === 'run_command' ? 'selected' : ''}>Run Command</option>
            <option value="write_file" ${testTool === 'write_file' ? 'selected' : ''}>Create File</option>
            <option value="edit_file" ${testTool === 'edit_file' ? 'selected' : ''}>Edit File</option>
          </select>
          <input class="mv-input" id="hk-test-input" value="${esc(testInput)}" placeholder="Enter a command or file path to test" style="flex:1;font-family:var(--mono);" />
          <button class="mv-btn primary" id="hk-test-run">Test</button>
        </div>
        ${testResult?.reason ? `<div style="margin-top:8px;color:var(--fg-danger);font-size:12.5px;">Reason: ${esc(testResult.reason)}</div>` : ''}
      </div>

      <div class="mv-card">
        <div class="mv-card-head">
          <strong>Blocked Actions Log (${auditItems.length})</strong>
          <div style="display:flex;gap:8px;align-items:center;">
            <select class="mv-select" id="hk-audit-filter">
              <option value="all" ${auditFilter === 'all' ? 'selected' : ''}>All</option>
              <option value="deny" ${auditFilter === 'deny' ? 'selected' : ''}>Blocked only</option>
            </select>
            <button class="mv-btn sm" id="hk-audit-refresh">Refresh</button>
            <button class="mv-btn sm danger" id="hk-audit-clear">Clear Log</button>
          </div>
        </div>
        ${
          auditItems.length === 0
            ? '<div class="mv-empty">No blocked actions recorded</div>'
            : `
          <div class="mv-table-wrap" style="max-height:240px;overflow-y:auto;" tabindex="0" role="region" aria-label="Blocked actions log">
            <table class="mv-table">
              <thead><tr><th>Time</th><th>Action</th><th>Rule</th><th>Target</th><th>Reason</th></tr></thead>
              <tbody>
                ${auditItems
                  .map(
                    (it) => `
                  <tr>
                    <td style="white-space:nowrap;font-family:var(--mono);font-size:12px;">${esc(it.ts)}</td>
                    <td style="font-family:var(--mono);">${esc(it.tool)}</td>
                    <td><span class="mv-pill draft">${esc(it.ruleId || it.decision)}</span></td>
                    <td style="font-family:var(--mono);font-size:12px;max-width:220px;word-break:break-all;">${esc(it.target)}</td>
                    <td>${esc(it.reason)}</td>
                  </tr>
                `
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        `
        }
      </div>
    `;
  }

  function renderAdvancedDetails(): string {
    const showTools = Boolean(cb.getIncludeTools?.());
    return `
      <details class="mv-adv-details" id="hk-adv-details" ${advOpen ? 'open' : ''}>
        <summary>Advanced: System folders &amp; raw config JSON</summary>
        <div class="mv-adv-body">
          ${
            cb.setIncludeTools
              ? `<label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-size:13px;">
                  <input type="checkbox" id="hk-show-tools" ${showTools ? 'checked' : ''} />
                  Show system <code>_tools</code> folder in Notes sidebar
                </label>`
              : ''
          }
          <div class="mv-banner warn">
            <span>Direct edit for <code>hooks.json</code>. Changes are validated and backed up automatically before saving.</span>
          </div>
          <div class="mv-card">
            <div class="mv-card-head">
              <strong>hooks.json</strong>
              <div style="display:flex;gap:8px;">
                <button class="mv-btn" id="hk-raw-restore" ${hasBackup ? '' : 'disabled'}>Rollback</button>
                <button class="mv-btn primary" id="hk-raw-save">Validate &amp; Save</button>
              </div>
            </div>
            <textarea class="mv-textarea" id="hk-raw-editor" rows="14" style="width:100%;font-family:var(--mono);font-size:12px;">${esc(hooksJsonText)}</textarea>
          </div>
        </div>
      </details>
    `;
  }

  function openAgentGuideModal(promptText: string) {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>Agent Adaptation Prompt</span>
          <button class="mv-icon-btn" id="ag-x">${ICONS.close}</button>
        </div>
        <div class="mv-modal-body">
          <div style="font-size:12.5px;color:var(--fg-2);">Paste this into any external AI assistant (Claude Code, Cursor, Codex) so it follows your Memory Vault protocol:</div>
          <textarea class="mv-textarea" id="ag-ta" rows="10" readonly style="font-family:var(--mono);font-size:12px;">${esc(promptText)}</textarea>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn primary" id="ag-close">Done</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const ta = backdrop.querySelector('#ag-ta') as HTMLTextAreaElement;
    ta.focus();
    ta.select();
    const close = () => backdrop.remove();
    backdrop.querySelector('#ag-x')?.addEventListener('click', close);
    backdrop.querySelector('#ag-close')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
  }

  function render() {
    container.innerHTML = `
      <div class="mv-scroll-page"><div class="mv-page-inner">
        <div class="mv-card">
          <div class="mv-card-head" style="margin-bottom:6px;">
            <div>
              <span style="display:inline-flex;align-items:center;gap:6px;">
                <strong>Active Vault</strong>
                ${infoTipHtml('tip-vault-cfg', 'About Active Vault', 'Your local Markdown directory storing 00-Core/, 00-Agents/, and 01-Daily/. Use Copy Agent Guide to onboard external AI assistants.')}
              </span>
              <div style="font-family:var(--mono);font-size:12px;color:var(--fg-3);margin-top:2px;">${esc(vaultInfo.vaultPath || 'Not configured')}</div>
            </div>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              ${vaultInfo.isGitRepo ? '<span class="mv-pill ok">Git Enabled</span>' : '<span class="mv-pill">No Git</span>'}
              <button class="mv-btn sm" id="hk-copy-guide">${ICONS.copy} Copy Agent Guide</button>
              ${cb.openOnboarding ? '<button class="mv-btn sm" id="hk-open-setup">Switch / Create Vault</button>' : ''}
            </div>
          </div>
        </div>
        <div class="mv-subtabs">
          <button class="mv-btn ${subTab === 'session' ? 'primary' : ''}" data-sub="session">Startup Notes</button>
          <button class="mv-btn ${subTab === 'guard' ? 'primary' : ''}" data-sub="guard">Safety Guard ${infoTipHtml('tip-tab-guard', 'Safety Guard', 'PreToolUse hook rules that block unsafe commands and direct vault overwrites.')}</button>
        </div>
        ${subTab === 'session' ? renderSessionTab() : renderGuardTab()}
        ${renderAdvancedDetails()}
      </div></div>
    `;

    container.querySelector('#hk-open-setup')?.addEventListener('click', () => cb.openOnboarding?.());
    container.querySelector('#hk-copy-guide')?.addEventListener('click', async () => {
      const promptText = [
        `You are connected to my local Memory Vault at: ${vaultInfo.vaultPath || '~/Documents/Memory Vault'}`,
        '',
        'Rules to follow:',
        '1. Read `00-Core/protocol.md` and `00-Core/agent.md` first using `vault_read`.',
        '2. Use `chester-workflow-vault` MCP tools (`vault_status`, `vault_search`, `vault_read`, `vault_log`, `vault_propose`, `vault_append`, `vault_patch`, `vault_replace`) instead of direct file writes inside the vault.',
        '3. Never bulk-read `01-Daily/` or `99-Legacy/`. Use two-stage `vault_search` -> `vault_read`.',
        '4. Log substantial work via `vault_log` and propose `00-Core/` or `00-Agents/` rule updates via `vault_propose`.',
      ].join('\n');
      try {
        await navigator.clipboard.writeText(promptText);
        cb.toast('Agent adaptation guide copied to clipboard');
      } catch {
        openAgentGuideModal(promptText);
      }
    });

    container.querySelectorAll('[data-sub]').forEach((btn) => {
      btn.addEventListener('click', () => {
        subTab = btn.getAttribute('data-sub') as typeof subTab;
        render();
      });
    });

    // SessionStart events
    if (subTab === 'session' && config) {
      const ss = config.sessionStart;
      container.querySelector('#hk-ss-enabled')?.addEventListener('change', (e) => {
        ss.enabled = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-ss-mcpnote-on')?.addEventListener('change', (e) => {
        ss.includeMcpNote = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-ss-mcpnote')?.addEventListener('input', (e) => {
        ss.mcpNote = (e.target as HTMLTextAreaElement).value;
        isDirty = true;
      });
      container.querySelectorAll('[data-ss-toggle]').forEach((el) => {
        el.addEventListener('change', (e) => {
          const i = Number(el.getAttribute('data-ss-toggle'));
          if (ss.files[i]) ss.files[i].enabled = (e.target as HTMLInputElement).checked;
          isDirty = true;
        });
      });
      container.querySelectorAll('[data-ss-up]').forEach((el) => {
        el.addEventListener('click', () => {
          const i = Number(el.getAttribute('data-ss-up'));
          if (i > 0) {
            [ss.files[i - 1], ss.files[i]] = [ss.files[i], ss.files[i - 1]];
            render();
          }
        });
      });
      container.querySelectorAll('[data-ss-down]').forEach((el) => {
        el.addEventListener('click', () => {
          const i = Number(el.getAttribute('data-ss-down'));
          if (i < ss.files.length - 1) {
            [ss.files[i], ss.files[i + 1]] = [ss.files[i + 1], ss.files[i]];
            render();
          }
        });
      });
      container.querySelectorAll('[data-ss-del]').forEach((el) => {
        el.addEventListener('click', () => {
          const i = Number(el.getAttribute('data-ss-del'));
          ss.files.splice(i, 1);
          render();
        });
      });
      container.querySelector('#hk-ss-add-btn')?.addEventListener('click', () => {
        const input = container.querySelector('#hk-ss-add-path') as HTMLInputElement;
        const p = input.value.trim();
        if (!p) return;
        ss.files.push({ path: p, enabled: true });
        render();
      });
      container.querySelector('#hk-ss-budget')?.addEventListener('input', (e) => {
        const val = Number((e.target as HTMLInputElement).value);
        if (Number.isFinite(val) && val >= 200) ss.tokenBudget = Math.round(val);
      });
      container.querySelector('#hk-ss-sim-cwd')?.addEventListener('input', (e) => {
        simCwd = (e.target as HTMLInputElement).value;
      });
      container.querySelector('#hk-cond-add')?.addEventListener('click', () => {
        if (!ss.conditionalRules) ss.conditionalRules = [];
        ss.conditionalRules.push({
          id: `cond-${Date.now()}`,
          label: 'New folder rule',
          enabled: true,
          matchMode: 'prefix',
          workspacePattern: '',
          files: [],
        });
        render();
      });
      container.querySelectorAll('[data-cond-on]').forEach((el) => {
        el.addEventListener('change', (e) => {
          ss.conditionalRules[Number(el.getAttribute('data-cond-on'))].enabled = (e.target as HTMLInputElement).checked;
        });
      });
      container.querySelectorAll('[data-cond-label]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ss.conditionalRules[Number(el.getAttribute('data-cond-label'))].label = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-cond-mode]').forEach((el) => {
        el.addEventListener('change', (e) => {
          ss.conditionalRules[Number(el.getAttribute('data-cond-mode'))].matchMode = (e.target as HTMLSelectElement).value as 'prefix' | 'regex';
        });
      });
      container.querySelectorAll('[data-cond-pat]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ss.conditionalRules[Number(el.getAttribute('data-cond-pat'))].workspacePattern = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-cond-files]').forEach((el) => {
        el.addEventListener('input', (e) => {
          const raw = (e.target as HTMLInputElement).value;
          ss.conditionalRules[Number(el.getAttribute('data-cond-files'))].files = raw
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean);
        });
      });
      container.querySelectorAll('[data-cond-del]').forEach((el) => {
        el.addEventListener('click', () => {
          ss.conditionalRules.splice(Number(el.getAttribute('data-cond-del')), 1);
          render();
        });
      });
      container.querySelectorAll('[data-topsec-open]').forEach((el) => {
        el.addEventListener('click', () => {
          const p = el.getAttribute('data-topsec-open');
          if (p && cb.openFile) cb.openFile(p);
        });
      });
      container.querySelector('#hk-ss-preview')?.addEventListener('click', () => void runPreview());
      container.querySelector('#hk-ss-save')?.addEventListener('click', () => void saveConfig());
    }

    // PreToolUse events
    if (subTab === 'guard' && config) {
      const ptg = config.preToolGuard;
      container.querySelector('#hk-ptg-enabled')?.addEventListener('change', (e) => {
        ptg.enabled = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-ptg-vault')?.addEventListener('change', (e) => {
        ptg.blockVaultDirectWrite = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-ptg-rm')?.addEventListener('change', (e) => {
        ptg.blockRm = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-ptg-audit')?.addEventListener('change', (e) => {
        ptg.logAudit = (e.target as HTMLInputElement).checked;
        isDirty = true;
      });
      container.querySelector('#hk-cmd-add')?.addEventListener('click', () => {
        ptg.extraDeniedCmdPatterns.push({
          id: `cmd-${Date.now()}`,
          label: 'New command rule',
          pattern: '',
          reason: '',
          enabled: true,
        });
        render();
      });
      container.querySelectorAll('[data-cmd-on]').forEach((el) => {
        el.addEventListener('change', (e) => {
          const i = Number(el.getAttribute('data-cmd-on'));
          ptg.extraDeniedCmdPatterns[i].enabled = (e.target as HTMLInputElement).checked;
        });
      });
      container.querySelectorAll('[data-cmd-label]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraDeniedCmdPatterns[Number(el.getAttribute('data-cmd-label'))].label = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-cmd-pat]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraDeniedCmdPatterns[Number(el.getAttribute('data-cmd-pat'))].pattern = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-cmd-reason]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraDeniedCmdPatterns[Number(el.getAttribute('data-cmd-reason'))].reason = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-cmd-del]').forEach((el) => {
        el.addEventListener('click', () => {
          ptg.extraDeniedCmdPatterns.splice(Number(el.getAttribute('data-cmd-del')), 1);
          render();
        });
      });

      container.querySelector('#hk-path-add')?.addEventListener('click', () => {
        ptg.extraProtectedPaths.push({
          id: `path-${Date.now()}`,
          label: 'New path rule',
          path: '',
          reason: '',
          enabled: true,
        });
        render();
      });
      container.querySelectorAll('[data-path-on]').forEach((el) => {
        el.addEventListener('change', (e) => {
          ptg.extraProtectedPaths[Number(el.getAttribute('data-path-on'))].enabled = (e.target as HTMLInputElement).checked;
        });
      });
      container.querySelectorAll('[data-path-label]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraProtectedPaths[Number(el.getAttribute('data-path-label'))].label = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-path-val]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraProtectedPaths[Number(el.getAttribute('data-path-val'))].path = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-path-reason]').forEach((el) => {
        el.addEventListener('input', (e) => {
          ptg.extraProtectedPaths[Number(el.getAttribute('data-path-reason'))].reason = (e.target as HTMLInputElement).value;
        });
      });
      container.querySelectorAll('[data-path-del]').forEach((el) => {
        el.addEventListener('click', () => {
          ptg.extraProtectedPaths.splice(Number(el.getAttribute('data-path-del')), 1);
          render();
        });
      });

      container.querySelector('#hk-ptg-save')?.addEventListener('click', () => void saveConfig());
      container.querySelector('#hk-test-tool')?.addEventListener('change', (e) => {
        testTool = (e.target as HTMLSelectElement).value;
      });
      container.querySelector('#hk-test-input')?.addEventListener('input', (e) => {
        testInput = (e.target as HTMLInputElement).value;
      });
      container.querySelector('#hk-test-run')?.addEventListener('click', () => void runGuardTest());
      container.querySelector('#hk-audit-filter')?.addEventListener('change', async (e) => {
        auditFilter = (e.target as HTMLSelectElement).value;
        await loadAudit();
        render();
      });
      container.querySelector('#hk-audit-refresh')?.addEventListener('click', async () => {
        await loadAudit();
        render();
      });
      container.querySelector('#hk-audit-clear')?.addEventListener('click', async () => {
        await cb.callTool('ui_clear_guard_audit', {});
        auditItems = [];
        render();
        cb.toast('Blocked actions log cleared');
      });
    }

    // Advanced collapsible section events (always mounted)
    const advEl = container.querySelector('#hk-adv-details') as HTMLDetailsElement | null;
    advEl?.addEventListener('toggle', () => {
      advOpen = advEl.open;
    });
    container.querySelector('#hk-show-tools')?.addEventListener('change', (e) => {
      cb.setIncludeTools?.((e.target as HTMLInputElement).checked);
    });
    const ta = container.querySelector('#hk-raw-editor') as HTMLTextAreaElement | null;
    ta?.addEventListener('input', () => {
      hooksJsonText = ta.value;
      isDirty = true;
    });
    container.querySelector('#hk-raw-save')?.addEventListener('click', async () => {
      try {
        const res = await cb.callTool('ui_save_hooks_json', { rawText: hooksJsonText });
        hooksJsonText = String(res.hooksJsonText || hooksJsonText);
        hasBackup = Boolean(res.hasBackup);
        isDirty = false;
        cb.toast('Config validated and saved (backup created)');
        render();
      } catch (err) {
        cb.toast(`Save failed: ${(err as Error).message}`);
      }
    });
    container.querySelector('#hk-raw-restore')?.addEventListener('click', async () => {
      try {
        const res = await cb.callTool('ui_restore_hooks_json', {});
        hooksJsonText = String(res.hooksJsonText || '');
        isDirty = false;
        cb.toast('Rolled back to previous hooks.json');
        render();
      } catch (err) {
        cb.toast(`Rollback failed: ${(err as Error).message}`);
      }
    });

    const markDirtyIfConfigControl = (e: Event) => {
      const id = (e.target as HTMLElement | null)?.id || '';
      if (id === 'hk-ss-sim-cwd' || id === 'hk-test-tool' || id === 'hk-test-input' || id === 'hk-audit-filter') {
        return;
      }
      isDirty = true;
    };
    container.oninput = markDirtyIfConfigControl;
    container.onchange = markDirtyIfConfigControl;
  }

  return {
    refresh: () => void loadState(),
    isDirty: () => isDirty,
    render,
  };
}
