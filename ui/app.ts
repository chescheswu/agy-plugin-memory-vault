import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { createCommandPalette } from './command_palette.js';
import {
  createMarkdownEditor,
  extractFrontmatterClient,
  type MarkdownEditorHandle,
  renderMarkdownPreview,
} from './editor.js';
import { createHooksPanelController } from './hooks_panel.js';
import { ICONS } from './icons.js';
import { createMemoryTreeController } from './memory_tree.js';
import { createOnboardingController } from './onboarding.js';
import { createReviewPanelController } from './review_panel.js';
import { infoTipHtml, initInfoTooltips } from './tooltip.js';

interface TreeNode {
  kind: 'dir' | 'file';
  name: string;
  relPath: string;
  zone: string;
  defaultReadOnly: boolean;
  isL0?: boolean;
  hasDraft?: boolean;
  children?: TreeNode[];
}

interface ActiveDoc {
  relPath: string;
  content: string;
  diskContent: string;
  sha256: string;
  zone: string;
  defaultReadOnly: boolean;
  unlocked: boolean;
  notice: string;
  dirty: boolean;
  draftNotice: { updatedAt: string; content: string } | null;
  conflict: { diskContent: string; diskSha256: string; message: string } | null;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const app = new App({ name: 'Memory Vault', version: '2.0.0' }, {});

const isMobile = () => window.innerWidth < 768;

let activeTab: 'vault' | 'graph' | 'review' | 'settings' = 'vault';
let includeTools = false;
let treeData: TreeNode[] = [];
let l0Paths: string[] = [];
let expandedDirs = new Set<string>(['00-Core', '00-Agents', '01-Daily', '02-Reviews']);
let viewMode: 'source' | 'split' | 'preview' = 'preview';
let showSidebar = true;
let mobileSidebarOpen = false;
let draftCount = 0;
let sidebarWidth = 256;

let activeDoc: ActiveDoc | null = null;
let editorHandle: MarkdownEditorHandle | null = null;
let draftTimer: number | null = null;
let previewTimer: number | null = null;

let rootEl: HTMLElement;
let vaultContainer: HTMLElement;
let graphContainer: HTMLElement;
let reviewContainer: HTMLElement;
let settingsContainer: HTMLElement;
let onboardingOverlay: HTMLElement;

let memoryTreeCtrl: ReturnType<typeof createMemoryTreeController>;
let reviewCtrl: ReturnType<typeof createReviewPanelController>;
let hooksCtrl: ReturnType<typeof createHooksPanelController>;
let commandPalette: ReturnType<typeof createCommandPalette>;

function showToast(msg: string) {
  document.querySelectorAll('.mv-toast').forEach((el) => el.remove());
  const el = document.createElement('div');
  el.className = 'mv-toast';
  el.textContent = msg;
  document.body.appendChild(el);
  window.setTimeout(() => el.remove(), 2800);
}

async function callServerTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await app.callServerTool({ name, arguments: args });
  if (res.isError) {
    const text = res.content?.map((c) => (c.type === 'text' ? c.text : '')).join('\n') || 'Tool error';
    throw new Error(text);
  }
  return (res.structuredContent as Record<string, unknown>) || {};
}

function applyThemeContext(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if ((ctx.styles as { fonts?: unknown } | undefined)?.fonts) {
    applyHostFonts((ctx.styles as { fonts: Parameters<typeof applyHostFonts>[0] }).fonts);
  }
}

async function loadTree() {
  const res = await callServerTool('ui_list_tree', { includeTools });
  treeData = (res.tree as TreeNode[]) || [];
  l0Paths = (res.l0Paths as string[]) || [];
  draftCount = Number(res.draftCount || 0);
  updateTopCounters();
  if (activeTab === 'vault') renderTreeOnly();
}

function updateTopCounters() {
  const badge = document.querySelector('#mv-draft-badge') as HTMLElement | null;
  if (badge) {
    badge.textContent = `Drafts ${draftCount}`;
    badge.style.display = draftCount > 0 ? 'inline-block' : 'none';
  }
}

async function openFile(relPath: string, targetLine = 0) {
  try {
    const data = await callServerTool('ui_read_file', { relPath });
    const draft = data.draft as { content: string; updatedAt: string } | null;
    const diskContent = String(data.content || '');
    const initialContent = draft && draft.content !== diskContent ? draft.content : diskContent;

    activeDoc = {
      relPath: String(data.relPath),
      content: initialContent,
      diskContent,
      sha256: String(data.sha256),
      zone: String(data.zone),
      defaultReadOnly: Boolean(data.defaultReadOnly),
      unlocked: false,
      notice: String(data.notice || ''),
      dirty: initialContent !== diskContent,
      draftNotice: draft && draft.content !== diskContent ? { updatedAt: draft.updatedAt, content: draft.content } : null,
      conflict: null,
    };

    const parts = activeDoc.relPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      expandedDirs.add(parts.slice(0, i).join('/'));
    }

    if (isMobile()) {
      mobileSidebarOpen = false;
      if (viewMode === 'split') viewMode = 'preview';
    }
    switchTab('vault');
    renderVaultArea();
    if (editorHandle && targetLine > 0) {
      editorHandle.scrollToLine(targetLine);
    }
  } catch (err) {
    showToast(`Failed to open note: ${(err as Error).message}`);
  }
}

