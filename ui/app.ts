import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  createMarkdownEditor,
  extractFrontmatterClient,
  extractOutlineClient,
  type MarkdownEditorHandle,
  type OutlineHeading,
  renderMarkdownPreview,
} from './editor.js';
import { createHooksPanelController } from './hooks_panel.js';
import { createInboxPanelController } from './inbox_panel.js';
import { createTimelineController } from './timeline.js';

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

let activeTab: 'vault' | 'inbox' | 'timeline' | 'hooks' = 'vault';
let includeTools = false;
let treeData: TreeNode[] = [];
let l0Paths: string[] = [];
let expandedDirs = new Set<string>(['00-Core', '00-Agents', '01-Daily', '02-Reviews']);
let viewMode: 'source' | 'split' | 'preview' = 'split';
let showOutline = true;
let draftCount = 0;

let activeDoc: ActiveDoc | null = null;
let editorHandle: MarkdownEditorHandle | null = null;
let draftTimer: number | null = null;
let previewTimer: number | null = null;

let rootEl: HTMLElement;
let vaultContainer: HTMLElement;
let inboxContainer: HTMLElement;
let timelineContainer: HTMLElement;
let hooksContainer: HTMLElement;

let inboxCtrl: ReturnType<typeof createInboxPanelController>;
let timelineCtrl: ReturnType<typeof createTimelineController>;
let hooksCtrl: ReturnType<typeof createHooksPanelController>;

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
    badge.textContent = `草稿 ${draftCount}`;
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

    switchTab('vault');
    renderVaultArea();
    if (editorHandle && targetLine > 0) {
      editorHandle.scrollToLine(targetLine);
    }
  } catch (err) {
    showToast(`打开失败：${(err as Error).message}`);
  }
}

async function saveCurrentFile(forceOverwrite = false) {
  if (!activeDoc) return;
  if (activeDoc.defaultReadOnly && !activeDoc.unlocked) {
    showToast('当前处于保护区只读状态，请先点击「临时解锁本次编辑」');
    return;
  }
  if (!activeDoc.content.trim()) {
    showToast('正文不能为空（vault_io.py 拒绝空文件）');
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
        message: String(res.message || 'SHA 冲突'),
      };
      renderVaultArea();
      return;
    }
    if (!res.ok) {
      showToast(`保存失败：${String(res.message || '未知错误')}`);
      return;
    }
    activeDoc.sha256 = String(res.sha256);
    activeDoc.diskContent = activeDoc.content;
    activeDoc.dirty = false;
    activeDoc.draftNotice = null;
    activeDoc.conflict = null;
    showToast(`已保存 ${activeDoc.relPath}`);
    void loadTree();
    renderVaultArea();
  } catch (err) {
    showToast(`保存失败：${(err as Error).message}`);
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
  showToast('已丢弃草稿，恢复磁盘内容');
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
        <button class="mv-btn" id="md-cancel">取消</button>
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
    if (a !== undefined) diffRows.push(`- [磁盘:${i + 1}] ${a}`);
    if (b !== undefined) diffRows.push(`+ [本地:${i + 1}] ${b}`);
  }
  openSimpleModal({
    title: '冲突行级对比（磁盘最新 vs 当前编辑）',
    bodyHtml: `<div class="mv-code-box">${esc(diffRows.join('\n') || '(无差异)')}</div>`,
    confirmText: '关闭',
    onConfirm: () => {},
  });
}

