---
name: memory-vault-adapter
description: >-
  Guide for AI agents to adapt to and interact with a local-first Memory Vault
  using MCP tools (`vault_status`, `vault_search`, `vault_read`, `vault_log`,
  `vault_propose`, `vault_append`, `vault_patch`, `vault_replace`). Activate
  when reading, logging, searching, or proposing rule updates to Memory Vault,
  or when onboarding a new AI assistant to an existing vault.
---

# Memory Vault Agent Adaptation Guide

Memory Vault is a local-first, cross-agent Markdown knowledge base. Never edit vault files directly with raw filesystem tools when the `chester-workflow-vault` MCP server is available—always go through its MCP tools so file locks (`flock`-style `.locks/`) and audit guardrails remain intact.

## Vault Layout

- `00-Core/` — Long-term rules, operating principles (`agent.md`, `protocol.md`), and user profile (`user.md`).
- `00-Agents/<agent>/` — Per-assistant adapter notes (e.g., `00-Agents/agy/adapter.md`).
- `01-Daily/<agent>/YYYY-MM/YYYY-MM-DD.md` — Chronological daily session logs.
- `99-Legacy/` — Archived read-only reference material (do not auto-inject or mutate).

## MCP Tool Contract

| Tool | Purpose |
| --- | --- |
| `vault_status` | Check active vault path, file counts, and health. |
| `vault_search` | Stage-1 search across daily logs / core / legacy (returns 1-line summaries). |
| `vault_read` | Stage-2 section reader (fetches a single heading section, capped at 3000 chars). |
| `vault_log` | Append a structured daily log entry (`project`, `title`, `body`) into `01-Daily/agy/`. |
| `vault_propose` | Stage a `patch` / `append` / `replace` proposal for `00-Core/` or `00-Agents/` in the Review queue. |
| `vault_append` / `vault_patch` / `vault_replace` | Atomic locked writes to writable vault notes (blocks `99-Legacy/`). |
| `open_memory_vault` | Open the interactive Memory Vault UI (`vault`, `graph`, `review`, `settings`). |

## Agent Adaptation Checklist

1. **Check status first**: Call `vault_status` to confirm the vault is initialized.
2. **Read core protocol**: Use `vault_read` on `00-Core/protocol.md` and `00-Core/agent.md`. Read `00-Core/user.md` only when personal context or preferences are needed.
3. **Register your adapter**: Check `00-Agents/<your-agent>/adapter.md`; if missing, create or propose one documenting your agent's conventions.
4. **Respect read boundaries**: Never bulk-read `01-Daily/` or `99-Legacy/`. Use two-stage `vault_search` -> `vault_read`.
5. **Log meaningful sessions**: At the end of substantial work, decisions, or debugging breakthroughs, call `vault_log` with a clear `project` tag and concise summary.
6. **Propose rule changes safely**: Never silently overwrite `00-Core/` or `00-Agents/` rules; use `vault_propose` so the user can inspect the diff and approve it in **Review**.
