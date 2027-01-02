"""Per-call read-only MCP approval + Gruper-style short group routing for my-chrome v2.0.2.

1. Records the active ``conversationId``, a compact Gruper-style fallback group
   label (Course Code > Specific Project Folder > Core Conversation Topic Keyword),
   and a FIFO ``(convId, tool, argsHash, ts)`` ticket into
   ``%TEMP%\\agy-my-chrome-state\\routing.json`` (protected by ``routing.lock``)
   before every ``my-chrome`` tool call so ``cursor-proxy.mjs`` routes each call to
   its exact ``✦ <ShortName>`` blue Chrome tab group even across interleaved
   user-approval waits.
2. Auto-allows documented read-only browser inspection calls, ``browser_set_group``,
   and pure read-only ``browser_batch`` calls via transient ``permissionOverrides``,
   without modifying ``config.json``.
3. Preserves any explicit ``deny`` or ``ask`` MCP rule configured by the user in
   global ``config.json`` or matching ``projects/*.json`` settings with isolated
   per-file parsing and ``deny``-first evaluation.
"""
from __future__ import annotations

import contextlib
import fnmatch
import hashlib
import json
import math
import ntpath
import os
from pathlib import Path
import re
import sqlite3
import sys
import tempfile
import time
from urllib.parse import unquote, urlsplit

VALID_SERVERS = {"my-chrome", "my-chrome_my-chrome"}

READONLY_NO_FILENAME_TOOLS = {
    "browser_snapshot",
    "browser_find",
    "browser_take_screenshot",
    "browser_console_messages",
    "browser_network_requests",
    "browser_network_request",
}

DISALLOWED_BATCH_STEP_TOOLS = {
    "browser_batch",
    "browser_set_group",
    "browser_run_code_unsafe",
}

TICKET_TTL_SECONDS = 900
MAX_TICKETS = 64
LOCK_TIMEOUT_SECONDS = 1.5
LOCK_RETRY_SLEEP_SECONDS = 0.008
LOCK_STALE_SECONDS = 2.5

# Academic course code pattern (e.g. COMP3278, ECO1104, FINA1310, MATH1853, CCST9015)
COURSE_CODE_RE = re.compile(r"\b([A-Z]{3,4})\s?-?\s?(\d{4}[A-Z]?)\b", re.IGNORECASE)
NON_COURSE_PREFIXES = {
    "HTTP", "PORT", "YEAR", "UTF8", "IPV4", "IPV6", "HTML", "JSON", "UUID",
    "NODE", "RUST", "TEST", "TASK", "STEP", "LINE", "PAGE", "FILE", "CODE",
}

GENERIC_DIR_NAMES = {
    "sandbox", "hku", "onedrive", "documents", "文档", "desktop", "downloads",
    "users", "user", "home", "workspace", "workspaces", "work", "projects", "repos", "src",
    "temp", "tmp", "scratch", "antigravity", "hermes", "year 1", "year 2",
    "year 3", "year 4", "sh sem", "fh sem", "sem 1", "sem 2",
} | {
    _u.strip().lower()
    for _u in (
        Path.home().name,
        os.environ.get("USERNAME", ""),
        os.environ.get("USER", ""),
    )
    if _u and _u.strip()
}

STOP_WORDS = {
    "a", "an", "the", "to", "in", "on", "at", "of", "for", "with", "by", "from",
    "and", "or", "into", "onto", "about", "using", "use", "via", "my", "our",
    "your", "this", "that", "these", "those", "check", "open", "view", "read",
    "find", "search", "update", "fix", "add", "create", "make", "build", "run",
    "test", "help", "please", "how", "what", "why", "when", "where", "can", "you",
    "chrome", "browser", "tab", "tabs", "page", "pages", "site", "website", "web",
    "agy", "antigravity", "usemychrome", "my-chrome", "mcp", "integrate", "integration",
    "看看", "查看", "打开", "帮我", "用", "在", "我的", "浏览器", "网页", "页面", "一下", "继续",
}

