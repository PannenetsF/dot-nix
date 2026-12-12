// Roadboard native GPUI Tab mod — two complementary views:
//   1) Linear mode (default): Action-urgency status-grouped list with Chain/Group context pills
//   2) Map mode: Horizontal mindmap DAG with Smart/All fold, lineage tracing, pan/zoom
//
// Connects Roadboard tasks directly to live Herdr 2 coordinators & normal sessions (mirroring
// the sidebar) so you can see live agent status and jump straight to the corresponding tab for review.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, exec, home, nextCommand, props, readTextFile, theme } from "herdr";
import {
  collectLiveSessions,
  focusSession,
  loadManualLinks,
  nodeLinkKey,
  parseFrontmatterProject,
  resolveTaskSessions,
  saveManualLinks,
  statusAppearance,
  suggestSessionsForNode,
} from "./sessions.js";

// Ovis 7-state model with 0..6 hotkeys
const STATES = [
  { key: "Open",      char: " ", glyph: "○", label: "Open",      hotkey: "0", color: t => t.idle },
  { key: "Ready",     char: ">", glyph: "▷", label: "Ready",     hotkey: "1", color: t => t.ansi6 || t.accent },
  { key: "Started",   char: "/", glyph: "◐", label: "Started",   hotkey: "2", color: t => t.working },
  { key: "Review",    char: "?", glyph: "◈", label: "Review",    hotkey: "3", color: t => t.ansi5 || t.accent },
  { key: "Blocked",   char: "!", glyph: "!", label: "Blocked",   hotkey: "4", color: t => t.blocked },
  { key: "Done",      char: "x", glyph: "✓", label: "Done",      hotkey: "5", color: t => t.done },
  { key: "Cancelled", char: "-", glyph: "×", label: "Cancelled", hotkey: "6", color: t => t.dim },
];

// Action-urgency ordering for Linear status-grouped list
const LINEAR_STATUS_ORDER = ["Blocked", "Review", "Started", "Ready", "Open", "Done", "Cancelled"];

const STATE_BY_KEY = Object.fromEntries(STATES.map(s => [s.key, s]));
const ACTIVE_MARKS = new Set(["Open", "Ready", "Started", "Review", "Blocked"]);

const FALLBACK_DATA = {
  path: "~/Documents/obsidian/work/roadmap.md",
  coordinator_handoffs: [],
  tree: {
    chains: [
      {
        title: "Herdr 2 Migration",
        line: 1,
        children: [
          {
            id: null, kind: "Group", mark: null, line: 2, text: "Core Backend",
            children: [
              { id: "r1", kind: "Task", mark: "Done", line: 3, text: "Migrate roadboard daemon & hc backend", children: [] },
              { id: "r2", kind: "Task", mark: "Done", line: 4, text: "hc machine ls & PROJECT.md scanner", children: [] },
            ],
          },
          {
            id: "r4", kind: "Task", mark: "Started", line: 6,
            text: "Native GPUI Roadboard tab (Linear + Map)",
            children: [
              { id: "r5", kind: "Task", mark: "Done", line: 7, text: "Checklist sidebar icon & persistent tab", children: [] },
              { id: "r6", kind: "Task", mark: "Started", line: 8, text: "Link live Herdr sessions & jump to tab", children: [] },
              { id: "r7", kind: "Task", mark: "Ready", line: 9, text: "Wire live mutations & WebSocket sync", children: [] },
            ],
          },
          { id: "r8", kind: "Task", mark: "Blocked", line: 10, text: "Provision remote shim", children: [] },
        ],
      },
      {
        title: "Workspace Polish",
        line: 14,
        children: [
          { id: "r9", kind: "Task", mark: "Review", line: 15, text: "Verify split & tab shortcuts", children: [] },
          { id: "r10", kind: "Task", mark: "Open", line: 16, text: "Add keyboard cheat sheet", children: [] },
          { id: "r11", kind: "Task", mark: "Cancelled", line: 17, text: "Keep legacy popup", children: [] },
        ],
      },
    ],
  },
};

function icon(name, size) {
  const path = name.includes("/") ? name : `mods/workspace-chrome/${name}.svg`;
  return svg(path).size(size).flex_none();
}

