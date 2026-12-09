import { ICONS } from './icons.js';
import { infoTipHtml } from './tooltip.js';

export interface ReviewCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openFile: (relPath: string, line?: number) => void;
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

interface TimelineEntry {
  date: string;
  time: string;
  agent: string;
  project: string;
  title: string;
  relPath: string;
  line: number;
  excerpt: string;
  body: string;
}

interface CandidateRow {
  key: string;
  first_seen: string;
  last_seen: string;
  count: number;
  span_days: number;
  ready?: boolean;
  closed_week?: string;
  notes?: Array<{ date: string; relPath?: string; line?: number; note: string }>;
  source?: string;
  dispositions?: Array<{ week: string; state: string; date: string; note: string }>;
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
];

export function createReviewPanelController(container: HTMLElement, cb: ReviewCallbacks) {
  let subTab: 'proposals' | 'journal' | 'insights' = 'proposals';

  // Proposals state
  let propStatus = 'pending';
  let proposals: ProposalItem[] = [];
  let pendingCount = 0;
  let selectedPropId = '';

  // Journal state
  let tlAgent = 'all';
  let tlDays = 30;
  let tlEntries: TimelineEntry[] = [];
  let tlProjects: string[] = ['general', 'workflow'];
  let tlCounts: Record<string, number> = { agy: 0 };
  let selectedJournalKey = '';

  // Insights state
  let ledgerFilter = 'all';
  let insightDays = 14;
  let ledgerRows: CandidateRow[] = [];
  let readyCount = 0;
  let currentWeek = '';
  let selectedInsightKey = '';

  // Mobile master-detail toggle
  let mobileDetailOpen = false;

  function notifyBadge() {
    cb.onBadgeChange(pendingCount + readyCount);
  }

  async function refreshAll() {
    try {
      const [propRes, tlRes, auditRes] = await Promise.all([
        cb.callTool('ui_list_proposals', { status: propStatus }),
        cb.callTool('ui_daily_timeline', { agent: tlAgent, days: tlDays, limit: 100 }),
        cb.callTool('ui_get_audit_inbox', { days: insightDays }),
      ]);

      proposals = (propRes.items as ProposalItem[]) || [];
      pendingCount = Number(propRes.pendingCount || 0);
      if (proposals.length > 0 && !proposals.some((p) => p.id === selectedPropId)) {
        selectedPropId = proposals[0].id;
      } else if (proposals.length === 0) {
        selectedPropId = '';
      }

      tlEntries = (tlRes.items as TimelineEntry[]) || [];
      if (Array.isArray(tlRes.availableProjects) && tlRes.availableProjects.length > 0) {
        tlProjects = tlRes.availableProjects as string[];
      }
      if (tlRes.agentCounts && typeof tlRes.agentCounts === 'object') {
        tlCounts = tlRes.agentCounts as Record<string, number>;
      }
      if (tlEntries.length > 0 && !tlEntries.some((e) => `${e.relPath}:${e.line}` === selectedJournalKey)) {
        selectedJournalKey = `${tlEntries[0].relPath}:${tlEntries[0].line}`;
      } else if (tlEntries.length === 0) {
        selectedJournalKey = '';
      }

      currentWeek = String(auditRes.currentWeek || '');
      readyCount = Number(auditRes.readyCount || 0);
      ledgerRows = ((auditRes.ledger as { rows?: CandidateRow[] })?.rows || []) as CandidateRow[];
      const visibleInsights = getVisibleInsights();
      if (visibleInsights.length > 0 && !visibleInsights.some((c) => c.key === selectedInsightKey)) {
        selectedInsightKey = visibleInsights[0].key;
      } else if (visibleInsights.length === 0) {
        selectedInsightKey = '';
      }

      notifyBadge();
      render();
    } catch (err) {
      cb.toast(`Review load error: ${(err as Error).message}`);
    }
  }

  function getVisibleInsights(): CandidateRow[] {
    if (ledgerFilter === 'ready') return ledgerRows.filter((r) => r.ready);
    if (ledgerFilter === 'open') return ledgerRows.filter((r) => !r.closed_week);
    if (ledgerFilter === 'closed') return ledgerRows.filter((r) => Boolean(r.closed_week));
    return ledgerRows;
  }

  function openQuickLogModal() {
    const agentOpts = Object.keys(tlCounts).length > 0 ? Object.keys(tlCounts) : ['agy'];
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>New Journal Entry</span>
          <button class="mv-icon-btn" id="ql-close">${ICONS.close}</button>
        </div>
        <div class="mv-modal-body">
          <div style="display:flex;gap:8px;">
            <label class="mv-field" style="flex:1;">
              <span>Assistant</span>
              <select class="mv-select" id="ql-agent">
                ${agentOpts.map((a) => `<option value="${esc(a)}" ${a === 'agy' ? 'selected' : ''}>${esc(a)}</option>`).join('')}
              </select>
            </label>
            <label class="mv-field" style="flex:1;">
              <span>Project</span>
              <select class="mv-select" id="ql-project">
                ${tlProjects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label class="mv-field">
            <span>Title</span>
            <input class="mv-input" id="ql-title" placeholder="Concise summary of work or decision" />
          </label>
          <label class="mv-field">
            <span>Notes (Markdown)</span>
            <textarea class="mv-textarea" id="ql-body" rows="6" placeholder="- Key outcome&#10;- Decision or next step"></textarea>
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="ql-cancel">Cancel</button>
          <button class="mv-btn primary" id="ql-submit">Save Entry</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector('#ql-close')?.addEventListener('click', close);
    backdrop.querySelector('#ql-cancel')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#ql-submit')?.addEventListener('click', async () => {
      const agent = (backdrop.querySelector('#ql-agent') as HTMLSelectElement).value;
      const project = (backdrop.querySelector('#ql-project') as HTMLSelectElement).value;
      const title = (backdrop.querySelector('#ql-title') as HTMLInputElement).value.trim();
      const body = (backdrop.querySelector('#ql-body') as HTMLTextAreaElement).value.trim();
      if (!title || !body) {
        cb.toast('Title and notes are required');
        return;
      }
      try {
        await cb.callTool('ui_quick_log', { agent, project, title, body });
        close();
        cb.toast('Journal entry saved');
        cb.onVaultMutated();
        await refreshAll();
      } catch (err) {
        cb.toast(`Failed: ${(err as Error).message}`);
      }
    });
  }

  function openRejectModal(prop: ProposalItem) {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>Dismiss Proposal</span>
          <button class="mv-icon-btn" id="rj-x">${ICONS.close}</button>
        </div>
        <div class="mv-modal-body">
          <div style="font-weight:600;">${esc(prop.title)}</div>
          <label class="mv-field">
            <span>Reason (optional)</span>
            <textarea class="mv-textarea" id="rj-reason" rows="3" placeholder="e.g. Already covered or not needed"></textarea>
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="rj-cancel">Cancel</button>
          <button class="mv-btn danger" id="rj-ok">Dismiss</button>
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
        close();
        mobileDetailOpen = false;
        cb.toast('Proposal dismissed');
        await refreshAll();
      } catch (err) {
        cb.toast(`Failed: ${(err as Error).message}`);
      }
    });
  }

  function openCreateProposalModal(prefill?: { title?: string; rationale?: string; promoteKey?: string }) {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>${prefill?.promoteKey ? 'Promote Insight to Proposal' : 'New Rule Proposal'}</span>
          <button class="mv-icon-btn" id="pm-x">${ICONS.close}</button>
        </div>
        <div class="mv-modal-body">
          <div style="display:flex;gap:8px;">
            <label class="mv-field" style="flex:2;">
              <span>Target Note</span>
              <select class="mv-select" id="pm-file">
                ${RULE_TARGETS.map((f) => `<option value="${esc(f)}">${esc(f)}</option>`).join('')}
                <option value="__custom__">Custom path...</option>
              </select>
            </label>
            <label class="mv-field" style="flex:1;">
              <span>Type</span>
              <select class="mv-select" id="pm-mode">
                <option value="append" selected>Append</option>
                <option value="patch">Patch</option>
              </select>
            </label>
          </div>
          <div id="pm-custom-wrap" style="display:none;">
            <label class="mv-field">
              <span>Custom Vault-Relative Path</span>
              <input class="mv-input" id="pm-custom-file" placeholder="e.g. 00-Agents/claude/adapter.md" style="font-family:var(--mono);" />
            </label>
          </div>
          <label class="mv-field">
            <span>Title</span>
            <input class="mv-input" id="pm-title" value="${esc(prefill?.title || '')}" placeholder="e.g. Prefer pure-Node helpers over shell scripts" />
          </label>
          <label class="mv-field">
            <span>Rationale</span>
            <textarea class="mv-textarea" id="pm-rat" rows="3" placeholder="Why should this rule or memory be added?">${esc(prefill?.rationale || '')}</textarea>
          </label>
          <div id="pm-find-wrap" style="display:none;">
            <label class="mv-field">
              <span>Find exact text</span>
              <textarea class="mv-textarea" id="pm-find" rows="2" style="font-family:var(--mono);"></textarea>
            </label>
          </div>
          <label class="mv-field">
            <span>Content to apply</span>
            <textarea class="mv-textarea" id="pm-body" rows="4" style="font-family:var(--mono);" placeholder="- New rule or preference..."></textarea>
          </label>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="pm-cancel">Cancel</button>
          <button class="mv-btn primary" id="pm-ok">Stage Proposal</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);
    const close = () => backdrop.remove();
    const fileSel = backdrop.querySelector('#pm-file') as HTMLSelectElement;
    const customWrap = backdrop.querySelector('#pm-custom-wrap') as HTMLElement;
    const modeSel = backdrop.querySelector('#pm-mode') as HTMLSelectElement;
    const findWrap = backdrop.querySelector('#pm-find-wrap') as HTMLElement;
    fileSel.addEventListener('change', () => {
      customWrap.style.display = fileSel.value === '__custom__' ? 'block' : 'none';
    });
    modeSel.addEventListener('change', () => {
      findWrap.style.display = modeSel.value === 'patch' ? 'block' : 'none';
    });
    backdrop.querySelector('#pm-x')?.addEventListener('click', close);
    backdrop.querySelector('#pm-cancel')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
    backdrop.querySelector('#pm-ok')?.addEventListener('click', async () => {
      const file =
        fileSel.value === '__custom__'
          ? (backdrop.querySelector('#pm-custom-file') as HTMLInputElement).value.trim()
          : fileSel.value;
      const mode = modeSel.value;
      const title = (backdrop.querySelector('#pm-title') as HTMLInputElement).value.trim();
      const rationale = (backdrop.querySelector('#pm-rat') as HTMLTextAreaElement).value.trim();
      const find = (backdrop.querySelector('#pm-find') as HTMLTextAreaElement).value;
      const body = (backdrop.querySelector('#pm-body') as HTMLTextAreaElement).value;
      if (!file || !title || !rationale || !body.trim()) {
        cb.toast('Target path, title, rationale, and content are required');
        return;
      }
      try {
        await cb.callTool('ui_create_proposal', {
          file,
          mode,
          title,
          rationale,
          find: mode === 'patch' ? find : '',
          replace: mode === 'patch' ? body : '',
          content: mode === 'append' ? body : '',
        });
        if (prefill?.promoteKey) {
          await cb.callTool('ui_dispose_candidate', { key: prefill.promoteKey, state: 'promoted', week: currentWeek, note: title });
        }
        close();
        subTab = 'proposals';
        propStatus = 'pending';
        cb.toast('Proposal staged in Review');
        await refreshAll();
      } catch (err) {
        cb.toast(`Failed: ${(err as Error).message}`);
      }
    });
  }

  function openPromoteModal(cand: CandidateRow) {
    const notesText = (cand.notes || []).map((n) => `- ${n.date}: ${n.note}`).join('\n');
    openCreateProposalModal({
      title: `Update: ${cand.key}`,
      rationale: `Topic "${cand.key}" appeared ${cand.count} times over ${cand.span_days} days:\n${notesText}`,
      promoteKey: cand.key,
    });
  }

  function renderQueueList(): string {
    if (subTab === 'proposals') {
      if (proposals.length === 0) {
        return `<div class="mv-empty" style="padding:28px 14px;">No ${esc(propStatus)} proposals</div>`;
      }
      return proposals
        .map(
          (p) => `
        <button class="mv-queue-item ${p.id === selectedPropId ? 'active' : ''}" data-sel-prop="${esc(p.id)}">
          <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
            <span class="mv-mut-dot ${p.status === 'pending' ? 'modified' : p.status === 'approved' ? 'added' : 'deleted'}"></span>
            <strong style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;">${esc(p.title)}</strong>
            <span class="mv-pill">${esc(p.agent)}</span>
          </div>
          <div style="font-family:var(--mono);font-size:11px;color:var(--fg-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;">
            ${esc(p.relPath)} · ${esc(p.mode)}
          </div>
        </button>
      `
        )
        .join('');
    }

    if (subTab === 'journal') {
      if (tlEntries.length === 0) {
        return '<div class="mv-empty" style="padding:28px 14px;">No journal entries in this range</div>';
      }
      return tlEntries
        .map((e) => {
          const key = `${e.relPath}:${e.line}`;
          return `
          <button class="mv-queue-item ${key === selectedJournalKey ? 'active' : ''}" data-sel-journal="${esc(key)}">
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
              <strong style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;">${esc(e.title)}</strong>
              <span class="mv-pill ${e.agent === 'agy' ? 'l0' : 'ok'}">${esc(e.agent)}</span>
            </div>
            <div style="font-size:11.5px;color:var(--fg-3);display:flex;gap:8px;">
              <span class="mv-num">${esc(e.date)}${e.time ? ` ${esc(e.time)}` : ''}</span>
              <span>${esc(e.project)}</span>
            </div>
          </button>
        `;
        })
        .join('');
    }

    const visible = getVisibleInsights();
    if (visible.length === 0) {
      return '<div class="mv-empty" style="padding:28px 14px;">No recurring topics</div>';
    }
    return visible
      .map(
        (c) => `
      <button class="mv-queue-item ${c.key === selectedInsightKey ? 'active' : ''}" data-sel-insight="${esc(c.key)}">
        <div style="display:flex;align-items:center;gap:6px;margin-bottom:3px;">
          <strong style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left;">${esc(c.key)}</strong>
          ${c.ready ? '<span class="mv-pill draft">Ready</span>' : `<span class="mv-pill mv-num">${c.count}×</span>`}
        </div>
        <div style="font-size:11.5px;color:var(--fg-3);" class="mv-num">${c.count} times · ${c.span_days}d span</div>
      </button>
    `
      )
      .join('');
  }

  function renderDetailPane(): string {
    if (subTab === 'proposals') {
      const p = proposals.find((x) => x.id === selectedPropId);
      if (!p) {
        return `
          <div class="mv-review-empty">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px;">No ${esc(propStatus)} proposals</div>
            <div style="color:var(--fg-3);max-width:360px;margin-bottom:14px;">AI assistants stage changes to <code>00-Core/</code> or <code>00-Agents/</code> here via <code>vault_propose</code> so you can inspect diffs before applying.</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;justify-content:center;">
              <button class="mv-btn sm primary" id="rv-new-prop-empty">+ New Proposal</button>
              <button class="mv-btn sm" id="rv-go-journal">Open Journal →</button>
            </div>
          </div>
        `;
      }
      return `
        <div class="mv-review-detail-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button class="mv-btn sm mv-mobile-only" id="rv-back">← Back</button>
            <strong style="font-size:15px;">${esc(p.title)}</strong>
            <span class="mv-pill ${p.status === 'pending' ? 'warn' : p.status === 'approved' ? 'ok' : 'draft'}">${esc(p.status)}</span>
            <span class="mv-pill l0">${esc(p.agent)}</span>
            ${p.stale ? '<span class="mv-pill warn">File changed</span>' : ''}
          </div>
          <div style="font-family:var(--mono);font-size:12px;color:var(--fg-3);margin-top:4px;">${esc(p.relPath)} · mode: ${esc(p.mode)}</div>
        </div>
        <div class="mv-review-detail-body">
          <div class="mv-card">
            <div style="font-size:12px;font-weight:600;color:var(--fg-2);margin-bottom:4px;">Rationale</div>
            <div style="white-space:pre-wrap;">${esc(p.rationale)}</div>
          </div>
          ${p.applyError ? `<div class="mv-banner danger" style="border-radius:8px;">Cannot apply: ${esc(p.applyError)}</div>` : ''}
          ${
            p.diffLines && p.diffLines.length > 0
              ? `
            <div class="mv-card">
              <div style="font-size:12px;font-weight:600;color:var(--fg-2);margin-bottom:8px;">Proposed Changes</div>
              <div class="mv-graph-diff-box" style="max-height:360px;">
                ${p.diffLines.map((d) => `<div class="mv-diff-line ${d.type}">${esc(d.text)}</div>`).join('')}
              </div>
            </div>
          `
              : ''
          }
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="mv-btn" id="rv-prop-open">${ICONS.arrowUpRight} Open in Vault</button>
            ${
              p.status === 'pending'
                ? `
              <button class="mv-btn primary" id="rv-prop-approve" ${!p.applicable ? 'disabled' : ''}>Approve &amp; Apply</button>
              <button class="mv-btn danger" id="rv-prop-reject">Dismiss</button>
            `
                : `<button class="mv-btn" id="rv-prop-del">Delete Record</button>`
            }
          </div>
        </div>
      `;
    }

    if (subTab === 'journal') {
      const entry = tlEntries.find((e) => `${e.relPath}:${e.line}` === selectedJournalKey);
      if (!entry) {
        return `
          <div class="mv-review-empty">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px;">Daily Journal</div>
            <div style="color:var(--fg-3);margin-bottom:14px;">Select an entry or write a new daily log.</div>
            <button class="mv-btn primary sm" id="rv-new-log">+ New Journal Entry</button>
          </div>
        `;
      }
      return `
        <div class="mv-review-detail-head">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button class="mv-btn sm mv-mobile-only" id="rv-back">← Back</button>
            <strong style="font-size:15px;">${esc(entry.title)}</strong>
            <span class="mv-pill ${entry.agent === 'agy' ? 'l0' : 'ok'}">${esc(entry.agent)}</span>
            <span class="mv-pill">${esc(entry.project)}</span>
          </div>
          <div style="font-family:var(--mono);font-size:12px;color:var(--fg-3);margin-top:4px;">
            ${esc(entry.date)}${entry.time ? ` ${esc(entry.time)}` : ''} · ${esc(entry.relPath)}:${entry.line}
          </div>
        </div>
        <div class="mv-review-detail-body">
          <div class="mv-code-box" style="max-height:none;line-height:1.7;">${esc(entry.body)}</div>
          <div style="display:flex;gap:8px;">
            <button class="mv-btn primary" id="rv-j-open">${ICONS.arrowUpRight} Open in Vault</button>
            <button class="mv-btn" id="rv-new-log">+ New Entry</button>
          </div>
        </div>
      `;
    }

    const cand = getVisibleInsights().find((c) => c.key === selectedInsightKey);
    if (!cand) {
      return '<div class="mv-review-empty"><div style="color:var(--fg-3);">No recurring insights in this view.</div></div>';
    }
    return `
      <div class="mv-review-detail-head">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <button class="mv-btn sm mv-mobile-only" id="rv-back">← Back</button>
          <strong style="font-size:15px;">${esc(cand.key)}</strong>
          ${cand.ready ? '<span class="mv-pill draft">Ready to Promote</span>' : '<span class="mv-pill">Watching</span>'}
          ${cand.source === 'auto' ? '<span class="mv-pill l0">Auto-mined</span>' : ''}
        </div>
        <div class="mv-num" style="font-size:12px;color:var(--fg-3);margin-top:4px;">
          Seen ${cand.count} times across ${cand.span_days} days (${esc(cand.first_seen || '?')} → ${esc(cand.last_seen || '?')})
        </div>
      </div>
      <div class="mv-review-detail-body">
        ${
          cand.notes && cand.notes.length > 0
            ? `
          <div class="mv-card">
            <div style="font-size:12px;font-weight:600;color:var(--fg-2);margin-bottom:8px;">Evidence Logs (click to open in Vault)</div>
            <div style="display:flex;flex-direction:column;gap:6px;">
              ${cand.notes
                .map((n) =>
                  n.relPath
                    ? `<button class="mv-evidence-link" data-ins-open="${esc(n.relPath)}" data-ins-line="${n.line || 1}">
                        <span class="mv-num" style="color:var(--fg-3);">${esc(n.date)}</span>
                        <span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(n.note)}</span>
                        <span style="font-family:var(--mono);font-size:11px;color:var(--accent);">${esc(n.relPath)}:${n.line || 1}</span>
                      </button>`
                    : `<div style="font-size:12.5px;"><span class="mv-num" style="color:var(--fg-3);">${esc(n.date)}</span> — ${esc(n.note)}</div>`
                )
                .join('')}
            </div>
          </div>
        `
            : ''
        }
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button class="mv-btn primary" id="rv-ins-promote">Create Suggestion</button>
          <button class="mv-btn warn" id="rv-ins-defer">Snooze</button>
          <button class="mv-btn danger" id="rv-ins-close">Archive</button>
        </div>
      </div>
    `;
  }

  function render() {
    container.innerHTML = `
      <div class="mv-review-layout ${mobileDetailOpen ? 'detail-open' : ''}">
        <aside class="mv-review-list-pane">
          <div class="mv-review-list-head">
            <div class="mv-tabs" style="width:100%;">
              <button class="mv-tab ${subTab === 'proposals' ? 'active' : ''}" data-rv-tab="proposals" style="flex:1;justify-content:center;">
                Proposals ${pendingCount > 0 ? `<span class="mv-pill draft mv-num">${pendingCount}</span>` : ''}
                ${infoTipHtml('tip-rv-prop', 'About Proposals', 'Staged edits to 00-Core/ or 00-Agents/ rules submitted by AI agents or yourself. Inspect the diff, then Approve & Apply or Dismiss.')}
              </button>
              <button class="mv-tab ${subTab === 'journal' ? 'active' : ''}" data-rv-tab="journal" style="flex:1;justify-content:center;">
                Journal
                ${infoTipHtml('tip-rv-journal', 'About Journal', 'Chronological cross-agent session logs from 01-Daily/. Use + Log to record decisions or work summaries.')}
              </button>
              <button class="mv-tab ${subTab === 'insights' ? 'active' : ''}" data-rv-tab="insights" style="flex:1;justify-content:center;">
                Insights ${readyCount > 0 ? `<span class="mv-pill warn mv-num">${readyCount}</span>` : ''}
                ${infoTipHtml('tip-rv-insights', 'About Insights', 'Automatically mines 01-Daily/ for recurring projects, #tags, and rule/pitfall signals. Promote recurring patterns into permanent 00-Core/ rules.')}
              </button>
            </div>
            <div class="mv-review-filters">
              ${
                subTab === 'proposals'
                  ? `
                <select class="mv-select" id="rv-prop-status" style="flex:1;">
                  <option value="pending" ${propStatus === 'pending' ? 'selected' : ''}>Pending</option>
                  <option value="approved" ${propStatus === 'approved' ? 'selected' : ''}>Approved</option>
                  <option value="rejected" ${propStatus === 'rejected' ? 'selected' : ''}>Dismissed</option>
                  <option value="all" ${propStatus === 'all' ? 'selected' : ''}>All</option>
                </select>
                <button class="mv-btn sm primary" id="rv-prop-new">+ New</button>
              `
                  : subTab === 'journal'
                    ? `
                <select class="mv-select" id="rv-tl-days" style="flex:1;">
                  <option value="7" ${tlDays === 7 ? 'selected' : ''}>7 days</option>
                  <option value="30" ${tlDays === 30 ? 'selected' : ''}>30 days</option>
                  <option value="90" ${tlDays === 90 ? 'selected' : ''}>90 days</option>
                  <option value="0" ${tlDays === 0 ? 'selected' : ''}>All</option>
                </select>
                <button class="mv-btn sm primary" id="rv-tl-add">+ Log</button>
              `
                    : `
                <select class="mv-select" id="rv-ld-filter" style="flex:1;">
                  <option value="all" ${ledgerFilter === 'all' ? 'selected' : ''}>All</option>
                  <option value="ready" ${ledgerFilter === 'ready' ? 'selected' : ''}>Ready</option>
                  <option value="open" ${ledgerFilter === 'open' ? 'selected' : ''}>Watching</option>
                  <option value="closed" ${ledgerFilter === 'closed' ? 'selected' : ''}>Archived</option>
                </select>
                <select class="mv-select" id="rv-ins-days" style="width:74px;">
                  <option value="14" ${insightDays === 14 ? 'selected' : ''}>14d</option>
                  <option value="30" ${insightDays === 30 ? 'selected' : ''}>30d</option>
                  <option value="90" ${insightDays === 90 ? 'selected' : ''}>90d</option>
                </select>
                <button class="mv-btn sm" id="rv-ins-rescan" title="Rescan 01-Daily/">${ICONS.refresh}</button>
              `
              }
            </div>
          </div>
          <div class="mv-review-queue">${renderQueueList()}</div>
        </aside>

        <section class="mv-review-detail-pane">${renderDetailPane()}</section>
      </div>
    `;

    container.querySelectorAll('[data-rv-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        subTab = btn.getAttribute('data-rv-tab') as typeof subTab;
        mobileDetailOpen = false;
        render();
      });
    });

    container.querySelector('#rv-prop-status')?.addEventListener('change', (e) => {
      propStatus = (e.target as HTMLSelectElement).value;
      void refreshAll();
    });
    container.querySelector('#rv-tl-days')?.addEventListener('change', (e) => {
      tlDays = Number((e.target as HTMLSelectElement).value);
      void refreshAll();
    });
    container.querySelector('#rv-ld-filter')?.addEventListener('change', (e) => {
      ledgerFilter = (e.target as HTMLSelectElement).value;
      render();
    });
    container.querySelector('#rv-ins-days')?.addEventListener('change', (e) => {
      insightDays = Number((e.target as HTMLSelectElement).value);
      void refreshAll();
    });
    container.querySelector('#rv-ins-rescan')?.addEventListener('click', () => {
      void refreshAll();
      cb.toast('Rescanned daily logs');
    });

    container.querySelector('#rv-prop-new')?.addEventListener('click', () => openCreateProposalModal());
    container.querySelector('#rv-new-prop-empty')?.addEventListener('click', () => openCreateProposalModal());
    container.querySelector('#rv-tl-add')?.addEventListener('click', openQuickLogModal);
    container.querySelector('#rv-new-log')?.addEventListener('click', openQuickLogModal);
    container.querySelector('#rv-go-journal')?.addEventListener('click', () => {
      subTab = 'journal';
      render();
    });
    container.querySelector('#rv-back')?.addEventListener('click', () => {
      mobileDetailOpen = false;
      render();
    });

    container.querySelectorAll('[data-sel-prop]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedPropId = btn.getAttribute('data-sel-prop') || '';
        mobileDetailOpen = true;
        render();
      });
    });
    container.querySelectorAll('[data-sel-journal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedJournalKey = btn.getAttribute('data-sel-journal') || '';
        mobileDetailOpen = true;
        render();
      });
    });
    container.querySelectorAll('[data-sel-insight]').forEach((btn) => {
      btn.addEventListener('click', () => {
        selectedInsightKey = btn.getAttribute('data-sel-insight') || '';
        mobileDetailOpen = true;
        render();
      });
    });

    // Detail actions
    const curProp = proposals.find((p) => p.id === selectedPropId);
    container.querySelector('#rv-prop-open')?.addEventListener('click', () => {
      if (curProp) cb.openFile(curProp.relPath);
    });
    container.querySelector('#rv-prop-approve')?.addEventListener('click', async () => {
      if (!curProp) return;
      try {
        await cb.callTool('ui_approve_proposal', { id: curProp.id });
        mobileDetailOpen = false;
        cb.toast('Proposal applied');
        cb.onVaultMutated();
        await refreshAll();
      } catch (err) {
        cb.toast(`Apply failed: ${(err as Error).message}`);
      }
    });
    container.querySelector('#rv-prop-reject')?.addEventListener('click', () => {
      if (curProp) openRejectModal(curProp);
    });
    container.querySelector('#rv-prop-del')?.addEventListener('click', async () => {
      if (!curProp) return;
      await cb.callTool('ui_delete_proposal', { id: curProp.id });
      mobileDetailOpen = false;
      await refreshAll();
    });

    const curEntry = tlEntries.find((e) => `${e.relPath}:${e.line}` === selectedJournalKey);
    container.querySelector('#rv-j-open')?.addEventListener('click', () => {
      if (curEntry) cb.openFile(curEntry.relPath, curEntry.line);
    });

    container.querySelectorAll('[data-ins-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = btn.getAttribute('data-ins-open') || '';
        const ln = Number(btn.getAttribute('data-ins-line') || 1);
        if (p) cb.openFile(p, ln);
      });
    });

    const curCand = getVisibleInsights().find((c) => c.key === selectedInsightKey);
    container.querySelector('#rv-ins-promote')?.addEventListener('click', () => {
      if (curCand) openPromoteModal(curCand);
    });
    container.querySelector('#rv-ins-defer')?.addEventListener('click', async () => {
      if (!curCand) return;
      await cb.callTool('ui_dispose_candidate', { key: curCand.key, state: 'deferred', week: currentWeek });
      mobileDetailOpen = false;
      cb.toast('Snoozed');
      await refreshAll();
    });
    container.querySelector('#rv-ins-close')?.addEventListener('click', async () => {
      if (!curCand) return;
      await cb.callTool('ui_dispose_candidate', { key: curCand.key, state: 'closed', week: currentWeek });
      mobileDetailOpen = false;
      cb.toast('Archived');
      await refreshAll();
    });
  }

  return {
    refresh: () => void refreshAll(),
    openJournal: () => {
      subTab = 'journal';
      void refreshAll();
    },
    openNewJournalModal: openQuickLogModal,
  };
}