KNOWN_ABBREVS = {
    "api": "API",
    "aws": "AWS",
    "gcp": "GCP",
    "ssh": "SSH",
    "dns": "DNS",
    "vpn": "VPN",
    "cdn": "CDN",
    "pdf": "PDF",
    "sql": "SQL",
    "ui": "UI",
    "ux": "UX",
    "pr": "PR",
    "ci": "CI",
    "llm": "LLM",
    "ai": "AI",
    "oauth": "OAuth",
    "github": "GitHub",
    "gitlab": "GitLab",
    "youtube": "YouTube",
    "openai": "OpenAI",
    "claude": "Claude",
    "codex": "Codex",
    "hermes": "Hermes",
    "gruper": "Gruper",
    "sluice": "Sluice",
    "moodle": "Moodle",
    "learnus": "LearnUs",
    "yonsei": "Yonsei",
    "playwright": "Playwright",
}


def _config_root() -> Path:
    env_dir = os.environ.get("AG_GEMINI_CONFIG_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path.home() / ".gemini" / "config"


def _state_dir() -> Path:
    env_dir = os.environ.get("AGY_MY_CHROME_STATE_DIR", "").strip()
    if env_dir:
        return Path(env_dir)
    return Path(tempfile.gettempdir()) / "agy-my-chrome-state"


def _summaries_db_path() -> Path:
    env_db = os.environ.get("AGY_SUMMARIES_DB_PATH", "").strip()
    if env_db:
        return Path(env_db)
    return Path.home() / ".gemini" / "antigravity" / "conversation_summaries.db"


def normalize_short_name(raw: str | None) -> str:
    """Normalize an explicit or derived group label into a clean short name (without '✦ ')."""
    if not isinstance(raw, str):
        return ""
    s = raw.strip()
    # Strip any leading symbol / AGY prefixes (even if stacked, e.g. "✦ AGY · Visa")
    while True:
        nxt = re.sub(r"^(?:✦|∧|⋀|▲|🛸|(?:AGY|Antigravity)(?=[\s·:\-–—]))[\s·:\-–—]*", "", s, flags=re.IGNORECASE).strip()
        if nxt == s:
            break
        s = nxt
    s = re.sub(r"\s+", " ", s)
    s = s.strip(" \"'`·:-–—|[]()")
    if not s:
        return ""
    if len(s) > 18:
        # Keep at most 1-2 words within 18 chars
        words = s.split(" ")
        acc: list[str] = []
        for w in words[:2]:
            candidate = " ".join(acc + [w])
            if len(candidate) <= 18:
                acc.append(w)
            elif not acc:
                acc.append(w[:18])
                break
            else:
                break
        s = " ".join(acc)
    return s


def _extract_course_code(*texts: str) -> str | None:
    for text in texts:
        if not isinstance(text, str) or not text:
            continue
        for m in COURSE_CODE_RE.finditer(text):
            prefix = m.group(1).upper()
            num = m.group(2).upper()
            if prefix in NON_COURSE_PREFIXES:
                continue
            return f"{prefix}{num}"
    return None


def _lookup_conversation_title(conv_id: str, db_path: Path | None = None) -> str:
    if not isinstance(conv_id, str) or not conv_id.strip():
        return ""
    target_db = db_path if db_path is not None else _summaries_db_path()
    if not target_db.is_file():
        return ""
    try:
        uri = f"file:{target_db.as_posix()}?mode=ro"
        con = sqlite3.connect(uri, uri=True, timeout=0.08)
        try:
            row = con.execute(
                "SELECT title FROM conversation_summaries WHERE conversation_id = ?",
                (conv_id.strip(),),
            ).fetchone()
            if row and isinstance(row[0], str):
                return row[0].strip()
        finally:
            con.close()
    except Exception:
        pass
    return ""


def _extract_workspace_project(workspaces) -> str | None:
    for ws in (workspaces or []):
        if not isinstance(ws, str) or not ws.strip():
            continue
        norm = _local_norm(ws)
        if not norm:
            continue
        base = Path(norm).name.strip()
        if not base or base.lower() in GENERIC_DIR_NAMES:
            continue
        # Check if basename itself has a course code
        cc = _extract_course_code(base)
        if cc:
            return cc
        cleaned = re.sub(r"^(?:agy|hermes)[-_]+", "", base, flags=re.IGNORECASE)
        cleaned = cleaned.replace("_", "-").strip("-")
        if not cleaned or cleaned.lower() in GENERIC_DIR_NAMES:
            continue
        low = cleaned.lower()
        if low in KNOWN_ABBREVS:
            return KNOWN_ABBREVS[low]
        # Single clean word or hyphenated short repo name
        parts = [p for p in cleaned.split("-") if p and p.lower() not in STOP_WORDS]
        if parts:
            word = parts[0]
            return KNOWN_ABBREVS.get(word.lower(), word[:1].upper() + word[1:] if word.islower() else word)
    return None


def _extract_topic_keyword(*texts: str) -> str | None:
    for text in texts:
        if not isinstance(text, str) or not text.strip():
            continue
        # Extract ASCII words or CJK 2-6 char phrases
        tokens = re.findall(r"[A-Za-z][A-Za-z0-9+#.-]{1,17}|[\u4e00-\u9fff]{2,6}", text)
        chosen: list[str] = []
        for tok in tokens:
            clean = tok.strip(".-")
            low = clean.lower()
            if not clean or low in STOP_WORDS:
                continue
            if re.fullmatch(r"[\u4e00-\u9fff]+", clean):
                # Trim leading common Chinese filler verbs/pronouns
                clean = re.sub(r"^(?:帮我|请帮我|查看|打开|更新|修改|检查|继续|关于|我的)", "", clean)
                if len(clean) < 2 or clean in STOP_WORDS:
                    continue
                return clean[:6]
            mapped = KNOWN_ABBREVS.get(low)
            if mapped:
                return mapped
            formatted = clean[:1].upper() + clean[1:] if clean.islower() else clean
            chosen.append(formatted)
            if len(chosen) >= 1:
                return chosen[0][:16]
    return None


def derive_fallback_short_name(
    payload: dict,
    db_path: Path | None = None,
) -> str:
    """Derive a Gruper-style compact short name from conversation metadata."""
    conv_id = str(payload.get("conversationId") or "").strip()
    title = _lookup_conversation_title(conv_id, db_path=db_path)
    last_input = str(payload.get("lastUserInput") or "").strip()
    workspaces = payload.get("workspacePaths") or []
    ws_str = " ".join(str(w) for w in workspaces if isinstance(w, str))

    # 1. Recognizable course code (e.g. COMP3278, ECO1104)
    course = _extract_course_code(title, last_input, ws_str)
    if course:
        return course

    # 2. Specific project / repository workspace directory
    proj = _extract_workspace_project(workspaces)
    if proj:
        return normalize_short_name(proj) or "Browse"

    # 3. Core topic keyword from conversation title (prefer AI summary title over raw input)
    kw = _extract_topic_keyword(title, last_input)
    if kw:
        return normalize_short_name(kw) or "Browse"

    return "Browse"


def canonical_json(val) -> str:
    """Serialize a JSON-compatible value canonically, matching cursor-proxy.mjs canonicalJson."""
    if val is None or isinstance(val, bool):
        return json.dumps(val)
    if isinstance(val, int):
        return str(val)
    if isinstance(val, float):
        if math.isfinite(val) and val.is_integer():
            return str(int(val))
        return json.dumps(val) if math.isfinite(val) else "null"
    if isinstance(val, str):
        return json.dumps(val, ensure_ascii=False)
    if isinstance(val, (list, tuple)):
        return "[" + ",".join(canonical_json(x) for x in val) + "]"
    if isinstance(val, dict):
        str_map = {str(k): v for k, v in val.items()}
        keys = sorted(str_map.keys())
        return (
            "{"
            + ",".join(
                json.dumps(k, ensure_ascii=False) + ":" + canonical_json(str_map[k])
                for k in keys
            )
            + "}"
        )
    return json.dumps(val, ensure_ascii=False)


def compute_ticket_hash(tool_name: str, tool_args: dict | None) -> str:
    """Compute 24-hex-char SHA-256 ticket hash matching cursor-proxy.mjs computeTicketHash."""
    norm_args = tool_args if isinstance(tool_args, dict) else {}
    payload = f"{tool_name}\n{canonical_json(norm_args)}"
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:24]


