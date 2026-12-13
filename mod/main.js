import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  appHome, closeOverlay, exec, focused, hc, knownAgents, panes,
  props, run, shared, setShared, spaces, terminals, theme,
} from "herdr";

const version = "__MOD_VERSION__";
const titles = { claude: "Claude Code", codex: "Codex" };
const configured = { title: "Use configured defaults", args: [] };
const permissions = {
  claude: [
    configured,
    { title: "Manual approvals", args: ["--permission-mode", "manual"] },
    { title: "Plan only", args: ["--permission-mode", "plan"] },
    { title: "Accept edits", args: ["--permission-mode", "acceptEdits"] },
    { title: "Auto mode", args: ["--permission-mode", "auto"] },
    { title: "Skip permissions", args: ["--dangerously-skip-permissions"],
      warning: "Claude Code can edit files and run commands without permission checks." },
  ],
  codex: [
    configured,
    { title: "Read-only", args: ["--sandbox", "read-only", "--ask-for-approval", "on-request"] },
    { title: "Workspace write", args: ["--sandbox", "workspace-write", "--ask-for-approval", "on-request"] },
    { title: "Workspace write · Auto review", args: ["--approve-for-me"] },
    { title: "YOLO · Full access", args: ["--yolo"],
      warning: "Codex can run commands without sandboxing or approval prompts." },
  ],
};
const sessionLabel = "herdr.handoff.session";
const launchLabel = "herdr.handoff.launch";
const pairLabel = "herdr.handoff.pair";

const hideTitleKey = "herdr.handoff.hideTitle";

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

function destinationState(source, pair, destination) {
  const peer = pair?.[destination];
  const live = peer && terminals().find(t => t.address === peer.address && t.state === "live");
  const receipt = parse(source.labels?.["herdr.handoff.child"]);
  const registered = peer && receipt?.address === peer.address && receipt.created === peer.created
    && receipt.origin === pair.id ? receipt.session : null;
  const session = peer?.session || registered;
  const status = live?.status?.state ?? live?.status;
  const reason = { working: "Busy", blocked: "Needs input", error: "Needs attention" }[status];
  const action = live ? "Return to" : session ? "Resume" : "Pair with";
  return { peer, live, session, reason, title: `${action} ${titles[destination]}` };
}

function showTab(address) {
  const pane = panes().find(item => item.terminal === address);
  if (pane) run("pane.focus", pane.pane ? { pane: pane.pane } : { terminal: address });
  else run("terminal.keep", { terminal: address, place: "tab" });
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
  const pane = tabPanes.find(item => item.pane === current?.pane)
    ?? tabPanes.find(item => item.focused)
    ?? (tabPanes.length === 1 ? tabPanes[0] : null);
  return pane ? { space: space.id, tab: tab.id, pane: pane.pane, terminal: pane.terminal, cwd: pane.cwd } : null;
}

function providerForTerminal(terminal) {
  const pane = panes().find(item => item.terminal === terminal.address);
  for (const program of [terminal.report?.app, terminal.program?.key, pane?.app, pane?.program?.key]) {
    if (program === "claude-code" || program === "claude") return "claude";
    if (program === "codex") return "codex";
  }
  return null;
}

