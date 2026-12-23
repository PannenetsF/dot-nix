const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../config/herdr2/herdr-app/mods/roadboard/main.js"), "utf8")
  .replace(/^import \{[^}]*\} from "[^"]+";$/gm, "")
  .replace("export default class RoadboardView", "class RoadboardView");

const sessionsSource = fs.readFileSync(path.join(__dirname, "../config/herdr2/herdr-app/mods/roadboard/sessions.js"), "utf8")
  .replace(/^import \{[^}]*\} from "[^"]+";$/gm, "")
  .replaceAll("export function ", "function ");

function fixture(overlay = null, elements = {}) {
  let checking = !overlay;
  const calls = [];
  const commands = [];
  const responses = overlay ? [{ code: 0, stdout: JSON.stringify(overlay.data) }] : [];
  const notes = new Map();
  const pending = [];
  const scrolls = [];
  const machines = [{ name: null, layout: "ready" }, { name: "remote", layout: "ready" }];
  const storage = overlay?.storage || new Map();
  const context = {
    focus_handle: () => ({ focus() {} }),
    spawn: callback => pending.push(callback(context)),
    notify() {},
    stop_propagation() {},
    sleep: async () => {},
  };
  const InputState = {
    new() {
      const events = {};
      let text = "";
      return {
        on: (name, callback) => { events[name] = callback; },
        set_value(value) { text = value; events.change?.({}, context); },
        value: () => text,
        set_selected_range(range) { this.selection = range; },
        selected_range() { return this.selection; },
        pasteOther: () => events.paste_other?.({}, context),
        focus: () => events.focus?.({}, context),
        blur: () => events.blur?.({}, context),
        submit: () => events.submit({}, context),
      };
    },
  };
  const View = vm.runInNewContext(`${overlay ? sessionsSource : ""}\n${source}\nRoadboardView`, {
    View: class {}, InputState, checking: () => checking, theme: () => ({}),
    ...elements,
    EditorState: { new: options => {
      const state = InputState.new();
      state.set_value(options.value);
      state.release = () => { state.released = true; };
      return state;
    } },
    ScrollHandle: { new: () => ({
      viewport_size: () => ({ width: 370, height: 610 }),
      scroll_to_item: index => scrolls.push(index),
    }) },
    props: () => overlay ? { overlay: "roadboard", issue: overlay.issue } : { view: "map" },
    setShared() {},
    focused: () => overlay?.focus,
    nextCommand: () => new Promise(() => {}),
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    closeOverlay: id => calls.push(["close", id]),
    run: (name, args) => calls.push([name, { ...args }]),
    machines: () => machines, panes: () => overlay?.panes || [], agents: () => overlay?.agents || [],
    pickFiles: options => overlay.pickFiles(options),
    terminals: () => overlay?.terminals || [], spaces: () => [],
    home: () => "/home/test",
    hc: async args => ({ code: 0, stdout: JSON.stringify(args[0] === "server" ? { core: { id: "here" } } :
      { machines: [{ name: "remote", id: overlay.remoteCore || "there", state: "connected" }] }) }),
    exec: async (bin, args, options) => {
      if (bin === "hc") {
        assert.equal(options.on, "remote");
        return { code: 0, stdout: JSON.stringify({ machines: [{ name: "desktop", id: "here", state: "connected" }] }) };
      }
      if (bin === "/bin/sh") {
        assert.equal(args[0], "-c");
        assert.match(args[1], /exec "\$bin" "\$@"/);
        args = args.slice(3);
      }
      commands.push([options.on ?? null, ...args]);
      if (args[0] === "note" && args.length === 2) {
        const id = args[1];
        return notes.get(id) || { code: 0, stdout: JSON.stringify({ id, body: "", revision: "missing" }) };
      }
      calls.push(Array.from(args));
      return responses.shift();
    },
    collectLiveSessions: () => [], resolveTaskSessions: () => [{ online: true }],
    focusSession: () => calls.push(["focus"]),
  });
  const view = new View();
  view.init({}, context);
  checking = false;
  view.mapSize = { width: 610, height: 310 };
  if (overlay) {
    pending.shift();
  } else {
    view.source = "live snapshot";
    view.selectKey("r4", context);
  }
  const key = (key, modifiers = {}) => view.onKey({ key, modifiers }, context);
  const children = id => Array.from(view.mapLayout().boxes.find(box => box.node.key === id).children, child => child.node.key);
  const drain = async () => { while (pending.length) await pending.shift(); };
  return { view, context, key, calls, commands, responses, drain, children, scrolls, storage, machines, notes };
}

function finishFirstTopic(view) {
  const snapshot = structuredClone(view.data);
  const topic = snapshot.tree.chains[0];
  for (const task of topic.children[1].children) task.mark = "Done";
  topic.children[1].mark = "Done";
  topic.children[2].mark = "Cancelled";
  return snapshot;
}

test("completed topics leave both views, retain their progress and remain accessible", () => {
  const { view, context, children, calls } = fixture();
  view.data = finishFirstTopic(view);
  view.rebuildTree();
  const topic = view.tree.root.children[0];
  assert.equal(topic.mark, "Done");
  assert.equal(topic.rollup.done, 6);
  assert.equal(topic.rollup.cancelled, 1);
  assert.equal(view.tree.stats.done, 6);
  assert.deepEqual(children("root"), ["chain:1"]);
  assert.ok(view.linearGroups([]).every(group => group.tasks.every(task => task.chainIdx === 1)));
  view.setTaskFilter("active", context);
  view.setTopicView(true, context);
  assert.equal(view.selectedKey, topic.key);
  assert.equal(view.taskFilter, "all");
  assert.deepEqual(children("root"), [topic.key]);
  assert.equal(view.visibleLinearTasks([]).length, 6);
  view.searchInput.set_value("herdr 2 migration");
  assert.equal(children("chain:0").length, 3);
  view.setTopicView(false, context);
  assert.equal(view.taskFilter, "active");
  assert.equal(view.query, "");
  view.switchMode("list", context);
  view.openCreate("task", context);
  assert.equal(view.createChainIdx, 1);
  assert.deepEqual(calls, []);
});

test("Hide done prunes finished branches in both views and the inspector without changing progress", async () => {
  const { view, context, handlers, children, key, drain, calls } = inspectorFixture();
  await drain();
  assert.equal(view.taskFilter, "hide-done");
  assert.deepEqual(children("chain:0"), ["r4", "r8"]);
  assert.deepEqual(children("r4"), ["r6", "r7"]);
  assert.equal(view.tree.byId.get("r4").rollup.done, 1);
  assert.equal(view.mapLayout().rootBox.node.rollup.done, 3);
  assert.equal(view.renderInspector({}, [], context).contains("Checklist sidebar icon & overlay"), false);
  assert.ok(view.render(context).contains("Hide done"));
  key("space");
  assert.equal(view.mapLayout().boxes.find(box => box.node.key === "r4").hiddenCount, 2);
  key("right");
  assert.equal(view.selectedKey, "r6");
  key("m");
  const groups = () => Array.from(view.linearGroups([]), group => group.state.key);
  assert.ok(!groups().includes("Done"));
  assert.ok(groups().includes("Cancelled"));
  assert.ok(view.render(context).contains("Hide done"));
  handlers.get("rb-filter-active")({}, context);
  assert.ok(!groups().includes("Cancelled"));
  handlers.get("rb-filter-all")({}, context);
  assert.ok(view.visibleLinearTasks([]).some(task => task.key === "r5"));
  view.searchInput.set_value("r5");
  assert.deepEqual(Array.from(view.visibleLinearTasks([]), task => task.key), ["r5"]);
  key("h");
  assert.equal(view.visibleLinearTasks([]).length, 0);
  assert.deepEqual(calls, []);
});

test("a done parent keeps its open child reachable, and marking the child done selects a visible neighbor", async () => {
  const { view, context, responses, drain, children, calls } = fixture();
  const data = structuredClone(view.data);
  const parent = data.tree.chains[0].children[1];
  parent.mark = "Done";
  parent.children[2].mark = "Done";
  view.data = data;
  view.rebuildTree();
  assert.deepEqual(children("r4"), ["r6"]);
  view.selectKey("r6", context);
  const next = structuredClone(data);
  next.tree.chains[0].children[1].children[1].mark = "Done";
  responses.push({ code: 0 }, { code: 0, stdout: JSON.stringify(next) });
  view.setMark(view.tree.byId.get("r6"), "Done", context);
  await drain();
  assert.deepEqual(children("chain:0"), ["r8"]);
  assert.equal(view.selectedKey, "r8");
  assert.deepEqual(calls, [["set", "--", "r6", "done"], ["show"]]);
});

test("a cancelled child does not keep a completed branch on screen", () => {
  const { view, children, context } = fixture();
  const parent = view.data.tree.chains[0].children[1];
  parent.mark = "Done";
  parent.children[1].mark = "Done";
  parent.children[2].mark = "Cancelled";
  view.rebuildTree();
  assert.deepEqual(children("chain:0"), ["r8"]);
  const cancelled = () => Array.from(view.linearGroups([]).find(group => group.state.key === "Cancelled").tasks, task => task.key);
  assert.deepEqual(cancelled(), ["r11"]);
  view.setTaskFilter("all", context);
  assert.deepEqual(children("r4"), ["r5", "r6", "r7"]);
  assert.deepEqual(cancelled().sort(), ["r11", "r7"]);
});

