const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const sidebar = path.join(__dirname, "../config/herdr2/herdr-app/mods/my-sheet-side");
const source = ["tab-labels.js", "menus.js", "agents.js", "main.js"].map(file =>
  fs.readFileSync(path.join(sidebar, file), "utf8")
    .replace(/^import .*;$/gm, "").replaceAll("export default ", "").replaceAll("export ", "")
).join("\n");

function element() {
  const children = [];
  const node = new Proxy({
    id(value) { this.key = value; return this; },
    tooltip(value) { this.hint = value; return this; },
    child(value) { children.push(value); return this; },
    children(values) { children.push(...values); return this; },
    when(condition, render) { return condition ? render(this) : this; },
    on_click(action) { this.click = action; return this; },
    on_mouse_down(button, action) { this[button + "Down"] = action; return this; },
    on_mouse_move(action) { this.move = action; return this; },
    on_mouse_up(button, action) { this[button + "Up"] = action; return this; },
    on_hover(action) { this.hovered = action; return this; },
    on_window_mouse_move(action) { this.windowMove = action; return this; },
    on_key_down(action) { this.keyDown = action; return this; },
    text() { return children.map(child => typeof child === "string" ? child : child.text()).filter(Boolean).join(" "); },
    find(key) {
      if (this.key === key) return this;
      for (const child of children) {
        if (typeof child === "string") continue;
        const match = child.find(key);
        if (match) return match;
      }
    },
  }, { get: (target, prop) => target[prop] ?? (() => node) });
  return node;
}

function fixture(readBoard, settings = new Map()) {
  const calls = [];
  const overlays = [];
  const pending = [];
  const context = { spawn: action => pending.push(action(context)), notify() {}, stop_propagation() {},
    open_url: url => calls.push(["open", url]),
    focus_handle: () => ({ focus() {} }) };
  let revision = 0;
  const spaces = [];
  const agents = [];
  const terminals = [];
  const panes = [];
  let order;
  let sort = "project";
  const { SheetSide, SidebarMenu } = vm.runInNewContext(`${source}\n({ SheetSide, SidebarMenu })`, {
    View: class {}, div: element, svg: element, icon: element, image: element, h_flex: element, v_flex: element,
    localStorage: { getItem: () => null }, layoutOptions: () => ({}),
    shared: key => key === "agents.sort" ? sort : key === "roadboard.changed" ? revision : settings.get(key),
    setShared: (key, value) => settings.set(key, structuredClone(value)),
    checking: () => true, props: () => ({ part: "agents", overlay: "menu" }), toggleSidebar() {},
    focused: () => null,
    home: () => "/home/test", exec: readBoard, DEFAULT_COLOR: "blue", ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    openOverlay: spec => overlays.push(spec), closeOverlay: id => calls.push(["close", id]),
    spaces: () => spaces, panes: () => panes, terminals: () => terminals, agents: () => [...agents],
    setAgentOrder: addresses => { order = Array.from(addresses); },
    run: (name, args) => calls.push([name, { ...args }]),
  });
  const view = new SheetSide();
  view.init({}, {});
  function addTab(prefix, name) {
    const tab = { id: `${prefix}tab`, named: true, name };
    const space = { id: `${prefix}space`, name: "Demo", tabs: [tab] };
    spaces.push(space);
    return (id, key, status = null) => {
      const address = `${prefix}t${id}`;
      const program = { key, name: key === "codex" ? "Codex" : key, agent: !!status };
      const pane = { pane: `${prefix}p${id}`, tab: tab.id, terminal: address, program, status, title: "" };
      const term = { address, state: "live", cwd: "/home/test/.herdr-projects/demo" };
      const agent = { address, tab: tab.id, pane: pane.pane, space_name: space.name, program, status };
      terminals.push(term);
      panes.push(pane);
      if (status) agents.push(agent);
      return { pane, term, agent };
    };
  }
  return {
    addTab, calls, agents, panes, context, overlays, order: () => order,
    drag(from, to) {
      const list = this.render();
      list.find("agent-section-" + from).leftDown({}, context);
      const target = list.find("agent-section-" + to);
      target.move({ pressed_button: "left" }, context);
      this.render().find("agent-section-" + to).leftUp({}, context);
    },
    menu: () => new SidebarMenu(overlays.at(-1).props, context).render({}),
    async refresh(changed = true) {
      if (changed) revision++;
      view.agents.refreshBoard(context);
      while (pending.length) await pending.shift();
    },
    render(mode = "project", narrow = false) {
      sort = mode;
      return view.agentList({}, narrow, false, narrow ? 76 : 300, false);
    },
  };
}

