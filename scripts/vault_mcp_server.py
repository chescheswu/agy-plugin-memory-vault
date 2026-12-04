#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Zero-dependency stdio MCP server wrapping Memory Vault _tools scripts."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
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
TOOLS = VAULT / "_tools"
VAULT_IO = TOOLS / "vault_io.py"
VAULT_SEARCH = TOOLS / "vault_search.py"
PYTHON = sys.executable

READONLY_PREFIXES = (
    (VAULT / "99-Legacy").resolve(),
    (VAULT / "01-Daily" / "workbuddy").resolve(),
)

SERVER_INFO = {
    "name": "chester-workflow-vault",
    "version": "1.0.0",
}

TOOL_DEFS = [
    {
        "name": "vault_log",
        "description": (
            "Append a structured daily log entry for AGY into "
            "01-Daily/agy/YYYY-MM/YYYY-MM-DD.md via _tools/vault_io.py log (with flock)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "project": {
                    "type": "string",
                    "description": "Project keyword (e.g. MScGAH, COMP5541, workflow, env, general).",
                },
                "title": {
                    "type": "string",
                    "description": "Self-contained topic heading without leading timestamp.",
                },
                "body": {
                    "type": "string",
                    "description": "Markdown body text for the entry.",
                },
                "date": {
                    "type": "string",
                    "description": "Optional YYYY-MM-DD override (defaults to today).",
                },
                "time": {
                    "type": "string",
                    "description": "Optional HH:MM override (defaults to now).",
                },
                "dry_run": {
                    "type": "boolean",
                    "description": "If true, validate without writing to disk.",
                },
            },
            "required": ["project", "title", "body"],
        },
    },
    {
        "name": "vault_search",
        "description": (
            "Stage-1 two-step search across Memory Vault daily logs (WorkBuddy & AGY) "
            "and/or 99-Legacy via _tools/vault_search.py find. Returns 1-line summaries only."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {
                    "type": "string",
                    "description": "Space-separated search keywords.",
                },
                "project": {
                    "type": "string",
                    "description": "Optional project tag filter.",
                },
                "agent": {
                    "type": "string",
                    "enum": ["all", "workbuddy", "agy", "legacy"],
                    "description": "Filter by agent source (default: all).",
                },
                "scope": {
                    "type": "string",
                    "enum": ["daily", "legacy", "all"],
                    "description": "Search scope (default: all).",
                },
                "days": {
                    "type": "integer",
                    "description": "Optional recent-days window.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Maximum lines to return (default: 20).",
                },
            },
            "required": ["query"],
        },
    },
    {
        "name": "vault_read",
        "description": (
            "Stage-2 single-section reader via _tools/vault_search.py read. "
            "Fetches only the matched heading section (capped at 3000 chars by default)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": {
                    "type": "string",
                    "description": "Absolute or vault-relative path to the Markdown file.",
                },
                "section": {
                    "type": "string",
                    "description": "Exact or unique substring of the section heading.",
                },
                "limit": {
                    "type": "integer",
                    "description": "Max characters to return (default: 3000).",
                },
            },
            "required": ["file", "section"],
        },
    },
    {
        "name": "vault_status",
        "description": "Check Memory Vault daily and legacy status via _tools/vault_io.py status.",
        "inputSchema": {
            "type": "object",
            "properties": {},
        },
    },
    {
        "name": "vault_append",
        "description": (
            "Append Markdown content to a writable file inside Memory Vault via "
            "_tools/vault_io.py append (blocks 99-Legacy and 01-Daily/workbuddy)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": {
                    "type": "string",
                    "description": "Absolute or vault-relative path inside Memory Vault.",
                },
                "content": {
                    "type": "string",
                    "description": "Markdown text to append.",
                },
                "expect_sha256": {
                    "type": "string",
                    "description": "Optional expected SHA-256 hex digest for optimistic locking.",
                },
            },
            "required": ["file", "content"],
        },
    },
    {
        "name": "vault_patch",
        "description": (
            "Exact snippet replacement in a writable Memory Vault file via "
            "_tools/vault_io.py patch (blocks 99-Legacy and 01-Daily/workbuddy)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": {
                    "type": "string",
                    "description": "Absolute or vault-relative path inside Memory Vault.",
                },
                "find": {
                    "type": "string",
                    "description": "Exact existing text to replace.",
                },
                "replace": {
                    "type": "string",
                    "description": "Replacement text.",
                },
                "expect_sha256": {
                    "type": "string",
                    "description": "Optional expected SHA-256 hex digest.",
                },
                "all": {
                    "type": "boolean",
                    "description": "Replace all occurrences instead of requiring a unique match.",
                },
            },
            "required": ["file", "find", "replace"],
        },
    },
    {
        "name": "vault_replace",
        "description": (
            "Whole-file replacement in a writable Memory Vault file via "
            "_tools/vault_io.py replace (requires expect_sha256 when overwriting existing files; "
            "blocks 99-Legacy and 01-Daily/workbuddy)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "file": {
                    "type": "string",
                    "description": "Absolute or vault-relative path inside Memory Vault.",
                },
                "content": {
                    "type": "string",
                    "description": "Full replacement content.",
                },
                "expect_sha256": {
                    "type": "string",
                    "description": "Optional expected SHA-256 hex digest.",
                },
            },
            "required": ["file", "content"],
        },
    },
]


def resolve_vault_path(raw: str, check_writable: bool = False) -> Path:
    p = Path(raw).expanduser()
    if not p.is_absolute():
        p = VAULT / p
    rp = p.resolve()
    try:
        rp.relative_to(VAULT)
    except ValueError:
        raise ValueError(f"路径不在主库内：{rp}")
    if check_writable:
        for ro in READONLY_PREFIXES:
            try:
                rp.relative_to(ro)
                raise ValueError(f"只读保护区禁止写入：{rp}")
            except ValueError as exc:
                if "只读保护区" in str(exc):
                    raise
    return rp