test("H persists the open-topic filter, skips editors and never leaves a hidden task selected", async () => {
  const data = structuredClone(fixture().view.data);
  const first = fixture({ data });
  await first.drain();
  first.key("h");
  first.view.selectKey("r5", first.context);
  first.view.close();
  const second = fixture({ data, storage: first.storage });
  await second.drain();
  assert.equal(second.view.taskFilter, "all");
  assert.equal(second.view.selectedKey, "r5");
  second.view.focusedInput = "search";
  second.key("h");
  assert.equal(second.view.taskFilter, "all");
  second.view.focusedInput = null;
  second.key("h");
  assert.equal(second.view.taskFilter, "hide-done");
  assert.equal(second.view.selectedKey, "r6");
  second.view.switchMode("list", second.context);
  assert.ok(second.view.visibleLinearTasks([]).every(task => task.mark !== "Done"));
  const third = fixture({ data, storage: first.storage });
  await third.drain();
  assert.equal(third.view.taskFilter, "hide-done");
  assert.notEqual(third.view.selectedKey, "r5");
});

test("a pending descendant keeps a topic open, and empty or cancelled-only topics are not done", () => {
  const { view, children } = fixture();
  view.data = finishFirstTopic(view);
  const topics = view.data.tree.chains;
  topics[0].children[1].children[2].mark = "Review";
  topics.push({ title: "Empty", children: [] }, { title: "Cancelled", children: [
    { id: "r12", kind: "Task", text: "Dropped", mark: "Cancelled" },
  ] });
  view.rebuildTree();
  assert.deepEqual(children("root"), ["chain:0", "chain:1", "chain:2", "chain:3"]);
  assert.equal(view.tree.completedChains.length, 0);
});

test("folding the map root counts and navigates only the current topics", () => {
  const { view, context, key } = fixture();
  view.data = finishFirstTopic(view);
  view.rebuildTree();
  view.selectKey("root", context);
  key("space");
  assert.equal(view.mapLayout().rootBox.hiddenCount, 4);
  key("right");
  assert.equal(view.selectedKey, "chain:1");
  assert.equal(view.mapLayout().rootBox.node.rollup.done, 0);
  view.setTopicView(true, context);
  assert.equal(view.mapLayout().rootBox.node.rollup.nonCancelled, 6);
  assert.equal(view.tree.stats.nonCancelled, 8);
});

test("a fully completed board keeps the root available for creating another topic", async () => {
  const { view, context, key, children, responses, drain } = fixture();
  const snapshot = finishFirstTopic(view);
  snapshot.tree.chains.pop();
  responses.push({ code: 0, stdout: JSON.stringify(snapshot) });
  view.refreshSnapshot(context);
  await drain();
  assert.deepEqual(children("root"), []);
  assert.equal(view.selectedKey, "root");
  key("enter");
  assert.deepEqual(children("root"), ["map-draft"]);
  key("escape");
  view.setTopicView(true, context);
  assert.deepEqual(children("root"), ["chain:0"]);
});

test("the last task closes a focused topic after verification and reopening it returns to Open", async () => {
  const { view, context, children, responses, calls, drain } = fixture();
  const closed = finishFirstTopic(view);
  const open = structuredClone(closed);
  open.tree.chains[0].children[1].children[1].mark = "Started";
  view.data = open;
  view.rebuildTree();
  view.setTopicView(false, context, 0);
  view.selectKey("r6", context);
  responses.push({ code: 0 }, { code: 0, stdout: JSON.stringify(closed) });
  view.setMark(view.tree.byId.get("r6"), "Done", context);
  assert.deepEqual(children("root"), ["chain:0"]);
  await drain();
  assert.deepEqual(children("root"), ["chain:1"]);
  assert.equal(view.chainIdx, -1);
  assert.notEqual(view.selectedKey, "r6");
  view.setTopicView(true, context, 0);
  view.selectKey("r6", context);
  responses.push({ code: 0 }, { code: 0, stdout: JSON.stringify(open) });
  view.setMark(view.tree.byId.get("r6"), "Started", context);
  await drain();
  assert.equal(view.completedOnly, false);
  assert.ok(children("root").includes("chain:0"));
  assert.equal(view.selectedKey, "r6");
  assert.deepEqual(calls, [["set", "--", "r6", "done"], ["show"], ["set", "--", "r6", "started"], ["show"]]);
});

