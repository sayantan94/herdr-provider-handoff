# Claude Code ↔ Codex for Herdr

**v1.0.0** · macOS and Linux · Local terminals

Switch agents without retyping the conversation. Herdr opens the other agent in a new tab in the same space and working directory. Your original tab stays open.

## Install

Open [Herdr Desktop](https://herdr.dev/download/) once. Install both agent CLIs and Python 3.9 or newer on the same Mac or Linux machine.

```sh
git clone https://github.com/sayantan94/herdr-provider-handoff.git
cd herdr-provider-handoff
python3 install.py
```

The installer adds the mod, binds the shortcut if available, and adds one `SessionStart` hook per provider. It preserves existing hooks. Enable hooks in Codex and review the trust prompt if it appears.

To update, run `git pull --ff-only` and then `python3 install.py` from the repository. The switcher shows the installed version.

## Switch agents

1. Focus a local Claude Code or Codex tab.
2. Press **⌘ Shift A** on macOS or **Ctrl Shift A** on Linux. You can also search for **Switch Claude Code ↔ Codex** in the command palette.
3. Review the direction and press **Enter**. The new agent waits for your next instruction.

## How it works

```mermaid
flowchart TD
    A[Focus a tab and open the switcher] --> B{SessionStart label matches the running agent?}
    B -->|Yes| C[Read the registered transcript]
    B -->|No| D[Check the Claude session registry or open Codex rollout]
    D -->|Found| C
    D -->|Unclear| E[Resume the source session and retry]
    C --> F{Saved messages?}
    F -->|Yes| G[Extract the original request and recent messages]
    F -->|No| H[Offer to start fresh]
    G --> I[Open the other agent in a new tab]
    H -->|Accept| I
```

**What gets shared** — The destination agent receives a text excerpt of up to about 8 KiB. Long messages may be shortened. Attachments, tool output, and provider-specific state stay in the original session.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| The shortcut does nothing | Use the command palette. The installer leaves existing key bindings in place. |
| The mod cannot identify the session | Check that hooks are enabled, then resume the conversation in Herdr so the hook can register it. |
| The mod offers a fresh tab | Send a message in the original tab first if you want to carry over context. |