async function saveCurrentFile(forceOverwrite = false) {
  if (!activeDoc) return;
  if (activeDoc.defaultReadOnly && !activeDoc.unlocked) {
    showToast('This note is read-only. Click Unlock Editing first.');
    return;
  }
  if (!activeDoc.content.trim()) {
    showToast('Note content cannot be empty.');
    return;
  }

  try {
    const res = await callServerTool('ui_save_file', {
      relPath: activeDoc.relPath,
      content: activeDoc.content,
      expectSha256: activeDoc.sha256,
      unlockReadOnly: activeDoc.unlocked,
      forceOverwrite,
    });
    if (res.conflict) {
      activeDoc.conflict = {
        diskContent: String(res.diskContent || ''),
        diskSha256: String(res.diskSha256 || ''),
        message: String(res.message || 'Note changed elsewhere'),
      };
      renderVaultArea();
      return;
    }
    if (!res.ok) {
      showToast(`Failed to save: ${String(res.message || 'Unknown error')}`);
      return;
    }
    activeDoc.sha256 = String(res.sha256);
    activeDoc.diskContent = activeDoc.content;
    activeDoc.dirty = false;
    activeDoc.draftNotice = null;
    activeDoc.conflict = null;
    showToast(`Saved ${activeDoc.relPath}`);
    void loadTree();
    renderVaultArea();
  } catch (err) {
    showToast(`Failed to save: ${(err as Error).message}`);
  }
}

function scheduleDraftSave() {
  if (!activeDoc) return;
  if (draftTimer !== null) window.clearTimeout(draftTimer);
  const docRef = activeDoc;
  draftTimer = window.setTimeout(async () => {
    if (!activeDoc || activeDoc.relPath !== docRef.relPath) return;
    if (activeDoc.content === activeDoc.diskContent) return;
    try {
      await callServerTool('ui_save_draft', {
        relPath: activeDoc.relPath,
        content: activeDoc.content,
        baseSha256: activeDoc.sha256,
      });
      void loadTree();
    } catch {
      // ignore transient draft error
    }
  }, 800);
}

async function discardDraftForActive() {
  if (!activeDoc) return;
  await callServerTool('ui_discard_draft', { relPath: activeDoc.relPath });
  activeDoc.content = activeDoc.diskContent;
  activeDoc.dirty = false;
  activeDoc.draftNotice = null;
  showToast('Discarded unsaved edits');
  void loadTree();
  renderVaultArea();
}

function openSimpleModal(opts: {
  title: string;
  bodyHtml: string;
  confirmText: string;
  danger?: boolean;
  onConfirm: (modal: HTMLElement) => Promise<void> | void;
}) {
  const backdrop = document.createElement('div');
  backdrop.className = 'mv-modal-backdrop';
  backdrop.innerHTML = `
    <div class="mv-modal">
      <div class="mv-modal-head">
        <span>${esc(opts.title)}</span>
        <button class="mv-icon-btn" id="md-close">✕</button>
      </div>
      <div class="mv-modal-body">${opts.bodyHtml}</div>
      <div class="mv-modal-foot">
        <button class="mv-btn" id="md-cancel">Cancel</button>
        <button class="mv-btn ${opts.danger ? 'danger' : 'primary'}" id="md-ok">${esc(opts.confirmText)}</button>
      </div>
    </div>
  `;
  document.body.appendChild(backdrop);
  const close = () => backdrop.remove();
  backdrop.querySelector('#md-close')?.addEventListener('click', close);
  backdrop.querySelector('#md-cancel')?.addEventListener('click', close);
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('#md-ok')?.addEventListener('click', async () => {
    await opts.onConfirm(backdrop);
    close();
  });
}

function openDiffModal(diskText: string, localText: string) {
  const dLines = diskText.split('\n');
  const lLines = localText.split('\n');
  const max = Math.max(dLines.length, lLines.length);
  const diffRows: string[] = [];
  for (let i = 0; i < max; i += 1) {
    const a = dLines[i];
    const b = lLines[i];
    if (a === b) continue;
    if (a !== undefined) diffRows.push(`- [Saved:${i + 1}] ${a}`);
    if (b !== undefined) diffRows.push(`+ [Yours:${i + 1}] ${b}`);
  }
  openSimpleModal({
    title: 'Compare Changes (Saved vs. Yours)',
    bodyHtml: `<div class="mv-code-box">${esc(diffRows.join('\n') || '(No differences)')}</div>`,
    confirmText: 'Close',
    onConfirm: () => {},
  });
}

function renderTreeNodes(nodes: TreeNode[]): string {
  return nodes
    .map((n) => {
      if (n.kind === 'dir') {
        const isOpen = expandedDirs.has(n.relPath);
        return `
          <div>
            <div class="mv-tree-row" data-dir="${esc(n.relPath)}">
              ${isOpen ? ICONS.chevronDown : ICONS.chevronRight}
              ${isOpen ? ICONS.folderOpen : ICONS.folder}
              <span class="mv-tree-name">${esc(n.name)}</span>
              ${n.defaultReadOnly ? '<span class="mv-pill ro">RO</span>' : ''}
              <span class="mv-tree-actions">
                <button class="mv-icon-btn" title="New File" data-new-file="${esc(n.relPath)}">${ICONS.filePlus}</button>
                <button class="mv-icon-btn" title="New Folder" data-new-dir="${esc(n.relPath)}">${ICONS.folderPlus}</button>
              </span>
            </div>
            ${isOpen && n.children ? `<div class="mv-tree-children">${renderTreeNodes(n.children)}</div>` : ''}
          </div>
        `;
      }
      const isActive = activeDoc?.relPath === n.relPath;
      return `
        <div class="mv-tree-row ${isActive ? 'active' : ''}" data-file="${esc(n.relPath)}">
          ${ICONS.fileText}
          <span class="mv-tree-name">${esc(n.name)}</span>
          ${n.isL0 ? '<span class="mv-pill l0">L0</span>' : ''}
          ${n.hasDraft ? '<span class="mv-pill draft">Draft</span>' : ''}
          ${n.defaultReadOnly ? '<span class="mv-pill ro">RO</span>' : ''}
          <span class="mv-tree-actions">
            <button class="mv-icon-btn" title="Rename" data-ren="${esc(n.relPath)}">${ICONS.edit}</button>
            <button class="mv-icon-btn" title="Move to Trash" data-trash="${esc(n.relPath)}" data-isl0="${n.isL0 ? '1' : '0'}">${ICONS.trash}</button>
          </span>
        </div>
      `;
    })
    .join('');
}

