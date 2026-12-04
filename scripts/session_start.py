#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""SessionStart hook: inject Memory Vault L0 core + AGY adapter + workspace conditional routing."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import math
import os
import re
import sys
from pathlib import Path
from typing import Any

def _vault_root() -> Path:
    raw = (os.environ.get("VAULT_ROOT") or os.environ.get("CHESTER_VAULT_ROOT") or "").strip()
    if not raw:
        raise SystemExit(
            "VAULT_ROOT is not configured. Set the VAULT_ROOT environment variable to the absolute path of your vault."
        )
    return Path(raw).expanduser().resolve()


VAULT = _vault_root()

DEFAULT_L0_PATHS = [
    "00-Core/persona.md",
    "00-Core/user.md",
    "00-Core/protocol.md",
    "00-Agents/agy/adapter.md",
]

DEFAULT_TOKEN_BUDGET = 3000

DEFAULT_MCP_NOTE = (
    "## AGY MCP Vault 入口\n"
    "- 读写与检索主库优先调用 `chester-workflow-vault` MCP 工具："
    "`vault_log`（固定写入 `01-Daily/agy/`）、`vault_search`、`vault_read`、`vault_status`、"
    "`vault_propose`（向 Memory Vault 审阅队列提交 `00-Core/` / `00-Agents/` 规则变更提案）、"
    "`vault_append`、`vault_patch`、`vault_replace`（均在底层走 `_tools/vault_io.py` / `_tools/vault_search.py` 并保留 `flock`）。\n"
    "- 不要自动读取 `01-Daily/`、`99-Legacy/` 或 `skills-index.md`，仅在任务明确需要时按需读取或检索。"
)


