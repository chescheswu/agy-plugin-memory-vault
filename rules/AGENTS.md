# Memory Vault Plugin Rules

- Memory Vault is active via the `chester-workflow-vault` MCP server.
- Always use `chester-workflow-vault` MCP tools (`vault_status`, `vault_search`, `vault_read`, `vault_log`, `vault_propose`, `vault_append`, `vault_patch`, `vault_replace`) instead of direct file writes inside the vault directory.
- Do not bulk-read `01-Daily/` or `99-Legacy/`; use two-stage `vault_search` followed by `vault_read` for specific sections.
- Propose updates to `00-Core/` or `00-Agents/` via `vault_propose` so the user can review and approve diffs in the **Review** tab.
- Consult the `memory-vault-adapter` skill when adapting a new workflow or agent to Memory Vault.
