// Roadboard native GPUI Tab mod — two complementary views:
//   1) Linear mode (default): Action-urgency status-grouped list with Chain/Group context pills
//   2) Map mode: Horizontal mindmap DAG with Smart/All fold, lineage tracing, pan/zoom
//
// Full Roadboard CRUD via `roadboard` CLI (create task/sub-issue/chain, rename, set status,
// soft-cancel & confirmed hard-delete) + live Herdr 2 session linkage & 1-click tab jumping.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { checking, closeOverlay, exec, home, nextCommand, props, readTextFile, settings, theme } from "herdr";
import {
  collectLiveSessions,
  focusSession,
  loadManualLinks,
  nodeLinkKey,
  resolveTaskSessions,
  saveManualLinks,
  statusAppearance,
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
              { id: "r7", kind: "Task", mark: "Ready", line: 9, text: "Create, rename, status, and delete tasks", children: [] },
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

function parseCliJson(stdout) {
  if (!stdout) return null;
  const idx = stdout.indexOf("{");
  if (idx < 0) return null;
  try {
    return JSON.parse(stdout.slice(idx));
  } catch {
    return null;
  }
}

function cliErrorText(res, fallback) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return fallback;
  const firstLine = raw.split("\n").map(s => s.trim()).filter(Boolean)[0] || fallback;
  return firstLine.replace(/^error:\s*/i, "");
}

function lastIdTaskInChain(chainNode) {
  if (!chainNode) return null;
  // Prefer the last direct top-level Task with an ^id (matches roadboard TUI behavior)
  for (let i = chainNode.children.length - 1; i >= 0; i--) {
    const ch = chainNode.children[i];
    if (ch.kind === "Task" && ch.id) return ch;
  }
  // Fall back to the last ID-bearing Task anywhere inside the chain (e.g., inside Groups)
  let last = null;
  const walk = n => {
    for (const ch of n.children) {
      if (ch.kind === "Task" && ch.id) last = ch;
      walk(ch);
    }
  };
  walk(chainNode);
  return last;
}

