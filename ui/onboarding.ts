import { ICONS } from './icons.js';

export interface OnboardingCallbacks {
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  defaultSuggestedPath: string;
  currentVaultPath?: string;
  canCancel: boolean;
  onComplete: () => void;
  onCancel?: () => void;
  toast: (msg: string) => void;
}

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createOnboardingController(container: HTMLElement, cb: OnboardingCallbacks) {
  let step: 1 | 2 | 3 = 1;
  let mode: 'new' | 'existing' = 'new';
  let targetPath = cb.currentVaultPath || cb.defaultSuggestedPath || '~/Documents/Memory Vault';
  let vaultName = 'Memory Vault';
  let initGit = true;
  let addMissingDirs = true;
  let userName = '';
  let userRole = '';
  let selectedAgents = new Set<string>(['agy']);
  let busy = false;

  const AVAILABLE_AGENTS = [
    { id: 'agy', label: 'Antigravity (agy)' },
    { id: 'claude', label: 'Claude Code' },
    { id: 'cursor', label: 'Cursor' },
    { id: 'codex', label: 'Codex' },
    { id: 'workbuddy', label: 'WorkBuddy' },
  ];

  function render() {
    container.innerHTML = `
      <div class="mv-onboard-backdrop">
        <div class="mv-onboard-card">
          <div class="mv-onboard-head">
            <div style="display:flex;align-items:center;gap:8px;">
              <span style="color:var(--accent);display:inline-flex;">${ICONS.vault}</span>
              <strong>Memory Vault Setup</strong>
            </div>
            <div style="display:flex;align-items:center;gap:10px;">
              <div class="mv-onboard-dots">
                <span class="${step === 1 ? 'active' : step > 1 ? 'done' : ''}">1</span>
                <span class="${step === 2 ? 'active' : step > 2 ? 'done' : ''}">2</span>
                <span class="${step === 3 ? 'active' : ''}">3</span>
              </div>
              ${cb.canCancel ? `<button class="mv-icon-btn" id="ob-cancel" aria-label="Close">${ICONS.close}</button>` : ''}
            </div>
          </div>

          <div class="mv-onboard-body">
            ${
              step === 1
                ? `
              <div class="mv-onboard-hero">
                <h2>Local-First AI Memory Architecture</h2>
                <p>Give your AI assistants persistent, versioned memory stored as plain Markdown files on your own machine.</p>
              </div>
              <div class="mv-onboard-layers">
                <div class="mv-onboard-layer">
                  <span class="mv-pill l0">00-Core</span>
                  <div>
                    <strong>Core Rules &amp; Profile</strong>
                    <div style="color:var(--fg-2);font-size:12px;">Long-term principles, preferences, and protocols loaded at session start.</div>
                  </div>
                </div>
                <div class="mv-onboard-layer">
                  <span class="mv-pill ok">01-Daily</span>
                  <div>
                    <strong>Cross-Agent Session Logs</strong>
                    <div style="color:var(--fg-2);font-size:12px;">Chronological work logs &amp; decisions shared across AI tools.</div>
                  </div>
                </div>
                <div class="mv-onboard-layer">
                  <span class="mv-pill prop">Graph &amp; Review</span>
                  <div>
                    <strong>Living Memory Tree</strong>
                    <div style="color:var(--fg-2);font-size:12px;">Visualize memory additions (+), edits (~), and deletions (−), and approve AI rule proposals.</div>
                  </div>
                </div>
              </div>
            `
                : step === 2
                  ? `
              <div class="mv-onboard-hero">
                <h2>Choose Your Vault Location</h2>
                <p>Create a fresh structured vault or connect an existing Markdown / Obsidian folder.</p>
              </div>
              <div class="mv-onboard-mode-grid">
                <button class="mv-onboard-mode ${mode === 'new' ? 'active' : ''}" data-ob-mode="new">
                  <strong>Create New Vault</strong>
                  <span>Scaffold <code>00-Core</code>, <code>00-Agents</code>, <code>01-Daily</code>, and starter templates.</span>
                </button>
                <button class="mv-onboard-mode ${mode === 'existing' ? 'active' : ''}" data-ob-mode="existing">
                  <strong>Connect Existing Folder</strong>
                  <span>Point to an existing Markdown or Obsidian vault without moving your files.</span>
                </button>
              </div>
              <label class="mv-field">
                <span>Folder Path</span>
                <input class="mv-input" id="ob-path" value="${esc(targetPath)}" placeholder="~/Documents/Memory Vault" style="font-family:var(--mono);" />
              </label>
              <label class="mv-field">
                <span>Vault Name</span>
                <input class="mv-input" id="ob-name" value="${esc(vaultName)}" placeholder="Memory Vault" />
              </label>
              ${
                mode === 'new'
                  ? `<label class="mv-check-row"><input type="checkbox" id="ob-git" ${initGit ? 'checked' : ''} /> Initialize Git repository (enables Memory Tree diff &amp; timeline replay)</label>`
                  : `<label class="mv-check-row"><input type="checkbox" id="ob-dirs" ${addMissingDirs ? 'checked' : ''} /> Add missing Memory Vault starter folders if absent</label>`
              }
            `
                  : `
              <div class="mv-onboard-hero">
                <h2>Personalize Context (Optional)</h2>
                <p>Seed <code>00-Core/user.md</code> and select which AI assistants will share this vault.</p>
              </div>
              <label class="mv-field">
                <span>Your Name / Handle</span>
                <input class="mv-input" id="ob-uname" value="${esc(userName)}" placeholder="e.g. Alex" />
              </label>
              <label class="mv-field">
                <span>Role / Current Focus</span>
                <input class="mv-input" id="ob-urole" value="${esc(userRole)}" placeholder="e.g. Full-stack engineer building AI tools" />
              </label>
              <div class="mv-field">
                <span>AI Assistants</span>
                <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;">
                  ${AVAILABLE_AGENTS.map(
                    (ag) => `
                    <button type="button" class="mv-graph-pill ${selectedAgents.has(ag.id) ? 'active' : ''}" data-ob-agent="${esc(ag.id)}">${esc(ag.label)}</button>
                  `
                  ).join('')}
                </div>
              </div>
            `
            }
          </div>

          <div class="mv-onboard-foot">
            ${step > 1 ? `<button class="mv-btn" id="ob-prev" ${busy ? 'disabled' : ''}>← Back</button>` : '<span></span>'}
            <div style="display:flex;gap:8px;">
              ${cb.canCancel && step === 1 ? `<button class="mv-btn" id="ob-cancel-btn">Cancel</button>` : ''}
              ${
                step < 3
                  ? `<button class="mv-btn primary" id="ob-next">Continue →</button>`
                  : `<button class="mv-btn primary" id="ob-finish" ${busy ? 'disabled' : ''}>${busy ? 'Setting up...' : 'Launch Memory Vault →'}</button>`
              }
            </div>
          </div>
        </div>
      </div>
    `;

    container.querySelector('#ob-cancel')?.addEventListener('click', () => cb.onCancel?.());
    container.querySelector('#ob-cancel-btn')?.addEventListener('click', () => cb.onCancel?.());

    container.querySelectorAll('[data-ob-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        mode = btn.getAttribute('data-ob-mode') as 'new' | 'existing';
        render();
      });
    });

    container.querySelector('#ob-path')?.addEventListener('input', (e) => {
      targetPath = (e.target as HTMLInputElement).value;
    });
    container.querySelector('#ob-name')?.addEventListener('input', (e) => {
      vaultName = (e.target as HTMLInputElement).value;
    });
    container.querySelector('#ob-git')?.addEventListener('change', (e) => {
      initGit = (e.target as HTMLInputElement).checked;
    });
    container.querySelector('#ob-dirs')?.addEventListener('change', (e) => {
      addMissingDirs = (e.target as HTMLInputElement).checked;
    });
    container.querySelector('#ob-uname')?.addEventListener('input', (e) => {
      userName = (e.target as HTMLInputElement).value;
    });
    container.querySelector('#ob-urole')?.addEventListener('input', (e) => {
      userRole = (e.target as HTMLInputElement).value;
    });

    container.querySelectorAll('[data-ob-agent]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-ob-agent') || '';
        if (!id) return;
        if (selectedAgents.has(id) && selectedAgents.size > 1) selectedAgents.delete(id);
        else selectedAgents.add(id);
        render();
      });
    });

    container.querySelector('#ob-prev')?.addEventListener('click', () => {
      if (step > 1) {
        step = (step - 1) as 1 | 2 | 3;
        render();
      }
    });

    container.querySelector('#ob-next')?.addEventListener('click', () => {
      if (step === 2 && !targetPath.trim()) {
        cb.toast('Please enter a vault folder path');
        return;
      }
      step = (step + 1) as 1 | 2 | 3;
      render();
    });

    container.querySelector('#ob-finish')?.addEventListener('click', async () => {
      if (!targetPath.trim()) {
        cb.toast('Vault folder path is required');
        return;
      }
      busy = true;
      render();
      try {
        const agents = Array.from(selectedAgents);
        if (mode === 'new') {
          await cb.callTool('ui_init_vault', {
            targetPath: targetPath.trim(),
            vaultName: vaultName.trim() || 'Memory Vault',
            agents,
            userName: userName.trim(),
            userRole: userRole.trim(),
            initGit,
          });
        } else {
          await cb.callTool('ui_link_vault', {
            targetPath: targetPath.trim(),
            vaultName: vaultName.trim() || 'Memory Vault',
            agents,
            addMissingDirs,
          });
        }
        cb.toast('Memory Vault is ready');
        cb.onComplete();
      } catch (err) {
        cb.toast(`Setup failed: ${(err as Error).message}`);
        busy = false;
        render();
      }
    });
  }

  render();
}
