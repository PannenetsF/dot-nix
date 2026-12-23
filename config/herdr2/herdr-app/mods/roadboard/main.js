// Roadboard native GPUI mod — two complementary views:
//   1) Linear mode (default): Action-urgency status-grouped list with Chain/Group context pills
//   2) Map mode: Horizontal mindmap DAG with Smart/All fold, lineage tracing, pan/zoom
//
// Full Roadboard CRUD via `roadboard` CLI (create task/sub-issue/chain, rename, set status,
// soft-cancel & confirmed hard-delete) + live Herdr 2 session linkage & 1-click tab jumping.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, InputState, Input, ScrollHandle, TextView } from "gpui-base";
import { checking, closeOverlay, exec, focused, hc, home, machines, nextCommand, pickFiles, props, setShared, settings, theme } from "herdr";
import {
  collectLiveSessions,
  focusSession,
  loadManualLinks,
  nodeLinkKey,
  resolveTaskSessions,
  saveManualLinks,
  statusAppearance,
  taskForFocus,
} from "./sessions.js";

const VIEW_STATE_KEY = "roadboard.view.v1";
const BOARD_HOST_KEY = "roadboard.host.v1";
const REMOTE_BOARD = `for bin in "$HOME/.local/share/roadboard/bin/roadboard" "$HOME/.local/bin/roadboard" /opt/homebrew/bin/roadboard /usr/local/bin/roadboard "$(command -v roadboard)"; do
  if [ -x "$bin" ]; then exec "$bin" "$@"; fi
done
echo "Roadboard CLI not installed on this host" >&2
exit 127`;