test("project drag persists across machines and keeps keyboard, tabs and split panes in display order", () => {
  const settings = new Map();
  function start() {
    const ui = fixture(null, settings);
    const local = ui.addTab("", "Local");
    local(2, "claude", "working");
    local(1, "codex", "idle");
    ui.addTab("other-", "Other")(3, "claude", "idle");
    ui.addTab("remote/", "Remote")(1, "codex", "idle");
    ui.addTab("manual-", "Shell")(4, "codex", "idle").term.cwd = "/tmp";
    return ui;
  }
  const ui = start();
  const initial = ["t2", "t1", "other-t3", "remote/t1", "manual-t4"];
  const moved = ["remote/t1", "t2", "t1", "other-t3", "manual-t4"];
  ui.render();
  assert.deepEqual(ui.order(), initial);
  ui.drag("proj-remote-remote/demo", "proj-local-demo");
  assert.match(ui.render().text(), /Remote .*Local .*Other .*Sessions/);
  assert.deepEqual(ui.order(), moved);
  assert.deepEqual(ui.calls, []);
  const reopened = start();
  reopened.render("project", true);
  assert.deepEqual(reopened.order(), moved);
  reopened.render("priority");
  assert.equal(reopened.order()[0], "t2");
  const list = reopened.render();
  assert.deepEqual(reopened.order(), moved);
  list.find("agent-section-proj-local-demo").rightDown({}, reopened.context);
  const menu = reopened.menu();
  assert.match(menu.text(), /Reset project order/);
  menu.keyDown({ key: "enter" }, reopened.context);
  reopened.render();
  assert.deepEqual(reopened.order(), initial);
  assert.deepEqual(reopened.calls, [["close", "menu"]]);
});

test("offline projects keep their slots while visible projects move and new projects append", () => {
  const settings = new Map();
  function start(machines) {
    const ui = fixture(null, settings);
    for (const machine of machines) ui.addTab(machine, machine || "Local")(1, "codex", "idle");
    return ui;
  }
  const ui = start(["", "east/", "west/"]);
  ui.drag("proj-remote-west/demo", "proj-local-demo");
  ui.render();
  assert.deepEqual(ui.order(), ["west/t1", "t1", "east/t1"]);
  const offline = start(["east/", "west/"]);
  offline.drag("proj-remote-west/demo", "proj-remote-east/demo");
  offline.render();
  assert.deepEqual(offline.order(), ["east/t1", "west/t1"]);
  const online = start(["", "west/", "a/", "east/"]);
  online.render();
  assert.deepEqual(online.order(), ["east/t1", "t1", "west/t1", "a/t1"]);
});

test("clicking, cancelling a drag and opening the project launcher leave the order alone", () => {
  const settings = new Map();
  const ui = fixture(null, settings);
  ui.addTab("", "Local")(1, "codex", "idle");
  ui.addTab("east/", "Remote")(1, "claude", "working");
  const list = ui.render();
  const local = list.find("agent-section-proj-local-demo");
  const remote = list.find("agent-section-proj-remote-east/demo");
  local.leftDown({}, ui.context);
  local.leftUp({}, ui.context);
  local.click({}, ui.context);
  assert.ok(!ui.render().find("agent-t1"));
  for (const cancel of [
    () => list.windowMove({}, ui.context),
    () => list.find("sheet-agents").leftUp({}, ui.context),
    () => remote.hovered(false, ui.context),
  ]) {
    local.leftDown({}, ui.context);
    remote.move({ pressed_button: "left" }, ui.context);
    cancel();
    remote.leftUp({}, ui.context);
  }
  list.find("proj-new-proj-local-demo").click({}, ui.context);
  assert.equal(ui.overlays.at(-1).props.menu, "project");
  assert.equal(settings.size, 0);
});

test("project keys distinguish machine and slug boundaries, even when the machine is named local", () => {
  const ui = fixture();
  ui.addTab("", "Here")(1, "codex", "idle");
  ui.addTab("local/", "Away")(1, "codex", "idle");
  ui.addTab("east-blue/", "Build")(1, "codex", "idle");
  ui.addTab("east/", "Dev")(1, "codex", "idle").term.labels = { project: "blue-demo" };
  ui.drag("proj-remote-east-blue/demo", "proj-local-demo");
  ui.render();
  assert.deepEqual(ui.order(), ["east-blue/t1", "t1", "east/t1", "local/t1"]);
});

function boardSnapshot(sessions, sources = []) {
  return { code: 0, stdout: JSON.stringify({
    tree: { chains: [{ title: "Compiler", children: [{ kind: "Group", children: [
      { id: "r4", kind: "Task", text: "Compile", mark: "Done" },
      { id: "r5", kind: "Task", text: "Coverage", mark: "Started" },
    ] }] }] }, links: { sessions, sources },
  }) };
}

test("the trailing Roadboard icon matches exact sessions and opens the task without focusing the pane", async () => {
  let reads = 0;
  const { addTab, render, refresh, calls, overlays } = fixture(async () => {
    reads++;
    if (reads === 2) return { code: 1 };
    return boardSnapshot(reads === 1 ? { r4: ["hc:remote/t1:10"] } : {});
  });
  const local = addTab("", "Local")(1, "codex", "working");
  const remote = addTab("remote/", "Remote")(1, "claude", "working");
  local.term.created_ms = remote.term.created_ms = 10;
  await refresh(false);
  await refresh(false);
  assert.equal(reads, 1);
  assert.ok(!render().find("agent-board-t1"));
  const button = render().find("agent-board-remote/t1");
  assert.match(button.hint, /r4 · Compiler › Compile/);
  assert.doesNotMatch(render().text(), /r4/);
  let stopped = false;
  button.click({}, { stop_propagation() { stopped = true; } });
  assert.ok(stopped);
  assert.deepEqual(calls, []);
  assert.equal(overlays[0].mod, "roadboard");
  assert.equal(overlays[0].props.issue, "r4");
  remote.term.created_ms++;
  assert.ok(!render().find("agent-board-remote/t1"));
  remote.term.created_ms--;
  await refresh();
  assert.ok(render("priority").find("agent-board-remote/t1"));
  await refresh();
  assert.ok(!render().find("agent-board-remote/t1"));
});