test("adding a task in Completed reopens the topic and keeps the new task selected", async () => {
  const { view, context, key, children, responses, drain } = fixture();
  view.data = finishFirstTopic(view);
  view.rebuildTree();
  view.setTopicView(true, context);
  view.selectKey("r4", context);
  key("tab");
  assert.equal(children("r4")[0], "map-draft");
  const next = structuredClone(view.data);
  next.tree.chains[0].children[1].children.unshift({ id: "r12", kind: "Task", text: "Follow up", mark: "Open" });
  responses.push({ code: 0, stdout: '{"id":"r12"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.set_value("Follow up");
  view.createTitleInput.submit();
  await drain();
  assert.equal(view.completedOnly, false);
  assert.equal(view.selectedKey, "r12");
  assert.equal(children("r4")[0], "r12");
});

test("Enter previews a sibling after the subtree and selects the saved ID", async () => {
  const { view, key, children, calls, responses, drain } = fixture();
  key("h");
  key("enter");
  assert.deepEqual(children("chain:0").slice(-3), ["r4", "map-draft", "r8"]);
  assert.deepEqual(children("r4"), ["r5", "r6", "r7"]);
  assert.equal(view.renderCreateBar(), null);
  view.createTitleInput.set_value("  - 新任务  ");
  key("d");
  key("m");
  key("enter");
  assert.equal(view.deleteConfirmKey, null);
  assert.deepEqual(calls, []);
  const next = structuredClone(view.data);
  next.tree.chains[0].children.splice(2, 0, { id: "r12", text: "- 新任务", kind: "Task" });
  responses.push({ code: 0, stdout: 'added: {"id":"r12"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.submit();
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls, [["add", "--", "r4", "- 新任务"], ["show"]]);
  assert.equal(view.selectedKey, "r12");
  assert.equal(view.focusedInput, null);
  assert.equal(view.mapEdit, null);
  assert.equal(view.subView, "map");
});

test("Tab reveals the first child under a folded node and Esc restores the view without writing", () => {
  const { view, key, calls, children } = fixture();
  key("space");
  const before = [view.mapPanX, view.mapPanY, view.mapZoom];
  key("tab");
  assert.deepEqual(children("r4"), ["map-draft", "r6", "r7"]);
  const draft = view.mapLayout().boxes.find(box => box.editing);
  assert.ok(draft.x * view.mapZoom + view.mapPanX + draft.w * view.mapZoom <= view.mapSize.width);
  assert.ok(draft.y * view.mapZoom + view.mapPanY >= 0);
  key("escape");
  assert.deepEqual(children("r4"), []);
  assert.deepEqual([view.mapPanX, view.mapPanY, view.mapZoom], before);
  assert.equal(view.selectedKey, "r4");
  assert.deepEqual(calls, []);
});

test("a failed save keeps the draft anchored and retry clears a conflicting search", async () => {
  const { view, context, key, children, calls, responses, drain } = fixture();
  view.searchInput.set_value("r4");
  key("tab");
  assert.deepEqual(children("r4"), ["map-draft"]);
  view.createTitleInput.set_value("child");
  view.selectKey("r8", context);
  responses.push({ code: 1, stderr: "error: offline" });
  view.createTitleInput.submit();
  await drain();
  assert.equal(view.notice.text, "offline");
  assert.equal(view.createTitleInput.value(), "child");
  assert.equal(view.selectedKey, "r4");
  const next = structuredClone(view.data);
  next.tree.chains[0].children[1].children.unshift({ kind: "Task", id: "r12", text: "child" });
  responses.push({ code: 0, stdout: '{"id":"r12"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls[1], ["add", "--child", "--", "r4", "child"]);
  assert.equal(view.query, "");
  assert.equal(children("r4")[0], view.selectedKey);
  assert.equal(view.selectedKey, "r12");
});

test("navigation respects visible siblings, expands right and renames in place", async () => {
  const { view, key, calls, responses, drain } = fixture();
  key("h");
  key("space");
  key("right");
  assert.equal(view.selectedKey, "r5");
  key("down");
  assert.equal(view.selectedKey, "r6");
  key("up");
  key("left");
  assert.equal(view.selectedKey, "r4");
  view.inspectorOpen = false;
  key("e");
  assert.equal(view.mapLayout().boxes.find(box => box.editing).node.key, "r4");
  assert.equal(view.inspectorOpen, false);
  assert.equal(view.renameInput.selection.end, view.renameInput.value().length);
  view.renameInput.set_value("renamed");
  responses.push({ code: 0 }, { code: 1, stderr: "unavailable" });
  view.renameInput.submit();
  await drain();
  assert.deepEqual(calls, [["rename", "--", "r4", "renamed"], ["show"]]);
  assert.match(view.notice.text, /Saved.*Refresh failed/);
  assert.equal(view.mapEdit, null);
});

test("Tab adds the first task to an existing empty topic without duplicating it", async () => {
  const { view, context, key, calls, responses, drain, children } = fixture();
  view.data.tree.chains.push({ title: "system", line: 35, children: [] });
  view.rebuildTree();
  view.selectKey("chain:2", context);
  key("tab");
  assert.deepEqual(children("chain:2"), ["map-draft"]);
  assert.equal(view.focusedInput, "createTitle");
  key("escape");
  assert.deepEqual(children("chain:2"), []);
  assert.deepEqual(calls, []);
  key("tab");
  const next = structuredClone(view.data);
  next.tree.chains[2].children.push({ kind: "Task", id: "r12", text: "- 第一条" });
  responses.push({ code: 0, stdout: 'added: {"id":"r12"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.set_value("- 第一条");
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls, [["add-under", "--chain=system", "--line=35", "--expected=system", "--", "- 第一条"], ["show"]]);
  assert.equal(view.selectedKey, "r12");
  assert.deepEqual(children("chain:2"), ["r12"]);
});

test("Tab targets an empty group even with a numbered task in the next group", async () => {
  const { view, context, key, calls, responses, drain, children } = fixture();
  view.data.tree.chains.push({ title: "Modeling", line: 35, children: [
    { kind: "Group", text: "LRM", line: 36, children: [] },
    { kind: "Group", text: "LLM for REC", line: 37, children: [{ kind: "Task", id: "r12", text: "tako" }] },
  ] });
  view.rebuildTree();
  const groupKey = view.tree.root.children[2].children[0].key;
  view.selectKey(groupKey, context);
  key("tab");
  assert.deepEqual(children(groupKey), ["map-draft"]);
  view.createTitleInput.set_value("first");
  responses.push({ code: 1, stderr: "error: title changed" });
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls, [["add-under", "--chain=Modeling", "--line=36", "--expected=LRM", "--", "first"]]);
  assert.equal(view.createTitleInput.value(), "first");
  assert.deepEqual(children(groupKey), ["map-draft"]);
});

test("List can save a first task under an empty topic on line zero", async () => {
  const { view, context, calls, responses, drain } = fixture();
  view.data.tree.chains = [{ title: "system", line: 0, children: [] }];
  view.rebuildTree();
  view.selectKey("chain:0", context);
  view.switchMode("list", context);
  view.openCreate("task", context);
  const next = structuredClone(view.data);
  next.tree.chains[0].children.push({ kind: "Task", id: "r1", text: "first" });
  responses.push({ code: 0, stdout: 'added: {"id":"r1"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.set_value("first");
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls, [["add-under", "--chain=system", "--line=0", "--expected=system", "--", "first"], ["show"]]);
  assert.equal(view.selectedKey, "r1");
});

test("Enter adds a task after a whole nested group, while Tab stays inside the group", async () => {
  const { view, context, key, children, calls, responses, drain } = fixture();
  view.data.tree.chains = [{ title: "Compiler", line: 0, children: [
    { kind: "Group", text: "Version A", line: 1, children: [
      { kind: "Group", text: "Unit tests", line: 2, children: [
        { kind: "Task", id: "r21", text: "Main", children: [
          { kind: "Task", id: "r34", text: "Pending" },
        ] },
      ] },
    ] },
    { kind: "Group", text: "Version B", line: 5, children: [] },
  ] }];
  view.rebuildTree();
  const parent = view.tree.root.children[0].children[0];
  const group = parent.children[0];
  view.selectKey(group.key, context);
  key("tab");
  assert.deepEqual(children(group.key), ["r21", "map-draft"]);
  key("escape");
  view.toggleMapFold(group.key, context);
  key("enter");
  assert.deepEqual(children(parent.key), [group.key, "map-draft"]);
  assert.deepEqual(children(group.key), []);
  const next = structuredClone(view.data);
  next.tree.chains[0].children[0].children.push({ kind: "Task", id: "r35", text: "Peer" });
  responses.push({ code: 0, stdout: 'added: {"id":"r35"}' }, { code: 0, stdout: JSON.stringify(next) });
  view.createTitleInput.set_value("Peer");
  view.createTitleInput.submit();
  await drain();
  assert.deepEqual(calls, [["add-after", "--chain=Compiler", "--line=2", "--expected=Unit tests", "--", "Peer"], ["show"]]);
  assert.equal(view.selectedKey, "r35");
  assert.deepEqual(children(parent.key), [group.key, "r35"]);
});

test("an unnumbered group uses its direct child and never a deeper descendant", () => {
  const { view, context, key, children } = fixture();
  const group = view.data.tree.chains[0].children[0];
  group.children[1].children.push({ kind: "Task", id: "r12", text: "nested" });
  view.data.tree.chains[0].children = [group];
  view.rebuildTree();
  view.selectKey("chain:0", context);
  key("tab");
  assert.equal(view.mapEdit, null);
  const groupKey = view.selectedKey;
  key("tab");
  assert.equal(view.mapEdit.targetId, "r2");
  assert.deepEqual(children(groupKey), ["r2", "map-draft"]);
});

test("adding above a collapsed group preserves its fold when the line number changes", async () => {
  const { view, context, key, children, responses, drain } = fixture();
  view.setTaskFilter("all", context);
  const before = view.tree.root.children[0].children[0];
  assert.deepEqual(children(before.key), []);
  view.selectKey("chain:0", context);
  key("right");
  assert.equal(view.selectedKey, before.key);
  key("right");
  assert.equal(view.selectedKey, "r1");
  key("left");
  key("space");
  const next = structuredClone(view.data);
  next.tree.chains[0].children[0].line += 1;
  next.tree.chains[0].children.unshift({ kind: "Task", id: "r12", text: "new" });
  responses.push({ code: 0, stdout: JSON.stringify(next) });
  view.refreshSnapshot(context, { mapWrite: true, selectId: "r12" });
  await drain();
  const after = view.tree.root.children[0].children[1];
  assert.notEqual(after.key, before.key);
  assert.deepEqual(children(after.key), []);
});

test("a chain draft stays on the root and creates a first task in one call", async () => {
  const { view, context, key, calls, responses, drain, children } = fixture();
  view.selectKey("chain:0", context);
  key("enter");
  assert.equal(children("root").at(-1), "map-draft");
  view.createChainInput.set_value("Topic");
  view.createChainInput.submit();
  assert.equal(view.focusedInput, "createFirstTask");
  assert.deepEqual(calls, []);
  view.createFirstTaskInput.set_value("- first");
  responses.push({ code: 1, stderr: "offline" });
  view.createFirstTaskInput.submit();
  await drain();
  assert.deepEqual(calls, [["add-chain", "--task=- first", "--", "Topic"]]);
});

test("focused inputs and modified keys are safe, and List retains Enter for sessions", () => {
  const { view, context, key, calls } = fixture();
  key("tab", { control: true });
  key("enter", { platform: true });
  view.searchInput.focus();
  key("tab");
  key("enter");
  assert.equal(view.mapEdit, null);
  view.searchInput.blur();
  key("g");
  view.switchMode("list", context);
  key("enter");
  key("n");
  assert.deepEqual(calls, [["focus"], ["focus"]]);
  assert.equal(view.createOpen, true);
  assert.equal(view.mapEdit, null);
});

test("Done is shown only after the task is read back, and survives refresh", async () => {
  const { view, context, calls, responses, drain } = fixture();
  const confirmed = [];
  context.notify = () => {
    if (view.notice?.kind === "ok") confirmed.push(view.tree.byId.get("r6").mark);
  };
  const next = structuredClone(view.data);
  next.tree.chains[0].children[1].children[1].mark = "Done";
  const snapshot = { code: 0, stdout: JSON.stringify(next) };
  responses.push({ code: 0, stdout: '{"id":"r6","mark":"x"}' }, snapshot, snapshot);
  view.selectKey("r6", context);
  const task = view.tree.byId.get("r6");
  const completed = view.tree.stats.done;
  view.setMark(task, "Done", context);
  view.setMark(task, "Done", context);
  assert.equal(view.tree.byId.get("r6").mark, "Started");
  assert.equal(view.tree.stats.done, completed);
  await drain();
  assert.deepEqual(calls, [["set", "--", "r6", "done"], ["show"]]);
  assert.deepEqual([...new Set(confirmed)], ["Done"]);
  assert.equal(view.tree.byId.get("r6").mark, "Done");
  assert.equal(view.tree.stats.done, completed + 1);
  view.refreshSnapshot(context);
  await drain();
  assert.equal(view.tree.byId.get("r6").mark, "Done");
});

test("successful CLI exit with a stale snapshot never confirms Done", async () => {
  const { view, context, responses, drain } = fixture();
  responses.push({ code: 0 }, { code: 0, stdout: JSON.stringify(view.data) });
  view.setMark(view.tree.byId.get("r4"), "Done", context);
  await drain();
  assert.equal(view.tree.byId.get("r4").mark, "Started");
  assert.equal(view.notice.kind, "err");
  assert.match(view.notice.text, /r4.*Started.*Done/);
});

test("failed refresh cannot leave a local Done override, and retry is possible", async () => {
  const { view, context, calls, responses, drain } = fixture();
  responses.push({ code: 0 }, { code: 1, stderr: "offline" }, { code: 1, stderr: "write failed" });
  view.setMark(view.tree.byId.get("r4"), "Done", context);
  await drain();
  assert.equal(view.tree.byId.get("r4").mark, "Started");
  assert.equal(view.notice.kind, "err");
  assert.match(view.notice.text, /r4.*offline/);
  view.setMark(view.tree.byId.get("r4"), "Done", context);
  await drain();
  assert.equal(calls.length, 3);
  assert.match(view.notice.text, /write failed/);
});

test("sample IDs cannot be used to change real task status", () => {
  const { view, context, calls } = fixture();
  view.source = "sample";
  view.setMark(view.tree.byId.get("r4"), "Done", context);
  assert.deepEqual(calls, []);
  assert.equal(view.notice.kind, "err");
});

test("the sidebar and shortcut toggle one native dialog without selecting a space or creating tabs", () => {
  const sidebar = fs.readFileSync(path.join(__dirname, "../config/herdr2/herdr-app/mods/my-sheet-side/main.js"), "utf8")
    .replace(/^import \{[^}]*\} from "[^"]+";$/gm, "")
    .replace("export default class SheetSide", "class SheetSide");
  const calls = [];
  const SheetSide = vm.runInNewContext(`${sidebar}\nSheetSide`, {
    View: class {},
    run: (name, args) => calls.push([name, { ...args }]),
  });
  const view = new SheetSide();
  view.openRoadboard();
  view.openRoadboard();
  assert.deepEqual(calls, [["mod.open", { name: "roadboard" }], ["mod.open", { name: "roadboard" }]]);
  const manifest = require("../config/herdr2/herdr-app/mods/roadboard/mod.json");
  assert.deepEqual(manifest.overlay, { kind: "dialog", width: 0.9, height: 0.9 });
});

function projectList(machine, ...slugs) {
  return { code: 0, stdout: JSON.stringify({ machine, projects: slugs.map(slug => ({ slug })) }) };
}

function noteResult(id, body, revision) {
  return { code: 0, stdout: JSON.stringify({ id, body, revision }) };
}

function inspectorFixture(overlay = null) {
  const handlers = new Map();
  const selectable = new Map();
  const rows = [];
  function element() {
    const content = [];
    const row = new Proxy({
      content,
      id(name) { this.name = name; return row; },
      on_click(handler) { handlers.set(this.name, handler); return row; },
      on_mouse_down(_button, handler) { this.press = handler; return row; },
      on_mouse_move(handler) { this.move = handler; return row; },
      on_drop(handler) { this.drop = handler; return row; },
      when(visible, build) { return visible ? build(row) : row; },
      child(value) { content.push(value); return row; },
      children(values) { content.push(...values); return row; },
      contains(item) { return content.some(child => child === item || child?.contains?.(item)); },
    }, { get: (target, key) => target[key] ?? (() => row) });
    return row;
  }
  const board = fixture(overlay, {
    div: element, svg: element,
    v_flex: () => {
      const column = element();
      rows.push(column);
      return column;
    },
    h_flex: () => {
      const row = element();
      rows.push(row);
      return row;
    },
    statusAppearance: () => ({ label: "idle" }),
    Input: { new: element },
    Editor: { new: editor => element().child(editor) },
    TextView: {
      markdown: (_name, body) => element().child(body),
      html: (id, html) => {
        const text = element().child(html.replace(/<[^>]*>/g, ""));
        text.selectable = enabled => {
          if (enabled) selectable.set(id, html);
          return text;
        };
        return text;
      },
    },
  });
  const drag = name => {
    const row = rows.findLast(item => item.name === name);
    row.press({ position: { x: 5, y: 10 } }, board.context);
    row.move({ pressed_button: "left", position: { x: 55, y: 10 } }, board.context);
  };
  return { ...board, handlers, rows, selectable, drag };
}

test("Host picker scopes commands, task selection and saved preference to one board", async () => {
  const data = fixture().view.data;
  const board = inspectorFixture({ data });
  const { view, context, handlers, commands, responses, drain, storage } = board;
  await drain();
  view.selectKey("r6", context);
  view.searchInput.set_value("filter");
  assert.ok(view.render(context).contains("Host · Local"));
  handlers.get("rb-board-host")({}, context);
  assert.ok(view.render(context).contains("Board host"));
  responses.push({ code: 0, stdout: JSON.stringify(data) });
  handlers.get("rb-host-remote-remote")({}, context);
  assert.equal(view.tree.byId.size, 0);
  await drain();
  assert.ok(view.render(context).contains("Host · remote"));
  assert.equal(view.query, "");
  assert.equal(view.selectedKey, "r8");
  assert.deepEqual(Array.from(view.boardMachines(), item => item.name), [null, "desktop"]);
  view.selectKey("r4", context);
  await drain();
  assert.deepEqual(commands.at(-1), ["remote", "note", "r4"]);
  const updated = structuredClone(data);
  updated.tree.chains[0].children[1].mark = "Blocked";
  responses.push({ code: 0 }, { code: 0, stdout: JSON.stringify(updated) });
  view.setMark(view.tree.byId.get("r4"), "Blocked", context);
  view.selectBoardHost(null, context);
  await drain();
  assert.equal(view.boardHost.name, "remote");
  assert.equal(view.tree.byId.get("r4").mark, "Blocked");
  assert.ok(commands.some(call => call.join(" ") === "remote set -- r4 blocked"));
  view.close();
  const next = fixture({ data: updated, storage });
  await next.drain();
  assert.deepEqual(next.commands[0], ["remote", "show"]);
  assert.equal(next.view.selectedKey, "r4");
  next.responses.push({ code: 0, stdout: JSON.stringify(data) });
  next.view.selectBoardHost(null, next.context);
  await next.drain();
  assert.equal(next.view.selectedKey, "r6");
  assert.equal(next.view.tree.byId.get("r4").mark, "Started");
  assert.equal(JSON.parse(storage.get("roadboard.host.v1")), null);
});

test("Remote boards reject stale tasks, ignore late responses and never fall back after an error", async () => {
  const data = fixture().view.data;
  const { view, context, commands, responses, drain } = fixture({ data });
  await drain();
  const previous = view.tree.byId.get("r4");
  let finish;
  responses.push(new Promise(resolve => { finish = resolve; }));
  view.refreshSnapshot(context);
  responses.push({ code: 0, stdout: JSON.stringify(data) });
  view.selectBoardHost("remote", context);
  finish({ code: 0, stdout: JSON.stringify({ path: "old", tree: { chains: [] } }) });
  await drain();
  assert.equal(view.tree.path, data.path);
  const count = commands.length;
  view.setMark(previous, "Done", context);
  view.performDelete(previous, true, context);
  view.selectKey("r4", context);
  view.updateAttachments(view.tree.byId.get("r4"), context, { paths: ["/private/local"] });
  await drain();
  assert.ok(commands.slice(count).every(call => call[1] === "note"));
  responses.push({ code: 127, stderr: "CLI missing" });
  view.refreshSnapshot(context);
  await drain();
  assert.equal(view.source, "unavailable");
  assert.equal(view.notice.text, "CLI missing");
  view.setMark(view.tree.byId.get("r4"), "Done", context);
  await drain();
  assert.deepEqual(commands.at(-1), ["remote", "show"]);
});

test("A reused host name cannot silently replace the board and desktop links still open local issues", async () => {
  const data = fixture().view.data;
  const storage = new Map([["roadboard.host.v1", JSON.stringify({ name: "remote", id: "previous" })]]);
  const board = fixture({ data, storage });
  await board.drain();
  assert.deepEqual(board.commands, []);
  assert.equal(board.view.tree.byId.size, 0);
  assert.match(board.view.notice.text, /identity changed/);
  const deepLink = fixture({ data, storage, issue: "r4" });
  await deepLink.drain();
  assert.deepEqual(deepLink.commands[0], [null, "show"]);
  assert.equal(deepLink.view.selectedKey, "r4");
  assert.equal(JSON.parse(storage.get("roadboard.host.v1")).id, "previous");
});

test("Remote session references are relative to the selected board even when local IDs match", async () => {
  const data = structuredClone(fixture().view.data);
  data.links = { manual: { r4: ["hc:t1:100"] } };
  const board = fixture({
    data,
    storage: new Map([["roadboard.host.v1", JSON.stringify({ name: "remote", id: "there" })]]),
    panes: [{ pane: "local-pane", terminal: "t1" }, { pane: "other-pane", terminal: "remote/t1" }],
    terminals: [{ address: "t1", created_ms: 100, labels: { roadboard_node_id: "r4" } },
      { address: "remote/t1", created_ms: 100 }],
  });
  await board.drain();
  board.view.selectKey("r4", board.context);
  board.key("g");
  assert.deepEqual(board.calls.at(-1), ["pane.focus", { pane: "other-pane" }]);
});

test("inspector text is selectable as literal text and dragging over a child does not navigate", async () => {
  const { view, context, handlers, rows, selectable, drag, drain } = inspectorFixture();
  await drain();
  view.setTaskFilter("all", context);
  view.tree.byId.get("r4").text = "编译 <T> & **literal**";
  view.renderInspector({}, [], context);
  const values = [...selectable.values()].join("\n");
  assert.match(values, /编译 &lt;T&gt; &amp; \*\*literal\*\*/);
  assert.match(values, /Herdr 2 Migration/);
  assert.match(values, /\^r4/);
  assert.match(values, /Started/);
  assert.match(values, /Checklist sidebar icon &amp; overlay/);
  const child = rows.find(row => row.name === "rb-insp-ch-r5");
  drag(child.name);
  view.renderInspector({}, [], context);
  handlers.get(child.name)({}, context);
  assert.equal(view.selectedKey, "r4");
  child.press({ position: { x: 5, y: 10 } }, context);
  handlers.get(child.name)({}, context);
  assert.equal(view.selectedKey, "r5");
  view.renderInspector({}, [], context);
  assert.ok([...selectable.values()].some(html => html.includes("PARENT ISSUE")));
});

test("selecting inspector actions or assignment details does not change status, delete or send", async () => {
  const { view, context, handlers, selectable, drag, drain, calls } = inspectorFixture();
  await drain();
  const render = () => view.renderInspector({}, [], context);
  const select = name => {
    drag(name);
    render();
    handlers.get(name)({}, context);
  };
  view.deleteConfirmKey = "r4";
  render();
  select("rb-set-Done");
  select("rb-del-hard");
  select("rb-act-assign");
  assert.equal(view.assignment, null);
  assert.equal(view.tree.byId.get("r4").mark, "Started");
  assert.deepEqual(calls, []);
  view.assignment = { id: "r4", machine: null, project: "alpha", projects: [
    { slug: "alpha" }, { slug: "beta", summary: "Test <project>" },
  ] };
  render();
  select("rb-machine-remote-remote");
  select("rb-project-beta");
  select("rb-assign-send");
  assert.equal(view.assignment.machine, null);
  assert.equal(view.assignment.project, "alpha");
  assert.deepEqual(calls, []);
  const content = [...selectable.values()].join("\n");
  for (const text of ["Delete permanently", "Assign", "Link session", "remote", "beta", "Test &lt;project&gt;", "Send issue"]) {
    assert.ok(content.includes(text), text);
  }
});

test("Assign and Link session share a row on issues, with the last destination shown only after delivery", async () => {
  const { view, context, handlers, rows, responses, drain, calls } = inspectorFixture();
  await drain();
  const inspector = view.renderInspector({}, [], context);
  const header = rows.find(row => row.content.some(child => child.name === "rb-open-picker"));
  assert.ok(header.content.some(child => child.name === "rb-act-assign"));
  assert.equal(inspector.contains("Machine / Project"), false);
  responses.push(projectList(null, "alpha"));
  handlers.get("rb-act-assign")({}, context);
  await drain();
  assert.equal(view.assignment.id, "r4");
  assert.deepEqual(calls, [["projects"]]);
  view.closeAssignment(context);
  view.data.coordinator_handoffs = [{ node_id: "r4", project: "alpha", machine: "remote" }];
  assert.ok(view.renderInspector({}, [], context).contains("Last sent to remote / alpha"));
  view.setTaskFilter("all", context);
  view.selectKey(view.tree.root.children[0].children[0].key, context);
  const group = view.renderInspector({}, [], context);
  assert.equal(group.contains("Assign"), false);
  assert.ok(group.contains("+ Link session"));
});

test("Link session filters by exact machine and search, then links and focuses only the chosen remote pane", async () => {
  const { view, context, handlers, rows, machines, calls, drain, key, drag, selectable } = inspectorFixture({
    data: fixture().view.data,
    panes: [
      { terminal: "t1", pane: "p1", title: "Shared" },
      { terminal: "remote/t1", pane: "remote/p1", title: "Shared" },
      { terminal: "remote-two/t1", pane: "remote-two/p1", title: "Shared" },
      { terminal: "remote-two/t2", pane: "remote-two/p2", title: "Other" },
    ],
    agents: [{ address: "remote-two/t1", pane: "remote-two/p1", title: "Shared" }],
  });
  machines.push({ name: "remote-two", layout: "ready" });
  await drain();
  view.selectKey("r4", context);
  view.renderLinearMode = () => "list";
  const render = () => {
    handlers.clear();
    rows.length = 0;
    return view.render(context);
  };
  const click = name => handlers.get(name)({}, context);
  const choose = label => click(rows.find(row => row.name?.startsWith?.("rb-machine-") && row.contains(label)).name);
  const options = () => [...handlers.keys()].filter(name => name?.startsWith("rb-pick-link-all-"))
    .map(name => name.slice("rb-pick-link-all-".length)).sort();
  render();
  click("rb-open-picker");
  const picker = render();
  assert.ok(picker.contains("remote-two"));
  assert.ok([...selectable.values()].some(html => html.includes("Shared")));
  drag("rb-pick-link-all-remote-two/t1");
  click("rb-pick-link-all-remote-two/t1");
  assert.equal(view.manualLinks.r4, undefined);
  assert.deepEqual(options(), ["remote-two/t1", "remote-two/t2", "remote/t1", "t1"]);
  choose("Local");
  render();
  assert.deepEqual(options(), ["t1"]);
  choose("remote-two");
  view.sessionFilterInput.focus();
  view.sessionFilterInput.set_value("shared");
  render();
  assert.deepEqual(options(), ["remote-two/t1"]);
  machines[2].layout = "unavailable";
  render();
  assert.deepEqual(options(), []);
  machines[2].layout = "ready";
  render();
  choose("All");
  view.sessionFilterInput.set_value("remote-two");
  render();
  assert.deepEqual(options(), ["remote-two/t1", "remote-two/t2"]);
  click("rb-pick-link-all-remote-two/t1");
  assert.equal(view.manualLinks.r4[0].machine, "remote-two");
  assert.equal(view.focusedInput, null);
  assert.deepEqual(calls, [["show"]]);
  render();
  drag("rb-linked-remote-two/t1");
  click("rb-linked-remote-two/t1");
  assert.deepEqual(calls, [["show"]]);
  click("rb-open-picker");
  render();
  assert.deepEqual(options(), ["remote-two/t2", "remote/t1", "t1"]);
  key("escape");
  key("g");
  assert.deepEqual(calls.slice(1), [["close", "roadboard"], ["pane.focus", { pane: "remote-two/p1" }]]);
});

test("Link session keeps matches beyond the first thirty terminals reachable", async () => {
  const { view, context, handlers, drain } = inspectorFixture({
    data: fixture().view.data,
    panes: Array.from({ length: 35 }, (_, index) => ({ terminal: `remote/t${index}`, pane: `remote/p${index}` })),
  });
  await drain();
  view.renderLinearMode = () => "list";
  view.render(context);
  handlers.get("rb-open-picker")({}, context);
  view.render(context);
  assert.ok(handlers.has("rb-pick-link-all-remote/t34"));
});

test("editing and preview stay in the inspector beside the current Map or List", async () => {
  const { view, context, key, drain, scrolls, notes, calls, handlers } = inspectorFixture();
  view.renderMapMode = () => "map";
  view.renderLinearMode = () => "list";
  notes.set("r4", noteResult("r4", "正文", "base"));
  await drain();
  for (const mode of ["map", "list"]) {
    view.switchMode(mode, context);
    view.mapPanX = -73;
    if (mode === "map") {
      view.inspectorOpen = false;
      key("o");
    } else {
      view.render(context);
      handlers.get("rb-note-body")({ click_count: 1 }, context);
      assert.equal(view.noteEdit, null);
      handlers.get("rb-note-body")({ click_count: 2 }, context);
    }
    const editor = view.noteEdit.editor;
    assert.equal(view.inspectorOpen, true);
    assert.equal(scrolls.at(-1), 1);
    assert.ok(view.render(context).contains(mode));
    assert.ok(view.renderInspector({}, [], context).contains(editor));
    editor.set_value("正文\n\n- 一");
    handlers.get("rb-note-preview")({}, context);
    assert.ok(view.render(context).contains(mode));
    assert.ok(view.renderInspector({}, [], context).contains("正文\n\n- 一"));
    handlers.get("rb-note-preview")({}, context);
    handlers.get("rb-toggle-insp")({}, context);
    assert.equal(view.inspectorOpen, true);
    assert.equal(view.noteEdit.editor, editor);
    assert.equal(view.selectedKey, "r4");
    assert.equal(view.mapPanX, -73);
    key("escape");
    key("escape");
  }
  assert.deepEqual(calls, []);
});

test("switching issues closes an untouched note but protects unsaved changes from board actions", async () => {
  const { view, context, key, drain, calls } = fixture();
  await drain();
  key("o");
  const previous = view.noteEdit.editor;
  view.selectKey("r7", context);
  await drain();
  assert.equal(previous.released, true);
  assert.equal(view.selectedKey, "r7");
  key("o");
  const node = view.note.node;
  view.noteEdit.editor.set_value("未保存");
  const folded = [...view.mapCollapsed];
  view.selectKey("r4", context);
  view.toggleMapFold("root", context);
  view.setTopicView(true, context);
  view.openAssignment(node, context);
  view.openCreate("subtask", context);
  view.startRename(node, context);
  view.requestDelete(node, context);
  view.jumpToSession({ online: true }, context);
  view.setMark(node, "Done", context);
  view.refreshSnapshot(context);
  assert.equal(view.noteEdit.editor.value(), "未保存");
  assert.equal(view.noteEdit.discard, false);
  assert.equal(view.selectedKey, "r7");
  assert.deepEqual([...view.mapCollapsed], folded);
  assert.equal(view.completedOnly, false);
  assert.equal(view.mapEdit, null);
  assert.equal(view.assignment, null);
  assert.equal(view.deleteConfirmKey, null);
  assert.deepEqual(calls, []);
});

test("O edits the entire note, isolates typing, and saves only the selected issue once", async () => {
  const { view, context, key, calls, notes, responses, drain } = fixture();
  const original = "## Description\n\n测试\n\n## Notes\n" + "- line\n".repeat(101);
  notes.set("r4", noteResult("r4", original, "base"));
  key("o");
  await drain();
  const editor = view.noteEdit.editor;
  assert.equal(editor.value(), original);
  for (const typed of ["a", "d", "n", "tab", "enter", "g", "m", "1"]) key(typed);
  assert.equal(view.mapEdit, null);
  assert.equal(view.assignment, null);
  const body = original + "更新\n";
  editor.set_value(body);
  view.selectKey("r7", context);
  assert.equal(view.selectedKey, "r4");
  assert.deepEqual(calls, []);
  responses.push(noteResult("r4", body, "next"));
  key("s", { platform: true });
  key("s", { platform: true });
  await drain();
  assert.deepEqual(calls, [["note", "r4", "--expected=base", `--body=${body}`]]);
  assert.equal(editor.released, true);
  assert.equal(view.noteEdit, null);
  assert.equal(view.note.body, body);
  assert.equal(view.note.revision, "next");
});

test("List keeps a conflicting draft and reloads the external edit after confirmed discard", async () => {
  const { view, key, notes, calls, responses, drain } = fixture();
  view.subView = "list";
  await drain();
  key("o");
  assert.equal(view.noteEdit.editor.value(), "## Description\n\n");
  view.noteEdit.editor.set_value("## Description\n\n中文");
  responses.push({ code: 1, stderr: "note changed since opening" });
  key("s", { platform: true });
  await drain();
  assert.match(view.noteEdit.error, /changed/);
  assert.equal(view.noteEdit.editor.value(), "## Description\n\n中文");
  assert.equal(view.mutating, false);
  notes.set("r4", noteResult("r4", "external", "new"));
  key("escape");
  assert.equal(view.noteEdit.discard, true);
  key("escape");
  await drain();
  assert.equal(view.noteEdit, null);
  assert.equal(view.note.body, "external");
  assert.equal(calls.length, 1);
});

test("a group gains an ID only on save and keeps the selection and its children", async () => {
  const { view, key, context, calls, responses, notes, drain } = fixture();
  view.setTaskFilter("all", context);
  const group = view.tree.root.children[0].children[0];
  view.selectKey(group.key, context);
  key("o");
  key("escape");
  assert.deepEqual(calls, []);
  key("o");
  view.noteEdit.editor.set_value("Group notes");
  const next = structuredClone(view.data);
  next.tree.chains[0].children[0].id = "r15";
  notes.set("r15", noteResult("r15", "Group notes\n", "saved"));
  responses.push(notes.get("r15"), { code: 0, stdout: JSON.stringify(next) });
  key("s", { platform: true });
  await drain();
  assert.deepEqual(calls, [["note", "--chain=Herdr 2 Migration", "--line=2",
    "--expected=Core Backend", "--body=Group notes"], ["show"]]);
  assert.equal(view.selectedKey, "r15");
  assert.equal(view.note.body, "Group notes\n");
  assert.equal(view.tree.byId.get("r15").kind, "Group");
  assert.equal(view.tree.byId.get("r15").children.length, 2);
  key("enter");
  assert.equal(view.mapEdit.afterKey, "r15");
});

test("a delayed note read cannot take focus after switching tasks or editing sample data", async () => {
  const { view, key, notes, context, drain, calls } = fixture();
  let finish;
  notes.set("r4", new Promise(resolve => { finish = resolve; }));
  key("o");
  await Promise.resolve();
  view.selectKey("r7", context);
  finish(noteResult("r4", "late", "old"));
  await drain();
  assert.equal(view.note.node.id, "r7");
  assert.equal(view.note.body, "");
  assert.equal(view.noteEdit, null);
  view.source = "sample";
  key("o");
  assert.equal(view.noteEdit, null);
  assert.deepEqual(calls, []);
});

test("pasting into Description saves images directly to Files and leaves Markdown and selection intact", async () => {
  const { view, key, context, responses, drain, calls, selectable } = inspectorFixture();
  await drain();
  key("o");
  const editor = view.noteEdit.editor;
  const body = "## Description\n\n```\n## Example\n```\n问题 🔎\n\n## Notes\nprivate\n## Description\nsecond";
  editor.set_value(body);
  const cursor = body.indexOf("🔎") + 2;
  editor.set_selected_range({ start: cursor, end: cursor });
  const file = { key: "one", name: "pasted-1.png", image: true, size: 126 };
  const files = [file, { key: "log", name: "notes.txt", size: 9 }, { ...file, key: "two", name: "pasted-2.png" }];
  responses.push({ code: 0, stdout: JSON.stringify({ id: "r4", files }) });
  editor.pasteOther();
  editor.pasteOther();
  await drain();
  assert.deepEqual(calls, [["attachments", "r4", "--paste-image"]]);
  assert.equal(editor.value(), body);
  assert.equal(editor.selected_range().start, cursor);
  view.renderAttachments({}, view.note.node);
  assert.ok([...selectable.values()].some(html => html.includes("[Image #1]")));
  assert.ok([...selectable.values()].some(html => html.includes("[Image #2]")));
  editor.set_selected_range({ start: cursor, end: body.indexOf("private") });
  editor.pasteOther();
  editor.set_selected_range({ start: body.indexOf("private"), end: body.indexOf("private") });
  editor.pasteOther();
  editor.set_selected_range({ start: body.length, end: body.length });
  editor.pasteOther();
  assert.equal(calls.length, 1);
  responses.push(noteResult("r4", body, "updated"));
  view.saveNote(context);
  await drain();
  assert.equal(calls.at(-1).at(-1), `--body=${body}`);
  assert.equal(view.data.attachments.r4[0].key, "one");
  editor.pasteOther();
  assert.equal(calls.length, 2);
});

test("an image-only paste needs no note write and Assign preserves the image and optional text on error", async () => {
  const { view, key, calls, context, responses, drain } = fixture();
  await drain();
  key("o");
  const files = [{ key: "photo", name: "photo.png", image: true, size: 512 }];
  responses.push({ code: 0, stdout: JSON.stringify({ id: "r4", files }) });
  view.noteEdit.editor.pasteOther();
  await drain();
  key("s", { platform: true });
  assert.equal(view.noteEdit, null);
  assert.deepEqual(calls, [["attachments", "r4", "--paste-image"]]);
  responses.push(projectList("remote", "alpha"));
  view.loadProjects("r4", "remote", context);
  await drain();
  view.assignment.project = "alpha";
  view.assignmentNote.set_value("look here");
  responses.push({ code: 1, stderr: "No image on the clipboard" });
  view.assignmentNote.pasteOther();
  assert.equal(view.canAssign(view.assignment), false);
  await drain();
  assert.equal(view.assignmentNote.value(), "look here");
  assert.equal(view.data.attachments.r4.length, 1);
  assert.match(view.notice.text, /No image/);
  const snapshot = structuredClone(view.data);
  responses.push({ code: 1, stderr: "Image paste failed. No issue sent." }, { code: 0, stdout: JSON.stringify(snapshot) });
  view.sendAssignment(view.assignment, context);
  await drain();
  assert.deepEqual(calls.at(-2), ["handoff", "r4", "--project", "alpha", "--machine", "remote", "--note=look here", "--attachment", "photo"]);
  assert.equal(view.assignment.project, "alpha");
  assert.equal(view.assignmentNote.value(), "look here");
});

test("files picked or dropped on an issue persist in Assign and only the reviewed keys go to the selected machine", async () => {
  const data = structuredClone(fixture().view.data);
  const paths = ["/tmp/title & 图.png", "/tmp/notes.md"];
  const files = [{ key: "first", name: "title & 图.png", size: 1024 }, { key: "second", name: "notes.md", size: 7 }];
  const { view, context, calls, responses, drain, handlers, rows, selectable } = inspectorFixture({
    data, pickFiles: async options => options.multiple ? paths : [],
  });
  const notices = [];
  view.setNotice = (kind, text) => notices.push({ kind, text });
  const render = () => view.renderInspector({}, { byNodeId: new Map(), byAddress: new Map(), byPane: new Map(), list: [] }, context);
  const result = items => ({ code: 0, stdout: JSON.stringify({ id: "r4", files: items }) });
  await drain();
  view.selectKey("r4", context);
  render();
  responses.push(result(files));
  handlers.get("rb-attach-files")({}, context);
  await drain();
  assert.deepEqual(calls.at(-1), ["attachments", "r4", "--add", ...paths]);
  render();
  assert.ok([...selectable.values()].some(html => html.includes("title &amp; 图.png")));
  responses.push(projectList("remote", "alpha"));
  view.loadProjects("r4", "remote", context);
  await drain();
  view.assignment.project = "alpha";
  assert.ok(render().contains("notes.md"));
  responses.push(result(files.slice(1)));
  handlers.get("rb-detach-first")({}, context);
  assert.equal(view.canAssign(view.assignment), false);
  await drain();
  assert.deepEqual(calls.at(-1), ["attachments", "r4", "--remove", "first"]);
  assert.equal(view.assignment.project, "alpha");
  render();
  responses.push(result(files));
  rows.findLast(row => row.name === "rb-attachments").drop({ paths: [paths[0]] }, context);
  await drain();
  assert.deepEqual(calls.at(-1), ["attachments", "r4", "--add", paths[0]]);
  const delivery = { id: "r4", project: "alpha", machine: "remote", pane_id: "t7", handed_off: true, attachments: ["first", "second"] };
  data.attachments = { r4: files };
  data.coordinator_handoffs = [{ ...delivery, node_id: "r4" }];
  responses.push({ code: 0, stdout: JSON.stringify(delivery) }, { code: 0, stdout: JSON.stringify(data) });
  view.sendAssignment(view.assignment, context);
  await drain();
  assert.deepEqual(calls.at(-2), ["handoff", "r4", "--project", "alpha", "--machine", "remote",
    "--attachment", "first", "--attachment", "second"]);
  assert.equal(notices.at(-1).kind, "ok");
  assert.match(notices.at(-1).text, /2 files delivered/);
  assert.ok(render().contains("notes.md"));
  view.selectKey("r5", context);
  assert.equal(render().contains("notes.md"), false);
});

test("a cancelled or stale file picker cannot attach to another task", async () => {
  let resolvePicker;
  const { view, context, calls, drain, handlers } = inspectorFixture({
    data: fixture().view.data, pickFiles: () => new Promise(resolve => { resolvePicker = resolve; }),
  });
  await drain();
  view.selectKey("r4", context);
  view.renderInspector({}, { byNodeId: new Map(), list: [] }, context);
  handlers.get("rb-attach-files")({}, context);
  resolvePicker(null);
  await drain();
  handlers.get("rb-attach-files")({}, context);
  view.selectKey("r7", context);
  resolvePicker(["/tmp/late.png"]);
  await drain();
  assert.deepEqual(calls, [["show"]]);
  assert.equal(view.selectedKey, "r7");
});

test("an upload failure keeps the machine, project and note for an explicit retry", async () => {
  const data = structuredClone(fixture().view.data);
  data.attachments = { r4: [{ key: "trace", name: "trace.json", size: 7 }] };
  const { view, context, calls, responses, drain } = fixture({ data });
  await drain();
  view.selectKey("r4", context);
  responses.push(projectList("remote", "alpha"));
  view.loadProjects("r4", "remote", context);
  await drain();
  view.assignment.project = "alpha";
  view.assignmentNote.set_value("Review this trace");
  responses.push({ code: 1, stderr: "roadboard: failed: dispatch rejected: Attachment transfer failed. No issue sent. Offline" },
    { code: 0, stdout: JSON.stringify(data) });
  view.sendAssignment(view.assignment, context);
  await drain();
  assert.equal(view.assignment?.machine, "remote");
  assert.equal(view.assignment.project, "alpha");
  assert.equal(view.assignmentNote.value(), "Review this trace");
  assert.equal(view.canAssign(view.assignment), true);
  assert.match(view.notice.text, /No issue sent/);
  assert.equal(calls.filter(args => args[0] === "handoff").length, 1);
  view.data.attachments.r4 = null;
  assert.equal(view.canAssign(view.assignment), false);
});

test("Assign numbers follow the displayed machine order and arrows skip offline machines", async () => {
  const { view, context, key, machines, responses, calls, drain, rows } = inspectorFixture();
  machines.splice(1, 0, { name: "offline", layout: "unavailable" });
  responses.push(projectList(null, "local"), projectList("remote", "one", "two"),
    projectList(null, "local"), projectList("remote", "one", "two"));
  key("a");
  await drain();
  view.renderInspector({}, [], context);
  assert.ok(rows.find(row => row.name === "rb-machine-local").contains("1"));
  assert.ok(rows.find(row => row.name === "rb-machine-remote-remote").contains("3"));
  key("2");
  key("9");
  key("3", { platform: true });
  key("3", { shift: true });
  assert.equal(view.assignment.machine, null);
  key("3");
  assert.equal(view.assignment.machine, "remote");
  key("down");
  assert.equal(view.assignment.project, null);
  await drain();
  key("down");
  key("j");
  assert.equal(view.assignment.project, "two");
  key("3");
  assert.equal(view.assignment.project, "two");
  key("left");
  assert.equal(view.assignment.machine, null);
  assert.equal(view.assignment.project, null);
  key("right");
  await drain();
  assert.equal(view.assignment.machine, "remote");
  assert.equal(view.assignment.project, null);
  key("up");
  assert.equal(view.assignment.project, "two");
  key("k");
  assert.equal(view.assignment.project, "one");
  assert.equal(view.selectedKey, "r4");
  assert.deepEqual(calls, [["projects"], ["projects", "--machine", "remote"],
    ["projects"], ["projects", "--machine", "remote"]]);
});

test("List assignment isolates typing and preserves notes while cycling machines", async () => {
  const { view, context, key, responses, calls, drain, scrolls } = fixture();
  view.switchMode("list", context);
  responses.push(projectList(null, "alpha", "beta"), projectList("remote", "gamma"), projectList(null, "alpha", "beta"));
  key("a");
  await drain();
  key("down");
  assert.equal(view.assignment.project, "alpha");
  view.assignmentNote.focus = () => {};
  view.assignmentNote.blur = () => {};
  key("tab");
  assert.equal(view.focusedInput, "assignmentNote");
  view.assignmentNote.set_value("2 jobs");
  for (const pressed of ["2", "j", "k", "h", "l", "left", "right", "up", "down"]) key(pressed);
  assert.equal(view.assignment.machine, null);
  assert.equal(view.assignment.project, "alpha");
  key("tab", { shift: true });
  assert.equal(view.focusedInput, null);
  key("l");
  await drain();
  assert.equal(view.assignment.machine, "remote");
  key("h");
  await drain();
  key("up");
  assert.equal(view.assignment.project, "beta");
  assert.equal(scrolls.at(-1), 1);
  assert.equal(view.assignmentNote.value(), "2 jobs");
  assert.equal(view.tree.byId.get("r4").mark, "Started");
  key("escape");
  assert.equal(view.assignment, null);
  assert.deepEqual(calls, [["projects"], ["projects", "--machine", "remote"], ["projects"]]);
});

test("Assign sends one issue to the selected machine and project, then G jumps to its exact tab", async () => {
  const data = structuredClone(fixture().view.data);
  const { view, context, key, calls, responses, drain } = fixture({
    data, panes: [{ terminal: "t1", pane: "p1" }, { terminal: "remote/t1", pane: "remote/p1" }],
  });
  await drain();
  view.selectKey("r7", context);
  view.inspectorOpen = false;
  responses.push(projectList(null, "alpha"), projectList("remote", "alpha", "beta"));
  key("a");
  await drain();
  assert.equal(view.inspectorOpen, true);
  key("down");
  key("2");
  assert.equal(view.canAssign(view.assignment), false);
  await drain();
  assert.equal(view.assignment.project, null);
  key("enter");
  assert.equal(calls.length, 3);
  key("down");
  key("down");
  key("tab");
  view.assignmentNote.set_value(" --check this ");
  const delivery = { id: "r7", machine: "remote", project: "beta", handed_off: true, pane_id: "t1" };
  data.coordinator_handoffs = [{ ...delivery, node_id: "r7" }];
  data.tree.chains[0].children[1].children[2].mark = "Started";
  responses.push({ code: 0, stdout: JSON.stringify(delivery) }, { code: 0, stdout: JSON.stringify(data) });
  key("enter", { platform: true });
  key("1");
  key("enter", { platform: true });
  await drain();
  assert.deepEqual(calls, [
    ["show"], ["projects"], ["projects", "--machine", "remote"],
    ["handoff", "r7", "--project", "beta", "--machine", "remote", "--note=--check this"], ["show"],
  ]);
  assert.equal(view.tree.byId.get("r7").mark, "Started");
  assert.equal(view.assignment, null);
  assert.equal(view.selectedKey, "r7");
  key("g");
  assert.deepEqual(calls.slice(-2), [["close", "roadboard"], ["pane.focus", { pane: "remote/p1" }]]);
});

test("Map assignment rejects stale project lists, offline targets and drafts for other issues", async () => {
  const { view, context, key, calls, responses, drain, machines } = fixture();
  let finishLocal;
  responses.push(new Promise(resolve => { finishLocal = resolve; }), projectList("remote", "remote-only"));
  key("a");
  const old = view.assignment;
  view.loadProjects("r4", "remote", context);
  finishLocal(projectList(null, "local-only"));
  await drain();
  assert.equal(view.assignment.projects[0].slug, "remote-only");
  view.assignment.project = "remote-only";
  view.sendAssignment(old, context);
  machines[1].layout = "unavailable";
  key("enter", { platform: true });
  machines[1].layout = "ready";
  const draft = view.assignment;
  view.selectKey("r7", context);
  assert.equal(view.assignment, null);
  view.sendAssignment(draft, context);
  responses.push(projectList("other", "alpha"));
  key("a");
  await drain();
  assert.match(view.assignment.error, /verify/);
  key("escape");
  assert.equal(view.assignment, null);
  assert.deepEqual(calls, [["projects"], ["projects", "--machine", "remote"], ["projects"]]);
});

test("a failed local assignment refreshes the issue without retrying or marking started", async () => {
  const { view, context, key, calls, responses, drain } = fixture();
  view.selectKey("r7", context);
  responses.push(projectList(null, "alpha"), { code: 1, stderr: "timeout" },
    { code: 0, stdout: JSON.stringify(view.data) });
  key("a");
  await drain();
  view.assignment.project = "alpha";
  key("enter", { platform: true });
  await drain();
  assert.equal(view.mutating, false);
  assert.equal(view.tree.byId.get("r7").mark, "Ready");
  assert.match(view.notice.text, /timeout/);
  assert.deepEqual(calls, [["projects"], ["handoff", "r7", "--project", "alpha"], ["show"]]);
});

test("a sidebar issue opens a hidden task ahead of the focused agent without changing the saved filter", async () => {
  const storage = new Map([["roadboard.task-filter", "hide-done"]]);
  const { view, calls, drain } = fixture({
    data: structuredClone(fixture().view.data), storage, issue: "r5", focus: { terminal: "t1" },
    agents: [{ address: "t1", pane: "p1" }],
    terminals: [{ address: "t1", labels: { roadboard_node_id: "r10" } }],
  });
  await drain();
  assert.equal(view.selectedKey, "r5");
  assert.ok(view.visibleLinearTasks([]).some(task => task.id === "r5"));
  assert.equal(storage.get("roadboard.task-filter"), "hide-done");
  assert.deepEqual(calls, [["show"]]);
});

test("a remote agent's exact label reveals a completed task and refresh respects manual navigation", async () => {
  const data = finishFirstTopic(fixture().view);
  const { view, calls, context, responses, scrolls, drain } = fixture({
    data, focus: { terminal: "remote/t1", pane: "remote/p1" },
    agents: [{ address: "t1", pane: "p1" }, { address: "remote/t1", pane: "remote/p1" }],
    terminals: [
      { address: "t1", labels: { roadboard_node_id: "r10" } },
      { address: "remote/t1", labels: { roadboard_node_id: "r6" } },
    ],
  });
  await drain();
  assert.equal(view.selectedKey, "r6");
  assert.equal(view.completedOnly, true);
  assert.equal(view.collapsedGroups.has("Done"), false);
  assert.equal(scrolls.at(-1), 4);
  assert.deepEqual(calls, [["show"]]);
  view.selectKey("r1", context);
  responses.push({ code: 0, stdout: JSON.stringify(data) });
  view.refreshSnapshot(context);
  await drain();
  assert.equal(view.selectedKey, "r1");
});

test("unlinked sessions restore the map, folds, topic, inspector and selection across topic reordering", async () => {
  const data = structuredClone(fixture().view.data);
  const first = fixture({ data });
  await first.drain();
  first.view.switchMode("map", first.context);
  first.view.setTopicView(false, first.context, 0);
  first.view.toggleMapFold("r4", first.context);
  first.view.selectKey("r8", first.context);
  first.view.inspectorOpen = false;
  first.view.mapZoom = 0.8;
  first.view.mapPanX = -465;
  first.view.mapPanY = -180;
  first.view.close();
  data.tree.chains.reverse();
  const second = fixture({ data, storage: first.storage, focus: { terminal: "unlinked" } });
  await second.drain();
  assert.equal(second.view.subView, "map");
  assert.equal(second.view.selectedKey, "r8");
  assert.equal(second.view.chainIdx, 1);
  assert.equal(second.view.inspectorOpen, false);
  assert.deepEqual(second.children("r4"), []);
  assert.deepEqual([second.view.mapZoom, second.view.mapPanX, second.view.mapPanY], [0.8, -465, -180]);
});

test("manual session links override the last topic and expand the whole path, then G dismisses before jumping", async () => {
  const data = fixture().view.data;
  const first = fixture({ data });
  await first.drain();
  first.view.switchMode("map", first.context);
  first.view.toggleMapFold("r4", first.context);
  first.view.setTopicView(false, first.context, 1);
  first.view.linkSessionToNode(first.view.tree.byId.get("r6"), { address: "server/t2", pane: "server/p2" }, first.context);
  first.view.close();
  const next = fixture({
    data, storage: first.storage, focus: { terminal: "t1", shown: "server/t2" },
    panes: [{ terminal: "server/t2", pane: "server/p2" }],
  });
  await next.drain();
  assert.equal(next.view.selectedKey, "r6");
  assert.equal(next.view.chainIdx, -1);
  assert.ok(next.children("r4").includes("r6"));
  next.key("g");
  assert.deepEqual(next.calls, [["show"], ["close", "roadboard"], ["pane.focus", { pane: "server/p2" }]]);
});

test("handoffs resolve by exact pane, Escape cancels a draft before closing the overlay", async () => {
  const data = structuredClone(fixture().view.data);
  data.coordinator_handoffs.push({ node_id: "r10", machine: "remote", pane_id: "p2" });
  const { view, calls, key, drain } = fixture({
    data, focus: { pane: "remote/p2" }, panes: [
      { terminal: "t2", pane: "p2" }, { terminal: "remote/t2", pane: "remote/p2" },
    ],
  });
  await drain();
  assert.equal(view.selectedKey, "r10");
  key("m");
  key("tab");
  key("escape");
  assert.equal(view.mapEdit, null);
  assert.deepEqual(calls, [["show"]]);
  key("escape");
  assert.deepEqual(calls, [["show"], ["close", "roadboard"]]);
});

test("linear list orders active topics and branches DFS-first and defers parents with pending subtasks", () => {
  const { view } = fixture();
  view.data = {
    path: "~/roadmap.md",
    coordinator_handoffs: [],
    tree: {
      chains: [
        {
          title: "Untouched Backlog",
          line: 1,
          children: [
            {
              id: "u1", kind: "Task", mark: "Open", line: 2, text: "Unstarted epic",
              children: [
                { id: "u2", kind: "Task", mark: "Open", line: 3, text: "Unstarted leaf", children: [] },
              ],
            },
          ],
        },
        {
          title: "Paused Reading",
          line: 5,
          children: [
            { id: "p0", kind: "Task", mark: "Done", line: 6, text: "Finished chapter", children: [] },
            { id: "p1", kind: "Task", mark: "Open", line: 7, text: "Next chapter", children: [] },
          ],
        },
        {
          title: "Queued Topic",
          line: 9,
          children: [
            { id: "q0", kind: "Task", mark: "Ready", line: 10, text: "Queued item", children: [] },
            { id: "q1", kind: "Task", mark: "Open", line: 11, text: "Follow-up item", children: [] },
          ],
        },
        {
          title: "Active Topic",
          line: 13,
          children: [
            {
              id: null, kind: "Group", mark: null, line: 14, text: "Cold Group",
              children: [
                { id: "a1", kind: "Task", mark: "Open", line: 15, text: "Cold leaf", children: [] },
              ],
            },
            {
              id: null, kind: "Group", mark: null, line: 16, text: "Hot Group",
              children: [
                {
                  id: "a2", kind: "Task", mark: "Open", line: 17, text: "Outer umbrella",
                  children: [
                    {
                      id: "a3", kind: "Task", mark: "Open", line: 18, text: "Inner umbrella",
                      children: [
                        { id: "a4", kind: "Task", mark: "Started", line: 19, text: "Running leaf", children: [] },
                        { id: "a5", kind: "Task", mark: "Open", line: 20, text: "Hot sibling leaf", children: [] },
                      ],
                    },
                  ],
                },
                {
                  id: "a6", kind: "Task", mark: "Open", line: 21, text: "Ready-to-close parent",
                  children: [
                    { id: "a7", kind: "Task", mark: "Done", line: 22, text: "Completed subtask", children: [] },
                    { id: "a8", kind: "Task", mark: "Cancelled", line: 23, text: "Dropped subtask", children: [] },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  };
  view.rebuildTree();

  const openGroup = view.linearGroups([]).find(g => g.state.key === "Open");
  assert.deepEqual(
    Array.from(openGroup.tasks, t => t.id),
    [
      // Active topic (tier 0): actionable leaves/unblocked parents first, hot branch before cold branch
      "a5", // hot sibling leaf under Started a4
      "a6", // parent whose children are all Done/Cancelled -> no pending subtasks, ready to close
      "a1", // cold group leaf inside Active Topic
      // Active topic (tier 0): containers with pending subtasks in bottom-up post-order DFS
      "a3", // inner umbrella before outer umbrella
      "a2", // outer umbrella after inner umbrella
      // Queued topic (tier 1)
      "q1",
      // Paused topic with prior Done work (tier 2)
      "p1",
      // Completely unstarted topic (tier 3): leaf before container
      "u2",
      "u1",
    ]
  );

  // Map view preserves original roadmap topic ordering
  assert.deepEqual(
    Array.from(view.tree.openChains, c => c.text),
    ["Untouched Backlog", "Paused Reading", "Queued Topic", "Active Topic"]
  );
});

test("Started list puts leaf tasks ahead of enclosing parent tasks and j/k follows DFS order", () => {
  const { view, context, key } = fixture();
  view.switchMode("list", context);
  const startedGroup = view.linearGroups([]).find(g => g.state.key === "Started");
  assert.deepEqual(Array.from(startedGroup.tasks, t => t.id), ["r6", "r4"]);

  const visible = view.visibleLinearTasks([]);
  view.selectKey(visible[0].key, context);
  key("j");
  assert.equal(view.selectedKey, visible[1].key);
  key("k");
  assert.equal(view.selectedKey, visible[0].key);
});
