export interface HooksPanelCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onConfigSaved: () => void;
  openFile?: (relPath: string) => void;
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
  let subTab: 'session' | 'guard' | 'raw' = 'session';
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

  async function loadState() {
    const res = await cb.callTool('ui_get_hooks_state', {});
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
      cb.toast('Hooks 配置已保存并即时生效');
      cb.onConfigSaved();
      render();
    } catch (err) {
      cb.toast(`保存失败：${(err as Error).message}`);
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
    if (!config) return '<div class="mv-empty">加载中...</div>';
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
            启用 SessionStart L0 自动注入
          </label>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <span class="mv-pill ${status === 'over' ? 'draft' : status === 'warn' ? 'warn' : 'ok'}">基础 L0：${totalChars} 字 · ~${totalTokens} / ${budget} tokens</span>
            <button class="mv-btn primary" id="hk-ss-save">Save Config</button>
          </div>
        </div>

        <div style="display:flex;align-items:center;gap:10px;margin-bottom:12px;">
          <span style="font-size:12px;color:var(--fg-2);white-space:nowrap;">L0 预算红线 (tokens):</span>
          <input class="mv-input" id="hk-ss-budget" type="number" min="200" step="100" value="${budget}" style="width:96px;" />
          <div class="mv-progress-bar" style="flex:1;">
            <div class="mv-progress-fill ${status}" style="width:${pct}%;"></div>
          </div>
          <span style="font-size:11px;color:var(--fg-2);">${pct}%</span>
        </div>

        <div class="mv-table-wrap" tabindex="0" role="region" aria-label="SessionStart files table">
        <table class="mv-table">
          <thead>
            <tr>
              <th style="width:44px;">启用</th>
              <th>主库相对路径</th>
              <th style="width:140px;">状态 / 估算</th>
              <th style="width:140px;">操作</th>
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
                      ? '<span class="mv-pill draft">缺失/越界</span>'
                      : `<span class="mv-pill ok">${f.chars ?? '-'} 字 · ~${f.estTokens ?? '-'}t</span>`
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
          <input class="mv-input" id="hk-ss-add-path" placeholder="添加主库文件相对路径，如 00-Agents/agy/video-workflow-env.md" style="flex:1;" />
          <button class="mv-btn" id="hk-ss-add-btn">+ Add File</button>
        </div>

        <div style="margin-top:16px;">
          <div class="mv-card-head" style="margin-bottom:6px;">
            <strong>按工作区条件注入规则（仅当 cwd / workspacePaths 命中时附加，自动去重）</strong>
            <button class="mv-btn sm" id="hk-cond-add">+ Add Rule</button>
          </div>
          <div class="mv-list">
            ${
              (ss.conditionalRules || []).length === 0
                ? '<div style="color:var(--fg-3);font-size:12px;">暂无条件规则；可为特定项目或仓库目录配置专属记忆文件。</div>'
                : (ss.conditionalRules || [])
                    .map(
                      (r, idx) => `
                  <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                    <input type="checkbox" data-cond-on="${idx}" ${r.enabled ? 'checked' : ''} />
                    <input class="mv-input" data-cond-label="${idx}" value="${esc(r.label)}" placeholder="规则名称" style="width:120px;" />
                    <select class="mv-select" data-cond-mode="${idx}" style="width:86px;">
                      <option value="prefix" ${r.matchMode === 'prefix' ? 'selected' : ''}>prefix</option>
                      <option value="regex" ${r.matchMode === 'regex' ? 'selected' : ''}>regex</option>
                    </select>
                    <input class="mv-input" data-cond-pat="${idx}" value="${esc(r.workspacePattern)}" placeholder="工作区路径前缀或正则" style="flex:1;min-width:160px;font-family:var(--mono);" />
                    <input class="mv-input" data-cond-files="${idx}" value="${esc((r.files || []).join(', '))}" placeholder="附加主库文件（逗号分隔）" style="flex:1;min-width:180px;font-family:var(--mono);" />
                    <button class="mv-btn sm danger" data-cond-del="${idx}">Del</button>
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
            <strong>附加 AGY MCP 入口提示（MCP_NOTE）</strong>
          </label>
          <textarea class="mv-textarea" id="hk-ss-mcpnote" rows="4" style="width:100%;font-family:var(--mono);font-size:12px;">${esc(ss.mcpNote)}</textarea>
        </div>

        <div style="display:flex;gap:8px;margin-top:14px;align-items:center;">
          <input class="mv-input" id="hk-ss-sim-cwd" value="${esc(simCwd)}" placeholder="模拟工作区 cwd 路径（可选，如 /path/to/workspace）" style="flex:1;font-family:var(--mono);" />
          <button class="mv-btn primary" id="hk-ss-preview">Preview Injection</button>
        </div>
      </div>

      ${
        previewData
          ? `
        <div class="mv-card">
          <div class="mv-card-head">
            <strong>SessionStart 注入全文预览 (dry-run)</strong>
            <span class="mv-pill ${previewData.budgetStatus === 'over' ? 'draft' : previewData.budgetStatus === 'warn' ? 'warn' : 'l0'}">总计 ${previewData.totalChars} 字 · ~${previewData.totalEstTokens} / ${previewData.tokenBudget} tokens (${previewData.budgetPct}%)</span>
          </div>
          ${
            previewData.conditionalResults && previewData.conditionalResults.length > 0
              ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px;">${previewData.conditionalResults
                  .map(
                    (cr) =>
                      `<span class="mv-pill ${cr.matched ? 'ok' : ''}">${esc(cr.label)}: ${cr.matched ? `命中 (${esc(cr.matchedBy)}) +${cr.injectedCount} 文件` : '未命中'}</span>`
                  )
                  .join('')}</div>`
              : ''
          }
          ${
            previewData.topSections && previewData.topSections.length > 0
              ? `
            <details style="margin-bottom:10px;">
              <summary style="cursor:pointer;font-weight:600;margin-bottom:6px;">高占用段落 Top ${previewData.topSections.length}（排查 L0 膨胀）</summary>
              <div class="mv-table-wrap" tabindex="0" role="region" aria-label="Top sections table">
              <table class="mv-table">
                <thead><tr><th>文件</th><th>段落标题</th><th>字符</th><th>估算 tokens</th><th></th></tr></thead>
                <tbody>
                  ${previewData.topSections
                    .map(
                      (s) => `
                    <tr>
                      <td style="font-family:var(--mono);font-size:11px;">${esc(s.path)}</td>
                      <td>${esc(s.heading)}</td>
                      <td>${s.chars}</td>
                      <td>~${s.estTokens}</td>
                      <td><button class="mv-btn sm" data-topsec-open="${esc(s.path)}">Open File</button></td>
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
          <div class="mv-code-box">${esc(previewData.systemMessage || '(未启用或无注入内容)')}</div>
        </div>
      `
          : ''
      }
    `;
  }

  function renderGuardTab(): string {
    if (!config) return '<div class="mv-empty">加载中...</div>';
    const ptg = config.preToolGuard;

    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <label style="display:flex;align-items:center;gap:8px;font-weight:600;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-enabled" ${ptg.enabled ? 'checked' : ''} />
            启用 PreToolUse 安全护栏
          </label>
          <button class="mv-btn primary" id="hk-ptg-save">Save Guard</button>
        </div>

        <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:12px;">
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-vault" ${ptg.blockVaultDirectWrite ? 'checked' : ''} />
            拦截 Agent 直接写主库（强制走 vault_* MCP）
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-rm" ${ptg.blockRm ? 'checked' : ''} />
            拦截 rm / shutil.rmtree（强制 /usr/bin/trash）
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="hk-ptg-audit" ${ptg.logAudit ? 'checked' : ''} />
            记录拦截审计日志
          </label>
        </div>

        <div style="margin-top:12px;">
          <strong>自定义禁用命令正则（命中 run_command → deny）</strong>
          <div class="mv-list" style="margin-top:6px;">
            ${ptg.extraDeniedCmdPatterns
              .map(
                (r, i) => `
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="checkbox" data-cmd-on="${i}" ${r.enabled ? 'checked' : ''} />
                <input class="mv-input" data-cmd-label="${i}" value="${esc(r.label)}" placeholder="名称" style="width:130px;" />
                <input class="mv-input" data-cmd-pat="${i}" value="${esc(r.pattern)}" placeholder="Python 正则" style="flex:1;font-family:var(--mono);" />
                <input class="mv-input" data-cmd-reason="${i}" value="${esc(r.reason)}" placeholder="拦截提示" style="flex:1;" />
                <button class="mv-btn sm danger" data-cmd-del="${i}">Del</button>
              </div>
            `
              )
              .join('')}
            <button class="mv-btn sm" id="hk-cmd-add" style="align-self:flex-start;">+ Add Command Rule</button>
          </div>
        </div>

        <div style="margin-top:14px;">
          <strong>额外受保护目录/文件（命中 write/edit → deny）</strong>
          <div class="mv-list" style="margin-top:6px;">
            ${ptg.extraProtectedPaths
              .map(
                (r, i) => `
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="checkbox" data-path-on="${i}" ${r.enabled ? 'checked' : ''} />
                <input class="mv-input" data-path-label="${i}" value="${esc(r.label)}" placeholder="名称" style="width:130px;" />
                <input class="mv-input" data-path-val="${i}" value="${esc(r.path)}" placeholder="绝对路径或主库相对路径" style="flex:1;font-family:var(--mono);" />
                <input class="mv-input" data-path-reason="${i}" value="${esc(r.reason)}" placeholder="拦截提示" style="flex:1;" />
                <button class="mv-btn sm danger" data-path-del="${i}">Del</button>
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
          <strong>护栏干跑测试台 (pre_tool_guard.py --dry-run)</strong>
          ${
            testResult
              ? `<span class="mv-pill ${testResult.decision === 'deny' ? 'draft' : 'ok'}">决策：${esc(testResult.decision)}${testResult.ruleId ? ` (${esc(testResult.ruleId)})` : ''}</span>`
              : ''
          }
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <select class="mv-select" id="hk-test-tool">
            <option value="run_command" ${testTool === 'run_command' ? 'selected' : ''}>run_command</option>
            <option value="write_file" ${testTool === 'write_file' ? 'selected' : ''}>write_file</option>
            <option value="edit_file" ${testTool === 'edit_file' ? 'selected' : ''}>edit_file</option>
          </select>
          <input class="mv-input" id="hk-test-input" value="${esc(testInput)}" placeholder="输入模拟命令或文件路径" style="flex:1;font-family:var(--mono);" />
          <button class="mv-btn primary" id="hk-test-run">Test</button>
        </div>
        ${testResult?.reason ? `<div style="margin-top:8px;color:var(--fg-danger);font-size:12px;">拦截原因：${esc(testResult.reason)}</div>` : ''}
      </div>

      <div class="mv-card">
        <div class="mv-card-head">
          <strong>Guard Audit Log (${auditItems.length})</strong>
          <div style="display:flex;gap:8px;align-items:center;">
            <select class="mv-select" id="hk-audit-filter">
              <option value="all" ${auditFilter === 'all' ? 'selected' : ''}>All</option>
              <option value="deny" ${auditFilter === 'deny' ? 'selected' : ''}>deny only</option>
            </select>
            <button class="mv-btn sm" id="hk-audit-refresh">Refresh</button>
            <button class="mv-btn sm danger" id="hk-audit-clear">Clear Log</button>
          </div>
        </div>
        ${
          auditItems.length === 0
            ? '<div class="mv-empty">No audit records</div>'
            : `
          <div class="mv-table-wrap" style="max-height:240px;overflow-y:auto;" tabindex="0" role="region" aria-label="Guard audit log">
            <table class="mv-table">
              <thead><tr><th>Time</th><th>Tool</th><th>Rule</th><th>Target</th><th>Reason</th></tr></thead>
              <tbody>
                ${auditItems
                  .map(
                    (it) => `
                  <tr>
                    <td style="white-space:nowrap;font-family:var(--mono);font-size:11px;">${esc(it.ts)}</td>
                    <td style="font-family:var(--mono);">${esc(it.tool)}</td>
                    <td><span class="mv-pill draft">${esc(it.ruleId || it.decision)}</span></td>
                    <td style="font-family:var(--mono);font-size:11px;max-width:220px;word-break:break-all;">${esc(it.target)}</td>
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

  function renderRawTab(): string {
    return `
      <div class="mv-banner warn">
        <span>高级模式直接编辑插件 hooks.json（支持 SessionStart / PreToolUse / PostToolUse / PreInvocation / PostInvocation / Stop）。保存前会校验格式与正则并自动备份；部分结构变更需新开会话生效。</span>
      </div>
      <div class="mv-card">
        <div class="mv-card-head">
          <strong>hooks.json 原始配置</strong>
          <div style="display:flex;gap:8px;">
            <button class="mv-btn" id="hk-raw-restore" ${hasBackup ? '' : 'disabled'}>Rollback</button>
            <button class="mv-btn primary" id="hk-raw-save">Validate & Save hooks.json</button>
          </div>
        </div>
        <textarea class="mv-textarea" id="hk-raw-editor" rows="18" style="width:100%;font-family:var(--mono);font-size:12px;">${esc(hooksJsonText)}</textarea>
      </div>
    `;
  }

  function render() {
    container.innerHTML = `
      <div class="mv-scroll-page"><div class="mv-page-inner">
        <div class="mv-subtabs">
          <button class="mv-btn ${subTab === 'session' ? 'primary' : ''}" data-sub="session">SessionStart (L0)</button>
          <button class="mv-btn ${subTab === 'guard' ? 'primary' : ''}" data-sub="guard">PreToolUse (Guard)</button>
          <button class="mv-btn ${subTab === 'raw' ? 'primary' : ''}" data-sub="raw">Advanced hooks.json</button>
        </div>
        ${subTab === 'session' ? renderSessionTab() : subTab === 'guard' ? renderGuardTab() : renderRawTab()}
      </div></div>
    `;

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
      });
      container.querySelector('#hk-ss-mcpnote-on')?.addEventListener('change', (e) => {
        ss.includeMcpNote = (e.target as HTMLInputElement).checked;
      });
      container.querySelector('#hk-ss-mcpnote')?.addEventListener('input', (e) => {
        ss.mcpNote = (e.target as HTMLTextAreaElement).value;
      });
      container.querySelectorAll('[data-ss-toggle]').forEach((el) => {
        el.addEventListener('change', (e) => {
          const i = Number(el.getAttribute('data-ss-toggle'));
          if (ss.files[i]) ss.files[i].enabled = (e.target as HTMLInputElement).checked;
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
          label: '新工作区规则',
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
      });
      container.querySelector('#hk-ptg-vault')?.addEventListener('change', (e) => {
        ptg.blockVaultDirectWrite = (e.target as HTMLInputElement).checked;
      });
      container.querySelector('#hk-ptg-rm')?.addEventListener('change', (e) => {
        ptg.blockRm = (e.target as HTMLInputElement).checked;
      });
      container.querySelector('#hk-ptg-audit')?.addEventListener('change', (e) => {
        ptg.logAudit = (e.target as HTMLInputElement).checked;
      });
      container.querySelector('#hk-cmd-add')?.addEventListener('click', () => {
        ptg.extraDeniedCmdPatterns.push({
          id: `cmd-${Date.now()}`,
          label: '新命令规则',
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
          label: '新路径规则',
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
        cb.toast('审计日志已清空');
      });
    }

    // Raw hooks.json events
    if (subTab === 'raw') {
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
          cb.toast('hooks.json 已校验并保存（已自动备份旧版）');
          render();
        } catch (err) {
          cb.toast(`保存失败：${(err as Error).message}`);
        }
      });
      container.querySelector('#hk-raw-restore')?.addEventListener('click', async () => {
        try {
          const res = await cb.callTool('ui_restore_hooks_json', {});
          hooksJsonText = String(res.hooksJsonText || '');
          isDirty = false;
          cb.toast('已回滚至上一版 hooks.json');
          render();
        } catch (err) {
          cb.toast(`回滚失败：${(err as Error).message}`);
        }
      });
    }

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