function indexRoadmap(data) {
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
  const byId = new Map();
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
    if (cNode.id) byId.set(cNode.id, cNode);
    root.children.push(cNode);

    const walk = (list, parent, depth, curGroup, curParentTask) => {
      let groupIndex = 0;
      (list ?? []).forEach((raw, idx) => {
        const key = raw.id || `node:${ci}:${raw.line ?? idx}:${depth}:${idx}`;
        const kind = raw.kind === "Group" ? "Group" : "Task";
        const mark = kind === "Task" ? normalizeMark(raw.mark) : null;
        const node = {
          key,
          foldKey: kind === "Group" && !raw.id ? `${parent.foldKey || parent.key}/group:${groupIndex++}` : key,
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
        if (node.id) byId.set(node.id, node);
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
  const linearRank = buildLinearRank(root);

  return { root, byKey, byId, allTasks, linearRank, stats, path: pathStr };
}

function subtreeActivityTier(node) {
  const r = node?.rollup;
  if (!r) return 3;
  if (r.blocked + r.review + r.started > 0) return 0; // actively in-flight
  if (r.ready > 0) return 1;                          // queued / ready
  if (r.done > 0) return 2;                           // paused (has past progress)
  return 3;                                           // completely unstarted
}

function pendingSubtaskCount(task) {
  const selfNonCancelled = task.mark === "Cancelled" ? 0 : 1;
  const selfDone = task.mark === "Done" ? 1 : 0;
  const descNonCancelled = Math.max(0, task.rollup.nonCancelled - selfNonCancelled);
  const descDone = Math.max(0, task.rollup.done - selfDone);
  return Math.max(0, descNonCancelled - descDone);
}

function buildLinearRank(root) {
  const rankByKey = new Map();
  let dfsPostSeq = 0;
  const visit = (node, topicTier) => {
    const orderedChildren = node.children
      .map((child, idx) => ({ child, idx, tier: subtreeActivityTier(child) }))
      .sort((a, b) => a.tier - b.tier || a.idx - b.idx);
    for (const { child } of orderedChildren) {
      visit(child, topicTier);
    }
    if (node.kind === "Task") {
      rankByKey.set(node.key, {
        topicTier,
        pendingSubtasks: pendingSubtaskCount(node),
        dfsPostSeq: dfsPostSeq++,
      });
    }
  };
  const orderedChains = root.children
    .map((chain, idx) => ({ chain, idx, tier: subtreeActivityTier(chain) }))
    .sort((a, b) => a.tier - b.tier || a.idx - b.idx);
  for (const { chain, tier } of orderedChains) {
    visit(chain, tier);
  }
  return rankByKey;
}

function compareLinearTasks(rankByKey, statusKey, a, b) {
  const ra = rankByKey.get(a.key);
  const rb = rankByKey.get(b.key);
  if (!ra || !rb) return 0;
  if (ra.topicTier !== rb.topicTier) return ra.topicTier - rb.topicTier;
  if (ACTIVE_MARKS.has(statusKey)) {
    const aHasSubtasks = ra.pendingSubtasks > 0 ? 1 : 0;
    const bHasSubtasks = rb.pendingSubtasks > 0 ? 1 : 0;
    if (aHasSubtasks !== bHasSubtasks) return aHasSubtasks - bHasSubtasks;
  }
  return ra.dfsPostSeq - rb.dfsPostSeq;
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
        next.add(child.foldKey);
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

const DRAFT_KEY = "map-draft";

function mapInsertion(node, mode) {
  if (node.kind === "Root" || mode === "chain") {
    return { parentKey: "root", mode: "chain" };
  }
  if (node.kind === "Task" || (node.kind === "Group" && node.id)) {
    if (!node.id) return null;
    const child = mode === "subtask" || node.kind === "Group";
    return {
      mode: child ? "subtask" : "task",
      targetId: node.id,
      parentKey: child ? node.key : node.parentKey,
      afterKey: child ? null : node.key,
    };
  }
  const anchor = node.children.slice().reverse().find(child => child.id);
  if (!anchor) return null;
  return { mode: "task", targetId: anchor.id, parentKey: node.key, afterKey: anchor.key };
}

function buildMapLayout(tree, collapsed, focusChainIdx, activeOnly, query, edit = null, zoom = 1) {
  const COL_GAP = 46;
  const ROW_GAP = 10;
  const CHAIN_GAP = 18;

  const q = (query || "").trim().toLowerCase();
  const matchesNode = node => {
    if (node.kind === "Draft" || node.key === edit?.parentKey || node.key === edit?.renameKey) return true;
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
    let rawKids = node.kind === "Root" ? rootChildren : node.children;
    const inserting = node.key === edit?.parentKey;
    if (inserting) {
      const index = edit.mode === "chain" ? rawKids.length
        : edit.afterKey ? rawKids.findIndex(child => child.key === edit.afterKey) + 1 : 0;
      rawKids = rawKids.slice();
      rawKids.splice(index, 0, { key: DRAFT_KEY, kind: "Draft", parentKey: node.key, children: [] });
    }
    const filteredKids = filtering ? rawKids.filter(matchesNode) : rawKids;
    const hasKids = filteredKids.length > 0;
    const isCollapsed = !inserting && !filtering && hasKids && collapsed.has(node.foldKey || node.key);
    const hiddenCount = isCollapsed ? countAllDescendants(node) : 0;

    let w = 150, h = 32;
    const editing = node.kind === "Draft" || node.key === edit?.renameKey;
    if (editing) {
      w = clamp(approxTextPx(node.text, 7) + 94, 274, 370) / zoom;
      h = (edit.mode === "chain" ? 72 : 36) / zoom;
    } else if (node.kind === "Root") {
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

    return { node, depth, w, h, hasKids, isCollapsed, hiddenCount, editing, children: childBoxes, subH, x: 0, y: 0, cy: 0 };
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
      edges.push({ from: box, to: ch, fromX: box.x + box.w, fromY: box.cy, toX: ch.x, toY: ch.cy });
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
    this.loading = false;
    this.mutating = false;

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
    this.mapEdit = null;
    this.mapSize = null;
    this.dragging = false;
    this.dragStartX = 0;
    this.dragStartY = 0;
    this.dragOrigPanX = 0;
    this.dragOrigPanY = 0;

    // Shared selection, inspector & transient notice
    this.selectedKey = null;
    this.inspectorOpen = true;
    this.detailText = null;
    this.detailFor = null;
    this.notice = null; // { kind: "ok" | "err" | "info", text: string }
    this.noticeSeq = 0;

    // Track focused InputState so typing never triggers single-letter view hotkeys
    this.focusedInput = null;
    const wireFocus = (input, name) => {
      input.on("focus", (_e, cx) => { this.focusedInput = name; cx.notify(); });
      input.on("blur", (_e, cx) => {
        if (this.focusedInput === name) this.focusedInput = null;
        cx.notify();
      });
    };

    // Inline create bar state: mode = "task" | "subtask" | "chain"
    this.createOpen = false;
    this.createMode = "task";
    this.createPlacement = "chain"; // "chain" | "sibling"
    this.createChainIdx = 0;
    this.createTitleInput = InputState.new({ placeholder: "Task title…" });
    this.createChainInput = InputState.new({ placeholder: "New chain title…" });
    this.createFirstTaskInput = InputState.new({ placeholder: "First task title…" });
    wireFocus(this.createTitleInput, "createTitle");
    wireFocus(this.createChainInput, "createChain");
    wireFocus(this.createFirstTaskInput, "createFirstTask");
    this.createTitleInput.on("change", (_e, cx) => cx.notify());
    this.createTitleInput.on("submit", (_e, cx) => this.submitCreate(cx));
    this.createChainInput.on("change", (_e, cx) => cx.notify());
    this.createChainInput.on("submit", (_e, cx) => {
      if ((this.createFirstTaskInput.value() || "").trim()) this.submitCreate(cx);
      else this.createFirstTaskInput.focus();
    });
    this.createFirstTaskInput.on("change", (_e, cx) => cx.notify());
    this.createFirstTaskInput.on("submit", (_e, cx) => this.submitCreate(cx));

    // Inline rename state (inside Inspector)
    this.renamingKey = null;
    this.renameInput = InputState.new({ placeholder: "Rename task…" });
    wireFocus(this.renameInput, "rename");
    this.renameInput.on("change", (_e, cx) => cx.notify());
    this.renameInput.on("submit", (_e, cx) => this.submitRename(cx));

    // Inline delete confirmation state (inside Inspector)
    this.deleteConfirmKey = null;

    // Live Herdr session links (persisted in localStorage) + inline session picker state
    this.manualLinks = checking() ? {} : loadManualLinks();
    this.sessionPickerOpen = false;
    this.sessionFilter = "";
    this.sessionFilterInput = InputState.new({ placeholder: "Filter sidebar sessions…" });
    wireFocus(this.sessionFilterInput, "sessionFilter");
    this.sessionFilterInput.on("change", (_e, cx) => {
      this.sessionFilter = (this.sessionFilterInput.value() || "").trim().toLowerCase();
      cx.notify();
    });

    this.tree = indexRoadmap(this.data);
    this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);

    this.handle = cx.focus_handle();
    this.searchInput = InputState.new({ placeholder: "Search tasks or ^id…" });
    wireFocus(this.searchInput, "search");
    this.searchInput.on("change", (_e, cx) => {
      this.query = (this.searchInput.value() || "").trim().toLowerCase();
      cx.notify();
    });

    if (!checking()) {
      this.handle.focus();
      cx.spawn(async cx => {
        for (;;) {
          const cmd = await nextCommand();
          if (cmd === "focus" && !this.focusedInput) this.handle.focus();
          else if (cmd === "map") this.switchMode("map", cx);
          else if (cmd === "list" || cmd === "linear") this.switchMode("list", cx);
          else if (cmd === "toggle") this.switchMode(this.subView === "list" ? "map" : "list", cx);
          else if (cmd === "refresh") this.refreshSnapshot(cx);
          else if (cmd === "new") this.openCreate("task", cx);
          else if (cmd === "child") this.openCreate("subtask", cx);
          else if (cmd === "chain") this.openCreate("chain", cx);
          else if (cmd === "rename") this.startRename(this.tree.byKey.get(this.selectedKey), cx);
          else if (cmd === "cancel" && this.mapEdit) this.endMapEdit(cx);
        }
      });
      this.refreshSnapshot(cx);
    } else {
      const first = this.tree.allTasks.find(t => t.mark === "Started") || this.tree.allTasks[0];
      if (first) this.selectedKey = first.key;
    }
  }

  roadboardBin() {
    return `${home()}/.local/bin/roadboard`;
  }

  setNotice(kind, text, cx, autoFadeMs = 3500) {
    const seq = ++this.noticeSeq;
    this.notice = { kind, text };
    cx.notify();
    if (kind === "ok" && autoFadeMs > 0 && !checking()) {
      cx.spawn(async cx => {
        await cx.sleep(autoFadeMs);
        if (this.noticeSeq === seq) {
          this.notice = null;
          cx.notify();
        }
      });
    }
  }

  refreshSnapshot(cx, opts = {}) {
    if (this.loading || this.mutating || this.mapEdit) return;
    this.loading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await exec(this.roadboardBin(), ["show"], { timeout: 5000 });
        if (res.code !== 0) throw new Error(cliErrorText(res, "Failed to load roadmap."));
        const parsed = JSON.parse(res.stdout);
        if (!Array.isArray(parsed?.tree?.chains)) throw new Error("Invalid roadmap snapshot.");
        this.data = parsed;
        this.source = "live snapshot";
        this.rebuildTree();
        if (this.mapFoldMode === "smart" && !opts.mapWrite) {
          this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
        }
      } catch (err) {
        this.loading = false;
        const prefix = opts.expectedMark ? `Could not verify ${opts.selectId} → ${opts.expectedMark}. Refresh to check. `
          : opts.mapWrite ? "Saved. Refresh failed. " : "";
        this.setNotice("err", prefix + (err.message || err), cx);
        return;
      }
      this.loading = false;

      if (opts.expectedMark) {
        const actual = this.tree.byId.get(opts.selectId)?.mark;
        if (actual === opts.expectedMark) {
          this.setNotice("ok", `^${opts.selectId} → ${actual}`, cx);
        } else {
          this.setNotice("err", `Task ${opts.selectId} is ${actual || "missing"}. Could not confirm ${opts.expectedMark}.`, cx);
        }
      }
      if (opts.selectId && this.tree.byId.has(opts.selectId)) {
        const created = this.tree.byId.get(opts.selectId);
        if (this.chainIdx !== -1 && created.chainIdx !== this.chainIdx) {
          this.chainIdx = created.chainIdx;
        }
        if (created.mark && this.collapsedGroups.has(created.mark)) {
          this.collapsedGroups.delete(created.mark);
        }
        if (opts.mapWrite && this.query && !created.text.toLowerCase().includes(this.query) &&
            !created.id.toLowerCase().includes(this.query)) {
          this.searchInput.set_value("");
          this.query = "";
        }
        this.selectKey(created.key, cx);
      } else if (opts.mapWrite) {
        this.setNotice("err", "Saved, but the updated task is missing from the snapshot. Refresh to check.", cx);
      } else if (opts.fallbackKey && this.tree.byKey.has(opts.fallbackKey)) {
        this.selectKey(opts.fallbackKey, cx);
      } else if (!this.selectedKey || !this.tree.byKey.has(this.selectedKey)) {
        const first =
          this.tree.allTasks.find(t => t.mark === "Blocked") ||
          this.tree.allTasks.find(t => t.mark === "Review") ||
          this.tree.allTasks.find(t => t.mark === "Started") ||
          this.tree.allTasks[0];
        if (first) this.selectKey(first.key, cx);
        else this.selectedKey = null;
      }
      cx.notify();
    });
  }

  rebuildTree() {
    this.tree = indexRoadmap(this.data);
  }

  selectKey(key, cx) {
    if (this.mapEdit) return;
    this.selectedKey = key;
    this.sessionPickerOpen = false;
    this.renamingKey = null;
    this.deleteConfirmKey = null;
    const node = key ? this.tree.byKey.get(key) : null;
    if (node) {
      for (const anc of ancestorsOf(this.tree, node)) {
        this.mapCollapsed.delete(anc.foldKey || anc.key);
      }
      if (this.subView === "map") this.revealMapNode(node.key);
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

  // ---------- CREATE TASK / SUB-ISSUE / CHAIN ----------
  openCreate(mode, cx) {
    if (this.loading || this.mutating || this.mapEdit) return;
    if (this.subView === "map") {
      const node = mode === "chain" ? this.tree.root : this.tree.byKey.get(this.selectedKey) || this.tree.root;
      const edit = mapInsertion(node, mode);
      if (!edit) {
        if (node.kind === "Chain" && node.children.length) {
          this.moveInMap("right", cx);
          this.setNotice("info", "Choose a group with ↑ ↓, then press Tab to add a task inside it.", cx);
        } else {
          this.setNotice("err", "This branch needs a task ID. Select a numbered task or create a chain.", cx);
        }
        return;
      }
      if (!this.beginMapEdit(node, edit, cx)) return;
      mode = edit.mode;
    }
    const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    const chains = this.tree.root.children;
    const defaultChain =
      this.chainIdx >= 0 && this.chainIdx < chains.length
        ? this.chainIdx
        : (sel && sel.chainIdx >= 0 && sel.chainIdx < chains.length ? sel.chainIdx : 0);

    this.createOpen = true;
    this.createMode = mode || "task";
    this.createChainIdx = chains.length > 0 ? defaultChain : 0;
    this.createPlacement = "chain";
    this.renamingKey = null;
    this.deleteConfirmKey = null;

    if (!this.mapEdit && this.createMode === "subtask" && (!sel || sel.kind !== "Task" || !sel.id)) {
      this.createMode = "task";
    }
    if (chains.length === 0) {
      this.createMode = "chain";
    }

    this.createTitleInput.set_value("");
    this.createChainInput.set_value("");
    this.createFirstTaskInput.set_value("");
    cx.notify();

    if (!checking()) {
      if (this.createMode === "chain") this.createChainInput.focus();
      else this.createTitleInput.focus();
    }
  }

  closeCreate(cx, saved = false) {
    if (this.mutating) return;
    if (this.mapEdit) this.clearMapEdit(saved);
    this.createOpen = false;
    this.createTitleInput.blur();
    this.createChainInput.blur();
    this.createFirstTaskInput.blur();
    this.focusedInput = null;
    if (!checking()) this.handle.focus();
    cx.notify();
  }

  submitCreate(cx) {
    if (!this.createOpen || this.mutating || checking()) return;
    const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;

    if (this.createMode === "chain") {
      const title = (this.createChainInput.value() || "").trim();
      const firstTask = (this.createFirstTaskInput.value() || "").trim();
      if (!title) {
        this.setNotice("err", "Chain title cannot be empty.", cx);
        return;
      }
      if (this.mapEdit && !firstTask) {
        this.createFirstTaskInput.focus();
        return;
      }
      const args = firstTask
        ? ["add-chain", `--task=${firstTask}`, "--", title]
        : ["add-chain", "--", title];

      this.mutating = true;
      cx.notify();
      cx.spawn(async cx => {
        try {
          const res = await exec(this.roadboardBin(), args, { timeout: 6000 });
          this.mutating = false;
          if (res.code === 0) {
            const out = parseCliJson(res.stdout);
            this.finishEdit(out?.id, out?.id ? `Created chain "${title}" (^${out.id})` : `Created chain "${title}"`, cx);
          } else {
            this.setNotice("err", cliErrorText(res, "Failed to create chain."), cx);
          }
        } catch (err) {
          this.mutating = false;
          this.setNotice("err", String(err?.message || err || "Failed to create chain."), cx);
        }
      });
      return;
    }

    const text = (this.createTitleInput.value() || "").trim();
    if (!text) {
      this.setNotice("err", "Task title cannot be empty.", cx);
      return;
    }

    let targetId = null;
    let asChild = false;

    if (this.mapEdit) {
      targetId = this.mapEdit.targetId;
      asChild = this.mapEdit.mode === "subtask";
    } else if (this.createMode === "subtask") {
      if (!sel || sel.kind !== "Task" || !sel.id) {
        this.setNotice("err", "Select a task with an ^id to add a sub-issue.", cx);
        return;
      }
      targetId = sel.id;
      asChild = true;
    } else if (this.createPlacement === "sibling" && sel?.kind === "Task" && sel.id) {
      targetId = sel.id;
      asChild = false;
    } else {
      const chainNode = this.tree.root.children[this.createChainIdx] || this.tree.root.children[0];
      const anchor = lastIdTaskInChain(chainNode);
      if (!anchor?.id) {
        this.setNotice("err", `Chain "${chainNode?.text || ""}" has no task ^id yet. Create a new chain with a first task, or pick another chain.`, cx);
        return;
      }
      targetId = anchor.id;
      asChild = false;
    }

    const args = asChild
      ? ["add", "--child", "--", targetId, text]
      : ["add", "--", targetId, text];

    this.mutating = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await exec(this.roadboardBin(), args, { timeout: 6000 });
        this.mutating = false;
        if (res.code === 0) {
          const out = parseCliJson(res.stdout);
          this.finishEdit(out?.id, out?.id ? `Created ^${out.id}: ${truncStr(text, 40)}` : `Created task: ${truncStr(text, 40)}`, cx);
        } else {
          this.setNotice("err", cliErrorText(res, "Failed to create task."), cx);
        }
      } catch (err) {
        this.mutating = false;
        this.setNotice("err", String(err?.message || err || "Failed to create task."), cx);
      }
    });
  }

  finishEdit(id, message, cx) {
    const mapWrite = Boolean(this.mapEdit);
    if (this.renamingKey) this.cancelRename(cx, true);
    else this.closeCreate(cx, true);
    if (!mapWrite) this.setNotice("ok", message, cx);
    this.refreshSnapshot(cx, { selectId: id, mapWrite });
  }

  // ---------- RENAME TASK ----------
  startRename(node, cx) {
    if (this.loading || this.mutating || this.mapEdit) return;
    if (!node || node.kind !== "Task" || !node.id) {
      this.setNotice("err", "Only tasks with an ^id can be renamed here.", cx);
      return;
    }
    if (this.subView === "map") {
      if (!this.beginMapEdit(node, { mode: "rename", renameKey: node.key }, cx)) return;
    } else {
      this.inspectorOpen = true;
    }
    this.deleteConfirmKey = null;
    this.renamingKey = node.key;
    this.renameInput.set_value(node.text || "");
    cx.notify();
    if (!checking()) {
      this.renameInput.focus();
      this.renameInput.set_selected_range({ start: 0, end: node.text.length });
    }
  }

  cancelRename(cx, saved = false) {
    if (this.mutating) return;
    if (this.mapEdit) this.clearMapEdit(saved);
    this.renamingKey = null;
    this.renameInput.blur();
    this.focusedInput = null;
    if (!checking()) this.handle.focus();
    cx.notify();
  }

  submitRename(cx) {
    if (this.mutating || checking()) return;
    const node = this.renamingKey ? this.tree.byKey.get(this.renamingKey) : null;
    if (!node?.id) { this.cancelRename(cx); return; }
    const nextText = (this.renameInput.value() || "").trim();
    if (!nextText) {
      this.setNotice("err", "Task title cannot be empty.", cx);
      return;
    }
    if (nextText === node.text) {
      this.cancelRename(cx);
      return;
    }
    this.mutating = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await exec(this.roadboardBin(), ["rename", "--", node.id, nextText], { timeout: 6000 });
        this.mutating = false;
        if (res.code === 0) {
          this.finishEdit(node.id, `Renamed ^${node.id}`, cx);
        } else {
          this.setNotice("err", cliErrorText(res, "Failed to rename task."), cx);
        }
      } catch (err) {
        this.mutating = false;
        this.setNotice("err", String(err?.message || err || "Failed to rename task."), cx);
      }
    });
  }

  // ---------- REAL STATUS PERSISTENCE (`roadboard set`) ----------
  setMark(node, nextMark, cx) {
    if (checking() || !node || node.kind !== "Task") return;
    if (this.mapEdit) {
      this.setNotice("info", "Save or cancel the draft before changing status.", cx);
      return;
    }
    if (this.mutating || this.loading) return;
    if (this.source === "sample") {
      this.setNotice("err", "Refresh the live roadmap before changing status.", cx);
      return;
    }
    if (node.mark === nextMark) return;
    if (!node.id) {
      this.setNotice("err", "Cannot save status: this task has no ^id.", cx);
      return;
    }
    this.mutating = true;
    this.setNotice("info", `Saving ^${node.id} → ${nextMark}…`, cx);

    cx.spawn(async cx => {
      try {
        const res = await exec(this.roadboardBin(), ["set", "--", node.id, nextMark.toLowerCase()], { timeout: 6000 });
        if (res.code !== 0) throw new Error(cliErrorText(res, "Failed to update status."));
      } catch (err) {
        this.setNotice("err", `Could not set ${node.id} to ${nextMark}. ${err.message || err}`, cx);
        return;
      } finally {
        this.mutating = false;
      }
      this.refreshSnapshot(cx, { selectId: node.id, expectedMark: nextMark });
    });
  }

  // ---------- DELETE TASK (SOFT CANCEL & CONFIRMED HARD DELETE) ----------
  requestDelete(node, cx) {
    if (this.mapEdit || this.mutating || this.loading) return;
    if (!node || node.kind !== "Task" || !node.id) {
      this.setNotice("err", "Only tasks with an ^id can be deleted.", cx);
      return;
    }
    this.inspectorOpen = true;
    this.renamingKey = null;
    this.deleteConfirmKey = this.deleteConfirmKey === node.key ? null : node.key;
    cx.notify();
  }

  performDelete(node, hard, cx) {
    if (!node?.id || this.mutating || checking()) return;

    // Pick a clean neighbor to select after hard delete
    let fallbackKey = null;
    if (hard) {
      const vis = this.subView === "map"
        ? this.mapLayout().boxes.find(box => box.node.key === node.parentKey)?.children.map(box => box.node) || []
        : this.visibleLinearTasks(collectLiveSessions());
      const removedKeys = new Set([node.key, ...descendantsOf(node).map(d => d.key)]);
      const idx = vis.findIndex(t => t.key === node.key);
      for (let i = idx + 1; i < vis.length; i++) {
        if (!removedKeys.has(vis[i].key)) { fallbackKey = vis[i].key; break; }
      }
      if (!fallbackKey) {
        for (let i = idx - 1; i >= 0; i--) {
          if (!removedKeys.has(vis[i].key)) { fallbackKey = vis[i].key; break; }
        }
      }
      if (!fallbackKey && this.subView === "map") fallbackKey = node.parentKey;
    }

    const args = hard
      ? ["delete", "--hard", "--", node.id]
      : ["delete", "--", node.id];

    this.mutating = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await exec(this.roadboardBin(), args, { timeout: 6000 });
        this.mutating = false;
        if (res.code === 0) {
          this.deleteConfirmKey = null;
          if (hard) {
            // Prune any persisted session links for deleted node & subtree
            const pruneKeys = new Set([nodeLinkKey(node), ...descendantsOf(node).map(nodeLinkKey)].filter(Boolean));
            let changed = false;
            const updated = { ...this.manualLinks };
            for (const pk of pruneKeys) {
              if (pk in updated) { delete updated[pk]; changed = true; }
            }
            if (changed) {
              this.manualLinks = updated;
              saveManualLinks(this.manualLinks);
            }
            this.setNotice("ok", `Deleted ^${node.id} permanently`, cx);
            this.refreshSnapshot(cx, { fallbackKey });
          } else {
            this.setNotice("ok", `Cancelled ^${node.id} [-]`, cx);
            this.refreshSnapshot(cx, { selectId: node.id });
          }
        } else {
          this.setNotice("err", cliErrorText(res, "Failed to delete task."), cx);
        }
      } catch (err) {
        this.mutating = false;
        this.setNotice("err", String(err?.message || err || "Failed to delete task."), cx);
      }
    });
  }

  // ---------- SESSION LINKAGE ----------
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

  switchMode(mode, cx) {
    if (this.subView === mode) return;
    if (this.createOpen || this.renamingKey) {
      this.setNotice("info", "Finish editing with Enter or cancel with Esc before switching views.", cx);
      return;
    }
    this.subView = mode;
    if (mode === "map" && this.mapFoldMode === "smart") {
      this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
    }
    if (mode === "map") this.revealMapNode(this.selectedKey);
    cx.notify();
  }

  locateInMap(key, cx) {
    if (this.createOpen || this.renamingKey) return;
    this.selectKey(key, cx);
    this.switchMode("map", cx);
  }

  mapLayout() {
    return buildMapLayout(this.tree, this.mapCollapsed, this.chainIdx, this.activeOnly,
      this.query, this.mapEdit, this.mapZoom);
  }

  revealMapNode(key) {
    if (!key || !this.mapSize) return;
    const box = this.mapLayout().boxes.find(item => item.node.key === key);
    if (!box) return;
    const { width, height } = this.mapSize;
    const zoom = this.mapZoom;
    const left = box.x * zoom + this.mapPanX;
    const top = box.y * zoom + this.mapPanY;
    this.mapPanX += clamp(left, 16, Math.max(16, width - box.w * zoom - 58)) - left;
    this.mapPanY += clamp(top, 16, Math.max(16, height - box.h * zoom - 54)) - top;
  }

  beginMapEdit(node, edit, cx) {
    if (this.source === "sample" && !checking()) {
      this.setNotice("err", "Refresh the live roadmap before editing.", cx);
      return false;
    }
    if (!this.mapLayout().boxes.some(box => box.node === node)) {
      this.setNotice("info", "Select a visible node to edit this branch.", cx);
      return false;
    }
    this.notice = null;
    this.dragging = false;
    this.sessionPickerOpen = false;
    this.mapEdit = { ...edit, panX: this.mapPanX, panY: this.mapPanY, zoom: this.mapZoom };
    this.revealMapNode(edit.renameKey || DRAFT_KEY);
    return true;
  }

  clearMapEdit(saved) {
    if (!saved) {
      this.mapPanX = this.mapEdit.panX;
      this.mapPanY = this.mapEdit.panY;
      this.mapZoom = this.mapEdit.zoom;
    }
    this.notice = null;
    this.mapEdit = null;
  }

  endMapEdit(cx) {
    if (this.renamingKey) this.cancelRename(cx);
    else this.closeCreate(cx);
  }

  moveInMap(direction, cx) {
    const layout = this.mapLayout();
    const current = layout.boxes.find(box => box.node.key === this.selectedKey);
    if (!current) {
      this.selectKey(layout.rootBox.node.key, cx);
      return;
    }
    const parent = layout.boxes.find(box => box.node.key === current.node.parentKey);
    let target;
    if (direction === "left") target = parent;
    else if (direction === "right") {
      if (current.isCollapsed) {
        this.selectKey(current.node.children[0].key, cx);
        return;
      }
      target = current.children[0];
    } else if (parent) {
      const index = parent.children.indexOf(current);
      target = parent.children[index + (direction === "up" ? -1 : 1)];
    }
    if (target) this.selectKey(target.node.key, cx);
  }

  toggleStatusGroup(statusKey, cx) {
    if (this.collapsedGroups.has(statusKey)) this.collapsedGroups.delete(statusKey);
    else this.collapsedGroups.add(statusKey);
    cx.notify();
  }

  toggleMapFold(key, cx) {
    if (this.mapEdit || this.query || this.activeOnly) return;
    const foldKey = this.tree.byKey.get(key)?.foldKey || key;
    if (this.mapCollapsed.has(foldKey)) this.mapCollapsed.delete(foldKey);
    else this.mapCollapsed.add(foldKey);
    this.selectKey(key, cx);
  }

  setMapFoldMode(mode, cx) {
    if (this.mapEdit) return;
    this.mapFoldMode = mode;
    if (mode === "smart") {
      this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
    } else {
      this.mapCollapsed = new Set();
    }
    this.revealMapNode(this.selectedKey);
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
      tasks.sort((a, b) => compareLinearTasks(this.tree.linearRank, statusKey, a, b));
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
      if (this.renamingKey) {
        this.cancelRename(cx);
        cx.stop_propagation();
        return;
      }
      if (this.deleteConfirmKey) {
        this.deleteConfirmKey = null;
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (this.createOpen) {
        this.closeCreate(cx);
        cx.stop_propagation();
        return;
      }
      if (this.sessionPickerOpen) {
        this.sessionPickerOpen = false;
        this.sessionFilterInput.blur();
        this.focusedInput = null;
        if (!checking()) this.handle.focus();
        cx.notify();
        cx.stop_propagation();
        return;
      }
      if (this.focusedInput === "search") {
        this.searchInput.blur();
        this.focusedInput = null;
        if (!checking()) this.handle.focus();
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

    // Never hijack keystrokes while typing in any InputState
    if (this.focusedInput !== null || this.sessionPickerOpen || this.mapEdit) return;

    const noMod = !e.modifiers?.platform && !e.modifiers?.control && !e.modifiers?.alt;

    if (this.subView === "map" && noMod && !e.modifiers?.shift) {
      if (k === "tab" || k === "enter") {
        const node = this.tree.byKey.get(this.selectedKey);
        const peerChain = k === "enter" && node?.kind === "Chain";
        if (!e.is_held) this.openCreate(k === "tab" ? "subtask" : peerChain ? "chain" : "task", cx);
        cx.stop_propagation();
        return;
      }
      if (["up", "down", "left", "right"].includes(k)) {
        this.moveInMap(k, cx);
        cx.stop_propagation();
        return;
      }
      if (k === "space" && this.tree.byKey.get(this.selectedKey)?.children.length) {
        this.toggleMapFold(this.selectedKey, cx);
        cx.stop_propagation();
        return;
      }
    }

    if (k === "n" && noMod) {
      this.openCreate(e.modifiers?.shift ? "subtask" : "task", cx);
      cx.stop_propagation();
      return;
    }
    if ((k === "e" || k === "f2") && noMod) {
      const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
      if (sel?.kind === "Task" && sel.id) {
        this.startRename(sel, cx);
        cx.stop_propagation();
        return;
      }
    }
    if ((k === "d" || k === "backspace" || k === "delete") && noMod) {
      const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
      if (sel?.kind === "Task" && sel.id) {
        this.requestDelete(sel, cx);
        cx.stop_propagation();
        return;
      }
    }
    if (k === "m" && noMod) {
      this.switchMode(this.subView === "list" ? "map" : "list", cx);
      cx.stop_propagation();
      return;
    }
    if (k === "i" && noMod) {
      this.inspectorOpen = !this.inspectorOpen;
      cx.notify();
      cx.stop_propagation();
      return;
    }
    if (k === "r" && noMod) {
      this.refreshSnapshot(cx);
      cx.stop_propagation();
      return;
    }
    if ((k === "g" || (this.subView === "list" && k === "enter")) && noMod) {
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
      if (st && noMod) {
        const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
        if (sel?.kind === "Task") {
          this.setMark(sel, st.key, cx);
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
          .child(div().size(6).rounded_full().bg(this.loading || this.mutating ? t.working : t.done))
          .child(div().text_size(10.5).text_color(t.muted).child(
            this.mutating ? "saving…" : this.loading ? "syncing…" : this.source
          )))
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
        .child(h_flex().w(188).h(26).rounded(6).bg(t.background).border_1()
          .border_color(this.focusedInput === "search" ? t.accent : t.border).px(7).gap(6)
          .items_center()
          .child(icon("search", 13).text_color(t.dim))
          .when(!this.mapEdit, el => el.child(Input.new(this.searchInput).flex_1().h_full().text_size(12).text_color(t.foreground)))
          .when(Boolean(this.mapEdit), el => el.child(div().truncate().text_size(12).text_color(t.dim)
            .child(this.query || "Search tasks or ^id…"))))
        .child(h_flex().id("rb-new-btn").h(26).px(9).gap(4).items_center().rounded(6).cursor_pointer().flex_none()
          .bg(this.createOpen ? t.selected : t.background).border_1()
          .border_color(this.createOpen ? t.accent : t.accent)
          .text_size(11.5).font_medium().text_color(t.accent)
          .hover(s => s.bg(t.selected))
          .tooltip(this.mapEdit ? "Cancel (Esc)" : this.subView === "map"
            ? "Add beside a task or inside a group (n)" : "New task / sub-issue / chain (n)")
          .on_click((_e, cx) => {
            if (this.mapEdit) this.endMapEdit(cx);
            else if (this.createOpen) this.closeCreate(cx);
            else this.openCreate("task", cx);
          })
          .child(icon(this.mapEdit ? "x" : "plus", 12).text_color(t.accent))
          .child(this.mapEdit ? "Cancel" : "New"))
        .child(h_flex().id("rb-refresh").h(26).px(8).items_center().rounded(6).cursor_pointer().flex_none()
          .text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Reload snapshot (r)")
          .on_click((_e, cx) => this.refreshSnapshot(cx))
          .child("Refresh"))
        .child(h_flex().id("rb-toggle-insp").size(26).items_center().justify_center().rounded(6).cursor_pointer().flex_none()
          .when(this.inspectorOpen, el => el.bg(t.selected))
          .text_color(this.inspectorOpen ? t.foreground : t.dim)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .tooltip("Toggle Inspector (i)")
          .on_click((_e, cx) => { this.inspectorOpen = !this.inspectorOpen; cx.notify(); })
          .child(icon("panel-right", 14)))
        .when(Boolean(props()?.overlay), el => el.child(
          h_flex().id("rb-close").size(26).items_center().justify_center().rounded(6).cursor_pointer().flex_none()
            .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Close (Esc)")
            .on_click(() => closeOverlay(props().overlay))
            .child(icon("x", 15))
        )));
  }

  // ---------- INLINE CREATE BAR (Task / Sub-issue / Chain) ----------
  renderCreateBar(t, cx) {
    if (!this.createOpen || this.subView !== "list") return null;
    const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    const canSubtask = Boolean(sel && sel.kind === "Task" && sel.id);
    const chains = this.tree.root.children;

    const modeTab = (id, label, disabled = false) => {
      const active = this.createMode === id;
      return h_flex().id(`rb-create-mode-${id}`).h(22).px(8).items_center().rounded(4)
        .when(!disabled, el => el.cursor_pointer())
        .text_size(11).font_medium()
        .when(active, el => el.bg(t.selected).text_color(t.foreground))
        .when(!active && !disabled, el => el.text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)))
        .when(disabled, el => el.text_color(t.dim).opacity(0.45))
        .on_click((_e, cx) => {
          if (disabled) return;
          this.createMode = id;
          cx.notify();
          if (!checking()) {
            if (id === "chain") this.createChainInput.focus();
            else this.createTitleInput.focus();
          }
        })
        .child(label);
    };

    const submitLabel = this.mutating
      ? "Creating…"
      : this.createMode === "chain"
        ? "Create Chain"
        : this.createMode === "subtask"
          ? "Add Sub-issue"
          : "Create Task";

    const targetRow = this.createMode === "task"
      ? h_flex().gap(6).items_center().overflow_x_scroll()
          .child(div().text_size(10.5).text_color(t.dim).flex_none().child("Add to:"))
          .children(chains.map((c, idx) => {
            const active = this.createPlacement === "chain" && this.createChainIdx === idx;
            return h_flex().id(`rb-create-chain-${idx}`).h(21).px(8).items_center().rounded(999).cursor_pointer().flex_none()
              .border_1().border_color(active ? t.accent : t.border)
              .when(active, el => el.bg(t.selected))
              .text_size(10.5).text_color(active ? t.foreground : t.muted)
              .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.createPlacement = "chain"; this.createChainIdx = idx; cx.notify(); })
              .child(c.text);
          }))
          .when(canSubtask, el => el.child(
            h_flex().id("rb-create-after-sel").h(21).px(8).items_center().rounded(999).cursor_pointer().flex_none()
              .border_1().border_color(this.createPlacement === "sibling" ? t.accent : t.border)
              .when(this.createPlacement === "sibling", el => el.bg(t.selected))
              .text_size(10.5).text_color(this.createPlacement === "sibling" ? t.foreground : t.muted)
              .hover(s => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => { this.createPlacement = "sibling"; cx.notify(); })
              .child(`After ^${sel.id}`)
          ))
      : this.createMode === "subtask" && canSubtask
        ? h_flex().gap(6).items_center()
            .child(div().text_size(10.5).text_color(t.dim).child("Parent:"))
            .child(div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
              .text_size(10.5).font_semibold().text_color(t.accent).child(`^${sel.id}`))
            .child(div().text_size(11).text_color(t.muted).truncate().child(sel.text))
        : null;

    return v_flex().flex_none().px(14).py(10).gap(8).bg(t.chrome).border_b(1).border_color(t.accent)
      .child(h_flex().gap(10).items_center().justify_between()
        .child(h_flex().gap(8).items_center().min_w(0).flex_1()
          .child(h_flex().gap(2).p(2).rounded(6).bg(t.background).border_1().border_color(t.border).flex_none()
            .child(modeTab("task", "Task", chains.length === 0))
            .child(modeTab("subtask", "Sub-issue", !canSubtask))
            .child(modeTab("chain", "Chain")))
          .when(Boolean(targetRow), el => el.child(div().flex_1().min_w(0).child(targetRow))))
        .child(div().text_size(10.5).text_color(t.dim).flex_none().child("Enter to create · Esc to cancel")))
      .child(h_flex().gap(8).items_center()
        .when(this.createMode !== "chain", el => el.child(
          h_flex().flex_1().h(30).px(9).items_center().rounded(6).bg(t.background).border_1()
            .border_color(this.focusedInput === "createTitle" ? t.accent : t.border)
            .child(Input.new(this.createTitleInput).flex_1().h_full().text_size(12.5).text_color(t.foreground))
        ))
        .when(this.createMode === "chain", el => el
          .child(h_flex().w(240).h(30).px(9).items_center().rounded(6).bg(t.background).border_1()
            .border_color(this.focusedInput === "createChain" ? t.accent : t.border)
            .child(Input.new(this.createChainInput).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
          .child(h_flex().flex_1().h(30).px(9).items_center().rounded(6).bg(t.background).border_1()
            .border_color(this.focusedInput === "createFirstTask" ? t.accent : t.border)
            .child(Input.new(this.createFirstTaskInput).flex_1().h_full().text_size(12.5).text_color(t.foreground))))
        .child(h_flex().id("rb-create-submit").h(30).px(12).items_center().rounded(6).cursor_pointer().flex_none()
          .bg(t.selected).border_1().border_color(t.accent)
          .text_size(12).font_semibold().text_color(t.accent)
          .hover(s => s.bg(t.hover))
          .on_click((_e, cx) => this.submitCreate(cx))
          .child(submitLabel))
        .child(h_flex().id("rb-create-cancel").h(30).px(10).items_center().rounded(6).cursor_pointer().flex_none()
          .bg(t.background).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => this.closeCreate(cx))
          .child("Cancel")));
  }

  // ---------- GLOBAL NOTICE BANNER ----------
  renderNoticeBar(t, cx) {
    if (!this.notice) return null;
    const isErr = this.notice.kind === "err";
    const tone = isErr ? t.blocked : this.notice.kind === "ok" ? t.done : t.accent;
    return h_flex().flex_none().h(30).px(14).gap(8).items_center().justify_between()
      .bg(t.chrome).border_b(1).border_color(tone)
      .child(h_flex().gap(7).items_center().min_w(0).flex_1()
        .child(div().size(6).rounded_full().bg(tone).flex_none())
        .child(div().text_size(11.5).text_color(isErr ? t.blocked : t.foreground).truncate().child(this.notice.text)))
      .child(h_flex().id("rb-notice-dismiss").size(20).items_center().justify_center().rounded(4).cursor_pointer()
        .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => { this.notice = null; cx.notify(); })
        .child(icon("x", 12)));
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
  renderMapEditor(t, width, height) {
    const { mode } = this.mapEdit;
    const rename = mode === "rename";
    const chain = mode === "chain";
    const input = state => Input.new(state).flex_1().min_w(0).h_full().text_size(12.5).text_color(t.foreground);
    const button = (name, hint, action) => h_flex().id(`rb-map-edit-${name}`).size(22).flex_none()
      .items_center().justify_center().rounded(5).cursor_pointer().tooltip(hint)
      .text_color(name === "check" ? t.accent : t.muted).hover(style => style.bg(t.selected))
      .on_click((_event, cx) => { cx.stop_propagation(); action(cx); })
      .child(icon(name, 14));
    return h_flex().id("rb-map-editor").w(width).h(height).flex_none().px(7).gap(4).items_center()
      .bg(t.background).border_1().border_color(t.accent).rounded(8)
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .child(div().text_size(13).text_color(t.accent).child(rename ? "✎" : "+"))
      .when(!chain, el => el.child(input(rename ? this.renameInput : this.createTitleInput)))
      .when(chain, el => el.child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().h(30).child(input(this.createChainInput)))
        .child(div().h(1).bg(t.border))
        .child(h_flex().h(30).child(input(this.createFirstTaskInput)))))
      .when(this.mutating, el => el.child(div().text_size(11).text_color(t.muted).child("Saving…")))
      .when(!this.mutating, el => el
        .child(button("check", "Save (Enter)", cx => rename ? this.submitRename(cx) : this.submitCreate(cx)))
        .child(button("x", "Cancel (Esc)", cx => this.endMapEdit(cx))));
  }

  renderMapActions(t, node) {
    const action = (id, label, key, run) => h_flex().id(`rb-map-${id}`).px(7).h(24).gap(6)
      .items_center().rounded(5).cursor_pointer().text_size(11.5).text_color(t.foreground)
      .hover(style => style.bg(t.selected))
      .on_click((_event, cx) => run(cx)).child(label)
      .when(Boolean(key), el => el.child(div().text_size(10.5).text_color(t.dim).child(key)));
    const task = node?.kind === "Task" && Boolean(node.id);
    const chain = node?.kind === "Chain";
    const chooseGroup = chain && node.children.length > 0 && !mapInsertion(node, "subtask");
    return h_flex().id("rb-map-actions").absolute().left(12).bottom(10).p(4).gap(2)
      .bg(t.chrome).border_1().border_color(t.border).rounded(8).items_center()
      .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
      .when(Boolean(this.mapEdit), el => el.child(div().px(6).py(3).text_size(11).text_color(t.muted)
        .child("Enter to save  ·  Esc to cancel")))
      .when(!this.mapEdit, el => el
        .when(task, row => row.child(action("sibling", "+ Sibling", "↵", cx => this.openCreate("task", cx))))
        .when(node && node.kind !== "Root", row => row.child(
          action("child", task ? "+ Child" : chooseGroup ? "Choose group" : "+ Task", "Tab", cx => this.openCreate("subtask", cx))))
        .when(task, row => row.child(action("rename", "Rename", "E", cx => this.startRename(node, cx))))
        .child(action("chain", "+ Chain", chain ? "↵" : "", cx => this.openCreate("chain", cx))));
  }

  renderMapMode(t, live, cx) {
    const layout = this.mapLayout();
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
      const isDim = hasFocus && !isUp && !isDown && !e.to.editing;
      const color = isUp || e.to.editing ? t.accent : isDown ? t.muted : t.border;
      const thick = isUp || e.to.editing ? 2 : 1;

      const x1 = Math.round(e.fromX * k + ox);
      const y1 = Math.round(e.fromY * k + oy);
      const x2 = Math.round(e.toX * k + ox);
      const y2 = Math.round(e.toY * k + oy);
      const xm = Math.round((x1 + x2 + 18 * k) / 2);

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
      if (box.editing) {
        return div().absolute().left(x).top(y).child(this.renderMapEditor(t, w, h));
      }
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
        .on_click((event, cx) => {
          cx.stop_propagation();
          if (this.mapEdit) return;
          if (!checking()) this.handle.focus();
          this.selectKey(n.key, cx);
          if (event.click_count === 2 && n.kind === "Task" && n.id) this.startRename(n, cx);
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

      const pill = box.hasKids && !this.activeOnly && !this.query && !this.mapEdit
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
        .when(Boolean(pill), el => el.child(pill))
        .when(isSel && !this.mapEdit && (!pill || k >= 0.85) && mapInsertion(n, "subtask") !== null, el => el.child(
          h_flex().id("rb-map-add-child").ml(3).size(19).rounded_full().items_center().justify_center()
            .bg(t.accent).text_color(t.background).cursor_pointer().tooltip(n.kind === "Root" ? "New chain" : "Add child (Tab)")
            .on_mouse_down("left", (_event, cx) => cx.stop_propagation())
            .on_click((_event, cx) => { cx.stop_propagation(); this.openCreate("subtask", cx); })
            .child(icon("plus", 12))
        ));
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
          .on_click((_e, cx) => {
            if (this.mapEdit) return;
            this.activeOnly = !this.activeOnly;
            this.revealMapNode(this.selectedKey);
            cx.notify();
          })
          .child(div().size(6).rounded_full().bg(this.activeOnly ? t.working : t.dim))
          .child("Active Only"))
        .child(div().w(1).h(16).bg(t.border).flex_none())
        .children(this.renderChainChips(t, (idx, cx) => {
          if (this.mapEdit) return;
          this.chainIdx = idx;
          this.resetMapView(cx);
          if (idx >= 0) this.selectKey(this.tree.root.children[idx].key, cx);
          else this.revealMapNode(this.selectedKey);
        })))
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
      .on_size_change((size, cx) => {
        if (!size.width || !size.height) return;
        const scale = Number(settings().zoom) || 1;
        this.mapSize = { width: size.width / scale, height: size.height / scale };
        this.revealMapNode(this.mapEdit ? this.mapEdit.renameKey || DRAFT_KEY : this.selectedKey);
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        if (!this.mapEdit && !checking()) this.handle.focus();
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
        const scale = Number(settings().zoom) || 1;
        this.mapPanX = this.dragOrigPanX + (e.position.x - this.dragStartX) / scale;
        this.mapPanY = this.dragOrigPanY + (e.position.y - this.dragStartY) / scale;
        cx.notify();
      })
      .on_mouse_up("left", (_e, cx) => {
        if (this.dragging) { this.dragging = false; cx.notify(); }
      })
      .on_scroll_wheel((e, cx) => {
        if (e.modifiers?.platform || e.modifiers?.control) {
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
      .child(this.renderMapActions(t, selNode));

    return v_flex().flex_1().min_w(0).h_full()
      .child(mapToolbar)
      .child(stage);
  }

  // ---------- HERDR SESSIONS PANEL INSIDE INSPECTOR (manual links + picker, no auto-suggestions) ----------
  renderSessionsSection(t, node, live, cx) {
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const linked = resolveTaskSessions(node, live, this.manualLinks, handoffs);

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
        .bg(t.background).border_1().border_color(t.border)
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

    const renderPickerRow = (s, idx) => {
      const st = statusAppearance(s.status, t);
      const uid = s.address || s.pane || String(idx);
      return h_flex().id(`rb-pick-all-${uid}`).px(8).py(6).gap(6).items_center().justify_between().rounded(5)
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
          .child(h_flex().id(`rb-pick-link-all-${uid}`).h(21).px(7).items_center().rounded(4).cursor_pointer()
            .bg(t.selected).text_size(10.5).font_medium().text_color(t.accent)
            .hover(h => h.bg(t.hover))
            .on_click((_e, cx) => this.linkSessionToNode(node, s, cx))
            .child("Link"))
          .child(h_flex().id(`rb-pick-go-all-${uid}`).h(21).px(5).items_center().rounded(4).cursor_pointer()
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
          .on_click((_e, cx) => {
            if (this.mapEdit) return;
            this.sessionPickerOpen = !this.sessionPickerOpen;
            if (!this.sessionPickerOpen) {
              this.sessionFilterInput.blur();
              this.focusedInput = null;
            }
            cx.notify();
          })
          .child(this.sessionPickerOpen ? "Done" : "+ Link session")))
      .when(linked.length > 0, el => el.child(
        v_flex().gap(5).children(linked.map(renderLinkedCard))
      ))
      .when(linked.length === 0 && !this.sessionPickerOpen, el => el.child(
        div().px(9).py(7).rounded(6).bg(t.background).border_1().border_color(t.border)
          .text_size(11).text_color(t.dim).child("Not linked to a running session yet.")
      ))
      .when(this.sessionPickerOpen, el => el.child(
        v_flex().p(8).gap(6).rounded(7).bg(t.background).border_1().border_color(t.accent)
          .child(h_flex().h(25).px(7).gap(6).items_center().rounded(5).bg(t.chrome).border_1().border_color(t.border)
            .child(icon("search", 12).text_color(t.dim))
            .child(Input.new(this.sessionFilterInput).flex_1().h_full().text_size(11.5).text_color(t.foreground)))
          .child(v_flex().max_h(220).gap(4).overflow_y_scrollbar().mode("hover")
            .when(pickerList.length === 0, d => d.child(
              div().p(8).text_size(11).text_color(t.dim).child("No matching sidebar sessions.")
            ))
            .children(pickerList.slice(0, 30).map((s, idx) => renderPickerRow(s, idx))))
      ));
  }

  // ---------- RIGHT INSPECTOR (shared across List & Map) ----------
  renderInspector(t, live, cx) {
    if (!this.inspectorOpen) return null;
    const node = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    if (!node) {
      return v_flex().w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
        .p(20).items_center().justify_center()
        .child(div().text_size(12).text_color(t.dim).child("Select any issue to inspect details"));
    }

    const isTask = node.kind === "Task";
    const isEditableTask = isTask && Boolean(node.id);
    const isRenaming = this.subView === "list" && this.renamingKey === node.key;
    const isConfirmDelete = this.deleteConfirmKey === node.key;
    const descCount = countAllDescendants(node);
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
        .on_click((_e, cx) => this.setMark(node, s.key, cx))
        .child(div().text_color(s.color(t)).child(s.glyph))
        .child(s.label);
    };

    const noteLines = (this.detailText || "").split("\n").slice(0, 80);

    return v_flex().w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
      .p(14).gap(12).overflow_y_scrollbar().mode("hover")
      // Header + Locate in Map button + Title (or Inline Rename Input)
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
        .when(!isRenaming, el => el.child(
          div().text_size(14).font_semibold().line_height("20px").text_color(t.foreground).child(node.text)
        ))
        .when(isRenaming, el => el.child(
          v_flex().gap(6)
            .child(h_flex().h(30).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.accent)
              .child(Input.new(this.renameInput).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
            .child(h_flex().gap(6).items_center()
              .child(h_flex().id("rb-rename-save").h(24).px(10).items_center().rounded(5).cursor_pointer()
                .bg(t.selected).border_1().border_color(t.accent).text_size(11).font_medium().text_color(t.accent)
                .hover(s => s.bg(t.hover))
                .on_click((_e, cx) => this.submitRename(cx))
                .child(this.mutating ? "Saving…" : "Save"))
              .child(h_flex().id("rb-rename-cancel").h(24).px(8).items_center().rounded(5).cursor_pointer()
                .bg(t.background).border_1().border_color(t.border).text_size(11).text_color(t.muted)
                .hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => this.cancelRename(cx))
                .child("Cancel")))
        ))
        // Quick action bar for editable tasks: + Sub-issue, Rename, Delete
        .when(isEditableTask && !isRenaming && !this.mapEdit, el => el.child(
          h_flex().gap(6).items_center().pt(2)
            .child(h_flex().id("rb-act-subtask").h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Add child sub-issue (Shift+N)")
              .on_click((_e, cx) => this.openCreate("subtask", cx))
              .child(icon("plus", 11).text_color(t.accent))
              .child("Sub-issue"))
            .child(h_flex().id("rb-act-rename").h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
              .tooltip("Rename task (e)")
              .on_click((_e, cx) => this.startRename(node, cx))
              .child(icon("square-pen", 11).text_color(t.dim))
              .child("Rename"))
            .child(h_flex().id("rb-act-delete").h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(isConfirmDelete ? t.selected : t.background).border_1()
              .border_color(isConfirmDelete ? t.blocked : t.border)
              .text_size(11).text_color(isConfirmDelete ? t.blocked : t.muted)
              .hover(s => s.bg(t.hover).text_color(t.blocked))
              .tooltip("Cancel or permanently delete task (d)")
              .on_click((_e, cx) => this.requestDelete(node, cx))
              .child(icon("archive", 11).text_color(isConfirmDelete ? t.blocked : t.dim))
              .child("Delete"))
        ))
        // Inline Delete confirmation card (soft cancel vs permanent hard delete)
        .when(isConfirmDelete, el => el.child(
          v_flex().p(10).gap(8).rounded(7).bg(t.background).border_1().border_color(t.blocked)
            .child(div().text_size(11.5).font_semibold().text_color(t.foreground)
              .child(`Delete ^${node.id}?`))
            .when(descCount > 0, d => d.child(
              div().text_size(11).text_color(t.blocked)
                .child(`Hard delete will also permanently remove ${descCount} nested sub-issue${descCount === 1 ? "" : "s"}.`)
            ))
            .child(h_flex().gap(6).items_center().flex_wrap()
              .when(node.mark !== "Cancelled", d => d.child(
                h_flex().id("rb-del-soft").h(25).px(9).items_center().rounded(5).cursor_pointer()
                  .bg(t.chrome).border_1().border_color(t.border)
                  .text_size(11).font_medium().text_color(t.foreground)
                  .hover(s => s.bg(t.hover))
                  .on_click((_e, cx) => this.performDelete(node, false, cx))
                  .child("Mark Cancelled [-]")
              ))
              .child(h_flex().id("rb-del-hard").h(25).px(9).items_center().rounded(5).cursor_pointer()
                .bg(t.chrome).border_1().border_color(t.blocked)
                .text_size(11).font_semibold().text_color(t.blocked)
                .hover(s => s.bg(t.selected))
                .on_click((_e, cx) => this.performDelete(node, true, cx))
                .child(this.mutating ? "Deleting…" : "Delete permanently"))
              .child(h_flex().id("rb-del-cancel").h(25).px(8).items_center().rounded(5).cursor_pointer()
                .text_size(11).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
                .on_click((_e, cx) => { this.deleteConfirmKey = null; cx.notify(); })
                .child("Cancel")))
        )))
      // Live Herdr sessions linkage & 1-click tab jump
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
      // Status switcher (real persistence via `roadboard set`)
      .when(isTask, el => el.child(
        v_flex().gap(6)
          .child(h_flex().items_center().justify_between()
            .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("STATUS"))
          .when(this.subView === "list", el => el.child(div().text_size(10).text_color(t.dim).child("keys 0–6"))))
          .child(h_flex().gap(5).flex_wrap().children(STATES.map(stateButton)))
      ))
      // Direct sub-issues (with + button when task is editable)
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
    const createBar = this.renderCreateBar(t, cx);
    const noticeBar = this.renderNoticeBar(t, cx);
    const isOverlay = Boolean(props()?.overlay);

    return v_flex().id("roadboard-root").size_full().track_focus(this.handle)
      .bg(t.background).text_color(t.foreground).overflow_hidden()
      .when(isOverlay, el => el.rounded(10).border_1().border_color(t.border))
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.renderTopbar(t, live, cx))
      .when(Boolean(createBar), el => el.child(createBar))
      .when(Boolean(noticeBar), el => el.child(noticeBar))
      .child(h_flex().flex_1().min_h(0).size_full()
        .child(this.subView === "list" ? this.renderLinearMode(t, live, cx) : this.renderMapMode(t, live, cx))
        .when(Boolean(inspector), el => el.child(inspector)))
      .child(h_flex().h(25).flex_none().px(14).items_center().justify_between()
        .bg(t.chrome).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
        .child(div().min_w(0).truncate().child(this.data?.path || ""))
        .child(div().flex_none().child(this.subView === "map"
          ? "Arrows navigate · Space fold · Double-click rename · d delete · g jump · ⌘ scroll zoom · m List"
          : "n new · e rename · d delete · 0-6 status · Enter/g jump tab · m List/Map · i inspector · r refresh")));
  }
}
