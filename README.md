# Memory Vault Plugin (`agy-plugin-memory-vault`)

A full-page **Markdown vault workspace** for **Google Antigravity (AGY)**, built as a self-contained MCP App. It turns a folder of Markdown notes into an editor, a cross-agent activity timeline, a rule-proposal inbox, and a visual Hooks manager.

## Features

- **Vault orchestration** — directory tree (create / rename / move to Trash via `/usr/bin/trash`), CodeMirror 6 source editor with a sanitized Markdown preview (wikilink `[[...]]` navigation, frontmatter cards, outline), `⌘S` saves, and server-side draft protection so unsaved text survives a reload. `99-Legacy/` and `_tools/` are read-only by default with an explicit temporary unlock.
- **Search & daily timeline** — structured full-text search across the vault, a multi-agent daily-log timeline (`workbuddy` / `agy` / `codebuddy`), and one-click daily-log writing.
- **Review & promote inbox** — agents submit rule-change proposals (line-level diff review); you approve (applied through `_tools/vault_io.py`), reject, or archive them. A candidate ledger collects recurring friction evidence.
- **Hooks manager** — a `SessionStart` hook that injects L0 context with a token budget and conditional (cwd/workspace) rules, plus a `PreToolUse` guard that blocks direct vault writes and `rm`-style commands. Both are editable in the UI with dry-run tests, audit log, and backup/rollback of `hooks.json`.
- **MCP tools** — `vault_log`, `vault_search`, `vault_read`, `vault_status`, `vault_append`, `vault_patch`, `vault_replace`, `vault_propose`; all go through the vault CLI helpers with `flock` protection.

## Requirements

- **Google Antigravity** with MCP Apps and `global` sidebar entrypoint support
- **Node.js >= 22**
- **Python 3** (stdlib only)
- A Markdown vault directory. The default layout expects:

```
<VAULT_ROOT>/
├── 00-Core/          # persona / user / protocol rules
├── 00-Agents/<agent>/adapter.md
├── 01-Daily/<agent>/<YYYY-MM>/<YYYY-MM-DD>.md
├── 02-Reviews/
├── 99-Legacy/        # read-only archive
└── _tools/           # vault_io.py, vault_search.py — required
```

`_tools/vault_io.py` and `_tools/vault_search.py` are the write/search backend. They are specific to a vault layout; adapt or replace them for your own structure.

## Configuration

The plugin refuses to start until a vault root is configured. Pick one:

```bash
export VAULT_ROOT="/absolute/path/to/your/vault"
```

or create `${PLUGIN_DATA}/vault_config.json`:

```json
{ "vaultRoot": "/absolute/path/to/your/vault" }
```

Optional: `PYTHON_BIN=/path/to/python3` overrides interpreter discovery.

## Quick Install

`dist/` ships pre-bundled, so cloning is enough. Set `VAULT_ROOT` in the environment Antigravity starts with, then:

```bash
git clone https://github.com/chescheswu/agy-plugin-memory-vault.git ~/.gemini/config/plugins/chester-workflow
```

**Memory Vault** appears under **Plugins** in the left sidebar.

## Development

```bash
npm install
npm run build     # builds dist/app.html and dist/server.mjs
VAULT_ROOT=/path/to/vault npm run verify
```

## Privacy & Data Scope

- **100% local** — reads and writes only the configured vault directory; no telemetry and no external network requests.
- Drafts, hook configuration, proposals, and the audit log live in `${PLUGIN_DATA}`.

## License

MIT
