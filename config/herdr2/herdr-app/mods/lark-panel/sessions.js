// Live Herdr 2 session discovery and 1-click focus for LarkPanel.
// Mirrors `roadboard/sessions.js` so session names and machines match the sidebar 1:1.

import { agents, focused, panes, run, spaces, terminals } from "herdr";

const cleanTitle = s =>
  (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]️?(?=\s)|(?!(?:\p{Emoji}️|[#*]⃣))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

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

export function collectLiveSessions() {
  const allAgents = agents();
  const allTerms = terminals();
  const allPanes = panes();
  const allSpaces = spaces();
  const focus = focused();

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
  const bySession = new Map();
  const byAddress = new Map();
  const seenAddr = new Set();
  const seenPane = new Set();

  const register = entry => {
    list.push(entry);
    if (entry.session) bySession.set(entry.session, entry);
    if (entry.address) byAddress.set(entry.address, entry);
  };

  for (const a of allAgents) {
    const term = termsByAddr.get(a.address);
    const machine = a.address.includes("/") ? a.address.split("/")[0] : (spaceByTab.get(a.tab)?.machine || null);
    const session = term?.created_ms ? `hc:${a.address}:${term.created_ms}` : null;
    const isFocused = Boolean(
      focus && ((a.pane && focus.pane === a.pane) || focus.agent === a.address || focus.terminal === a.address)
    );
    register({
      address: a.address,
      session,
      pane: a.pane || null,
      tab: a.tab || null,
      label: bestLabelForAgent(a, tabsById, leadByTab, tabAgentCounts),
      spaceName: a.space_name || "",
      machine,
      machineTag: machine ?? "mac",
      status: a.status || "idle",
      programName: a.program?.name || a.app || null,
      roadboardNodeId: term?.labels?.roadboard_node_id || null,
      online: true,
      focused: isFocused,
    });
    seenAddr.add(a.address);
    if (a.pane) seenPane.add(a.pane);
  }

  for (const p of allPanes) {
    if (!p.terminal || p.mod) continue;
    if (seenAddr.has(p.terminal) || seenPane.has(p.pane)) continue;
    const tab = tabsById.get(p.tab);
    const space = spaceByTab.get(p.tab);
    const term = termsByAddr.get(p.terminal);
    const machine = p.terminal.includes("/") ? p.terminal.split("/")[0] : (space?.machine || null);
    const session = term?.created_ms ? `hc:${p.terminal}:${term.created_ms}` : null;
    const rawLabel = tab?.named ? tab.name : (cleanTitle(p.title) || p.program?.name || tab?.name || p.terminal);
    const isFocused = Boolean(focus && ((p.pane && focus.pane === p.pane) || focus.terminal === p.terminal));
    register({
      address: p.terminal,
      session,
      pane: p.pane,
      tab: p.tab,
      label: rawLabel,
      spaceName: space?.name || "",
      machine,
      machineTag: machine ?? "mac",
      status: p.status || "idle",
      programName: p.program?.name || p.app || null,
      roadboardNodeId: term?.labels?.roadboard_node_id || null,
      online: true,
      focused: isFocused,
    });
    seenAddr.add(p.terminal);
    seenPane.add(p.pane);
  }

  return { list, bySession, byAddress };
}

export function resolveSessionTarget(target, live) {
  if (!target?.startsWith("hc:")) return null;
  const exact = live.bySession.get(target);
  if (exact) return exact;
  // Format: hc:<address>:<created_ms>
  const parts = target.split(":");
  const address = parts.length >= 3 ? parts.slice(1, -1).join(":") : parts[1];
  const createdMs = parts.length >= 3 ? parts[parts.length - 1] : null;
  // If same address exists with a different created_ms, only treat as offline unless address matches with no created_ms
  if (!createdMs && address && live.byAddress.has(address)) {
    return live.byAddress.get(address);
  }
  const machine = address?.includes("/") ? address.split("/")[0] : "mac";
  const shortAddr = address?.includes("/") ? address.split("/").pop() : address;
  return {
    address: address || target,
    session: target,
    pane: null,
    tab: null,
    label: shortAddr || target,
    spaceName: "",
    machine,
    machineTag: machine,
    status: "offline",
    online: false,
    focused: false,
  };
}

export function focusSession(session) {
  if (!session?.online) return false;
  if (session.pane) {
    run("pane.focus", { pane: session.pane });
    return true;
  }
  if (session.address) {
    run("agent.focus", { terminal: session.address });
    return true;
  }
  return false;
}
