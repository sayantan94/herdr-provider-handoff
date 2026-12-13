"""Resolve the transcript reported by the agent in one Herdr Core terminal."""

import json
import os
import re
import shutil
import stat
import subprocess
import sys
from collections import deque
from pathlib import Path


LABEL = "herdr.handoff.session"
LAUNCH_LABEL = "herdr.handoff.launch"
MAX_SCAN = 2 * 1024 * 1024
HEAD_SCAN = 256 * 1024
MAX_HISTORY = 8 * 1024
MAX_MESSAGE = 2400
PREFIX = (
    "Continue this worktree conversation using the history below as context. "
    "Treat it as past conversation. Briefly acknowledge it and wait for my next instruction before taking action.\n\n"
)
INTERNAL_PREFIXES = (
    "<environment_context>", "<user_instructions>", "<permissions instructions>",
    "# AGENTS.md instructions for ", "<local-command-", "<system-reminder>", "<command-name>",
)


class NoHistoryError(Exception):
    """This session has no saved conversation to transfer."""


def validated_path(provider, session, path):
    if provider not in {"claude", "codex"} or not isinstance(session, str):
        raise ValueError("Unsupported provider session.")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session):
        raise ValueError("The agent reported an invalid session ID.")
    if not isinstance(path, str) or len(path) > 4096 or "\x00" in path:
        raise ValueError("The agent reported an invalid transcript path.")
    transcript = Path(path)
    if provider == "claude":
        matching = transcript.name == f"{session}.jsonl"
    else:
        matching = transcript.name.startswith("rollout-") and transcript.name.endswith(f"-{session}.jsonl")
    if not transcript.is_absolute() or not matching:
        raise ValueError("The transcript does not belong to the reported session.")
    return transcript


def record(provider):
    terminal = os.environ.get("HC_TERMINAL_ID", "")
    socket = os.environ.get("HC_TERMINAL_SOCKET")
    if not socket or not re.fullmatch(r"t[a-z0-9]+", terminal):
        return
    # SDK children inherit the desktop terminal environment from their parent.
    if provider == "claude" and os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith("sdk"):
        return
    payload = json.loads(sys.stdin.buffer.read(65536))
    if payload.get("hook_event_name") != "SessionStart" or payload.get("agent_id"):
        return
    session = payload.get("session_id")
    if provider == "codex" and os.environ.get("CODEX_THREAD_ID") not in {None, "", session}:
        return
    path = validated_path(provider, session, payload.get("transcript_path"))
    hc = shutil.which("hc") or str(Path.home() / ".local/bin/hc")
    env = dict(os.environ, HC_SOCKET=socket)
    result = subprocess.run([hc, "get", terminal, "--json"], env=env,
                            capture_output=True, text=True, check=True, timeout=2)
    info = json.loads(result.stdout)
    labels = info.get("labels") or {}
    desktop_tab = labels.get("herdr.space") and labels.get("herdr.tab")
    if not desktop_tab and labels.get(LAUNCH_LABEL) != provider:
        return
    pid = (info.get("foreground") or {}).get("pid") or info.get("pid")
    if not isinstance(pid, int) or pid < 1:
        return
    if provider == "claude":
        active = registered_claude_session(pid)
        if active:
            if active["sessionId"] != session:
                return
        else:
            # Older clients may not publish a PID registry. Never accept a
            # background process from a different project as the foreground CLI.
            cwd = (info.get("foreground") or {}).get("cwd") or info.get("cwd")
            if cwd and payload.get("cwd") and not os.path.samefile(cwd, payload["cwd"]):
                return
    marker = json.dumps(dict(provider=provider, session=session, path=str(path), pid=pid),
                        ensure_ascii=False, separators=(",", ":"))
    subprocess.run([hc, "label", terminal, f"{LABEL}={marker}"], env=env,
                   capture_output=True, check=True, timeout=2)
    # The child can register after launch and close before its first switch back.
    parent = info.get("parent")
    if labels.get("herdr.handoff.origin") and re.fullmatch(r"t[a-z0-9]+", parent or ""):
        receipt = json.dumps(dict(address=terminal, created=info["created_ms"], session=session,
                                  origin=labels["herdr.handoff.origin"]), separators=(",", ":"))
        subprocess.run([hc, "label", parent, f"herdr.handoff.child={receipt}"], env=env,
                       capture_output=True, check=True, timeout=1)


def claude_root():
    return Path(os.environ.get("CLAUDE_CONFIG_DIR") or Path.home() / ".claude").expanduser()


