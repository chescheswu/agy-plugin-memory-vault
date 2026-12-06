export interface SearchHit {
  date: string;
  time: string;
  agent: string;
  project: string;
  relPath: string;
  title: string;
  line: number;
  snippet: string;
}

export interface TimelineEntry {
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

export interface TimelineCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  openFileAtLine: (relPath: string, line: number) => void;
  toast: (msg: string) => void;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createTimelineController(container: HTMLElement, cb: TimelineCallbacks) {
  let searchSeq = 0;
  let searchTimer: number | null = null;
  let searchQuery = '';
  let searchScope = 'all';
  let searchAgent = 'all';
  let searchProject = '';
  let searchDays = 0;
  let searchHits: SearchHit[] = [];
  let searchTotal = 0;
  let searchTruncated = false;

  let tlAgent = 'all';
  let tlProject = '';
  let tlDays = 30;
  let tlEntries: TimelineEntry[] = [];
  let tlProjects: string[] = ['MScGAH', 'COMP5511', 'COMP5541', 'AIH5501', 'AIH5571', 'AIH5904', 'AIH5035', 'CanvasBar', 'workflow', 'env', 'general'];
  let tlCounts: Record<string, number> = { agy: 0, workbuddy: 0, codebuddy: 0 };
  let expandedKeys = new Set<string>();

  async function runSearch() {
    const seq = ++searchSeq;
    const res = await cb.callTool('ui_search', {
      query: searchQuery,
      scope: searchScope,
      agent: searchAgent,
      project: searchProject,
      days: searchDays,
      limit: 80,
    });
    if (seq !== searchSeq) return;
    searchHits = (res.items as SearchHit[]) || [];
    searchTotal = Number(res.total || 0);
    searchTruncated = Boolean(res.truncated);
    render();
  }

  async function runTimeline() {
    const res = await cb.callTool('ui_daily_timeline', {
      agent: tlAgent,
      project: tlProject,
      days: tlDays,
      limit: 100,
    });
    tlEntries = (res.items as TimelineEntry[]) || [];
    if (Array.isArray(res.availableProjects) && res.availableProjects.length > 0) {
      tlProjects = res.availableProjects as string[];
    }
    if (res.agentCounts && typeof res.agentCounts === 'object') {
      tlCounts = res.agentCounts as Record<string, number>;
    }
    render();
  }

  function scheduleSearch() {
    if (searchTimer !== null) window.clearTimeout(searchTimer);
    searchTimer = window.setTimeout(() => {
      void runSearch();
    }, 220);
  }

  function openQuickLogModal() {
    const backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-modal">
        <div class="mv-modal-head">
          <span>+ 记一条日报 (vault_io.py log)</span>
          <button class="mv-icon-btn" id="ql-close">✕</button>
        </div>
        <div class="mv-modal-body">
          <div style="display:flex;gap:8px;">
            <label style="flex:1;">Agent<br/>
              <select class="mv-select" id="ql-agent" style="width:100%;margin-top:4px;">
                <option value="agy" selected>agy</option>
                <option value="workbuddy">workbuddy</option>
                <option value="codebuddy">codebuddy</option>
              </select>
            </label>
            <label style="flex:1;">Project 关键词<br/>
              <select class="mv-select" id="ql-project" style="width:100%;margin-top:4px;">
                ${tlProjects.map((p) => `<option value="${esc(p)}" ${p === 'workflow' ? 'selected' : ''}>${esc(p)}</option>`).join('')}
              </select>
            </label>
          </div>
          <label>主题标题（无需时间前缀）<br/>
            <input class="mv-input" id="ql-title" style="width:100%;margin-top:4px;" placeholder="例如：Memory Vault 插件验收完成" />
          </label>
          <label>正文（Markdown）<br/>
            <textarea class="mv-textarea" id="ql-body" rows="6" style="width:100%;margin-top:4px;" placeholder="- 事实 / 决策 / 待办"></textarea>
          </label>
          <div id="ql-preview" class="mv-code-box" style="display:none;"></div>
        </div>
        <div class="mv-modal-foot">
          <button class="mv-btn" id="ql-dryrun">Dry Run</button>
          <button class="mv-btn primary" id="ql-submit">Write Log</button>
        </div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const close = () => backdrop.remove();
    backdrop.querySelector('#ql-close')?.addEventListener('click', close);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });

    const getVals = () => ({
      agent: (backdrop.querySelector('#ql-agent') as HTMLSelectElement).value,
      project: (backdrop.querySelector('#ql-project') as HTMLSelectElement).value,
      title: (backdrop.querySelector('#ql-title') as HTMLInputElement).value.trim(),
      body: (backdrop.querySelector('#ql-body') as HTMLTextAreaElement).value.trim(),
    });