function normalizeMark(mark) {
  if (typeof mark === "string" && STATE_BY_KEY[mark]) return mark;
  return "Open";
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function indexRoadmap(data, overrides) {
  const pathStr = data?.path || "roadmap.md";
  const filename = pathStr.split("/").pop() || "roadmap.md";
  const root = {
    key: "root",
    kind: "Root",
    id: null,
    mark: null,
    text: data?.tree?.title || filename.replace(/\.md$/i, ""),
    line: 0,
    chainIdx: -1,
    chainTitle: "",
    groupTitle: null,
    parentTaskId: null,
    parentTaskKey: null,
    parentTaskText: null,
    parentKey: null,
    depth: 0,
    children: [],
  };

  const byKey = new Map();
  const allTasks = [];
  byKey.set(root.key, root);

  const rawChains = data?.tree?.chains ?? [];
  rawChains.forEach((chain, ci) => {
    const chainKey = `chain:${ci}`;
    const cNode = {
      key: chainKey,
      kind: "Chain",
      id: chain.detail_id || null,
      mark: null,
      text: chain.title || `Chain ${ci + 1}`,
      line: chain.line || 0,
      chainIdx: ci,
      chainTitle: chain.title || `Chain ${ci + 1}`,
      groupTitle: null,
      parentTaskId: null,
      parentTaskKey: null,
      parentTaskText: null,
      parentKey: root.key,
      depth: 1,
      children: [],
    };
    byKey.set(chainKey, cNode);
    root.children.push(cNode);

    const walk = (list, parent, depth, curGroup, curParentTask) => {
      (list ?? []).forEach((raw, idx) => {
        const key = raw.id || `node:${ci}:${raw.line ?? idx}:${depth}:${idx}`;
        const kind = raw.kind === "Group" ? "Group" : "Task";
        const baseMark = kind === "Task" ? normalizeMark(raw.mark) : null;
        const mark = kind === "Task" ? (overrides.get(key) ?? baseMark) : null;
        const node = {
          key,
          kind,
          id: raw.id || null,
          mark,
          text: raw.text || "",
          line: raw.line || 0,
          chainIdx: ci,
          chainTitle: cNode.text,
          groupTitle: curGroup,
          parentTaskId: curParentTask?.id || null,
          parentTaskKey: curParentTask?.key || null,
          parentTaskText: curParentTask?.text || null,
          parentKey: parent.key,
          depth,
          children: [],
        };
        byKey.set(key, node);
        parent.children.push(node);
        if (kind === "Task") allTasks.push(node);
        const nextGroup = kind === "Group" ? node.text : curGroup;
        const nextParentTask = kind === "Task" ? node : curParentTask;
        walk(raw.children, node, depth + 1, nextGroup, nextParentTask);
      });
    };
    walk(chain.children, cNode, 2, null, null);
  });

  const computeRollup = node => {
    const r = { total: 0, nonCancelled: 0, done: 0, cancelled: 0, started: 0, ready: 0, review: 0, blocked: 0, open: 0 };
    if (node.kind === "Task") {
      r.total = 1;
      if (node.mark === "Cancelled") {
        r.cancelled = 1;
      } else {
        r.nonCancelled = 1;
        if (node.mark === "Done") r.done = 1;
        else if (node.mark === "Started") r.started = 1;
        else if (node.mark === "Ready") r.ready = 1;
        else if (node.mark === "Review") r.review = 1;
        else if (node.mark === "Blocked") r.blocked = 1;
        else r.open = 1;
      }
    }
    for (const ch of node.children) {
      const cr = computeRollup(ch);
      r.total += cr.total;
      r.nonCancelled += cr.nonCancelled;
      r.done += cr.done;
      r.cancelled += cr.cancelled;
      r.started += cr.started;
      r.ready += cr.ready;
      r.review += cr.review;
      r.blocked += cr.blocked;
      r.open += cr.open;
    }
    node.rollup = r;
    return r;
  };
  const stats = computeRollup(root);

  return { root, byKey, allTasks, stats, path: pathStr };
}

function ancestorsOf(tree, node) {
  const out = [];
  let cur = node;
  while (cur && cur.parentKey) {
    const p = tree.byKey.get(cur.parentKey);
    if (!p) break;
    out.push(p);
    cur = p;
  }
  return out;
}

function descendantsOf(node) {
  const out = [];
  const walk = n => {
    for (const ch of n.children) {
      out.push(ch);
      walk(ch);
    }
  };
  walk(node);
  return out;
}

function countAllDescendants(node) {
  let n = 0;
  const walk = cur => {
    for (const ch of cur.children) {
      n++;
      walk(ch);
    }
  };
  walk(node);
  return n;
}

function computeSmartCollapsed(tree, selectedKey) {
  const next = new Set();
  const keepOpen = new Set();
  const sel = selectedKey ? tree.byKey.get(selectedKey) : null;
  if (sel) {
    for (const anc of ancestorsOf(tree, sel)) keepOpen.add(anc.key);
  }
  for (const chain of tree.root.children) {
    const hasGroups = chain.children.some(c => c.kind === "Group");
    if (!hasGroups && chain.children.length > 0 && !keepOpen.has(chain.key)) {
      next.add(chain.key);
      continue;
    }
    for (const child of chain.children) {
      if (child.kind === "Group" && child.children.length > 0 && !keepOpen.has(child.key)) {
        next.add(child.key);
      } else if (child.kind === "Task" && child.children.length > 0 && child.mark === "Done" && !keepOpen.has(child.key)) {
        next.add(child.key);
      }
    }
  }
  return next;
}

function chainStripeColor(node, t) {
  const r = node.rollup;
  if (r.blocked > 0) return t.blocked;
  if (r.started > 0) return t.working;
  if (r.nonCancelled > 0 && r.done === r.nonCancelled) return t.done;
  return t.border;
}

function approxTextPx(text, charPx) {
  let w = 0;
  for (const ch of String(text || "")) {
    w += ch.charCodeAt(0) > 255 ? charPx * 1.75 : charPx;
  }
  return Math.ceil(w);
}

function buildMapLayout(tree, collapsed, focusChainIdx, activeOnly, query) {
  const COL_GAP = 46;
  const ROW_GAP = 10;
  const CHAIN_GAP = 18;

  const q = (query || "").trim().toLowerCase();
  const matchesNode = node => {
    const textOk = !q || node.text.toLowerCase().includes(q) || (node.id || "").toLowerCase().includes(q);
    const stateOk = !activeOnly || (node.kind === "Task" && ACTIVE_MARKS.has(node.mark));
    if (node.kind === "Task" && textOk && stateOk) return true;
    return node.children.some(ch => matchesNode(ch));
  };

  const filtering = activeOnly || Boolean(q);
  const rootChildren = focusChainIdx >= 0
    ? tree.root.children.filter(c => c.chainIdx === focusChainIdx)
    : tree.root.children;

  const makeBox = (node, depth) => {
    const rawKids = node.kind === "Root" ? rootChildren : node.children;
    const filteredKids = filtering ? rawKids.filter(matchesNode) : rawKids;
    const hasKids = filteredKids.length > 0;
    const isCollapsed = !filtering && hasKids && collapsed.has(node.key);
    const hiddenCount = isCollapsed ? countAllDescendants(node) : 0;

    let w = 150, h = 32;
    if (node.kind === "Root") {
      w = clamp(approxTextPx(node.text, 7.6) + 68, 130, 190);
      h = 38;
    } else if (node.kind === "Chain") {
      w = clamp(approxTextPx(node.text, 7.4) + 74, 150, 232);
      h = 34;
    } else if (node.kind === "Group") {
      w = clamp(approxTextPx(node.text, 6.8) + 56, 120, 240);
      h = 28;
    } else {
      const idW = node.id ? approxTextPx(node.id, 6.4) + 18 : 0;
      const countW = node.children.length > 0 ? 36 : 0;
      w = clamp(approxTextPx(node.text, 7.1) + 56 + idW + countW, 180, 320);
      h = 32;
    }

    const childBoxes = isCollapsed ? [] : filteredKids.map(ch => makeBox(ch, depth + 1));
    const gap = node.kind === "Root" ? CHAIN_GAP : ROW_GAP;
    let subH = h;
    if (childBoxes.length > 0) {
      let sum = 0;
      for (let i = 0; i < childBoxes.length; i++) {
        sum += childBoxes[i].subH;
        if (i > 0) sum += gap;
      }
      subH = Math.max(h, sum);
    }

    return { node, depth, w, h, hasKids, isCollapsed, hiddenCount, children: childBoxes, subH, x: 0, y: 0, cy: 0 };
  };

  const rootBox = makeBox(tree.root, 0);
  const boxes = [];
  const edges = [];

  const place = (box, x, topY) => {
    box.x = x;
    const pillW = box.hasKids ? (box.isCollapsed ? 32 : 18) : 0;
    if (box.children.length === 0) {
      box.y = topY + (box.subH - box.h) / 2;
      box.cy = box.y + box.h / 2;
      boxes.push(box);
      return;
    }
    const gap = box.node.kind === "Root" ? CHAIN_GAP : ROW_GAP;
    let totalKidsH = 0;
    for (let i = 0; i < box.children.length; i++) {
      totalKidsH += box.children[i].subH;
      if (i > 0) totalKidsH += gap;
    }
    let curY = topY + (box.subH - totalKidsH) / 2;
    const childX = x + box.w + pillW + COL_GAP;
    for (const ch of box.children) {
      place(ch, childX, curY);
      curY += ch.subH + gap;
    }
    const firstCy = box.children[0].cy;
    const lastCy = box.children[box.children.length - 1].cy;
    box.cy = (firstCy + lastCy) / 2;
    box.y = box.cy - box.h / 2;
    boxes.push(box);
    for (const ch of box.children) {
      edges.push({ from: box, to: ch, fromX: box.x + box.w + pillW, fromY: box.cy, toX: ch.x, toY: ch.cy });
    }
  };

  place(rootBox, 28, 28);
  return { rootBox, boxes, edges };
}

function shortContext(node) {
  const parts = [node.chainTitle];
  if (node.groupTitle) {
    const g = node.groupTitle.length > 20 ? node.groupTitle.slice(0, 19) + "…" : node.groupTitle;
    parts.push(g);
  }
  return parts.join(" · ");
}

function truncStr(str, max) {
  const s = String(str || "");
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

export default class RoadboardView extends View {
  init(_props, cx) {
    this.data = FALLBACK_DATA;
    this.source = "sample";
    this.loading = !checking();

    // Two views: "list" (Linear status-grouped list, default) | "map" (Horizontal mindmap)
    this.subView = props()?.view === "map" ? "map" : "list";

    // Shared filter state
    this.chainIdx = -1;
    this.activeOnly = false;
    this.linkedOnly = false;
    this.query = "";

    // Linear list collapsed status groups (Done & Cancelled collapsed by default)
    this.collapsedGroups = new Set(["Done", "Cancelled"]);

    // Map mode state
    this.mapFoldMode = "smart"; // "smart" | "all"
    this.mapCollapsed = new Set();
    this.mapZoom = 1.0;
    this.mapPanX = 0;
    this.mapPanY = 0;
    this.dragging = false;
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragOrigPanX = 0;
    this.dragOrigPanY = 0;

    // Shared selection & inspector
    this.selectedKey = null;
    this.inspectorOpen = true;
    this.detailText = null;
    this.detailFor = null;
    this.notice = null;
    this.markOverrides = new Map();

    // Live Herdr session links (persisted in localStorage) + inline session picker state
    this.manualLinks = checking() ? {} : loadManualLinks();
    this.sessionPickerOpen = false;
    this.sessionFilter = "";
    this.sessionFilterInput = InputState.new({ placeholder: "Filter sidebar sessions…" });
    this.sessionFilterInput.on("change", (_e, cx) => {
      this.sessionFilter = (this.sessionFilterInput.value() || "").trim().toLowerCase();
      cx.notify();
    });

    this.tree = indexRoadmap(this.data, this.markOverrides);
    this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);

    this.handle = cx.focus_handle();
    this.searchInput = InputState.new({ placeholder: "Search tasks or ^id…" });
    this.searchInput.on("change", (_e, cx) => {
      this.query = (this.searchInput.value() || "").trim().toLowerCase();
      cx.notify();
    });

    if (!checking()) {
      this.handle.focus();
      cx.spawn(async cx => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "map") this.switchMode("map", cx);
          else if (cmd === "list" || cmd === "linear") this.switchMode("list", cx);
          else if (cmd === "toggle") this.switchMode(this.subView === "list" ? "map" : "list", cx);
          else if (cmd === "refresh") this.refreshSnapshot(cx);
        }
      });
      this.refreshSnapshot(cx);
    } else {
      const first = this.tree.allTasks.find(t => t.mark === "Started") || this.tree.allTasks[0];
      if (first) this.selectedKey = first.key;
    }
  }

  refreshSnapshot(cx) {
    this.loading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const bin = `${home()}/.local/bin/roadboard`;
        const res = await exec(bin, ["show"], { timeout: 4000 });
        if (res.code === 0 && res.stdout) {
          const parsed = JSON.parse(res.stdout);
          if (parsed?.tree?.chains) {
            this.data = parsed;
            this.source = "live snapshot";
            this.rebuildTree();
            if (this.mapFoldMode === "smart") {
              this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
            }
          }
        }
      } catch {}
      this.loading = false;
      if (!this.selectedKey || !this.tree.byKey.has(this.selectedKey)) {
        const first =
          this.tree.allTasks.find(t => t.mark === "Blocked") ||
          this.tree.allTasks.find(t => t.mark === "Review") ||
          this.tree.allTasks.find(t => t.mark === "Started") ||
          this.tree.allTasks[0];
        if (first) this.selectKey(first.key, cx);
      }
      cx.notify();
    });
  }

  rebuildTree() {
    this.tree = indexRoadmap(this.data, this.markOverrides);
  }

  selectKey(key, cx) {
    this.selectedKey = key;
    this.notice = null;
    this.sessionPickerOpen = false;
    const node = key ? this.tree.byKey.get(key) : null;
    if (node) {
      for (const anc of ancestorsOf(this.tree, node)) {
        this.mapCollapsed.delete(anc.key);
      }
    }
    const id = node?.id;
    if (id && this.detailFor !== id && !checking()) {
      this.detailFor = id;
      this.detailText = null;
      const basePath = this.data?.path || "";
      const detailPath = basePath.endsWith(".md")
        ? `${basePath.slice(0, -3)}-details/${id}.md`
        : null;
      if (detailPath) {
        cx.spawn(async cx => {
          try {
            const text = await readTextFile(detailPath);
            if (this.detailFor === id) {
              this.detailText = text;
              cx.notify();
            }
          } catch {}
        });
      }
    } else if (!id) {
      this.detailFor = null;
      this.detailText = null;
    }
    cx.notify();
  }

  linkSessionToNode(node, session, cx) {
    const key = nodeLinkKey(node);
    if (!key || !session) return;
    const current = Array.isArray(this.manualLinks[key]) ? [...this.manualLinks[key]] : [];
    const exists = current.some(r =>
      (session.address && r.address === session.address) ||
      (session.pane && r.pane === session.pane)
    );
    if (!exists) {
      current.push({
        address: session.address || null,
        pane: session.pane || null,
        label: session.label,
        spaceName: session.spaceName,
        machine: session.machine,
        machineTag: session.machineTag,
        projectSlug: session.projectSlug,
        kind: session.kind,
        isCoord: session.isCoord,
      });
      this.manualLinks = { ...this.manualLinks, [key]: current };
      if (!checking()) saveManualLinks(this.manualLinks);
    }
    this.sessionPickerOpen = false;
    cx.notify();
  }

  unlinkSessionFromNode(node, session, cx) {
    const key = nodeLinkKey(node);
    if (!key || !session) return;
    const current = Array.isArray(this.manualLinks[key]) ? this.manualLinks[key] : [];
    const next = current.filter(r =>
      !(
        (session.address && r.address === session.address) ||
        (session.pane && r.pane === session.pane) ||
        (!session.address && !session.pane && r.label === session.label)
      )
    );
    const updated = { ...this.manualLinks };
    if (next.length > 0) updated[key] = next;
    else delete updated[key];
    this.manualLinks = updated;
    if (!checking()) saveManualLinks(this.manualLinks);
    cx.notify();
  }

  setPreviewMark(node, nextMark, cx) {
    if (!node || node.kind !== "Task") return;
    this.markOverrides.set(node.key, nextMark);
    this.rebuildTree();
    if (this.collapsedGroups.has(nextMark)) {
      this.collapsedGroups.delete(nextMark);
    }
    this.notice = `Preview only: ${node.id || "task"} → ${nextMark} (not written to roadmap.md)`;
    cx.notify();
  }

  switchMode(mode, cx) {
    if (this.subView === mode) return;
    this.subView = mode;
    if (mode === "map" && this.mapFoldMode === "smart") {
      this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
    }
    cx.notify();
  }

  locateInMap(key, cx) {
    this.selectKey(key, cx);
    this.subView = "map";
    if (this.mapFoldMode === "smart") {
      this.mapCollapsed = computeSmartCollapsed(this.tree, key);
    }
    const node = key ? this.tree.byKey.get(key) : null;
    if (node) {
      for (const anc of ancestorsOf(this.tree, node)) {
        this.mapCollapsed.delete(anc.key);
      }
    }
    this.mapPanX = 0;
    this.mapPanY = 0;
    cx.notify();
  }

  toggleStatusGroup(statusKey, cx) {
    if (this.collapsedGroups.has(statusKey)) this.collapsedGroups.delete(statusKey);
    else this.collapsedGroups.add(statusKey);
    cx.notify();
  }

  toggleMapFold(key, cx) {
    if (this.mapCollapsed.has(key)) this.mapCollapsed.delete(key);
    else this.mapCollapsed.add(key);
    cx.notify();
  }

  setMapFoldMode(mode, cx) {
    this.mapFoldMode = mode;
    if (mode === "smart") {
      this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
    } else {
      this.mapCollapsed = new Set();
    }
    cx.notify();
  }

  resetMapView(cx) {
    this.mapZoom = 1.0;
    this.mapPanX = 0;
    this.mapPanY = 0;
    cx.notify();
  }

  linearGroups(live) {
    const q = this.query;
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const groups = [];
    for (const statusKey of LINEAR_STATUS_ORDER) {
      if (this.activeOnly && !ACTIVE_MARKS.has(statusKey)) continue;
      const tasks = this.tree.allTasks.filter(task => {
        if (task.mark !== statusKey) return false;
        if (this.chainIdx !== -1 && task.chainIdx !== this.chainIdx) return false;
        if (this.linkedOnly) {
          const sessions = resolveTaskSessions(task, live, this.manualLinks, handoffs);
          if (!sessions.some(s => s.online)) return false;
        }
        if (q) {
          const hay = `${task.text} ${task.id || ""} ${task.chainTitle} ${task.groupTitle || ""}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
      if (tasks.length === 0) continue;
      groups.push({ state: STATE_BY_KEY[statusKey], tasks });
    }
    return groups;
  }

  visibleLinearTasks(live) {
    const out = [];
    const searching = Boolean(this.query) || this.linkedOnly;
    for (const g of this.linearGroups(live)) {
      if (!searching && this.collapsedGroups.has(g.state.key)) continue;
      for (const task of g.tasks) out.push(task);
    }
    return out;
  }

  onKey(e, cx) {
    const k = e.key;
    if (k === "escape") {
      if (this.sessionPickerOpen) {
        this.sessionPickerOpen = false;
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (props()?.overlay) {
        closeOverlay(props().overlay);
        cx.stop_propagation();
        return;
      }
    }
    if (this.sessionPickerOpen) return;

    if (k === "m" && !e.modifiers?.cmd && !e.modifiers?.ctrl) {
      this.switchMode(this.subView === "list" ? "map" : "list", cx);
      cx.stop_propagation();
      return;
    }
    if (k === "i" && !e.modifiers?.cmd && !e.modifiers?.ctrl) {
      this.inspectorOpen = !this.inspectorOpen;
      cx.notify();
      cx.stop_propagation();
      return;
    }
    if (k === "r" && !e.modifiers?.cmd && !e.modifiers?.ctrl) {
      this.refreshSnapshot(cx);
      cx.stop_propagation();
      return;
    }
    // Enter or 'g': jump directly to the selected task's first online linked Herdr tab!
    if ((k === "enter" || k === "g") && !e.modifiers?.cmd && !e.modifiers?.ctrl) {
      const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
      if (sel) {
        const live = collectLiveSessions();
        const sessions = resolveTaskSessions(sel, live, this.manualLinks, this.data?.coordinator_handoffs);
        const online = sessions.find(s => s.online);
        if (online) {
          focusSession(online);
          cx.stop_propagation();
          return;
        }
      }
    }
    if (this.subView === "list") {
      const live = collectLiveSessions();
      const tasks = this.visibleLinearTasks(live);
      if (k === "down" || k === "j") {
        if (tasks.length > 0) {
          const idx = tasks.findIndex(t => t.key === this.selectedKey);
          const next = tasks[Math.min(tasks.length - 1, Math.max(0, idx + 1))];
          if (next) this.selectKey(next.key, cx);
        }
        cx.stop_propagation();
        return;
      }
      if (k === "up" || k === "k") {
        if (tasks.length > 0) {
          const idx = tasks.findIndex(t => t.key === this.selectedKey);
          const next = tasks[Math.max(0, idx < 0 ? 0 : idx - 1)];
          if (next) this.selectKey(next.key, cx);
        }
        cx.stop_propagation();
        return;
      }
      const st = STATES.find(s => s.hotkey === k);
      if (st) {
        const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
        if (sel?.kind === "Task") {
          this.setPreviewMark(sel, st.key, cx);
          cx.stop_propagation();
        }
      }
    } else if (this.subView === "map") {
      if (k === "=" || k === "+") { this.mapZoom = clamp(this.mapZoom + 0.12, 0.55, 1.5); cx.notify(); cx.stop_propagation(); }
      else if (k === "-") { this.mapZoom = clamp(this.mapZoom - 0.12, 0.55, 1.5); cx.notify(); cx.stop_propagation(); }
      else if (k === "0") { this.resetMapView(cx); cx.stop_propagation(); }
    }
  }

  // ---------- TOPBAR ----------
  renderTopbar(t, live, cx) {
    const stats = this.tree.stats;
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const linkedOnlineCount = this.tree.allTasks.filter(task =>
      resolveTaskSessions(task, live, this.manualLinks, handoffs).some(s => s.online)
    ).length;

    const segBtn = (id, label, iconName) => {
      const active = this.subView === id;
      return h_flex().id(`rb-mode-${id}`).h(26).px(10).gap(5).items_center().rounded(6).cursor_pointer()
        .text_size(12).font_medium()
        .when(active, el => el.bg(t.selected))
        .text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.switchMode(id, cx))
        .child(icon(iconName, 13).text_color(active ? t.accent : t.dim))
        .child(label);
    };

    return h_flex().h(44).flex_none().px(14).gap(12).items_center().justify_between()
      .bg(t.chrome).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center().min_w(0).flex_1()
        .child(icon("custom-icons/list-checks.svg", 15).text_color(t.accent))
        .child(div().text_size(13.5).font_semibold().text_color(t.foreground).child("Roadboard"))
        .child(div().text_size(12).text_color(t.muted).truncate().child(this.tree.root.text))
        .child(h_flex().gap(5).items_center().px(7).py(2).rounded(999).bg(t.background).border_1().border_color(t.border)
          .child(div().size(6).rounded_full().bg(this.loading ? t.working : t.done))
          .child(div().text_size(10.5).text_color(t.muted).child(this.loading ? "syncing…" : this.source)))
        .child(div().px(7).py(2).rounded(999).bg(t.background).border_1().border_color(t.border)
          .text_size(11).text_color(t.muted).child(`${stats.done}/${stats.nonCancelled}`))
        .when(linkedOnlineCount > 0, el => el.child(
          h_flex().gap(4).items_center().px(7).py(2).rounded(999).bg(t.background).border_1().border_color(t.border)
            .child(div().size(5).rounded_full().bg(t.working))
            .child(div().text_size(10.5).text_color(t.muted).child(`${linkedOnlineCount} linked`))
        )))
      .child(h_flex().gap(2).p(2).rounded(8).bg(t.background).border_1().border_color(t.border).flex_none()
        .child(segBtn("list", "List", "custom-icons/list-checks.svg"))
        .child(segBtn("map", "Map", "git-branch")))
      .child(h_flex().gap(6).items_center().justify_end().flex_1()
        .child(h_flex().w(200).h(26).rounded(6).bg(t.background).border_1().border_color(t.border).px(7).gap(6)
          .items_center()
          .child(icon("search", 13).text_color(t.dim))
          .child(Input.new(this.searchInput).flex_1().h_full().text_size(12).text_color(t.foreground)))
        .child(h_flex().id("rb-refresh").h(26).px(8).items_center().rounded(6).cursor_pointer()
          .text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Reload snapshot (r)")
          .on_click((_e, cx) => this.refreshSnapshot(cx))
          .child("Refresh"))
        .child(h_flex().id("rb-toggle-insp").size(26).items_center().justify_center().rounded(6).cursor_pointer()
          .when(this.inspectorOpen, el => el.bg(t.selected))
          .text_color(this.inspectorOpen ? t.foreground : t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Toggle Inspector (i)")
          .on_click((_e, cx) => { this.inspectorOpen = !this.inspectorOpen; cx.notify(); })
          .child(icon("panel-right", 14)))
        .when(Boolean(props()?.overlay), el => el.child(
          h_flex().id("rb-close").size(26).items_center().justify_center().rounded(6).cursor_pointer()
            .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Close (Esc)")
            .on_click(() => closeOverlay(props().overlay))
            .child(icon("x", 15))
        )));
  }

  // ---------- SHARED CHAIN FILTER BAR ----------
  renderChainChips(t, onSelectChain) {
    const chip = (idx, label, r) => {
      const active = this.chainIdx === idx;
      const dotColor = r ? (r.blocked > 0 ? t.blocked : r.started > 0 ? t.working : (r.nonCancelled > 0 && r.done === r.nonCancelled) ? t.done : t.dim) : null;
      return h_flex().id(`rb-chip-${this.subView}-${idx}`).h(23).px(8).gap(5).items_center().rounded(999).cursor_pointer().flex_none()
        .border_1().border_color(active ? t.accent : t.border)
        .when(active, el => el.bg(t.selected))
        .text_size(11).text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => onSelectChain(idx, cx))
        .when(Boolean(dotColor), el => el.child(div().size(5).rounded_full().bg(dotColor)))
        .child(label)
        .when(Boolean(r), el => el.child(div().text_size(10).text_color(t.dim).child(`${r.done}/${r.nonCancelled}`)));
    };
    return [
      chip(-1, "All Chains", null),
      ...this.tree.root.children.map(c => chip(c.chainIdx, c.text, c.rollup)),
    ];
  }

  // ---------- INLINE JUMPABLE SESSION PILL (used on Linear rows) ----------
  renderRowSessionPill(t, task, sessions, cx) {
    const online = sessions.filter(s => s.online);
    if (online.length === 0) return null;
    const primary = online.find(s => s.status === "blocked") || online.find(s => s.status === "working") || online[0];
    const st = statusAppearance(primary.status, t);
    const extra = online.length > 1 ? ` +${online.length - 1}` : "";
    return h_flex().id(`rb-jump-row-${task.key}`).h(22).px(7).gap(5).items_center().rounded(999).cursor_pointer().flex_none()
      .bg(t.chrome).border_1().border_color(primary.status === "blocked" ? t.blocked : primary.status === "working" ? t.working : t.accent)
      .hover(s => s.bg(t.selected))
      .tooltip(`Jump to ${primary.isCoord ? "coord" : "session"}: ${primary.label} (${primary.machineTag})`)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => {
        cx.stop_propagation();
        focusSession(primary);
      })
      .child(div().size(6).rounded_full().bg(st.color).flex_none())
      .when(primary.isCoord, el => el.child(
        div().text_size(9.5).font_semibold().text_color(t.accent).child("coord")
      ))
      .child(div().max_w(130).truncate().text_size(10.5).font_medium().text_color(t.foreground).child(`${primary.label}${extra}`))
      .child(div().text_size(10).text_color(t.accent).child("↗"));
  }

  // ---------- MODE 1: LINEAR STATUS-GROUPED LIST ----------
  renderLinearMode(t, live, cx) {
    const groups = this.linearGroups(live);
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const totalVisible = groups.reduce((acc, g) => acc + g.tasks.length, 0);
    const searching = Boolean(this.query) || this.linkedOnly;

    const filterBar = h_flex().h(40).flex_none().px(14).gap(8).items_center().justify_between()
      .bg(t.background).border_b(1).border_color(t.border)
      .child(h_flex().gap(6).items_center().min_w(0).flex_1().overflow_x_scroll()
        .child(h_flex().gap(2).p(2).rounded(6).bg(t.chrome).border_1().border_color(t.border).flex_none()
          .child(h_flex().id("rb-lin-active").h(21).px(8).items_center().rounded(4).cursor_pointer()
            .text_size(11).font_medium()
            .when(this.activeOnly, el => el.bg(t.selected))
            .text_color(this.activeOnly ? t.foreground : t.muted)
            .hover(s => s.bg(this.activeOnly ? t.selected : t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.activeOnly = true; cx.notify(); })
            .child("Active"))
          .child(h_flex().id("rb-lin-all").h(21).px(8).items_center().rounded(4).cursor_pointer()
            .text_size(11).font_medium()
            .when(!this.activeOnly, el => el.bg(t.selected))
            .text_color(!this.activeOnly ? t.foreground : t.muted)
            .hover(s => s.bg(!this.activeOnly ? t.selected : t.hover).text_color(t.foreground))
            .on_click((_e, cx) => { this.activeOnly = false; cx.notify(); })
            .child("All")))
        // Linked-sessions-only quick filter
        .child(h_flex().id("rb-lin-linked").h(23).px(8).gap(5).items_center().rounded(6).cursor_pointer().flex_none()
          .border_1().border_color(this.linkedOnly ? t.accent : t.border)
          .when(this.linkedOnly, el => el.bg(t.selected))
          .text_size(11).text_color(this.linkedOnly ? t.foreground : t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.linkedOnly = !this.linkedOnly; cx.notify(); })
          .child(icon("terminal", 11).text_color(this.linkedOnly ? t.accent : t.dim))
          .child("Linked"))
        .child(div().w(1).h(16).bg(t.border).flex_none())
        .children(this.renderChainChips(t, (idx, cx) => { this.chainIdx = idx; cx.notify(); })))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${totalVisible} issues`));

    const sections = groups.map(group => {
      const st = group.state;
      const collapsed = !searching && this.collapsedGroups.has(st.key);
      const isTerminal = st.key === "Done" || st.key === "Cancelled";

      const header = h_flex().id(`rb-grp-hdr-${st.key}`).h(32).px(14).gap(8).items_center().justify_between()
        .bg(t.chrome).border_b(1).border_color(t.border).cursor_pointer()
        .hover(s => s.bg(t.hover))
        .on_click((_e, cx) => this.toggleStatusGroup(st.key, cx))
        .child(h_flex().gap(7).items_center()
          .child(div().w(12).text_size(10).text_color(t.dim).child(collapsed ? "▸" : "▾"))
          .child(div().w(14).text_size(12.5).font_semibold().text_color(st.color(t)).child(st.glyph))
          .child(div().text_size(12).font_semibold().text_color(t.foreground).child(st.label))
          .child(div().px(6).py(1).rounded(999).bg(t.background).text_size(10.5).text_color(t.dim).child(String(group.tasks.length))))
        .when(collapsed, el => el.child(
          div().text_size(10.5).text_color(t.dim).child("Click to expand")
        ));

      const rows = collapsed ? [] : group.tasks.map(task => {
        const selected = task.key === this.selectedKey;
        const ctx = shortContext(task);
        const hasSubtasks = task.children.length > 0 && task.rollup.nonCancelled > 0;
        const sessions = resolveTaskSessions(task, live, this.manualLinks, handoffs);
        const sessionPill = this.renderRowSessionPill(t, task, sessions, cx);

        return h_flex().id(`rb-lin-row-${task.key}`).h(35).px(14).gap(10).items_center()
          .border_b(1).border_color(t.border).cursor_pointer()
          .when(selected, el => el.bg(t.selected))
          .hover(s => s.bg(selected ? t.selected : t.hover))
          .on_click((_e, cx) => this.selectKey(task.key, cx))
          .child(div().w(16).flex_none().text_size(13).font_semibold().text_color(st.color(t)).child(st.glyph))
          .child(div().w(44).flex_none().text_size(11.5).text_color(t.dim).child(task.id || "—"))
          .child(div().flex_1().min_w(0).truncate().text_size(13)
            .when(isTerminal, el => el.text_color(t.dim).line_through())
            .when(!isTerminal, el => el.text_color(t.foreground))
            .child(task.text))
          .child(h_flex().gap(6).items_center().flex_none()
            .when(Boolean(sessionPill), el => el.child(sessionPill))
            .when(Boolean(task.parentTaskId), el => el.child(
              div().px(6).py(1).rounded(4).bg(t.chrome).border_1().border_color(t.border)
                .text_size(10.5).text_color(t.dim).child(`↳ ${task.parentTaskId}`)
            ))
            .child(div().px(7).py(1).rounded(999).bg(t.chrome).border_1().border_color(t.border)
              .text_size(10.5).text_color(t.muted).child(ctx))
            .when(hasSubtasks, el => el.child(
              div().px(6).py(1).rounded(4).bg(t.chrome).border_1().border_color(t.border)
                .text_size(10.5).text_color(t.dim).child(`${task.rollup.done}/${task.rollup.nonCancelled}`)
            )));
      });

      return v_flex().w_full().child(header).children(rows);
    });

    return v_flex().flex_1().min_w(0).h_full().bg(t.background)
      .child(filterBar)
      .child(v_flex().id("rb-linear-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover")
        .when(sections.length === 0, el => el.child(
          div().p(28).text_size(12.5).text_color(t.dim).child(
            this.loading
              ? "Loading roadmap…"
              : this.linkedOnly
                ? "No tasks linked to a live Herdr session yet. Select any task and click '+ Link session' in the Inspector."
                : "No matching tasks."
          )
        ))
        .children(sections));
  }

  // ---------- MODE 2: HORIZONTAL MINDMAP DAG ----------
  renderMapMode(t, live, cx) {
    const layout = buildMapLayout(this.tree, this.mapCollapsed, this.chainIdx, this.activeOnly, this.query);
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const k = this.mapZoom;
    const ox = this.mapPanX;
    const oy = this.mapPanY;

    const selNode = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    const upKeys = new Set();
    const downKeys = new Set();
    if (selNode && selNode.kind !== "Root") {
      upKeys.add("root");
      for (const a of ancestorsOf(this.tree, selNode)) upKeys.add(a.key);
      upKeys.add(selNode.key);
      for (const d of descendantsOf(selNode)) downKeys.add(d.key);
    }
    const hasFocus = upKeys.size > 0;

    const edgeEls = [];
    for (let i = 0; i < layout.edges.length; i++) {
      const e = layout.edges[i];
      const isUp = hasFocus && upKeys.has(e.from.node.key) && upKeys.has(e.to.node.key);
      const isDown = hasFocus && (e.from.node.key === this.selectedKey || downKeys.has(e.from.node.key)) && downKeys.has(e.to.node.key);
      const isDim = hasFocus && !isUp && !isDown;
      const color = isUp ? t.accent : isDown ? t.muted : t.border;
      const thick = isUp ? 2 : 1;

      const x1 = Math.round(e.fromX * k + ox);
      const y1 = Math.round(e.fromY * k + oy);
      const x2 = Math.round(e.toX * k + ox);
      const y2 = Math.round(e.toY * k + oy);
      const xm = Math.round((x1 + x2) / 2);

      if (xm > x1) {
        edgeEls.push(div().absolute().left(x1).top(y1).w(xm - x1).h(thick).bg(color)
          .when(isDim, el => el.opacity(0.32)));
      }
      if (y2 !== y1) {
        edgeEls.push(div().absolute().left(xm).top(Math.min(y1, y2)).w(thick).h(Math.abs(y2 - y1) + thick).bg(color)
          .when(isDim, el => el.opacity(0.32)));
      }
      if (x2 > xm) {
        edgeEls.push(div().absolute().left(xm).top(y2).w(x2 - xm).h(thick).bg(color)
          .when(isDim, el => el.opacity(0.32)));
      }
    }

    const nodeEls = layout.boxes.map(box => {
      const n = box.node;
      const isSel = n.key === this.selectedKey;
      const isUp = hasFocus && upKeys.has(n.key);
      const isDown = hasFocus && downKeys.has(n.key);
      const isDim = hasFocus && !isUp && !isDown;

      const x = Math.round(box.x * k + ox);
      const y = Math.round(box.y * k + oy);
      const w = Math.max(60, Math.round(box.w * k));
      const h = Math.max(20, Math.round(box.h * k));
      const fontSize = clamp(Math.round(12 * k), 9, 15);
      const smallFont = clamp(Math.round(10 * k), 8, 12);

      const stMeta = n.kind === "Task" ? (STATE_BY_KEY[n.mark] || STATE_BY_KEY.Open) : null;
      const isDone = n.mark === "Done" || n.mark === "Cancelled";
      const linkedOnline = n.kind === "Task"
        ? resolveTaskSessions(n, live, this.manualLinks, handoffs).filter(s => s.online)
        : [];
      const primaryLive = linkedOnline[0] || null;
      const liveApp = primaryLive ? statusAppearance(primaryLive.status, t) : null;

      const bgColor = n.kind === "Root" ? t.raised
        : n.kind === "Group" ? t.background
        : isSel ? t.selected : t.chrome;
      const borderColor = isSel ? t.accent : isUp ? t.accent : t.border;

      const card = h_flex().id(`rb-map-node-${n.key}`).w(w).h(h).px(Math.round(9 * k)).gap(Math.round(6 * k))
        .items_center().rounded(n.kind === "Root" ? 10 : n.kind === "Group" ? 14 : 7)
        .bg(bgColor).border_1().border_color(borderColor).cursor_pointer()
        .when(n.kind === "Chain", el => el.border_l(3).border_color(isSel ? t.accent : chainStripeColor(n, t)))
        .hover(s => s.bg(isSel ? t.selected : t.hover))
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .on_click((_e, cx) => {
          cx.stop_propagation();
          this.selectKey(n.key, cx);
        })
        .when(Boolean(stMeta), el => el.child(
          div().flex_none().text_size(fontSize).font_semibold().text_color(stMeta.color(t)).child(stMeta.glyph)
        ))
        .when(Boolean(n.id) && n.kind === "Task", el => el.child(
          div().px(4).py(1).rounded(4).bg(t.background).text_size(smallFont).text_color(t.dim).flex_none().child(n.id)
        ))
        .child(div().flex_1().min_w(0).truncate().text_size(fontSize)
          .when(n.kind === "Root" || n.kind === "Chain", el => el.font_semibold().text_color(t.foreground))
          .when(n.kind === "Group", el => el.font_medium().text_color(t.muted))
          .when(n.kind === "Task" && isDone, el => el.text_color(t.dim).line_through())
          .when(n.kind === "Task" && !isDone, el => el.text_color(t.foreground))
          .child(n.text))
        // Direct jump button on Map card when linked to a live Herdr session
        .when(Boolean(primaryLive), el => el.child(
          h_flex().id(`rb-map-jump-${n.key}`).h(Math.max(15, Math.round(18 * k))).px(5).gap(3).items_center().rounded(999)
            .bg(t.background).border_1().border_color(liveApp.color).flex_none()
            .tooltip(`Jump to ${primaryLive.label}`)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => { cx.stop_propagation(); focusSession(primaryLive); })
            .child(div().size(5).rounded_full().bg(liveApp.color))
            .child(div().text_size(smallFont).text_color(t.accent).child("↗"))
        ))
        .when((n.kind === "Root" || n.kind === "Chain" || n.children.length > 0) && n.rollup.nonCancelled > 0, el => el.child(
          div().flex_none().text_size(smallFont).text_color(t.dim).child(`${n.rollup.done}/${n.rollup.nonCancelled}`)
        ));

      const pill = box.hasKids
        ? h_flex().id(`rb-map-pill-${n.key}`).h(Math.max(16, Math.round(18 * k))).px(box.isCollapsed ? 6 : 4)
            .ml(Math.round(4 * k)).items_center().justify_center().rounded(999)
            .bg(box.isCollapsed ? t.selected : t.chrome).border_1().border_color(box.isCollapsed ? t.accent : t.border)
            .text_size(smallFont).font_medium().text_color(box.isCollapsed ? t.accent : t.dim)
            .hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .on_click((_e, cx) => {
              cx.stop_propagation();
              this.toggleMapFold(n.key, cx);
            })
            .child(box.isCollapsed ? `+${box.hiddenCount}` : "−")
        : null;

      return h_flex().absolute().left(x).top(y).items_center()
        .when(isDim, el => el.opacity(0.36))
        .child(card)
        .when(Boolean(pill), el => el.child(pill));
    });

    const foldBtn = (mode, label) => {
      const active = this.mapFoldMode === mode;
      return h_flex().id(`rb-map-fold-${mode}`).h(21).px(8).items_center().rounded(4).cursor_pointer()
        .text_size(11).font_medium()
        .when(active, el => el.bg(t.selected))
        .text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setMapFoldMode(mode, cx))
        .child(label);
    };

    const mapToolbar = h_flex().h(40).flex_none().px(14).gap(8).items_center().justify_between()
      .bg(t.background).border_b(1).border_color(t.border)
      .child(h_flex().gap(6).items_center().min_w(0).flex_1().overflow_x_scroll()
        .child(h_flex().gap(2).p(2).rounded(6).bg(t.chrome).border_1().border_color(t.border).flex_none()
          .child(foldBtn("smart", "Smart"))
          .child(foldBtn("all", "Expand All")))
        .child(h_flex().id("rb-map-active").h(23).px(8).gap(5).items_center().rounded(6).cursor_pointer().flex_none()
          .border_1().border_color(this.activeOnly ? t.working : t.border)
          .when(this.activeOnly, el => el.bg(t.selected))
          .text_size(11).text_color(this.activeOnly ? t.foreground : t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.activeOnly = !this.activeOnly; cx.notify(); })
          .child(div().size(6).rounded_full().bg(this.activeOnly ? t.working : t.dim))
          .child("Active Only"))
        .child(div().w(1).h(16).bg(t.border).flex_none())
        .children(this.renderChainChips(t, (idx, cx) => { this.chainIdx = idx; this.resetMapView(cx); })))
      .child(h_flex().gap(3).items_center().flex_none()
        .child(h_flex().id("rb-zoom-out").size(24).items_center().justify_center().rounded(5).cursor_pointer()
          .bg(t.chrome).border_1().border_color(t.border).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.mapZoom = clamp(this.mapZoom - 0.12, 0.55, 1.5); cx.notify(); })
          .child(icon("minus", 12)))
        .child(div().w(42).text_center().text_size(11).text_color(t.muted).child(`${Math.round(this.mapZoom * 100)}%`))
        .child(h_flex().id("rb-zoom-in").size(24).items_center().justify_center().rounded(5).cursor_pointer()
          .bg(t.chrome).border_1().border_color(t.border).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.mapZoom = clamp(this.mapZoom + 0.12, 0.55, 1.5); cx.notify(); })
          .child(icon("plus", 12)))
        .child(h_flex().id("rb-zoom-fit").h(24).px(8).items_center().rounded(5).cursor_pointer()
          .bg(t.chrome).border_1().border_color(t.border).text_size(11).text_color(t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.resetMapView(cx))
          .child("Reset")));

    const stage = div().id("rb-map-stage").relative().flex_1().min_h(0).size_full().overflow_hidden()
      .bg(t.background).cursor_grab()
      .on_mouse_down("left", (e, cx) => {
        this.dragging = true;
        this.dragStartX = e.position.x;
        this.dragStartY = e.position.y;
        this.dragOrigPanX = this.mapPanX;
        this.dragOrigPanY = this.mapPanY;
        cx.notify();
      })
      .on_mouse_move((e, cx) => {
        if (!this.dragging) return;
        if (e.pressed_button !== "left") { this.dragging = false; return; }
        this.mapPanX = this.dragOrigPanX + (e.position.x - this.dragStartX);
        this.mapPanY = this.dragOrigPanY + (e.position.y - this.dragStartY);
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.dragging) { this.dragging = false; cx.notify(); }
      })
      .on_scroll_wheel((e, cx) => {
        if (e.modifiers?.cmd || e.modifiers?.ctrl) {
          const factor = e.delta.y > 0 ? 1.06 : 0.94;
          this.mapZoom = clamp(this.mapZoom * factor, 0.55, 1.5);
        } else {
          this.mapPanX += e.delta.x;
          this.mapPanY += e.delta.y;
        }
        cx.notify();
      })
      .children(edgeEls)
      .children(nodeEls)
      .child(h_flex().absolute().left(12).bottom(10).px(9).py(4).rounded(6)
        .bg(t.chrome).border_1().border_color(t.border).opacity(0.9)
        .text_size(10.5).text_color(t.dim)
        .child("Drag or scroll to pan · ⌘+scroll zoom · Click node to trace lineage · Click ↗ to jump to tab"));

    return v_flex().flex_1().min_w(0).h_full()
      .child(mapToolbar)
      .child(stage);
  }

  // ---------- HERDR SESSIONS PANEL INSIDE INSPECTOR ----------
  renderSessionsSection(t, node, live, cx) {
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const linked = resolveTaskSessions(node, live, this.manualLinks, handoffs);
    const detailProject = parseFrontmatterProject(this.detailText);
    const suggestions = suggestSessionsForNode(node, detailProject, live, linked);

    const linkedIds = new Set(linked.map(s => s.address || s.pane).filter(Boolean));
    const q = this.sessionFilter;
    const pickerList = this.sessionPickerOpen
      ? live.list.filter(s => {
          if (linkedIds.has(s.address || s.pane)) return false;
          if (!q) return true;
          const hay = `${s.label} ${s.spaceName} ${s.projectSlug} ${s.machineTag} ${s.isCoord ? "coord" : "session"}`.toLowerCase();
          return hay.includes(q);
        })
      : [];

    const renderLinkedCard = (s, idx) => {
      const st = s.online ? statusAppearance(s.status, t) : { label: "offline", color: t.dim };
      const uid = s.address || s.pane || String(idx);
      return h_flex().id(`rb-linked-${uid}`).p(8).gap(8).items_center().justify_between().rounded(6)
        .bg(t.background).border_1().border_color(s.online ? t.border : t.border)
        .when(s.online, el => el.cursor_pointer().hover(h => h.bg(t.hover)))
        .on_click((_e, cx) => {
          if (s.online) focusSession(s);
          cx.stop_propagation();
        })
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(5).items_center()
            .child(div().size(6).rounded_full().bg(st.color).flex_none())
            .when(s.isCoord, el => el.child(
              div().px(4).py(1).rounded(3).bg(t.selected).text_size(9.5).font_semibold().text_color(t.accent).child("coord")
            ))
            .child(div().flex_1().min_w(0).truncate().text_size(12).font_medium()
              .text_color(s.online ? t.foreground : t.dim).child(s.label)))
          .child(h_flex().gap(6).items_center().text_size(10.5).text_color(t.dim)
            .child(div().text_color(st.color).child(st.label))
            .when(Boolean(s.spaceName), el => el.child(`· ${truncStr(s.spaceName, 18)}`))
            .when(s.machineTag && s.machineTag !== "local", el => el.child(`· ${s.machineTag}`))))
        .child(h_flex().gap(4).items_center().flex_none()
          .when(s.online, el => el.child(
            h_flex().id(`rb-jump-insp-${uid}`).h(22).px(7).gap(3).items_center().rounded(5)
              .bg(t.selected).text_size(10.5).font_medium().text_color(t.accent)
              .hover(h => h.bg(t.hover))
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); focusSession(s); })
              .child("Open ↗")
          ))
          .when(s.source === "manual", el => el.child(
            h_flex().id(`rb-unlink-${uid}`).size(22).items_center().justify_center().rounded(5).cursor_pointer()
              .text_color(t.dim).hover(h => h.bg(t.hover).text_color(t.foreground))
              .tooltip("Unlink session")
              .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
              .on_click((_e, cx) => { cx.stop_propagation(); this.unlinkSessionFromNode(node, s, cx); })
              .child(icon("x", 12))
          )));
    };

    const renderPickerRow = (s, tag, idx) => {
      const st = statusAppearance(s.status, t);
      const uid = s.address || s.pane || String(idx);
      return h_flex().id(`rb-pick-${tag}-${uid}`).px(8).py(6).gap(6).items_center().justify_between().rounded(5)
        .bg(t.background).border_1().border_color(t.border)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(5).items_center()
            .child(div().size(5).rounded_full().bg(st.color).flex_none())
            .when(s.isCoord, el => el.child(
              div().px(4).rounded(3).bg(t.chrome).text_size(9.5).font_semibold().text_color(t.accent).child("coord")
            ))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(s.label)))
          .child(div().text_size(10).text_color(t.dim).truncate()
            .child([st.label, s.spaceName, s.machineTag !== "local" ? s.machineTag : null].filter(Boolean).join(" · "))))
        .child(h_flex().gap(4).items_center().flex_none()
          .child(h_flex().id(`rb-pick-link-${tag}-${uid}`).h(21).px(7).items_center().rounded(4).cursor_pointer()
            .bg(t.selected).text_size(10.5).font_medium().text_color(t.accent)
            .hover(h => h.bg(t.hover))
            .on_click((_e, cx) => this.linkSessionToNode(node, s, cx))
            .child("Link"))
          .child(h_flex().id(`rb-pick-go-${tag}-${uid}`).h(21).px(5).items_center().rounded(4).cursor_pointer()
            .bg(t.chrome).border_1().border_color(t.border).text_size(10.5).text_color(t.muted)
            .hover(h => h.bg(t.hover).text_color(t.foreground))
            .tooltip("Jump to tab")
            .on_click(() => focusSession(s))
            .child("↗")));
    };

    return v_flex().gap(6)
      .child(h_flex().items_center().justify_between()
        .child(h_flex().gap(5).items_center()
          .child(icon("terminal", 12).text_color(t.dim))
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(`HERDR SESSIONS (${linked.length})`)))
        .child(h_flex().id("rb-open-picker").h(22).px(7).gap(4).items_center().rounded(5).cursor_pointer()
          .bg(this.sessionPickerOpen ? t.selected : t.background).border_1().border_color(this.sessionPickerOpen ? t.accent : t.border)
          .text_size(10.5).font_medium().text_color(this.sessionPickerOpen ? t.accent : t.muted)
          .hover(h => h.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.sessionPickerOpen = !this.sessionPickerOpen; cx.notify(); })
          .child(this.sessionPickerOpen ? "Done" : "+ Link session")))
      // Linked session cards
      .when(linked.length > 0, el => el.child(
        v_flex().gap(5).children(linked.map(renderLinkedCard))
      ))
      // Empty hint when nothing linked and picker closed
      .when(linked.length === 0 && !this.sessionPickerOpen && suggestions.length === 0, el => el.child(
        div().px(9).py(7).rounded(6).bg(t.background).border_1().border_color(t.border)
          .text_size(11).text_color(t.dim).child("Not linked to a running session yet.")
      ))
      // Smart suggestions from sidebar (one-click Link or Jump!)
      .when(!this.sessionPickerOpen && suggestions.length > 0, el => el.child(
        v_flex().gap(4)
          .child(div().text_size(10).text_color(t.dim).child(
            linked.length === 0 ? "SUGGESTED FROM SIDEBAR" : "MORE RELATED SESSIONS"
          ))
          .children(suggestions.slice(0, linked.length === 0 ? 3 : 2).map((item, idx) =>
            renderPickerRow(item.session, `sug-${idx}`, idx)
          ))
      ))
      // Inline searchable sidebar session picker
      .when(this.sessionPickerOpen, el => el.child(
        v_flex().p(8).gap(6).rounded(7).bg(t.background).border_1().border_color(t.accent)
          .child(h_flex().h(25).px(7).gap(6).items_center().rounded(5).bg(t.chrome).border_1().border_color(t.border)
            .child(icon("search", 12).text_color(t.dim))
            .child(Input.new(this.sessionFilterInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
          .child(v_flex().max_h(220).gap(4).overflow_y_scrollbar().mode("hover")
            .when(pickerList.length === 0, d => d.child(
              div().p(8).text_size(11).text_color(t.dim).child("No matching sidebar sessions.")
            ))
            .children(pickerList.slice(0, 25).map((s, idx) => renderPickerRow(s, "all", idx))))
      ));
  }

  // ---------- RIGHT INSPECTOR (shared across List & Map) ----------
  renderInspector(t, live, cx) {
    if (!this.inspectorOpen) return null;
    const node = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    if (!node) {
      return v_flex().w(360).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
        .p(20).items_center().justify_center()
        .child(div().text_size(12).text_color(t.dim).child("Select any issue to inspect details"));
    }

    const isTask = node.kind === "Task";
    const stMeta = isTask ? (STATE_BY_KEY[node.mark] || STATE_BY_KEY.Open) : null;
    const crumbs = ancestorsOf(this.tree, node).reverse().map(a => a.text).join(" › ");
    const parentTask = node.parentTaskKey ? this.tree.byKey.get(node.parentTaskKey) : null;

    const stateButton = s => {
      const active = node.mark === s.key;
      return h_flex().id(`rb-set-${s.key}`).h(24).px(7).gap(4).items_center().rounded(5).cursor_pointer()
        .border_1().border_color(active ? s.color(t) : t.border)
        .when(active, el => el.bg(t.selected))
        .text_size(11).text_color(active ? t.foreground : t.muted)
        .hover(h => h.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setPreviewMark(node, s.key, cx))
        .child(div().text_color(s.color(t)).child(s.glyph))
        .child(s.label);
    };

    const noteLines = (this.detailText || "").split("\n").slice(0, 80);

    return v_flex().w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
      .p(14).gap(12).overflow_y_scrollbar().mode("hover")
      // Header + Locate in Map button
      .child(v_flex().gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(crumbs || "Roadmap"))
          .when(this.subView === "list", el => el.child(
            h_flex().id("rb-locate-map").h(22).px(7).gap(4).items_center().rounded(5).cursor_pointer().flex_none()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(10.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.locateInMap(node.key, cx))
              .child(icon("git-branch", 11).text_color(t.accent))
              .child("Locate in Map")
          )))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
            .text_size(10.5).text_color(t.muted).child(node.kind))
          .when(Boolean(node.id), el => el.child(
            div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
              .text_size(11).font_semibold().text_color(t.accent).child(`^${node.id}`)
          ))
          .when(Boolean(stMeta), el => el.child(
            h_flex().gap(4).items_center().px(6).py(1).rounded(4).bg(t.background)
              .text_size(11).text_color(stMeta.color(t)).child(stMeta.glyph).child(stMeta.label)
          )))
        .child(div().text_size(14).font_semibold().line_height("20px").text_color(t.foreground).child(node.text)))
      // Live Herdr sessions linkage & 1-click tab jump (front and center!)
      .child(this.renderSessionsSection(t, node, live, cx))
      // Parent task jump link (when sub-issue)
      .when(Boolean(parentTask), el => el.child(
        v_flex().gap(4)
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("PARENT ISSUE"))
          .child(h_flex().id("rb-insp-parent").h(26).px(8).gap(6).items_center().rounded(5)
            .bg(t.background).border_1().border_color(t.border).cursor_pointer().hover(s => s.bg(t.hover))
            .on_click((_e, cx) => this.selectKey(parentTask.key, cx))
            .child(div().text_size(11).text_color((STATE_BY_KEY[parentTask.mark] || STATE_BY_KEY.Open).color(t))
              .child((STATE_BY_KEY[parentTask.mark] || STATE_BY_KEY.Open).glyph))
            .when(Boolean(parentTask.id), d => d.child(div().text_size(10.5).text_color(t.dim).child(parentTask.id)))
            .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(parentTask.text)))
      ))
      // Status switcher (for Tasks)
      .when(isTask, el => el.child(
        v_flex().gap(6)
          .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("STATUS (PREVIEW)"))
          .child(h_flex().gap(5).flex_wrap().children(STATES.map(stateButton)))
      ))
      .when(Boolean(this.notice), el => el.child(
        div().p(8).rounded(6).bg(t.background).border_1().border_color(t.border)
          .text_size(11).text_color(t.accent).child(this.notice)
      ))
      // Direct sub-issues
      .when(node.children.length > 0, el => el.child(
        v_flex().gap(5)
          .child(h_flex().justify_between().items_center()
            .child(div().text_size(10.5).font_semibold().text_color(t.dim).child(`SUB-ISSUES (${node.children.length})`))
            .when(node.rollup.nonCancelled > 0, h => h.child(
              div().text_size(10.5).text_color(t.dim).child(`${node.rollup.done}/${node.rollup.nonCancelled} done`)
            )))
          .children(node.children.slice(0, 12).map(ch => {
            const cm = ch.kind === "Task" ? (STATE_BY_KEY[ch.mark] || STATE_BY_KEY.Open) : null;
            return h_flex().id(`rb-insp-ch-${ch.key}`).h(25).px(7).gap(6).items_center().rounded(5)
              .bg(t.background).cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => this.selectKey(ch.key, cx))
              .child(div().text_size(11).text_color(cm ? cm.color(t) : t.dim).child(cm ? cm.glyph : "▪"))
              .when(Boolean(ch.id), d => d.child(div().text_size(10.5).text_color(t.dim).child(ch.id)))
              .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(ch.text));
          }))
      ))
      // Details markdown note
      .child(v_flex().gap(6).flex_1()
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("DETAILS NOTE"))
        .child(v_flex().p(10).rounded(7).bg(t.background).border_1().border_color(t.border).gap(3)
          .when(!node.id, el => el.child(div().text_size(11.5).text_color(t.dim).child("No detail ^id on this node.")))
          .when(Boolean(node.id) && !this.detailText, el => el.child(
            div().text_size(11.5).text_color(t.dim).child(`No detail file yet (roadmap-details/${node.id}.md).`)
          ))
          .when(Boolean(this.detailText), el => el.children(
            noteLines.map(line =>
              div().text_size(11.5).line_height("17px")
                .text_color(line.startsWith("#") ? t.foreground : t.muted)
                .when(line.startsWith("#"), d => d.font_semibold())
                .child(line || " ")
            )
          ))));
  }

  render(cx) {
    const t = theme();
    const live = collectLiveSessions();
    const inspector = this.renderInspector(t, live, cx);
    const isOverlay = Boolean(props()?.overlay);

    return v_flex().id("roadboard-root").size_full().track_focus(this.handle)
      .bg(t.background).text_color(t.foreground).overflow_hidden()
      .when(isOverlay, el => el.rounded(10).border_1().border_color(t.border))
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.renderTopbar(t, live, cx))
      .child(h_flex().flex_1().min_h(0).size_full()
        .child(this.subView === "list" ? this.renderLinearMode(t, live, cx) : this.renderMapMode(t, live, cx))
        .when(Boolean(inspector), el => el.child(inspector)))
      .child(h_flex().h(25).flex_none().px(14).items_center().justify_between()
        .bg(t.chrome).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
        .child(this.data?.path || "")
        .child("Enter/g jump to linked tab · m switch List/Map · i inspector · r refresh · j/k nav · 0-6 status"));
  }
}