def get_plugin_data_dir() -> Path:
    raw = os.environ.get("PLUGIN_DATA", "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / ".gemini" / "antigravity" / "plugin_data" / "chester-workflow"


def default_session_config() -> dict[str, Any]:
    return {
        "enabled": True,
        "tokenBudget": DEFAULT_TOKEN_BUDGET,
        "files": [{"path": p, "enabled": True} for p in DEFAULT_L0_PATHS],
        "conditionalRules": [],
        "includeMcpNote": True,
        "mcpNote": DEFAULT_MCP_NOTE,
    }


def _clean_conditional_rules(raw_rules: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_rules, list):
        return []
    out: list[dict[str, Any]] = []
    for idx, r in enumerate(raw_rules):
        if not isinstance(r, dict):
            continue
        pattern = str(r.get("workspacePattern") or "").strip()
        if not pattern:
            continue
        mode = str(r.get("matchMode") or "prefix").strip().lower()
        if mode not in ("prefix", "regex"):
            mode = "prefix"
        raw_files = r.get("files") if isinstance(r.get("files"), list) else []
        files = [str(f).strip() for f in raw_files if isinstance(f, str) and f.strip()]
        out.append({
            "id": str(r.get("id") or f"cond-{idx + 1}"),
            "label": str(r.get("label") or pattern),
            "enabled": bool(r.get("enabled", True)),
            "matchMode": mode,
            "workspacePattern": pattern,
            "files": files,
        })
    return out


def load_session_config() -> dict[str, Any]:
    cfg_path = get_plugin_data_dir() / "hooks_config.json"
    if not cfg_path.is_file():
        return default_session_config()
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return default_session_config()
        ss = raw.get("sessionStart")
        if not isinstance(ss, dict):
            return default_session_config()
        enabled = bool(ss.get("enabled", True))
        raw_budget = ss.get("tokenBudget", DEFAULT_TOKEN_BUDGET)
        try:
            token_budget = max(200, int(raw_budget))
        except (TypeError, ValueError):
            token_budget = DEFAULT_TOKEN_BUDGET

        raw_files = ss.get("files")
        files: list[dict[str, Any]] = []
        if isinstance(raw_files, list):
            for item in raw_files:
                if isinstance(item, dict) and isinstance(item.get("path"), str):
                    p = item["path"].strip()
                    if p:
                        files.append({"path": p, "enabled": bool(item.get("enabled", True))})
                elif isinstance(item, str) and item.strip():
                    files.append({"path": item.strip(), "enabled": True})
        else:
            files = [{"path": p, "enabled": True} for p in DEFAULT_L0_PATHS]

        conditional_rules = _clean_conditional_rules(ss.get("conditionalRules"))
        include_mcp = bool(ss.get("includeMcpNote", True))
        mcp_note = ss.get("mcpNote") if isinstance(ss.get("mcpNote"), str) else DEFAULT_MCP_NOTE
        return {
            "enabled": enabled,
            "tokenBudget": token_budget,
            "files": files,
            "conditionalRules": conditional_rules,
            "includeMcpNote": include_mcp,
            "mcpNote": mcp_note,
        }
    except Exception:
        return default_session_config()


def resolve_inside_vault(rel_or_abs: str) -> Path | None:
    try:
        p = Path(rel_or_abs).expanduser()
        if not p.is_absolute():
            p = VAULT / p
        rp = p.resolve()
        rp.relative_to(VAULT)
        return rp
    except Exception:
        return None


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return max(1, math.ceil(len(text) / 2.2))


def section_breakdown(text: str) -> list[dict[str, Any]]:
    if not text.strip():
        return []
    lines = text.splitlines()
    sections: list[dict[str, Any]] = []
    cur_heading = "(导语 / 顶层)"
    cur_lines: list[str] = []

    def flush():
        body = "\n".join(cur_lines).strip()
        if body:
            sections.append({
                "heading": cur_heading,
                "chars": len(body),
                "estTokens": estimate_tokens(body),
            })

    in_fence = False
    for line in lines:
        if line.lstrip().startswith("```"):
            in_fence = not in_fence
            cur_lines.append(line)
            continue
        if not in_fence and line.startswith("## "):
            flush()
            cur_heading = line[3:].strip() or "(未命名段落)"
            cur_lines = [line]
        else:
            cur_lines.append(line)
    flush()
    return sections


def _normalize_path_str(raw: str) -> str:
    s = raw.strip()
    if s.startswith("file://"):
        s = s[7:]
    try:
        return str(Path(s).expanduser().resolve()).rstrip("/") or "/"
    except Exception:
        return os.path.normpath(os.path.expanduser(s)).rstrip("/") or "/"


def normalize_context_paths(cwd: str = "", workspace_paths: list[str] | None = None) -> list[str]:
    seen: set[str] = set()
    out: list[str] = []
    candidates: list[str] = []
    if cwd:
        candidates.append(cwd)
    if workspace_paths:
        candidates.extend(workspace_paths)
    for raw in candidates:
        if not isinstance(raw, str) or not raw.strip():
            continue
        norm = _normalize_path_str(raw)
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
    return out


def match_conditional_rule(rule: dict[str, Any], context_paths: list[str]) -> tuple[bool, str]:
    if not rule.get("enabled", True) or not context_paths:
        return False, ""
    mode = rule.get("matchMode", "prefix")
    pat = rule.get("workspacePattern", "")
    if not pat:
        return False, ""
    if mode == "prefix":
        norm_pat = _normalize_path_str(pat)
        for cp in context_paths:
            if cp == norm_pat or cp.startswith(norm_pat + "/"):
                return True, cp
        return False, ""
    if mode == "regex":
        try:
            compiled = re.compile(pat)
        except re.error:
            return False, ""
        for cp in context_paths:
            if compiled.search(cp):
                return True, cp
        return False, ""
    return False, ""


def evaluate_session_start(context_paths: list[str] | None = None) -> dict[str, Any]:
    cfg = load_session_config()
    enabled = cfg["enabled"]
    token_budget = cfg["tokenBudget"]
    ctx_paths = context_paths or []

    file_entries: list[dict[str, Any]] = []
    parts: list[str] = []
    missing: list[str] = []
    injected_resolved: set[Path] = set()
    all_sections: list[dict[str, Any]] = []

    def process_file(rel_path: str, item_enabled: bool, source_label: str) -> dict[str, Any]:
        resolved = resolve_inside_vault(rel_path)
        if resolved is None:
            entry = {
                "path": rel_path,
                "enabled": item_enabled,
                "exists": False,
                "chars": 0,
                "estTokens": 0,
                "source": source_label,
                "sections": [],
                "error": "Path outside Vault",
            }
            if enabled and item_enabled:
                missing.append(f"{rel_path} (outside Vault)")
            return entry

        if resolved.is_file():
            try:
                text = resolved.read_text(encoding="utf-8").strip()
                rel_norm = str(resolved.relative_to(VAULT))
                chars = len(text)
                tokens = estimate_tokens(text)
                secs = section_breakdown(text)
                duplicate = resolved in injected_resolved
                entry = {
                    "path": rel_norm,
                    "enabled": item_enabled,
                    "exists": True,
                    "chars": chars,
                    "estTokens": tokens,
                    "source": source_label,
                    "deduplicated": duplicate,
                    "sections": secs,
                }
                if enabled and item_enabled and text and not duplicate:
                    injected_resolved.add(resolved)
                    parts.append(text)
                    for s in secs:
                        all_sections.append({
                            "path": rel_norm,
                            "heading": s["heading"],
                            "chars": s["chars"],
                            "estTokens": s["estTokens"],
                        })
                return entry
            except OSError as exc:
                if enabled and item_enabled:
                    missing.append(f"{resolved.name}: {exc}")
                return {
                    "path": rel_path,
                    "enabled": item_enabled,
                    "exists": False,
                    "chars": 0,
                    "estTokens": 0,
                    "source": source_label,
                    "sections": [],
                    "error": str(exc),
                }
        else:
            if enabled and item_enabled:
                missing.append(rel_path)
            return {
                "path": rel_path,
                "enabled": item_enabled,
                "exists": False,
                "chars": 0,
                "estTokens": 0,
                "source": source_label,
                "sections": [],
            }

    for item in cfg["files"]:
        file_entries.append(process_file(item["path"], bool(item["enabled"]), "base"))

    conditional_results: list[dict[str, Any]] = []
    for rule in cfg["conditionalRules"]:
        matched, matched_by = match_conditional_rule(rule, ctx_paths)
        rule_files_meta: list[dict[str, Any]] = []
        if matched:
            for rf in rule.get("files", []):
                entry = process_file(rf, True, f"rule:{rule['label']}")
                file_entries.append(entry)
                rule_files_meta.append(entry)
        conditional_results.append({
            "id": rule["id"],
            "label": rule["label"],
            "enabled": rule["enabled"],
            "matchMode": rule["matchMode"],
            "workspacePattern": rule["workspacePattern"],
            "matched": matched,
            "matchedBy": matched_by,
            "files": rule.get("files", []),
            "injectedCount": sum(1 for e in rule_files_meta if e.get("exists") and not e.get("deduplicated")),
        })

    if enabled and cfg["includeMcpNote"] and cfg["mcpNote"].strip():
        parts.append(cfg["mcpNote"].strip())

    if enabled and missing:
        parts.append("## L0 缺失提示\n" + "\n".join(f"- {m}" for m in missing))

    system_message = "\n\n---\n\n".join(parts) if enabled else ""
    total_chars = len(system_message)
    total_tokens = estimate_tokens(system_message)
    budget_pct = round((total_tokens / token_budget) * 100.0, 1) if token_budget > 0 else 0.0
    if total_tokens > token_budget:
        budget_status = "over"
    elif total_tokens >= token_budget * 0.8:
        budget_status = "warn"
    else:
        budget_status = "ok"

    all_sections.sort(key=lambda s: s["estTokens"], reverse=True)

    return {
        "enabled": enabled,
        "tokenBudget": token_budget,
        "budgetPct": budget_pct,
        "budgetStatus": budget_status,
        "contextPaths": ctx_paths,
        "systemMessage": system_message,
        "files": file_entries,
        "conditionalResults": conditional_results,
        "topSections": all_sections[:10],
        "totalChars": total_chars,
        "totalEstTokens": total_tokens,
        "missing": missing,
        "generatedAt": dt.datetime.now().isoformat(timespec="seconds"),
    }


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--cwd", default="")
    parser.add_argument("--workspace", action="append", default=[])
    args, _ = parser.parse_known_args()

    if args.dry_run:
        ctx_paths = normalize_context_paths(args.cwd, args.workspace)
        result = evaluate_session_start(ctx_paths)
        sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
        return

    stdin_data: dict[str, Any] = {}
    try:
        raw_in = sys.stdin.read()
        if raw_in.strip():
            parsed = json.loads(raw_in)
            if isinstance(parsed, dict):
                stdin_data = parsed
    except Exception:
        stdin_data = {}

    cwd_val = str(stdin_data.get("cwd") or "")
    ws_val = stdin_data.get("workspacePaths")
    ws_list = [str(x) for x in ws_val] if isinstance(ws_val, list) else []
    ctx_paths = normalize_context_paths(cwd_val, ws_list)

    result = evaluate_session_start(ctx_paths)
    if not result["enabled"] or not result["systemMessage"]:
        sys.stdout.write(json.dumps({"injectSteps": []}, ensure_ascii=False) + "\n")
        return

    payload = {
        "injectSteps": [
            {
                "systemMessage": {
                    "systemMessage": result["systemMessage"],
                }
            }
        ]
    }
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
