const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const mods = path.join(__dirname, "../config/herdr2/herdr-app/mods");
const source = fs.readFileSync(path.join(mods, "my-picker/main.js"), "utf8");
const labels = fs.readFileSync(path.join(mods, "my-sheet-side/tab-labels.js"), "utf8").replaceAll("export ", "");
const picker = source.replace(/^import .*;$/gm, "").replace("export default class Picker", "class Picker");

function fixture() {
  const tab = { id: "tab2", name: "2", named: false, active: true };
  const space = { name: "Workspace", id: "space", tabs: [tab], status: "idle", active: true };
  const program = { key: "claude", name: "Claude Code", agent: true };
  const agent = { tab: tab.id, address: "t2", pane: "p2", title: "⏳ Herdr.app chat view 插件", program };
  const terminal = { address: "t2", state: "live", cwd: "/home/test/.herdr-projects/demo-app" };
  const allAgents = [agent];
  const allPanes = [{ tab: tab.id, terminal: agent.address, title: agent.title, program }];
  const allTerminals = [terminal];
  const events = {};
  const calls = [];
  const context = { notify() {}, spawn() {}, timer: { after() {} }, focus_handle() {} };
  let query = "";
  const Picker = vm.runInNewContext(`${labels}\n${picker}\nPicker`, {
    View: class {},
    InputState: { new: () => ({
      on: (name, callback) => { events[name] = callback; },
      value: () => query,
      focus() {},
    }) },
    spaces: () => [space],
    agents: () => allAgents,
    terminals: () => allTerminals,
    panes: () => allPanes,
    props: () => ({ overlay: "my-picker" }),
    closeOverlay: name => calls.push(["close", name]),
    run: (name, args) => calls.push([name, { ...args }]),
  });
  const view = new Picker();
  view.init({}, context);
  function search(text) {
    query = text;
    events.change({}, context);
    return Array.from(view.rows().filter(row => row.kind === "ctx"));
  }
  const submit = () => events.submit({}, context);
  return { tab, space, agent, terminal, allAgents, allPanes, allTerminals, search, submit, calls };
}

test("an unnamed tab uses its visible session title and Enter selects the original tab", () => {
  const { search, submit, calls, tab } = fixture();
  assert.equal(search("")[0].displayName, "Herdr.app chat view 插件");
  for (const query of ["chat view", "CHAT VIEW", "插件", "2", "Claude Code", "Workspace", "Demo App", "demo-app", "Demo App chat view"]) {
    assert.equal(search(query)[0]?.ctx.id, tab.id, query);
  }
  submit();
  assert.deepEqual(calls, [["close", "my-picker"], ["tab.select", { id: tab.id }]]);
  assert.equal(tab.name, "2");
});

test("custom tab names take priority while live titles and pane aliases remain searchable", () => {
  const { tab, agent, terminal, allPanes, search } = fixture();
  Object.assign(tab, { named: true, name: "My work" });
  agent.pane_name = "Review pane";
  terminal.name = "Agent one";
  terminal.labels = { hp_project: "other-work" };
  for (const query of ["My work", "Review pane", "chat view", "Agent one", "Other Work"]) {
    assert.equal(search(query)[0]?.displayName, "My work", query);
  }
  agent.title = "New live title";
  allPanes[0].title = agent.title;
  assert.equal(search("New live")[0].ctx.id, tab.id);
  assert.equal(search("chat view").length, 0);
});

test("every pane in a quiet space is searchable once and remote tab IDs stay qualified", () => {
  const { tab, space, agent, allPanes, allAgents, search, submit, calls } = fixture();
  space.status = null;
  tab.id = "remote/tab2";
  agent.tab = tab.id;
  allPanes[0].tab = tab.id;
  allAgents.push({ ...agent, address: "remote/t3", pane: "remote/p3", title: "Second agent" });
  allPanes.push({ tab: tab.id, terminal: "remote/t3", title: "Second agent", program: agent.program });
  assert.equal(search("").length, 0);
  assert.equal(search("Second agent").length, 1);
  submit();
  assert.deepEqual(calls.at(-1), ["tab.select", { id: "remote/tab2" }]);
});

test("shell and mod panes remain reachable without an agent", () => {
  const { tab, allAgents, allPanes, search } = fixture();
  allAgents.length = 0;
  allPanes[0] = { tab: tab.id, name: "Local shell", title: "Shell window", terminal: "t2" };
  allPanes.push({ tab: tab.id, title: "Notes panel", terminal: null });
  assert.equal(search("Local shell")[0]?.ctx.id, tab.id);
  assert.equal(search("Notes panel")[0]?.ctx.id, tab.id);
  assert.equal(search("missing").length, 0);
});
