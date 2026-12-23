// Live Herdr 2 session discovery, linkage persistence, smart suggestions, and tab jumping.
// Mirrors `my-sheet-side/agents.js` classification so linked sessions match the sidebar 1:1.

import { agents, closeOverlay, panes, props, run, spaces, terminals } from "herdr";

const STORAGE_KEY = "roadboard.sessionLinks.v1";

const cleanTitle = s =>
  (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

function projectFromTerm(term, spaceName) {
  const labels = term?.labels ?? {};
  const explicit = labels.project || labels.hp_project || "";
  if (explicit) return explicit;
  const cwd = term?.cwd || "";
  const m = cwd.match(/(?:^|\/)\.herdr-projects\/([^/]+)/);
  if (m) return m[1];
  return (spaceName || "").toLowerCase().replace(/\s+/g, "-");
}

function isCoordinator(term) {
  const labels = term?.labels ?? {};
  return labels.hp_role === "coordinator" || /^hpc-/.test(term?.name || "");
}

function bestLabelForAgent(a, tabsById, leadByTab, tabAgentCounts) {
  const tab = tabsById.get(a.tab);
  const many = (tabAgentCounts.get(a.tab) ?? 0) > 1;
  const lead = many ? a : leadByTab.get(a.tab);
  const program = lead?.program?.name;
  const live = cleanTitle(lead?.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test((lead?.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling =
    live &&
    live !== (lead?.terminal ?? lead?.address) &&
    live !== program &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== lead?.program?.key;
  if (tab) {
    return (tab.name === program || !tab.named || many) && telling ? live : tab.name;
  }
  return a.title || a.program?.name || a.address;
}

/**
 * Collects every live Herdr 2 session (both sidebar agents/coordinators and normal terminal tabs).
 * Calls live reactive `agents()`, `terminals()`, `panes()`, `spaces()` so the view updates
 * automatically whenever any session changes status, renames, opens, or closes.
 */
export function collectLiveSessions(routes) {
  const allAgents = agents();
  const allTerms = terminals();
  const allPanes = panes();
  const allSpaces = spaces();

  const termsByAddr = new Map(allTerms.map(t => [t.address, t]));
  const tabsById = new Map();
  const spaceByTab = new Map();
  for (const s of allSpaces) {
    for (const tab of s.tabs ?? []) {
      tabsById.set(tab.id, tab);
      spaceByTab.set(tab.id, s);
    }
  }

  const leadByTab = new Map();
  for (const p of allPanes) {
    if (!p.terminal) continue;
    const prev = leadByTab.get(p.tab);
    if (!prev || (!prev.program?.agent && (p.program?.agent || (!prev.focused && p.focused)))) {
      leadByTab.set(p.tab, p);
    }
  }
  const tabAgentCounts = new Map();
  for (const a of allAgents) {
    tabAgentCounts.set(a.tab, (tabAgentCounts.get(a.tab) ?? 0) + 1);
  }

  const list = [];
  const seenAddr = new Set();
  const seenPane = new Set();

  // 1. All sidebar agents (coords + normal agent sessions)
  for (const a of allAgents) {
    const term = termsByAddr.get(a.address);
    const labels = term?.labels ?? {};
    const machine = a.address.includes("/") ? a.address.split("/")[0] : (spaceByTab.get(a.tab)?.machine || null);
    const coord = isCoordinator(term);
    const label = bestLabelForAgent(a, tabsById, leadByTab, tabAgentCounts);
    const entry = {
      address: a.address,
      session: term?.created_ms ? `hc:${a.address}:${term.created_ms}` : null,
      pane: a.pane || null,
      tab: a.tab || null,
      label,
      spaceName: a.space_name || "",
      machine,
      machineTag: machine ?? "local",
      projectSlug: projectFromTerm(term, a.space_name),
      kind: coord ? "coord" : "session",
      isCoord: coord,
      status: a.status || "idle",
      programName: a.program?.name || a.app || null,
      roadboardNodeId: labels.roadboard_node_id || null,
      online: true,
    };
    list.push(entry);
    seenAddr.add(entry.address);
    if (entry.pane) seenPane.add(entry.pane);
  }

  // 2. Normal terminal tabs/panes not already listed as agents (skip mod-only panes like roadboard)
  for (const p of allPanes) {
    if (!p.terminal || p.mod) continue;
    if (seenAddr.has(p.terminal) || seenPane.has(p.pane)) continue;
    const tab = tabsById.get(p.tab);
    const space = spaceByTab.get(p.tab);
    const term = termsByAddr.get(p.terminal);
    const labels = term?.labels ?? {};
    const machine = p.terminal.includes("/") ? p.terminal.split("/")[0] : (space?.machine || null);
    const coord = isCoordinator(term);
    const rawLabel = tab?.named ? tab.name : (cleanTitle(p.title) || p.program?.name || tab?.name || p.terminal);
    const entry = {
      address: p.terminal,
      session: term?.created_ms ? `hc:${p.terminal}:${term.created_ms}` : null,
      pane: p.pane,
      tab: p.tab,
      label: rawLabel,
      spaceName: space?.name || "",
      machine,
      machineTag: machine ?? "local",
      projectSlug: projectFromTerm(term, space?.name),
      kind: coord ? "coord" : "terminal",
      isCoord: coord,
      status: p.status || null,
      programName: p.program?.name || p.app || null,
      roadboardNodeId: labels.roadboard_node_id || null,
      online: true,
    };
    list.push(entry);
    seenAddr.add(entry.address);
    seenPane.add(entry.pane);
  }

  if (routes) {
    for (const entry of list) {
      if (!routes.has(entry.machine)) continue;
      const machine = routes.get(entry.machine);
      entry.desktopAddress = entry.address;
      entry.address = (machine ? `${machine}/` : "") + entry.address.split("/").pop();
      entry.session = entry.session?.replace(`hc:${entry.desktopAddress}:`, `hc:${entry.address}:`) ?? null;
      entry.machine = machine;
      entry.roadboardNodeId = null;
    }
  }
  const visible = routes ? list.filter(entry => entry.desktopAddress) : list;
  const byAddress = new Map();
  const byPane = new Map();
  const byNodeId = new Map();
  for (const s of visible) {
    if (s.address) byAddress.set(s.address, s);
    if (s.pane) byPane.set(s.pane, s);
    if (s.roadboardNodeId) {
      const arr = byNodeId.get(s.roadboardNodeId) ?? [];
      arr.push(s);
      byNodeId.set(s.roadboardNodeId, arr);
    }
  }

  return { list: visible, byAddress, byPane, byNodeId };
}

export function focusSession(session) {
  if (!session?.pane && !session?.address) return false;
  const overlay = props()?.overlay;
  if (overlay) closeOverlay(overlay);
  if (session.pane) {
    run("pane.focus", { pane: session.pane });
  } else {
    run("agent.focus", { terminal: session.desktopAddress || session.address });
  }
  return true;
}

export function nodeLinkKey(node) {
  return node?.id || node?.key || "";
}

export function loadManualLinks(core) {
  try {
    const raw = localStorage.getItem(core ? `${STORAGE_KEY}.${core}` : STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}

export function saveManualLinks(links, core) {
  try {
    localStorage.setItem(core ? `${STORAGE_KEY}.${core}` : STORAGE_KEY, JSON.stringify(links));
  } catch {}
}

export function resolveTaskSessions(node, live, manualLinks, handoffs) {
  if (!node) return [];
  const results = [];
  const seen = new Set();

  const pushUnique = (entry, source) => {
    const uid = entry.session || entry.address || entry.pane || `${entry.label}:${entry.spaceName}`;
    if (!uid || seen.has(uid)) return;
    seen.add(uid);
    results.push({ ...entry, source });
  };

  // 1. Auto-linked via terminal label `roadboard_node_id`
  if (node.id && live.byNodeId.has(node.id)) {
    for (const s of live.byNodeId.get(node.id)) {
      pushUnique(s, "auto");
    }
  }

  // 2. Auto-linked via `roadboard show`'s `coordinator_handoffs`
  if (node.id && Array.isArray(handoffs)) {
    for (const h of handoffs) {
      if (h.node_id !== node.id) continue;
      const address = h.machine && !h.pane_id?.includes("/") ? `${h.machine}/${h.pane_id}` : h.pane_id;
      const hit = live.byPane.get(address) || live.byAddress.get(address);
      if (hit && (!h.session_id?.startsWith("hc:") || hit.session === h.session_id)) {
        pushUnique(hit, "handoff");
      }
    }
  }

  // 3. User-linked sessions persisted in localStorage
  const key = nodeLinkKey(node);
  const saved = Array.isArray(manualLinks?.[key]) ? manualLinks[key] : [];
  const refs = (node.manual ?? []).map(session => {
    const address = session.split(":")[1];
    return { session, address, machine: address.includes("/") ? address.split("/")[0] : null };
  });
  for (const ref of [...refs, ...saved]) {
    const hit =
      (ref.address && live.byAddress.get(ref.address)) ||
      (ref.pane && live.byPane.get(ref.pane)) ||
      null;
    if (hit && (!ref.session || hit.session === ref.session)) {
      pushUnique({ ...hit, sharedLink: Boolean(ref.session) }, "manual");
    } else {
      pushUnique(
        {
          address: ref.address || null,
          session: ref.session,
          sharedLink: Boolean(ref.session),
          pane: ref.pane || null,
          tab: null,
          label: ref.label || ref.address || "Closed session",
          spaceName: ref.spaceName || "",
          machine: ref.machine || null,
          machineTag: ref.machine || ref.machineTag || "local",
          projectSlug: ref.projectSlug || "",
          kind: ref.kind || "session",
          isCoord: Boolean(ref.isCoord),
          status: null,
          programName: null,
          online: false,
        },
        "manual"
      );
    }
  }

  return results;
}

export function taskForFocus(focus, tree, live, manualLinks, handoffs, previous) {
  if (!focus) return null;
  const address = focus.shown || focus.terminal || focus.agent;
  const session = address ? live.byAddress.get(address) : live.byPane.get(focus.pane);
  if (!session) return null;
  const labelled = tree.byId.get(session.roadboardNodeId);
  if (labelled?.kind === "Task") return labelled;
  const matches = tree.allTasks.filter(task =>
    resolveTaskSessions(task, live, manualLinks, handoffs)
      .some(link => link.online && link.address === session.address)
  );
  return matches.find(task => task === previous) ||
    matches.find(task => task.mark !== "Done" && task.mark !== "Cancelled") || matches[0] || null;
}

export function parseFrontmatterProject(detailText) {
  if (!detailText || !detailText.startsWith("---")) return null;
  const end = detailText.indexOf("\n---", 3);
  if (end < 0) return null;
  const fm = detailText.slice(3, end);
  const m = fm.match(/^\s*project\s*:\s*["']?([^"'\n#]+)["']?/m);
  return m ? m[1].trim() : null;
}

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "what", "how",
  "on", "in", "to", "of", "at", "by", "as", "is", "are", "be", "or", "new",
  "perf", "test", "fix", "add", "run", "use", "mode", "report", "support",
]);

function tokenize(str) {
  if (!str) return [];
  return String(str)
    .toLowerCase()
    .split(/[^a-z0-9一-鿿]+/u)
    .filter(tok => tok.length >= 3 && !STOP_WORDS.has(tok));
}

export function suggestSessionsForNode(node, detailProject, live, linkedSessions) {
  if (!node) return [];
  const linkedIds = new Set(linkedSessions.map(s => s.address || s.pane).filter(Boolean));
  const titleTokens = tokenize(node.text);
  const chainTokens = tokenize(node.chainTitle);
  const projNorm = (detailProject || "").toLowerCase().replace(/_/g, "-");
  const nodeIdLower = (node.id || "").toLowerCase();

  const scored = [];
  for (const s of live.list) {
    const sid = s.address || s.pane;
    if (linkedIds.has(sid)) continue;

    let score = 0;
    let reason = null;
    const hay = `${s.label} ${s.spaceName} ${s.projectSlug}`.toLowerCase();
    const labelLower = s.label.toLowerCase();
    const sProj = (s.projectSlug || "").toLowerCase().replace(/_/g, "-");

    if (nodeIdLower && new RegExp(`\\b${nodeIdLower}\\b`).test(hay)) {
      score += 120;
      reason = "id match";
    }

    let matchedTok = null;
    for (const tok of titleTokens) {
      if (labelLower.includes(tok)) {
        score += tok.length >= 6 ? 70 : 45;
        if (!matchedTok) matchedTok = tok;
      }
    }
    if (matchedTok && !reason) reason = `matches "${matchedTok}"`;

    if (projNorm && sProj && (sProj === projNorm || sProj.includes(projNorm) || projNorm.includes(sProj))) {
      score += s.isCoord ? 45 : 30;
      if (!reason) reason = s.isCoord ? "project coord" : "same project";
    }

    for (const tok of chainTokens) {
      if (hay.includes(tok)) {
        score += 18;
        if (!reason) reason = "chain match";
      }
    }

    if (score >= 30) {
      scored.push({ session: s, score, reason });
    }
  }

  scored.sort((a, b) => b.score - a.score || (b.session.isCoord ? 1 : 0) - (a.session.isCoord ? 1 : 0));
  return scored.slice(0, 5);
}

export function statusAppearance(status, t) {
  if (status === "working") return { label: "running", color: t.working };
  if (status === "blocked") return { label: "requires", color: t.blocked };
  if (status === "done") return { label: "done", color: t.done };
  if (status === "idle") return { label: "idle", color: t.idle || t.dim };
  return { label: "shell", color: t.dim };
}
