#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""PreToolUse hook: block direct edits to Memory Vault vault, rm commands, and configurable guard rules."""

from __future__ import annotations

import argparse
import datetime as dt
import json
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
PATH_KEYS = ("Path", "path", "TargetFile", "targetFile", "file_path", "filePath")
CMD_KEYS = ("CommandLine", "commandLine", "command")

RM_CMD_RE = re.compile(
    r"(?:^|[;&|\n]\s*|&&\s*|\|\|\s*)(?:/bin/|/usr/bin/)?rm(?:\s|$)"
)
RMTREE_RE = re.compile(r"\bshutil\.rmtree\s*\(")
MAX_AUDIT_LINES = 500


def get_plugin_data_dir() -> Path:
    raw = os.environ.get("PLUGIN_DATA", "").strip()
    if raw:
        return Path(raw).expanduser()
    return Path.home() / ".gemini" / "antigravity" / "plugin_data" / "chester-workflow"


def default_guard_config() -> dict[str, Any]:
    return {
        "enabled": True,
        "blockVaultDirectWrite": True,
        "blockRm": True,
        "logAudit": True,
        "extraDeniedCmdPatterns": [],
        "extraProtectedPaths": [],
    }


def load_guard_config() -> dict[str, Any]:
    cfg_path = get_plugin_data_dir() / "hooks_config.json"
    if not cfg_path.is_file():
        return default_guard_config()
    try:
        raw = json.loads(cfg_path.read_text(encoding="utf-8"))
        if not isinstance(raw, dict):
            return default_guard_config()
        ptg = raw.get("preToolGuard")
        if not isinstance(ptg, dict):
            return default_guard_config()
        return {
            "enabled": bool(ptg.get("enabled", True)),
            "blockVaultDirectWrite": bool(ptg.get("blockVaultDirectWrite", True)),
            "blockRm": bool(ptg.get("blockRm", True)),
            "logAudit": bool(ptg.get("logAudit", True)),
            "extraDeniedCmdPatterns": ptg.get("extraDeniedCmdPatterns")
            if isinstance(ptg.get("extraDeniedCmdPatterns"), list)
            else [],
            "extraProtectedPaths": ptg.get("extraProtectedPaths")
            if isinstance(ptg.get("extraProtectedPaths"), list)
            else [],
        }
    except Exception:
        # Fail conservatively: keep built-in protections active on corrupt config.
        return default_guard_config()


def is_under_path(raw_path: str, base: Path) -> bool:
    if not raw_path:
        return False
    try:
        resolved = Path(raw_path).expanduser().resolve()
        resolved.relative_to(base.resolve())
        return True
    except (OSError, ValueError):
        return False


def append_audit_log(entry: dict[str, Any]) -> None:
    try:
        data_dir = get_plugin_data_dir()
        data_dir.mkdir(parents=True, exist_ok=True)
        audit_path = data_dir / "guard_audit.jsonl"
        line = json.dumps(entry, ensure_ascii=False)
        existing: list[str] = []
        if audit_path.is_file():
            existing = audit_path.read_text(encoding="utf-8", errors="replace").splitlines()
        existing.append(line)
        if len(existing) > MAX_AUDIT_LINES:
            existing = existing[-MAX_AUDIT_LINES:]
        audit_path.write_text("\n".join(existing) + "\n", encoding="utf-8")
    except Exception:
        pass


def extract_cmd(args: dict[str, Any]) -> str:
    for k in CMD_KEYS:
        val = args.get(k)
        if isinstance(val, str):
            return val
    return ""


def extract_path(args: dict[str, Any]) -> str:
    for k in PATH_KEYS:
        val = args.get(k)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return ""


