# Handoff feature list

[Current features](README.md#switch-agents) · [Related Herdr tools](#related-herdr-tools)

These are proposals, ordered by the problems they solve. The first three fit the existing two-action switcher.

## Next

1. **Show the destination before switching.** Keep the main action in one row. Use “Pair with Codex” for a first launch, “Return to Codex” for a live pair, and “Resume Codex” for a saved session. Show a busy or blocked state before reading the transcript. Keep Fork available. [Power Tools’ agent list](https://github.com/stefanoginella/herdr-powertools/blob/main/docs/unread-agents.md) shows how to distinguish agent states.
2. **Remember which pane opened the switcher.** Capture the space, tab, pane and terminal before the overlay takes focus, following [Quick Actions](https://github.com/stefanoginella/herdr-powertools/blob/main/packages/quick-actions/mods/quick-actions/main.js). Recheck the active conversation before sending. Test two agents in the same folder, a split pane, and a source that closes during permission selection. If the source changes, cancel without sending.
3. **Respect Hide Names.** When [Power Tools sets `names.hidden`](https://github.com/stefanoginella/herdr-powertools/blob/main/packages/hide-names/mods/hide-names/main.js), use provider names in the switcher and hide paths and titles in errors. Preserve the real tab name. This only changes what the switcher displays. It does not redact transcript text or terminal output.

## Later

| Proposal | Behavior | Inspiration |
| --- | --- | --- |
| Return without sending | Jump to the paired pane without sending messages or advancing either transcript position. Skip closed panes. | [Back and Forward](https://github.com/stefanoginella/herdr-powertools/blob/main/docs/back-forward.md) |
| Retry a blocked handoff | Offer a reminder when the destination becomes idle. Require a new click to send. Clear the reminder if the pair changes. | [Mark Agents Unread](https://github.com/stefanoginella/herdr-powertools/blob/main/docs/unread-agents.md) |
| Saved review actions | Choose a task such as “Review this change” or “Find missing tests” with the current excerpt. Preview the instruction first. Keep unrestricted permissions out of presets. | [Quick Actions](https://github.com/stefanoginella/herdr-powertools/blob/main/docs/quick-actions.md) |
| Optional usage hint | Show a recent local quota reading beside the destination when a compatible cache exists. Omit stale or missing data. Leave provider settings and status lines alone. | [Agent Usage](https://github.com/stefanoginella/herdr-powertools/blob/main/docs/usage.md) |

## Related Herdr tools

| Tool | When to use it |
| --- | --- |
| [Provider Handoff](README.md) | Keep one Claude Code tab and one Codex tab paired in Herdr Desktop. Send new context in either direction or fork an independent tab. |
| [Herdr Power Tools](https://github.com/stefanoginella/herdr-powertools) | Add project navigation, Git review, usage tracking and workspace controls to Herdr Desktop. Its individual mods can complement the switcher. |
| [herdr-catchup](https://github.com/wilbeibi/herdr-catchup) | Summarize a session or hand it to one of several agents using the Herdr terminal plugin. |
| [Handoff](https://herdr.dev/mods/calebcauthon/handoff--herdr-app/) | Copy a Claude Code conversation and fork it into another pane. |
| [Herdr Shepherd](https://github.com/talberthoule/herdr-shepherd) | Coordinate work across agents and track delivery of handoffs. |

Reviewed [Power Tools at fa24e00](https://github.com/stefanoginella/herdr-powertools/tree/fa24e0063a10eaad9db0af7bad263479c0edd4d4). Provider Handoff runs independently.
