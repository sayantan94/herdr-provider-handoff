# 🔁 Claude Code ↔ Codex for Herdr Desktop

Continue a Claude Code conversation in Codex, or a Codex conversation in Claude Code. The switch opens a tab in the same Herdr space and working directory. You can return to the original tab at any time.

## Install

Install [Herdr Desktop](https://herdr.dev/download/) and open it once. With Python 3.9 or newer available, run these commands in a terminal.

```sh
git clone https://github.com/sayantan94/herdr-provider-handoff.git
cd herdr-provider-handoff
python3 install.py
```

The installer adds the mod, a shortcut if the key is free, and a SessionStart hook for each provider. Start or resume your agent sessions after installing so the hooks can register their transcripts. Codex needs hooks enabled and may prompt you to trust the new hook. Both provider CLIs must be installed on the same machine.

## Switch

Start or resume a Claude Code or Codex session inside Herdr Desktop. Press **⌘⇧A** on macOS or **Ctrl+Shift+A** on Linux, or search for **Switch Claude Code ↔ Codex** in the command palette. Choose **Continue** or press Enter.

If the source has no saved messages yet, the mod offers to start a fresh tab with the other provider.

The new agent receives an excerpt with the original request and recent conversation text. Attachments, tool output, and provider-specific state stay with the original session. The mod supports local terminals.