def evaluate_tool_call(data: dict[str, Any], cfg: dict[str, Any]) -> tuple[str, str, str, str]:
    """Returns (decision, reason, rule_id, target_summary)."""
    if not cfg["enabled"]:
        return "ask", "", "", ""

    tc = data.get("toolCall") or {}
    name = str(tc.get("name") or "").lower()
    args = tc.get("args") if isinstance(tc.get("args"), dict) else {}

    if name == "run_command":
        cmd = extract_cmd(args)
        if cfg["blockRm"] and cmd and (RM_CMD_RE.search(cmd) or RMTREE_RE.search(cmd)):
            return (
                "deny",
                "红线禁止 rm / shutil.rmtree，删除一律使用 /usr/bin/trash。",
                "builtin-block-rm",
                cmd[:200],
            )
        if cmd:
            for item in cfg["extraDeniedCmdPatterns"]:
                if not isinstance(item, dict) or not item.get("enabled", True):
                    continue
                pattern = item.get("pattern")
                if not isinstance(pattern, str) or not pattern:
                    continue
                try:
                    if re.search(pattern, cmd):
                        rule_id = str(item.get("id") or item.get("label") or "custom-cmd-rule")
                        reason = str(item.get("reason") or f"命中自定义禁用命令规则：{item.get('label') or pattern}")
                        return "deny", reason, rule_id, cmd[:200]
                except re.error:
                    continue
        return "ask", "", "", cmd[:200]

    if any(tok in name for tok in ("write", "edit", "replace_file")):
        target_path = extract_path(args)
        if cfg["blockVaultDirectWrite"] and target_path and is_under_path(target_path, VAULT):
            return (
                "deny",
                (
                    "禁止直接编辑主库 Memory Vault，请使用 chester-workflow-vault MCP 工具"
                    "（vault_log / vault_append / vault_patch / vault_replace）或 _tools/vault_io.py 以保持 flock 并发安全。"
                ),
                "builtin-block-vault-write",
                target_path[:200],
            )
        if target_path:
            for item in cfg["extraProtectedPaths"]:
                if not isinstance(item, dict) or not item.get("enabled", True):
                    continue
                raw_prefix = item.get("path")
                if not isinstance(raw_prefix, str) or not raw_prefix.strip():
                    continue
                try:
                    prefix_path = Path(raw_prefix.strip()).expanduser()
                    if not prefix_path.is_absolute():
                        prefix_path = VAULT / prefix_path
                    if is_under_path(target_path, prefix_path):
                        rule_id = str(item.get("id") or item.get("label") or "custom-path-rule")
                        reason = str(item.get("reason") or f"命中自定义受保护路径：{raw_prefix}")
                        return "deny", reason, rule_id, target_path[:200]
                except Exception:
                    continue
        return "ask", "", "", target_path[:200]

    return "ask", "", "", ""


def main() -> None:
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--dry-run", action="store_true")
    args, _ = parser.parse_known_args()

    try:
        data = json.loads(sys.stdin.read() or "{}")
        if not isinstance(data, dict):
            data = {}
    except Exception:
        if args.dry_run:
            sys.stdout.write(json.dumps({"decision": "ask", "reason": "", "ruleId": ""}) + "\n")
        else:
            sys.stdout.write('{"decision": "ask"}\n')
        return

    cfg = load_guard_config()
    decision, reason, rule_id, target = evaluate_tool_call(data, cfg)

    if args.dry_run:
        sys.stdout.write(
            json.dumps(
                {"decision": decision, "reason": reason, "ruleId": rule_id},
                ensure_ascii=False,
            )
            + "\n"
        )
        return

    if decision == "deny" and cfg.get("logAudit", True):
        tc = data.get("toolCall") or {}
        append_audit_log(
            {
                "ts": dt.datetime.now().isoformat(timespec="seconds"),
                "tool": str(tc.get("name") or ""),
                "target": target,
                "decision": decision,
                "ruleId": rule_id,
                "reason": reason,
                "conversationId": str(data.get("conversationId") or ""),
            }
        )

    out: dict[str, Any] = {"decision": decision}
    if reason:
        out["reason"] = reason
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
