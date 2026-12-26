import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, appHome, exec, home, terminals, panes, focused, spaces, openOverlay, run, shared, setShared, setAgentOrder, window, layoutOptions } from "herdr";
import { openSessionLink, PROJECT_ORDER } from "./menus.js";
import { agentCliName, clean, paneAgentLabel, singleSessionLabel, tabDisplayName, terminalProject } from "./tab-labels.js";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
export const groupedBySpace = () => shared("agents.sort") !== "priority";

function savedProjectOrder() {
  const order = shared(PROJECT_ORDER);
  return Array.isArray(order) ? order.filter(id => typeof id === "string") : [];
}

function moveProject(groups, from, to) {
  if (from === to) return;
  const visible = new Set(groups.filter(group => !group.isManual).map(group => group.id));
  if (!visible.has(from) || !visible.has(to)) return;
  const order = [...new Set([...savedProjectOrder(), ...visible])];
  const moved = [...visible];
  const target = moved.indexOf(to);
  moved.splice(moved.indexOf(from), 1);
  moved.splice(target, 0, from);
  let next = 0;
  setShared(PROJECT_ORDER, order.map(id => visible.has(id) ? moved[next++] : id));
}

function insidePath(candidate, root) {
  if (!candidate || !root) return false;
  const c = candidate.replace(/\/+$/, "");
  const r = root.replace(/\/+$/, "");
  return c === r || c.startsWith(`${r}/`);
}

function shortMachineTag(machine) {
  if (!machine) return "";
  return machine.split("-")[0] || machine;
}

function prettySlug(slug, catalog) {
  const hit = catalog.find(p => p.slug === slug);
  if (hit) return hit.name;
  if (!slug || slug.startsWith("zz-")) return "Sessions";
  return slug.replace(/_/g, "-").split("-").filter(Boolean)
    .map(w => w[0].toUpperCase() + w.slice(1)).join(" ") || slug;
}

function classifyNativeAgent(agent, term, catalog) {
  const machine = agent.address.includes("/") ? agent.address.split("/")[0] : null;
  const labels = term?.labels ?? {};
  const cwd = term?.cwd || "";
  let slug = terminalProject(term);
  if (!slug && cwd) {
    const hit = catalog.find(p => insidePath(cwd, p.home))
      || catalog.find(p => (p.repos ?? []).some(r => insidePath(cwd, r)));
    if (hit) slug = hit.slug;
  }
  const isManual = !slug || slug.startsWith("zz-");
  const projectSlug = isManual ? "zz-sessions" : slug;
  const projectName = isManual ? "Sessions" : prettySlug(slug, catalog);
  const coord = labels.hp_role === "coordinator" || /^hpc-/.test(term?.name || "");
  return {
    machine,
    machineTag: shortMachineTag(machine),
    projectSlug,
    projectName,
    isManual,
    rank: coord ? 0 : 1,
  };
}

function labelsFor(list) {
  const leads = new Map();
  for (const pane of panes()) {
    if (!pane.terminal) continue;
    const lead = leads.get(pane.tab);
    if (!lead || (!lead.program?.agent && (pane.program?.agent || (!lead.focused && pane.focused)))) leads.set(pane.tab, pane);
  }
  const tabs = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, tab]));
  const counts = new Map();
  for (const a of list) counts.set(a.tab, (counts.get(a.tab) ?? 0) + 1);
  const labels = new Map();
  const seen = new Map();
  for (const a of list) {
    const tab = tabs.get(a.tab);
    const many = counts.get(a.tab) > 1;
    const lead = many ? a : leads.get(a.tab);
    const program = lead?.program?.name;
    const live = clean(lead?.title);
    const path = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
    const telling = live && live !== (lead?.terminal ?? lead?.address) && live !== program && !path && !live.includes("@") && live.toLowerCase() !== lead?.program?.key;
    const label = tab ? ((tab.name === program || !tab.named || many) && telling ? live : tab.name) : a.title || a.program?.name || "";
    const detail = /^\d+$/.test(label) ? null : label;
    const key = JSON.stringify([a.space_name, detail]);
    seen.set(key, (seen.get(key) ?? 0) + 1);
    labels.set(a.address, { label, detail, key });
  }
  for (const entry of labels.values()) {
    if (entry.detail === null && seen.get(entry.key) > 1) entry.detail = entry.label;
  }
  return labels;
}