function bindTreeEvents(treeRoot: HTMLElement) {
  treeRoot.querySelectorAll('[data-dir]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      const p = el.getAttribute('data-dir')!;
      if (expandedDirs.has(p)) expandedDirs.delete(p);
      else expandedDirs.add(p);
      renderTreeOnly();
    });
  });

  treeRoot.querySelectorAll('[data-file]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return;
      void openFile(el.getAttribute('data-file')!);
    });
  });

  treeRoot.querySelectorAll('[data-new-file]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const parentRelDir = btn.getAttribute('data-new-file') || '';
      openSimpleModal({
        title: `New Note (${parentRelDir || '/'})`,
        bodyHtml: `<input class="mv-input" id="nf-name" placeholder="e.g. notes.md" style="width:100%;" />`,
        confirmText: 'Create',
        onConfirm: async (m) => {
          const name = (m.querySelector('#nf-name') as HTMLInputElement).value.trim();
          if (!name) return;
          try {
            const res = await callServerTool('ui_create_entry', { parentRelDir, name, kind: 'file' });
            await loadTree();
            await openFile(String(res.relPath));
          } catch (err) {
            showToast(`Failed to create: ${(err as Error).message}`);
          }
        },
      });
    });
  });

  treeRoot.querySelectorAll('[data-new-dir]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const parentRelDir = btn.getAttribute('data-new-dir') || '';
      openSimpleModal({
        title: `New Folder (${parentRelDir || '/'})`,
        bodyHtml: `<input class="mv-input" id="nd-name" placeholder="Folder name" style="width:100%;" />`,
        confirmText: 'Create',
        onConfirm: async (m) => {
          const name = (m.querySelector('#nd-name') as HTMLInputElement).value.trim();
          if (!name) return;
          try {
            await callServerTool('ui_create_entry', { parentRelDir, name, kind: 'dir' });
            expandedDirs.add(parentRelDir ? `${parentRelDir}/${name}` : name);
            await loadTree();
          } catch (err) {
            showToast(`Failed to create: ${(err as Error).message}`);
          }
        },
      });
    });
  });

  treeRoot.querySelectorAll('[data-ren]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const relPath = btn.getAttribute('data-ren')!;
      const curName = relPath.split('/').pop() || '';
      openSimpleModal({
        title: `Rename ${relPath}`,
        bodyHtml: `<input class="mv-input" id="rn-name" value="${esc(curName)}" style="width:100%;" />`,
        confirmText: 'Rename',
        onConfirm: async (m) => {
          const newName = (m.querySelector('#rn-name') as HTMLInputElement).value.trim();
          if (!newName || newName === curName) return;
          try {
            const res = await callServerTool('ui_rename_entry', {
              relPath,
              newName,
              unlockReadOnly: activeDoc?.relPath === relPath ? activeDoc.unlocked : false,
            });
            await loadTree();
            if (activeDoc?.relPath === relPath) {
              await openFile(String(res.newRelPath));
            }
          } catch (err) {
            showToast(`Failed to rename: ${(err as Error).message}`);
          }
        },
      });
    });
  });

  treeRoot.querySelectorAll('[data-trash]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const relPath = btn.getAttribute('data-trash')!;
      const isL0 = btn.getAttribute('data-isl0') === '1';
      openSimpleModal({
        title: 'Move to Trash',
        bodyHtml: `
          <div>Move <code>${esc(relPath)}</code> to the Trash?</div>
          ${isL0 ? '<div class="mv-banner danger" style="margin-top:8px;">Note: This file is in your Startup Notes list. Removing it will stop it from loading at startup.</div>' : ''}
        `,
        confirmText: 'Move to Trash',
        danger: true,
        onConfirm: async () => {
          try {
            await callServerTool('ui_trash_entry', {
              relPath,
              unlockReadOnly: activeDoc?.relPath === relPath ? activeDoc.unlocked : false,
            });
            if (activeDoc?.relPath === relPath) activeDoc = null;
            showToast(`Moved to Trash: ${relPath}`);
            await loadTree();
            renderVaultArea();
          } catch (err) {
            showToast(`Action failed: ${(err as Error).message}`);
          }
        },
      });
    });
  });
}

function renderTreeOnly() {
  const treeEl = vaultContainer.querySelector('#mv-tree-scroll') as HTMLElement | null;
  if (!treeEl) return;
  treeEl.innerHTML = renderTreeNodes(treeData);
  bindTreeEvents(treeEl);
}