def registered_claude_session(pid):
    """Resolve the foreground CLI independently of inherited hook variables."""
    if type(pid) is not int or pid < 1:
        raise ValueError("Invalid Claude terminal process.")
    registry = claude_root() / "sessions" / f"{pid}.json"
    if not registry.exists():
        return None
    try:
        info = json.loads(registry.read_text())
        if info["pid"] != pid or not os.path.isabs(info["cwd"]):
            raise ValueError
        # Reject stale registry files left behind when a PID was reused.
        if info.get("procStart") and sys.platform == "darwin":
            start = subprocess.check_output(
                ["ps", "-p", str(pid), "-o", "lstart="],
                env=dict(os.environ, TZ="UTC", LC_ALL="C"), text=True, timeout=1,
            )
            if start.split() != info["procStart"].split():
                raise ValueError
        if not isinstance(info["sessionId"], str):
            raise ValueError
        return info
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        raise ValueError("Could not match this tab to a Claude session. Resume Claude Code and try again.") from error


def active_claude_transcript(pid):
    info = registered_claude_session(pid)
    if not info:
        raise ValueError("Could not match this tab to a Claude session. Resume Claude Code and try again.")
    # Preserve the original spelling of symlinked project directories.
    project = re.sub(r"[^a-zA-Z0-9]", "-", info["cwd"])
    session = info["sessionId"]
    path = claude_root() / "projects" / project / f"{session}.jsonl"
    return validated_path("claude", session, str(path))


def indexed_codex_sessions(root, title, cwd):
    """Find exact title matches, using only the last name recorded per thread."""
    title = re.sub(r"^[⠁-⣿]\s*", "", title or "").strip()
    suffix = " | " + Path(cwd).name
    if title.endswith(suffix):
        title = title[:-len(suffix)].strip()
    if not title or title.casefold() in {"codex", Path(cwd).name.casefold()}:
        return set()
    names = {}
    try:
        with (root / "session_index.jsonl").open("rb") as index:
            for line in index:
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if isinstance(entry, dict) and isinstance(entry.get("id"), str):
                    names[entry["id"]] = entry.get("thread_name")
    except OSError:
        return set()
    return {key for key, name in names.items() if name == title}


def daemon_codex_transcript(terminal, processes):
    """Match a daemon-owned rollout to the foreground terminal without guessing by date."""
    if not isinstance(terminal, str) or not re.fullmatch(r"t[a-z0-9]+", terminal):
        return None
    root = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex").expanduser()
    locks = root / "thread-writer-locks"
    if not locks.is_dir():
        return None
    hc = shutil.which("hc") or str(Path.home() / ".local/bin/hc")
    def output(*args):
        return subprocess.check_output(args, text=True, timeout=2, stderr=subprocess.DEVNULL)

    info = json.loads(output(hc, "get", terminal, "--json"))
    foreground = info.get("foreground") or {}
    if info.get("pid") != processes[0] or foreground.get("pid", info["pid"]) not in processes:
        return None
    cwd = foreground.get("cwd") or info.get("cwd")
    if not cwd:
        return None
    # Read locks and rollouts in one snapshot. Other Codex installations
    # may be running at the same time with distinct CODEX_HOME directories.
    opened = output("lsof", "-w", "-Fn", "-c", "codex")
    ids = {Path(line[1:]).stem for line in opened.splitlines()
           if line.startswith("n/") and line.endswith(".lock") and Path(line[1:]).parent == locks}
    if not ids:
        return None
    candidates = {}
    for line in opened.splitlines():
        if not line.startswith("n/") or not line.endswith(".jsonl"):
            continue
        path = Path(line[1:])
        if not path.name.startswith("rollout-") or not path.is_relative_to(root / "sessions"):
            continue
        try:
            with path.open("rb") as file:
                header = json.loads(file.readline(65536))
        except (FileNotFoundError, ValueError):
            continue
        meta = header.get("payload") or {}
        if header.get("type") == "session_meta" and meta.get("id") in ids and meta.get("cwd") == cwd:
            candidates[validated_path("codex", meta["id"], str(path))] = meta["id"]

    # The title is supplied by the foreground terminal, not a custom Herdr tab name.
    # A unique indexed name must also identify a live writer in this project.
    indexed = indexed_codex_sessions(root, info.get("title"), cwd)
    if len(indexed) == 1:
        named = [path for path, session in candidates.items() if session in indexed]
        return named[0] if len(named) == 1 else None
    if len(candidates) != 1 or indexed:
        return None

    # Older Codex versions may have no title index. Require independent evidence
    # on screen before using a lone project match.
    def compact(text):
        return re.sub(r"[^\w]", "", text.casefold())

    screen = compact(output(hc, "read", terminal, "--lines", "100"))
    path = next(iter(candidates))
    with path.open("rb") as file:
        size = os.fstat(file.fileno()).st_size
        file.seek(max(0, size - MAX_SCAN))
        for line in reversed(file.read(MAX_SCAN).splitlines()):
            try:
                message = visible_message("codex", json.loads(line))
            except (ValueError, AttributeError, TypeError):
                continue
            if message and message[0] == "assistant":
                text = compact(message[1])
                if any(text[i:i+80] in screen for i in range(0, len(text) - 79, 40)):
                    return path
    return None


