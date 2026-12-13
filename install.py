"""Install the mod and add its SessionStart hooks beside existing hooks."""

import json
import os
import shlex
import stat
import sys
import tempfile
from pathlib import Path


NAME = "claude-codex-handoff"
ROOT = Path(__file__).resolve().parent
HOME = Path.home()
APP_HOME = Path(os.environ.get("HERDR_APP_HOME") or HOME / ".config/herdr-app").expanduser().resolve()
MOD = APP_HOME / "mods" / NAME
SHORTCUT = "cmd-shift-a" if sys.platform == "darwin" else "ctrl-shift-a"
PREVIOUS_SHORTCUT = "cmd-shift-y" if sys.platform == "darwin" else "ctrl-shift-y"
ACTION = f"mod.open:{NAME}"


def read_object(path):
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {}
    if not isinstance(value, dict):
        raise ValueError(f"Expected a JSON object in {path}")
    return value


def write_atomic(path, data):
    path = path.resolve()
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_file() and path.read_bytes() == data:
        return
    mode = stat.S_IMODE(path.stat().st_mode) if path.exists() else 0o600
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(data)
            file.flush()
            os.fchmod(file.fileno(), mode)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def write_object(path, value):
    if read_object(path) != value:
        write_atomic(path, (json.dumps(value, indent=2, ensure_ascii=False) + "\n").encode())


def add_hook(config, provider):
    starts = config.setdefault("hooks", {}).setdefault("SessionStart", [])
    if not isinstance(starts, list):
        raise ValueError(f"Invalid {provider} SessionStart hooks")
    command = shlex.join([sys.executable, str(MOD / "handoff.py"), "record", provider])
    if not any(isinstance(group, dict) and any(
        isinstance(hook, dict) and hook.get("command") == command for hook in group.get("hooks", [])
    ) for group in starts):
        group = {"hooks": [{"type": "command", "command": command, "timeout": 5}]}
        if provider == "claude":
            group["matcher"] = ""
        starts.append(group)


def main():
    if os.name != "posix":
        raise ValueError("This installer supports macOS and Linux.")
    if not (APP_HOME / "herdr.d.ts").is_file():
        raise ValueError("Open Herdr Desktop once, then run this installer again.")
    configs = {
        "claude": Path(os.environ.get("CLAUDE_CONFIG_DIR") or HOME / ".claude") / "settings.json",
        "codex": Path(os.environ.get("CODEX_HOME") or HOME / ".codex") / "hooks.json",
    }
    provider_settings = {}
    for provider, config in configs.items():
        provider_settings[provider] = read_object(config)
        add_hook(provider_settings[provider], provider)
    keys_path = APP_HOME / "keys.json"
    keys = read_object(keys_path)
    bindings = keys.setdefault("global", {})
    bindings.setdefault(SHORTCUT, ACTION)
    if bindings[SHORTCUT] == ACTION and bindings.get(PREVIOUS_SHORTCUT) == ACTION:
        del bindings[PREVIOUS_SHORTCUT]
    version = read_object(ROOT / "mod/mod.json")["version"]
    for name in ("mod.json", "main.js", "handoff.py"):
        data = (ROOT / "mod" / name).read_bytes()
        if name == "main.js":
            data = data.replace(b'"__MOD_VERSION__"', json.dumps(version).encode())
        write_atomic(MOD / name, data)
    for provider, config in configs.items():
        write_object(config, provider_settings[provider])
    write_object(keys_path, keys)
    print(f"Installed {NAME} v{version} in {MOD}")
    print(f"Shortcut: {SHORTCUT}" if bindings[SHORTCUT] == ACTION else "Open the switcher from the command palette.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, AttributeError) as error:
        sys.exit(str(error))