function refreshLiveMetadataAndPreview() {
  if (!activeDoc) return;
  const fmEl = vaultContainer.querySelector('#mv-fm-bar') as HTMLElement | null;
  if (fmEl) {
    const fields = extractFrontmatterClient(activeDoc.content);
    fmEl.style.display = fields.length > 0 ? 'flex' : 'none';
    fmEl.innerHTML = fields.map((f) => `<span class="mv-fm-chip">${esc(f.key)}: ${esc(f.value)}</span>`).join('');
  }

  const statusEl = vaultContainer.querySelector('#mv-doc-stats') as HTMLElement | null;
  if (statusEl) {
    const chars = activeDoc.content.length;
    const lines = activeDoc.content.split('\n').length;
    const tokens = Math.ceil(chars / 2.2);
    statusEl.textContent = `${lines} lines · ${chars} chars`;
  }

  const previewEl = vaultContainer.querySelector('#mv-preview-wrap') as HTMLElement | null;
  if (previewEl && viewMode !== 'source') {
    renderMarkdownPreview(previewEl, activeDoc.content, {
      onWikilink: async (target) => {
        try {
          const res = await callServerTool('ui_resolve_wikilink', { target });
          if (res.found && res.relPath) {
            void openFile(String(res.relPath));
          } else {
            showToast(`Note not found: [[${target}]]`);
          }
        } catch (err) {
          showToast(`Failed to open link: ${(err as Error).message}`);
        }
      },
      onExternalLink: (url) => {
        void app.openLink({ url });
      },
    });
  }
}

function formatBreadcrumb(relPath: string): string {
  const idx = relPath.lastIndexOf('/');
  if (idx === -1) return `<span class="mv-bc-file">${esc(relPath)}</span>`;
  return `<span class="mv-bc-dir">${esc(relPath.slice(0, idx + 1))}</span><span class="mv-bc-file">${esc(relPath.slice(idx + 1))}</span>`;
}

