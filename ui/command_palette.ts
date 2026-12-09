import { ICONS } from './icons.js';

export interface CommandPaletteCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onOpenFile: (relPath: string, line?: number) => void;
  onSwitchTab: (tab: 'vault' | 'graph' | 'review' | 'settings') => void;
  onNewNote: () => void;
  onNewJournal: () => void;
  onOpenOnboarding: () => void;
}

interface PaletteItem {
  id: string;
  kind: 'action' | 'note';
  title: string;
  subtitle: string;
  badge?: string;
  run: () => void;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createCommandPalette(cb: CommandPaletteCallbacks) {
  let backdrop: HTMLElement | null = null;
  let query = '';
  let activeIdx = 0;
  let searchSeq = 0;
  let searchTimer: number | null = null;
  let noteHits: PaletteItem[] = [];

  const QUICK_ACTIONS: PaletteItem[] = [
    {
      id: 'act-vault',
      kind: 'action',
      title: 'Go to Vault',
      subtitle: 'Browse and edit Markdown notes',
      badge: 'Tab',
      run: () => cb.onSwitchTab('vault'),
    },
    {
      id: 'act-graph',
      kind: 'action',
      title: 'Go to Graph (Memory Tree)',
      subtitle: 'Explore memory additions, edits, deletions & keywords',
      badge: 'Tab',
      run: () => cb.onSwitchTab('graph'),
    },
    {
      id: 'act-review',
      kind: 'action',
      title: 'Go to Review & Journal',
      subtitle: 'Approve proposals, read daily logs & recurring insights',
      badge: 'Tab',
      run: () => cb.onSwitchTab('review'),
    },
    {
      id: 'act-settings',
      kind: 'action',
      title: 'Go to Settings',
      subtitle: 'Vault path, startup L0 memory & guardrails',
      badge: 'Tab',
      run: () => cb.onSwitchTab('settings'),
    },
    {
      id: 'act-new-note',
      kind: 'action',
      title: 'New Note',
      subtitle: 'Create a Markdown note in Vault',
      badge: 'Create',
      run: () => cb.onNewNote(),
    },
    {
      id: 'act-new-journal',
      kind: 'action',
      title: 'New Journal Entry',
      subtitle: 'Append a structured entry to 01-Daily/',
      badge: 'Log',
      run: () => cb.onNewJournal(),
    },
    {
      id: 'act-setup',
      kind: 'action',
      title: 'Switch or Create Vault...',
      subtitle: 'Open the 3-step Vault setup wizard',
      badge: 'Setup',
      run: () => cb.onOpenOnboarding(),
    },
  ];

  function getVisibleItems(): PaletteItem[] {
    const q = query.trim().toLowerCase();
    const matchedActions = q
      ? QUICK_ACTIONS.filter((a) => a.title.toLowerCase().includes(q) || a.subtitle.toLowerCase().includes(q))
      : QUICK_ACTIONS;
    return [...noteHits, ...matchedActions];
  }

  function close() {
    if (searchTimer !== null) {
      window.clearTimeout(searchTimer);
      searchTimer = null;
    }
    backdrop?.remove();
    backdrop = null;
  }

  function renderResults() {
    if (!backdrop) return;
    const listEl = backdrop.querySelector('#cp-list') as HTMLElement | null;
    if (!listEl) return;
    const items = getVisibleItems();
    if (activeIdx >= items.length) activeIdx = Math.max(0, items.length - 1);

    if (items.length === 0) {
      listEl.innerHTML = '<div class="mv-empty" style="padding:24px;">No matching notes or commands</div>';
      return;
    }

    listEl.innerHTML = items
      .map(
        (it, idx) => `
      <button class="mv-cp-row ${idx === activeIdx ? 'active' : ''}" data-cp-idx="${idx}">
        <span class="mv-ico" style="color:${it.kind === 'note' ? 'var(--accent)' : 'var(--fg-3)'};">
          ${it.kind === 'note' ? ICONS.fileText : ICONS.sparkle}
        </span>
        <div style="flex:1;min-width:0;text-align:left;">
          <div style="font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.title)}</div>
          <div style="font-size:11.5px;color:var(--fg-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${esc(it.subtitle)}</div>
        </div>
        ${it.badge ? `<span class="mv-pill">${esc(it.badge)}</span>` : ''}
      </button>
    `
      )
      .join('');

    listEl.querySelectorAll('[data-cp-idx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const i = Number(btn.getAttribute('data-cp-idx'));
        const item = items[i];
        if (item) {
          close();
          item.run();
        }
      });
    });
  }

  async function runSearch(q: string) {
    const clean = q.trim();
    if (!clean) {
      noteHits = [];
      renderResults();
      return;
    }
    const seq = ++searchSeq;
    try {
      const res = await cb.callTool('ui_search', { query: clean, scope: 'all', limit: 12 });
      if (seq !== searchSeq) return;
      const hits = (res.items as Array<{ relPath: string; line: number; title: string; snippet: string; agent: string }>) || [];
      noteHits = hits.map((h, i) => ({
        id: `hit-${i}-${h.relPath}:${h.line}`,
        kind: 'note',
        title: h.title || h.relPath,
        subtitle: `${h.relPath}:${h.line} · ${h.snippet}`,
        badge: h.agent || 'note',
        run: () => cb.onOpenFile(h.relPath, h.line),
      }));
      activeIdx = 0;
      renderResults();
    } catch {
      // ignore transient search error
    }
  }

  function open(initialQuery = '') {
    if (backdrop) {
      const inp = backdrop.querySelector('#cp-input') as HTMLInputElement | null;
      inp?.focus();
      inp?.select();
      return;
    }
    query = initialQuery;
    activeIdx = 0;
    noteHits = [];

    backdrop = document.createElement('div');
    backdrop.className = 'mv-modal-backdrop';
    backdrop.innerHTML = `
      <div class="mv-cp-modal">
        <div class="mv-cp-input-row">
          <span style="color:var(--fg-3);display:inline-flex;">${ICONS.search}</span>
          <input class="mv-cp-input" id="cp-input" value="${esc(query)}" placeholder="Search notes, daily logs, or jump to command..." />
          <kbd class="mv-kbd">Esc</kbd>
        </div>
        <div class="mv-cp-list" id="cp-list"></div>
      </div>
    `;
    document.body.appendChild(backdrop);

    const inp = backdrop.querySelector('#cp-input') as HTMLInputElement;
    inp.focus();
    inp.select();
    renderResults();
    if (query.trim()) void runSearch(query);

    inp.addEventListener('input', () => {
      query = inp.value;
      activeIdx = 0;
      renderResults();
      if (searchTimer !== null) window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => void runSearch(query), 160);
    });

    inp.addEventListener('keydown', (e) => {
      const items = getVisibleItems();
      if (e.key === 'Escape') {
        e.preventDefault();
        close();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (items.length > 0) {
          activeIdx = (activeIdx + 1) % items.length;
          renderResults();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (items.length > 0) {
          activeIdx = (activeIdx - 1 + items.length) % items.length;
          renderResults();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const item = items[activeIdx];
        if (item) {
          close();
          item.run();
        }
      }
    });

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close();
    });
  }

  return { open, close };
}