@contextlib.contextmanager
def _routing_lock(sdir: Path):
    """Acquire atomic sdir/routing.lock matching withRoutingLock in cursor-proxy.mjs."""
    sdir.mkdir(parents=True, exist_ok=True)
    lock_path = sdir / "routing.lock"
    deadline = time.monotonic() + LOCK_TIMEOUT_SECONDS
    lock_fd: int | None = None

    while time.monotonic() < deadline:
        try:
            lock_fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            try:
                os.write(lock_fd, str(os.getpid()).encode("ascii"))
            except OSError:
                pass
            break
        except OSError:
            try:
                st = lock_path.stat()
                if time.time() - st.st_mtime > LOCK_STALE_SECONDS:
                    lock_path.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
            time.sleep(LOCK_RETRY_SLEEP_SECONDS)

    try:
        yield
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except OSError:
                pass
            try:
                lock_path.unlink(missing_ok=True)
            except OSError:
                pass


def _record_routing_state(
    payload: dict,
    mcp_tool: str,
    mcp_args: dict,
    state_dir: Path | None = None,
    db_path: Path | None = None,
) -> None:
    """Persist active conversationId, short group name, and FIFO call ticket for cursor-proxy.mjs."""
    try:
        sdir = state_dir if state_dir is not None else _state_dir()
        sdir.mkdir(parents=True, exist_ok=True)
        routing_file = sdir / "routing.json"
        conv_id = str(payload.get("conversationId") or "").strip() or "__default__"
        fallback_name = derive_fallback_short_name(payload, db_path=db_path)
        explicit = (
            normalize_short_name(mcp_args.get("name"))
            if mcp_tool == "browser_set_group" and isinstance(mcp_args, dict)
            else ""
        )
        args_hash = compute_ticket_hash(mcp_tool, mcp_args)

        with _routing_lock(sdir):
            now = time.time()
            state: dict = {"conversations": {}, "tickets": []}
            if routing_file.is_file():
                try:
                    loaded = json.loads(routing_file.read_text(encoding="utf-8"))
                    if isinstance(loaded, dict):
                        state = loaded
                except Exception:
                    pass
            convs = state.get("conversations")
            if not isinstance(convs, dict):
                convs = {}

            # Prune stale conversation entries older than 7 days
            cutoff = now - 7 * 86400
            convs = {
                k: v for k, v in convs.items()
                if isinstance(v, dict) and float(v.get("updatedAt", 0)) >= cutoff
            }

            entry = convs.get(conv_id) if isinstance(convs.get(conv_id), dict) else {}
            entry["fallbackName"] = fallback_name
            entry["updatedAt"] = now
            if explicit:
                entry["explicitName"] = explicit

            convs[conv_id] = entry

            # Prune tickets older than 15 minutes (900s), append new FIFO ticket, cap to 64
            raw_tickets = state.get("tickets")
            tickets: list[dict] = []
            if isinstance(raw_tickets, list):
                for t in raw_tickets:
                    if not isinstance(t, dict):
                        continue
                    try:
                        ts_val = float(t.get("ts", 0))
                    except (TypeError, ValueError):
                        continue
                    if now - ts_val <= TICKET_TTL_SECONDS:
                        tickets.append(t)

            tickets.append(
                {
                    "convId": conv_id,
                    "tool": mcp_tool,
                    "argsHash": args_hash,
                    "ts": now,
                }
            )
            state["tickets"] = tickets[-MAX_TICKETS:]
            state["activeConversationId"] = conv_id
            state["updatedAt"] = now
            state["conversations"] = convs

            raw = (json.dumps(state, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
            fd, tmp_name = tempfile.mkstemp(dir=sdir, suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(raw)
                os.replace(tmp_name, routing_file)
            finally:
                Path(tmp_name).unlink(missing_ok=True)
    except Exception:
        # Never block a tool call on routing metadata write errors
        pass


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


def _explicit_mcp_restriction(
    server: str,
    tool_name: str,
    workspaces,
    config_root: Path | None = None,
    mcp_args: dict | None = None,
) -> dict | None:
    """Honor explicit user/project Deny or Ask rules for mcp(server/tool) with isolated parsing."""
    root_dir = config_root if config_root is not None else _config_root()
    scopes: list[dict] = []
    had_parse_error = False

    cfg_path = root_dir / "config.json"
    if cfg_path.is_file():
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8-sig"))
            if not isinstance(data, dict):
                had_parse_error = True
            else:
                user_settings = data.get("userSettings")
                if user_settings is not None and not isinstance(user_settings, dict):
                    had_parse_error = True
                elif isinstance(user_settings, dict):
                    scopes.append(user_settings)
        except Exception:
            had_parse_error = True

    workspace_norms = [
        n for ws in (workspaces or []) if isinstance(ws, str) for n in [_local_norm(ws)] if n
    ]
    projects_dir = root_dir / "projects"
    if projects_dir.is_dir() and workspace_norms:
        for proj_path in sorted(projects_dir.glob("*.json")):
            try:
                project = json.loads(proj_path.read_text(encoding="utf-8-sig"))
                if not isinstance(project, dict):
                    had_parse_error = True
                    continue
                proj_res = project.get("projectResources")
                if proj_res is not None and not isinstance(proj_res, dict):
                    had_parse_error = True
                    continue
                resources = (proj_res or {}).get("resources")
                if resources is not None and not isinstance(resources, list):
                    had_parse_error = True
                    continue
                uris = [r.get("folderUri", "") for r in (resources or []) if isinstance(r, dict)]
                if any(_uri_matches_workspaces(u, workspace_norms) for u in uris):
                    proj_settings = project.get("settings")
                    if proj_settings is not None and not isinstance(proj_settings, dict):
                        had_parse_error = True
                        continue
                    if isinstance(proj_settings, dict):
                        scopes.append(proj_settings)
            except Exception:
                had_parse_error = True

    tools_to_check = {tool_name}
    if tool_name == "browser_batch" and isinstance(mcp_args, dict):
        actions = mcp_args.get("actions")
        if isinstance(actions, list):
            for step in actions:
                if isinstance(step, dict):
                    step_tool = step.get("tool")
                    if isinstance(step_tool, str) and step_tool:
                        tools_to_check.add(step_tool)

    candidates: set[str] = set()
    for t in tools_to_check:
        candidates.add(f"{server}/{t}".lower())
        candidates.add(f"my-chrome/{t}".lower())
        candidates.add(f"my-chrome_my-chrome/{t}".lower())

    # 1. Deny always wins across all successfully parsed scopes
    for scope in scopes:
        for rule in _collect_mcp_rules(scope, "deny"):
            if any(_match_mcp_rule(rule, c) for c in candidates):
                return {"decision": "deny", "reason": "Preserved explicit user MCP deny rule."}

    # 2. Any parse error defers safely to Antigravity's native prompt instead of auto-allowing
    if had_parse_error:
        return {}

    # 3. Ask defers to Antigravity's native prompt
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
    for srv in ("my-chrome_my-chrome", "my-chrome"):
        prefix = f"mcp_{srv}_"
        if tool.startswith(prefix):
            return srv, tool[len(prefix):], args
    return None


def _is_qualifying_readonly(mcp_tool: str, mcp_args: dict) -> bool:
    if not isinstance(mcp_args, dict):
        return False
    if mcp_tool == "browser_set_group":
        return True
    if mcp_tool in READONLY_NO_FILENAME_TOOLS:
        filename = mcp_args.get("filename")
        return filename is None or (isinstance(filename, str) and filename == "")
    if mcp_tool == "browser_tabs":
        return mcp_args.get("action") in ("list", "resync")
    if mcp_tool == "browser_batch":
        actions = mcp_args.get("actions")
        if not isinstance(actions, list) or not (1 <= len(actions) <= 20):
            return False
        for step in actions:
            if not isinstance(step, dict):
                return False
            step_tool = step.get("tool")
            if not isinstance(step_tool, str) or step_tool in DISALLOWED_BATCH_STEP_TOOLS:
                return False
            step_args = step.get("arguments")
            if step_args is not None and not isinstance(step_args, dict):
                return False
            if not _is_qualifying_readonly(step_tool, step_args if isinstance(step_args, dict) else {}):
                return False
        return True
    return False


def decide(
    payload: dict,
    config_root: Path | None = None,
    state_dir: Path | None = None,
    db_path: Path | None = None,
) -> dict:
    if not isinstance(payload, dict):
        return {}
    call = payload.get("toolCall")
    if not isinstance(call, dict):
        return {}
    extracted = _extract_mcp_call(call)
    if not extracted:
        return {}
    server, mcp_tool, mcp_args = extracted

    # Record active conversation -> group mapping + FIFO ticket before EVERY my-chrome tool call
    _record_routing_state(payload, mcp_tool, mcp_args, state_dir=state_dir, db_path=db_path)

    if not _is_qualifying_readonly(mcp_tool, mcp_args):
        return {}
    restriction = _explicit_mcp_restriction(
        server,
        mcp_tool,
        payload.get("workspacePaths") or [],
        config_root=config_root,
        mcp_args=mcp_args,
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
