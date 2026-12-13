import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  appHome, closeOverlay, exec, focused, hc, knownAgents, panes,
  props, run, spaces, terminals, theme,
} from "herdr";

const version = "__MOD_VERSION__";
const titles = { claude: "Claude Code", codex: "Codex" };
const sessionLabel = "herdr.handoff.session";
const launchLabel = "herdr.handoff.launch";
const noHistory = 3;

function sourceForWindow() {
  const current = focused();
  if (current?.terminal && terminals().some(item => item.address === current.terminal && item.state === "live")) {
    return current;
  }
  const allSpaces = spaces();
  const space = allSpaces.find(item => item.id === current?.space) ?? allSpaces.find(item => item.active);
  const tab = space?.tabs.find(item => item.id === current?.tab) ?? space?.tabs.find(item => item.active);
  if (!tab) return null;
  const tabPanes = panes().filter(pane => pane.tab === tab.id && pane.terminal);
  const pane = tabPanes.find(item => item.pane === current?.pane || item.focused)
    ?? (tabPanes.length === 1 ? tabPanes[0] : null);
  return pane ? { space: space.id, terminal: pane.terminal, cwd: pane.cwd } : null;
}

function providerForTerminal(terminal) {
  const pane = panes().find(item => item.terminal === terminal.address);
  for (const program of [terminal.report?.app, terminal.program?.key, pane?.app, pane?.program?.key]) {
    if (program === "claude-code" || program === "claude") return "claude";
    if (program === "codex") return "codex";
  }
  return null;
}

export default class Handoff extends View {
  init(_props, cx) {
    this.source = sourceForWindow();
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.busy = false;
    this.error = null;
    this.emptyLabel = null;
  }

  prepare() {
    const source = this.source;
    const space = spaces().find(item => item.id === source?.space);
    const terminal = terminals().find(item => item.address === source?.terminal);
    if (!space || terminal?.state !== "live") {
      return { error: "Focus a running Claude Code or Codex session first." };
    }
    if (space.machine) return { error: "This mod runs on local sessions." };
    const provider = providerForTerminal(terminal);
    if (!provider) {
      return { error: "The selected pane is not running Claude Code or Codex." };
    }
    let label = terminal.labels?.[sessionLabel];
    let session;
    try { session = JSON.parse(label ?? "null"); } catch { session = null; }
    const pid = terminal.foreground?.pid ?? terminal.pid;
    if (session?.provider !== provider || session?.pid !== pid) {
      const lookupPid = provider === "claude" ? pid : terminal.pid;
      if (!Number.isInteger(lookupPid) || lookupPid < 1) {
        return { error: "Herdr could not identify the running process. Resume the session and try again." };
      }
      label = JSON.stringify({ provider, lookup_pid: lookupPid });
    }
    const folder = terminal.foreground?.cwd ?? terminal.cwd ?? source.cwd;
    if (!folder) return { error: "Herdr could not determine this session’s working directory." };
    return { label, folder, provider, destination: provider === "claude" ? "codex" : "claude" };
  }

  submit(cx) {
    if (this.busy) return;
    const input = this.prepare();
    if (input.error) return;
    const { destination, label, folder } = input;
    const startFresh = label === this.emptyLabel;
    this.error = null;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let task = "";
        if (!startFresh) {
          const path = `${appHome()}/mods/claude-codex-handoff/handoff.py`;
          const result = await exec("python3", [path, "read", label], { cwd: folder, timeout: 5000 });
          if (result.code === noHistory) {
            this.emptyLabel = label;
            this.busy = false;
            cx.notify();
            return;
          }
          if (result.code !== 0 || !result.stdout.trim()) {
            throw new Error(result.stderr.trim() || "Could not read the conversation.");
          }
          task = result.stdout;
        }
        const available = await knownAgents({ on: null });
        const target = available.find(agent => agent.key === destination && agent.installed);
        if (!target) throw new Error(`${titles[destination]} is unavailable in Herdr.`);
        if (this.prepare().label !== label) {
          throw new Error("The source session changed. Open the switcher again.");
        }
        // Launch directly so an interactive shell's startup cannot consume the agent command.
        const launch = await hc(["run", "--json", "--bg", "--cwd", folder,
          "--parent", this.source.terminal, "--outlive-parent", "--no-notify",
          "--label", `${launchLabel}=${destination}`,
          "--", ...target.run, ...(task ? [task] : [])]);
        if (launch.code !== 0) throw new Error(launch.stderr.trim() || `Could not start ${titles[destination]}.`);
        const started = JSON.parse(launch.stdout);
        if (!started.address) throw new Error("Herdr Core did not return the new terminal.");
        // Core returns the address before the desktop client sees its terminal event.
        for (let attempts = 0; !terminals().some(item => item.address === started.address && item.state === "live"); attempts++) {
          if (attempts === 30) throw new Error(`Herdr hasn't registered terminal ${started.address} yet.`);
          await new Promise(resolve => cx.timer.after(100, () => resolve()));
        }
        if (focused()?.space !== this.source.space) run("space.select", { id: this.source.space });
        run("terminal.keep", { terminal: started.address, place: "tab" });
        closeOverlay(props().overlay);
      } catch (error) {
        this.error = error.message ?? String(error);
        this.busy = false;
        cx.notify();
      }
    });
  }

  render() {
    const input = this.prepare();
    const t = theme();
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(13).items_center()
      .rounded(8).bg(primary ? t.solid : t.raised).text_color(primary ? t.solid_foreground : t.foreground)
      .text_size(12.5).font_medium().cursor_pointer().hover(style => style.opacity(0.88)).on_click(action)
      .child(text);
    const ready = Boolean(input.destination) && !this.busy;
    const empty = input.label === this.emptyLabel;
    const description = this.error ?? input.error ?? (empty
      ? `${titles[input.provider]} has no saved conversation for this session. Start a fresh tab here, or send a message in ${titles[input.provider]} first.`
      : "Carry recent conversation into a new tab in this folder.");
    return v_flex().id("provider-handoff").track_focus(this.handle).w_full().p(18).gap(12)
      .bg(t.popover).text_color(t.foreground)
      .on_key_down((event, cx) => {
        if (event.key === "enter" && ready) { cx.stop_propagation(); this.submit(cx); }
      })
      .child(div().text_size(16).font_semibold().child(input.destination
        ? `${titles[input.provider]} → ${titles[input.destination]}`
        : "Switch Claude Code ↔ Codex"))
      .child(div().text_size(12.5).text_color(t.muted).child(description))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(11).text_color(t.muted).child(`v${version}`))
        .child(button("handoff-cancel", "Close", false, () => closeOverlay(props().overlay)))
        .when(this.busy, el => el.child(div().text_size(12.5).text_color(t.muted).child("Preparing tab…")))
        .when(ready, el => el.child(button("handoff-continue", empty ? `Start ${titles[input.destination]}` : `Continue in ${titles[input.destination]}`, true,
          (_event, cx) => this.submit(cx)))));
  }
}
