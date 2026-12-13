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

    def test_paired_cursor_excludes_previous_context_and_partial_lines(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "session.jsonl"
            session = dict(provider="claude", session="session", path=str(path))
            def line(text):
                return json.dumps(dict(type="user", message=dict(content=text))) + "\n"
            path.write_text(line("Initial request"))
            first = handoff.snapshot(session)
            with path.open("a") as file:
                file.write(line(first["task"]) + line("New request") + line("Incomplete")[:15])
            second = handoff.snapshot(session, first["cursor"], True)
            self.assertNotIn("Initial request", second["task"])
            self.assertIn("New request", second["task"])
            with path.open("a") as file:
                file.write(line("Incomplete")[15:])
            third = handoff.snapshot(session, second["cursor"], True)
            self.assertIn("Incomplete", third["task"])
            self.assertNotIn("New request", third["task"])
            self.assertFalse(handoff.snapshot(session, third["cursor"], True)["task"])
            path.write_text("")
            with self.assertRaisesRegex(ValueError, "shortened"):
                handoff.snapshot(session, third["cursor"], True)

    def test_codex_return_skips_imported_prompt_and_duplicate_event(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "rollout-now-session.jsonl"
            session = dict(provider="codex", session="session", path=str(path))
            prompt = self.excerpt("claude", [dict(type="user", message=dict(content="Original"))])
            events = [dict(type="event_msg", payload=dict(type="user_message", message=text))
                      for text in [prompt, prompt, "New task"]]
            path.write_text("".join(json.dumps(event) + "\n" for event in events))
            task = handoff.snapshot(session, paired=True)["task"]
            self.assertNotIn("Original", task)
            self.assertIn("New task", task)
            self.assertIn("Original", handoff.snapshot(session)["task"])

    def test_child_hook_saves_resume_id_on_origin(self):
        payload = dict(hook_event_name="SessionStart", session_id="child",
                       transcript_path="/tmp/child.jsonl")
        info = dict(pid=42, parent="t1", created_ms=123, labels={
            handoff.LAUNCH_LABEL: "claude", "herdr.handoff.origin": "pair-id",
        })
        reply = subprocess.CompletedProcess([], 0, stdout=json.dumps(info))
        with patch.dict("os.environ", HC_TERMINAL_SOCKET="/tmp/hc.sock", HC_TERMINAL_ID="t2", clear=True), \
             patch("sys.stdin", io.TextIOWrapper(io.BytesIO(json.dumps(payload).encode()))), \
             patch.object(handoff.subprocess, "run", return_value=reply) as core:
            handoff.record("claude")
        command = core.call_args.args[0]
        self.assertEqual(command[1:3], ["label", "t1"])
        self.assertEqual(json.loads(command[-1].split("=", 1)[1]),
                         dict(address="t2", created=123, session="child", origin="pair-id"))

    def test_inherited_claude_hook_cannot_replace_foreground_session(self):
        payload = dict(hook_event_name="SessionStart", session_id="background",
                       transcript_path="/tmp/background.jsonl")
        info = dict(pid=42, labels={"herdr.space":"space", "herdr.tab":"tab"})
        reply = subprocess.CompletedProcess([], 0, stdout=json.dumps(info))
        with patch.dict("os.environ", HC_TERMINAL_SOCKET="/tmp/hc.sock", HC_TERMINAL_ID="t2", clear=True), \
             patch("sys.stdin", io.TextIOWrapper(io.BytesIO(json.dumps(payload).encode()))), \
             patch.object(handoff, "registered_claude_session", return_value={"sessionId":"foreground"}), \
             patch.object(handoff.subprocess, "run", return_value=reply) as core:
            handoff.record("claude")
            self.assertEqual(core.call_count, 1)
            self.assertEqual(core.call_args.args[0][1], "get")
            stale = dict(provider="claude", pid=42, session="background", path="/tmp/background.jsonl")
            with self.assertRaisesRegex(ValueError, "active conversation"):
                handoff.snapshot(stale)
            with self.assertRaisesRegex(ValueError, "paired Claude"):
                handoff.snapshot({}, claude_target=stale)

    def test_sdk_hook_ignored_even_before_registry_is_ready(self):
        with patch.dict("os.environ", HC_TERMINAL_SOCKET="/tmp/hc.sock", HC_TERMINAL_ID="t2",
                        CLAUDE_CODE_ENTRYPOINT="sdk-cli", clear=True), \
             patch.object(handoff.subprocess, "run") as core:
            handoff.record("claude")
            core.assert_not_called()

    def test_shared_codex_daemon_requires_unique_project_and_visible_message(self):
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ", CODEX_HOME=root):
            home = Path(root)
            locks = home / "thread-writer-locks"
            locks.mkdir()
            (home / "sessions").mkdir()
            paths = []
            text = "This response belongs to the active terminal and contains enough words for a reliable match against the latest visible output."
            for name in ("one", "two"):
                path = home / "sessions" / f"rollout-now-{name}.jsonl"
                meta = dict(type="session_meta", payload=dict(id=name, cwd="/project"))
                reply = dict(type="response_item", payload=dict(type="message", role="assistant", content=text))
                path.write_text(json.dumps(meta) + "\n" + json.dumps(reply) + "\n")
                paths.append(path)
            info = json.dumps(dict(pid=1, foreground=dict(pid=2, cwd="/project")))
            holders = f"p10\nn{locks}/one.lock\nn{locks}/two.lock\n"
            def recover(files, screen):
                replies = [info, holders + "".join(f"n{p}\n" for p in files), screen]
                with patch.object(handoff.subprocess, "check_output", side_effect=replies):
                    return handoff.daemon_codex_transcript("t1", [1, 2])
            self.assertEqual(recover(paths[:1], text), paths[0])
            self.assertIsNone(recover(paths[:1], "Another conversation"))
            self.assertIsNone(recover(paths, text))

    def test_codex_index_matches_live_writer_with_no_screen_text(self):
        with tempfile.TemporaryDirectory() as root, patch.dict("os.environ", CODEX_HOME=root):
            home = Path(root)
            (home / "thread-writer-locks").mkdir()
            (home / "sessions").mkdir()
            index = home / "session_index.jsonl"
            opened = "p10\n"
            for key in ("one", "two"):
                path = home / "sessions" / f"rollout-now-{key}.jsonl"
                path.write_text(json.dumps(dict(type="session_meta", payload=dict(id=key, cwd="/project"))) + "\n")
                opened += f"n{home}/thread-writer-locks/{key}.lock\nn{path}\n"

            def recover():
                info = dict(pid=1, foreground=dict(pid=2, cwd="/project"), title="⠇ Fix tabs | project")
                with patch.object(handoff.subprocess, "check_output", side_effect=[json.dumps(info), opened]):
                    return handoff.daemon_codex_transcript("t1", [1, 2])

            def rename(key, title):
                with index.open("a") as file:
                    file.write(json.dumps(dict(id=key, thread_name=title)) + "\n")

            rename("one", "Fix tabs")
            rename("two", "Fix tabs")
            self.assertIsNone(recover())
            rename("one", "Other task")
            self.assertEqual(recover(), path)
            rename("two", "Renamed")
            rename("closed", "Fix tabs")
            self.assertIsNone(recover())
