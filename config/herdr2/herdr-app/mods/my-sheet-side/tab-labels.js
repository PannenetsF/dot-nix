export const clean = title => (title ?? "").replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "").trim();

export function terminalProject(term) {
  return term?.labels?.project || term?.labels?.hp_project
    || term?.cwd?.match(/(?:^|\/)\.herdr-projects\/([^/]+)/)?.[1] || "";
}

export function agentCliName(agent) {
  return agent.program?.name || agent.app || agent.program?.key || "Agent";
}

function liveAgentTitle(agent) {
  const raw = agent.title ?? "";
  const live = clean(raw);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test(raw.replace(/^[^\p{L}\p{N}~/]+/u, ""));
  if (!live || isPath || live.includes("@") || live === (agent.terminal ?? agent.address)
      || live === agent.program?.name || live.toLowerCase() === agent.program?.key?.toLowerCase()) return null;
  return live;
}

export function tabDisplayName(tab, tabPanes, fallbackAgent) {
  if (!tab) return fallbackAgent?.tab_name || fallbackAgent?.title || "Tab";
  const lead = tabPanes.find(pane => pane.program?.agent) ?? tabPanes[0] ?? fallbackAgent;
  const program = lead?.program?.name;
  const base = tab.named ? tab.name : (program ?? tab.name ?? "Terminal");
  if (!lead?.program?.agent || (tab.named && tab.name !== program)) return base;
  return liveAgentTitle(lead) || base;
}

export function paneAgentLabel(agent, term) {
  return agent.pane_name || liveAgentTitle(agent) || term?.name || agentCliName(agent);
}

export function singleSessionLabel(tab, agent, term) {
  const name = tab?.name && !/^\d+$/.test(tab.name) ? tab.name : null;
  if (tab?.named && name && name !== agent.program?.name) return name;
  return agent.pane_name || liveAgentTitle(agent) || term?.name || name || agentCliName(agent);
}
