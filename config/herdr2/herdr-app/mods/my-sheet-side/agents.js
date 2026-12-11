import { div, image, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, appHome, exec, terminals, panes, focused, spaces, hc, openOverlay, run, shared, setAgentOrder, window, layoutOptions } from "herdr";

const rank = { blocked: 4, done: 3, working: 2, idle: 1 };
const urgency = status => rank[status] ?? 0;
const sections = { blocked: "Needs you", done: "Done", working: "Working", idle: "Idle" };
// Default to Project grouping (replicating Herdr 1 sidebar-policy.cjs);
// users can still switch to Priority via the sort menu.
export const groupedBySpace = () => shared("agents.sort") !== "priority";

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
  const explicit = labels.project || labels.hp_project || "";
  const cwd = term?.cwd || "";
  let slug = explicit;
  if (!slug && cwd) {
    const remoteProj = cwd.match(/(?:^|\/)\.herdr-projects\/([^/]+)/);
    if (remoteProj) slug = remoteProj[1];
  }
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

function herdr1PaneIdFromTerm(term) {
  const argv = term?.argv;
  if (!Array.isArray(argv) || argv.length < 4) return null;
  // tab.new/space.new wrap argv inside a login shell (e.g. ["/bin/zsh", "-lic", ..., "herdr", "agent", "attach", "<pane>"])
  // or remote sh -c wrapper, so scan for the subsequence anywhere in argv.
  for (let i = 0; i <= argv.length - 4; i++) {
    const bin = argv[i];
    if (typeof bin !== "string") continue;
    if ((bin === "herdr" || bin.endsWith("/herdr"))
      && argv[i + 1] === "agent"
      && argv[i + 2] === "attach"
      && typeof argv[i + 3] === "string"
      && argv[i + 3]) {
      return argv[i + 3];
    }
  }
  return null;
}

function isHerdr1AttachTerminal(term) {
  return herdr1PaneIdFromTerm(term) !== null;
}