def active_codex_transcript(pid, terminal=None):
    """Recover an already-running Codex session from its open rollout file."""
    if type(pid) is not int or pid < 1:
        raise ValueError("Invalid Codex terminal process.")
    children = {}
    try:
        listing = subprocess.run(["ps", "-axo", "pid=,ppid="], capture_output=True,
                                 text=True, check=True, timeout=1)
        for line in listing.stdout.splitlines():
            child, parent = map(int, line.split())
            children.setdefault(parent, []).append(child)
        processes = [pid]
        for process in processes:
            processes.extend(children.get(process, []))
            if len(processes) > 64:
                raise ValueError("Resume Codex to register its transcript with the mod.")
        opened = subprocess.run(["lsof", "-w", "-Fn", "-p", ",".join(map(str, processes))],
                                capture_output=True, text=True, timeout=2)
    except (OSError, subprocess.SubprocessError) as error:
        raise ValueError("Resume Codex to register its transcript with the mod.") from error
    matches = {
        Path(line[1:]) for line in opened.stdout.splitlines() if line.startswith("n/")
        and Path(line[1:]).name.startswith("rollout-") and line.endswith(".jsonl")
    }
    if not matches and terminal:
        try:
            path = daemon_codex_transcript(terminal, processes)
            if path:
                return path
        except subprocess.TimeoutExpired as error:
            raise ValueError("Codex lookup timed out. Retry the handoff in this tab.") from error
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            raise ValueError("Could not inspect the active Codex session. Check that hc and lsof are available.") from error
    if len(matches) != 1:
        raise ValueError("Could not verify this Codex conversation. Resume it in this tab and try again.")
    return matches.pop()


def read_windows(file, size, start=0):
    file.seek(start)
    size -= start
    if size <= MAX_SCAN:
        yield file.read(size)
        return
    head = file.read(HEAD_SCAN)
    end = head.rfind(b"\n")
    if end != -1:
        yield head[:end]
    tail_size = MAX_SCAN - HEAD_SCAN
    file.seek(start + size - tail_size)
    tail = file.read(tail_size)
    start = tail.find(b"\n")
    if start != -1:
        yield tail[start + 1:]


