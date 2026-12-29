"""Unit tests for plugin/scripts/readonly_hook.py (approval + Gruper short-name routing)."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "plugin" / "scripts" / "readonly_hook.py"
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

    def test_browser_tabs_allows_only_list(self):
        allow_res = mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_tabs", {"action": "list"}),
            config_root=self.no_cfg,
            state_dir=self.state_dir,
        )
        self.assertEqual(allow_res.get("decision"), "allow")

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


if __name__ == "__main__":
    unittest.main()
