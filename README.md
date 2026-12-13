# Claude Code ↔ Codex for Herdr

Start a task in Claude Code, ask Codex for a second opinion, then switch back with the new messages. Herdr keeps the same two tabs paired. Use **Fork** when you want to explore another approach independently.

![Herdr demo showing pairing with Codex, workspace permissions, returning to Claude Code and visiting without sending](media/handoff.gif)

**v1.4.1** · [Install](#install) · [Switcher preview](media/switcher.png) · [Feature list and roadmap](ROADMAP.md)

## Install

Open [Herdr Desktop](https://herdr.dev/download/) once. Install both agent CLIs and Python 3.9 or newer on the same Mac or Linux machine.

```sh
git clone https://github.com/sayantan94/herdr-provider-handoff.git
cd herdr-provider-handoff
python3 install.py
```

The installer adds the mod, binds the shortcut if available, and adds one `SessionStart` hook per provider. It preserves existing hooks. Enable hooks in Codex and review the trust prompt if it appears.

To update, run `git pull --ff-only` and then `python3 install.py` from the repository. The installer prints the installed version.

## Switch agents

1. Focus a local Claude Code or Codex tab.
2. Press **⌘ Shift A** on macOS or **Ctrl Shift A** on Linux. You can also search for **Switch Claude Code ↔ Codex** in the command palette.
3. Press **Enter** to switch, or use **↓** then **Enter** to fork into an independent tab. With a live pair, **↑** then **Enter** visits the other tab without sending. **Esc** closes the menu.
4. When opening or resuming an agent, select a permission mode and press **Enter**. **Esc** returns to the action menu. Switching to a running tab keeps its existing permissions.

<details>
<summary>See the switcher in Herdr Desktop</summary>

![Herdr switcher with a sample session showing Return to Claude Code, Fork and Visit without sending](media/switcher.png)

</details>

| Action | What happens |
| --- | --- |
| **Pair with** | Opens the other agent in the same space and working directory and pairs the two tabs. |
| **Return to** | Returns to the paired tab with new messages since the last transfer from this side. If nothing changed, it just focuses the tab. |
| **Resume** | Reopens the saved conversation when the paired tab has closed and a session ID is available. |
| **Visit without sending** | Focuses the paired tab without reading or sending the transcript. Any unsent messages remain available for the next handoff. |
| **Fork** | Opens a separate tab with a fresh excerpt. The original pair stays linked. |

If the destination is busy or waiting for input, visit it without sending or retry when it is idle. The mod checks the source pane again before transferring context.

**Screen sharing** · Press **H** or click the session title in the main menu to hide it and detailed errors. The preference persists. This only affects the switcher. The terminal, tab labels and outgoing messages remain visible to their usual recipients.

New tabs inherit the original session name. The mod uses a custom tab name first, then the live session title. Without either, Herdr shows the destination agent and follows its live title. Switching back preserves any name you gave the paired tab.

## Permission modes

**Use configured defaults** leaves the provider’s settings unchanged. Each launch starts with this option selected.

| Agent | Other choices |
| --- | --- |
| Claude Code | Manual approvals, Plan only, Accept edits, Auto mode, Skip permissions |
| Codex | Read-only, Workspace write, Workspace write with automatic review, YOLO |

**Unrestricted modes require confirmation each time.** Codex YOLO (`--yolo`) disables sandboxing and approvals. Claude Code’s Skip permissions (`--dangerously-skip-permissions`) bypasses permission checks. Use these only in an isolated environment you trust.

Codex’s read-only and workspace-write options use on-request approvals. Available modes depend on the installed CLI and your organization’s settings.

## How it works

```mermaid
flowchart TD
    A[Open the switcher] --> B{Action}
    B -->|Visit| V[Focus the paired tab without reading messages]
    B -->|Fork| C[Choose permissions and open an independent tab]
    B -->|Switch| D{Paired tab available?}
    D -->|Yes| E[Focus the paired tab and send any new context when idle]
    D -->|Closed with saved session ID| F[Choose permissions and resume the paired session]
    D -->|No saved pair or session ID| G[Choose permissions and open a new pair]
    E --> H[Save the position in the source transcript]
    F --> H
    G --> H
```

Herdr stores the pair and transcript positions in terminal labels. Each agent keeps its own history. The mod skips context that came from the paired agent. Closing both terminals ends the pairing. Tabs created before v1.1.0 start unpaired.

### What gets shared

The first handoff includes the original request and recent messages. Later switches send new messages from the source tab. Each excerpt is limited to about 8 KiB. Long messages may be shortened. Attachments, tool output, and provider-specific state stay in the original session.

For Codex tabs without a registered transcript, the mod checks for an open rollout file. If a shared Codex service owns it, the mod matches the terminal title against Codex’s local session index and checks that the transcript is active in the same working directory. If the title is unavailable, the mod requires a single active transcript in that directory and matching assistant text on screen. Terminal screen text is never added to the handoff.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| The shortcut does nothing | Use the command palette. The installer leaves existing key bindings in place. |
| The mod cannot identify the session | Check that hooks are enabled, then resume the conversation in Herdr so the hook can register it. |
| The mod offers a fresh tab | Send a message in the original tab first if you want to carry over context. |
| The paired agent is busy or blocked | Finish its turn or dismiss its prompt, then switch again. The mod keeps unsent messages available for retry. |