function attachResizer(handle: HTMLElement | null, target: HTMLElement | null) {
  if (!handle || !target) return;
  handle.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = target.getBoundingClientRect().width;
    handle.classList.add('dragging');
    const onMove = (ev: MouseEvent) => {
      const delta = ev.clientX - startX;
      sidebarWidth = Math.max(180, Math.min(440, Math.round(startW + delta)));
      target.style.width = `${sidebarWidth}px`;
    };
    const onUp = () => {
      handle.classList.remove('dragging');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function syncMobileDrawers() {
  const sidebarEl = document.getElementById('mv-sidebar');
  const backdropEl = document.getElementById('mv-drawer-backdrop');
  const drawerBtn = document.getElementById('mv-mobile-drawer-btn');
  sidebarEl?.classList.toggle('is-open', mobileSidebarOpen);
  backdropEl?.classList.toggle('is-open', mobileSidebarOpen);
  drawerBtn?.setAttribute('aria-expanded', String(mobileSidebarOpen));
}

function closeMobileDrawers() {
  if (!mobileSidebarOpen) return;
  mobileSidebarOpen = false;
  syncMobileDrawers();
}

function openNewNoteModal() {
  openSimpleModal({
    title: 'New Note',
    bodyHtml: `<input class="mv-input" id="rn-root-f" placeholder="note-name.md" style="width:100%;" />`,
    confirmText: 'Create',
    onConfirm: async (m) => {
      const name = (m.querySelector('#rn-root-f') as HTMLInputElement).value.trim();
      if (!name) return;
      const res = await callServerTool('ui_create_entry', { parentRelDir: '', name, kind: 'file' });
      await loadTree();
      await openFile(String(res.relPath));
    },
  });
}

function renderVaultArea() {
  if (editorHandle) {
    editorHandle.destroy();
    editorHandle = null;
  }

  const readOnly = activeDoc ? activeDoc.defaultReadOnly && !activeDoc.unlocked : true;
  const isL0 = activeDoc ? l0Paths.includes(activeDoc.relPath) : false;

  vaultContainer.innerHTML = `
    <div class="mv-vault-layout">
      <div class="mv-drawer-backdrop ${mobileSidebarOpen ? 'is-open' : ''}" id="mv-drawer-backdrop"></div>
      <aside class="mv-sidebar ${mobileSidebarOpen ? 'is-open' : ''} ${!showSidebar ? 'is-collapsed' : ''}" id="mv-sidebar" style="width:${sidebarWidth}px;">
        <div class="mv-sidebar-head">
          <strong style="font-size:12.5px;letter-spacing:-0.01em;">Files</strong>
          <div style="display:flex;gap:4px;align-items:center;">
            <button class="mv-btn sm" id="mv-root-new" title="New Note">${ICONS.filePlus}</button>
            <button class="mv-icon-btn mv-mobile-only" id="mv-close-sidebar" aria-label="Close files">${ICONS.close}</button>
          </div>
        </div>
        <div class="mv-tree-scroll" id="mv-tree-scroll"></div>
      </aside>
      ${showSidebar ? '<div class="mv-resizer" id="mv-resizer-left"></div>' : ''}

      <section class="mv-editor-col">
        ${
          !activeDoc
            ? '<div class="mv-empty">Select a note from the sidebar or press <code>⌘K</code> to jump anywhere.</div>'
            : `
          <div class="mv-editor-toolbar">
            <button class="mv-icon-btn" id="mv-toggle-sidebar" title="Toggle Sidebar">${ICONS.sidebar}</button>
            <span class="mv-breadcrumb" title="${esc(activeDoc.relPath)}">${formatBreadcrumb(activeDoc.relPath)}</span>
            ${isL0 ? `<span class="mv-pill l0">L0 ${infoTipHtml('tip-vault-l0', 'Startup Note (L0)', 'This note is automatically injected into AI assistant context at session start. Configure in Settings -> Startup Notes.')}</span>` : ''}
            <span class="mv-pill ${activeDoc.dirty ? 'draft' : 'ok'}" id="mv-dirty-pill">${activeDoc.dirty ? 'Unsaved' : 'Saved'}</span>
            <div style="margin-left:auto;display:flex;gap:6px;align-items:center;position:relative;">
              <div class="mv-tabs">
                <button class="mv-tab ${viewMode === 'preview' ? 'active' : ''}" data-mode="preview">Read</button>
                <button class="mv-tab mv-mode-split ${viewMode === 'split' ? 'active' : ''}" data-mode="split">Split</button>
                <button class="mv-tab ${viewMode === 'source' ? 'active' : ''}" data-mode="source">Edit</button>
              </div>
              <button class="mv-btn sm primary" id="mv-save-btn" title="Save (⌘S)" ${readOnly ? 'disabled' : ''}>Save</button>
              <button class="mv-icon-btn" id="mv-more-btn" title="More actions" aria-expanded="false">${ICONS.more}</button>
              <div class="mv-popover-menu" id="mv-more-menu" style="display:none;">
                ${
                  activeDoc.defaultReadOnly
                    ? `<button class="mv-popover-item" id="mv-unlock-btn">${activeDoc.unlocked ? `${ICONS.lock} Lock Note` : `${ICONS.unlock} Unlock Editing`}</button>`
                    : ''
                }
                ${activeDoc.dirty ? `<button class="mv-popover-item" id="mv-discard-draft">${ICONS.trash} Discard Draft</button>` : ''}
                <button class="mv-popover-item" id="mv-open-in-graph">${ICONS.tree} View in Graph</button>
              </div>
            </div>
          </div>

          ${
            activeDoc.notice
              ? `
            <div class="mv-banner ${activeDoc.defaultReadOnly ? 'warn' : 'info'}">
              <span>${esc(activeDoc.notice)}</span>
              ${
                activeDoc.defaultReadOnly
                  ? `<button class="mv-btn sm" id="mv-unlock-banner-btn">${activeDoc.unlocked ? `${ICONS.lock} Lock` : `${ICONS.unlock} Unlock`}</button>`
                  : ''
              }
            </div>
          `
              : ''
          }

          ${
            activeDoc.draftNotice
              ? `
            <div class="mv-banner info">
              <span>Unsaved edits restored (${esc(activeDoc.draftNotice.updatedAt)}).</span>
              <button class="mv-btn sm" id="mv-draft-drop">Discard &amp; Reload</button>
            </div>
          `
              : ''
          }

          ${
            activeDoc.conflict
              ? `
            <div class="mv-banner danger">
              <span>This note was updated elsewhere.</span>
              <div style="display:flex;gap:6px;">
                <button class="mv-btn sm" id="mv-cf-diff">Compare</button>
                <button class="mv-btn sm" id="mv-cf-reload">Reload</button>
                <button class="mv-btn sm danger" id="mv-cf-force">Overwrite</button>
              </div>
            </div>
          `
              : ''
          }

          <div class="mv-frontmatter" id="mv-fm-bar" style="display:none;"></div>

          <div class="mv-panes">
            <div class="mv-cm-wrap" id="mv-cm-wrap" style="display:${viewMode === 'preview' ? 'none' : 'flex'};"></div>
            <div class="mv-preview-wrap ${viewMode === 'preview' ? 'full' : ''}" id="mv-preview-wrap" style="display:${viewMode === 'source' ? 'none' : 'block'};"></div>
          </div>

          <div class="mv-statusbar">
            <span id="mv-status-text">${readOnly ? 'Read-only note' : activeDoc.dirty ? 'Unsaved changes' : 'Saved'}</span>
            <span id="mv-doc-stats" class="mv-num"></span>
          </div>
        `
        }
      </section>
    </div>
  `;

  attachResizer(vaultContainer.querySelector('#mv-resizer-left'), vaultContainer.querySelector('#mv-sidebar'));
  renderTreeOnly();

  vaultContainer.querySelector('#mv-drawer-backdrop')?.addEventListener('click', closeMobileDrawers);
  vaultContainer.querySelector('#mv-close-sidebar')?.addEventListener('click', closeMobileDrawers);
  vaultContainer.querySelector('#mv-root-new')?.addEventListener('click', openNewNoteModal);

  if (!activeDoc) return;

  vaultContainer.querySelector('#mv-toggle-sidebar')?.addEventListener('click', () => {
    if (isMobile()) {
      mobileSidebarOpen = !mobileSidebarOpen;
      syncMobileDrawers();
    } else {
      showSidebar = !showSidebar;
      renderVaultArea();
    }
  });

  const moreBtn = vaultContainer.querySelector('#mv-more-btn') as HTMLElement | null;
  const moreMenu = vaultContainer.querySelector('#mv-more-menu') as HTMLElement | null;
  const closeMoreMenu = () => {
    if (moreMenu) moreMenu.style.display = 'none';
    moreBtn?.setAttribute('aria-expanded', 'false');
  };
  moreBtn?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!moreMenu) return;
    const next = moreMenu.style.display === 'none';
    moreMenu.style.display = next ? 'flex' : 'none';
    moreBtn.setAttribute('aria-expanded', String(next));
  });
  moreMenu?.addEventListener('click', () => closeMoreMenu());

  vaultContainer.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      viewMode = btn.getAttribute('data-mode') as typeof viewMode;
      renderVaultArea();
    });
  });
  vaultContainer.querySelector('#mv-save-btn')?.addEventListener('click', () => void saveCurrentFile(false));
  vaultContainer.querySelector('#mv-discard-draft')?.addEventListener('click', () => void discardDraftForActive());
  vaultContainer.querySelector('#mv-draft-drop')?.addEventListener('click', () => void discardDraftForActive());
  vaultContainer.querySelector('#mv-open-in-graph')?.addEventListener('click', () => {
    const rel = activeDoc?.relPath || '';
    switchTab('graph');
    if (rel) memoryTreeCtrl.focusPath(rel);
  });

  const toggleUnlock = () => {
    if (!activeDoc) return;
    activeDoc.unlocked = !activeDoc.unlocked;
    renderVaultArea();
  };
  vaultContainer.querySelector('#mv-unlock-btn')?.addEventListener('click', toggleUnlock);
  vaultContainer.querySelector('#mv-unlock-banner-btn')?.addEventListener('click', toggleUnlock);

  vaultContainer.querySelector('#mv-cf-diff')?.addEventListener('click', () => {
    if (activeDoc?.conflict) openDiffModal(activeDoc.conflict.diskContent, activeDoc.content);
  });
  vaultContainer.querySelector('#mv-cf-reload')?.addEventListener('click', () => {
    if (activeDoc) void openFile(activeDoc.relPath);
  });
  vaultContainer.querySelector('#mv-cf-force')?.addEventListener('click', () => void saveCurrentFile(true));

  const cmHost = vaultContainer.querySelector('#mv-cm-wrap') as HTMLElement;
  editorHandle = createMarkdownEditor(cmHost, {
    onChange: (nextText) => {
      if (!activeDoc) return;
      activeDoc.content = nextText;
      activeDoc.dirty = nextText !== activeDoc.diskContent;
      const dirtyPill = vaultContainer.querySelector('#mv-dirty-pill') as HTMLElement | null;
      if (dirtyPill) {
        dirtyPill.className = `mv-pill ${activeDoc.dirty ? 'draft' : 'ok'}`;
        dirtyPill.textContent = activeDoc.dirty ? 'Unsaved' : 'Saved';
      }
      const statusText = vaultContainer.querySelector('#mv-status-text') as HTMLElement | null;
      if (statusText && !(activeDoc.defaultReadOnly && !activeDoc.unlocked)) {
        statusText.textContent = activeDoc.dirty ? 'Unsaved changes' : 'Saved';
      }
      scheduleDraftSave();
      if (previewTimer !== null) window.clearTimeout(previewTimer);
      previewTimer = window.setTimeout(refreshLiveMetadataAndPreview, 120);
    },
    onSave: () => void saveCurrentFile(false),
  });
  editorHandle.setContent(activeDoc.content);
  editorHandle.setReadOnly(readOnly);

  refreshLiveMetadataAndPreview();
}

