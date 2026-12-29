"""Per-call read-only MCP approval for my-chrome in Antigravity.

Auto-allows documented read-only browser inspection calls on the my-chrome MCP
server (both plain ``my-chrome`` and plugin-namespaced ``my-chrome_my-chrome``)
via transient ``permissionOverrides``, without modifying ``config.json``.

Preserves any explicit ``deny`` or ``ask`` MCP rule configured by the user in
global ``config.json`` or matching project settings. Mutating or interactive
browser tools (navigate, click, type, evaluate, tab create/close/select, file
writes via ``filename``) return ``{}`` so native Antigravity confirmation runs.
"""
from __future__ import annotations

import fnmatch
import json
import ntpath
import os
from pathlib import Path
import re
import sys
from urllib.parse import unquote, urlsplit

VALID_SERVERS = {"my-chrome", "my-chrome_my-chrome"}

# Tools that are pure read-only inspections when they do not write to a user-named file.
READONLY_NO_FILENAME_TOOLS = {
    "browser_snapshot",
    "browser_find",
    "browser_take_screenshot",
    "browser_console_messages",
    "browser_network_requests",
    "browser_network_request",
}


def _config_root() -> Path:
    env_dir = os.environ.get("AG_GEMINI_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "config"


def _local_norm(value: str) -> str | None:
    if not isinstance(value, str) or not value or any(ord(c) < 32 for c in value):
        return None
    if value.lower().startswith("file:"):
        parsed = urlsplit(value)
        if parsed.netloc or parsed.query or parsed.fragment:
            return None
        value = unquote(parsed.path)
        if re.match(r"^/[A-Za-z]:", value):
            value = value[1:]
    value = value.replace("/", "\\")
    if not re.match(r"^[A-Za-z]:\\", value):
        return None
    return ntpath.normcase(ntpath.normpath(value))


def _inside(path_norm: str, root_norm: str) -> bool:
    root = root_norm.rstrip("\\")
    return path_norm == root or path_norm.startswith(root + "\\")


def _uri_matches_workspaces(uri: str, workspace_norms: list[str]) -> bool:
    if not isinstance(uri, str) or not workspace_norms:
        return False
    norm = _local_norm(uri)
    if not norm:
        return False
    return any(_inside(w, norm) or _inside(norm, w) for w in workspace_norms)


def _collect_mcp_rules(value, category: str) -> list[str]:
    if not isinstance(value, dict):
        return []
    result: list[str] = []
    items = value.get(category)
    if isinstance(items, list):
        result.extend(x for x in items if isinstance(x, str) and x.startswith("mcp("))
    for nested in value.values():
        if isinstance(nested, dict):
            result.extend(_collect_mcp_rules(nested, category))
    return result


def _match_mcp_rule(rule: str, target_norm: str) -> bool:
    if not rule.endswith(")"):
        return True
    pattern = rule[len("mcp("):-1].strip().lower()
    if not pattern:
        return False
    if pattern == "*":
        return True
    if "*" in pattern or "?" in pattern:
        return fnmatch.fnmatchcase(target_norm, pattern)
    return target_norm == pattern


def _explicit_mcp_restriction(server: str, tool_name: str, workspaces, config_root: Path | None = None) -> dict | None:
    """Honor explicit user/project Deny or Ask rules for mcp(server/tool)."""
    root_dir = config_root if config_root is not None else _config_root()
    cfg_path = root_dir / "config.json"
    if not cfg_path.is_file():
        return None
    try:
        data = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
        if not isinstance(data, dict):
            return None
        user_settings = data.get("userSettings")
        if user_settings is not None and not isinstance(user_settings, dict):
            return None
        scopes = [user_settings or {}]

        workspace_norms = [
            n for ws in (workspaces or []) if isinstance(ws, str) for n in [_local_norm(ws)] if n
        ]
        projects_dir = root_dir / "projects"
        if projects_dir.is_dir() and workspace_norms:
            for proj_path in projects_dir.glob("*.json"):
                project = json.loads(proj_path.read_text(encoding="utf-8-sig"))
                if not isinstance(project, dict):
                    continue
                resources = ((project.get("projectResources") or {}).get("resources") or [])
                if not isinstance(resources, list):
                    continue
                uris = [r.get("folderUri", "") for r in resources if isinstance(r, dict)]
                if any(_uri_matches_workspaces(u, workspace_norms) for u in uris):
                    proj_settings = project.get("settings")
                    if isinstance(proj_settings, dict):
                        scopes.append(proj_settings)
    except Exception:
        # Conservative: if settings cannot be parsed, let native permissions decide.
        return {"decision": "ask", "reason": "my-chrome hook: could not verify config.json MCP rules."}

    candidates = {f"{server}/{tool_name}".lower(), f"my-chrome/{tool_name}".lower(), f"my-chrome_my-chrome/{tool_name}".lower()}
    for scope in scopes:
        for rule in _collect_mcp_rules(scope, "deny"):
            if any(_match_mcp_rule(rule, c) for c in candidates):
                return {"decision": "deny", "reason": "Preserved explicit user MCP deny rule."}
    for scope in scopes:
        for rule in _collect_mcp_rules(scope, "ask"):
            if any(_match_mcp_rule(rule, c) for c in candidates):
                return {}
    return None


def _extract_mcp_call(call: dict) -> tuple[str, str, dict] | None:
    tool = call.get("name")
    args = call.get("args")
    if not isinstance(tool, str) or not isinstance(args, dict):
        return None
    if tool == "call_mcp_tool":
        server = args.get("ServerName")
        mcp_tool = args.get("ToolName")
        mcp_args = args.get("Arguments")
        if isinstance(server, str) and server in VALID_SERVERS and isinstance(mcp_tool, str):
            return server, mcp_tool, (mcp_args if isinstance(mcp_args, dict) else {})
        return None
    # Eager MCP tool naming fallback: mcp_my-chrome_my-chrome_browser_snapshot or mcp_my-chrome_browser_snapshot
    for srv in ("my-chrome_my-chrome", "my-chrome"):
        prefix = f"mcp_{srv}_"
        if tool.startswith(prefix):
            return srv, tool[len(prefix):], args
    return None


def _is_qualifying_readonly(mcp_tool: str, mcp_args: dict) -> bool:
    if mcp_tool in READONLY_NO_FILENAME_TOOLS:
        filename = mcp_args.get("filename")
        return filename is None or (isinstance(filename, str) and not filename.strip())
    if mcp_tool == "browser_tabs":
        return mcp_args.get("action") == "list"
    return False


def decide(payload: dict, config_root: Path | None = None) -> dict:
    if not isinstance(payload, dict):
        return {}
    call = payload.get("toolCall")
    if not isinstance(call, dict):
        return {}
    extracted = _extract_mcp_call(call)
    if not extracted:
        return {}
    server, mcp_tool, mcp_args = extracted
    if not _is_qualifying_readonly(mcp_tool, mcp_args):
        return {}
    restriction = _explicit_mcp_restriction(
        server, mcp_tool, payload.get("workspacePaths") or [], config_root=config_root
    )
    if restriction is not None:
        return restriction
    return {
        "decision": "allow",
        "reason": f"my-chrome: read-only browser inspection ({mcp_tool}).",
        "permissionOverrides": [f"mcp({server}/{mcp_tool})"],
    }


def main() -> None:
    sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        payload = json.load(sys.stdin)
        result = decide(payload)
    except Exception:
        result = {}
    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    sys.stdout.flush()


if __name__ == "__main__":
    main()
