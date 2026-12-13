import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from mod import handoff


class HandoffTest(unittest.TestCase):
    def excerpt(self, provider, records):
        with tempfile.TemporaryDirectory() as directory:
            filename = "session.jsonl" if provider == "claude" else "rollout-now-session.jsonl"
            path = Path(directory) / filename
            path.write_bytes(b"\n".join(json.dumps(record).encode() for record in records))
            marker = json.dumps(dict(provider=provider, session="session", path=str(path)))
            return handoff.read_prompt(marker)

    def test_round_trip_drops_tool_data_and_duplicate_prompt(self):
        prompt = self.excerpt("codex", [
            dict(type="response_item", payload=dict(type="message", role="user", content="<environment_context>ignore")),
            dict(type="event_msg", payload=dict(type="user_message", message="Fix the build")),
            dict(type="response_item", payload=dict(type="message", role="user", content="Fix the build")),
            dict(type="response_item", payload=dict(type="message", role="assistant", content="The test fixture changed")),
            dict(type="response_item", payload=dict(type="function_call_output", output="discard this")),
        ])
        second = self.excerpt("claude", [
            dict(type="user", message=dict(content=prompt)),
            dict(type="user", message=dict(content=prompt)),
            dict(type="assistant", message=dict(content=[
                dict(type="text", text="I reproduced it"),
                dict(type="tool_use", input={"secret": "discard this"}),
            ])),
        ])
        messages = json.loads(second.removeprefix(handoff.PREFIX))["messages"]
        self.assertEqual([message["text"] for message in messages], [
            "Fix the build", "The test fixture changed", "I reproduced it",
        ])

    def test_long_transcript_preserves_original_and_tail(self):
        records = [dict(type="user", message=dict(content="First request"))]
        records.extend(dict(type="assistant", message=dict(content=f"Message {index:02}: " + "💡" * 800)) for index in range(15))
        with patch.object(handoff, "MAX_SCAN", 50000), patch.object(handoff, "HEAD_SCAN", 20000):
            prompt = self.excerpt("claude", records)
        excerpt = json.loads(prompt.removeprefix(handoff.PREFIX))
        self.assertTrue(excerpt["earlier_context_omitted"])
        self.assertEqual(excerpt["messages"][0]["text"], "First request")
        self.assertTrue(excerpt["messages"][-1]["text"].startswith("Message 14: "))
        self.assertLess(len(prompt.encode()), handoff.MAX_HISTORY + 300)

    def test_rejects_unrelated_transcript(self):
        with self.assertRaises(ValueError):
            handoff.validated_path("codex", "session", "/tmp/rollout-now-other.jsonl")

    def test_missing_or_empty_transcript_has_no_history(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "session.jsonl"
            marker = json.dumps(dict(provider="claude", session="session", path=str(path)))
            with self.assertRaises(handoff.NoHistoryError):
                handoff.read_prompt(marker)
            path.touch()
            with self.assertRaises(handoff.NoHistoryError):
                handoff.read_prompt(marker)

    def test_child_session_registers_before_becoming_a_desktop_tab(self):
        payload = dict(hook_event_name="SessionStart", session_id="session",
                       transcript_path="/tmp/rollout-now-session.jsonl")
        core_reply = subprocess.CompletedProcess([], 0, stdout=json.dumps(dict(
            pid=123, labels={handoff.LAUNCH_LABEL: "codex"},
        )))
        with patch.dict("os.environ", HC_TERMINAL_SOCKET="/tmp/hc.sock", HC_TERMINAL_ID="t5", clear=True), \
             patch("sys.stdin", io.TextIOWrapper(io.BytesIO(json.dumps(payload).encode()))), \
             patch.object(handoff.subprocess, "run", return_value=core_reply) as core:
            handoff.record("codex")
        command = core.call_args.args[0]
        self.assertEqual(command[1:3], ["label", "t5"])
        self.assertEqual(json.loads(command[-1].split("=", 1)[1])["pid"], 123)

    def test_existing_codex_tab_recovers_open_rollout(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rollout-now-session.jsonl"
            records = [
                dict(type="session_meta", payload=dict(id="session")),
                dict(type="event_msg", payload=dict(type="user_message", message="Continue the task")),
            ]
            path.write_text("".join(json.dumps(item) + "\n" for item in records))
            listing = subprocess.CompletedProcess([], 0, stdout="42 7\n43 42\n")
            opened = subprocess.CompletedProcess([], 0, stdout=f"p43\nn{path}\n")
            with patch.object(handoff.subprocess, "run", side_effect=[listing, opened]):
                prompt = handoff.read_prompt('{"provider":"codex","lookup_pid":42}')
            self.assertIn("Continue the task", prompt)

    def test_existing_claude_tab_uses_registered_project(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", CLAUDE_CONFIG_DIR=directory):
            root = Path(directory)
            (root / "sessions").mkdir()
            registry = root / "sessions/42.json"
            registry.write_text(json.dumps(dict(pid=42, sessionId="session", cwd="/my project")))
            for name in ("-my-project", "-other"):
                project = root / "projects" / name
                project.mkdir(parents=True)
                (project / "session.jsonl").write_text(json.dumps(dict(type="user", message=dict(content=name))))
            marker = '{"provider":"claude","lookup_pid":42}'
            prompt = handoff.read_prompt(marker)
            self.assertIn("-my-project", prompt)
            self.assertNotIn("-other", prompt)
            registry.write_text(json.dumps(dict(pid=43, sessionId="session", cwd="/my project")))
            with self.assertRaisesRegex(ValueError, "Resume Claude"):
                handoff.read_prompt(marker)

    def test_clean_install_only_registers_handoff_once(self):
        import install
        import shlex
        for provider in ("claude", "codex"):
            config = {}
            install.add_hook(config, provider)
            install.add_hook(config, provider)
            self.assertEqual(list(config["hooks"]), ["SessionStart"])
            group, = config["hooks"]["SessionStart"]
            hook, = group["hooks"]
            self.assertEqual(shlex.split(hook["command"])[1:],
                             [str(install.MOD / "handoff.py"), "record", provider])