// Follow Herdr's tab title rules before falling back to an agent label.
function sessionName(tab, pane, terminal, provider) {
  const program = pane?.program?.name ?? titles[provider];
  const usable = value => value && value !== terminal.address && !/^t\d+$/.test(value)
    && ![program, titles[provider], provider].some(name => name.toLowerCase() === value.toLowerCase());
  if (tab?.named && usable(tab.name)) return tab.name;
  if (usable(pane?.name)) return pane.name;
  const live = (pane?.title ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}~/]+/u, "").replace(/^\[ [!.] \] /, "").trim();
  if (usable(live) && !/^[~/]|^[A-Za-z]:[\\/]|@/.test(live)) return live;
  return usable(terminal.name) ? terminal.name : null;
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
    this.action = "switch";
    this.pending = null;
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
      label = JSON.stringify({ provider, lookup_pid: lookupPid, terminal: terminal.address });
    }
    const folder = terminal.foreground?.cwd ?? terminal.cwd ?? source.cwd;
    if (!folder) return { error: "Herdr could not determine this session’s working directory." };
    const pane = panes().find(item => item.terminal === terminal.address);
    const focus = focused();
    if ((source.pane && (source.pane !== pane?.pane || source.tab !== pane?.tab))
        || (focus?.space && focus.space !== source.space)
        || (focus?.tab && source.tab && focus.tab !== source.tab)
        || (focus?.terminal && focus.terminal !== source.terminal)) {
      return { error: "The active pane changed. Reopen the switcher in the intended tab." };
    }
    const tab = space.tabs.find(item => item.id === (pane?.tab ?? source.tab));
    const name = sessionName(tab, pane, terminal, provider);
    const pair = parse(terminal.labels?.[pairLabel]);
    const destination = provider === "claude" ? "codex" : "claude";
    const target = destinationState(terminal, pair, destination);
    return { label, folder, provider, name, pair, destination, target };
  }

  async validatePeer(source, pair, provider, destination, target) {
    const { live, peer } = target;
    if (!live) throw new Error("The paired tab closed. Reopen the switcher to resume it.");
    const other = await inspect(peer.address);
    const reverse = parse(other.labels?.[pairLabel]);
    if (!matches(other, peer, destination) || !matches(source, reverse?.[provider], provider)
        || reverse?.id !== pair.id || providerForTerminal(live) !== destination
        || (other.labels?.["herdr.space"] && other.labels["herdr.space"] !== this.source.space)) {
      throw new Error("The paired tab changed. Fork to start a separate handoff.");
    }
    return other;
  }

  async switchAgent(input, fork, cx, modeArgs = null, visit = false) {
    const { destination, provider, label, folder } = input;
    const address = this.source.terminal;
    const source = await inspect(address);
    const pair = fork ? null : parse(source.labels?.[pairLabel]);
    const self = pair?.[provider];
    const peer = pair?.[destination];
    if (pair && (!matches(source, self, provider) || !peer || !/^t[a-z0-9]+$/.test(peer.address))) {
      throw new Error("This tab has changed sessions. Fork to start a separate handoff.");
    }
    const targetState = destinationState(source, pair, destination);
    const { live, session } = targetState;
    if (!fork && (pair?.id !== input.pair?.id || peer?.address !== input.target.peer?.address
        || Boolean(live) !== Boolean(input.target.live))) {
      throw new Error("The pairing changed. Open the switcher again.");
    }
    const checkSource = () => {
      const now = this.prepare();
      if (now.label !== label || now.folder !== folder || (!fork && now.pair?.id !== pair?.id)) {
        throw new Error("The source session changed. Open the switcher again.");
      }
    };
    if (visit) {
      await this.validatePeer(source, pair, provider, destination, targetState);
      checkSource();
      showTab(peer.address);
      closeOverlay(props().overlay);
      return;
    }
    if (targetState.reason) throw new Error("The paired agent is busy or needs attention. Visit without sending or wait for it to finish.");
    const resume = !live && session;
    const paired = Boolean(live || resume);
    const path = `${appHome()}/mods/claude-codex-handoff/handoff.py`;
    const result = await exec("python3", [path, "snapshot", JSON.stringify({
      session: JSON.parse(label), previous: paired ? self.cursor : null, paired,
      claude_target: live && destination === "claude" ? { pid: peer.pid, session } : null,
    })], { cwd: folder, timeout: 10000 });
    if (result.code !== 0) throw new Error(result.stderr.trim() || "Could not read the conversation.");
    const { task, cursor } = JSON.parse(result.stdout);
    if (input.expectedSession && cursor?.session !== input.expectedSession) {
      throw new Error("The conversation changed while choosing permissions. Open the switcher again.");
    }
    if (cursor && self?.session && cursor.session !== self.session) {
      throw new Error("This conversation changed. Fork to start a separate handoff.");
    }
    const other = live ? await this.validatePeer(source, pair, provider, destination, targetState) : null;
    checkSource();
    if (!task && !paired && (this.emptyLabel !== label || this.emptyFork !== fork)) {
      this.emptyFork = fork;
      this.emptyLabel = label;
      this.busy = false;
      cx.notify();
      return;
    }
    if (!live && modeArgs === null) {
      this.pending = { destination, fork, label, folder, session: cursor?.session, pairId: pair?.id };
      this.modeIndex = 0;
      this.busy = false;
      cx.notify();
      return;
    }
    if (live && modeArgs !== null) throw new Error("The paired tab is running again. Switch to it to keep its permissions.");
    const current = endpoint(source, provider);
    current.cursor = cursor ?? self?.cursor;
    current.session = cursor?.session ?? current.session ?? self?.session;
    const next = { id: pair?.id ?? `${address}-${Date.now()}`, [provider]: current };
    if (live) {
      next[destination] = { ...peer, ...endpoint(other, destination) };
      if (task) {
        if (!["idle", "done"].includes(other.status?.state)) {
          throw new Error("The paired agent is busy or needs attention. Finish that turn and retry.");
        }
        // Looking at a completed turn changes Herdr's "done" state to "idle".
        if (other.status.state === "done") run("pane.focus", { terminal: peer.address });
        const sent = await hc(["send", "--json", "--if", "idle", peer.address, task]);
        if (sent.code !== 0) throw new Error(`Could not deliver context. Retry when ${titles[destination]} is idle.`);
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
      args.push(...modeArgs);
      if (task) args.push(task);
      const launch = await hc(["run", "--json", "--bg", "--cwd", folder,
        ...(fork ? ["--no-parent"] : ["--parent", address, "--outlive-parent"]), "--no-notify",
        "--label", `${launchLabel}=${destination}`,
        ...(fork ? [] : ["--label", `herdr.handoff.origin=${next.id}`]), "--", ...args]);
      if (launch.code !== 0) throw new Error(`Could not start ${titles[destination]}.`);
      const started = JSON.parse(launch.stdout);
      if (!started.address) throw new Error("Herdr Core did not return the new terminal.");
      for (let attempts = 0; !terminals().some(item => item.address === started.address && item.state === "live"); attempts++) {
        if (attempts === 30) throw new Error(`Herdr is still opening the ${titles[destination]} tab.`);
        await new Promise(resolve => cx.timer.after(100, () => resolve()));
      }
      next[destination] = { ...(resume ? { ...peer, session: resume } : {}), ...endpoint(await inspect(started.address), destination) };
    }
    const targetAddress = next[destination].address;
    if (focused()?.space !== this.source.space) run("space.select", { id: this.source.space });
    showTab(targetAddress);
    if (!fork) {
      const marker = `${pairLabel}=${JSON.stringify(next)}`;
      for (const terminal of [address, targetAddress]) {
        const saved = await hc(["label", terminal, marker]);
        if (saved.code !== 0) throw new Error("Switched tabs, but Herdr could not save the pair.");
      }
    }
    // terminal.keep attaches the new tab asynchronously. Never rename a reused tab.
    if (!live) {
      for (let attempt = 0; attempt < 30; attempt++) {
        const pane = panes().find(item => item.terminal === targetAddress);
        const tab = spaces().find(item => item.id === this.source.space)?.tabs.find(item => item.id === pane?.tab);
        if (tab) {
          if (!tab.named || tab.name === targetAddress || tab.name === titles[destination]) {
            run("tab.rename", { id: tab.id, name: input.name || titles[destination] });
          }
          break;
        }
        await new Promise(resolve => cx.timer.after(100, () => resolve()));
      }
    }
    closeOverlay(props().overlay);
  }

  submit(cx, action, modeArgs = null, expectedSession = null) {
    if (this.busy) return;
    const input = this.prepare();
    if (input.error) return;
    this.error = null;
    this.busy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await this.switchAgent({ ...input, expectedSession }, action === "fork", cx, modeArgs, action === "visit");
      } catch (error) {
        this.error = error.message ?? String(error);
        this.busy = false;
        cx.notify();
      }
    });
  }

  permissionMenu() {
    const { destination, fork, label, folder, session, pairId } = this.pending;
    const options = permissions[destination];
    const danger = this.pending.danger;
    const modes = danger ? [{ title: "Go back" }, { title: "Confirm " + danger.title }] : options;
    const t = theme();
    const back = cx => {
      if (danger) {
        this.pending.danger = null;
        this.modeIndex = 0;
      } else this.pending = null;
      cx.notify();
    };
    const choose = (index, cx) => {
      if (danger && index === 0) return back(cx);
      if (!danger && modes[index].warning) {
        this.pending.danger = modes[index];
        this.modeIndex = 0;
        cx.notify();
        return;
      }
      const input = this.prepare();
      this.pending = null;
      if (input.label !== label || input.destination !== destination || input.folder !== folder || (!fork && input.pair?.id !== pairId)) {
        this.error = "The source changed. Choose the action again.";
        cx.notify();
        return;
      }
      this.submit(cx, fork ? "fork" : "switch", (danger || modes[index]).args, session);
    };
    return v_flex().id("handoff-permissions").track_focus(this.handle).w_full().p(5)
      .bg(t.popover).text_color(t.foreground).text_size(12.8)
      .on_key_down((event, cx) => {
        if (event.key === "escape" || event.key === "left") back(cx);
        else if (event.key === "enter") choose(this.modeIndex, cx);
        else if (event.key === "up" || event.key === "down") {
          this.modeIndex = (this.modeIndex + (event.key === "up" ? -1 : 1) + modes.length) % modes.length;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(h_flex().id("permission-back").px(8).h(29).gap(6).items_center().rounded(7)
        .cursor_pointer().hover(style => style.bg(t.hover)).text_color(t.muted)
        .on_click((_, cx) => back(cx))
        .child(svg("mods/workspace-chrome/chevron-left.svg").size(13))
        .child(div().flex_1().child(`${titles[destination]} permissions`))
        .child(div().text_size(11).child("Esc")))
      .child(div().h(1).mx(7).my(4).bg(t.border))
      .when(Boolean(danger), el => el.child(div().px(9).py(7).text_color(t.foreground).child(danger.warning)))
      .children(modes.map((mode, i) => h_flex().id(`permission-${i}`).px(9).h(31).rounded(7)
        .items_center().cursor_pointer().bg(i === this.modeIndex ? t.selected : t.popover)
        .hover(style => style.bg(t.hover)).on_click((_, cx) => choose(i, cx))
        .child(div().flex_1().child(mode.title))
        .child(div().text_size(11).text_color(t.dim).child(i === this.modeIndex ? "Enter" : ""))));
  }

  render() {
    if (this.pending) return this.permissionMenu();
    const input = this.prepare();
    const t = theme();
    const empty = input.label === this.emptyLabel;
    const ready = Boolean(input.destination) && !this.busy;
    const hidden = shared(hideTitleKey) === true;
    const toggleTitle = cx => { setShared(hideTitleKey, !hidden); cx.notify(); };
    const close = () => closeOverlay(props().overlay);
    const choices = empty ? [this.emptyFork ? "fork" : "switch"] : ["switch", "fork"];
    if (!empty && input.target?.live) choices.push("visit");
    const selected = empty ? choices[0] : this.action ?? "switch";
    const activate = (cx, action) => {
      if (action === "visit" && !input.target.live) {
        this.action = "switch";
        this.error = "The paired tab closed. Choose an action again.";
        cx.notify();
        return;
      }
      this.submit(cx, action);
    };
    const row = (action, title, hint) => h_flex()
      .id(`handoff-${action}`).px(8).h(31).gap(9).rounded(7)
      .items_center().cursor_pointer().bg(selected === action ? t.selected : t.popover)
      .hover(style => style.bg(t.hover)).on_click((_, cx) => activate(cx, action))
      .child(action === "switch" && input.destination === "codex"
        ? image("icons/codex.svg").size(14).flex_none()
        : svg(action === "fork" ? "mods/workspace-chrome/branch.svg" : action === "visit"
          ? "mods/workspace-chrome/chevron-right.svg" : "icons/claude.svg").size(14).flex_none().text_color(t.muted))
      .child(div().flex_1().truncate().child(title))
      .child(div().text_size(11).text_color(t.dim).child(hint || (selected === action ? "Enter" : "")));
    return v_flex().id("provider-handoff").track_focus(this.handle).w_full().p(5)
      .bg(t.popover).text_color(t.foreground).text_size(12.8)
      .on_key_down((event, cx) => {
        if (event.key === "escape") close();
        else if (event.key === "enter" && ready) activate(cx, selected);
        else if (event.key === "h") toggleTitle(cx);
        else if (ready && !empty && ["up", "down"].includes(event.key)) {
          this.action = choices[(choices.indexOf(selected) + (event.key === "up" ? -1 : 1) + choices.length) % choices.length];
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .when(Boolean(this.error || input.error), el => el.child(div().px(9).py(7).text_color(t.muted)
        .child(hidden && this.error ? "Handoff stopped. Press H to see details." : this.error || input.error)))
      .when(this.busy, el => el.child(div().px(9).py(7).text_color(t.muted).child("Preparing tab…")))
      .when(ready && empty, el => el
        .child(div().px(8).py(6).text_color(t.muted).child("No saved messages to transfer."))
        .child(row(selected, selected === "fork" ? "Fork without history" : "Start a fresh pair")))
      .when(ready && !empty, el => el
        .child(row("switch", input.target.title, input.target.reason))
        .child(row("fork", "Fork into a separate tab"))
        .when(Boolean(input.target.live), menu => menu.child(row("visit", "Visit without sending"))))
      .child(div().h(1).mx(7).my(4).bg(t.border))
      .child(h_flex().px(8).h(23).items_center().gap(8).text_color(t.dim).text_size(11)
        .child(div().id("toggle-title").flex_1().truncate().cursor_pointer()
          .on_click((_, cx) => toggleTitle(cx)).child(hidden ? "Title hidden" : input.name || "Switch agent"))
        .child(div().child(`v${version}`))
        .child(div().id("handoff-close").cursor_pointer().hover(style => style.text_color(t.foreground))
          .on_click(close).child("Esc")));
  }
}