function age(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function appIcon(program, size, t) {
  if (!program?.icon) return null;
  return program.tint
    ? svg(program.icon).size(size).flex_none().text_color(t.foreground)
    : image(program.icon).size(size).flex_none();
}

function indexBoard(snapshot) {
  const byId = new Map();
  const bySession = new Map();
  const visit = (nodes, topic) => {
    for (const node of nodes ?? []) {
      if (node.kind === "Task" && node.id) {
        const task = { id: node.id, label: `${topic} › ${node.text}` };
        byId.set(node.id, task);
        for (const session of snapshot.links?.sessions?.[node.id] ?? []) {
          if (!bySession.has(session)) bySession.set(session, []);
          bySession.get(session).push(task);
        }
      }
      visit(node.children, topic);
    }
  };
  for (const chain of snapshot.tree.chains) visit(chain.children, chain.title);
  const messages = new Map();
  for (const source of snapshot.links?.sources ?? []) {
    if (!source.url?.startsWith("https://")) continue;
    const label = [source.chat, source.title, source.sender].filter(Boolean).join(" · ").replace(/\s+/g, " ");
    const message = { url: source.url, label: label || source.url };
    for (const target of source.targets ?? []) {
      if (!messages.has(target)) messages.set(target, []);
      messages.get(target).push(message);
    }
  }
  return { byId, bySession, messages };
}

function sessionLinks(board, terminals) {
  const linked = new Map();
  if (!board) return linked;
  for (const term of terminals) {
    const session = `hc:${term.address}:${term.created_ms}`;
    const label = board.byId.get(term.labels?.roadboard_node_id);
    let tasks = board.bySession.get(session) ?? [];
    if (label && !tasks.includes(label)) tasks = [label, ...tasks];
    const direct = board.messages.get(session) ?? [];
    if (!tasks.length && !direct.length) continue;
    const messages = direct.concat(tasks.flatMap(task => board.messages.get(task.id) ?? []));
    linked.set(term.address, { tasks, messages });
  }
  return linked;
}

function mark(t, status, compact = false) {
  if (compact) {
    if (status === "blocked") return h_flex().h(18).px(4).flex_none().items_center().justify_center().rounded(5)
      .bg(t.blocked + "26").text_color(t.blocked).text_size(10.5).font_semibold().child("!");
    const slot = h_flex().w(14).flex_none().items_center().justify_center();
    if (status === "working") return slot.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900));
    const dot = div().size(7).rounded_full();
    if (status === "idle") return slot.child(dot.border(1.5).border_color(t.idle ?? t.dim));
    return status === "done" ? slot.child(dot.bg(t.done)) : slot;
  }

  if (status === "blocked") {
    return h_flex().h(16).px(5).gap(3).flex_none().items_center().rounded(4)
      .bg(t.blocked + "24").text_color(t.blocked).text_size(10).font_semibold()
      .child(div().size(5).rounded_full().bg(t.blocked).flex_none())
      .child("requires");
  }
  if (status === "working") {
    return h_flex().h(16).px(5).gap(3).flex_none().items_center().rounded(4)
      .bg(t.working + "1f").text_color(t.working).text_size(10).font_medium()
      .child(svg("mods/workspace-chrome/spinner.svg").size(10).text_color(t.working).spin(900).flex_none())
      .child("running");
  }
  if (status === "done") {
    return h_flex().h(16).px(5).gap(3).flex_none().items_center().rounded(4)
      .bg(t.done + "1f").text_color(t.done).text_size(10).font_medium()
      .child(div().size(5).rounded_full().bg(t.done).flex_none())
      .child("done");
  }
  if (status === "idle") {
    const color = t.idle ?? t.dim;
    return h_flex().h(16).px(4).gap(3).flex_none().items_center().rounded(4)
      .text_color(color).text_size(10)
      .child(div().size(5).rounded_full().border(1.5).border_color(color).flex_none())
      .child("idle");
  }
  return h_flex().w(14).flex_none();
}

