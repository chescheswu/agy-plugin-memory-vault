export interface InboxCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openFile: (relPath: string, line?: number) => void;
  openSearchQuery: (query: string) => void;
  onVaultMutated: () => void;
  onBadgeChange: (count: number) => void;
  toast: (msg: string) => void;
}

interface DiffLine {
  type: 'ctx' | 'add' | 'del';
  text: string;
}

interface ProposalItem {
  id: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  resolvedAt?: string;
  agent: string;
  relPath: string;
  mode: 'patch' | 'append' | 'replace';
  title: string;
  rationale: string;
  sourceRef?: string;
  stale: boolean;
  applicable: boolean;
  applyError?: string;
  diffLines?: DiffLine[];
  rejectReason?: string;
}

interface CandidateRow {
  key: string;
  first_seen: string;
  last_seen: string;
  count: number;
  span_days: number;
  ready?: boolean;
  closed_week?: string;
  sessions?: string[];
  notes?: Array<{ date: string; note: string }>;
  dispositions?: Array<{ week: string; state: string; date: string; note: string }>;
}

interface EvidenceItem {
  date: string;
  week: string;
  section: string;
  markers: string[];
  chars: number;
  excerpt: string;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const RULE_TARGETS = [
  '00-Core/protocol.md',
  '00-Core/agent.md',
  '00-Core/user.md',
  '00-Agents/agy/adapter.md',
  '00-Agents/workbuddy/adapter.md',
  '00-Agents/codebuddy/adapter.md',
];

export function createInboxPanelController(container: HTMLElement, cb: InboxCallbacks) {
  let subTab: 'proposals' | 'ledger' | 'evidence' = 'proposals';
  let propStatus = 'pending';
  let proposals: ProposalItem[] = [];
  let pendingCount = 0;

  let ledgerFilter = 'ready';
  let ledgerRows: CandidateRow[] = [];
  let readyCount = 0;
  let currentWeek = '';

  let evDays = 14;
  let evidenceItems: EvidenceItem[] = [];

  function notifyBadge() {
    cb.onBadgeChange(pendingCount + readyCount);
  }

  async function refreshAll() {
    try {
      const [propRes, auditRes] = await Promise.all([
        cb.callTool('ui_list_proposals', { status: propStatus }),
        cb.callTool('ui_get_audit_inbox', { days: evDays }),
      ]);
      proposals = (propRes.items as ProposalItem[]) || [];
      pendingCount = Number(propRes.pendingCount || 0);

      currentWeek = String(auditRes.currentWeek || '');
      readyCount = Number(auditRes.readyCount || 0);
      const ledgerObj = auditRes.ledger as { rows?: CandidateRow[] } | undefined;
      ledgerRows = ledgerObj?.rows || [];
      const evObj = auditRes.evidence as { items?: EvidenceItem[] } | undefined;
      evidenceItems = evObj?.items || [];

      notifyBadge();
      render();
    } catch (err) {
      cb.toast(`加载审阅队列失败：${(err as Error).message}`);
    }
  }

  function openRejectModal(prop: ProposalItem) {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>拒绝提案：${esc(prop.title)}</span>
          <button class="mv-icon-btn" id="rj-x">✕</button>
        </div>
        <div class="mv-modal-body">
          <label>拒绝原因（可选）<br/>
            <textarea class="mv-textarea" id="rj-reason" rows="3" style="width:100%;margin-top:4px;" placeholder="例如：与现有原则重复 / 不需要落盘"></textarea>
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="rj-cancel">Cancel</button>
          <button class="mv-btn danger" id="rj-ok">Confirm Reject</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector('#rj-x')?.addEventListener('click', close);
    backdrop.querySelector('#rj-cancel')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#rj-ok')?.addEventListener('click', async () => {
      const reason = (backdrop.querySelector('#rj-reason') as HTMLTextAreaElement).value.trim();
      try {
        await cb.callTool('ui_reject_proposal', { id: prop.id, reason });
        cb.toast('已拒绝该提案');
        close();
        void refreshAll();
      } catch (err) {
        cb.toast(`操作失败：${(err as Error).message}`);
      }
    });
  }

  function openPromoteModal(cand: CandidateRow) {
    const notesText = (cand.notes || []).map((n) => `- ${n.date}: ${n.note}`).join('\n');
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>升格候选为规则提案：${esc(cand.key)}</span>
          <button class="mv-icon-btn" id="pm-x">✕</button>
        </div>
        <div class="mv-modal-body">
          <div style="display:flex;gap:8px;">
            <label style="flex:2;">目标规则文件<br/>
              <select class="mv-select" id="pm-file" style="width:100%;margin-top:4px;">
                ${RULE_TARGETS.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}
              </select>
            </label>
            <label style="flex:1;">写入模式<br/>
              <select class="mv-select" id="pm-mode" style="width:100%;margin-top:4px;">
                <option value="append" selected>append (追加)</option>
                <option value="patch">patch (替换)</option>
              </select>
            </label>
          </div>
          <label>提案标题<br/>
            <input class="mv-input" id="pm-title" value="${esc(`升格候选：${cand.key}`)}" style="width:100%;margin-top:4px;" />
          </label>
          <label>提案理由<br/>
            <textarea class="mv-textarea" id="pm-rat" rows="3" style="width:100%;margin-top:4px;">${esc(`候选 ${cand.key} 在 ${cand.count} 个会话（跨度 ${cand.span_days} 天）中重复出现：\n${notesText}`)}</textarea>
          </label>
          <div id="pm-patch-find-wrap" style="display:none;">
            <label>find 精确旧片段<br/>
              <textarea class="mv-textarea" id="pm-find" rows="3" style="width:100%;margin-top:4px;font-family:var(--mono);"></textarea>
            </label>
          </div>
          <label><span id="pm-content-label">追加内容 (Markdown)</span><br/>
            <textarea class="mv-textarea" id="pm-body" rows="4" style="width:100%;margin-top:4px;font-family:var(--mono);" placeholder="- 新增规则条款..."></textarea>
          </label>
          <label style="display:flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="pm-mark-promoted" checked />
            同时在 audit 账本中标记为 promoted (${esc(currentWeek)})
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="pm-cancel">Cancel</button>
          <button class="mv-btn primary" id="pm-ok">Create Proposal</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector('#pm-x')?.addEventListener('click', close);
    backdrop.querySelector('#pm-cancel')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    const modeSel = backdrop.querySelector('#pm-mode') as HTMLSelectElement;
    const findWrap = backdrop.querySelector('#pm-patch-find-wrap') as HTMLElement;
    const contentLabel = backdrop.querySelector('#pm-content-label') as HTMLElement;
    modeSel.addEventListener('change', () => {
      const isPatch = modeSel.value === 'patch';
      findWrap.style.display = isPatch ? 'block' : 'none';
      contentLabel.textContent = isPatch ? 'replace 新片段' : '追加内容 (Markdown)';
    });

    backdrop.querySelector('#pm-ok')?.addEventListener('click', async () => {
      const file = (backdrop.querySelector('#pm-file') as HTMLSelectElement).value;
      const mode = modeSel.value;
      const title = (backdrop.querySelector('#pm-title') as HTMLInputElement).value.trim();
      const rationale = (backdrop.querySelector('#pm-rat') as HTMLTextAreaElement).value.trim();
      const find = (backdrop.querySelector('#pm-find') as HTMLTextAreaElement).value;
      const body = (backdrop.querySelector('#pm-body') as HTMLTextAreaElement).value;
      const markPromoted = (backdrop.querySelector('#pm-mark-promoted') as HTMLInputElement).checked;
      try {
        await cb.callTool('ui_create_proposal', {
          file,
          mode,
          title,
          rationale,
          find: mode === 'patch' ? find : '',
          replace: mode === 'patch' ? body : '',
          content: mode !== 'patch' ? body : '',
          sourceRef: `audit-ledger:${cand.key}`,
          agent: 'chester',
        });
        if (markPromoted) {
          await cb.callTool('ui_dispose_candidate', {
            key: cand.key,
            state: 'promoted',
            week: currentWeek,
            note: `已升格为提案 -> ${file}`,
          });
        }
        cb.toast('已生成提案并放入审阅队列');
        close();
        subTab = 'proposals';
        propStatus = 'pending';
        void refreshAll();
      } catch (err) {
        cb.toast(`创建提案失败：${(err as Error).message}`);
      }
    });
  }

  function openDisposeModal(cand: CandidateRow, state: 'deferred' | 'closed') {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>${state === 'closed' ? '关闭候选' : '延期候选'}：${esc(cand.key)}</span>
          <button class="mv-icon-btn" id="dp-x">✕</button>
        </div>
        <div class="mv-modal-body">
          <label>周次 (YYYY-Wxx)<br/>
            <input class="mv-input" id="dp-week" value="${esc(currentWeek)}" style="width:100%;margin-top:4px;" />
          </label>
          <label>处置说明<br/>
            <textarea class="mv-textarea" id="dp-note" rows="3" style="width:100%;margin-top:4px;" placeholder="写明处置依据..."></textarea>
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="dp-cancel">Cancel</button>
          <button class="mv-btn ${state === 'closed' ? 'danger' : 'warn'}" id="dp-ok">${state === 'closed' ? 'Confirm Close' : 'Confirm Defer'}</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    backdrop.querySelector('#dp-x')?.addEventListener('click', close);
    backdrop.querySelector('#dp-cancel')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#dp-ok')?.addEventListener('click', async () => {
      const week = (backdrop.querySelector('#dp-week') as HTMLInputElement).value.trim() || currentWeek;
      const note = (backdrop.querySelector('#dp-note') as HTMLTextAreaElement).value.trim();
      try {
        await cb.callTool('ui_dispose_candidate', { key: cand.key, state, week, note });
        cb.toast(`已标记为 ${state}`);
        close();
        void refreshAll();
      } catch (err) {
        cb.toast(`处置失败：${(err as Error).message}`);
      }
    });
  }

  function renderProposalsTab(): string {
    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <strong>Agent 规则与记忆变更提案 (vault_propose)</strong>
          <div class="mv-filters">
            <select class="mv-select" id="in-prop-status">
              <option value="pending" ${propStatus === 'pending' ? 'selected' : ''}>待审阅 (${pendingCount})</option>
              <option value="approved" ${propStatus === 'approved' ? 'selected' : ''}>已批准</option>
              <option value="rejected" ${propStatus === 'rejected' ? 'selected' : ''}>已拒绝</option>
              <option value="all" ${propStatus === 'all' ? 'selected' : ''}>全部</option>
            </select>
            <button class="mv-btn sm" id="in-prop-refresh">Refresh</button>
          </div>
        </div>
        <div class="mv-list">
          ${
            proposals.length === 0
              ? '<div class="mv-empty">暂无匹配的提案；当 Agent 调用 vault_propose 或你从候选升格时会出现在此。</div>'
              : proposals
                  .map(
                    (p, idx) => `
              <div class="mv-hit-item" style="cursor:default;">
                <div class="mv-hit-meta">
                  <span class="mv-pill ${p.status === 'pending' ? 'warn' : p.status === 'approved' ? 'ok' : 'draft'}">${esc(p.status)}</span>
                  <span class="mv-pill l0">${esc(p.agent)}</span>
                  <span class="mv-pill">${esc(p.mode)}</span>
                  <span style="font-family:var(--mono);">${esc(p.relPath)}</span>
                  ${p.stale ? '<span class="mv-pill draft">目标文件已变化 (stale)</span>' : ''}
                  ${p.status === 'pending' && !p.applicable ? `<span class="mv-pill draft">不可直接应用: ${esc(p.applyError || '')}</span>` : ''}
                  <span style="margin-left:auto;color:var(--fg-3);">${esc(p.createdAt.slice(0, 16).replace('T', ' '))}</span>
                </div>
                <div style="font-weight:600;margin-bottom:4px;">${esc(p.title)}</div>
                <div style="color:var(--fg-2);font-size:12px;margin-bottom:6px;">${esc(p.rationale)}</div>
                ${p.sourceRef ? `<div style="font-size:11px;color:var(--fg-3);margin-bottom:6px;">来源依据：<code>${esc(p.sourceRef)}</code></div>` : ''}
                ${
                  p.diffLines && p.diffLines.length > 0
                    ? `<div class="mv-code-box" style="margin-bottom:8px;padding:6px 8px;">${p.diffLines
                        .map((dl) => `<div class="mv-diff-${dl.type}">${esc(dl.text)}</div>`)
                        .join('')}</div>`
                    : ''
                }
                ${p.rejectReason ? `<div style="font-size:12px;color:var(--fg-danger);margin-bottom:6px;">拒绝原因：${esc(p.rejectReason)}</div>` : ''}
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="mv-btn sm" data-prop-open="${idx}">Open File</button>
                  ${
                    p.status === 'pending'
                      ? `
                    <button class="mv-btn sm primary" data-prop-approve="${idx}" ${!p.applicable ? 'disabled' : ''}>Approve & Apply</button>
                    <button class="mv-btn sm danger" data-prop-reject="${idx}">Reject</button>
                  `
                      : `<button class="mv-btn sm" data-prop-del="${idx}">Delete</button>`
                  }
                </div>
              </div>
            `
                  )
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function renderLedgerTab(): string {
    const filtered = ledgerRows.filter((r) => {
      if (ledgerFilter === 'ready') return Boolean(r.ready);
      if (ledgerFilter === 'tracking') return !r.ready && !r.closed_week;
      if (ledgerFilter === 'closed') return Boolean(r.closed_week);
      return true;
    });

    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <strong>工作流体检候选账本 (_tools/state/ledger.json)</strong>
          <div class="mv-filters">
            <select class="mv-select" id="in-ld-filter">
              <option value="ready" ${ledgerFilter === 'ready' ? 'selected' : ''}>待处置 ready (${readyCount})</option>
              <option value="tracking" ${ledgerFilter === 'tracking' ? 'selected' : ''}>观察中</option>
              <option value="closed" ${ledgerFilter === 'closed' ? 'selected' : ''}>已关闭</option>
              <option value="all" ${ledgerFilter === 'all' ? 'selected' : ''}>全部 (${ledgerRows.length})</option>
            </select>
            <button class="mv-btn sm" id="in-ld-refresh">Refresh</button>
          </div>
        </div>
        <div class="mv-list">
          ${
            filtered.length === 0
              ? '<div class="mv-empty">当前筛选下无候选记录</div>'
              : filtered
                  .map(
                    (c, idx) => `
              <div class="mv-hit-item" style="cursor:default;">
                <div class="mv-hit-meta">
                  ${c.ready ? '<span class="mv-pill draft">ready 待处置</span>' : c.closed_week ? `<span class="mv-pill ok">closed (${esc(c.closed_week)})</span>` : '<span class="mv-pill">观察中</span>'}
                  <span class="mv-pill">${c.count} 次 · 跨度 ${c.span_days} 天</span>
                  <span style="font-family:var(--mono);">${esc(c.first_seen)} → ${esc(c.last_seen)}</span>
                </div>
                <div style="font-weight:600;font-family:var(--mono);margin-bottom:4px;">${esc(c.key)}</div>
                ${
                  c.notes && c.notes.length > 0
                    ? `<ul style="margin:4px 0 8px 18px;padding:0;color:var(--fg-2);font-size:12px;">${c.notes
                        .slice(-5)
                        .map((n) => `<li><code>${esc(n.date)}</code> ${esc(n.note)}</li>`)
                        .join('')}</ul>`
                    : ''
                }
                ${
                  c.dispositions && c.dispositions.length > 0
                    ? `<div style="font-size:11px;color:var(--fg-3);margin-bottom:6px;">最近处置：${c.dispositions
                        .slice(-2)
                        .map((d) => `[${esc(d.week)} ${esc(d.state)}] ${esc(d.note)}`)
                        .join(' | ')}</div>`
                    : ''
                }
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <button class="mv-btn sm primary" data-ld-promote="${idx}">Promote</button>
                  <button class="mv-btn sm warn" data-ld-defer="${idx}">Defer</button>
                  <button class="mv-btn sm danger" data-ld-close="${idx}">Close</button>
                </div>
              </div>
            `
                  )
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function renderEvidenceTab(): string {
    return `
      <div class="mv-card">
        <div class="mv-card-head">
          <strong>Recent Friction Evidence (audit.py evidence)</strong>
          <div class="mv-filters">
            <select class="mv-select" id="in-ev-days">
              <option value="7" ${evDays === 7 ? 'selected' : ''}>Last 7d</option>
              <option value="14" ${evDays === 14 ? 'selected' : ''}>Last 14d</option>
              <option value="30" ${evDays === 30 ? 'selected' : ''}>Last 30d</option>
            </select>
            <button class="mv-btn sm" id="in-ev-refresh">Refresh</button>
          </div>
        </div>
        <div class="mv-list">
          ${
            evidenceItems.length === 0
              ? '<div class="mv-empty">No friction evidence found in this window</div>'
              : evidenceItems
                  .map(
                    (ev, idx) => `
              <div class="mv-hit-item" style="cursor:default;">
                <div class="mv-hit-meta">
                  <span class="mv-pill">${esc(ev.date)}</span>
                  <span class="mv-pill">${esc(ev.week)}</span>
                  ${ev.markers.map((m) => `<span class="mv-pill warn">${esc(m)}</span>`).join('')}
                  <button class="mv-btn sm" style="margin-left:auto;" data-ev-find="${idx}">Locate in Search</button>
                </div>
                <div style="font-weight:600;margin-bottom:3px;">${esc(ev.section)}</div>
                <div style="color:var(--fg-2);font-size:12px;">${esc(ev.excerpt)}</div>
              </div>
            `
                  )
                  .join('')
          }
        </div>
      </div>
    `;
  }

  function render() {
    container.innerHTML = `
      <div class="mv-scroll-page"><div class="mv-page-inner">
        <div class="mv-subtabs">
          <button class="mv-btn ${subTab === 'proposals' ? 'primary' : ''}" data-in-sub="proposals">Proposals (${pendingCount})</button>
          <button class="mv-btn ${subTab === 'ledger' ? 'primary' : ''}" data-in-sub="ledger">Ledger (${readyCount} ready)</button>
          <button class="mv-btn ${subTab === 'evidence' ? 'primary' : ''}" data-in-sub="evidence">Evidence (${evidenceItems.length})</button>
        </div>
        ${subTab === 'proposals' ? renderProposalsTab() : subTab === 'ledger' ? renderLedgerTab() : renderEvidenceTab()}
      </div></div>
    `;

    container.querySelectorAll('[data-in-sub]').forEach((btn) => {
      btn.addEventListener('click', () => {
        subTab = btn.getAttribute('data-in-sub') as typeof subTab;
        render();
      });
    });

    if (subTab === 'proposals') {
      container.querySelector('#in-prop-status')?.addEventListener('change', (e) => {
        propStatus = (e.target as HTMLSelectElement).value;
        void refreshAll();
      });
      container.querySelector('#in-prop-refresh')?.addEventListener('click', () => void refreshAll());
      container.querySelectorAll('[data-prop-open]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = proposals[Number(btn.getAttribute('data-prop-open'))];
          if (p) cb.openFile(p.relPath);
        });
      });
      container.querySelectorAll('[data-prop-approve]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const p = proposals[Number(btn.getAttribute('data-prop-approve'))];
          if (!p) return;
          try {
            await cb.callTool('ui_approve_proposal', { id: p.id });
            cb.toast(`已批准并落盘：${p.relPath}`);
            cb.onVaultMutated();
            void refreshAll();
          } catch (err) {
            cb.toast(`落盘失败：${(err as Error).message}`);
          }
        });
      });
      container.querySelectorAll('[data-prop-reject]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const p = proposals[Number(btn.getAttribute('data-prop-reject'))];
          if (p) openRejectModal(p);
        });
      });
      container.querySelectorAll('[data-prop-del]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const p = proposals[Number(btn.getAttribute('data-prop-del'))];
          if (!p) return;
          await cb.callTool('ui_delete_proposal', { id: p.id });
          void refreshAll();
        });
      });
    }

    if (subTab === 'ledger') {
      const filtered = ledgerRows.filter((r) => {
        if (ledgerFilter === 'ready') return Boolean(r.ready);
        if (ledgerFilter === 'tracking') return !r.ready && !r.closed_week;
        if (ledgerFilter === 'closed') return Boolean(r.closed_week);
        return true;
      });
      container.querySelector('#in-ld-filter')?.addEventListener('change', (e) => {
        ledgerFilter = (e.target as HTMLSelectElement).value;
        render();
      });
      container.querySelector('#in-ld-refresh')?.addEventListener('click', () => void refreshAll());
      container.querySelectorAll('[data-ld-promote]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cand = filtered[Number(btn.getAttribute('data-ld-promote'))];
          if (cand) openPromoteModal(cand);
        });
      });
      container.querySelectorAll('[data-ld-defer]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cand = filtered[Number(btn.getAttribute('data-ld-defer'))];
          if (cand) openDisposeModal(cand, 'deferred');
        });
      });
      container.querySelectorAll('[data-ld-close]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const cand = filtered[Number(btn.getAttribute('data-ld-close'))];
          if (cand) openDisposeModal(cand, 'closed');
        });
      });
    }

    if (subTab === 'evidence') {
      container.querySelector('#in-ev-days')?.addEventListener('change', (e) => {
        evDays = Number((e.target as HTMLSelectElement).value);
        void refreshAll();
      });
      container.querySelector('#in-ev-refresh')?.addEventListener('click', () => void refreshAll());
      container.querySelectorAll('[data-ev-find]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const ev = evidenceItems[Number(btn.getAttribute('data-ev-find'))];
          if (ev) cb.openSearchQuery(ev.section);
        });
      });
    }
  }

  return {
    refresh: () => void refreshAll(),
    render,
  };
}