test("folded tabs combine distinct labelled and linked tasks and offer the right destination", async () => {
  const { addTab, render, refresh, context, overlays, calls, menu } = fixture(async () =>
    boardSnapshot({ r4: ["hc:t1:11", "hc:t2:22"] }));
  const add = addTab("", "Build");
  const first = add(1, "claude", "idle").term;
  first.created_ms = 11;
  first.labels = { roadboard_node_id: "r4" };
  const second = add(2, "codex", "idle").term;
  second.created_ms = 22;
  second.labels = { roadboard_node_id: "r5" };
  add(3, "codex", "idle").term.labels = { roadboard_node_id: "r999" };
  await refresh();
  const expanded = render();
  assert.ok(!expanded.find("agent-board-tab-tab"));
  assert.ok(!expanded.find("agent-board-t3"));
  assert.equal(expanded.find("agent-board-t1").hint.match(/r4/g).length, 1);
  assert.match(expanded.find("agent-board-t2").hint, /Coverage/);
  expanded.find("tab-fold-proj-local-demo-tab").click({}, context);
  const folded = render();
  assert.ok(!folded.find("agent-board-t1"));
  folded.find("agent-board-tab-tab").click({}, context);
  assert.equal(overlays[0].props.menu, "links");
  assert.deepEqual(Array.from(overlays[0].props.links, task => task.id), ["r4", "r5"]);
  menu().find("menu-item-1").click({}, context);
  assert.deepEqual(calls, [["close", "menu"]]);
  assert.equal(overlays[1].props.issue, "r5");
});

test("a Lark-only session links to its message, without a task or a match on a reused terminal", async () => {
  const url = "https://applink.feishu.cn/client/message/link/test";
  const sources = [{ url, targets: ["hc:remote/t1:42"], chat: "Demo", title: "Review", sender: "Alex" }];
  const { addTab, render, refresh, calls, context, overlays } = fixture(async () => boardSnapshot({}, sources));
  const remote = addTab("remote/", "Remote")(1, "claude", "idle").term;
  remote.created_ms = addTab("", "Local")(1, "codex", "working").term.created_ms = 42;
  await refresh();
  const list = render();
  assert.ok(!list.find("agent-board-remote/t1"));
  assert.ok(!list.find("agent-lark-t1"));
  const icon = list.find("agent-lark-remote/t1");
  assert.match(icon.hint, /Lark Msg\nDemo · Review · Alex/);
  assert.doesNotMatch(list.text(), /Review|Lark Msg/);
  icon.click({}, context);
  assert.deepEqual(calls, [["open", url]]);
  assert.equal(overlays.length, 0);
  remote.created_ms++;
  assert.ok(!render().find("agent-lark-remote/t1"));
  remote.created_ms--;
  sources.length = 0;
  await refresh();
  assert.ok(!render().find("agent-lark-remote/t1"));
});

test("task and Lark icons open independently, deduplicating sources across tasks and folded sessions", async () => {
  const url = "https://applink.feishu.cn/client/message/link/test";
  const sources = [
    { url, targets: ["hc:t1:11", "r4"], chat: "Build", title: "First" },
    { url: `${url}2`, targets: ["hc:t2:22"], title: "Second" },
  ];
  const { addTab, render, refresh, calls, context, overlays, menu } = fixture(async () =>
    boardSnapshot({ r4: ["hc:t1:11"] }, sources));
  const add = addTab("", "Build");
  add(1, "claude", "idle").term.created_ms = 11;
  const second = add(2, "codex", "idle").term;
  second.created_ms = 22;
  second.labels = { roadboard_node_id: "r4" };
  await refresh();
  const expanded = render();
  expanded.find("agent-lark-t1").click({}, context);
  assert.deepEqual(calls, [["open", url]]);
  expanded.find("agent-board-t1").click({}, context);
  assert.equal(overlays[0].props.issue, "r4");
  assert.match(expanded.find("agent-lark-t2").hint, /First/);
  expanded.find("tab-fold-proj-local-demo-tab").click({}, context);
  const folded = render();
  assert.ok(folded.find("agent-board-tab-tab"));
  folded.find("agent-lark-tab-tab").click({}, context);
  assert.equal(overlays.at(-1).props.links.length, 2);
  const popup = menu();
  assert.match(popup.text(), /First.*Second/);
  popup.keyDown({ key: "down" }, context);
  popup.keyDown({ key: "enter" }, context);
  assert.deepEqual(calls, [["open", url], ["close", "menu"], ["open", `${url}2`]]);
});