def run_script(cmd: list[str]) -> tuple[int, str]:
    env = os.environ.copy()
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    proc = subprocess.run(cmd, capture_output=True, text=True, env=env)
    out = "\n".join(x for x in (proc.stdout.strip(), proc.stderr.strip()) if x)
    return proc.returncode, out or ("OK" if proc.returncode == 0 else "FAIL")


def write_tmp(text: str) -> Path:
    fh = tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".md", delete=False)
    try:
        fh.write(text)
    finally:
        fh.close()
    return Path(fh.name)


def handle_tool(name: str, args: dict[str, Any]) -> tuple[bool, str]:
    tmps: list[Path] = []
    try:
        if name == "vault_log":
            body_tmp = write_tmp(str(args["body"]))
            tmps.append(body_tmp)
            cmd = [
                PYTHON,
                str(VAULT_IO),
                "log",
                "--agent",
                "agy",
                "--project",
                str(args["project"]),
                "--title",
                str(args["title"]),
                "--body-file",
                str(body_tmp),
            ]
            if args.get("date"):
                cmd += ["--date", str(args["date"])]
            if args.get("time"):
                cmd += ["--time", str(args["time"])]
            if args.get("dry_run"):
                cmd.append("--dry-run")
            rc, out = run_script(cmd)
            return rc != 0, out

        if name == "vault_search":
            query_terms = str(args["query"]).split()
            if not query_terms:
                return True, "query 不能为空"
            cmd = [PYTHON, str(VAULT_SEARCH), "find", "--query", *query_terms]
            if args.get("project"):
                cmd += ["--project", str(args["project"])]
            if args.get("agent"):
                cmd += ["--agent", str(args["agent"])]
            if args.get("scope"):
                cmd += ["--scope", str(args["scope"])]
            if args.get("days") is not None:
                cmd += ["--days", str(int(args["days"]))]
            if args.get("limit") is not None:
                cmd += ["--limit", str(int(args["limit"]))]
            rc, out = run_script(cmd)
            return rc != 0, out

        if name == "vault_read":
            target = resolve_vault_path(str(args["file"]), check_writable=False)
            cmd = [
                PYTHON,
                str(VAULT_SEARCH),
                "read",
                "--file",
                str(target),
                "--section",
                str(args["section"]),
            ]
            if args.get("limit") is not None:
                cmd += ["--limit", str(int(args["limit"]))]
            rc, out = run_script(cmd)
            return rc != 0, out

        if name == "vault_status":
            rc, out = run_script([PYTHON, str(VAULT_IO), "status"])
            return rc != 0, out

        if name == "vault_append":
            target = resolve_vault_path(str(args["file"]), check_writable=True)
            ctmp = write_tmp(str(args["content"]))
            tmps.append(ctmp)
            cmd = [
                PYTHON,
                str(VAULT_IO),
                "append",
                "--file",
                str(target),
                "--content-file",
                str(ctmp),
            ]
            if args.get("expect_sha256"):
                cmd += ["--expect-sha256", str(args["expect_sha256"])]
            rc, out = run_script(cmd)
            return rc != 0, out

        if name == "vault_patch":
            target = resolve_vault_path(str(args["file"]), check_writable=True)
            ftmp = write_tmp(str(args["find"]))
            rtmp = write_tmp(str(args["replace"]))
            tmps.extend([ftmp, rtmp])
            cmd = [
                PYTHON,
                str(VAULT_IO),
                "patch",
                "--file",
                str(target),
                "--find-file",
                str(ftmp),
                "--replace-file",
                str(rtmp),
            ]
            if args.get("expect_sha256"):
                cmd += ["--expect-sha256", str(args["expect_sha256"])]
            if args.get("all"):
                cmd.append("--all")
            rc, out = run_script(cmd)
            return rc != 0, out

        if name == "vault_replace":
            target = resolve_vault_path(str(args["file"]), check_writable=True)
            ctmp = write_tmp(str(args["content"]))
            tmps.append(ctmp)
            cmd = [
                PYTHON,
                str(VAULT_IO),
                "replace",
                "--file",
                str(target),
                "--content-file",
                str(ctmp),
            ]
            if args.get("expect_sha256"):
                cmd += ["--expect-sha256", str(args["expect_sha256"])]
            rc, out = run_script(cmd)
            return rc != 0, out

        return True, f"未知工具：{name}"
    except Exception as exc:
        return True, f"FAIL {exc}"
    finally:
        for t in tmps:
            try:
                t.unlink(missing_ok=True)
            except OSError:
                pass


def send(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main() -> None:
    for line in sys.stdin:
        raw = line.strip()
        if not raw:
            continue
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError as exc:
            send({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": str(exc)}})
            continue

        req_id = msg.get("id")
        method = msg.get("method")
        params = msg.get("params") or {}

        if req_id is None:
            continue

        if method == "initialize":
            proto = params.get("protocolVersion") or "2025-03-26"
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": proto,
                        "capabilities": {"tools": {}},
                        "serverInfo": SERVER_INFO,
                    },
                }
            )
        elif method == "ping":
            send({"jsonrpc": "2.0", "id": req_id, "result": {}})
        elif method == "tools/list":
            send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": TOOL_DEFS}})
        elif method == "tools/call":
            tname = params.get("name", "")
            targs = params.get("arguments") or {}
            is_err, text = handle_tool(tname, targs)
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": text}],
                        "isError": is_err,
                    },
                }
            )
        else:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )


if __name__ == "__main__":
    main()
