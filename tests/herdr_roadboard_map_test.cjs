const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(path.join(__dirname, "../config/herdr2/herdr-app/mods/roadboard/main.js"), "utf8")
  .replace(/^import \{[^}]*\} from "[^"]+";$/gm, "")
  .replace("export default class RoadboardView", "class RoadboardView");

function fixture() {
  let checking = true;
  const calls = [];
  const responses = [];
  const pending = [];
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
        set_value(value) { text = value; events.change({}, context); },
        value: () => text,
        set_selected_range(range) { this.selection = range; },
        focus: () => events.focus({}, context),
        blur: () => events.blur({}, context),
        submit: () => events.submit({}, context),
      };
    },
  };
  const View = vm.runInNewContext(`${source}\nRoadboardView`, {
    View: class {}, InputState, checking: () => checking, props: () => ({ view: "map" }),
    home: () => "/home/test", readTextFile: async () => "",
    exec: async (_bin, args) => { calls.push(Array.from(args)); return responses.shift(); },
    collectLiveSessions: () => [], resolveTaskSessions: () => [{ online: true }],
    focusSession: () => calls.push(["focus"]),
  });
  const view = new View();
  view.init({}, context);
  checking = false;
  view.source = "live snapshot";
  view.mapSize = { width: 610, height: 310 };
  view.selectKey("r4", context);
  const key = (key, modifiers = {}) => view.onKey({ key, modifiers }, context);
  const children = id => Array.from(view.mapLayout().boxes.find(box => box.node.key === id).children, child => child.node.key);
  const drain = async () => { while (pending.length) await pending.shift(); };
  return { view, context, key, calls, responses, drain, children };
}

test("Enter previews a sibling after the subtree and selects the saved ID", async () => {
  const { view, key, children, calls, responses, drain } = fixture();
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
  assert.deepEqual(children("r4"), ["map-draft", "r5", "r6", "r7"]);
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
  assert.deepEqual(children(groupKey), ["r1", "r2", "map-draft"]);
});

test("adding above a collapsed group preserves its fold when the line number changes", async () => {
  const { view, context, key, children, responses, drain } = fixture();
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

function sidebarFixture(spaces, panes = [], onSleep = () => {}) {
  const sidebar = fs.readFileSync(path.join(__dirname, "../config/herdr2/herdr-app/mods/my-sheet-side/main.js"), "utf8")
    .replace(/^import \{[^}]*\} from "[^"]+";$/gm, "")
    .replace("export default class SheetSide", "class SheetSide");
  const calls = [];
  const pending = [];
  const context = {
    spawn: callback => pending.push(callback(context)),
    sleep: async () => onSleep(),
  };
  const SheetSide = vm.runInNewContext(`${sidebar}\nSheetSide`, {
    View: class {}, spaces: () => spaces, panes: () => panes,
    run: (name, args) => calls.push([name, { ...args }]),
  });
  const view = new SheetSide();
  return { view, calls, open: () => view.openRoadboard(context), drain: () => Promise.all(pending) };
}

test("opening from a remote space only reuses a local Roadboard pane", async () => {
  const { open, calls, drain } = sidebarFixture([
    { machine: "remote", active: true, tabs: [{ id: "remote/tab" }] },
    { machine: null, tabs: [{ id: "tab" }] },
  ], [
    { mod: "roadboard", tab: "remote/tab", pane: "remote/board" },
    { mod: "roadboard", tab: "tab", pane: "board" },
  ]);
  open();
  await drain();
  assert.deepEqual(calls, [["pane.focus", { pane: "board" }]]);
});

test("a remote Roadboard never steals a new tab from the last local project", async () => {
  const { view, open, calls, drain } = sidebarFixture([
    { machine: "remote", active: true, tabs: [{ id: "remote/tab" }] },
    { id: "other", machine: null, folder: "/home/test/.herdr-projects/other", tabs: [] },
    { id: "project", machine: null, folder: "/home/test/.herdr-projects/test", tabs: [] },
    { id: "tui", machine: null, folder: "/home/test/.herdr-projects/test", name: "Herdr TUI", tabs: [] },
  ], [{ mod: "roadboard", tab: "remote/tab", pane: "remote/board" }]);
  view.lastLocalSpace = "tui";
  open();
  open();
  await drain();
  assert.deepEqual(calls, [["tab.new", { space: "project", name: "Roadboard", mod: "roadboard" }]]);
});

test("the current local space takes precedence over a previously used one", async () => {
  const { view, open, calls, drain } = sidebarFixture([
    { machine: null, id: "last", tabs: [] },
    { machine: null, id: "active", active: true, tabs: [] },
  ]);
  view.lastLocalSpace = "last";
  open();
  await drain();
  assert.equal(calls[0][1].space, "active");
});

test("with only remote spaces the sidebar waits for a local space before creating the tab", async () => {
  const spaces = [{ machine: "remote", active: true, tabs: [] }];
  const { open, calls, drain } = sidebarFixture(spaces, [], () => {
    if (spaces.length === 1) spaces.push({ id: "local", machine: null, tabs: [] });
  });
  open();
  await drain();
  assert.deepEqual(calls, [
    ["space.new", { machine: "", name: "Roadboard" }],
    ["tab.new", { space: "local", name: "Roadboard", mod: "roadboard" }],
  ]);
});

test("linear list orders active topics and branches DFS-first and defers parents with pending subtasks", () => {
  const { view } = fixture();
  view.data = {
    path: "/tmp/roadmap.md",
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
      "a5", // hot sibling leaf under Started a4
      "a6", // parent whose children are all Done/Cancelled -> no pending subtasks, ready to close
      "a1", // cold group leaf inside Active Topic
      "a3", // inner umbrella before outer umbrella
      "a2", // outer umbrella after inner umbrella
      "q1", // Queued topic (tier 1)
      "p1", // Paused topic with prior Done work (tier 2)
      "u2", // Unstarted topic (tier 3): leaf before container
      "u1",
    ]
  );

  // Map view preserves original roadmap topic ordering
  assert.deepEqual(
    Array.from(view.tree.root.children, c => c.text),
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
