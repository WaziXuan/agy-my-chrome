"""Unit tests for plugin/scripts/readonly_hook.py (v2.0.2 approval, tickets, batch, resync & Bug #1/#4a/#4b)."""
from __future__ import annotations

import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import time
import unittest

REPO_ROOT = Path(__file__).resolve().parent.parent
SCRIPT_PATH = REPO_ROOT / "plugin" / "scripts" / "readonly_hook.py"
CURSOR_PROXY_PATH = REPO_ROOT / "plugin" / "scripts" / "cursor-proxy.mjs"
spec = importlib.util.spec_from_file_location("readonly_hook", SCRIPT_PATH)
mod = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(mod)


def _lazy_payload(
    server: str,
    tool_name: str,
    args: dict | None = None,
    workspaces: list[str] | None = None,
    conv_id: str = "conv-1",
    last_input: str = "",
) -> dict:
    return {
        "hookEventName": "PreToolUse",
        "conversationId": conv_id,
        "workspacePaths": workspaces or [r"D:\Sandbox"],
        "lastUserInput": last_input,
        "toolCall": {
            "id": "call_1",
            "name": "call_mcp_tool",
            "args": {
                "ServerName": server,
                "ToolName": tool_name,
                "Arguments": args or {},
            },
        },
    }


class ReadonlyHookTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self._tmp.name) / "state"
        self.no_cfg = Path("Z:/nonexistent")

    def tearDown(self):
        self._tmp.cleanup()

    def test_allows_readonly_and_set_group_for_both_plain_and_namespaced_server(self):
        for srv in ("my-chrome", "my-chrome_my-chrome"):
            for tool in (
                "browser_set_group",
                "browser_snapshot",
                "browser_find",
                "browser_take_screenshot",
                "browser_console_messages",
                "browser_network_requests",
                "browser_network_request",
            ):
                args = {"name": "ECO1104"} if tool == "browser_set_group" else {}
                res = mod.decide(
                    _lazy_payload(srv, tool, args),
                    config_root=self.no_cfg,
                    state_dir=self.state_dir,
                )
                self.assertEqual(res.get("decision"), "allow", f"{srv}/{tool}")
                self.assertEqual(res.get("permissionOverrides"), [f"mcp({srv}/{tool})"])

    def test_blocks_auto_allow_when_filename_is_set(self):
        for tool in ("browser_snapshot", "browser_take_screenshot", "browser_console_messages"):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", tool, {"filename": "out.txt"}),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
            self.assertEqual(res, {}, f"{tool} with filename must defer to native ask")

    def test_browser_tabs_allows_only_list_and_resync(self):
        for action in ("list", "resync"):
            allow_res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_tabs", {"action": action}),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
            self.assertEqual(allow_res.get("decision"), "allow", f"browser_tabs action={action} must auto-allow")

        for action in ("new", "close", "select"):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_tabs", {"action": action}),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
            self.assertEqual(res, {}, f"browser_tabs action={action} must not auto-allow")

    def test_mutating_tools_defer_to_native_ask_but_still_record_routing(self):
        res = mod.decide(
            _lazy_payload(
                "my-chrome_my-chrome",
                "browser_navigate",
                {"url": "https://example.com"},
                conv_id="conv-eco",
                last_input="帮我看看 ECO1104 最新课件",
            ),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
        )
        self.assertEqual(res, {})
        routing = json.loads((self.state_dir / "routing.json").read_text(encoding="utf-8"))
        self.assertEqual(routing["activeConversationId"], "conv-eco")
        self.assertEqual(routing["conversations"]["conv-eco"]["fallbackName"], "ECO1104")

    def test_gruper_short_name_extraction_priorities(self):
        db_file = Path(self._tmp.name) / "summaries.db"
        con = sqlite3.connect(str(db_file))
        con.execute("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT)")
        con.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?)",
            ("conv-pw", "Integrate Playwright Into AGY"),
        )
        con.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?)",
            ("conv-course", "COMP 3278 SQL Assignment 3 Discussion"),
        )
        con.commit()
        con.close()

        # 1. Course code wins over workspace or generic words
        p_course = _lazy_payload("my-chrome_my-chrome", "browser_snapshot", conv_id="conv-course")
        self.assertEqual(mod.derive_fallback_short_name(p_course, db_path=db_file), "COMP3278")

        # 2. Specific project workspace folder wins over generic words
        p_proj = _lazy_payload(
            "my-chrome_my-chrome",
            "browser_snapshot",
            workspaces=[r"D:\Sandbox\sluice"],
            conv_id="conv-unknown",
            last_input="check latest release",
        )
        self.assertEqual(mod.derive_fallback_short_name(p_proj, db_path=db_file), "Sluice")

        # 3. Conversation title core keyword strips filler ("Integrate", "Into", "AGY") -> "Playwright"
        p_title = _lazy_payload(
            "my-chrome_my-chrome",
            "browser_snapshot",
            workspaces=[r"D:\Sandbox"],
            conv_id="conv-pw",
        )
        self.assertEqual(mod.derive_fallback_short_name(p_title, db_path=db_file), "Playwright")

        # 4. Explicit browser_set_group strips duplicate prefix symbols
        mod.decide(
            _lazy_payload(
                "my-chrome_my-chrome",
                "browser_set_group",
                {"name": "✦ AGY · Visa"},
                conv_id="conv-visa",
            ),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
            db_path=db_file,
        )
        routing = json.loads((self.state_dir / "routing.json").read_text(encoding="utf-8"))
        self.assertEqual(routing["conversations"]["conv-visa"]["explicitName"], "Visa")

    def test_preserves_explicit_user_deny_and_ask_in_config_and_projects(self):
        root = Path(self._tmp.name) / "cfg"
        root.mkdir()
        cfg = {
            "userSettings": {
                "globalPermissionGrants": {
                    "deny": ["mcp(my-chrome/browser_network_requests)"],
                    "ask": ["mcp(my-chrome_my-chrome/browser_take_screenshot)"],
                }
            }
        }
        (root / "config.json").write_text(json.dumps(cfg), encoding="utf-8")

        deny_res = mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_network_requests"),
            config_root=root,
            state_dir=self.state_dir,
        )
        self.assertEqual(deny_res.get("decision"), "deny")

        ask_res = mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_take_screenshot"),
            config_root=root,
            state_dir=self.state_dir,
        )
        self.assertEqual(ask_res, {})

    def test_canonical_json_and_ticket_hash_parity_with_cursor_proxy_node(self):
        # Integer-valued floats match integers (100.0 == 100, -0.0 == 0)
        self.assertEqual(mod.canonical_json(100.0), "100")
        self.assertEqual(mod.canonical_json(100), "100")
        self.assertEqual(mod.canonical_json(-0.0), "0")
        self.assertEqual(mod.canonical_json(True), "true")
        self.assertEqual(mod.canonical_json(False), "false")
        self.assertEqual(mod.canonical_json(None), "null")
        self.assertEqual(
            mod.canonical_json({"z": [1, 100.0, False, None], "a": "✦ HKPC — 港大"}),
            '{"a":"✦ HKPC — 港大","z":[1,100,false,null]}',
        )
        self.assertEqual(
            mod.compute_ticket_hash("browser_mouse_click_xy", {"y": 240.0, "x": 100.0}),
            mod.compute_ticket_hash("browser_mouse_click_xy", {"x": 100, "y": 240}),
        )

        # Cross-process byte-for-byte parity check with cursor-proxy.mjs in Node.js
        cases = [
            ("browser_set_group", {"name": "✦ HKPC"}),
            ("browser_tabs", {"action": "resync"}),
            ("browser_mouse_click_xy", {"y": 240.0, "x": 100.0}),
            ("browser_fill_form", {
                "fields": [
                    {"target": "e12", "name": "姓名", "value": "王同学 \"Yonsei WAY\"\nLine2"},
                    {"target": "e15", "name": "credits", "value": "6"},
                ]
            }),
            ("browser_batch", {
                "interactiveOnly": True,
                "snapshot": False,
                "actions": [
                    {"tool": "browser_tabs", "arguments": {"action": "list"}},
                    {"tool": "browser_find", "arguments": {"text": "COMP3278 课件", "exact": False}},
                    {"tool": "browser_mouse_wheel", "arguments": {"deltaX": 0.0, "deltaY": 350.5}},
                ],
            }),
            ("browser_snapshot", {}),
        ]
        py_hashes = [mod.compute_ticket_hash(t, a) for t, a in cases]
        py_canons = [mod.canonical_json(a) for _, a in cases]

        proxy_url = CURSOR_PROXY_PATH.as_uri()
        js_code = (
            f"import({json.dumps(proxy_url)}).then((m) => {{"
            "const cases = JSON.parse(process.argv[1]);"
            "const out = cases.map(([t, a]) => [m.canonicalJson(a), m.computeTicketHash(t, a)]);"
            "process.stdout.write(JSON.stringify(out));"
            "});"
        )
        proc = subprocess.run(
            ["node", "-e", js_code, json.dumps(cases, ensure_ascii=False)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
            timeout=15,
        )
        node_results = json.loads(proc.stdout)
        self.assertEqual(len(node_results), len(cases))
        for idx, ((t_name, _), (js_canon, js_hash)) in enumerate(zip(cases, node_results)):
            self.assertEqual(py_canons[idx], js_canon, f"canonical_json mismatch on case {idx} ({t_name})")
            self.assertEqual(py_hashes[idx], js_hash, f"compute_ticket_hash mismatch on case {idx} ({t_name})")
            self.assertEqual(len(py_hashes[idx]), 24)

    def test_fifo_tickets_interleaved_conversations_pruning_cap_and_stale_lock(self):
        self.state_dir.mkdir(parents=True, exist_ok=True)
        # Pre-seed a stale routing.lock (>2.5s old) and an expired >15m ticket in routing.json
        lock_file = self.state_dir / "routing.lock"
        lock_file.write_text("999999", encoding="utf-8")
        stale_mtime = time.time() - 10.0
        os.utime(lock_file, (stale_mtime, stale_mtime))

        expired_ts = time.time() - 950.0
        fresh_ts = time.time() - 30.0
        initial_state = {
            "conversations": {},
            "tickets": [
                {"convId": "conv-expired", "tool": "browser_snapshot", "argsHash": "0" * 24, "ts": expired_ts},
                {"convId": "conv-fresh", "tool": "browser_snapshot", "argsHash": "f" * 24, "ts": fresh_ts},
            ],
        }
        (self.state_dir / "routing.json").write_text(json.dumps(initial_state), encoding="utf-8")

        # Interleave conv-A (mutating call awaiting user approval) and conv-B (read-only call)
        mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_click", {"target": "e42"}, conv_id="conv-A"),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
        )
        mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_snapshot", {"interactive": True}, conv_id="conv-B"),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
        )

        # Stale lock must have been recovered and cleaned up
        self.assertFalse(lock_file.exists())

        routing = json.loads((self.state_dir / "routing.json").read_text(encoding="utf-8"))
        tickets = routing["tickets"]
        self.assertEqual([t["convId"] for t in tickets], ["conv-fresh", "conv-A", "conv-B"])
        self.assertEqual(
            tickets[1]["argsHash"],
            mod.compute_ticket_hash("browser_click", {"target": "e42"}),
        )
        self.assertEqual(
            tickets[2]["argsHash"],
            mod.compute_ticket_hash("browser_snapshot", {"interactive": True}),
        )

        # Push 70 more calls and verify hard cap of 64 most recent tickets
        for i in range(70):
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_find",
                    {"text": f"item-{i}"},
                    conv_id=f"conv-{i}",
                ),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
        routing_capped = json.loads((self.state_dir / "routing.json").read_text(encoding="utf-8"))
        self.assertEqual(len(routing_capped["tickets"]), 64)
        self.assertEqual(routing_capped["tickets"][0]["convId"], "conv-6")
        self.assertEqual(routing_capped["tickets"][-1]["convId"], "conv-69")

    def test_browser_batch_readonly_vs_mutating_and_inner_restrictions(self):
        # 1. Pure read-only batch auto-allows
        pure_batch = {
            "actions": [
                {"tool": "browser_tabs", "arguments": {"action": "list"}},
                {"tool": "browser_tabs", "arguments": {"action": "resync"}},
                {"tool": "browser_snapshot", "arguments": {"interactive": True}},
                {"tool": "browser_find", "arguments": {"text": "Submit"}},
                {"tool": "browser_console_messages"},
                {"tool": "browser_network_requests", "arguments": {"filename": ""}},
            ],
            "snapshot": True,
            "interactiveOnly": True,
        }
        allow_res = mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_batch", pure_batch),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
        )
        self.assertEqual(allow_res.get("decision"), "allow")
        self.assertEqual(
            allow_res.get("permissionOverrides"),
            ["mcp(my-chrome_my-chrome/browser_batch)"],
        )

        # 2. Mixed read + mutating batch defers to native single-click approval ({})
        for bad_step in (
            {"tool": "browser_click", "arguments": {"target": "e1"}},
            {"tool": "browser_fill_form", "arguments": {"fields": []}},
            {"tool": "browser_navigate", "arguments": {"url": "https://hku.hk"}},
            {"tool": "browser_tabs", "arguments": {"action": "new", "url": "https://hku.hk"}},
            {"tool": "browser_snapshot", "arguments": {"filename": "dump.md"}},
            {"tool": "browser_snapshot", "arguments": {"filename": "   "}},
            {"tool": "browser_batch", "arguments": {"actions": [{"tool": "browser_snapshot"}]}},
            {"tool": "browser_set_group", "arguments": {"name": "HKPC"}},
            {"tool": "browser_run_code_unsafe", "arguments": {"code": "1+1"}},
        ):
            mixed = {
                "actions": [
                    {"tool": "browser_snapshot"},
                    bad_step,
                ]
            }
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_batch", mixed),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
            self.assertEqual(res, {}, f"Batch containing {bad_step['tool']} must defer")

        # Empty batch and >20-step batch must also defer
        self.assertEqual(
            mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_batch", {"actions": []}),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            ),
            {},
        )
        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_batch",
                    {"actions": [{"tool": "browser_snapshot"} for _ in range(21)]},
                ),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            ),
            {},
        )

        # 3. Explicit user/project deny or ask on an inner tool inside browser_batch is enforced
        cfg_root = Path(self._tmp.name) / "cfg_batch"
        proj_dir = cfg_root / "projects"
        proj_dir.mkdir(parents=True)
        proj = {
            "projectResources": {
                "resources": [{"folderUri": "file:///d:/Sandbox/agy-my-chrome"}]
            },
            "settings": {
                "permissionGrants": {
                    "deny": ["mcp(my-chrome/browser_take_screenshot)"],
                    "ask": ["mcp(my-chrome/browser_console_messages)"],
                }
            },
        }
        (proj_dir / "proj.json").write_text(json.dumps(proj), encoding="utf-8")

        batch_with_denied_inner = {
            "actions": [
                {"tool": "browser_snapshot"},
                {"tool": "browser_take_screenshot"},
            ]
        }
        deny_res = mod.decide(
            _lazy_payload(
                "my-chrome_my-chrome",
                "browser_batch",
                batch_with_denied_inner,
                workspaces=[r"D:\Sandbox\agy-my-chrome"],
            ),
            config_root=cfg_root,
            state_dir=self.state_dir,
        )
        self.assertEqual(deny_res.get("decision"), "deny")

        batch_with_ask_inner = {
            "actions": [
                {"tool": "browser_snapshot"},
                {"tool": "browser_console_messages"},
            ]
        }
        ask_inner_res = mod.decide(
            _lazy_payload(
                "my-chrome_my-chrome",
                "browser_batch",
                batch_with_ask_inner,
                workspaces=[r"D:\Sandbox\agy-my-chrome"],
            ),
            config_root=cfg_root,
            state_dir=self.state_dir,
        )
        self.assertEqual(ask_inner_res, {})

    def test_bug_4b_filename_whitespace_bypass_blocked(self):
        for ws_filename in ("   ", "\t", "\n", "\u00a0", " \u00a0 "):
            for tool in mod.READONLY_NO_FILENAME_TOOLS:
                res = mod.decide(
                    _lazy_payload("my-chrome_my-chrome", tool, {"filename": ws_filename}),
                    config_root=self.no_cfg,
                    state_dir=self.state_dir,
                )
                self.assertEqual(
                    res,
                    {},
                    f"{tool} with whitespace filename={ws_filename!r} must defer",
                )

        # Empty string "" and None / omitted filename still auto-allow
        for ok_args in ({}, {"filename": None}, {"filename": ""}):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_snapshot", ok_args),
                config_root=self.no_cfg,
                state_dir=self.state_dir,
            )
            self.assertEqual(res.get("decision"), "allow")

    def test_bug_4a_isolated_config_and_project_parsing_with_deny_first(self):
        # Case 1: Missing config.json still enforces projects/valid.json deny and ask
        root_no_cfg = Path(self._tmp.name) / "cfg_missing_global"
        (root_no_cfg / "projects").mkdir(parents=True)
        valid_proj = {
            "projectResources": {
                "resources": [{"folderUri": "file:///d:/Sandbox/projA"}]
            },
            "settings": {
                "grants": {
                    "deny": ["mcp(my-chrome/browser_find)"],
                    "ask": ["mcp(my-chrome_my-chrome/browser_console_messages)"],
                }
            },
        }
        (root_no_cfg / "projects" / "valid.json").write_text(json.dumps(valid_proj), encoding="utf-8")

        self.assertEqual(
            mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_find", {"text": "x"}, workspaces=[r"D:\Sandbox\projA"]),
                config_root=root_no_cfg,
                state_dir=self.state_dir,
            ).get("decision"),
            "deny",
        )
        self.assertEqual(
            mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_console_messages", workspaces=[r"D:\Sandbox\projA"]),
                config_root=root_no_cfg,
                state_dir=self.state_dir,
            ),
            {},
        )
        self.assertEqual(
            mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_snapshot", workspaces=[r"D:\Sandbox\projA"]),
                config_root=root_no_cfg,
                state_dir=self.state_dir,
            ).get("decision"),
            "allow",
        )

        # Case 2: Corrupt projects/corrupt.json does NOT defeat global deny in config.json
        # nor valid deny in projects/z_valid.json; and when no deny matches, parse error safely defers ({})
        root_corrupt_proj = Path(self._tmp.name) / "cfg_corrupt_proj"
        (root_corrupt_proj / "projects").mkdir(parents=True)
        (root_corrupt_proj / "config.json").write_text(
            json.dumps({
                "userSettings": {
                    "globalPermissionGrants": {
                        "deny": ["mcp(my-chrome/browser_network_requests)"],
                    }
                }
            }),
            encoding="utf-8",
        )
        (root_corrupt_proj / "projects" / "a_corrupt.json").write_text("{corrupt json!!!", encoding="utf-8")
        (root_corrupt_proj / "projects" / "z_valid.json").write_text(json.dumps(valid_proj), encoding="utf-8")

        # Global deny still enforced despite sibling a_corrupt.json
        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_network_requests",
                    workspaces=[r"D:\Sandbox\projA"],
                ),
                config_root=root_corrupt_proj,
                state_dir=self.state_dir,
            ).get("decision"),
            "deny",
        )
        # Sibling project z_valid.json deny still enforced despite earlier a_corrupt.json
        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_find",
                    {"text": "x"},
                    workspaces=[r"D:\Sandbox\projA"],
                ),
                config_root=root_corrupt_proj,
                state_dir=self.state_dir,
            ).get("decision"),
            "deny",
        )
        # Unmatched readonly tool does NOT auto-allow when a_corrupt.json failed to parse -> returns {}
        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_snapshot",
                    workspaces=[r"D:\Sandbox\projA"],
                ),
                config_root=root_corrupt_proj,
                state_dir=self.state_dir,
            ),
            {},
        )

        # Case 3: Corrupt config.json still enforces valid project deny, and safely returns {} otherwise
        root_corrupt_cfg = Path(self._tmp.name) / "cfg_corrupt_global"
        (root_corrupt_cfg / "projects").mkdir(parents=True)
        (root_corrupt_cfg / "config.json").write_text("<<<not-json>>>", encoding="utf-8")
        (root_corrupt_cfg / "projects" / "valid.json").write_text(json.dumps(valid_proj), encoding="utf-8")

        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_find",
                    {"text": "x"},
                    workspaces=[r"D:\Sandbox\projA"],
                ),
                config_root=root_corrupt_cfg,
                state_dir=self.state_dir,
            ).get("decision"),
            "deny",
        )
        self.assertEqual(
            mod.decide(
                _lazy_payload(
                    "my-chrome_my-chrome",
                    "browser_snapshot",
                    workspaces=[r"D:\Sandbox\projA"],
                ),
                config_root=root_corrupt_cfg,
                state_dir=self.state_dir,
            ),
            {},
        )


if __name__ == "__main__":
    unittest.main()
