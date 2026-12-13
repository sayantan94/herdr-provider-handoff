// Exercise the real switcher and transcript reader without launching paid agents.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");

test("pair, return, retry, fork and resume", async t => {
  const folder = fs.mkdtempSync(join(tmpdir(), "herdr-test-"));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const pair = "herdr.handoff.pair";
  const session = "herdr.handoff.session";
  const tabs = new Map();
  const launches = [], sends = [], actions = [];
  let rejectSend = false;
  function add(provider, id, task) {
    const pid = tabs.size + 1;
    const address = "t" + pid;
    const path = join(folder, (provider === "codex" ? "rollout-now-" : "") + id + ".jsonl");
    const tab = { address, pid, created_ms: pid, cwd: folder, state: "live", status: { state: "idle" },
      program: { key: provider }, labels: { [session]: JSON.stringify({provider, pid, path, session: id}) } };
    tabs.set(address, tab);
    if (task) append(tab, task);
    return tab;
  }
  function append(tab, text) {
    const { provider, path } = JSON.parse(tab.labels[session]);
    const entry = provider === "claude" ? { type: "user", message: { content: text } }
      : { type: "event_msg", payload: { type: "user_message", message: text } };
    fs.appendFileSync(path, JSON.stringify(entry) + "\n");
  }
  let onKey, reads = 0, focus = { space:"space" };
  const settings = new Map();
  function element() {
    return new Proxy({}, {get: (target, key) => function(value) {
      if (key === "on_key_down") onKey = value;
      return this;
    }});
  }
  const api = {
    shared: key => settings.get(key), setShared: (key, val) => settings.set(key, val),
    theme: () => ({}), image:element, div:element, svg:element, h_flex:element, v_flex:element,
    View: class {}, spaces: () => [{id: "space", name:"Workspace", tabs: [...tabs.keys()].map(id => ({
      id, named:true, name:id === "t1" ? "Review design" : id,
    }))}], terminals: () => [...tabs.values()],
    panes: () => [...tabs.keys()].map(terminal => ({ terminal, tab:terminal })),
    focused: () => focus, knownAgents: () => ["codex","claude"].map(key => ({key, installed:true, run:[key]})),
    appHome: () => folder, props: () => ({}), closeOverlay() {}, run: (...args) => actions.push(args),
    exec: (cmd, [, ...args]) => {
      reads++;
      const result = spawnSync(cmd, ["mod/handoff.py", ...args], {encoding:"utf8"});
      return {code: result.status, stdout: result.stdout, stderr: result.stderr};
    },
    hc: ([cmd, ...args]) => {
      let result;
      if (cmd === "get") result = tabs.get(args[0]);
      else if (cmd === "run") {
        const argv = args.slice(args.indexOf("--") + 1);
        launches.push(argv);
        result = add(argv[0], ["resume","--resume"].includes(argv[1]) ? argv[2] : "new" + tabs.size, argv.at(-1).startsWith("Continue") ? argv.at(-1) : "");
      } else if (cmd === "send") {
        assert.deepEqual(args.slice(0,3), ["--json","--if","idle"]);
        if (rejectSend) return { code:10, stderr:"" };
        sends.push(args[4]);
        append(tabs.get(args[3]), args[4]);
      } else if (cmd === "label") {
        tabs.get(args[0]).labels[pair] = args[1].slice(pair.length + 1);
      } else assert.fail(cmd);
      return {code:0, stdout: JSON.stringify(result)};
    },
  };
  const source = fs.readFileSync("mod/main.js","utf8").replace(/^[\s\S]*?const version/, "const version")
    .replace("export default class", "return class");
  const Switcher = Function(...Object.keys(api), source)(...Object.values(api));
  async function swap(tab, fork = false, mode = null) {
    const view = new Switcher();
    view.source = {terminal:tab.address, space:"space"};
    const before = launches.length;
    let submitted;
    const cx = {notify() {}, stop_propagation() {}, spawn(fn) { submitted = fn(cx); }};
    await view.switchAgent(view.prepare(), fork, cx);
    assert.equal(launches.length, before);
    assert.equal(Boolean(view.pending), mode !== null);
    if (view.pending) {
      assert.equal(view.modeIndex, 0);
      assert.equal(view.pending.fork, fork);
      view.render();
      onKey({key:"escape"}, cx);
      assert.equal(view.pending, null);
      assert.equal(launches.length, before);
      await view.switchAgent(view.prepare(), fork, cx);
      view.render();
      for (let i = 0; i < mode; i++) onKey({key:"down"}, cx);
      onKey({key:"enter"}, cx);
      if (view.pending?.danger) {
        assert.equal(launches.length, before);
        assert.equal(view.modeIndex, 0);
        view.render();
        onKey({key:"enter"}, cx);
        assert.equal(launches.length, before);
        assert.equal(view.pending.danger, null);
        view.render();
        for (let i = 0; i < mode; i++) onKey({key:"down"}, cx);
        onKey({key:"enter"}, cx);
        view.render();
        onKey({key:"down"}, cx);
        onKey({key:"enter"}, cx);
      }
      await submitted;
      assert.ok(!view.error, view.error);
      assert.equal(launches.length, before + 1);
    }
  }
  const a = add("claude","first","Initial request");
  const menu = new Switcher();
  menu.source = { terminal:a.address, space:"space", tab:a.address };
  assert.equal(menu.prepare().target.title,"Pair with Codex");
  const keyCx = {notify(){}, stop_propagation(){}};
  menu.render();
  onKey({key:"h"},keyCx);
  assert.equal(settings.get("herdr.handoff.hideTitle"), true);
  menu.render();
  onKey({key:"h"},keyCx);
  assert.equal(settings.get("herdr.handoff.hideTitle"), false);
  await swap(a, false, 1);
  assert.deepEqual(launches[0].slice(1,-1), ["--sandbox","read-only","--ask-for-approval","on-request"]);
  assert.deepEqual(actions.at(-1), ["tab.rename", {id:"t2", name:"Review design"}]);
  const b = tabs.get("t2");
  assert.equal(menu.prepare().target.title,"Return to Codex");
  focus = { space:"space", tab:a.address, terminal:b.address };
  assert.match(menu.prepare().error, /active pane changed/);
  focus = { space:"space" };
  append(b,"Codex work");
  await swap(b);
  assert.equal(launches.length,1);
  assert.deepEqual(actions.at(-1), ["pane.focus",{terminal:a.address}]);
  assert.match(sends[0],/Codex work/);
  assert.doesNotMatch(sends[0],/Initial request/);
  await swap(a);
  assert.equal(sends.length,1);
  append(a,"More work");
  const saved = a.labels[pair];
  b.pid++;
  await assert.rejects(swap(a), /paired tab changed/);
  b.pid--;
  b.status.state = "working";
  const priorReads = reads;
  assert.equal(menu.prepare().target.reason,"Busy");
  await assert.rejects(swap(a),/busy/);
  b.status.state = "blocked";
  assert.equal(menu.prepare().target.reason,"Needs input");
  menu.render();
  let visit;
  const visitCx = {...keyCx, spawn(fn){ visit = fn(visitCx); }};
  onKey({key:"up"},visitCx);
  menu.render();
  onKey({key:"enter"},visitCx);
  await visit;
  assert.equal(menu.error,null);
  assert.equal(reads,priorReads);
  assert.equal(sends.length,1);
  assert.equal(a.labels[pair],saved);
  assert.deepEqual(actions.at(-1), ["pane.focus",{terminal:b.address}]);
  b.status.state = "idle";
  rejectSend = true;
  await assert.rejects(swap(a),/deliver/);
  assert.equal(a.labels[pair],saved);
  rejectSend = false;
  await swap(a);
  assert.match(sends[1],/More work/);
  assert.doesNotMatch(sends[1],/Initial request|Codex work/);
  const beforeFork = b.labels[pair];
  const panes = api.panes;
  const withTitle = Function(...Object.keys(api), source)(...Object.values({
    ...api, panes: () => panes().map(p => ({...p, title:"✳ Improve billing page"})),
  }));
  const titled = new withTitle();
  titled.source = {terminal:b.address, space:"space"};
  assert.equal(titled.prepare().name,"Improve billing page");
  await swap(b,true,2);
  assert.deepEqual(launches[1].slice(1,-1), ["--permission-mode","plan"]);
  assert.deepEqual(actions.at(-1), ["tab.rename", {id:"t3", name:"Claude Code"}]);
  assert.equal(b.labels[pair],beforeFork);
  assert.equal(tabs.get("t3").labels[pair],undefined);
  assert.match(launches[1].at(-1), /Initial request/);
  a.state = "finished";
  assert.equal(titled.prepare().target.title,"Resume Claude Code");
  await assert.rejects(titled.switchAgent(titled.prepare(),false,{},null,true), /closed/);
  await swap(b,false,0);
  assert.deepEqual(launches[2],["claude","--resume","first"]);
  b.state = "finished";
  await swap(tabs.get("t4"),false,3);
  assert.deepEqual(launches[3],["codex","resume","new1","--approve-for-me"]);
  await swap(tabs.get("t4"),true,4);
  assert.equal(launches[4][1], "--yolo");
  await swap(tabs.get("t5"),true,5);
  assert.equal(launches[5][1], "--dangerously-skip-permissions");
});