function updateInboxBadge(count: number) {
  const badge = document.querySelector('#mv-inbox-badge') as HTMLElement | null;
  if (badge) {
    badge.textContent = String(count);
    badge.style.display = count > 0 ? 'inline-block' : 'none';
  }
}

function updateGraphBadge(summary: { added: number; modified: number; deleted: number; proposals: number }) {
  const badge = document.querySelector('#mv-graph-badge') as HTMLElement | null;
  if (!badge) return;
  const total = summary.added + summary.modified + summary.deleted;
  badge.textContent = String(total);
  badge.style.display = total > 0 ? 'inline-block' : 'none';
}

function switchTab(next: 'vault' | 'graph' | 'review' | 'settings') {
  activeTab = next;
  closeMobileDrawers();
  rootEl.querySelectorAll('[data-main-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-main-tab') === next);
  });
  vaultContainer.style.display = next === 'vault' ? 'flex' : 'none';
  graphContainer.style.display = next === 'graph' ? 'flex' : 'none';
  reviewContainer.style.display = next === 'review' ? 'flex' : 'none';
  settingsContainer.style.display = next === 'settings' ? 'flex' : 'none';

  memoryTreeCtrl.setActive(next === 'graph');
  if (next === 'review') reviewCtrl.refresh();
  if (next === 'settings') hooksCtrl.refresh();
}

function openOnboardingModal(canCancel: boolean, cfg: { defaultSuggestedPath?: string; vaultPath?: string } = {}) {
  onboardingOverlay.style.display = 'block';
  createOnboardingController(onboardingOverlay, {
    callTool: callServerTool,
    defaultSuggestedPath: cfg.defaultSuggestedPath || '~/Documents/Memory Vault',
    currentVaultPath: cfg.vaultPath || '',
    canCancel,
    onCancel: () => {
      onboardingOverlay.style.display = 'none';
      onboardingOverlay.innerHTML = '';
    },
    onComplete: async () => {
      onboardingOverlay.style.display = 'none';
      onboardingOverlay.innerHTML = '';
      activeDoc = null;
      await loadTree();
      renderVaultArea();
      const initial = findInitialFile(treeData);
      if (initial) void openFile(initial);
      void reviewCtrl.refresh();
      void memoryTreeCtrl.refresh(true);
      switchTab('vault');
    },
    toast: showToast,
  });
}

