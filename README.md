<div align="center">

<img src="./assets/logo.svg" alt="Memory Vault Logo" width="76" height="76" />

# Memory Vault for Antigravity

**Give your AI agents a persistent, visual brain — 100% local, zero-config, and completely under your control.**

**English** | [简体中文](./README.zh-CN.md)

[![Version](https://img.shields.io/badge/version-v3.0.0-6366f1?style=flat-square)](https://github.com/chescheswu/agy-plugin-memory-vault/releases/latest)
[![Engine](https://img.shields.io/badge/engine-Pure_Node.js_%C2%B7_Zero_Python-10b981?style=flat-square)](#requirements)
[![Privacy](https://img.shields.io/badge/privacy-100%25_Local_%26_Offline-0ea5e9?style=flat-square)](#privacy--security)
[![Protocol](https://img.shields.io/badge/MCP_App-Google_Antigravity-f59e0b?style=flat-square)](#30-second-install)
[![License](https://img.shields.io/badge/license-MIT-64748b?style=flat-square)](./LICENSE)

<br />

[30-Second Install](#30-second-install) · [What's New in v3.0](#-whats-new-in-v30) · [4 Power Workspaces](#-inside-memory-vault) · [Connect Any AI Agent](#-connect-your-ai-agents) · [MCP Tools](#mcp-tools-reference)

</div>

---

## Why Memory Vault?

Every new AI chat starts with amnesia. You repeat your coding standards, project context, and preferences over and over — and when an agent *does* try to save notes, it scatters files randomly or silently overwrites your rules.

**Memory Vault** turns a clean local folder of Obsidian-compatible Markdown files into a **shared, governed, visual memory hub** for Google Antigravity and every AI assistant you use:

- **Zero Amnesia** — Automatically injects your core rules & context (`SessionStart`) within a strict token budget at the start of every session.
- **Zero Blind Overwrites** — Agents never silently rewrite your core rules. They submit **Proposals** with inline diffs for *you* to approve or reject in one click.
- **Zero Lock-In** — Plain `.md` files on your own disk. Open them in Obsidian, VS Code, or Memory Vault's built-in CodeMirror 6 workspace — no cloud, no database lock-in.

> ### ✨ What's New in v3.0
> - **Pure Node.js Engine (Zero Python)** — Removed all Python/Conda dependencies. Clone and run with Node.js alone.
> - **Interactive Memory Tree (`Graph`)** — Watch your knowledge grow with `+` added, `~` edited, `−` deleted, and `✦` AI-proposed nodes, `#keywords`, and Git commit time-travel replay.
> - **Unified `Review` Workbench** — Combines AI **Proposals**, cross-agent **Journal**, and auto-mined **Insights** (recurring topics & lessons surfaced from daily logs).
> - **30-Second Setup Wizard** — First-time users get an interactive 3-step wizard to scaffold a ready-to-use vault (or link an existing Obsidian folder).
> - **Built-in Agent Guide** — Ships `rules/AGENTS.md`, `skills/memory-vault-adapter/SKILL.md`, and 1-click **Copy Agent Guide** for external assistants.
> - **Mobile & Compact UI** — Single-row responsive header, `⌘K` Command Palette, and subtle `i` info tooltips everywhere.

---

## 🧠 Inside Memory Vault

Memory Vault opens as a full-page native workspace inside Antigravity with **4 focused tabs**:

### 1. `Vault` — Distraction-Free Markdown Studio
- **CodeMirror 6 editor** with live sanitized Markdown preview, `[[wikilink]]` navigation, and `⌘K` Command Palette.
- **Crash-proof drafts** & **SHA-256 conflict protection** so concurrent edits never clobber your notes.
- **Read-only archive zones** (`99-Legacy/`) stay locked by default to prevent accidental AI mutations.

### 2. `Graph` — Interactive Memory Tree
- Obsidian-inspired HTML5 Canvas with **3 morphing layouts**: `Tree` (hierarchical), `Radial` (orbit), and `Graph` (force-directed).
- **Live memory diffs at a glance**:
  - 🟢 `+` **Added** (emerald) · 🟡 `~` **Modified** (amber) · 🔴 `−` **Deleted** (rose ghost) · 🟣 `✦` **Pending AI Proposal** (violet)
- **Time-Travel Replay** — Scrub through recent Git commits to watch how your agent memory evolved over time, or click any node to inspect its diff and jump straight to the file.

### 3. `Review` — Proposals, Journal & Auto-Mined Insights
- **Proposals** — Review every AI-suggested edit to `00-Core/` or `00-Agents/` with line-by-line diffs. Approve (atomic locked write) or reject with one click.
- **Journal** — Unified chronological feed of daily session logs across agents (`agy`, `claude`, `cursor`, `codebuddy`) plus quick `+ Log` entry.
- **Insights** — Automatically mines `01-Daily/` over `14d` / `30d` / `90d` for recurring `project:<name>`, `#tags`, and rule/pitfall signals — with clickable evidence links so nothing valuable gets buried.

### 4. `Settings` — Lifecycle Hooks & Safety Guardrails
- **`SessionStart` Context Router** — Pick which L0 core files load on startup, set a token budget, and add workspace-specific conditional routing rules with live dry-run preview.
- **`PreToolUse` Safety Guardrails** — Blocks dangerous `rm -rf` commands and unauthorized direct writes inside the vault (forcing agents through safe locked MCP tools), complete with an audit log.
- **Active Vault & Agent Guide** — Switch vaults anytime or click **Copy Agent Guide** to onboard external tools.

```mermaid
flowchart LR
  A["AI Agents<br/>(Antigravity / Claude / Cursor / Codex)"] -->|1. Startup L0 Context| B["SessionStart Hook"]
  A -->|2. Safe Reads & Logs| C["9 MCP Tools + PreToolUse Guard"]
  C -->|Atomic Locked I/O| D[("Local Markdown Vault<br/>00-Core · 00-Agents · 01-Daily")]
  C -->|Staged Rule Diffs| E["Review Workbench<br/>(Approve / Reject)"]
  E -->|Approved| D
  D <-->|Live Sync & Graph| F["Memory Vault App<br/>Vault · Graph · Review · Settings"]
```

---

## ⚡ 30-Second Install

### Requirements
- **Google Antigravity** (with MCP Apps & Plugins support)
- **Node.js >= 20** (no Python, no extra build tools required — `dist/` ships pre-bundled!)

### Option A: One-Line `git clone` (Recommended — Easy 1-Command Updates)

```bash
git clone https://github.com/chescheswu/agy-plugin-memory-vault.git ~/.gemini/config/plugins/chester-workflow
```

> **To update later:** `cd ~/.gemini/config/plugins/chester-workflow && git pull`

### Option B: Download Release ZIP (No Git Needed)

1. Download **`agy-plugin-memory-vault-v3.0.0.zip`** from the [**Latest Release**](https://github.com/chescheswu/agy-plugin-memory-vault/releases/latest).
2. Unzip it directly into `~/.gemini/config/plugins/chester-workflow` (make sure `plugin.json` sits at `~/.gemini/config/plugins/chester-workflow/plugin.json`).

### First Launch (3-Step Setup Wizard)

1. Open **Google Antigravity** and click **Memory Vault** under **Plugins** in the left sidebar (or simply ask your agent: `"Open Memory Vault"`).
2. On a fresh machine, the **3-Step Setup Wizard** greets you automatically:
   - Choose **Create a New Vault** (e.g. `~/Documents/Memory Vault`, scaffolds `00-Core/`, `00-Agents/`, `01-Daily/`, `Welcome.md`, and optional `git init`) **or** **Link an Existing Folder** (works with any Obsidian vault).
3. Try one of the starter prompts right away:
   - `"Open Memory Vault"`
   - `"Log today's progress to Memory Vault"`
   - `"Search recent daily logs in Memory Vault"`

> **Upgrading from v2.x?** Your existing `VAULT_ROOT` environment variable and `${PLUGIN_DATA}/vault_config.json` continue working seamlessly without re-running onboarding.

---

## 🤖 Connect Your AI Agents

- **Google Antigravity**: Works out of the box! The plugin bundles [`rules/AGENTS.md`](./rules/AGENTS.md) and [`skills/memory-vault-adapter/SKILL.md`](./skills/memory-vault-adapter/SKILL.md), teaching Antigravity agents to search before reading, log meaningful sessions, and propose core edits safely.
- **Claude Code / Cursor / Codex / CodeBuddy**: Open **Settings → Copy Agent Guide** inside Memory Vault and paste the generated snippet into your assistant's system prompt or `CLAUDE.md` / `.cursorrules`.

---

## 📖 Reference

<details>
<summary><strong>MCP Tools Reference (9 Tools)</strong></summary>

| Tool | Audience | What It Does |
| :--- | :--- | :--- |
| `open_memory_vault` | User / Agent | Opens the full-page Memory Vault workspace (`vault`, `graph`, `review`, `settings`). |
| `vault_status` | Agent | Reports active vault path, directory counts, and health. |
| `vault_search` | Agent | Stage-1 fast search across daily logs, core rules, or legacy notes (returns concise 1-line summaries). |
| `vault_read` | Agent | Stage-2 section reader (fetches a specific `# Heading` section, capped for token safety). |
| `vault_log` | Agent | Appends a structured daily entry (`project`, `title`, `body`) into `01-Daily/agy/YYYY-MM/YYYY-MM-DD.md`. |
| `vault_propose` | Agent | Stages a `patch`, `append`, or `replace` diff for `00-Core/` or `00-Agents/` into the **Review** queue. |
| `vault_append` | Agent | Atomically appends content to a writable note with `.locks/` protection. |
| `vault_patch` | Agent | Atomically replaces an exact text snippet in a writable note. |
| `vault_replace` | Agent | Atomically replaces a note's full content (blocks `99-Legacy/`). |

</details>

<details>
<summary><strong>Standard Vault Directory Layout</strong></summary>

```text
<YOUR_VAULT>/
├── Welcome.md                          # Landing note created by Setup Wizard
├── 00-Core/
│   ├── agent.md                        # AI operating rules & boundaries (L0 startup context)
│   ├── protocol.md                     # Vault read/write & proposal conventions
│   └── user.md                         # Your personal preferences & workflow context
├── 00-Agents/
│   └── agy/adapter.md                  # Per-agent adapter conventions
├── 01-Daily/
│   └── <agent>/YYYY-MM/YYYY-MM-DD.md   # Chronological daily session logs
└── 99-Legacy/                          # Read-only archive (locked against accidental edits)
```

</details>

---

## 🔒 Privacy & Security

- **100% Local & Offline** — Zero telemetry, zero external API calls, zero cloud sync required. All UI assets (`dist/app.html`) and server code (`dist/server.mjs`) are bundled locally.
- **Atomic File Locking** — Every write uses `.locks/` lockfiles + temp-file rename to prevent race conditions when multiple agents run concurrently.
- **Fail-Safe Guardrails** — Even if `hooks_config.json` becomes corrupted, `PreToolUse` still blocks destructive `rm -rf` commands and unauthorized vault writes.

---

## 🛠️ Development

Want to customize the UI or contribute?

```bash
git clone https://github.com/chescheswu/agy-plugin-memory-vault.git
cd agy-plugin-memory-vault
npm install
npm run build     # Bundles dist/app.html (< 2 MiB) & dist/server.mjs
npm run verify    # Runs pure-Node hooks fail-safe & full MCP stdio integration tests
```

---

## 📄 License

[MIT](./LICENSE) © [chescheswu](https://github.com/chescheswu)
