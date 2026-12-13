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
const pairLabel = "herdr.handoff.pair";

function parse(value) {
  try { return JSON.parse(value ?? "null"); } catch { return null; }
}

async function inspect(address) {
  const result = await hc(["get", address, "--json"]);
  if (result.code !== 0) throw new Error("Herdr could not inspect the selected terminal.");
  const info = JSON.parse(result.stdout);
  if (info.state !== "live" || info.address !== address) throw new Error("The terminal is no longer running.");
  return info;
}

function endpoint(info, provider) {
  const pid = info.foreground?.pid ?? info.pid;
  const end = { address: info.address, created: info.created_ms, pid };
  const session = parse(info.labels?.[sessionLabel]);
  if (session?.provider === provider && session.pid === pid) end.session = session.session;
  return end;
}

function matches(info, saved, provider) {
  if (!saved) return false;
  const actual = endpoint(info, provider);
  return actual.address === saved.address && actual.created === saved.created && actual.pid === saved.pid
    && (!actual.session || !saved.session || actual.session === saved.session);
}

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
    this.emptyFork = false;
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
    const session = parse(label);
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
    return { label, folder, provider, pair: parse(terminal.labels?.[pairLabel]), destination: provider === "claude" ? "codex" : "claude" };
  }

  async switchAgent(input, fork, cx) {
    const { destination, provider, label, folder } = input;
    const address = this.source.terminal;
    const source = await inspect(address);
    const pair = fork ? null : parse(source.labels?.[pairLabel]);
    const self = pair?.[provider];
    const peer = pair?.[destination];
    if (pair && (!matches(source, self, provider) || !peer || !/^t[a-z0-9]+$/.test(peer.address))) {
      throw new Error("This tab has changed sessions. Fork to start a separate handoff.");
    }
    const live = peer && terminals().find(t => t.address === peer.address && t.state === "live");
    const receipt = parse(source.labels?.["herdr.handoff.child"]);
    const registered = peer && receipt?.address === peer.address && receipt.created === peer.created
      && receipt.origin === pair.id ? receipt.session : null;
    const resume = !live && (peer?.session || registered);
    const paired = Boolean(live || resume);
    const path = `${appHome()}/mods/claude-codex-handoff/handoff.py`;
    const result = await exec("python3", [path, "snapshot", JSON.stringify({
      session: JSON.parse(label), previous: paired ? self.cursor : null, paired,
    })], { cwd: folder, timeout: 5000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read the conversation.");
    const { task, cursor } = JSON.parse(result.stdout);
    if (cursor && self?.session && cursor.session !== self.session) {
      throw new Error("This conversation changed. Fork to start a separate handoff.");
    }
    let other;
    if (live) {
      other = await inspect(peer.address);
      const reverse = parse(other.labels?.[pairLabel]);
      if (!matches(other, peer, destination) || !matches(source, reverse?.[provider], provider)
          || reverse?.id !== pair.id || providerForTerminal(live) !== destination
          || (other.labels?.["herdr.space"] && other.labels["herdr.space"] !== this.source.space)) {
        throw new Error("The paired tab changed. Fork to start a separate handoff.");
      }
    }
    if (!task && !paired && (this.emptyLabel !== label || this.emptyFork !== fork)) {
      this.emptyFork = fork;
      this.emptyLabel = label;
      this.busy = false;
      cx.notify();
      return;
    }
    const current = endpoint(source, provider);
    current.cursor = cursor ?? self?.cursor;
    current.session = cursor?.session ?? current.session ?? self?.session;
    const next = { id: pair?.id ?? `${address}-${Date.now()}`, [provider]: current };
    const checkSource = () => {
      if (this.prepare().label !== label) throw new Error("The source session changed. Open the switcher again.");
    };
    if (live) {
      checkSource();
      next[destination] = { ...peer, ...endpoint(other, destination) };
      if (task) {
        if (!["idle", "done"].includes(other.status?.state)) {
          throw new Error("The paired agent is busy or needs attention. Finish that turn and retry.");
        }
        // Looking at a completed turn changes Herdr's "done" state to "idle".
        if (other.status.state === "done") run("pane.focus", { terminal: peer.address });
        const sent = await hc(["send", "--json", "--if", "idle", peer.address, task]);
        if (sent.code !== 0) throw new Error(parse(sent.stderr)?.error?.message || "Could not deliver context. Retry when the paired agent is idle.");
      }
    } else {
      const target = (await knownAgents({ on: null })).find(agent => agent.key === destination && agent.installed);
      if (!target) throw new Error(`${titles[destination]} is unavailable in Herdr.`);
      checkSource();
      const args = [...target.run];
      if (resume) {
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(resume) || resume.startsWith("-")) throw new Error("Invalid saved session ID.");
        args.push(destination === "claude" ? "--resume" : "resume", resume);
      }
      if (task) args.push(task);
      const launch = await hc(["run", "--json", "--bg", "--cwd", folder,
        "--parent", address, "--outlive-parent", "--no-notify",
        "--label", `${launchLabel}=${destination}`,
        ...(fork ? [] : ["--label", `herdr.handoff.origin=${next.id}`]), "--", ...args]);
      if (launch.code !== 0) throw new Error(launch.stderr.trim() || `Could not start ${titles[destination]}.`);
      const started = JSON.parse(launch.stdout);
      if (!started.address) throw new Error("Herdr Core did not return the new terminal.");
      for (let attempts = 0; !terminals().some(item => item.address === started.address && item.state === "live"); attempts++) {
        if (attempts === 30) throw new Error(`Herdr hasn't registered terminal ${started.address} yet.`);
        await new Promise(resolve => cx.timer.after(100, () => resolve()));
      }
      next[destination] = { ...(resume ? { ...peer, session: resume } : {}), ...endpoint(await inspect(started.address), destination) };
    }
    const targetAddress = next[destination].address;
    if (focused()?.space !== this.source.space) run("space.select", { id: this.source.space });
    if (panes().some(pane => pane.terminal === targetAddress)) run("pane.focus", { terminal: targetAddress });
    else run("terminal.keep", { terminal: targetAddress, place: "tab" });
    if (!fork) {
      const marker = `${pairLabel}=${JSON.stringify(next)}`;
      for (const terminal of [address, targetAddress]) {
        const saved = await hc(["label", terminal, marker]);
        if (saved.code !== 0) throw new Error("Switched tabs, but Herdr could not save the pair.");
      }
    }
    closeOverlay(props().overlay);
  }

  submit(cx, fork = false) {
    if (this.busy) return;
    const input = this.prepare();
    if (input.error) return;
    this.error = null;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.switchAgent(input, fork, cx);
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
      : input.pair
        ? "Switch sends new messages to your paired session. Fork opens an independent tab."
        : "Switch creates a paired tab. Fork opens an independent tab with the same context.");
    return v_flex().id("provider-handoff").track_focus(this.handle).w_full().p(18).gap(12)
      .bg(t.popover).text_color(t.foreground)
      .on_key_down((event, cx) => {
        if (event.key === "enter" && ready) { cx.stop_propagation(); this.submit(cx, empty && this.emptyFork); }
      })
      .child(div().text_size(16).font_semibold().child(input.destination
        ? `${titles[input.provider]} → ${titles[input.destination]}`
        : "Switch Claude Code ↔ Codex"))
      .child(div().text_size(12.5).text_color(t.muted).child(description))
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().text_size(11).text_color(t.muted).child(`v${version}`))
        .child(button("handoff-cancel", "Close", false, () => closeOverlay(props().overlay)))
        .when(this.busy, el => el.child(div().text_size(12.5).text_color(t.muted).child("Preparing tab…")))
        .when(ready && !empty, el => el.child(button("handoff-fork", "Fork", false, (_event, cx) => this.submit(cx, true))))
        .when(ready, el => el.child(button("handoff-continue", empty ? (this.emptyFork ? "Fork fresh" : "Start fresh") : "Switch", true,
          (_event, cx) => this.submit(cx, empty && this.emptyFork)))));
  }
}