function mountShell() {
  initInfoTooltips();
  rootEl = document.getElementById('app')!;
  rootEl.innerHTML = `
    <div class="mv-shell">
      <header class="mv-topbar">
        <button class="mv-btn sm mv-mobile-only" id="mv-mobile-drawer-btn" aria-label="Toggle files" aria-expanded="false" aria-controls="mv-sidebar">☰</button>
        <div class="mv-brand">
          ${ICONS.vault}
          <span class="mv-brand-name">Memory Vault</span>
          <span class="mv-sync-dot" id="mv-sync-dot" title="Live sync active"></span>
          <span class="mv-pill draft" id="mv-draft-badge" style="display:none;">Drafts 0</span>
        </div>
        <div class="mv-tabs">
          <button class="mv-tab active" data-main-tab="vault">${ICONS.fileText} <span>Vault</span></button>
          <button class="mv-tab" data-main-tab="graph">${ICONS.tree} <span>Graph</span> <span class="mv-pill ok mv-num" id="mv-graph-badge" style="display:none;">0</span></button>
          <button class="mv-tab" data-main-tab="review">${ICONS.inbox} <span>Review</span> <span class="mv-pill draft mv-num" id="mv-inbox-badge" style="display:none;">0</span></button>
          <button class="mv-tab" data-main-tab="settings">${ICONS.settings} <span>Settings</span></button>
        </div>
        <div class="mv-top-search">
          <button class="mv-cmd-btn" id="mv-cmd-k-btn" title="Search & Commands (⌘K)">
            ${ICONS.search}
            <span class="mv-cmd-label">Search</span>
            <kbd class="mv-kbd">⌘K</kbd>
          </button>
          <button class="mv-icon-btn" id="mv-manual-refresh" title="Refresh">${ICONS.refresh}</button>
        </div>
      </header>
      <main class="mv-main">
        <div id="view-vault" style="width:100%;height:100%;display:flex;"></div>
        <div id="view-graph" style="width:100%;height:100%;display:none;"></div>
        <div id="view-review" style="width:100%;height:100%;display:none;"></div>
        <div id="view-settings" style="width:100%;height:100%;display:none;"></div>
        <div id="view-onboarding" style="display:none;"></div>
      </main>
    </div>
  `;

  vaultContainer = document.getElementById('view-vault')!;
  graphContainer = document.getElementById('view-graph')!;
  reviewContainer = document.getElementById('view-review')!;
  settingsContainer = document.getElementById('view-settings')!;
  onboardingOverlay = document.getElementById('view-onboarding')!;

  memoryTreeCtrl = createMemoryTreeController(graphContainer, {
    callTool: callServerTool,
    openFile: (relPath, line) => {
      switchTab('vault');
      void openFile(relPath, line || 0);
    },
    openInbox: () => switchTab('review'),
    onMutationBadge: updateGraphBadge,
    toast: showToast,
  });

  reviewCtrl = createReviewPanelController(reviewContainer, {
    callTool: callServerTool,
    openFile: (relPath, line) => {
      switchTab('vault');
      void openFile(relPath, line || 0);
    },
    onVaultMutated: () => void loadTree(),
    onBadgeChange: updateInboxBadge,
    toast: showToast,
  });

  hooksCtrl = createHooksPanelController(settingsContainer, {
    callTool: callServerTool,
    onConfigSaved: () => void loadTree(),
    openFile: (relPath) => {
      switchTab('vault');
      void openFile(relPath);
    },
    openOnboarding: () => {
      void callServerTool('ui_get_vault_config', {}).then((cfg) => openOnboardingModal(true, cfg as { defaultSuggestedPath?: string; vaultPath?: string }));
    },
    getIncludeTools: () => includeTools,
    setIncludeTools: (next) => {
      includeTools = next;
      void loadTree();
    },
    toast: showToast,
  });

  commandPalette = createCommandPalette({
    callTool: callServerTool,
    onOpenFile: (relPath, line) => {
      switchTab('vault');
      void openFile(relPath, line || 0);
    },
    onSwitchTab: switchTab,
    onNewNote: () => {
      switchTab('vault');
      openNewNoteModal();
    },
    onNewJournal: () => {
      switchTab('review');
      reviewCtrl.openJournal();
      reviewCtrl.openNewJournalModal();
    },
    onOpenOnboarding: () => {
      void callServerTool('ui_get_vault_config', {}).then((cfg) => openOnboardingModal(true, cfg as { defaultSuggestedPath?: string; vaultPath?: string }));
    },
  });

  rootEl.querySelectorAll('[data-main-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.getAttribute('data-main-tab') as typeof activeTab);
    });
  });

  document.getElementById('mv-cmd-k-btn')?.addEventListener('click', () => commandPalette.open());
  document.getElementById('mv-manual-refresh')?.addEventListener('click', () => {
    void pollSyncState(true);
  });

  document.getElementById('mv-mobile-drawer-btn')?.addEventListener('click', () => {
    const nextOpen = !mobileSidebarOpen || activeTab !== 'vault';
    if (activeTab !== 'vault') switchTab('vault');
    mobileSidebarOpen = nextOpen;
    syncMobileDrawers();
  });

  let wasMobile = isMobile();
  window.addEventListener('resize', () => {
    const nowMobile = isMobile();
    if (nowMobile !== wasMobile) {
      wasMobile = nowMobile;
      if (nowMobile) {
        if (viewMode === 'split') {
          viewMode = 'preview';
          renderVaultArea();
        }
      } else {
        mobileSidebarOpen = false;
        syncMobileDrawers();
      }
    }
  });

  document.addEventListener('click', (e) => {
    const moreMenu = document.getElementById('mv-more-menu');
    const moreBtn = document.getElementById('mv-more-btn');
    if (moreMenu && moreMenu.style.display !== 'none' && !moreMenu.contains(e.target as Node) && e.target !== moreBtn) {
      moreMenu.style.display = 'none';
      moreBtn?.setAttribute('aria-expanded', 'false');
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const moreMenu = document.getElementById('mv-more-menu');
      if (moreMenu && moreMenu.style.display !== 'none') {
        moreMenu.style.display = 'none';
        document.getElementById('mv-more-btn')?.setAttribute('aria-expanded', 'false');
      }
      if (mobileSidebarOpen) {
        closeMobileDrawers();
        return;
      }
    }
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      commandPalette.open();
    }
  });
}