// Keep the same title rules as the shipped Agents list.
const clean = s => (s ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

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

function herdr1Icon(agentName, size, t) {
  const key = (agentName ?? "").toLowerCase();
  if (key === "claude") return image("icons/claude.svg").size(size).flex_none();
  if (key === "codex") return image("icons/codex.svg").size(size).flex_none();
  if (key === "traex" || key === "traecli") return svg("custom-icons/traex.svg").size(size).flex_none().text_color(t.foreground);
  if (key === "gemini") return svg("icons/gemini.svg").size(size).flex_none().text_color(t.foreground);
  if (key === "opencode") return svg("icons/opencode.svg").size(size).flex_none().text_color(t.foreground);
  return svg("icons/agent.svg").size(size).flex_none().text_color(t.foreground);
}

function findAttachedHerdr1Matches(allTerminals, allPanes, item) {
  const paneByTerminal = new Map();
  for (const p of allPanes) {
    if (p.terminal) paneByTerminal.set(p.terminal, p);
  }
  const matches = [];
  for (const term of allTerminals) {
    if (term.state !== "live") continue;
    const sameMachine = item.machine
      ? term.address.startsWith(`${item.machine}/`)
      : !term.address.includes("/");
    if (!sameMachine) continue;
    if (herdr1PaneIdFromTerm(term) !== item.pane_id) continue;
    const pane = paneByTerminal.get(term.address);
    if (!pane) continue;
    const isShell = Boolean(pane.program?.shell ?? term.program?.shell);
    const createdMs = typeof term.created_ms === "number" ? term.created_ms : 0;
    matches.push({ term, pane, active: !isShell, createdMs });
  }
  matches.sort((a, b) => Number(b.active) - Number(a.active) || b.createdMs - a.createdMs);
  return matches;
}

function findAttachedHerdr1(allTerminals, allPanes, item) {
  const matches = findAttachedHerdr1Matches(allTerminals, allPanes, item);
  return matches[0] ?? null;
}

function attachHerdr1(item, allTerminals, allPanes, openingMap) {
  const now = Date.now();
  const matches = findAttachedHerdr1Matches(allTerminals, allPanes, item);
  const liveMatch = matches.find(m => m.active || (now - m.createdMs) < 3500);
  if (liveMatch) {
    run("pane.focus", { pane: liveMatch.pane.pane });
    return;
  }

  // Prevent rapid double-click from spawning two tabs before the first appears in terminals().
  const lastOpen = openingMap?.get(item.key) ?? 0;
  if (now - lastOpen < 2000) return;
  openingMap?.set(item.key, now);

  // If previous attach tab(s) dropped back to an idle shell (e.g. kicked by Herdr 1 TUI),
  // close single-pane dead attach tabs before re-attaching so one agent never accumulates duplicates.
  if (matches.length) {
    const tabPaneCount = new Map();
    for (const p of allPanes) tabPaneCount.set(p.tab, (tabPaneCount.get(p.tab) ?? 0) + 1);
    for (const m of matches) {
      if ((tabPaneCount.get(m.pane.tab) ?? 0) === 1) {
        run("tab.close", { id: m.pane.tab });
      }
    }
  }

  const title = (item.title || item.pane_id).slice(0, 32);
  const argv = ["herdr", "agent", "attach", item.pane_id, "--takeover"];
  const space = spaces().find(s => (s.machine ?? null) === (item.machine ?? null) && s.name === "Herdr TUI");
  if (space) {
    const args = { space: space.id, name: title, argv };
    if (item.cwd) args.folder = item.cwd;
    run("tab.new", args);
  } else {
    const args = { name: "Herdr TUI", tab: title, argv };
    if (item.machine) args.machine = item.machine;
    if (item.cwd) args.folder = item.cwd;
    run("space.new", args);
  }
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
    this.pendingPins = new Map();
    this.writingPins = new Set();
    this.restoringPins = new Set();
    try { this.changed = JSON.parse(localStorage.getItem("agents.changed") ?? "{}"); }
    catch { this.changed = {}; }
    if (!this.changed || typeof this.changed !== "object" || Array.isArray(this.changed)) this.changed = {};

    this.herdr1 = [];
    this.catalog = [];
    this.herdr1Raw = "";
    this.herdr1Polling = false;
    this.openingHerdr1 = new Map();
    try {
      const cached = JSON.parse(localStorage.getItem("herdr1.snapshot") ?? "null");
      if (cached && typeof cached === "object") {
        if (Array.isArray(cached.agents)) this.herdr1 = cached.agents;
        if (Array.isArray(cached.catalog)) this.catalog = cached.catalog;
        this.herdr1Raw = JSON.stringify(cached);
      }
    } catch {}

    if (persist) {
      cx.timer.every(30000, cx => { if (window()?.visible && agents().length) cx.notify(); });
      cx.timer.after(80, cx => this.pollHerdr1(cx));
      cx.timer.every(4000, cx => { if (window()?.visible) this.pollHerdr1(cx); });
    }
  }

  pollHerdr1(cx) {
    if (this.herdr1Polling) return;
    this.herdr1Polling = true;
    cx.spawn(async cx => {
      try {
        const script = `${appHome()}/mods/my-sheet-side/herdr1-agents.py`;
        const res = await exec("python3", [script], { timeout: 6000 });
        if (res.code === 0 && res.stdout) {
          const parsed = JSON.parse(res.stdout);
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.agents) ? parsed.agents : null);
          const catalog = Array.isArray(parsed?.catalog) ? parsed.catalog : this.catalog;
          if (list) {
            const snapshot = { catalog, agents: list };
            const raw = JSON.stringify(snapshot);
            if (raw !== this.herdr1Raw) {
              this.herdr1 = list;
              this.catalog = catalog;
              this.herdr1Raw = raw;
              if (this.persist) {
                try { localStorage.setItem("herdr1.snapshot", raw); } catch {}
              }
              cx.notify();
            }
          }
        }
      } catch {} finally {
        this.herdr1Polling = false;
      }
    });
  }

  restorePins(all) {
    const stored = localStorage.getItem("agents.pendingPins");
    if (!stored) return;
    let pins;
    try { pins = JSON.parse(stored); } catch { return; }
    if (!Array.isArray(pins) || !pins.length) return;

    const live = new Map(all.filter(terminal => terminal.state === "live").map(terminal => [terminal.address, terminal]));
    // The core's label is the confirmation, even if the write was sent earlier.
    const pending = pins.filter(address => {
      if (typeof address !== "string" || !address) return false;
      const terminal = live.get(address);
      if (!terminal || terminal.labels?.["herdr.pinned"]) {
        this.restoringPins.delete(address);
        return !terminal;
      }
      if (!this.restoringPins.has(address)) {
        this.restoringPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length !== pins.length) localStorage.setItem("agents.pendingPins", JSON.stringify(pending));
  }

  togglePin(agent, cx) {
    const request = this.pendingPins.get(agent.address);
    this.writePin(agent.address, !(request?.visible ? request.pinned : agent.pinned), cx);
  }

  writePin(address, pinned, cx) {
    const request = { pinned, accepted: false, visible: true };
    this.pendingPins.set(address, request);
    this.hovered = null;
    cx.notify();
    // The feedback can expire while an older request still holds up this one.
    cx.timer.after(4000, cx => {
      if (this.pendingPins.get(address) !== request) return;
      request.visible = false;
      if (request.accepted) this.pendingPins.delete(address);
      cx.notify();
    });

    // Use the same core label as terminal.pin, with a result we can check.
    // Serialize clicks on one row so a slow pin cannot overwrite a newer unpin.
    if (this.writingPins.has(address)) return;
    this.writingPins.add(address);
    cx.spawn(async cx => {
      try {
        for (let next = this.pendingPins.get(address); next; next = this.pendingPins.get(address)) {
          let accepted = false;
          try {
            const result = await hc(["label", address, `herdr.pinned=${next.pinned ? "1" : ""}`]);
            accepted = result.code === 0;
          } catch {}
          if (this.pendingPins.get(address) !== next) continue;
          if (accepted && next.visible) next.accepted = true;
          else this.pendingPins.delete(address);
          cx.notify();
          break;
        }
      } finally {
        this.writingPins.delete(address);
      }
    });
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
    const full = byPriority || a.pinned;
    const title = full ? a.space_name || label : detail ?? (/^\d+$/.test(label) ? a.program?.name || label : label);
    const helperStatus = members.reduce((top, kid) => urgency(kid.status) > urgency(top) ? kid.status : top, null);
    return h_flex().id(`agent-${a.address}`).h(24).px(6).gap(5).rounded(6).flex_none().items_center().text_size(12.5)
      .when(a.focused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip([a.space_name, detail, isCoord ? "coordinator" : null, machine].filter(Boolean).join(" · "))
      .on_hover((over, cx) => {
        if (over) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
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
        .child(div().min_w(0).max_w(full && detail ? 112 : 200).truncate()
          .text_color(a.status === "idle" && !a.focused && !isCoord ? t.muted : t.foreground)
          .when(isCoord, el => el.font_medium())
          .child(title))
        .when(isCoord, el => el.child(div().px(4).h(15).flex_none().rounded(4).bg(t.hover).text_size(9.5).text_color(t.muted).child("coord")))
        .when(full && Boolean(detail), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`· ${detail}`))))
      .when(Boolean(machine) && byPriority, el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
      .when(members.length > 0, el => el.child(h_flex().id(`helper-fold-${a.address}`).gap(2).flex_none().items_center()
        .text_size(11.5).text_color(folded ? t[helperStatus] ?? t.dim : t.dim)
        .when(!forced, btn => btn.h(18).px(3).rounded(4).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(toggle).tooltip(folded ? "Show helpers" : "Hide helpers"))
        .child(svg(`mods/workspace-chrome/chevron-${folded ? "right" : "down"}.svg`).size(11))
        .when(folded, btn => btn.child(String(members.length)))))
      .when(this.hovered === a.address, el => el.child(
        div().id(`pin-${a.address}`).p(2).rounded(4).flex_none().text_color(t.dim).cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip(a.pinned ? "Unpin" : "Pin to the top")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            this.togglePin(a, cx);
          })
          .child(svg(`mods/workspace-chrome/${a.pinned ? "pin-off" : "pin"}.svg`).size(13))))
      .when(this.hovered !== a.address, el => el.child(div().flex_none().text_size(11.5).text_color(t.dim).child(duration)))
      .child(mark(t, a.status, false));
  }

  subRow(t, parent, { terminal: k, status, lines }, shown, listed, byPriority) {
    const pic = appIcon(k.program, 13, t);
    return h_flex().id(`helper-${parent}-${k.address}`).h(22).pl(24).pr(6).rounded(6).flex_none().items_center().text_size(12)
      .when(k.address === shown, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
      .on_click(() => run(listed.has(k.address) ? "pane.focus" : "terminal.peek", { terminal: k.address }))
      .children(lines.map(line => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(line), el => el.border_l(1.5).border_color(t.input))
        .when(line === "└" || line === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.address === shown ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(mark(t, status, false));
  }

  rows(t, rail) {
    const all = terminals();
    const allPanes = panes();
    const termByAddress = new Map(all.map(term => [term.address, term]));
    if (this.persist) this.restorePins(all);
    // Exclude hc terminals that are simply `herdr agent attach` bridges so
    // clicking a Herdr TUI row highlights it in place without creating duplicates.
    const list = agents()
      .filter(agent => !isHerdr1AttachTerminal(termByAddress.get(agent.address)))
      .map(agent => {
        const request = this.pendingPins.get(agent.address);
        if (!request?.visible) return agent;
        if (request.accepted && agent.pinned === request.pinned) {
          this.pendingPins.delete(agent.address);
          return agent;
        }
        return { ...agent, pinned: request.pinned };
      });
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
    const top = list.filter(a => rail || a.pinned || !nested.has(a.address)).map(a => ({ agent: a, state: status(a) }));
    const byPriority = !groupedBySpace();
    if (byPriority) top.sort((a, b) => urgency(b.state) - urgency(a.state)
      || this.changed[b.agent.address].at - this.changed[a.agent.address].at
      || b.agent.seq - a.agent.seq);
    const pinned = top.filter(item => item.agent.pinned);
    const rest = top.filter(item => !item.agent.pinned);

    const ordered = [...pinned, ...rest];
    setAgentOrder(ordered.map(({ agent }) => agent.address));
    // A fixed cell centered in the rail: the rail is wider where window buttons sit above it.
    if (rail) return [
      ...ordered.map(({ agent: a }, i) => h_flex().flex_none().justify_center().child(h_flex().id(`agent-${a.address}`).w(36).h(26).px(1).gap(3)
        .rounded(6).flex_none().items_center().when(a.focused, el => el.bg(t.selected)).hover(s => s.bg(t.hover))
        .tooltip(`${a.space_name} · ${a.tab_name}`).on_click(() => run("pane.focus", { pane: a.pane }))
        .child(h_flex().flex_1().min_w(0).justify_end().child(appIcon(a.program, 15, t) ?? div().text_color(a.focused ? t.foreground : t.muted).child(String(i + 1))))
        .child(mark(t, a.status, true)))),
      ...this.herdr1RailRows(t, all, allPanes),
    ];

    const titles = labelsFor(ordered.map(({ agent }) => agent));
    const shown = focused()?.agent;
    const focusedTerminal = focused()?.terminal;

    // Build unified groups across both native hc agents and Herdr 1 TUI agents.
    const groups = [];
    if (pinned.length) {
      groups.push({
        id: "pinned",
        label: "Pinned",
        machineTag: "",
        state: null,
        members: pinned.map(item => ({ kind: "native", ...item })),
      });
    }

    if (byPriority) {
      // Priority mode: group all native + TUI agents by urgency section.
      const buckets = new Map();
      const pushBucket = (sec, entry) => {
        if (!buckets.has(sec)) buckets.set(sec, []);
        buckets.get(sec).push(entry);
      };
      for (const item of rest) pushBucket(item.state ?? "idle", { kind: "native", ...item });
      for (const h1 of this.herdr1) pushBucket(h1.status ?? "idle", { kind: "herdr1", item: h1, state: h1.status ?? "idle" });
      for (const sec of ["blocked", "done", "working", "idle"]) {
        const members = buckets.get(sec);
        if (members?.length) {
          groups.push({ id: `status-${sec}`, label: sections[sec], machineTag: "", state: sec, members });
        }
      }
    } else {
      // Project grouping (default): mirrors Herdr 1 sidebar-policy.cjs.
      // Per-machine project groups; local (Mac) first, then remote machines,
      // with ungrouped Sessions at the bottom and coordinators sorted first.
      const groupMap = new Map();
      const ensureGroup = (machine, machineTag, slug, name, isManual, folder = "") => {
        const id = `proj-${machine || "local"}-${slug}`;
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

      for (const item of rest) {
        const term = termByAddress.get(item.agent.address);
        const meta = classifyNativeAgent(item.agent, term, this.catalog);
        const g = ensureGroup(meta.machine, meta.machineTag, meta.projectSlug, meta.projectName, meta.isManual, term?.cwd || "");
        g.members.push({ kind: "native", rank: meta.rank, ...item });
      }
      for (const h1 of this.herdr1) {
        const slug = h1.project_slug || "zz-sessions";
        const name = h1.project_name || "Sessions";
        const isManual = Boolean(h1.is_manual || slug === "zz-sessions");
        const g = ensureGroup(h1.machine, h1.machine_tag || shortMachineTag(h1.machine), slug, name, isManual, h1.cwd || "");
        g.members.push({ kind: "herdr1", rank: h1.rank ?? 1, item: h1, state: h1.status ?? "idle" });
      }

      const sortedGroups = [...groupMap.values()].sort((a, b) => {
        // Real projects before ungrouped Sessions; within real projects, local
        // Mac first then remote machines, then alphabetical by project slug.
        if (a.isManual !== b.isManual) return a.isManual ? 1 : -1;
        const aRemote = a.machine ? 1 : 0;
        const bRemote = b.machine ? 1 : 0;
        if (aRemote !== bRemote) return aRemote - bRemote;
        if (a.machine !== b.machine) return a.machine.localeCompare(b.machine);
        return a.slug.localeCompare(b.slug);
      });
      for (const g of sortedGroups) {
        g.members.sort((a, b) => (a.rank ?? 1) - (b.rank ?? 1));
        groups.push(g);
      }
    }

    const choices = helperChoices();
    return groups.flatMap(({ id, label, machine, machineTag, isManual, folder, repos, members, state }) => {
      const idle = state === "idle";
      const open = idle ? this.idleOpen : !this.folded.has(id);
      const topState = members.reduce((best, m) => {
        const st = m.kind === "native" ? m.agent.status : m.item.status;
        return urgency(st) > urgency(best) ? st : best;
      }, null);
      const canLaunch = !byPriority && !isManual && id !== "pinned";
      const header = h_flex().id(`agent-section-${id}`).mt(3).h(22).px(6).gap(5).flex_none().items_center().text_size(11)
        .text_color(idle ? t.muted : t[state] ?? t.dim)
        .rounded(7).hover(s => s.bg(t.hover)).cursor_pointer()
        .on_click((_e, cx) => {
          if (idle) {
            this.idleOpen = !open;
            if (this.persist) localStorage.setItem("idle.open", String(this.idleOpen));
          } else if (open) this.folded.add(id);
          else this.folded.delete(id);
          cx.notify();
        })
        .child(div().font_medium().truncate().child(label))
        .when(Boolean(machineTag), el => el.child(
          div().px(5).h(16).flex_none().rounded(4).bg(t.hover).text_size(10).text_color(t.muted).child(machineTag)))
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
                height: 230,
                props: { menu: "project", projectName: label, machine: machine || null, folder: folder || "", repos: repos ?? [] },
              });
            })
            .child(svg("mods/workspace-chrome/plus.svg").size(12))))
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(13).text_color(t.dim));

      if (!open) return [header];
      return [header, ...members.flatMap(m => {
        if (m.kind === "native") {
          const a = m.agent;
          const kids = helpers.get(a.address);
          const forced = kids.some(k => k.status === "blocked");
          const folded = (choices[a.address] ?? layoutOptions().helpers === "folded") && !forced;
          return [this.row(t, a, titles.get(a.address), kids, now, byPriority, folded, forced, m.rank === 0),
            ...(folded ? [] : kids.map(k => this.subRow(t, a.address, k, shown, listed, byPriority)))];
        }
        return [this.herdr1Row(t, m.item, all, allPanes, focusedTerminal, byPriority)];
      })];
    });
  }

  herdr1RailRows(t, allTerminals, allPanes) {
    if (!this.herdr1.length) return [];
    const focusedTerminal = focused()?.terminal;
    return this.herdr1.map(item => {
      const attached = findAttachedHerdr1(allTerminals, allPanes, item);
      const isFocused = Boolean(attached?.active && attached.term.address === focusedTerminal);
      return h_flex().flex_none().justify_center().child(
        h_flex().id(`h1-${item.key}`).w(36).h(26).px(1).gap(3).rounded(6).flex_none().items_center()
          .when(isFocused, el => el.bg(t.selected)).hover(s => s.bg(t.hover)).cursor_pointer()
          .tooltip([item.project_name, item.machine_tag, item.title].filter(Boolean).join(" · "))
          .on_click(() => attachHerdr1(item, terminals(), panes(), this.openingHerdr1))
          .child(h_flex().flex_1().min_w(0).justify_end().child(herdr1Icon(item.agent, 15, t)))
          .child(mark(t, item.status, true)));
    });
  }

  herdr1Row(t, item, allTerminals, allPanes, focusedTerminal, byPriority) {
    const attached = findAttachedHerdr1(allTerminals, allPanes, item);
    const isFocused = Boolean(attached?.active && attached.term.address === focusedTerminal);
    const isCoord = item.rank === 0 || item.role === "coordinator";
    const tip = [item.project_name, item.machine_label, isCoord ? "coordinator" : null, item.pane_id, item.title, item.sub]
      .filter(Boolean).join(" · ");
    return h_flex().id(`h1-${item.key}`).h(24).px(6).gap(5).rounded(6).flex_none().items_center().text_size(12.5)
      .when(isFocused, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover)).cursor_pointer()
      .tooltip(tip)
      .on_mouse_down("left", (e, cx) => {
        if (e.click_count === 2 && attached?.pane?.tab) {
          cx.stop_propagation();
          run("pane.focus", { pane: attached.pane.pane });
          run("tab.rename", { id: attached.pane.tab });
        }
      })
      .on_click(e => {
        if (e?.click_count >= 2) return;
        attachHerdr1(item, terminals(), panes(), this.openingHerdr1);
      })
      .child(div().flex_none().child(herdr1Icon(item.agent, 14, t)))
      .child(div().flex_1().min_w(0).truncate()
        .text_color(isFocused || isCoord ? t.foreground : t.muted)
        .when(isCoord, el => el.font_medium())
        .child(item.title))
      .when(byPriority && Boolean(item.project_name), el => el.child(
        div().flex_none().text_size(10.5).text_color(t.dim).max_w(72).truncate()
          .child(item.machine_tag ? `${item.project_name}·${item.machine_tag}` : item.project_name)))
      .child(mark(t, item.status, false));
  }
}
