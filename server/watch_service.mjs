import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, watch } from 'node:fs';
import { resolveVaultPath } from './vault_service.mjs';

const IGNORE_SEGMENTS = new Set(['.git', '.locks', '.obsidian', '.workbuddy', '.DS_Store', '__pycache__']);

function isIgnoredRel(relPath) {
  if (!relPath) return false;
  const parts = String(relPath).replace(/\\/g, '/').split('/');
  return parts.some((p) => p.startsWith('.') || IGNORE_SEGMENTS.has(p));
}

export class WatchService {
  constructor({ vaultRoot, pluginRoot, dataDir }) {
    this.vaultRoot = vaultRoot;
    this.pluginRoot = pluginRoot;
    this.dataDir = dataDir;
    this.vaultRev = 1;
    this.hooksRev = 1;
    this.inboxRev = 1;
    this.updatedAtMs = Date.now();
    this._watchers = [];
    this._timers = new Map();

    try {
      mkdirSync(this.dataDir, { recursive: true });
    } catch {
      // ignore
    }

    this._initWatchers();
  }

  _debounceBump(key, fn, delayMs = 120) {
    const prev = this._timers.get(key);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      this._timers.delete(key);
      fn();
    }, delayMs);
    if (typeof t.unref === 'function') t.unref();
    this._timers.set(key, t);
  }

  _attachWatcher(targetPath, options, onEvent) {
    try {
      const w = watch(targetPath, options, (eventType, filename) => {
        onEvent(eventType, filename ? String(filename) : '');
      });
      w.on('error', () => {});
      if (typeof w.unref === 'function') w.unref();
      this._watchers.push(w);
    } catch {
      // ignore if directory cannot be watched
    }
  }

  _initWatchers() {
    if (this.vaultRoot) {
      this._attachWatcher(this.vaultRoot, { recursive: true }, (_evt, filename) => {
        const norm = filename.replace(/\\/g, '/');
        if (isIgnoredRel(norm)) return;
        this._debounceBump(`vault:${norm.startsWith('_tools/state/ledger.json') || norm.startsWith('01-Daily/') ? 'vi' : 'v'}`, () => {
          this.bump('vault');
          if (norm.includes('ledger.json') || norm.startsWith('01-Daily/')) {
            this.bump('inbox');
          }
        });
      });
    }

    this._attachWatcher(this.dataDir, { recursive: true }, (_evt, filename) => {
      const norm = filename.replace(/\\/g, '/');
      if (norm.endsWith('.tmp')) return;
      this._debounceBump(`data:${norm}`, () => {
        if (norm.includes('hooks_config.json') || norm.includes('guard_audit.jsonl') || norm.includes('hooks.json.bak')) {
          this.bump('hooks');
          if (norm.includes('hooks_config.json')) this.bump('vault');
        } else if (norm.includes('proposals')) {
          this.bump('inbox');
        } else if (norm.includes('drafts')) {
          this.bump('vault');
        }
      });
    });

    this._attachWatcher(this.pluginRoot, { recursive: false }, (_evt, filename) => {
      if (filename === 'hooks.json') {
        this._debounceBump('plugin:hooks.json', () => {
          this.bump('hooks');
        });
      }
    });
  }

  rebindVaultRoot(nextRoot) {
    this.vaultRoot = nextRoot || '';
    this.close();
    this._initWatchers();
    this.bump('vault');
    this.bump('inbox');
  }

  bump(kind) {
    if (kind === 'vault') this.vaultRev += 1;
    else if (kind === 'hooks') this.hooksRev += 1;
    else if (kind === 'inbox') this.inboxRev += 1;
    this.updatedAtMs = Date.now();
  }

  getSyncState({ activeFileRelPath = '' } = {}) {
    let activeFileExists = false;
    let activeFileSha256 = '';
    const rel = String(activeFileRelPath || '').trim();
    if (rel) {
      try {
        const { absPath } = resolveVaultPath(rel);
        if (existsSync(absPath) && statSync(absPath).isFile()) {
          activeFileExists = true;
          activeFileSha256 = createHash('sha256').update(readFileSync(absPath)).digest('hex');
        }
      } catch {
        activeFileExists = false;
        activeFileSha256 = '';
      }
    }

    return {
      vaultRev: this.vaultRev,
      hooksRev: this.hooksRev,
      inboxRev: this.inboxRev,
      updatedAtMs: this.updatedAtMs,
      activeFileRelPath: rel,
      activeFileExists,
      activeFileSha256,
    };
  }

  close() {
    for (const t of this._timers.values()) {
      clearTimeout(t);
    }
    this._timers.clear();
    for (const w of this._watchers) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    this._watchers = [];
  }
}