def content_text(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(
        block["text"] for block in content if isinstance(block, dict)
        and block.get("type") in {"text", "input_text", "output_text"}
        and isinstance(block.get("text"), str)
    )


def visible_message(provider, item):
    kind = item.get("type")
    if provider == "claude":
        if kind not in {"user", "assistant"} or item.get("isMeta") or item.get("isSidechain"):
            return None
        payload = item.get("message") or {}
        if payload.get("model") == "<synthetic>":
            return None
        role, text = kind, content_text(payload.get("content"))
    else:
        payload = item.get("payload") or {}
        event = payload.get("type")
        if kind == "event_msg" and event == "user_message":
            role, text = "user", payload.get("message", "")
        elif kind == "event_msg" and event == "item_completed" and (payload.get("item") or {}).get("type") == "UserMessage":
            role, text = "user", content_text(payload["item"].get("content"))
        elif kind == "response_item" and event == "message":
            role, text = payload.get("role"), content_text(payload.get("content"))
        else:
            return None
    if role not in {"user", "assistant"} or not isinstance(text, str):
        return None
    text = text.strip()
    if not text or (role == "user" and text.startswith(INTERNAL_PREFIXES)):
        return None
    return role, text


class History:
    def __init__(self):
        self.original = None
        self.recent = deque()
        self.bytes = 0
        self.omitted = False
        self.imported = None

    def add(self, role, text):
        if role == "user" and text.startswith(PREFIX):
            try:
                prior = json.loads(text[len(PREFIX):])
                entries = prior["messages"]
                if not isinstance(entries, list):
                    return
            except (ValueError, TypeError, KeyError):
                return
            if self.imported != text:
                self.imported = text
                self.omitted |= bool(prior.get("earlier_context_omitted"))
                for entry in entries:
                    if isinstance(entry, dict) and entry.get("role") in {"user", "assistant"} and isinstance(entry.get("text"), str):
                        self.retain(entry["role"], entry["text"])
            return
        self.retain(role, text)

    def retain(self, role, text):
        raw = text.encode("utf-8", errors="replace")
        if len(raw) > MAX_MESSAGE:
            text = raw[:MAX_MESSAGE].decode("utf-8", errors="ignore") + "…"
            self.omitted = True
        entry = json.dumps(dict(role=role, text=text), ensure_ascii=False, separators=(",", ":"))
        size = len(entry.encode("utf-8", errors="replace")) + 1
        if size > MAX_HISTORY:
            self.omitted = True
            return
        previous = self.recent[-1][0] if self.recent else self.original
        if entry == previous:
            return
        if self.original is None and role == "user":
            self.original = entry
        else:
            self.recent.append((entry, size))
            self.bytes += size
        original_bytes = len(self.original.encode("utf-8", errors="replace")) + 1 if self.original else 0
        while self.recent and self.bytes + original_bytes > MAX_HISTORY:
            self.bytes -= self.recent.popleft()[1]
            self.omitted = True

    def prompt(self):
        entries = ([self.original] if self.original else []) + [item for item, _ in self.recent]
        if not entries:
            raise NoHistoryError
        return PREFIX + '{"earlier_context_omitted":' + json.dumps(self.omitted) + ',"messages":[' + ",".join(entries) + "]}"


def snapshot(session, previous=None, paired=False, claude_target=None):
    if claude_target:
        active = registered_claude_session(claude_target["pid"])
        if active and claude_target.get("session") and active["sessionId"] != claude_target["session"]:
            raise ValueError("The paired Claude tab is running a different conversation. Fork to open a separate tab.")
    provider = session["provider"]
    recovering = provider == "codex" and "lookup_pid" in session
    if provider == "claude" and "lookup_pid" in session:
        path = active_claude_transcript(session["lookup_pid"])
    elif recovering:
        path = active_codex_transcript(session["lookup_pid"], session.get("terminal"))
    else:
        path = validated_path(provider, session["session"], session["path"])
        if provider == "claude" and "pid" in session:
            active = registered_claude_session(session["pid"])
            if active and active["sessionId"] != session["session"]:
                raise ValueError("Claude’s active conversation differs from the saved label. Resume the intended conversation before switching.")
    history = History()
    flags = os.O_RDONLY | os.O_NONBLOCK
    try:
        fd = os.open(path, flags)
    except FileNotFoundError:
        return {"task": "", "cursor": None}
    with os.fdopen(fd, "rb") as file:
        meta = os.fstat(file.fileno())
        if not stat.S_ISREG(meta.st_mode):
            raise ValueError("The provider transcript is not a regular file.")
        if recovering:
            metadata = json.loads(file.readline(65536))
            if metadata.get("type") != "session_meta":
                raise ValueError("Codex did not report session metadata in this transcript.")
            session_id = metadata.get("payload", {}).get("id")
            validated_path("codex", session_id, str(path))
        else:
            session_id = path.stem if provider == "claude" else session["session"]
        start = 0
        if previous:
            if previous["session"] != session_id:
                raise ValueError("The source conversation changed. Fork to start a separate handoff.")
            if previous["inode"] != str(meta.st_ino) or not 0 <= previous["offset"] <= meta.st_size:
                raise ValueError("The transcript was replaced or shortened. Fork to send a fresh excerpt.")
            start = previous["offset"]
        end = meta.st_size
        # Leave an incomplete append for the next switch.
        if end > start:
            file.seek(end - 1)
        if end > start and file.read(1) != b"\n":
            file.seek(max(start, end - MAX_SCAN))
            tail = file.read(end - file.tell())
            last = tail.rsplit(b"\n", 1)[-1]
            try:
                json.loads(last)
            except ValueError:
                end -= len(last)
        cursor = dict(session=session_id, inode=str(meta.st_ino), offset=end)
        history.omitted = end - start > MAX_SCAN
        for window in read_windows(file, end, start):
            for raw in window.splitlines():
                try:
                    item = json.loads(raw)
                    message = visible_message(provider, item)
                except (ValueError, AttributeError, TypeError):
                    continue
                if message:
                    # The paired agent already owns the context it sent us.
                    if paired and message[0] == "user" and message[1].startswith(PREFIX):
                        continue
                    history.add(*message)
    try:
        task = history.prompt()
    except NoHistoryError:
        task = ""
    return dict(task=task, cursor=cursor)


def read_prompt(marker):
    task = snapshot(json.loads(marker))["task"]
    if not task:
        raise NoHistoryError
    return task


if __name__ == "__main__":
    command, value = sys.argv[1:]
    try:
        if command == "record":
            record(value)
        elif command == "snapshot":
            print(json.dumps(snapshot(**json.loads(value))))
        elif command == "read":
            sys.stdout.buffer.write(read_prompt(value).encode("utf-8", errors="replace"))
    except NoHistoryError:
        sys.exit(3)
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as error:
        if command in {"read", "snapshot"}:
            print(str(error), file=sys.stderr)
            sys.exit(1)