    const submitLog = async (dryRun: boolean) => {
      const vals = getVals();
      if (!vals.title || !vals.body) {
        cb.toast('请填写主题标题和正文');
        return;
      }
      const res = await cb.callTool('ui_quick_log', { ...vals, dryRun });
      const box = backdrop.querySelector('#ql-preview') as HTMLElement;
      box.style.display = 'block';
      box.textContent = String(res.message || '');
      if (res.ok && !dryRun) {
        cb.toast('日报写入成功');
        close();
        void runTimeline();
      }
    };

    backdrop.querySelector('#ql-dryrun')?.addEventListener('click', () => void submitLog(true));
    backdrop.querySelector('#ql-submit')?.addEventListener('click', () => void submitLog(false));
  }

  function render() {
    container.innerHTML = `
      <div class="mv-scroll-page"><div class="mv-page-inner">
        <div class="mv-card">
          <div class="mv-card-head">
            <strong>Vault Search</strong>
            <span class="mv-pill">${searchTotal} hits${searchTruncated ? ' (top 80 shown)' : ''}</span>
          </div>
          <div class="mv-filters">
            <input class="mv-input" id="mv-s-query" value="${esc(searchQuery)}" placeholder="Space-separated AND keywords..." style="min-width:240px;flex:1;" />
            <select class="mv-select" id="mv-s-scope">
              <option value="all" ${searchScope === 'all' ? 'selected' : ''}>Scope: All</option>
              <option value="daily" ${searchScope === 'daily' ? 'selected' : ''}>Daily Logs</option>
              <option value="core_reviews" ${searchScope === 'core_reviews' ? 'selected' : ''}>Core & Agents</option>
              <option value="legacy" ${searchScope === 'legacy' ? 'selected' : ''}>99-Legacy</option>
            </select>
            <select class="mv-select" id="mv-s-agent">
              <option value="all" ${searchAgent === 'all' ? 'selected' : ''}>Agent: All</option>
              <option value="agy" ${searchAgent === 'agy' ? 'selected' : ''}>agy</option>
              <option value="workbuddy" ${searchAgent === 'workbuddy' ? 'selected' : ''}>workbuddy</option>
              <option value="codebuddy" ${searchAgent === 'codebuddy' ? 'selected' : ''}>codebuddy</option>
              <option value="legacy" ${searchAgent === 'legacy' ? 'selected' : ''}>legacy</option>
            </select>
            <select class="mv-select" id="mv-s-days">
              <option value="0" ${searchDays === 0 ? 'selected' : ''}>Time: All</option>
              <option value="7" ${searchDays === 7 ? 'selected' : ''}>Last 7d</option>
              <option value="30" ${searchDays === 30 ? 'selected' : ''}>Last 30d</option>
              <option value="90" ${searchDays === 90 ? 'selected' : ''}>Last 90d</option>
            </select>
            <input class="mv-input" id="mv-s-project" value="${esc(searchProject)}" placeholder="Project filter" style="width:120px;" />
          </div>
          <div class="mv-list" style="margin-top:10px;max-height:280px;overflow-y:auto;">
            ${
              searchHits.length === 0
                ? '<div class="mv-empty">Type keywords or adjust filters to search the Vault</div>'
                : searchHits
                    .map(
                      (h, idx) => `
                  <div class="mv-hit-item" data-hit-idx="${idx}">
                    <div class="mv-hit-meta">
                      <span class="mv-pill">${esc(h.date)}${h.time ? ` ${esc(h.time)}` : ''}</span>
                      <span class="mv-pill l0">${esc(h.agent)}</span>
                      <span class="mv-pill">${esc(h.project)}</span>
                      <span style="font-family:var(--mono);">${esc(h.relPath)}:${h.line}</span>
                    </div>
                    <div style="font-weight:600;">${esc(h.title)}</div>
                    <div style="color:var(--fg-2);font-size:12px;">${esc(h.snippet)}</div>
                  </div>
                `
                    )
                    .join('')
            }
          </div>
        </div>

        <div class="mv-card">
          <div class="mv-card-head">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong>Multi-Agent Daily Timeline</strong>
              <span class="mv-pill l0">agy ${tlCounts.agy ?? 0}</span>
              <span class="mv-pill ok">workbuddy ${tlCounts.workbuddy ?? 0}</span>
              <span class="mv-pill">codebuddy ${tlCounts.codebuddy ?? 0}</span>
            </div>
            <div class="mv-filters">
              <select class="mv-select" id="mv-tl-agent">
                <option value="all" ${tlAgent === 'all' ? 'selected' : ''}>All Agents</option>
                <option value="agy" ${tlAgent === 'agy' ? 'selected' : ''}>agy</option>
                <option value="workbuddy" ${tlAgent === 'workbuddy' ? 'selected' : ''}>workbuddy</option>
                <option value="codebuddy" ${tlAgent === 'codebuddy' ? 'selected' : ''}>codebuddy</option>
              </select>
              <select class="mv-select" id="mv-tl-project">
                <option value="">All Projects</option>
                ${tlProjects.map((p) => `<option value="${esc(p)}" ${tlProject === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
              </select>
              <select class="mv-select" id="mv-tl-days">
                <option value="7" ${tlDays === 7 ? 'selected' : ''}>Last 7d</option>
                <option value="30" ${tlDays === 30 ? 'selected' : ''}>Last 30d</option>
                <option value="90" ${tlDays === 90 ? 'selected' : ''}>Last 90d</option>
                <option value="0" ${tlDays === 0 ? 'selected' : ''}>All</option>
              </select>
              <button class="mv-btn primary" id="mv-tl-new">+ Log Entry</button>
            </div>
          </div>
          <div class="mv-list">
            ${
              tlEntries.length === 0
                ? '<div class="mv-empty">No matching daily entries</div>'
                : tlEntries
                    .map((item, idx) => {
                      const key = `${item.relPath}:${item.line}`;
                      const expanded = expandedKeys.has(key);
                      return `
                        <div class="mv-hit-item" style="cursor:default;">
                          <div class="mv-hit-meta">
                            <span class="mv-pill">${esc(item.date)}${item.time ? ` ${esc(item.time)}` : ''}</span>
                            <span class="mv-pill ${item.agent === 'agy' ? 'l0' : item.agent === 'workbuddy' ? 'ok' : ''}">${esc(item.agent)}</span>
                            <span class="mv-pill">${esc(item.project)}</span>
                            <span style="font-family:var(--mono);">${esc(item.relPath)}:${item.line}</span>
                            <span style="margin-left:auto;display:flex;gap:6px;">
                              <button class="mv-btn sm" data-tl-toggle="${idx}">${expanded ? 'Collapse' : 'Expand'}</button>
                              <button class="mv-btn sm" data-tl-open="${idx}">Open</button>
                            </span>
                          </div>
                          <div style="font-weight:600;margin-bottom:3px;">${esc(item.title)}</div>
                          ${
                            expanded
                              ? `<div class="mv-code-box" style="margin-top:6px;">${esc(item.body)}</div>`
                              : `<div style="color:var(--fg-2);font-size:12px;">${esc(item.excerpt)}</div>`
                          }
                        </div>
                      `;
                    })
                    .join('')
            }
          </div>
        </div>
      </div></div>
    `;

    const qInput = container.querySelector('#mv-s-query') as HTMLInputElement | null;
    qInput?.addEventListener('input', () => {
      searchQuery = qInput.value;
      scheduleSearch();
    });
    container.querySelector('#mv-s-scope')?.addEventListener('change', (e) => {
      searchScope = (e.target as HTMLSelectElement).value;
      void runSearch();
    });
    container.querySelector('#mv-s-agent')?.addEventListener('change', (e) => {
      searchAgent = (e.target as HTMLSelectElement).value;
      void runSearch();
    });
    container.querySelector('#mv-s-days')?.addEventListener('change', (e) => {
      searchDays = Number((e.target as HTMLSelectElement).value);
      void runSearch();
    });
    const pInput = container.querySelector('#mv-s-project') as HTMLInputElement | null;
    pInput?.addEventListener('input', () => {
      searchProject = pInput.value;
      scheduleSearch();
    });

    container.querySelectorAll('[data-hit-idx]').forEach((el) => {
      el.addEventListener('click', () => {
        const idx = Number(el.getAttribute('data-hit-idx'));
        const hit = searchHits[idx];
        if (hit) cb.openFileAtLine(hit.relPath, hit.line);
      });
    });

    container.querySelector('#mv-tl-agent')?.addEventListener('change', (e) => {
      tlAgent = (e.target as HTMLSelectElement).value;
      void runTimeline();
    });
    container.querySelector('#mv-tl-project')?.addEventListener('change', (e) => {
      tlProject = (e.target as HTMLSelectElement).value;
      void runTimeline();
    });
    container.querySelector('#mv-tl-days')?.addEventListener('change', (e) => {
      tlDays = Number((e.target as HTMLSelectElement).value);
      void runTimeline();
    });
    container.querySelector('#mv-tl-new')?.addEventListener('click', openQuickLogModal);

    container.querySelectorAll('[data-tl-toggle]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-tl-toggle'));
        const item = tlEntries[idx];
        if (!item) return;
        const key = `${item.relPath}:${item.line}`;
        if (expandedKeys.has(key)) expandedKeys.delete(key);
        else expandedKeys.add(key);
        render();
      });
    });
    container.querySelectorAll('[data-tl-open]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.getAttribute('data-tl-open'));
        const item = tlEntries[idx];
        if (item) cb.openFileAtLine(item.relPath, item.line);
      });
    });
  }

  return {
    setQuery(q: string) {
      searchQuery = q;
      void runSearch();
    },
    refresh() {
      void runSearch();
      void runTimeline();
    },
    render,
  };
}