function savedBoardHost() {
  try {
    const host = JSON.parse(localStorage.getItem(BOARD_HOST_KEY) || "null");
    if (typeof host?.name === "string" && host.name && typeof host.id === "string" && host.id) return host;
  } catch {}
  return null;
}
const TASK_FILTER_KEY = "roadboard.task-filter";
const TASK_FILTERS = [
  { key: "all", label: "All", tip: "Show all tasks in open topics · H" },
  { key: "hide-done", label: "Hide done", tip: "Hide completed tasks · H" },
  { key: "active", label: "Active", tip: "Hide completed and cancelled tasks" },
];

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
            text: "Native GPUI Roadboard (Linear + Map)",
            children: [
              { id: "r5", kind: "Task", mark: "Done", line: 7, text: "Checklist sidebar icon & overlay", children: [] },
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

function selectableText(key, value, color) {
  const text = String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/\r?\n/g, "<br>");
  const view = TextView.html(`rb-text-${key}`, `<span>${text}</span>`).selectable(true).scrollable(false);
  return color == null ? view : view.text_color(color);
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

function inDescription(editor) {
  const body = editor.value();
  const { start, end } = editor.selected_range();
  let inFence = false;
  let description = false;
  let offset = 0;
  for (const line of body.split("\n")) {
    if (offset > end) break;
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (!inFence && /^\s*#{1,6}[ \t]/.test(line)) {
      if (description) return false;
      if (/^\s*## +description\s*#*\s*$/i.test(line)) {
        if (start < offset) return false;
        description = true;
      }
    }
    offset += line.length + 1;
  }
  return description;
}

function cliErrorText(res, fallback) {
  const raw = (res?.stderr || res?.stdout || "").trim();
  if (!raw) return fallback;
  const firstLine = raw.split("\n").map(s => s.trim()).filter(Boolean)[0] || fallback;
  return firstLine.replace(/^error:\s*/i, "");
}

function assignmentLabel(target, host) {
  return `${target.machine ?? host?.name ?? "Local"} / ${target.project}`;
}

function fileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

function machineArgs(machine) {
  return machine === null ? [] : ["--machine", machine];
}

function stepChoice(items, current, direction) {
  if (current < 0) return direction > 0 ? 0 : items.length - 1;
  return (current + direction + items.length) % items.length;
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
          manual: data.links?.manual?.[raw.id],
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
  const openChains = [];
  const completedChains = [];
  for (const chain of root.children) {
    const { done, nonCancelled } = chain.rollup;
    if (done > 0 && done === nonCancelled) {
      chain.mark = "Done";
      completedChains.push(chain);
    } else {
      openChains.push(chain);
    }
  }
  const linearRank = buildLinearRank(root);
  return { root, byKey, byId, allTasks, openChains, completedChains, linearRank, stats, path: pathStr };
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

function locationKey(tree, node) {
  if (!node) return null;
  if (node.id) return node.id;
  return JSON.stringify([node, ...ancestorsOf(tree, node)].reverse().map(item => item.text));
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

function showsTask(mark, filter) {
  return filter === "all" || (filter === "active" ? ACTIVE_MARKS.has(mark) : mark !== "Done");
}

function showsBranch(node, filter) {
  if (filter === "all") return true;
  if (node.kind === "Group") return !node.children.length || node.children.some(child => showsBranch(child, filter));
  return node.kind !== "Task" || showsTask(node.mark, filter) || node.rollup.nonCancelled > node.rollup.done;
}

function countAllDescendants(node, filter = "all") {
  let n = 0;
  const walk = cur => {
    for (const ch of cur.children) {
      if (!showsBranch(ch, filter)) continue;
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
  if (node.mark === "Done") return t.done;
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

function emptyBranch(node) {
  if (!node || node.children.length || (node.kind !== "Chain" && node.kind !== "Group")) return null;
  return { chain: node.chainTitle, line: node.line, expected: node.text };
}

function mapInsertion(node, mode) {
  if (node.kind === "Root" || mode === "chain") {
    return { parentKey: "root", mode: "chain" };
  }
  if (node.kind === "Group" && !node.id && mode === "task") {
    return {
      mode: "task", parentKey: node.parentKey, afterKey: node.key,
      branch: { chain: node.chainTitle, line: node.line, expected: node.text },
    };
  }
  if (node.kind === "Task" || (node.kind === "Group" && node.id)) {
    if (!node.id) return null;
    const child = mode === "subtask";
    return {
      mode: child ? "subtask" : "task",
      targetId: node.id,
      parentKey: child ? node.key : node.parentKey,
      afterKey: child ? null : node.key,
    };
  }
  const branch = emptyBranch(node);
  if (branch) return { mode: "task", branch, parentKey: node.key, afterKey: null };
  const anchor = node.children.slice().reverse().find(child => child.id);
  if (!anchor) return null;
  return { mode: "task", targetId: anchor.id, parentKey: node.key, afterKey: anchor.key };
}

function buildMapLayout(root, collapsed, filter, query, edit = null, zoom = 1) {
  const COL_GAP = 46;
  const ROW_GAP = 10;
  const CHAIN_GAP = 18;

  const q = (query || "").trim().toLowerCase();
  const matchesNode = node => {
    if (node.kind === "Draft" || node.key === edit?.parentKey || node.key === edit?.renameKey) return true;
    if (!showsBranch(node, filter)) return false;
    if (!q) return true;
    const textOk = node.text.toLowerCase().includes(q) || (node.id || "").toLowerCase().includes(q)
      || node.chainTitle?.toLowerCase().includes(q);
    if (node.kind === "Task" && textOk && showsTask(node.mark, filter)) return true;
    return node.children.some(ch => matchesNode(ch));
  };

  const makeBox = (node, depth) => {
    let rawKids = node.children;
    const inserting = node.key === edit?.parentKey;
    if (inserting) {
      const index = edit.mode === "chain" ? rawKids.length
        : edit.afterKey ? rawKids.findIndex(child => child.key === edit.afterKey) + 1 : 0;
      rawKids = rawKids.slice();
      rawKids.splice(index, 0, { key: DRAFT_KEY, kind: "Draft", parentKey: node.key, children: [] });
    }
    const filteredKids = q || filter !== "all" ? rawKids.filter(matchesNode) : rawKids;
    const hasKids = filteredKids.length > 0;
    const isCollapsed = !inserting && !q && hasKids && collapsed.has(node.foldKey || node.key);
    const hiddenCount = isCollapsed ? countAllDescendants(node, filter) : 0;

    let w = 150, h = 32;
    const editing = node.kind === "Draft" || node.key === edit?.renameKey;
    if (editing) {
      w = clamp(approxTextPx(node.text, 7) + 94, 274, 370) / zoom;
      h = (edit.mode === "chain" ? 72 : 36) / zoom;
    } else if (node.kind === "Root") {
      w = clamp(approxTextPx(node.text, 7.6) + 68, 130, 190);
      h = 38;
    } else if (node.kind === "Chain") {
      w = clamp(approxTextPx(node.text, 7.4) + (node.mark === "Done" ? 92 : 74), 150, 250);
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

    return { node, depth, w, h, hasKids, isCollapsed, hiddenCount, firstChild: filteredKids[0], editing, children: childBoxes, subH, x: 0, y: 0, cy: 0 };
  };

  const rootBox = makeBox(root, 0);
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
    this.openingOverlay = !checking() && Boolean(props()?.overlay);
    this.origin = this.openingOverlay ? focused() : null;
    this.boardHost = checking() || props()?.issue ? null : savedBoardHost();
    this.hostPicker = false;
    this.hostEpoch = 0;
    this.sessionRoutes = this.boardHost ? new Map() : null;
    this.data = checking() ? FALLBACK_DATA : {};
    this.source = checking() ? "sample" : "unavailable";
    this.loading = false;
    this.mutating = false;

    // Two views: "list" (Linear status-grouped list, default) | "map" (Horizontal mindmap)
    this.subView = props()?.view === "map" ? "map" : "list";

    // Shared filter state
    this.chainIdx = -1;
    this.completedOnly = false;
    const savedFilter = localStorage.getItem(TASK_FILTER_KEY);
    this.openFilter = TASK_FILTERS.some(item => item.key === savedFilter) ? savedFilter : "hide-done";
    this.linkedOnly = false;
    this.query = "";

    // Linear list collapsed status groups (Done & Cancelled collapsed by default)
    this.openCollapsedGroups = new Set(["Done", "Cancelled"]);
    this.completedCollapsedGroups = new Set(["Cancelled"]);
    this.listScroll = ScrollHandle.new();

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
    this.inspectorScroll = ScrollHandle.new();
    this.inspectorPress = null;
    this.note = null;
    this.noteEdit = null;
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

    this.assignment = null;
    this.projectScroll = ScrollHandle.new();
    this.attachmentBusy = null;
    this.assignmentNote = InputState.new({ placeholder: "Optional instructions for this issue…" });
    wireFocus(this.assignmentNote, "assignmentNote");
    this.assignmentNote.on("paste_other", (_event, cx) => {
      const node = this.tree.byKey.get(this.selectedKey);
      if (this.assignment && node?.id === this.assignment.id) this.pasteImage(node, cx);
    });

    // Live Herdr session links (persisted in localStorage) + inline session picker state
    this.manualLinks = checking() ? {} : loadManualLinks(this.boardHost?.id);
    this.sessionPickerOpen = false;
    this.sessionMachine = undefined;
    this.sessionScroll = ScrollHandle.new();
    this.sessionFilterInput = InputState.new({ placeholder: "Filter sessions by title, project or machine…" });
    wireFocus(this.sessionFilterInput, "sessionFilter");
    this.sessionFilterInput.on("change", (_e, cx) => {
      this.sessionScroll.scroll_to_item(0);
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
          if (this.noteEdit) {
            if (cmd === "cancel") this.closeNote(cx);
            continue;
          }
          if (cmd === "focus" && !this.focusedInput) this.handle.focus();
          else if (cmd === "map") this.switchMode("map", cx);
          else if (cmd === "list" || cmd === "linear") this.switchMode("list", cx);
          else if (cmd === "completed") this.setTopicView(true, cx);
          else if (cmd === "open") this.setTopicView(false, cx);
          else if (cmd === "toggle") this.switchMode(this.subView === "list" ? "map" : "list", cx);
          else if (cmd === "refresh") this.refreshSnapshot(cx);
          else if (cmd === "new") this.openCreate("task", cx);
          else if (cmd === "child") this.openCreate("subtask", cx);
          else if (cmd === "chain") this.openCreate("chain", cx);
          else if (cmd === "note") this.openNote(cx);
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

  get viewStateKey() {
    return this.boardHost ? `${VIEW_STATE_KEY}.${this.boardHost.id}` : VIEW_STATE_KEY;
  }

  boardMachines() {
    if (!this.boardHost) return machines();
    const machinesHere = machines();
    return [...this.sessionRoutes].map(([desktop, name]) => ({
      name, label: name ?? this.boardHost.name,
      layout: machinesHere.find(item => item.name === desktop)?.layout || "unavailable",
    }));
  }

  async runBoard(args, options) {
    const host = this.boardHost;
    if (args[0] !== "show" && this.source !== "live snapshot") throw new Error("Refresh the selected board first.");
    if (!host) return exec(`${home()}/.local/bin/roadboard`, args, options);
    const result = await hc(["machine", "ls", "--json"]);
    const peers = result.code === 0 ? JSON.parse(result.stdout).machines : [];
    const peer = peers.find(item => item.name === host.name && item.state === "connected");
    if (!peer?.id || this.boardHost !== host) throw new Error(`${host.name} is unavailable.`);
    if (host.id && host.id !== peer.id) throw new Error("Host identity changed. Select the board host again.");
    if (!host.id && args[0] === "show") {
      host.id = peer.id;
      localStorage.setItem(BOARD_HOST_KEY, JSON.stringify(host));
      this.manualLinks = loadManualLinks(host.id);
    }
    if (host.id !== peer.id) throw new Error("Select a board host first.");
    if (args[0] === "show") host.peers = peers;
    return exec("/bin/sh", ["-c", REMOTE_BOARD, "roadboard", ...args], { ...options, on: host.name });
  }

  refreshSessionRoutes(cx) {
    const host = this.boardHost;
    if (!host) return;
    const routes = new Map([[host.name, null]]);
    this.sessionRoutes = routes;
    cx.spawn(async next => {
      try {
        const [local, remote] = await Promise.all([
          hc(["server", "status", "--json"]),
          exec("hc", ["machine", "ls", "--json"], { on: host.name, timeout: 3000 }),
        ]);
        if (routes !== this.sessionRoutes || local.code || remote.code) return;
        const localId = JSON.parse(local.stdout).core?.id;
        for (const other of JSON.parse(remote.stdout).machines) {
          if (!other.name || !other.id || other.state !== "connected" || other.id === host.id) continue;
          const desktop = localId === other.id ? null : host.peers.find(item => item.id === other.id)?.name;
          if (desktop !== undefined) routes.set(desktop, other.name);
        }
        next.notify();
      } catch {}
    });
  }

  selectBoardHost(name, cx) {
    if (checking() || !this.canLeaveNote(cx)) return;
    if (this.mutating || this.attachmentBusy || this.createOpen || this.mapEdit || this.renamingKey || this.assignment) {
      this.setNotice("info", "Finish or cancel the current edit before switching hosts.", cx);
      return;
    }
    this.close();
    this.hostPicker = false;
    this.hostEpoch++;
    this.boardHost = name ? { name, id: null } : null;
    if (!name) localStorage.setItem(BOARD_HOST_KEY, "null");
    this.sessionRoutes = name ? new Map() : null;
    this.manualLinks = name ? {} : loadManualLinks();
    this.openingOverlay = true;
    this.origin = null;
    this.data = {};
    this.source = "unavailable";
    this.loading = false;
    this.notice = null;
    this.note = null;
    this.selectedKey = null;
    this.deleteConfirmKey = null;
    this.closeSessionPicker();
    this.searchInput.set_value("");
    this.linkedOnly = false;
    this.chainIdx = -1;
    this.completedOnly = false;
    this.openCollapsedGroups = new Set(["Done", "Cancelled"]);
    this.completedCollapsedGroups = new Set(["Cancelled"]);
    this.mapFoldMode = "smart";
    this.mapCollapsed.clear();
    this.mapZoom = 1;
    this.mapPanX = this.mapPanY = 0;
    this.listScroll.scroll_to_item(0);
    this.inspectorScroll.scroll_to_item(0);
    this.rebuildTree();
    this.handle.focus();
    this.refreshSnapshot(cx);
  }

  close() {
    if (!props()?.overlay || this.source !== "live snapshot") return;
    const folded = [...this.tree.byKey.values()].filter(node => this.mapCollapsed.has(node.foldKey || node.key));
    const state = {
      path: this.tree.path,
      view: this.subView,
      selected: locationKey(this.tree, this.tree.byKey.get(this.selectedKey)),
      topic: locationKey(this.tree, this.tree.root.children[this.chainIdx]),
      completedOnly: this.completedOnly,
      inspector: this.inspectorOpen,
      openGroups: [...this.openCollapsedGroups],
      completedGroups: [...this.completedCollapsedGroups],
      foldMode: this.mapFoldMode,
      folded: folded.map(node => locationKey(this.tree, node)),
      zoom: this.mapEdit?.zoom ?? this.mapZoom,
      mapSize: this.mapSize,
      panX: this.mapEdit?.panX ?? this.mapPanX,
      panY: this.mapEdit?.panY ?? this.mapPanY,
    };
    localStorage.setItem(this.viewStateKey, JSON.stringify(state));
  }

  restoreOverlay(cx) {
    this.openingOverlay = false;
    let saved;
    try {
      saved = JSON.parse(localStorage.getItem(this.viewStateKey) || "null");
    } catch {}
    const locations = new Map([...this.tree.byKey.values()].map(node => [locationKey(this.tree, node), node]));
    if (saved?.path !== this.tree.path) saved = null;
    const previous = locations.get(saved?.selected);
    const linked = this.boardHost ? null : this.tree.byId.get(props()?.issue) || taskForFocus(this.origin, this.tree,
      collectLiveSessions(), this.manualLinks, this.data.coordinator_handoffs, previous);
    const target = linked || previous;
    if (saved) {
      this.subView = saved.view === "map" ? "map" : "list";
      this.inspectorOpen = saved.inspector !== false;
      this.completedOnly = saved.completedOnly === true;
      this.chainIdx = locations.get(saved.topic)?.chainIdx ?? -1;
      if (Array.isArray(saved.openGroups)) this.openCollapsedGroups = new Set(saved.openGroups);
      if (Array.isArray(saved.completedGroups)) this.completedCollapsedGroups = new Set(saved.completedGroups);
      this.mapFoldMode = saved.foldMode === "all" ? "all" : "smart";
      if (Array.isArray(saved.folded)) {
        const nodes = saved.folded.map(key => locations.get(key)).filter(Boolean);
        this.mapCollapsed = new Set(nodes.map(node => node.foldKey || node.key));
      }
      if (Number.isFinite(saved.zoom)) this.mapZoom = clamp(saved.zoom, 0.55, 1.5);
    }
    if (!target) return;
    if (target.chainIdx >= 0) {
      this.completedOnly = this.tree.root.children[target.chainIdx].mark === "Done";
      if (linked || this.chainIdx !== target.chainIdx) this.chainIdx = -1;
    }
    if (!this.boardHost && props()?.issue && target.kind === "Task" && !this.includesIssue(target)) this.openFilter = "all";
    if (this.subView === "list" || linked) this.collapsedGroups.delete(target.mark);
    this.selectKey(target.key, cx);
    if (!linked && this.selectedKey === target.key && this.subView === "map" && saved?.mapSize &&
        Number.isFinite(saved.panX) && Number.isFinite(saved.panY)) {
      this.mapSize = saved.mapSize;
      this.mapPanX = saved.panX;
      this.mapPanY = saved.panY;
    }
  }

  get collapsedGroups() {
    return this.completedOnly ? this.completedCollapsedGroups : this.openCollapsedGroups;
  }

  get taskFilter() {
    return this.completedOnly ? "all" : this.openFilter;
  }

  includesIssue(task) {
    if (!showsTask(task.mark, this.taskFilter)) return false;
    return this.taskFilter !== "hide-done" || task.mark !== "Cancelled" ||
      ancestorsOf(this.tree, task).every(parent => showsBranch(parent, this.taskFilter));
  }

  setTaskFilter(filter, cx) {
    if (this.completedOnly || this.mapEdit || this.createOpen || this.renamingKey || this.assignment ||
        this.loading || this.mutating || this.sessionPickerOpen || this.noteEdit) return;
    this.openFilter = filter;
    localStorage.setItem(TASK_FILTER_KEY, filter);
    if (filter === "all") this.collapsedGroups.delete("Done");
    this.selectKey(this.selectedKey, cx);
  }

  filteredSelection(key) {
    const node = this.tree.byKey.get(key);
    if (!node || this.taskFilter === "all") return key;
    if (this.subView === "list" && node.kind === "Task" && !this.includesIssue(node)) {
      const tasks = this.visibleLinearTasks(this.linkedOnly ? collectLiveSessions(this.sessionRoutes) : null);
      const next = tasks.find(item => item.parentKey === node.parentKey) || tasks.find(item => item.chainIdx === node.chainIdx);
      return (next || tasks[0] || this.visibleTopics()[0] || this.tree.root).key;
    }
    if (showsBranch(node, this.taskFilter) && ancestorsOf(this.tree, node).every(parent => showsBranch(parent, this.taskFilter))) return key;
    const visible = new Set(this.mapLayout().boxes.map(box => box.node.key));
    let child = node;
    for (const parent of ancestorsOf(this.tree, node)) {
      const index = parent.children.indexOf(child);
      const peer = parent.children.slice(index + 1).find(item => visible.has(item.key)) ||
        parent.children.slice(0, index).reverse().find(item => visible.has(item.key));
      if (peer) return peer.key;
      if (visible.has(parent.key)) return parent.key;
      child = parent;
    }
    return "root";
  }

  get topics() {
    return this.completedOnly ? this.tree.completedChains : this.tree.openChains;
  }

  visibleTopics() {
    return this.chainIdx < 0 ? this.topics : this.topics.filter(topic => topic.chainIdx === this.chainIdx);
  }

  setTopicView(completed, cx, chainIdx = -1) {
    if (this.mapEdit || this.createOpen || this.renamingKey || this.loading || this.mutating) return;
    if (!this.canLeaveNote(cx)) return;
    const switching = this.completedOnly !== completed;
    this.completedOnly = completed;
    this.chainIdx = chainIdx;
    if (switching) {
      this.linkedOnly = false;
      this.searchInput.set_value("");
      this.query = "";
    }
    const topic = this.visibleTopics()[0];
    if (this.subView === "map") this.resetMapView(cx);
    if (topic && (switching || chainIdx >= 0)) {
      this.mapCollapsed.delete(topic.key);
      this.selectKey(topic.key, cx);
    } else if (!topic) {
      this.selectKey("root", cx);
    } else {
      this.revealMapNode(this.selectedKey);
      cx.notify();
    }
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
    if (this.loading || this.mutating || this.mapEdit || !this.canLeaveNote(cx)) return;
    const epoch = this.hostEpoch;
    this.loading = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await this.runBoard(["show"], { timeout: 5000 });
        if (epoch !== this.hostEpoch) return;
        if (res.code !== 0) throw new Error(cliErrorText(res, "Failed to load roadmap."));
        const parsed = JSON.parse(res.stdout);
        if (!Array.isArray(parsed?.tree?.chains) || (this.boardHost && !parsed.path)) throw new Error("Invalid roadmap snapshot.");
        this.data = parsed;
        if (!this.boardHost && parsed.links && (opts.delivery || opts.mapWrite)) setShared("roadboard.changed", Date.now());
        if (this.source === "unavailable") this.notice = null;
        this.source = "live snapshot";
        this.refreshSessionRoutes(cx);
        this.rebuildTree();
        if (this.mapFoldMode === "smart" && !opts.mapWrite) {
          this.mapCollapsed = computeSmartCollapsed(this.tree, this.selectedKey);
        }
        if (this.openingOverlay) this.restoreOverlay(cx);
      } catch (err) {
        if (epoch !== this.hostEpoch) return;
        this.loading = false;
        if (this.boardHost) this.source = "unavailable";
        const prefix = opts.delivery ? "Sent, but refresh failed. Check before resending. "
          : opts.expectedMark ? `Could not verify ${opts.selectId} → ${opts.expectedMark}. Refresh to check. `
          : opts.mapWrite ? "Saved. Refresh failed. " : "";
        this.setNotice("err", prefix + (err.message || err), cx);
        return;
      }
      this.loading = false;

      const updated = this.tree.byId.get(opts.selectId);
      const topic = updated && this.tree.root.children[updated.chainIdx];
      if (opts.delivery) {
        const sent = opts.delivery;
        const saved = this.data.coordinator_handoffs?.some(link =>
          link.node_id === sent.id && link.project === sent.project &&
          (link.machine ?? null) === sent.machine && link.pane_id === sent.pane_id);
        const count = sent.attachments?.length || 0;
        const extra = count ? ` · ${count} file${count === 1 ? "" : "s"} delivered` : "";
        if (saved) this.setNotice("ok", `Assigned ^${sent.id} → ${assignmentLabel(sent, this.boardHost)}${extra}`, cx);
        else this.setNotice("err", "Sent, but the session link is missing. Check before resending.", cx);
      }
      if (this.completedOnly && (!this.tree.completedChains.length || (topic && topic.mark !== "Done"))) {
        this.completedOnly = false;
        this.chainIdx = -1;
      }
      if (this.chainIdx >= 0 && !this.visibleTopics().length) this.chainIdx = -1;
      if (opts.expectedMark) {
        const actual = updated?.mark;
        if (actual === opts.expectedMark) {
          const message = !this.completedOnly && topic.mark === "Done"
            ? `${topic.text} moved to Completed · ${topic.rollup.done}/${topic.rollup.nonCancelled} done`
            : `^${opts.selectId} → ${actual}`;
          this.setNotice("ok", message, cx);
        } else {
          this.setNotice("err", `Task ${opts.selectId} is ${actual || "missing"}. Could not confirm ${opts.expectedMark}.`, cx);
        }
      }
      if (updated && this.topics.includes(topic)) {
        if (this.chainIdx !== -1 && updated.chainIdx !== this.chainIdx) {
          this.chainIdx = updated.chainIdx;
        }
        if (this.includesIssue(updated)) this.collapsedGroups.delete(updated.mark);
        if (opts.mapWrite && this.query && !updated.text.toLowerCase().includes(this.query) &&
            !updated.id.toLowerCase().includes(this.query) && !topic.text.toLowerCase().includes(this.query)) {
          this.searchInput.set_value("");
          this.query = "";
        }
        this.selectKey(updated.key, cx);
      } else if (updated) {
        this.selectKey("root", cx);
      } else if (opts.mapWrite && !updated) {
        this.setNotice("err", "Saved, but the updated task is missing from the snapshot. Refresh to check.", cx);
      } else if (opts.fallbackKey && this.tree.byKey.has(opts.fallbackKey)) {
        this.selectKey(opts.fallbackKey, cx);
      }
      const selected = this.tree.byKey.get(this.selectedKey);
      const visible = this.visibleTopics();
      if (!selected || (selected.kind !== "Root" && !visible.includes(this.tree.root.children[selected.chainIdx]))) {
        const tasks = this.tree.allTasks.filter(task => visible.includes(this.tree.root.children[task.chainIdx]));
        const first = tasks.find(task => task.mark === "Blocked") ||
          tasks.find(task => task.mark === "Review") ||
          tasks.find(task => task.mark === "Started") ||
          tasks.find(task => task.mark === "Open") || visible[0] || this.tree.root;
        this.selectKey(first.key, cx);
      } else if (this.filteredSelection(selected.key) !== selected.key) {
        this.selectKey(selected.key, cx);
      } else if (this.note?.node !== selected) {
        this.loadNote(selected, cx);
      }
      cx.notify();
    });
  }

  rebuildTree() {
    this.tree = indexRoadmap(this.data);
  }

  selectKey(key, cx) {
    if (this.mapEdit || !this.canLeaveNote(cx)) return;
    key = this.filteredSelection(key);
    if (this.assignment && this.assignment.id !== key) this.closeAssignment(cx);
    this.selectedKey = key;
    this.closeSessionPicker();
    this.renamingKey = null;
    this.deleteConfirmKey = null;
    const node = key ? this.tree.byKey.get(key) : null;
    if (node) {
      for (const anc of ancestorsOf(this.tree, node)) {
        this.mapCollapsed.delete(anc.foldKey || anc.key);
      }
      if (this.subView === "map") this.revealMapNode(node.key);
      else this.revealListNode(node.key);
    }
    if (this.note?.node !== node) this.loadNote(node, cx);
    cx.notify();
  }

  loadNote(node, cx) {
    this.note = null;
    if (checking() || this.source !== "live snapshot" ||
        !(node?.kind === "Group" || (node?.kind === "Task" && node.id))) return;
    const note = { node, body: "", revision: null, loading: Boolean(node.id) };
    this.note = note;
    if (!node.id) return;
    cx.spawn(async cx => {
      try {
        await cx.sleep(65);
        if (this.note !== note) return;
        const result = await this.runBoard(["note", node.id], { timeout: 5000 });
        if (this.note !== note) return;
        if (result.code !== 0) throw new Error(cliErrorText(result, "Could not load note."));
        const data = parseCliJson(result.stdout);
        if (data?.id !== node.id || typeof data.body !== "string" || !data.revision) {
          throw new Error("Could not verify this note. Refresh Roadboard.");
        }
        note.body = data.body;
        note.revision = data.revision;
      } catch (err) {
        note.error = err.message || String(err);
      } finally {
        note.loading = false;
        if (this.note === note) {
          if (note.openWhenReady && !note.error) this.openNote(cx);
          cx.notify();
        }
      }
    });
  }

  openNote(cx) {
    if (checking() || this.source !== "live snapshot" || this.mutating || this.loading ||
        this.noteEdit || this.mapEdit || this.createOpen || this.assignment || this.renamingKey) return;
    const note = this.note;
    if (!note || note.node !== this.tree.byKey.get(this.selectedKey)) {
      this.setNotice("info", "Select a task or group to edit its note.", cx);
      return;
    }
    this.inspectorOpen = true;
    if (note.error) this.loadNote(note.node, cx);
    if (this.note.loading) {
      this.note.openWhenReady = true;
      cx.notify();
      return;
    }
    this.closeSessionPicker();
    this.deleteConfirmKey = null;
    this.notice = null;
    const initial = note.body || (note.node.kind === "Task" ? "## Description\n\n" : "");
    const colors = theme();
    const editor = EditorState.new({
      language: "markdown", value: initial, soft_wrap: true, line_numbers: false, folding: false,
      font_size: 13, syntax: { heading: colors.accent, strong: colors.foreground, code: colors.ansi5,
        quote: colors.muted, list: colors.accent, link: colors.accent },
    });
    const height = clamp(Math.round((this.inspectorScroll.viewport_size().height || 600) * 0.42), 160, 320);
    const draft = { note, editor, initial, height, preview: false, discard: false, blocked: false };
    this.noteEdit = draft;
    editor.on("change", (_event, cx) => {
      draft.discard = false;
      draft.blocked = false;
      cx.notify();
    });
    editor.on("paste_other", (_event, cx) => {
      if (this.noteEdit !== draft || draft.preview || this.note !== note) return;
      if (note.node.kind !== "Task" || !note.node.id || !inDescription(editor)) {
        this.setNotice("info", "Paste images under ## Description on a numbered issue.", cx);
        return;
      }
      this.pasteImage(note.node, cx);
    });
    const cursor = note.body ? 0 : initial.length;
    editor.set_selected_range({ start: cursor, end: cursor });
    this.inspectorScroll.scroll_to_item(1);
    cx.notify();
    editor.focus();
  }

  canLeaveNote(cx) {
    const draft = this.noteEdit;
    if (!draft) return true;
    if (this.mutating) return false;
    if (draft.editor.value() === draft.initial) {
      this.closeNote(cx);
      return true;
    }
    draft.blocked = true;
    this.inspectorScroll.scroll_to_item(1);
    if (!draft.preview) draft.editor.focus();
    cx.notify();
    return false;
  }

  closeNote(cx, saved = false) {
    const draft = this.noteEdit;
    if (!draft || this.mutating) return;
    if (!saved && !draft.discard && draft.editor.value() !== draft.initial) {
      draft.discard = true;
      this.inspectorScroll.scroll_to_item(1);
      cx.notify();
      return;
    }
    this.noteEdit = null;
    draft.editor.blur();
    draft.editor.release();
    this.handle.focus();
    if (!saved && draft.error) this.loadNote(draft.note.node, cx);
    cx.notify();
  }

  saveNote(cx) {
    const draft = this.noteEdit;
    if (!draft || this.mutating || checking() || this.source !== "live snapshot" ||
        this.note !== draft.note || this.tree.byKey.get(this.selectedKey) !== draft.note.node) return;
    const { note, editor } = draft;
    const node = note.node;
    const body = editor.value();
    if (body === draft.initial && draft.pasted) return this.closeNote(cx);
    if (body === draft.initial || (!note.body && !body.trim())) return;
    const args = node.id ? ["note", node.id, `--expected=${note.revision}`]
      : ["note", `--chain=${node.chainTitle}`, `--line=${node.line}`, `--expected=${node.text}`];
    this.mutating = true;
    draft.discard = false;
    draft.blocked = false;
    draft.error = null;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const result = await this.runBoard([...args, `--body=${body}`], { timeout: 35000 });
        if (result.code !== 0) throw new Error(cliErrorText(result, "Could not save the note."));
        const saved = parseCliJson(result.stdout);
        if (!/^r\d+$/.test(saved?.id) || (node.id && saved.id !== node.id) ||
            typeof saved.body !== "string" || !saved.revision) {
          throw new Error("Could not verify the saved note. Check before retrying.");
        }
        this.mutating = false;
        note.body = saved.body;
        note.revision = saved.revision;
        this.closeNote(cx, true);
        this.setNotice("ok", `Saved note for ^${saved.id}`, cx);
        if (!node.id) this.refreshSnapshot(cx, { selectId: saved.id, mapWrite: true });
      } catch (err) {
        this.mutating = false;
        draft.error = err.message || String(err);
        draft.preview = false;
        this.inspectorScroll.scroll_to_item(1);
        cx.notify();
        editor.focus();
      }
    });
  }

  // ---------- CREATE TASK / SUB-ISSUE / CHAIN ----------
  openCreate(mode, cx) {
    if (this.source !== "live snapshot" || this.loading || this.mutating || this.mapEdit || !this.canLeaveNote(cx)) return;
    if (this.assignment) this.closeAssignment(cx);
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
    const chains = this.topics;
    const defaultChain = this.chainIdx >= 0 ? this.chainIdx
      : chains.find(chain => chain.chainIdx === sel?.chainIdx)?.chainIdx ?? chains[0]?.chainIdx;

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
          const res = await this.runBoard(args, { timeout: 6000 });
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

    const asChild = this.createMode === "subtask";
    let targetId = this.mapEdit?.targetId;
    let branch = this.mapEdit?.branch;
    if (!this.mapEdit) {
      const selectedTaskId = sel?.kind === "Task" ? sel.id : null;
      if (asChild || (this.createPlacement === "sibling" && selectedTaskId)) {
        targetId = selectedTaskId;
      } else {
        const chain = this.tree.root.children[this.createChainIdx];
        branch = emptyBranch(chain);
        targetId = lastIdTaskInChain(chain)?.id;
      }
    }
    if (!branch && !targetId) {
      this.setNotice("err", asChild ? "Select a numbered task to add a sub-issue."
        : "Select a numbered task or an empty branch to add a task.", cx);
      return;
    }
    const args = branch
      ? [this.mapEdit?.afterKey ? "add-after" : "add-under",
          `--chain=${branch.chain}`, `--line=${branch.line}`, `--expected=${branch.expected}`, "--", text]
      : ["add", ...(asChild ? ["--child"] : []), "--", targetId, text];

    this.mutating = true;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const res = await this.runBoard(args, { timeout: 6000 });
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
    if (this.source !== "live snapshot" || this.tree.byKey.get(node?.key) !== node ||
        this.loading || this.mutating || this.mapEdit || !this.canLeaveNote(cx)) return;
    if (this.assignment) this.closeAssignment(cx);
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
        const res = await this.runBoard(["rename", "--", node.id, nextText], { timeout: 6000 });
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
    if (checking() || !node || node.kind !== "Task" || !this.canLeaveNote(cx)) return;
    if (this.mapEdit) {
      this.setNotice("info", "Save or cancel the draft before changing status.", cx);
      return;
    }
    if (this.mutating || this.loading) return;
    if (this.source !== "live snapshot" || this.tree.byKey.get(node.key) !== node) {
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
        const res = await this.runBoard(["set", "--", node.id, nextMark.toLowerCase()], { timeout: 6000 });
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
    if (this.mapEdit || this.mutating || this.loading || !this.canLeaveNote(cx)) return;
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
    if (!node?.id || this.tree.byKey.get(node.key) !== node || this.source !== "live snapshot" || this.mutating || checking()) return;

    // Pick a clean neighbor to select after hard delete
    let fallbackKey = null;
    if (hard) {
      const vis = this.subView === "map"
        ? this.mapLayout().boxes.find(box => box.node.key === node.parentKey)?.children.map(box => box.node) || []
        : this.visibleLinearTasks(collectLiveSessions(this.sessionRoutes));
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
        const res = await this.runBoard(args, { timeout: 6000 });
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
              saveManualLinks(this.manualLinks, this.boardHost?.id);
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
  jumpToSession(session, cx) {
    if (this.canLeaveNote(cx)) focusSession(session);
  }

  openAssignment(node, cx) {
    if (checking() || this.mutating || this.loading || this.mapEdit || this.createOpen || this.renamingKey) return;
    if (!this.canLeaveNote(cx)) return;
    if (this.source !== "live snapshot" || node?.kind !== "Task" || !node.id || node.key !== this.selectedKey) {
      this.setNotice("info", "Select a live issue with a ^id to assign.", cx);
      return;
    }
    const last = this.data.coordinator_handoffs?.find(link => link.node_id === node.id);
    this.inspectorOpen = true;
    this.closeSessionPicker();
    this.deleteConfirmKey = null;
    this.assignmentNote.set_value("");
    this.handle.focus();
    this.loadProjects(node.id, last?.machine ?? null, cx);
  }

  closeAssignment(cx) {
    this.assignment = null;
    this.assignmentNote.blur();
    if (this.focusedInput === "assignmentNote") this.focusedInput = null;
    this.handle.focus();
    cx.notify();
  }

  loadProjects(id, machine, cx) {
    if (this.mutating || this.tree.byKey.get(this.selectedKey)?.id !== id) return;
    const draft = { id, machine, projects: [], project: null, loading: true, error: null };
    this.assignment = draft;
    cx.notify();
    if (!this.boardMachines().some(entry => entry.name === machine && entry.layout === "ready")) {
      draft.loading = false;
      draft.error = "Machine unavailable. Reconnect and retry.";
      return;
    }
    cx.spawn(async cx => {
      try {
        const res = await this.runBoard(["projects", ...machineArgs(machine)], { timeout: 20000 });
        if (this.assignment !== draft) return;
        if (res.code !== 0) throw new Error(cliErrorText(res, "Could not load projects."));
        const result = parseCliJson(res.stdout);
        if (!Array.isArray(result?.projects) || (result.machine ?? null) !== machine) {
          throw new Error("Could not verify the project list for this machine.");
        }
        draft.projects = result.projects.filter(item => item?.slug);
        const last = this.data.coordinator_handoffs?.find(link => link.node_id === id);
        const previous = last && (last.machine ?? null) === machine
          ? draft.projects.findIndex(item => item.slug === last.project) : -1;
        if (previous >= 0) draft.project = last.project;
        this.projectScroll.scroll_to_item(Math.max(0, previous));
      } catch (err) {
        draft.error = err.message || String(err);
      } finally {
        draft.loading = false;
        if (this.assignment === draft) cx.notify();
      }
    });
  }

  onAssignmentKey(event, cx) {
    const { key, modifiers = {}, is_held: held } = event;
    const draft = this.assignment;
    if (key === "escape" || (key === "enter" && modifiers.platform)) {
      cx.stop_propagation();
      if (held) return;
      if (key === "escape") this.closeAssignment(cx);
      else this.sendAssignment(draft, cx);
      return;
    }
    if (modifiers.platform || modifiers.control || modifiers.alt || this.mutating) return;
    if (key === "tab" && (!this.focusedInput || this.focusedInput === "assignmentNote")) {
      cx.stop_propagation();
      if (held) return;
      if (this.focusedInput === "assignmentNote") {
        this.focusedInput = null;
        this.assignmentNote.blur();
        this.handle.focus();
      } else {
        this.focusedInput = "assignmentNote";
        this.assignmentNote.focus();
      }
      cx.notify();
      return;
    }
    if (this.focusedInput || modifiers.shift) return;
    const digit = /^[1-9]$/.test(key);
    const horizontal = key === "right" || key === "l" ? 1 : key === "left" || key === "h" ? -1 : 0;
    if (digit || horizontal) {
      cx.stop_propagation();
      if (held) return;
      const targets = this.boardMachines();
      const ready = targets.filter(entry => entry.layout === "ready");
      const current = ready.findIndex(entry => entry.name === draft.machine);
      const target = digit ? targets[Number(key) - 1] : ready[stepChoice(ready, current, horizontal)];
      if (target?.layout === "ready" && (target.name !== draft.machine || draft.error)) {
        this.loadProjects(draft.id, target.name, cx);
      }
      return;
    }
    const vertical = key === "down" || key === "j" ? 1 : key === "up" || key === "k" ? -1 : 0;
    if (!vertical) return;
    cx.stop_propagation();
    if (!draft.projects.length || !this.boardMachines().some(entry => entry.name === draft.machine && entry.layout === "ready")) return;
    const current = draft.projects.findIndex(item => item.slug === draft.project);
    const index = stepChoice(draft.projects, current, vertical);
    draft.project = draft.projects[index].slug;
    this.projectScroll.scroll_to_item(index);
    cx.notify();
  }

  pasteImage(node, cx) {
    if (this.attachmentBusy) {
      this.setNotice("info", "Wait for Files to finish updating, then paste again.", cx);
      return;
    }
    this.updateAttachments(node, cx, { paste: true });
  }

  updateAttachments(node, cx, { paths, remove, paste } = {}) {
    if (checking() || this.mutating || this.attachmentBusy || this.loading || this.source !== "live snapshot" ||
        !node.id || node.kind !== "Task" || this.tree.byKey.get(this.selectedKey) !== node) return;
    if (this.boardHost && !remove) {
      this.setNotice("info", "Add files on the board host. Local files and clipboard images stay on this Mac.", cx);
      return;
    }
    const id = node.id;
    this.attachmentBusy = id;
    cx.notify();
    cx.spawn(async cx => {
      try {
        const args = ["attachments", id];
        if (paste) {
          args.push("--paste-image");
        } else if (remove) {
          args.push("--remove", remove);
        } else {
          const chosen = paths ?? await pickFiles({ prompt: "Attach files", multiple: true });
          if (!chosen?.length || this.tree.byKey.get(this.selectedKey) !== node || this.mutating || this.loading) return;
          args.push("--add", ...chosen);
        }
        const result = await this.runBoard(args, { timeout: 125000 });
        if (result.code !== 0) throw new Error(cliErrorText(result, "Could not update attachments."));
        const updated = parseCliJson(result.stdout);
        if (updated?.id !== id || !Array.isArray(updated.files) ||
            updated.files.some(file => !file.key || !file.name || !Number.isFinite(file.size))) {
          throw new Error("Could not verify attachments. Refresh the board.");
        }
        this.data.attachments = { ...this.data.attachments, [id]: updated.files };
        if (paste && this.noteEdit?.note.node === node) this.noteEdit.pasted = true;
        this.setNotice("ok", paste ? `Image saved to Files on ^${id}` :
          remove ? `Removed attachment from ^${id}` : `Attached to ^${id}`, cx);
      } catch (error) {
        this.setNotice("err", `^${id} · ${error.message || error}`, cx);
      } finally {
        this.attachmentBusy = null;
        cx.notify();
      }
    });
  }

  canAssign(draft) {
    return draft && this.assignment === draft && !this.mutating && !this.loading && !this.attachmentBusy &&
      !draft.loading && !draft.error && this.source === "live snapshot" && this.data.attachments?.[draft.id] !== null &&
      this.tree.byKey.get(this.selectedKey)?.id === draft.id &&
      draft.projects.some(item => item.slug === draft.project) &&
      this.boardMachines().some(entry => entry.name === draft.machine && entry.layout === "ready");
  }

  sendAssignment(draft, cx) {
    if (checking() || !this.canAssign(draft)) return;
    const { id, project, machine } = draft;
    const args = ["handoff", id, "--project", project, ...machineArgs(machine)];
    const note = (this.assignmentNote.value() || "").trim();
    if (note) args.push(`--note=${note}`);
    const files = this.data.attachments?.[id] ?? [];
    for (const file of files) args.push("--attachment", file.key);
    this.mutating = true;
    const action = files.length ? `Sending ^${id} with ${files.length} file${files.length === 1 ? "" : "s"}` : `Starting a new coordinator for ^${id}`;
    this.setNotice("info", `${action} → ${assignmentLabel(draft, this.boardHost)}…`, cx);
    cx.spawn(async cx => {
      let delivery;
      let keepDraft = false;
      try {
        const res = await this.runBoard(args, { timeout: files.length ? 365000 : 125000 });
        if (res.code !== 0) {
          const message = cliErrorText(res, "Could not assign issue.");
          keepDraft = message.includes("Image paste failed. No issue sent.") ||
            message.includes("Attachment transfer failed. No issue sent.") ||
            message.includes("Attachments changed. Refresh and review before sending.");
          throw new Error(message);
        }
        delivery = parseCliJson(res.stdout);
        if (!delivery?.handed_off || !delivery.pane_id || delivery.id !== id ||
            delivery.project !== project || delivery.machine !== machine) {
          throw new Error("Could not confirm the destination.");
        }
        if (files.length && (delivery.attachments?.length !== files.length ||
            files.some((file, index) => file.key !== delivery.attachments[index]))) {
          throw new Error("Could not confirm the delivered files.");
        }
      } catch (err) {
        delivery = null;
        const prefix = keepDraft ? "" : `Check ^${id} before retrying. `;
        this.setNotice("err", prefix + (err.message || err), cx);
      } finally {
        this.mutating = false;
        if (!keepDraft && this.assignment === draft) this.closeAssignment(cx);
        const selectId = this.tree.byKey.get(this.selectedKey)?.id === id ? id : null;
        this.refreshSnapshot(cx, { selectId, delivery });
      }
    });
  }

  async writeLink(action) {
    const result = await this.runBoard(["links", JSON.stringify(action)], { timeout: 12000 });
    if (result.code !== 0) throw new Error(cliErrorText(result, "Could not update Roadboard."));
    const saved = parseCliJson(result.stdout);
    if (!saved?.ok) throw new Error("Refresh to verify the change.");
    return saved;
  }

  changeLinks(action, cx) {
    if (this.source !== "live snapshot" || !this.data.links || this.mutating || this.loading || !this.canLeaveNote(cx)) return;
    this.mutating = true;
    cx.notify();
    cx.spawn(async next => {
      try {
        const saved = await this.writeLink(action);
        this.setNotice("ok", saved.id ? `Saved · ${saved.id}` : "Sources updated", next);
        this.mutating = false;
        this.refreshSnapshot(next, { selectId: saved.id || this.selectedKey, mapWrite: true });
      } catch (error) {
        this.mutating = false;
        this.setNotice("err", error.message, next);
      }
    });
  }

  closeSessionPicker() {
    if (!this.sessionPickerOpen) return;
    this.sessionPickerOpen = false;
    this.sessionFilterInput.blur();
    if (this.focusedInput === "sessionFilter") this.focusedInput = null;
  }

  toggleSessionPicker(cx) {
    if (this.mapEdit || !this.canLeaveNote(cx)) return;
    if (this.sessionPickerOpen) {
      this.closeSessionPicker();
    } else {
      this.sessionMachine = undefined;
      this.sessionFilterInput.set_value("");
      this.sessionScroll.scroll_to_item(0);
      this.sessionPickerOpen = true;
    }
    cx.notify();
  }

  linkSessionToNode(node, session, cx) {
    if (this.source !== "live snapshot" || this.tree.byKey.get(node?.key) !== node) return;
    const key = nodeLinkKey(node);
    if (!key || !session) return;
    if (node.kind === "Task" && node.id && this.data.links && session.session) {
      this.closeSessionPicker();
      return this.changeLinks({ op: "save", id: node.id, session: session.session, inherit: true }, cx);
    }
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
      if (!checking()) saveManualLinks(this.manualLinks, this.boardHost?.id);
    }
    this.closeSessionPicker();
    cx.notify();
  }

  unlinkSessionFromNode(node, session, cx) {
    if (this.source !== "live snapshot" || this.tree.byKey.get(node?.key) !== node) return;
    const key = nodeLinkKey(node);
    if (!key || !session) return;
    if (session.sharedLink) return this.changeLinks({ op: "detach", id: node.id, session: session.session }, cx);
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
    if (!checking()) saveManualLinks(this.manualLinks, this.boardHost?.id);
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
    if (this.filteredSelection(this.selectedKey) !== this.selectedKey) this.selectKey(this.selectedKey, cx);
    else if (mode === "map") this.revealMapNode(this.selectedKey);
    else this.revealListNode(this.selectedKey);
    cx.notify();
  }

  locateInMap(key, cx) {
    if (this.createOpen || this.renamingKey) return;
    if (this.selectedKey !== key) this.selectKey(key, cx);
    this.switchMode("map", cx);
  }

  mapLayout() {
    const children = this.visibleTopics();
    const rollup = { done: 0, nonCancelled: 0 };
    for (const topic of children) {
      rollup.done += topic.rollup.done;
      rollup.nonCancelled += topic.rollup.nonCancelled;
    }
    const root = { ...this.tree.root, children, rollup };
    return buildMapLayout(root, this.mapCollapsed, this.taskFilter,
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

  revealListNode(key) {
    if (this.tree.byKey.get(key)?.kind !== "Task") return;
    let index = 0;
    for (const group of this.linearGroups(this.linkedOnly ? collectLiveSessions(this.sessionRoutes) : null)) {
      index++;
      if (!this.query && !this.linkedOnly && this.collapsedGroups.has(group.state.key)) continue;
      const row = group.tasks.findIndex(task => task.key === key);
      if (row >= 0) {
        this.listScroll.scroll_to_item(index + row);
        return;
      }
      index += group.tasks.length;
    }
  }

  beginMapEdit(node, edit, cx) {
    if (this.source !== "live snapshot" && !checking()) {
      this.setNotice("err", "Refresh the live roadmap before editing.", cx);
      return false;
    }
    if (!this.mapLayout().boxes.some(box => box.node.key === node.key)) {
      this.setNotice("info", "Select a visible node to edit this branch.", cx);
      return false;
    }
    this.notice = null;
    this.dragging = false;
    this.closeSessionPicker();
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
        this.selectKey(current.firstChild.key, cx);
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
    if (this.mapEdit || this.query || !this.canLeaveNote(cx)) return;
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
    const visible = new Set(this.visibleTopics().map(topic => topic.chainIdx));
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const groups = [];
    for (const statusKey of LINEAR_STATUS_ORDER) {
      const tasks = this.tree.allTasks.filter(task => {
        if (task.mark !== statusKey || !this.includesIssue(task)) return false;
        if (!visible.has(task.chainIdx)) return false;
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
    if (this.hostPicker && k === "escape") {
      this.hostPicker = false;
      cx.stop_propagation();
      cx.notify();
      return;
    }
    if (this.noteEdit) {
      const save = (e.modifiers?.platform || e.modifiers?.control) && (k === "s" || k === "enter");
      if (k === "escape" || save) {
        cx.stop_propagation();
        if (!e.is_held) {
          if (save) this.saveNote(cx);
          else this.closeNote(cx);
        }
      }
      return;
    }
    if (this.assignment) return this.onAssignmentKey(e, cx);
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
        this.closeSessionPicker();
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
    if (k === "h" && noMod && !e.modifiers?.shift && !this.completedOnly) {
      if (!e.is_held) this.setTaskFilter(this.taskFilter === "all" ? "hide-done" : "all", cx);
      cx.stop_propagation();
      return;
    }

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
      if (k === "space" && this.mapLayout().boxes.some(box => box.node.key === this.selectedKey && box.hasKids)) {
        this.toggleMapFold(this.selectedKey, cx);
        cx.stop_propagation();
        return;
      }
    }

    if (k === "o" && noMod) {
      if (!e.is_held) this.openNote(cx);
      cx.stop_propagation();
      return;
    }
    if (k === "a" && noMod) {
      if (!e.is_held) this.openAssignment(this.tree.byKey.get(this.selectedKey), cx);
      cx.stop_propagation();
      return;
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
        const live = collectLiveSessions(this.sessionRoutes);
        const sessions = resolveTaskSessions(sel, live, this.manualLinks, this.data?.coordinator_handoffs);
        const online = sessions.find(s => s.online);
        if (online) {
          this.jumpToSession(online, cx);
          cx.stop_propagation();
          return;
        }
      }
    }
    if (this.subView === "list") {
      const live = collectLiveSessions(this.sessionRoutes);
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
        .child(h_flex().id("rb-board-host").gap(5).items_center().px(8).h(25).rounded(6).cursor_pointer()
          .bg(this.hostPicker ? t.selected : t.background).border_1().border_color(this.hostPicker ? t.accent : t.border)
          .hover(style => style.bg(t.hover)).tooltip(this.data.path || "Choose board host")
          .on_click((_event, cx) => { this.hostPicker = !this.hostPicker; cx.notify(); })
          .child(div().size(6).flex_none().rounded_full().bg(this.loading || this.mutating ? t.working :
            this.source === "unavailable" ? t.blocked : t.done))
          .child(div().text_size(11.5).text_color(t.foreground).truncate().child(`Host · ${this.boardHost?.name ?? "Local"}`))
          .child(icon("chevron-down", 11).text_color(t.muted)))
        .child(div().text_size(12).text_color(t.muted).truncate().child(
          this.mutating ? "saving…" : this.loading ? "syncing…" : this.source === "unavailable" ? this.source : this.tree.root.text))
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
          .on_click((_e, cx) => {
            if (!this.canLeaveNote(cx)) return;
            if (this.assignment) this.closeAssignment(cx);
            this.inspectorOpen = !this.inspectorOpen;
            cx.notify();
          })
          .child(icon("panel-right", 14)))
        .when(Boolean(props()?.overlay), el => el.child(
          h_flex().id("rb-close").size(26).items_center().justify_center().rounded(6).cursor_pointer().flex_none()
            .text_color(t.dim).hover(s => s.bg(t.hover).text_color(t.foreground))
            .tooltip("Close (Esc)")
            .on_click((_event, cx) => { if (this.canLeaveNote(cx)) closeOverlay(props().overlay); })
            .child(icon("x", 15))
        )));
  }

  // ---------- INLINE CREATE BAR (Task / Sub-issue / Chain) ----------
  renderCreateBar(t, cx) {
    if (!this.createOpen || this.subView !== "list") return null;
    const sel = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    const canSubtask = Boolean(sel && sel.kind === "Task" && sel.id);
    const chains = this.topics;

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
          .children(chains.map(c => {
            const idx = c.chainIdx;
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
  renderTaskFilter(t) {
    return h_flex().gap(2).p(2).rounded(6).bg(t.chrome).border_1().border_color(t.border).flex_none()
      .children(TASK_FILTERS.map(({ key, label, tip }) => {
        const active = this.taskFilter === key;
        return h_flex().id(`rb-filter-${key}`).h(21).px(8).items_center().rounded(4).cursor_pointer()
          .text_size(11).font_medium().tooltip(tip).accessibility_label(label)
          .when(active, el => el.bg(t.selected))
          .text_color(active ? t.foreground : t.muted)
          .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
          .on_click((_event, cx) => this.setTaskFilter(key, cx))
          .child(label);
      }));
  }

  renderChainChips(t) {
    const scope = (completed, label, count) => {
      const active = this.completedOnly === completed;
      return h_flex().id(completed ? "rb-topics-done" : "rb-topics-open").h(21).px(7).gap(5).items_center()
        .rounded(4).cursor_pointer().text_size(11).font_medium().text_color(active ? t.foreground : t.muted)
        .when(active, el => el.bg(t.selected))
        .hover(style => style.bg(t.hover))
        .tooltip(completed ? "Topics with all non-cancelled tasks done" : "Show all open topics")
        .on_click((_event, cx) => this.setTopicView(completed, cx))
        .when(completed, el => el.child(div().text_color(t.done).child("✓")))
        .child(label).child(div().text_size(10).text_color(t.dim).child(String(count)));
    };
    const tabs = h_flex().gap(2).p(2).items_center().rounded(6).bg(t.chrome).border_1().border_color(t.border).flex_none()
      .child(scope(false, "Open topics", this.tree.openChains.length))
      .when(this.tree.completedChains.length > 0, el => el.child(scope(true, "Completed", this.tree.completedChains.length)));
    const chip = topic => {
      const active = this.chainIdx === topic.chainIdx;
      const { blocked, started, done, nonCancelled } = topic.rollup;
      return h_flex().id(`rb-chip-${this.subView}-${topic.chainIdx}`).h(23).px(8).gap(5).items_center().rounded(999).cursor_pointer().flex_none()
        .border_1().border_color(active ? t.accent : t.border)
        .when(active, el => el.bg(t.selected))
        .text_size(11).text_color(active ? t.foreground : t.muted)
        .hover(s => s.bg(active ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_event, cx) => this.setTopicView(this.completedOnly, cx, active ? -1 : topic.chainIdx))
        .when(this.completedOnly, el => el.child(div().text_color(t.done).child("✓")))
        .when(!this.completedOnly, el => el.child(div().size(5).rounded_full().bg(blocked ? t.blocked : started ? t.working : t.dim)))
        .child(topic.text)
        .child(div().text_size(10).text_color(t.dim).child(`${done}/${nonCancelled}`));
    };
    return [tabs, ...this.topics.map(chip)];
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
        this.jumpToSession(primary, cx);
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
        .when(!this.completedOnly, row => row.child(this.renderTaskFilter(t)))
        .child(h_flex().id("rb-lin-linked").h(23).px(8).gap(5).items_center().rounded(6).cursor_pointer().flex_none()
          .border_1().border_color(this.linkedOnly ? t.accent : t.border)
          .when(this.linkedOnly, el => el.bg(t.selected))
          .text_size(11).text_color(this.linkedOnly ? t.foreground : t.muted)
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.linkedOnly = !this.linkedOnly; cx.notify(); })
          .child(icon("terminal", 11).text_color(this.linkedOnly ? t.accent : t.dim))
          .child("Linked"))
        .child(div().w(1).h(16).bg(t.border).flex_none())
        .children(this.renderChainChips(t)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(`${totalVisible} issues`));

    const sections = groups.flatMap(group => {
      const st = group.state;
      const collapsed = !searching && this.collapsedGroups.has(st.key);
      const isTerminal = st.key === "Done" || st.key === "Cancelled";

      const header = h_flex().id(`rb-grp-hdr-${st.key}`).h(32).flex_none().px(14).gap(8).items_center().justify_between()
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

        return h_flex().id(`rb-lin-row-${task.key}`).h(35).flex_none().px(14).gap(10).items_center()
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

      return [header, ...rows];
    });

    return v_flex().flex_1().min_w(0).h_full().bg(t.background)
      .child(filterBar)
      .child(v_flex().id("rb-linear-scroll").flex_1().min_h(0).overflow_y_scrollbar().mode("hover").track_scroll(this.listScroll)
        .when(sections.length === 0, el => el.child(
          div().p(28).text_size(12.5).text_color(t.dim).child(
            this.loading
              ? "Loading roadmap…"
              : !this.completedOnly && !this.topics.length && this.tree.completedChains.length
                ? "All topics complete. Select Completed to review them or add a new task."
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
        .when(task || node?.kind === "Group", row => row.child(action("sibling", "+ Sibling", "↵", cx => this.openCreate("task", cx))))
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

      const stMeta = STATE_BY_KEY[n.mark];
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
          if (this.mapEdit || !this.canLeaveNote(cx)) return;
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
            .on_click((_e, cx) => { cx.stop_propagation(); this.jumpToSession(primaryLive, cx); })
            .child(div().size(5).rounded_full().bg(liveApp.color))
            .child(div().text_size(smallFont).text_color(t.accent).child("↗"))
        ))
        .when((n.kind === "Root" || n.kind === "Chain" || n.children.length > 0) && n.rollup.nonCancelled > 0, el => el.child(
          div().flex_none().text_size(smallFont).text_color(t.dim).child(`${n.rollup.done}/${n.rollup.nonCancelled}`)
        ));

      const pill = box.hasKids && !this.query && !this.mapEdit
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
        .when(!this.completedOnly, row => row.child(this.renderTaskFilter(t)))
        .child(div().w(1).h(16).bg(t.border).flex_none())
        .children(this.renderChainChips(t)))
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
        const width = size.width / scale;
        const height = size.height / scale;
        if (this.mapSize?.width === width && this.mapSize?.height === height) return;
        this.mapSize = { width, height };
        this.revealMapNode(this.mapEdit ? this.mapEdit.renameKey || DRAFT_KEY : this.selectedKey);
        cx.notify();
      })
      .on_mouse_down("left", (e, cx) => {
        if (!this.mapEdit && !this.noteEdit && !checking()) this.handle.focus();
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

  selectableRow(id, activate, element = h_flex()) {
    const row = element.id(id);
    if (!activate) return row;
    const checkDrag = ({ position }) => {
      const press = this.inspectorPress;
      if (press?.id === id && Math.hypot(position.x - press.x, position.y - press.y) > 3) press.dragged = true;
    };
    return row.on_mouse_down("left", (event, cx) => {
      this.inspectorPress = { id, ...event.position, dragged: false };
      cx.stop_propagation();
    }).on_mouse_move(event => {
      if (event.pressed_button === "left") checkDrag(event);
    }).on_mouse_up("left", checkDrag).on_click((event, cx) => {
      const press = this.inspectorPress;
      this.inspectorPress = null;
      cx.stop_propagation();
      if (!press || (press.id === id && !press.dragged)) activate(event, cx);
    });
  }

  renderMachineChoices(colors, targets, selected, choose, numbered = false, prefix = "machine") {
    return h_flex().gap(5).flex_wrap().children(targets.map((entry, index) => {
      const active = entry.name === selected;
      const available = entry.layout === "ready";
      const all = entry.name === undefined;
      const label = all ? "All" : entry.label ?? entry.name ?? "Local";
      const key = all ? "all" : entry.name === null ? "local" : `remote-${entry.name}`;
      const pick = available && !this.mutating ? (_event, cx) => choose(entry.name, cx) : null;
      return this.selectableRow(`rb-${prefix}-${key}`, pick).h(25).px(7).gap(5).rounded(6).items_center()
        .bg(active ? colors.selected : colors.background).border_1().border_color(active ? colors.accent : colors.border)
        .when(Boolean(pick), button => button.cursor_pointer().hover(style => style.bg(colors.hover)))
        .when(numbered && index < 9, button => button.child(div().flex_none().text_size(10.5).font_semibold()
          .child(selectableText(`machine-key-${key}`, String(index + 1), available ? colors.accent : colors.dim))))
        .when(!all, button => button.child(div().size(6).flex_none().rounded_full().bg(available ? colors.done : colors.dim)))
        .child(div().truncate().text_size(11)
          .child(selectableText(`${prefix}-${key}`, available ? label : `${label} · ${entry.layout}`, available ? colors.foreground : colors.dim)));
    }));
  }

  renderSessionPicker(colors, live, linked, renderRow) {
    const targets = this.boardMachines();
    const ready = new Set(targets.filter(entry => entry.layout === "ready").map(entry => entry.name));
    const selected = this.sessionMachine;
    const query = this.sessionFilterInput.value().trim().toLowerCase();
    const linkedIds = new Set(linked.map(session => session.address || session.pane));
    const matches = live.list.filter(session => {
      if (!ready.has(session.machine) || (selected !== undefined && session.machine !== selected)) return false;
      if (linkedIds.has(session.address || session.pane)) return false;
      if (!query) return true;
      return [session.label, session.spaceName, session.projectSlug, session.machineTag, session.address,
        session.isCoord ? "coord" : "session"].join(" ").toLowerCase().includes(query);
    });
    const empty = selected !== undefined && !ready.has(selected) ? `${selected ?? "Local"} is unavailable.`
      : query ? "No matching sessions." : "No sessions available to link.";
    return v_flex().p(8).gap(6).rounded(7).bg(colors.background).border_1().border_color(colors.accent)
      .child(div().text_size(10.5).font_semibold().child(selectableText("picker-machine", "MACHINE", colors.dim)))
      .child(this.renderMachineChoices(colors, [{ name: undefined, layout: "ready" }, ...targets], selected, (name, cx) => {
        this.sessionMachine = name;
        this.sessionScroll.scroll_to_item(0);
        cx.notify();
      }))
      .child(h_flex().h(25).px(7).gap(6).items_center().rounded(5).bg(colors.chrome).border_1().border_color(colors.border)
        .child(icon("search", 12).text_color(colors.dim))
        .child(Input.new(this.sessionFilterInput).flex_1().h_full().text_size(11.5).text_color(colors.foreground)))
      .child(v_flex().id("rb-session-options").flex_none().gap(4)
        .when(matches.length > 4, list => list.h(220).pr(8))
        .overflow_y_scrollbar().mode("always")
        .track_scroll(this.sessionScroll)
        .when(!matches.length, list => list.child(div().p(8).text_size(11)
          .child(selectableText("picker-empty", empty, colors.dim))))
        .children(matches.map(renderRow)));
  }

  // ---------- HERDR SESSIONS PANEL INSIDE INSPECTOR (manual links + picker, no auto-suggestions) ----------
  renderSessionsSection(t, node, live, showAssign) {
    const handoffs = this.data?.coordinator_handoffs ?? [];
    const linked = resolveTaskSessions(node, live, this.manualLinks, handoffs);
    const last = showAssign && handoffs.find(link => link.node_id === node.id);

    const renderLinkedCard = (s, idx) => {
      const st = s.online ? statusAppearance(s.status, t) : { label: "offline", color: t.dim };
      const uid = s.session || s.address || s.pane || String(idx);
      return this.selectableRow(`rb-linked-${uid}`, (_event, cx) => {
          if (s.online) this.jumpToSession(s, cx);
        })
        .p(8).gap(8).items_center().justify_between().rounded(6)
        .bg(t.background).border_1().border_color(t.border)
        .when(s.online, el => el.cursor_pointer().hover(h => h.bg(t.hover)))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(h_flex().gap(5).items_center()
            .child(div().size(6).rounded_full().bg(st.color).flex_none())
            .when(s.isCoord, el => el.child(
              div().px(4).py(1).rounded(3).bg(t.selected).text_size(9.5).font_semibold()
                .child(selectableText(`linked-role-${uid}`, "coord", t.accent))
            ))
            .child(div().flex_1().min_w(0).text_size(12).font_medium()
              .child(selectableText(`linked-name-${uid}`, s.label, s.online ? t.foreground : t.dim))))
          .child(h_flex().gap(6).items_center().text_size(10.5)
            .child(div().flex_none().child(selectableText(`linked-status-${uid}`, st.label, st.color)))
            .child(div().flex_1().min_w(0).child(selectableText(`linked-space-${uid}`,
              [s.machine ?? this.boardHost?.name ?? "Local", s.spaceName].filter(Boolean).join(" · "), t.dim)))))
        .child(h_flex().gap(4).items_center().flex_none()
          .when(s.online, el => el.child(
            this.selectableRow(`rb-jump-insp-${uid}`, (_event, cx) => this.jumpToSession(s, cx))
              .h(22).px(7).gap(3).items_center().rounded(5).bg(t.selected).text_size(10.5).font_medium()
              .hover(h => h.bg(t.hover))
              .child(selectableText(`jump-${uid}`, "Open ↗", t.accent))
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
      return h_flex().id(`rb-pick-all-${uid}`).flex_none().px(8).py(6).gap(6).items_center().justify_between().rounded(5)
        .bg(t.background).border_1().border_color(t.border)
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().gap(5).items_center()
            .child(div().size(5).rounded_full().bg(st.color).flex_none())
            .when(s.isCoord, el => el.child(
              div().px(4).rounded(3).bg(t.chrome).text_size(9.5).font_semibold()
                .child(selectableText(`picker-role-${uid}`, "coord", t.accent))
            ))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground)
              .child(selectableText(`picker-name-${uid}`, s.label))))
          .child(div().text_size(10)
            .child(selectableText(`picker-space-${uid}`, [st.label, s.machine ?? this.boardHost?.name ?? "Local", s.spaceName].filter(Boolean).join(" · "), t.dim))))
        .child(h_flex().gap(4).items_center().flex_none()
          .child(this.selectableRow(`rb-pick-link-all-${uid}`, (_event, cx) => this.linkSessionToNode(node, s, cx))
            .h(21).px(7).items_center().rounded(4).cursor_pointer().bg(t.selected).text_size(10.5).font_medium()
            .hover(h => h.bg(t.hover))
            .child(selectableText(`link-${uid}`, "Link", t.accent)))
          .child(h_flex().id(`rb-pick-go-all-${uid}`).h(21).px(5).items_center().rounded(4).cursor_pointer()
            .bg(t.chrome).border_1().border_color(t.border).text_size(10.5).text_color(t.muted)
            .hover(h => h.bg(t.hover).text_color(t.foreground))
            .tooltip("Jump to tab")
            .on_click((_event, cx) => this.jumpToSession(s, cx))
            .child("↗")));
    };

    return v_flex().gap(6)
      .child(h_flex().items_center().gap(5)
        .child(h_flex().gap(5).items_center().flex_1().min_w(0)
          .child(icon("terminal", 12).text_color(t.dim))
          .child(div().flex_1().min_w(0).text_size(10.5).font_semibold()
            .child(selectableText("sessions-heading", `HERDR SESSIONS (${linked.length})`, t.dim))))
        .when(showAssign, row => row.child(
          this.selectableRow("rb-act-assign", (_event, cx) => this.openAssignment(node, cx))
            .h(22).px(7).gap(5).items_center().rounded(5).flex_none()
            .cursor_pointer().bg(t.selected).border_1().border_color(t.accent)
            .text_size(10.5).font_semibold().hover(style => style.bg(t.hover))
            .tooltip("Send this issue to a new project coordinator (A)")
            .child(selectableText("assign", "Assign", t.accent)).child(div().text_size(10).child(selectableText("assign-key", "A", t.dim)))
        ))
        .child(this.selectableRow("rb-open-picker", (_event, cx) => this.toggleSessionPicker(cx))
          .h(22).px(7).items_center().rounded(5).flex_none().cursor_pointer()
          .bg(this.sessionPickerOpen ? t.selected : t.background).border_1().border_color(this.sessionPickerOpen ? t.accent : t.border)
          .text_size(10.5).font_medium().hover(h => h.bg(t.hover))
          .child(selectableText("open-picker", this.sessionPickerOpen ? "Done" : "+ Link session", this.sessionPickerOpen ? t.accent : t.muted))))
      .when(this.sessionPickerOpen, section => section.child(this.renderSessionPicker(t, live, linked, renderPickerRow)))
      .when(Boolean(last), section => section.child(
        div().text_size(11).child(selectableText("last-sent", `Last sent to ${assignmentLabel(last, this.boardHost)}`, t.muted))
      ))
      .when(linked.length > 0, el => el.child(
        v_flex().gap(5).children(linked.map(renderLinkedCard))
      ))
      .when(linked.length === 0 && !this.sessionPickerOpen, el => el.child(
        div().px(9).py(7).rounded(6).bg(t.background).border_1().border_color(t.border)
          .text_size(11).child(selectableText("no-session", "Not linked to a running session yet.", t.dim))
      ));
  }

  renderTopicStatus(topic, t) {
    const { done, nonCancelled, cancelled } = topic.rollup;
    const complete = topic.mark === "Done";
    const remaining = nonCancelled - done;
    const next = this.tree.allTasks.find(task => task.chainIdx === topic.chainIdx && ACTIVE_MARKS.has(task.mark));
    const hint = complete
      ? "Add a task or reopen one to return this topic to Open topics."
      : remaining ? "This topic moves to Completed when all remaining tasks are done."
        : "Complete at least one task to finish this topic.";
    return v_flex().p(10).gap(7).rounded(7).bg(t.background)
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(11.5).font_medium()
          .child(selectableText("topic-state", complete ? "✓ Topic completed" : `${remaining} remaining`, complete ? t.done : t.foreground)))
        .child(div().text_size(11)
          .child(selectableText("topic-count", `${done}/${nonCancelled} done${cancelled ? ` · ${cancelled} cancelled` : ""}`, t.dim))))
      .child(div().text_size(11.5).line_height("17px").child(selectableText("topic-hint", hint, t.muted)))
      .when(Boolean(next) && !this.mapEdit, el => el.child(
        this.selectableRow("rb-topic-next", (_event, cx) => {
          this.searchInput.set_value("");
          this.linkedOnly = false;
          this.collapsedGroups.delete(next.mark);
          this.selectKey(next.key, cx);
        }).min_h(24).items_center().cursor_pointer().text_size(11.5)
          .child(div().flex_1().min_w(0).child(selectableText(`next-${next.key}`, `Next task → ${next.text}`, t.accent)))));
  }

  // ---------- RIGHT INSPECTOR (shared across List & Map) ----------
  renderAttachments(colors, node) {
    if (this.data.attachments?.[node.id] === null) {
      return div().text_size(11.5).child(selectableText("files-error",
        "Cannot read attachments. Refresh and check the files before sending.", colors.blocked));
    }
    const files = this.data.attachments?.[node.id] ?? [];
    const busy = this.attachmentBusy === node.id;
    const enabled = !this.mutating && !this.loading && !this.attachmentBusy && this.source === "live snapshot";
    const attach = enabled && !this.boardHost ? (_event, cx) => this.updateAttachments(node, cx) : null;
    const heading = files.length ? `FILES (${files.length})` : "FILES";
    let imageNumber = 0;
    return v_flex().id("rb-attachments").flex_none().gap(5)
      .when(Boolean(attach), panel => panel.on_drop((event, cx) => this.updateAttachments(node, cx, { paths: event.paths })))
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(10.5).font_semibold().child(selectableText("files-heading", heading, colors.dim)))
        .child(this.selectableRow("rb-attach-files", attach).h(23).px(7).gap(4).rounded(5).items_center()
          .when(Boolean(attach), button => button.cursor_pointer().hover(style => style.bg(colors.selected)))
          .when(!this.boardHost, button => button.child(icon("plus", 11).text_color(enabled ? colors.accent : colors.dim)))
          .child(div().text_size(11.5).child(selectableText("attach", busy ? "Updating…" : this.boardHost ? "Add on host" : "Attach files",
            attach ? colors.accent : colors.dim)))))
      .when(!files.length && !this.boardHost, panel => panel.child(
        this.selectableRow("rb-attach-empty", attach).px(9).py(7).gap(6).items_center()
          .bg(colors.background).border_1().border_color(colors.border).rounded(6)
          .when(enabled, row => row.cursor_pointer().hover(style => style.border_color(colors.accent)))
          .child(icon("files", 13).text_color(colors.dim))
          .child(div().flex_1().min_w(0).text_size(11).child(selectableText("files-empty",
            "Drop files here to include them with this issue.", colors.muted)))))
      .children(files.map(file => h_flex().gap(6).px(8).py(6).rounded(6).items_center()
        .bg(colors.background).border_1().border_color(colors.border)
        .child(icon("file-text", 13).text_color(colors.dim))
        .when(file.image, row => row.child(div().flex_none().text_size(11)
          .child(selectableText(`image-${file.key}`, `[Image #${++imageNumber}]`, colors.accent))))
        .child(div().flex_1().min_w(0).text_size(11.5).child(selectableText(`file-${file.key}`, file.name, colors.foreground)))
        .child(div().flex_none().text_size(10.5).child(selectableText(`size-${file.key}`, fileSize(file.size), colors.dim)))
        .child(h_flex().id(`rb-detach-${file.key}`).size(20).flex_none().items_center().justify_center().rounded(4)
          .tooltip("Remove from issue. Original and previously sent copies are kept.")
          .when(enabled, button => button.cursor_pointer().hover(style => style.bg(colors.hover))
            .on_click((_event, cx) => this.updateAttachments(node, cx, { remove: file.key })))
          .child(icon("x", 12).text_color(colors.muted)))));
  }

  renderAssignment(t, node, draft) {
    const targets = this.boardMachines();
    const fileCount = this.data.attachments?.[node.id]?.length || 0;
    const ready = targets.some(entry => entry.name === draft.machine && entry.layout === "ready");
    const enabled = this.canAssign(draft);
    const label = text => div().text_size(10.5).font_semibold().child(selectableText(`assign-${text}`, text, t.dim));
    const action = (id, text, click) => this.selectableRow(id, (_event, cx) => click(cx))
      .h(24).px(7).rounded(5).items_center().cursor_pointer().text_size(11).hover(s => s.bg(t.hover))
      .child(selectableText(id, text, t.muted));
    const message = !ready ? `${draft.machine ?? this.boardHost?.name ?? "Local"} is unavailable.`
      : draft.error || (draft.loading ? "Loading projects…" : !draft.projects.length ? "No active projects on this machine." : "");
    return v_flex().w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
      .p(14).gap(12).overflow_y_scrollbar().mode("hover")
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(12).font_semibold()
          .child(selectableText("assign-id", `Assign issue  ^${node.id}`, t.accent)))
        .child(action("rb-assign-close", this.mutating ? "Hide" : "Cancel  Esc", cx => this.closeAssignment(cx))))
      .child(div().text_size(14).font_semibold().line_height("20px").text_color(t.foreground)
        .child(selectableText(`assign-title-${node.key}`, node.text)))
      .child(v_flex().gap(6).child(label("MACHINE   ← →"))
        .child(this.renderMachineChoices(t, targets, draft.machine, (name, cx) => this.loadProjects(node.id, name, cx), true)))
      .child(v_flex().gap(5)
        .child(h_flex().items_center().justify_between().child(label("PROJECT   ↑ ↓"))
          .when(!draft.loading && !this.mutating && ready, el => el.child(
            action("rb-project-refresh", draft.error ? "Retry" : "Refresh", cx => this.loadProjects(node.id, draft.machine, cx)))))
        .when(Boolean(message), el => el.child(div().p(8).text_size(11.5)
          .child(selectableText("assign-message", message, draft.error || !ready ? t.blocked : t.dim))))
        .when(!message, el => el.child(v_flex().max_h(230).gap(4).overflow_y_scrollbar().mode("hover").track_scroll(this.projectScroll)
          .children(draft.projects.map(item => {
            const active = draft.project === item.slug;
            const summary = (item.summary || "").replace(/^active(?:\t|$)/, "").trim();
            const pick = this.mutating ? null : (_event, cx) => { draft.project = item.slug; cx.notify(); };
            return this.selectableRow(`rb-project-${item.slug}`, pick).flex_none().p(8).gap(8).items_center().rounded(6)
              .border_1().border_color(active ? t.accent : t.border).bg(active ? t.selected : t.background)
              .when(!this.mutating, row => row.cursor_pointer().hover(s => s.bg(t.hover)))
              .child(div().text_size(12).text_color(active ? t.accent : t.dim).child(active ? "●" : "○"))
              .child(v_flex().flex_1().min_w(0).gap(3)
                .child(div().text_size(12).font_medium().text_color(t.foreground)
                  .child(selectableText(`project-${item.slug}`, item.slug)))
                .when(Boolean(summary), col => col.child(div().text_size(10.5)
                  .child(selectableText(`summary-${item.slug}`, summary, t.dim)))));
          })))))
      .child(this.renderAttachments(t, node))
      .when(!this.mutating, el => el.child(h_flex().h(31).px(8).rounded(6).items_center()
        .bg(t.background).border_1().border_color(this.focusedInput === "assignmentNote" ? t.accent : t.border)
        .child(Input.new(this.assignmentNote).flex_1().h_full().text_size(11.5).text_color(t.foreground))))
      .child(v_flex().gap(7)
        .child(div().text_size(11).child(selectableText("assign-target", draft.project
          ? `New coordinator in ${assignmentLabel(draft, this.boardHost)}${fileCount ? " · Files → uploads/roadboard/" : ""}`
          : "Choose a project to start a new coordinator tab.", t.muted)))
        .child(this.selectableRow("rb-assign-send", enabled ? (_event, cx) => this.sendAssignment(draft, cx) : null)
          .h(30).rounded(6).items_center().justify_center()
          .bg(enabled ? t.selected : t.background).border_1().border_color(enabled ? t.accent : t.border)
          .text_size(12).font_semibold().when(enabled, el => el.cursor_pointer().hover(s => s.bg(t.hover)))
          .child(selectableText("assign-send", this.mutating ? "Sending…" : fileCount
            ? `Send issue + ${fileCount} file${fileCount === 1 ? "" : "s"}   ⌘↵` : "Send issue   ⌘↵", enabled ? t.accent : t.dim))));
  }

  renderNoteEditor(colors, draft) {
    const { node } = draft.note;
    const body = draft.editor.value();
    const dirty = body !== draft.initial;
    const imageOnly = !dirty && draft.pasted;
    const canSave = !this.mutating && (imageOnly || (dirty && Boolean(draft.note.body || body.trim())));
    const action = (key, label, color, enabled, click) =>
      this.selectableRow(`rb-note-${key}`, enabled ? (_event, cx) => click(cx) : null)
        .h(24).px(6).items_center().rounded(5).flex_none()
        .bg(key === "save" ? colors.selected : colors.background).border_1()
        .border_color(key === "save" && enabled ? colors.accent : colors.border)
        .text_size(11).font_medium().when(enabled, row => row.cursor_pointer().hover(style => style.bg(colors.hover)))
        .child(selectableText(`note-${key}`, label, enabled ? color : colors.dim));
    const hint = node.kind === "Task" ? "Only ## Description is sent. ⌘V saves images to Files immediately."
      : node.id ? "Markdown · Enter for a new line" : "Saving adds an ID to this group and keeps its tasks.";
    return v_flex().gap(6).flex_none()
      .child(h_flex().items_center().gap(4)
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_semibold()
          .child(selectableText("note-heading", dirty ? "DETAILS NOTE  •" : "DETAILS NOTE", colors.accent)))
        .child(action("preview", draft.preview ? "Edit" : "Preview", colors.foreground, !this.mutating, cx => {
          draft.preview = !draft.preview;
          draft.discard = false;
          draft.blocked = false;
          cx.notify();
          if (draft.preview) this.handle.focus();
          else draft.editor.focus();
        }))
        .child(action("cancel", draft.discard ? "Discard" : "Cancel",
          draft.discard ? colors.blocked : colors.muted, !this.mutating, cx => this.closeNote(cx)))
        .child(action("save", this.mutating ? "Saving…" : imageOnly ? "Done  ⌘S" : "Save  ⌘S", colors.accent, canSave, cx => this.saveNote(cx))))
      .child(v_flex().h(draft.height).flex_none().min_w(0).bg(colors.background).rounded(7).border_1()
        .border_color(colors.accent).p(8).overflow_hidden()
        .child(draft.preview || this.mutating
          ? div().id("rb-note-preview-body").flex_1().min_h(0).overflow_y_scrollbar()
            .text_size(12).line_height("18px").text_color(colors.foreground)
            .child(TextView.markdown("rb-note-markdown", body || "_Empty note_").raw_html(false).selectable(true))
          : Editor.new(draft.editor).flex_1().min_h(0).text_color(colors.foreground)))
      .child(div().flex_none().text_size(11).line_height("16px")
        .child(selectableText("note-hint", draft.discard ? "Press Esc again to discard your changes, or keep editing."
          : draft.error ? `${draft.error}  Copy your draft before reloading.`
          : draft.blocked ? "Save or cancel this note before leaving." : hint,
          draft.error || draft.discard || draft.blocked ? colors.blocked : colors.muted)));
  }

  renderNote(colors, node) {
    const note = this.note;
    if (!note || note.node !== node) return null;
    if (this.noteEdit?.note === note) return this.renderNoteEditor(colors, this.noteEdit);
    const empty = !note.body.trim();
    const label = note.error ? "Retry" : empty ? "Add note  O" : "Edit  O";
    const loading = note.loading || this.loading || this.mutating;
    const edit = loading ? null : (_event, cx) => this.openNote(cx);
    const editBody = loading ? null : (event, cx) => {
      if (empty || event.click_count === 2) this.openNote(cx);
    };
    return v_flex().gap(6).flex_none()
      .child(h_flex().items_center().justify_between()
        .child(div().text_size(10.5).font_semibold().child(selectableText("note-heading", "DETAILS NOTE", colors.dim)))
        .child(this.selectableRow("rb-note-open", edit).h(24).px(8).items_center().rounded(5).font_medium().text_size(11.5)
          .when(!loading, button => button.cursor_pointer().hover(style => style.bg(colors.selected)))
          .child(selectableText("note-open", note.loading ? "Loading…" : label, loading ? colors.dim : colors.accent))))
      .child(this.selectableRow("rb-note-body", editBody, v_flex()).min_w(0).p(10).rounded(7).bg(colors.background)
        .border_1().border_color(colors.border).text_size(12).line_height("18px")
        .when(!loading && empty, panel => panel.cursor_pointer().hover(style => style.border_color(colors.accent)))
        .when(!loading && !empty, panel => panel.tooltip("Double-click to edit (O)"))
        .child(note.error || note.loading || empty
          ? selectableText("note-empty", note.error || (note.loading ? "Reading note…" : "Write a Markdown note…"),
            note.error ? colors.blocked : colors.dim)
          : TextView.markdown(`rb-detail-${node.id}`, note.body).raw_html(false).selectable(true)));
  }

  renderInspector(t, live, cx) {
    if (!this.inspectorOpen) return null;
    const node = this.selectedKey ? this.tree.byKey.get(this.selectedKey) : null;
    if (!node) {
      return v_flex().w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
        .p(20).items_center().justify_center()
        .child(div().text_size(12).child(selectableText("empty", "Select any issue to inspect details", t.dim)));
    }

    const isTask = node.kind === "Task";
    const isEditableTask = isTask && Boolean(node.id);
    if (isEditableTask && this.assignment?.id === node.id) return this.renderAssignment(t, node, this.assignment);
    const isRenaming = this.subView === "list" && this.renamingKey === node.key;
    const showTaskActions = isEditableTask && !isRenaming && !this.mapEdit;
    const isConfirmDelete = this.deleteConfirmKey === node.key;
    const descCount = countAllDescendants(node);
    const stMeta = STATE_BY_KEY[node.mark];
    const children = node.kind === "Root" ? this.visibleTopics() : node.children.filter(child => showsBranch(child, this.taskFilter));
    const crumbs = ancestorsOf(this.tree, node).reverse().map(a => a.text).join(" › ");
    const parentTask = node.parentTaskKey ? this.tree.byKey.get(node.parentTaskKey) : null;

    const stateButton = s => {
      const active = node.mark === s.key;
      return this.selectableRow(`rb-set-${s.key}`, (_event, cx) => this.setMark(node, s.key, cx))
        .h(24).px(7).gap(4).items_center().rounded(5).cursor_pointer()
        .border_1().border_color(active ? s.color(t) : t.border)
        .when(active, el => el.bg(t.selected))
        .text_size(11).hover(h => h.bg(active ? t.selected : t.hover))
        .child(div().text_color(s.color(t)).child(s.glyph))
        .child(selectableText(`set-${s.key}`, s.label, active ? t.foreground : t.muted));
    };

    const details = v_flex().gap(12).flex_none()
      // Header + Locate in Map button + Title (or Inline Rename Input)
      .child(v_flex().gap(6)
        .child(h_flex().items_center().justify_between().gap(8)
          .child(div().flex_1().min_w(0).text_size(10.5)
            .child(selectableText(`crumbs-${node.key}`, crumbs || "Roadmap", t.dim)))
          .when(this.subView === "list", el => el.child(
            this.selectableRow("rb-locate-map", (_event, cx) => this.locateInMap(node.key, cx))
              .h(22).px(7).gap(4).items_center().rounded(5).cursor_pointer().flex_none()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(10.5).hover(s => s.bg(t.hover))
              .child(icon("git-branch", 11).text_color(t.accent))
              .child(selectableText("locate", "Locate in Map", t.muted))
          )))
        .child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
            .text_size(10.5).child(selectableText("kind", node.kind === "Chain" ? "Topic" : node.kind, t.muted)))
          .when(Boolean(node.id), el => el.child(
            div().px(6).py(1).rounded(4).bg(t.background).border_1().border_color(t.border)
              .text_size(11).font_semibold().child(selectableText("node-id", `^${node.id}`, t.accent))
          ))
          .when(Boolean(stMeta), el => el.child(
            h_flex().gap(4).items_center().px(6).py(1).rounded(4).bg(t.background)
              .text_size(11).text_color(stMeta.color(t)).child(stMeta.glyph).child(selectableText("state", stMeta.label, stMeta.color(t)))
          )))
        .when(!isRenaming, el => el.child(
          div().text_size(14).font_semibold().line_height("20px").text_color(t.foreground)
            .child(selectableText(`title-${node.key}`, node.text))
        ))
        .when(node.kind === "Chain", el => el.child(this.renderTopicStatus(node, t)))
        .when(isRenaming, el => el.child(
          v_flex().gap(6)
            .child(h_flex().h(30).px(8).items_center().rounded(6).bg(t.background).border_1().border_color(t.accent)
              .child(Input.new(this.renameInput).flex_1().h_full().text_size(12.5).text_color(t.foreground)))
            .child(h_flex().gap(6).items_center()
              .child(this.selectableRow("rb-rename-save", (_event, cx) => this.submitRename(cx))
                .h(24).px(10).items_center().rounded(5).cursor_pointer()
                .bg(t.selected).border_1().border_color(t.accent).text_size(11).font_medium().hover(s => s.bg(t.hover))
                .child(selectableText("rename-save", this.mutating ? "Saving…" : "Save", t.accent)))
              .child(this.selectableRow("rb-rename-cancel", (_event, cx) => this.cancelRename(cx))
                .h(24).px(8).items_center().rounded(5).cursor_pointer()
                .bg(t.background).border_1().border_color(t.border).text_size(11).hover(s => s.bg(t.hover))
                .child(selectableText("rename-cancel", "Cancel", t.muted))))
        ))
        .when(showTaskActions, el => el.child(
          h_flex().gap(6).items_center().pt(2)
            .child(this.selectableRow("rb-act-subtask", (_event, cx) => this.openCreate("subtask", cx))
              .h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(11).hover(s => s.bg(t.hover))
              .tooltip("Add child sub-issue (Shift+N)")
              .child(icon("plus", 11).text_color(t.accent))
              .child(selectableText("subtask", "Sub-issue", t.muted)))
            .child(this.selectableRow("rb-act-rename", (_event, cx) => this.startRename(node, cx))
              .h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(t.background).border_1().border_color(t.border)
              .text_size(11).hover(s => s.bg(t.hover))
              .tooltip("Rename task (e)")
              .child(icon("square-pen", 11).text_color(t.dim))
              .child(selectableText("rename", "Rename", t.muted)))
            .child(this.selectableRow("rb-act-delete", (_event, cx) => this.requestDelete(node, cx))
              .h(24).px(8).gap(4).items_center().rounded(5).cursor_pointer()
              .bg(isConfirmDelete ? t.selected : t.background).border_1()
              .border_color(isConfirmDelete ? t.blocked : t.border)
              .text_size(11).hover(s => s.bg(t.hover))
              .tooltip("Cancel or permanently delete task (d)")
              .child(icon("archive", 11).text_color(isConfirmDelete ? t.blocked : t.dim))
              .child(selectableText("delete", "Delete", isConfirmDelete ? t.blocked : t.muted)))
        ))
        // Inline Delete confirmation card (soft cancel vs permanent hard delete)
        .when(isConfirmDelete, el => el.child(
          v_flex().p(10).gap(8).rounded(7).bg(t.background).border_1().border_color(t.blocked)
            .child(div().text_size(11.5).font_semibold().text_color(t.foreground)
              .child(selectableText("delete-title", `Delete ^${node.id}?`)))
            .when(descCount > 0, d => d.child(
              div().text_size(11)
                .child(selectableText("delete-warning",
                  `Hard delete will also permanently remove ${descCount} nested sub-issue${descCount === 1 ? "" : "s"}.`, t.blocked))
            ))
            .child(h_flex().gap(6).items_center().flex_wrap()
              .when(node.mark !== "Cancelled", d => d.child(
                this.selectableRow("rb-del-soft", (_event, cx) => this.performDelete(node, false, cx))
                  .h(25).px(9).items_center().rounded(5).cursor_pointer()
                  .bg(t.chrome).border_1().border_color(t.border)
                  .text_size(11).font_medium().hover(s => s.bg(t.hover))
                  .child(selectableText("del-soft", "Mark Cancelled [-]", t.foreground))
              ))
              .child(this.selectableRow("rb-del-hard", (_event, cx) => this.performDelete(node, true, cx))
                .h(25).px(9).items_center().rounded(5).cursor_pointer()
                .bg(t.chrome).border_1().border_color(t.blocked)
                .text_size(11).font_semibold().hover(s => s.bg(t.selected))
                .child(selectableText("del-hard", this.mutating ? "Deleting…" : "Delete permanently", t.blocked)))
              .child(this.selectableRow("rb-del-cancel", (_event, cx) => { this.deleteConfirmKey = null; cx.notify(); })
                .h(25).px(8).items_center().rounded(5).cursor_pointer().text_size(11).hover(s => s.bg(t.hover))
                .child(selectableText("del-cancel", "Cancel", t.muted))))
        )))
      // Live Herdr sessions linkage & 1-click tab jump
      .child(this.renderSessionsSection(t, node, live, showTaskActions))
      // Parent task jump link (when sub-issue)
      .when(Boolean(parentTask), el => el.child(
        v_flex().gap(4)
          .child(div().text_size(10.5).font_semibold().child(selectableText("parent-heading", "PARENT ISSUE", t.dim)))
          .child(this.selectableRow("rb-insp-parent", (_event, cx) => this.selectKey(parentTask.key, cx))
            .min_h(26).px(8).py(4).gap(6).items_center().rounded(5)
            .bg(t.background).border_1().border_color(t.border).cursor_pointer().hover(s => s.bg(t.hover))
            .child(div().text_size(11).text_color((STATE_BY_KEY[parentTask.mark] || STATE_BY_KEY.Open).color(t))
              .child((STATE_BY_KEY[parentTask.mark] || STATE_BY_KEY.Open).glyph))
            .when(Boolean(parentTask.id), d => d.child(div().text_size(10.5)
              .child(selectableText("parent-id", parentTask.id, t.dim))))
            .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground)
              .child(selectableText(`parent-${parentTask.key}`, parentTask.text))))
      ))
      // Status switcher (real persistence via `roadboard set`)
      .when(isTask, el => el.child(
        v_flex().gap(6)
          .child(h_flex().items_center().justify_between()
            .child(div().text_size(10.5).font_semibold().child(selectableText("status-heading", "STATUS", t.dim)))
            .when(this.subView === "list", el => el.child(div().text_size(10)
              .child(selectableText("status-keys", "keys 0–6", t.dim)))))
          .child(h_flex().gap(5).flex_wrap().children(STATES.map(stateButton)))
      ));
    return v_flex().id("rb-inspector").w(370).flex_none().h_full().bg(t.chrome).border_l(1).border_color(t.border)
      .p(14).gap(12).overflow_y_scrollbar().mode("hover").track_scroll(this.inspectorScroll)
      .child(details)
      .when(showTaskActions, el => el.child(this.renderAttachments(t, node)))
      .when(this.note?.node === node, el => el.child(this.renderNote(t, node)))
      // Direct sub-issues (with + button when task is editable)
      .when(children.length > 0, el => el.child(
        v_flex().gap(5).flex_none()
          .child(h_flex().justify_between().items_center()
            .child(div().text_size(10.5).font_semibold()
              .child(selectableText("children-heading", `${node.kind === "Root" ? "TOPICS" : "SUB-ISSUES"} (${children.length})`, t.dim)))
            .when(isTask && node.rollup.nonCancelled > 0, h => h.child(
              div().text_size(10.5)
                .child(selectableText("children-count", `${node.rollup.done}/${node.rollup.nonCancelled} done`, t.dim))
            )))
          .children(children.slice(0, 12).map(ch => {
            const cm = STATE_BY_KEY[ch.mark];
            return this.selectableRow(`rb-insp-ch-${ch.key}`, (_event, cx) => this.selectKey(ch.key, cx))
              .min_h(25).px(7).py(4).gap(6).items_center().rounded(5)
              .bg(t.background).cursor_pointer().hover(s => s.bg(t.hover))
              .child(div().text_size(11).text_color(cm ? cm.color(t) : t.dim).child(cm ? cm.glyph : "▪"))
              .when(Boolean(ch.id), d => d.child(div().text_size(10.5)
                .child(selectableText(`child-id-${ch.key}`, ch.id, t.dim))))
              .child(div().flex_1().min_w(0).text_size(11.5).text_color(t.foreground)
                .child(selectableText(`child-${ch.key}`, ch.text)));
          }))
      ));
  }

  render(cx) {
    const t = theme();
    const live = collectLiveSessions(this.sessionRoutes);
    const inspector = this.renderInspector(t, live, cx);
    const createBar = this.renderCreateBar(t, cx);
    const noticeBar = this.renderNoticeBar(t, cx);
    const isOverlay = Boolean(props()?.overlay);

    return v_flex().id("roadboard-root").size_full().track_focus(this.handle)
      .bg(t.background).text_color(t.foreground).overflow_hidden()
      .when(isOverlay, el => el.rounded(10).border_1().border_color(t.border))
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(this.renderTopbar(t, live, cx))
      .when(this.hostPicker, panel => panel.child(h_flex().flex_none().px(14).py(8).gap(10).items_center()
        .bg(t.chrome).border_b(1).border_color(t.border)
        .child(div().text_size(11).text_color(t.muted).child("Board host"))
        .child(this.renderMachineChoices(t, machines(), this.boardHost?.name ?? null,
          (name, next) => this.selectBoardHost(name, next), false, "host"))))
      .when(Boolean(createBar), el => el.child(createBar))
      .when(Boolean(noticeBar), el => el.child(noticeBar))
      .child(h_flex().flex_1().min_h(0).size_full()
        .child(this.subView === "list" ? this.renderLinearMode(t, live, cx) : this.renderMapMode(t, live, cx))
        .when(Boolean(inspector), el => el.child(inspector)))
      .child(h_flex().h(25).flex_none().px(14).items_center().justify_between()
        .bg(t.chrome).border_t(1).border_color(t.border).text_size(10.5).text_color(t.dim)
        .child(div().min_w(0).truncate().child(this.data?.path || ""))
        .child(div().flex_none().child(this.noteEdit ? "⌘ S save note · Esc cancel"
          : this.assignment ? (this.focusedInput === "assignmentNote"
            ? "Tab back to choices · Esc cancel · ⌘ Enter send issue"
            : "1–9 / ← → machine · ↑ ↓ project · Tab note · Esc cancel · ⌘ Enter send issue") : this.subView === "map"
          ? "Arrows navigate · Space fold · Double-click rename · o note · a assign · d delete · g jump · ⌘ scroll zoom · m List"
          : "n new · e rename · o note · a assign · d delete · 0-6 status · Enter/g jump tab · m List/Map · i inspector · r refresh")));
  }
}