function renderTreeNodes(nodes: TreeNode[], depth = 0): string {
  return nodes
    .map((n) => {
      const pad = 8 + depth * 12;
      if (n.kind === 'dir') {
        const isOpen = expandedDirs.has(n.relPath);
        return `
          <div>
            <div class="mv-tree-row" data-dir="${esc(n.relPath)}" style="padding-left:${pad}px;">
              <span>${isOpen ? '▾' : '▸'}</span>
              <span class="mv-tree-name">📁 ${esc(n.name)}</span>
              ${n.defaultReadOnly ? '<span class="mv-pill ro">RO</span>' : ''}
              <span class="mv-tree-actions">
                <button class="mv-icon-btn" title="新建文件" data-new-file="${esc(n.relPath)}">+📄</button>
                <button class="mv-icon-btn" title="新建文件夹" data-new-dir="${esc(n.relPath)}">+📁</button>
              </span>
            </div>
            ${isOpen && n.children ? renderTreeNodes(n.children, depth + 1) : ''}
          </div>
        `;
      }
      const isActive = activeDoc?.relPath === n.relPath;
      return `
        <div class="mv-tree-row ${isActive ? 'active' : ''}" data-file="${esc(n.relPath)}" style="padding-left:${pad + 10}px;">
          <span class="mv-tree-name">📝 ${esc(n.name)}</span>
          ${n.isL0 ? '<span class="mv-pill l0">L0</span>' : ''}
          ${n.hasDraft ? '<span class="mv-pill draft">草稿</span>' : ''}
          ${n.defaultReadOnly ? '<span class="mv-pill ro">RO</span>' : ''}
          <span class="mv-tree-actions">
            <button class="mv-icon-btn" title="重命名" data-ren="${esc(n.relPath)}">✎</button>
            <button class="mv-icon-btn" title="移入废纸篓" data-trash="${esc(n.relPath)}" data-isl0="${n.isL0 ? '1' : '0'}">🗑</button>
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
        title: `新建 Markdown 文件 (${parentRelDir || '/'})`,
        bodyHtml: `<input class="mv-input" id="nf-name" placeholder="例如：notes.md" style="width:100%;" />`,
        confirmText: '创建',
        onConfirm: async (m) => {
          const name = (m.querySelector('#nf-name') as HTMLInputElement).value.trim();
          if (!name) return;
          try {
            const res = await callServerTool('ui_create_entry', { parentRelDir, name, kind: 'file' });
            await loadTree();
            await openFile(String(res.relPath));
          } catch (err) {
            showToast(`创建失败：${(err as Error).message}`);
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
        title: `新建文件夹 (${parentRelDir || '/'})`,
        bodyHtml: `<input class="mv-input" id="nd-name" placeholder="文件夹名称" style="width:100%;" />`,
        confirmText: '创建',
        onConfirm: async (m) => {
          const name = (m.querySelector('#nd-name') as HTMLInputElement).value.trim();
          if (!name) return;
          try {
            await callServerTool('ui_create_entry', { parentRelDir, name, kind: 'dir' });
            expandedDirs.add(parentRelDir ? `${parentRelDir}/${name}` : name);
            await loadTree();
          } catch (err) {
            showToast(`创建失败：${(err as Error).message}`);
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
        title: `重命名 ${relPath}`,
        bodyHtml: `<input class="mv-input" id="rn-name" value="${esc(curName)}" style="width:100%;" />`,
        confirmText: '重命名',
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
            showToast(`重命名失败：${(err as Error).message}`);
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
        title: '确认移入废纸篓 (/usr/bin/trash)',
        bodyHtml: `
          <div>确定将 <code>${esc(relPath)}</code> 移入系统废纸篓吗？</div>
          ${isL0 ? '<div class="mv-banner danger" style="margin-top:8px;">警告：此文件当前位于 SessionStart L0 注入清单中，删除后会导致 L0 注入提示缺失！</div>' : ''}
        `,
        confirmText: '移入废纸篓',
        danger: true,
        onConfirm: async () => {
          try {
            await callServerTool('ui_trash_entry', {
              relPath,
              unlockReadOnly: activeDoc?.relPath === relPath ? activeDoc.unlocked : false,
            });
            if (activeDoc?.relPath === relPath) activeDoc = null;
            showToast(`已移入废纸篓：${relPath}`);
            await loadTree();
            renderVaultArea();
          } catch (err) {
            showToast(`操作失败：${(err as Error).message}`);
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

  const outlineEl = vaultContainer.querySelector('#mv-outline-list') as HTMLElement | null;
  if (outlineEl) {
    const headings: OutlineHeading[] = extractOutlineClient(activeDoc.content);
    outlineEl.innerHTML =
      headings.length === 0
        ? '<div class="mv-empty" style="padding:16px;">无标题大纲</div>'
        : headings
            .map(
              (h) =>
                `<button class="mv-outline-item" data-oline="${h.line}" style="padding-left:${6 + (h.level - 1) * 12}px;">${esc(h.text)}</button>`
            )
            .join('');
    outlineEl.querySelectorAll('[data-oline]').forEach((b) => {
      b.addEventListener('click', () => {
        const ln = Number(b.getAttribute('data-oline'));
        editorHandle?.scrollToLine(ln);
      });
    });
  }

  const statusEl = vaultContainer.querySelector('#mv-doc-stats') as HTMLElement | null;
  if (statusEl) {
    const chars = activeDoc.content.length;
    const lines = activeDoc.content.split('\n').length;
    const tokens = Math.ceil(chars / 2.2);
    statusEl.textContent = `${lines} 行 · ${chars} 字符 · ~${tokens} tokens`;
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
            showToast(`未找到双链目标：[[${target}]]`);
          }
        } catch (err) {
          showToast(`解析双链失败：${(err as Error).message}`);
        }
      },
      onExternalLink: (url) => {
        void app.openLink({ url });
      },
    });
  }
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
      <aside class="mv-sidebar">
        <div class="mv-sidebar-head">
          <strong style="font-size:12px;">主库目录</strong>
          <div style="display:flex;gap:4px;align-items:center;">
            <label style="font-size:11px;display:flex;align-items:center;gap:3px;cursor:pointer;">
              <input type="checkbox" id="mv-show-tools" ${includeTools ? 'checked' : ''} />_tools
            </label>
            <button class="mv-btn sm" id="mv-root-new" title="根目录新建文件">+📄</button>
          </div>
        </div>
        <div class="mv-tree-scroll" id="mv-tree-scroll"></div>
      </aside>

      <section class="mv-editor-col">
        ${
          !activeDoc
            ? '<div class="mv-empty">从左侧目录树选择一篇 Markdown 文档开始编辑，或切换到「检索与日报 / Hooks 管理」。</div>'
            : `
          <div class="mv-editor-toolbar">
            <span class="mv-breadcrumb" title="${esc(activeDoc.relPath)}">${esc(activeDoc.relPath)}</span>
            ${isL0 ? '<span class="mv-pill l0">L0 注入中</span>' : ''}
            ${activeDoc.dirty ? '<span class="mv-pill draft">未保存</span>' : '<span class="mv-pill ok">已同步</span>'}
            <div style="margin-left:auto;display:flex;gap:6px;align-items:center;">
              <div class="mv-tabs">
                <button class="mv-tab ${viewMode === 'source' ? 'active' : ''}" data-mode="source">源码</button>
                <button class="mv-tab ${viewMode === 'split' ? 'active' : ''}" data-mode="split">分栏</button>
                <button class="mv-tab ${viewMode === 'preview' ? 'active' : ''}" data-mode="preview">预览</button>
              </div>
              <button class="mv-btn sm" id="mv-toggle-outline">${showOutline ? '隐藏大纲' : '显示大纲'}</button>
              ${activeDoc.dirty ? '<button class="mv-btn sm" id="mv-discard-draft">丢弃草稿</button>' : ''}
              <button class="mv-btn sm primary" id="mv-save-btn" ${readOnly ? 'disabled' : ''}>保存 (Cmd+S)</button>
            </div>
          </div>

          ${
            activeDoc.notice
              ? `
            <div class="mv-banner ${activeDoc.defaultReadOnly ? 'warn' : 'info'}">
              <span>${esc(activeDoc.notice)}</span>
              ${
                activeDoc.defaultReadOnly
                  ? `<button class="mv-btn sm" id="mv-unlock-btn">${activeDoc.unlocked ? '重新锁定只读' : '临时解锁本次编辑'}</button>`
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
              <span>已自动恢复上次未保存草稿（${esc(activeDoc.draftNotice.updatedAt)}），当前尚未写入主库。</span>
              <button class="mv-btn sm" id="mv-draft-drop">恢复磁盘原版</button>
            </div>
          `
              : ''
          }

          ${
            activeDoc.conflict
              ? `
            <div class="mv-banner danger">
              <span>保存冲突：磁盘文件已被其他写入者修改（SHA 不符）。</span>
              <div style="display:flex;gap:6px;">
                <button class="mv-btn sm" id="mv-cf-diff">行级对比</button>
                <button class="mv-btn sm" id="mv-cf-reload">重载磁盘版</button>
                <button class="mv-btn sm danger" id="mv-cf-force">备份旧版并覆盖保存</button>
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
            <span>区域：${esc(activeDoc.zone)} · SHA ${esc(activeDoc.sha256.slice(0, 10))}</span>
            <span id="mv-doc-stats"></span>
          </div>
        `
        }
      </section>

      ${
        activeDoc && showOutline
          ? `
        <aside class="mv-outline">
          <div class="mv-sidebar-head"><strong style="font-size:12px;">文档大纲</strong></div>
          <div class="mv-outline-list" id="mv-outline-list"></div>
        </aside>
      `
          : ''
      }
    </div>
  `;

  renderTreeOnly();

  vaultContainer.querySelector('#mv-show-tools')?.addEventListener('change', (e) => {
    includeTools = (e.target as HTMLInputElement).checked;
    void loadTree();
  });
  vaultContainer.querySelector('#mv-root-new')?.addEventListener('click', () => {
    openSimpleModal({
      title: '在主库根目录新建 Markdown',
      bodyHtml: `<input class="mv-input" id="rn-root-f" placeholder="文件名.md" style="width:100%;" />`,
      confirmText: '创建',
      onConfirm: async (m) => {
        const name = (m.querySelector('#rn-root-f') as HTMLInputElement).value.trim();
        if (!name) return;
        const res = await callServerTool('ui_create_entry', { parentRelDir: '', name, kind: 'file' });
        await loadTree();
        await openFile(String(res.relPath));
      },
    });
  });

  if (!activeDoc) return;

  vaultContainer.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      viewMode = btn.getAttribute('data-mode') as typeof viewMode;
      renderVaultArea();
    });
  });
  vaultContainer.querySelector('#mv-toggle-outline')?.addEventListener('click', () => {
    showOutline = !showOutline;
    renderVaultArea();
  });
  vaultContainer.querySelector('#mv-save-btn')?.addEventListener('click', () => void saveCurrentFile(false));
  vaultContainer.querySelector('#mv-discard-draft')?.addEventListener('click', () => void discardDraftForActive());
  vaultContainer.querySelector('#mv-draft-drop')?.addEventListener('click', () => void discardDraftForActive());
  vaultContainer.querySelector('#mv-unlock-btn')?.addEventListener('click', () => {
    if (!activeDoc) return;
    activeDoc.unlocked = !activeDoc.unlocked;
    renderVaultArea();
  });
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

function switchTab(next: 'vault' | 'inbox' | 'timeline' | 'hooks') {
  activeTab = next;
  rootEl.querySelectorAll('[data-main-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.getAttribute('data-main-tab') === next);
  });
  vaultContainer.style.display = next === 'vault' ? 'flex' : 'none';
  inboxContainer.style.display = next === 'inbox' ? 'flex' : 'none';
  timelineContainer.style.display = next === 'timeline' ? 'flex' : 'none';
  hooksContainer.style.display = next === 'hooks' ? 'flex' : 'none';

  if (next === 'inbox') inboxCtrl.refresh();
  if (next === 'timeline') timelineCtrl.refresh();
  if (next === 'hooks') hooksCtrl.refresh();
}

function mountShell() {
  rootEl = document.getElementById('app')!;
  rootEl.innerHTML = `
    <div class="mv-shell">
      <header class="mv-topbar">
        <div class="mv-brand">
          <span>📚 Memory Vault</span>
          <span class="mv-pill draft" id="mv-draft-badge" style="display:none;">草稿 0</span>
        </div>
        <div class="mv-tabs">
          <button class="mv-tab active" data-main-tab="vault">Vault 编排</button>
          <button class="mv-tab" data-main-tab="inbox">审阅与升格 <span class="mv-pill draft" id="mv-inbox-badge" style="display:none;margin-left:3px;">0</span></button>
          <button class="mv-tab" data-main-tab="timeline">检索与日报</button>
          <button class="mv-tab" data-main-tab="hooks">Hooks 管理</button>
        </div>
        <div class="mv-top-search">
          <input class="mv-input" id="mv-quick-search" placeholder="全库检索 (Cmd+K)..." style="width:220px;" />
        </div>
      </header>
      <main class="mv-main">
        <div id="view-vault" style="width:100%;height:100%;display:flex;"></div>
        <div id="view-inbox" style="width:100%;height:100%;display:none;"></div>
        <div id="view-timeline" style="width:100%;height:100%;display:none;"></div>
        <div id="view-hooks" style="width:100%;height:100%;display:none;"></div>
      </main>
    </div>
  `;

  vaultContainer = document.getElementById('view-vault')!;
  inboxContainer = document.getElementById('view-inbox')!;
  timelineContainer = document.getElementById('view-timeline')!;
  hooksContainer = document.getElementById('view-hooks')!;

  inboxCtrl = createInboxPanelController(inboxContainer, {
    callTool: callServerTool,
    openFile: (relPath, line) => void openFile(relPath, line || 0),
    openSearchQuery: (q) => {
      switchTab('timeline');
      timelineCtrl.setQuery(q);
    },
    onVaultMutated: () => void loadTree(),
    onBadgeChange: updateInboxBadge,
    toast: showToast,
  });

  timelineCtrl = createTimelineController(timelineContainer, {
    callTool: callServerTool,
    openFileAtLine: (relPath, line) => void openFile(relPath, line),
    toast: showToast,
  });

  hooksCtrl = createHooksPanelController(hooksContainer, {
    callTool: callServerTool,
    onConfigSaved: () => void loadTree(),
    openFile: (relPath) => void openFile(relPath),
    toast: showToast,
  });

  rootEl.querySelectorAll('[data-main-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.getAttribute('data-main-tab') as typeof activeTab);
    });
  });

  const qSearch = document.getElementById('mv-quick-search') as HTMLInputElement;
  qSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      switchTab('timeline');
      timelineCtrl.setQuery(qSearch.value);
    }
  });

  window.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      qSearch.focus();
      qSearch.select();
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
  if (sc.initialTab === 'timeline' || sc.initialTab === 'hooks' || sc.initialTab === 'vault' || sc.initialTab === 'inbox') {
    switchTab(sc.initialTab);
  }
  if (sc.initialQuery) {
    switchTab('timeline');
    timelineCtrl.setQuery(sc.initialQuery);
  }
  if (sc.initialFile) {
    void openFile(sc.initialFile);
  }
};
app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function bootstrap() {
  mountShell();
  await app.connect();
  applyThemeContext(app.getHostContext());

  await loadTree();
  renderVaultArea();
  void openFile('README.md');
  void inboxCtrl.refresh();
}

void bootstrap();