// Agent address -> helpers folded (true) or shown (false), as the person last chose. Read fresh
// each time: several copies of this mod share the store, and none may write over another's click.
function helperChoices() {
  try {
    const value = JSON.parse(localStorage.getItem("helpers.folded") ?? "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
const saveHelperChoices = choices => localStorage.setItem("helpers.folded", JSON.stringify(choices));

export class AgentList {
  constructor(cx, persist) {
    this.persist = persist;
    this.idleOpen = localStorage.getItem("idle.open") === "true";
    this.folded = new Set();
    this.foldedTabs = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    this.catalog = [];
    this.catalogLoading = false;
    try {
      const cached = JSON.parse(localStorage.getItem("projects.catalog") ?? "[]");
      if (Array.isArray(cached)) this.catalog = cached;
    } catch {}

    if (persist) {
      this.refreshBoard(cx);
      cx.timer.after(80, cx => this.refreshCatalog(cx));
      cx.timer.every(30000, cx => {
        if (!window()?.visible) return;
        if (agents().length) cx.notify();
        this.refreshCatalog(cx);
      });
    }
  }

  refreshCatalog(cx) {
    if (this.catalogLoading) return;
    this.catalogLoading = true;
    cx.spawn(async cx => {
      try {
        const script = `${appHome()}/mods/my-sheet-side/project-catalog.py`;
        const result = await exec("python3", [script], { timeout: 3000 });
        if (result.code !== 0) return;
        const catalog = JSON.parse(result.stdout);
        if (!Array.isArray(catalog) || JSON.stringify(this.catalog) === JSON.stringify(catalog)) return;
        this.catalog = catalog;
        cx.notify();
        localStorage.setItem("projects.catalog", JSON.stringify(catalog));
      } catch {} finally {
        this.catalogLoading = false;
      }
    });
  }

  refreshBoard(cx) {
    const revision = shared("roadboard.changed");
    if (this.boardLoading || (this.boardRevision === revision && Date.now() - this.boardReadAt < 30000)) return;
    this.boardLoading = true;
    this.boardRevision = revision;
    this.boardReadAt = Date.now();
    cx.spawn(async next => {
      try {
        const result = await exec(`${home()}/.local/bin/roadboard`, ["show"], { timeout: 4000 });
        if (result.code !== 0 || revision !== shared("roadboard.changed")) return;
        this.board = indexBoard(JSON.parse(result.stdout));
        next.notify();
      } catch {} finally {
        this.boardLoading = false;
        if (revision !== shared("roadboard.changed")) this.refreshBoard(next);
      }
    });
  }

  linkIcons(t, key, addresses = [key]) {
    const entries = addresses.map(address => this.links.get(address)).filter(Boolean);
    const slot = h_flex().min_w(16).h(18).gap(2).flex_none().items_center();
    if (!entries.length) return slot;
    const tasks = [...new Set(entries.flatMap(entry => entry.tasks))];
    const messages = new Map();
    for (const entry of entries) {
      for (const message of entry.messages) messages.set(message.url, message);
    }
    const button = (kind, title, links, icon) => {
      const tip = links.map(link => link.id ? `${link.id} · ${link.label}` : link.label).join("\n");
      return h_flex().id(`agent-${kind}-${key}`).w(16).h(18).flex_none().items_center().justify_center()
        .rounded(4).cursor_pointer().text_color(t.dim).hover(style => style.bg(t.selected).text_color(t.foreground))
        .accessibility_label(`Open ${title} · ${tip}`).tooltip(`${title}\n${tip}`)
        .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
        .on_click((_event, cx) => {
          cx.stop_propagation();
          if (links.length === 1) return openSessionLink(links[0], cx);
          openOverlay({ mod: "my-sheet-side", kind: "popup", width: 340, height: Math.min(300, links.length * 31 + 10),
            props: { menu: "links", links } });
        })
        .child(icon);
    };
    return slot
      .when(messages.size > 0, row => row.child(button("lark", "Lark Msg", [...messages.values()],
        svg("custom-icons/lark.svg").w(12).h(10).flex_none())))
      .when(tasks.length > 0, row => row.child(button("board", "Roadboard", tasks,
        svg("custom-icons/list-checks.svg").size(13).flex_none())));
  }

  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const status = a.status === "done" ? "idle" : a.status;
      const previous = this.changed[a.address];
      if ((previous?.s ?? previous?.status) === status) continue;
      this.changed[a.address] = { s: status, at: now };
      dirty = true;
    }
    if (!dirty) return;
    const addresses = new Set(list.map(a => a.address));
    for (const [address, entry] of Object.entries(this.changed)) {
      if (!addresses.has(address) && now - entry.at > 30 * 86400000) {
        delete this.changed[address];
      }
    }
    // A fold outlives its agent only as long as the agent's age record does.
    if (this.persist) {
      const choices = helperChoices();
      const stale = Object.keys(choices).filter(a => !addresses.has(a) && !(a in this.changed));
      if (stale.length) { for (const a of stale) delete choices[a]; saveHelperChoices(choices); }
    }
    if (this.persist) localStorage.setItem("agents.changed", JSON.stringify(this.changed));
  }

  row(t, a, { label, detail }, members, now, byPriority, folded, forced, isCoord = false) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 14, t);
    const title = byPriority ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`agent-${a.address}`).h(24).px(6).gap(5).rounded(6).flex_none().items_center().text_size(12.5)
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, detail, isCoord ? "coordinator" : null, machine].filter(Boolean).join(" · "))
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count === 2 && a.tab) {
          cx.stop_propagation();
          run("pane.focus", { pane: a.pane });
          run("tab.rename", { id: a.tab });
        }
      })
      .on_click(e => {
        if (e?.click_count >= 2) return;
        run("pane.focus", { pane: a.pane });
      })
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).max_w(byPriority && detail ? 112 : 200).truncate()
          .text_color(byPriority && a.status === "idle" && !a.focused && !isCoord ? t.muted : t.foreground)
          .when(a.focused || isCoord, el => el.font_medium())
          .child(title))
        .when(isCoord, el => el.child(div().px(4).h(15).flex_none().rounded(4).bg(t.hover).text_size(9.5).text_color(t.muted).child("coord")))
        .when(byPriority && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine) && byPriority, el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration))
      .child(mark(t, a.status, false))
      .when(this.links.size > 0, row => row.child(this.linkIcons(t, a.address)));
  }

  tabRow(t, groupId, tabEntry, open, isActiveTab, topState) {
    const { tabId, name, panes: tabMembers } = tabEntry;
    const toggle = (e, cx) => {
      cx.stop_propagation();
      if (open) this.foldedTabs.add(tabId);
      else this.foldedTabs.delete(tabId);
      cx.notify();
    };
    return h_flex().id(`tab-row-${groupId}-${tabId}`).relative().mt(2).h(24).pl(6).pr(6).gap(4).rounded(6).flex_none().items_center().text_size(12.5)
      .when(isActiveTab && !open, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip(name)
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count === 2) {
          cx.stop_propagation();
          run("tab.select", { id: tabId });
          run("tab.rename", { id: tabId });
        }
      })
      .on_click(e => {
        if (e?.click_count >= 2) return;
        run("tab.select", { id: tabId });
      })
      .when(isActiveTab && open, el => el.child(div().absolute().left(1).top(6).w(2).h(12).rounded_full().bg(t.accent)))
      .child(h_flex().id(`tab-fold-${groupId}-${tabId}`).size(16).flex_none().items_center().justify_center().rounded(4)
        .text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click(toggle)
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11)))
      .child(div().flex_1().min_w(0).truncate().font_medium().text_color(t.foreground).child(name))
      .when(tabMembers.length > 1, el => el.child(
        h_flex().h(15).px(4).flex_none().items_center().rounded(4).bg(t.hover).text_size(10).text_color(t.dim).child(String(tabMembers.length))))
      .when(!open && topState && topState !== "idle", el => el.child(mark(t, topState, true)))
      .when(!open && this.links.size > 0, row => row.child(this.linkIcons(t, `tab-${tabId}`, tabMembers.map(member => member.agent.address))));
  }

  paneRow(t, a, tabName, term, members, now, folded, forced, isCoord = false, lastInTab = true) {
    const toggle = (_e, cx) => {
      cx.stop_propagation();
      saveHelperChoices({ ...helperChoices(), [a.address]: !folded });
      cx.notify();
    };
    const duration = age(now - this.changed[a.address].at);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const pic = appIcon(a.program, 12, t);
    const cliName = agentCliName(a);
    const title = paneAgentLabel(a, term);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`agent-${a.address}`).h(22).pl(14).pr(6).gap(5).rounded(6).flex_none().items_center().text_size(11.5)
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, tabName, cliName, title !== cliName && title !== tabName ? title : null, isCoord ? "coordinator" : null, machine].filter(Boolean).join(" · "))
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count === 2) {
          cx.stop_propagation();
          run("pane.focus", { pane: a.pane });
          run("pane.rename");
        }
      })
      .on_click(e => {
        if (e?.click_count >= 2) return;
        run("pane.focus", { pane: a.pane });
      })
      .child(div().relative().w(9).h(22).mr(1).flex_none()
        .when(!lastInTab, el => el
          .child(div().absolute().top(0).bottom(0).left(0).w(1.5).bg(t.input))
          .child(div().absolute().top(10.5).left(1.5).w(7.5).h(1.5).bg(t.input)))
        .when(lastInTab, el => el
          .child(div().absolute().top(0).left(0).w(9).h(12).border_l(1.5).border_b(1.5).border_color(t.input).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().id(`agent-icon-${a.address}`).flex_none().child(pic)
        .when(members.length > 0 && !forced, icon => icon.on_click(toggle))))
      .child(h_flex().flex_1().min_w(0).items_center().gap(5)
        .child(div().min_w(0).truncate()
          .text_color(a.focused ? t.foreground : t.muted)
          .when(a.focused, el => el.font_medium())
          .child(title))
        .when(isCoord, el => el.child(div().px(4).h(14).flex_none().rounded(4).bg(t.hover).text_size(9).text_color(t.muted).child("coord"))))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(duration))
      .child(mark(t, a.status, false))
      .when(this.links.size > 0, row => row.child(this.linkIcons(t, a.address)));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority, leadPrefix = []) {
    const pic = appIcon(k.program, 13, t);
    const allLines = leadPrefix.length ? [...leadPrefix, ...lines] : lines;
    return h_flex().id(`helper-${parent}-${k.address}`).h(22).pl(leadPrefix.length ? 14 : 24).pr(6).rounded(6).flex_none().items_center().text_size(12)
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(allLines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, false))
      .when(this.links.size > 0, row => row.child(this.linkIcons(t, k.address)));
  }

  cancelProjectDrag(cx) {
    if (!this.projectDrag) return;
    this.projectDrag = null;
    cx.notify();
  }

  projectHeader(header, t, groups, id, index) {
    const drag = this.projectDrag;
    return header.relative().tooltip("Drag to reorder projects · Right-click to reset")
      .when(drag?.from === id && drag.over !== id, el => el.opacity(0.5))
      .when(drag?.over === id && drag.from !== id, el => {
        const after = groups.findIndex(group => group.id === drag.from) < index;
        const line = div().absolute().left(0).right(0).h(2).bg(t.accent);
        return el.child(after ? line.bottom(0) : line.top(0));
      })
      .on_mouse_down("left", () => { this.projectDrag = { from: id, over: id }; })
      .on_mouse_move((event, cx) => {
        const current = this.projectDrag;
        if (!current || event.pressed_button !== "left" || current.over === id) return;
        current.over = id;
        cx.notify();
      })
      .on_hover((inside, cx) => {
        if (inside || this.projectDrag?.over !== id) return;
        this.projectDrag.over = null;
        cx.notify();
      })
      .on_mouse_up("left", (_event, cx) => {
        const current = this.projectDrag;
        this.cancelProjectDrag(cx);
        if (current?.over === id) moveProject(groups, current.from, id);
      })
      .on_mouse_down("right", (_event, cx) => {
        this.cancelProjectDrag(cx);
        openOverlay({ mod: "my-sheet-side", kind: "popup", width: 205, height: 41, props: { menu: "project-order" } });
      });
  }

  rows(t, rail) {
    const all = terminals();
    const allPanes = panes();
    const termByAddress = new Map(all.map(term => [term.address, term]));
    const list = agents();
    const listed = new Map(list.map(a => [a.address, a.status]));
    const families = new Map();
    for (const k of all) {
      if (!k.parent || k.state !== "live") continue;
      if (!families.has(k.parent)) families.set(k.parent, []);
      families.get(k.parent).push(k);
    }
    const tree = (parent, lead = []) => {
      const members = families.get(parent) ?? [];
      return members.flatMap((k, i) => {
        const last = i === members.length - 1;
        const status = listed.get(k.address) ?? (k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status);
        return [{ terminal: k, status, lines: [...lead, last ? "└" : "├"] }, ...tree(k.address, [...lead, last ? "" : "│"])];
      });
    };
    const helpers = new Map(list.map(a => [a.address, tree(a.address)]));
    const nested = new Set([...helpers.values()].flatMap(ks => ks.map(k => k.terminal.address)));
    const status = a => [a.status, ...helpers.get(a.address).map(k => k.status === "done" ? "idle" : k.status)]
      .reduce((top, next) => urgency(next) > urgency(top) ? next : top, null);
    const now = Date.now();
    this.track(list, now);
    const ordered = list.filter(agent => rail || !nested.has(agent.address))
      .map(agent => ({ agent, state: status(agent) }));
    const byPriority = !groupedBySpace();
    if (byPriority) ordered.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);

    if (rail || byPriority) this.projectDrag = null;
    const visualOrder = [];
    const groups = [];

    if (byPriority) {
      const buckets = new Map();
      for (const item of ordered) {
        visualOrder.push(item.agent);
        const status = item.state ?? "idle";
        if (!buckets.has(status)) buckets.set(status, []);
        buckets.get(status).push(item);
      }
      for (const sec of ["blocked", "done", "working", "idle"]) {
        const members = buckets.get(sec);
        if (members?.length) {
          groups.push({ id: `status-${sec}`, label: sections[sec], machineTag: "", state: sec, members });
        }
      }
    } else {
      // Project grouping (default): Project -> Tab (current tab name) -> Pane
      // agents in split-tree topological order (left-to-right, top-to-bottom).
      const allSpaces = spaces();
      const tabMeta = new Map();
      allSpaces.forEach((space, spaceIdx) => {
        (space.tabs ?? []).forEach((tab, tabIdx) => {
          tabMeta.set(tab.id, { tab, space, spaceIdx, tabIdx });
        });
      });
      const panesByTab = new Map();
      const paneOrder = new Map();
      allPanes.forEach((p, idx) => {
        paneOrder.set(p.pane, idx);
        if (!panesByTab.has(p.tab)) panesByTab.set(p.tab, []);
        panesByTab.get(p.tab).push(p);
      });

      const groupMap = new Map();
      const ensureGroup = (machine, machineTag, slug, name, isManual, folder = "") => {
        const id = machine ? `proj-remote-${machine}/${slug}` : `proj-local-${slug}`;
        let g = groupMap.get(id);
        if (!g) {
          const cat = !machine ? this.catalog.find(p => p.slug === slug) : null;
          g = {
            id,
            label: name,
            machine: machine || "",
            machineTag,
            slug,
            isManual,
            folder: folder || cat?.home || "",
            repos: cat?.repos ?? [],
            state: null,
            members: [],
          };
          groupMap.set(id, g);
        } else if (!g.folder && folder) {
          g.folder = folder;
        }
        return g;
      };

      for (const item of ordered) {
        const term = termByAddress.get(item.agent.address);
        const meta = classifyNativeAgent(item.agent, term, this.catalog);
        const g = ensureGroup(meta.machine, meta.machineTag, meta.projectSlug, meta.projectName, meta.isManual, term?.cwd || "");
        g.members.push({ rank: meta.rank, ...item });
      }
      if (this.projectDrag && !groupMap.has(this.projectDrag.from)) this.projectDrag = null;
      const saved = savedProjectOrder();
      const positions = new Map(saved.map((id, index) => [id, index]));
      const sortedGroups = [...groupMap.values()].sort((a, b) => {
        if (a.isManual !== b.isManual) return a.isManual ? 1 : -1;
        const delta = (positions.get(a.id) ?? saved.length) - (positions.get(b.id) ?? saved.length);
        if (delta) return delta;
        const aRemote = a.machine ? 1 : 0;
        const bRemote = b.machine ? 1 : 0;
        if (aRemote !== bRemote) return aRemote - bRemote;
        if (a.machine !== b.machine) return a.machine.localeCompare(b.machine);
        return a.slug.localeCompare(b.slug);
      });

      for (const g of sortedGroups) {
        const tabMap = new Map();
        const looseNative = [];
        g.members.forEach((m, origIdx) => {
          const tabId = m.agent.tab;
          if (!tabId) {
            looseNative.push(m);
            return;
          }
          let entry = tabMap.get(tabId);
          if (!entry) {
            const meta = tabMeta.get(tabId);
            entry = {
              tabId,
              tab: meta?.tab ?? null,
              name: tabDisplayName(meta?.tab, panesByTab.get(tabId) ?? [], m.agent),
              spaceIdx: meta?.spaceIdx ?? Number.MAX_SAFE_INTEGER,
              tabIdx: meta?.tabIdx ?? (m.agent.tab_index ?? Number.MAX_SAFE_INTEGER),
              isActiveTab: Boolean(meta?.space?.active && meta?.tab?.active),
              rank: m.rank ?? 1,
              panes: [],
            };
            tabMap.set(tabId, entry);
          } else {
            entry.rank = Math.min(entry.rank, m.rank ?? 1);
          }
          if (m.agent.focused) entry.isActiveTab = true;
          entry.panes.push({ member: m, order: paneOrder.get(m.agent.pane) ?? (1e9 + origIdx) });
        });

        const tabGroups = [...tabMap.values()].sort((a, b) =>
          (a.rank - b.rank)
          || (a.spaceIdx - b.spaceIdx)
          || (a.tabIdx - b.tabIdx)
        );
        for (const tg of tabGroups) {
          // Strict left-to-right, top-to-bottom split-tree topological order.
          tg.panes.sort((a, b) => a.order - b.order);
          tg.panes = tg.panes.map(p => p.member);
          for (const member of tg.panes) visualOrder.push(member.agent);
        }
        looseNative.sort((a, b) => (a.rank ?? 1) - (b.rank ?? 1));
        for (const m of looseNative) visualOrder.push(m.agent);
        g.tabGroups = tabGroups;
        g.looseNative = looseNative;
        groups.push(g);
      }
    }

    setAgentOrder(visualOrder.map(agent => agent.address));
    if (rail) {
      return visualOrder.map((a, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
        .child(mark(t, a.status, true))));
    }

    this.links = sessionLinks(this.board, all);
    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const choices = helperChoices();
    const renderAgent = ({ agent, rank }) => {
      const kids = helpers.get(agent.address);
      const forced = kids.some(kid => kid.status === "blocked");
      const folded = (choices[agent.address] ?? layoutOptions().helpers === "folded") && !forced;
      return [
        this.row(t, agent, titles.get(agent.address), kids, now, byPriority, folded, forced, rank === 0),
        ...(folded ? [] : kids.map(kid => this.subRow(t, agent.address, kid, shown, listed, byPriority))),
      ];
    };
    return groups.flatMap(({ id, label, machine, machineTag, isManual, folder, repos, members, state, tabGroups, looseNative }, groupIdx) => {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const topState = members.reduce((best, m) => {
        const st = m.agent.status;
        return urgency(st) > urgency(best) ? st : best;
      }, null);
      const canLaunch = !byPriority && !isManual;
      const divider = groupIdx > 0 ? [div().h(1).mx(6).mt(6).mb(2).bg(t.border).flex_none()] : [];
      const header = h_flex().id(`agent-section-${id}`).mt(groupIdx > 0 ? 0 : 2).h(20).px(6).gap(5).flex_none().items_center().text_size(10.5)
        .text_color(idle ? t.muted : t[state] ?? t.dim)
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .when(canLaunch, el => this.projectHeader(el, t, groups, id, groupIdx))
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().font_semibold().truncate().child(label))
        .when(Boolean(machineTag), el => el.child(
          div().px(5).h(15).flex_none().rounded(4).bg(t.hover).text_size(9.5).text_color(t.muted).child(machineTag)))
        .child(div().text_color(t.dim).opacity(0.8).child(String(members.length)))
        .child(div().flex_1())
        .when(!open && !byPriority && topState && topState !== "idle", el => el.child(mark(t, topState, true)))
        .when(canLaunch, el => el.child(
          h_flex().id(`proj-new-${id}`).size(20).flex_none().items_center().justify_center().rounded(5)
            .text_color(t.dim).hover(s => s.bg(t.selected).text_color(t.foreground)).cursor_pointer()
            .tooltip(`New agent or worktree in ${label}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              openOverlay({
                mod: "my-sheet-side",
                kind: "popup",
                width: 210,
                height: 262,
                props: { menu: "project", projectName: label, machine: machine || null, folder: folder || "", repos: repos ?? [] },
              });
            })
            .child(svg("mods/workspace-chrome/plus.svg").size(12))))
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim));

      if (!open) return [...divider, header];
      if (tabGroups) {
        const renderedTabs = tabGroups.flatMap(tg => {
          // Single-session tab: render one clean row, preferring whichever of
          // tab or session actually has a meaningful name.
          if (tg.panes.length === 1) {
            const m = tg.panes[0];
            const a = m.agent;
            const term = termByAddress.get(a.address);
            const kids = helpers.get(a.address);
            const forced = kids.some(k => k.status === "blocked");
            const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
            const singleName = singleSessionLabel(tg.tab, a, term);
            return [
              this.row(t, a, { label: singleName, detail: singleName }, kids, now, byPriority, folded, forced, m.rank === 0),
              ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority))),
            ];
          }
          // Multi-session tab: explicit L2 tab row + indented L3 topological pane rows.
          const tabOpen = !this.foldedTabs.has(tg.tabId);
          const tabTopState = tg.panes.reduce((best, m) =>
            urgency(m.state) > urgency(best) ? m.state : best, null);
          const tabHeader = this.tabRow(t, id, tg, tabOpen, tg.isActiveTab, tabTopState);
          if (!tabOpen) return [tabHeader];
          return [tabHeader, ...tg.panes.flatMap((m, idx) => {
            const lastInTab = idx === tg.panes.length - 1;
            const a = m.agent;
            const kids = helpers.get(a.address);
            const forced = kids.some(k => k.status === "blocked");
            const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
            return [
              this.paneRow(t, a, tg.name, termByAddress.get(a.address), kids, now, folded, forced, m.rank === 0, lastInTab),
              ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority, [lastInTab ? "" : "│"]))),
            ];
          })];
        });
        return [...divider, header, ...renderedTabs, ...looseNative.flatMap(renderAgent)];
      }
      return [...divider, header, ...members.flatMap(renderAgent)];
    });
  }
}
