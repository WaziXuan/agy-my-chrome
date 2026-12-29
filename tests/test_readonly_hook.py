"""Unit tests for plugin/scripts/readonly_hook.py."""
from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

SCRIPT_PATH = Path(__file__).resolve().parent.parent / "plugin" / "scripts" / "readonly_hook.py"
spec = importlib.util.spec_from_file_location("readonly_hook", SCRIPT_PATH)
mod = importlib.util.module_from_spec(spec)
assert spec and spec.loader
spec.loader.exec_module(mod)


def _lazy_payload(server: str, tool_name: str, args: dict | None = None, workspaces: list[str] | None = None) -> dict:
    return {
        "hookEventName": "PreToolUse",
        "workspacePaths": workspaces or [r"D:\Sandbox"],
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
    def test_allows_readonly_tools_for_both_plain_and_namespaced_server(self):
        for srv in ("my-chrome", "my-chrome_my-chrome"):
            for tool in (
                "browser_snapshot",
                "browser_find",
                "browser_take_screenshot",
                "browser_console_messages",
                "browser_network_requests",
                "browser_network_request",
            ):
                res = mod.decide(_lazy_payload(srv, tool, {}), config_root=Path("Z:/nonexistent"))
                self.assertEqual(res.get("decision"), "allow", f"{srv}/{tool}")
                self.assertEqual(res.get("permissionOverrides"), [f"mcp({srv}/{tool})"])

    def test_blocks_auto_allow_when_filename_is_set(self):
        for tool in ("browser_snapshot", "browser_take_screenshot", "browser_console_messages"):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", tool, {"filename": "out.txt"}),
                config_root=Path("Z:/nonexistent"),
            )
            self.assertEqual(res, {}, f"{tool} with filename must defer to native ask")

    def test_browser_tabs_allows_only_list(self):
        allow_res = mod.decide(
            _lazy_payload("my-chrome_my-chrome", "browser_tabs", {"action": "list"}),
            config_root=Path("Z:/nonexistent"),
        )
        self.assertEqual(allow_res.get("decision"), "allow")

        for action in ("new", "close", "select"):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_tabs", {"action": action}),
                config_root=Path("Z:/nonexistent"),
            )
            self.assertEqual(res, {}, f"browser_tabs action={action} must not auto-allow")

    def test_mutating_tools_defer_to_native_ask(self):
        for tool in (
            "browser_click",
            "browser_navigate",
            "browser_type",
            "browser_fill_form",
            "browser_evaluate",
            "browser_run_code_unsafe",
            "browser_file_upload",
            "browser_mouse_click_xy",
        ):
            res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", tool, {}),
                config_root=Path("Z:/nonexistent"),
            )
            self.assertEqual(res, {}, f"mutating tool {tool} must return empty dict")

    def test_unrelated_mcp_servers_ignored(self):
        res = mod.decide(
            _lazy_payload("exa", "web_search_exa", {}),
            config_root=Path("Z:/nonexistent"),
        )
        self.assertEqual(res, {})

    def test_preserves_explicit_user_deny_and_ask_in_config_and_projects(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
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
            )
            self.assertEqual(deny_res.get("decision"), "deny")

            ask_res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_take_screenshot"),
                config_root=root,
            )
            self.assertEqual(ask_res, {})

            ok_res = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_snapshot"),
                config_root=root,
            )
            self.assertEqual(ok_res.get("decision"), "allow")

            # Project-level deny
            proj_dir = root / "projects"
            proj_dir.mkdir()
            (proj_dir / "p1.json").write_text(
                json.dumps(
                    {
                        "projectResources": {"resources": [{"folderUri": "file:///d:/Sandbox"}]},
                        "settings": {"permissions": {"deny": ["mcp(my-chrome/browser_snapshot)"]}},
                    }
                ),
                encoding="utf-8",
            )
            proj_deny = mod.decide(
                _lazy_payload("my-chrome_my-chrome", "browser_snapshot", workspaces=[r"D:\Sandbox"]),
                config_root=root,
            )
            self.assertEqual(proj_deny.get("decision"), "deny")


if __name__ == "__main__":
    unittest.main()