// Register handlers BEFORE connect()
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  const sc = result?.structuredContent as {
    initialTab?: string;
    initialFile?: string;
    initialQuery?: string;
    pendingProposalsCount?: number;
    readyCandidatesCount?: number;
  } | undefined;
  if (!sc) return;
  if (sc.pendingProposalsCount !== undefined || sc.readyCandidatesCount !== undefined) {
    updateInboxBadge(Number(sc.pendingProposalsCount || 0) + Number(sc.readyCandidatesCount || 0));
  }
  if (sc.initialTab === 'vault' || sc.initialTab === 'graph' || sc.initialTab === 'review' || sc.initialTab === 'settings') {
    switchTab(sc.initialTab);
  }
  if (sc.initialQuery) {
    commandPalette.open(sc.initialQuery);
  }
  if (sc.initialFile) {
    void openFile(sc.initialFile);
  }
};
app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

let lastSync = { vaultRev: 0, hooksRev: 0, inboxRev: 0 };
let syncInFlight = false;

async function reloadActiveDocInPlace(showNoticeToast = true) {
  if (!activeDoc) return;
  try {
    const data = await callServerTool('ui_read_file', { relPath: activeDoc.relPath });
    const diskContent = String(data.content || '');
    activeDoc.content = diskContent;
    activeDoc.diskContent = diskContent;
    activeDoc.sha256 = String(data.sha256);
    activeDoc.dirty = false;
    activeDoc.draftNotice = null;
    activeDoc.conflict = null;
    renderVaultArea();
    if (showNoticeToast) showToast(`Note updated from disk: ${activeDoc.relPath}`);
  } catch {
    // ignore transient read error
  }
}

async function pollSyncState(manual = false) {
  if (syncInFlight) return;
  if (!manual && document.visibilityState !== 'visible') return;
  syncInFlight = true;
  const syncDot = document.getElementById('mv-sync-dot');
  syncDot?.classList.add('syncing');
  try {
    const res = await callServerTool('ui_get_sync_state', {
      activeFileRelPath: activeDoc?.relPath || '',
    });
    const nextVault = Number(res.vaultRev || 0);
    const nextHooks = Number(res.hooksRev || 0);
    const nextInbox = Number(res.inboxRev || 0);

    if (lastSync.vaultRev === 0 && !manual) {
      lastSync = { vaultRev: nextVault, hooksRev: nextHooks, inboxRev: nextInbox };
      return;
    }

    const vaultChanged = manual || nextVault !== lastSync.vaultRev;
    const hooksChanged = manual || nextHooks !== lastSync.hooksRev;
    const inboxChanged = manual || nextInbox !== lastSync.inboxRev;
    lastSync = { vaultRev: nextVault, hooksRev: nextHooks, inboxRev: nextInbox };

    if (vaultChanged || hooksChanged) {
      void loadTree();
    }

    if (vaultChanged) {
      if (activeTab === 'review') reviewCtrl.refresh();
      if (activeTab === 'graph') void memoryTreeCtrl.refresh(true);
      if (activeDoc) {
        if (!res.activeFileExists) {
          activeDoc.notice = 'This note was moved or deleted elsewhere.';
          renderVaultArea();
        } else if (res.activeFileSha256 && res.activeFileSha256 !== activeDoc.sha256) {
          if (!activeDoc.dirty) {
            await reloadActiveDocInPlace(!manual);
          } else {
            try {
              const latest = await callServerTool('ui_read_file', { relPath: activeDoc.relPath });
              activeDoc.conflict = {
                diskContent: String(latest.content || ''),
                diskSha256: String(latest.sha256 || ''),
                message: 'Note was modified elsewhere',
              };
              renderVaultArea();
            } catch {
              // ignore
            }
          }
        }
      }
    }

    if (hooksChanged && activeTab === 'settings') {
      if (!hooksCtrl.isDirty() || manual) {
        hooksCtrl.refresh();
      } else {
        showToast('Settings updated elsewhere (you have unsaved edits — click ↻ to refresh)');
      }
    }

    if (inboxChanged) {
      reviewCtrl.refresh();
      if (activeTab === 'graph' && !vaultChanged) void memoryTreeCtrl.refresh(true);
    }

    if (manual) {
      showToast('Synced latest notes and settings');
    }
  } catch {
    // ignore transient poll error
  } finally {
    syncDot?.classList.remove('syncing');
    syncInFlight = false;
  }
}

function findInitialFile(nodes: TreeNode[]): string {
  for (const n of nodes) {
    if (n.kind === 'file' && n.relPath === 'README.md') return n.relPath;
  }
  for (const n of nodes) {
    if (n.kind === 'file') return n.relPath;
    if (n.kind === 'dir' && n.children) {
      const hit = findInitialFile(n.children);
      if (hit) return hit;
    }
  }
  return '';
}

async function bootstrap() {
  mountShell();
  await app.connect();
  applyThemeContext(app.getHostContext());

  const vCfg = await callServerTool('ui_get_vault_config', {});
  if (vCfg.needsOnboarding) {
    renderVaultArea();
    openOnboardingModal(false, vCfg as { defaultSuggestedPath?: string; vaultPath?: string });
  } else {
    await loadTree();
    renderVaultArea();
    const initial = findInitialFile(treeData);
    if (initial) void openFile(initial);
    void reviewCtrl.refresh();
    void memoryTreeCtrl.refresh(true);
    void pollSyncState(false);
  }

  window.setInterval(() => void pollSyncState(false), 2000);
  window.addEventListener('focus', () => void pollSyncState(false));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void pollSyncState(false);
  });
}

void bootstrap();
