"use strict";

const state = {
  runs: [],
  runId: null,
  detail: null,
  graph: null,
  contracts: null,
  scope: "__overview__",
  tab: "graph",
  zoom: 1,
  selectedNode: null,
  attempts: [],
  inspectorSignature: null,
  signature: null,
  busy: false,
};

const linkedRun = new URLSearchParams(window.location.search).get("run");
if (linkedRun && /^run_[a-f0-9]{32}$/.test(linkedRun)) state.runId = linkedRun;

const STATUS = {
  success: {icon: "✓", label: "成功"},
  passed: {icon: "✓", label: "通过"},
  failed: {icon: "!", label: "失败"},
  blocked: {icon: "⊘", label: "阻塞"},
  waiting_approval: {icon: "◆", label: "待确认"},
  running: {icon: "●", label: "运行中"},
  pending: {icon: "○", label: "待调度"},
  waiting: {icon: "·", label: "等待依赖"},
  skipped: {icon: "–", label: "条件跳过"},
  queued: {icon: "…", label: "排队中"},
  partial_failed: {icon: "!", label: "部分失败"},
  stopped: {icon: "■", label: "已停止"},
  inconclusive: {icon: "?", label: "状态待确认"},
  not_created: {icon: "○", label: "未创建"},
  snapshot_passed: {icon: "✓", label: "Snapshot 通过"},
  snapshot_succeeded: {icon: "✓", label: "Snapshot 验收完成"},
  pilot_passed: {icon: "✓", label: "Pilot 断言通过"},
  pilot_succeeded: {icon: "✓", label: "Pilot 目标完成"},
  snapshot_failed: {icon: "!", label: "Snapshot 失败"},
  snapshot_incomplete: {icon: "!", label: "Snapshot 未完成"},
  snapshot_not_entered: {icon: "⊘", label: "未进入 Snapshot"},
  snapshot_running: {icon: "●", label: "Snapshot 执行中"},
  snapshot_waiting: {icon: "○", label: "等待 Snapshot"},
  succeeded: {icon: "✓", label: "完成"},
};

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[ch]));
}

function pretty(value) {
  if (value === undefined || value === null) return "—";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

function statusMeta(status) {
  return STATUS[status] || {icon: "?", label: status || "未知"};
}

function statusPill(status) {
  const meta = statusMeta(status);
  return `<span class="status-pill status-${esc(status)}"><span class="status-icon">${esc(meta.icon)}</span>${esc(meta.label)}</span>`;
}

function shortId(id) {
  return id ? String(id).replace(/^run_/, "").slice(0, 10) : "—";
}

function modelName(scope) {
  if (!scope || scope === "batch") return "批次";
  const parts = scope.split("/");
  return parts[parts.length - 1];
}

function fmtTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString("zh-CN", {hour12: false});
}

function fmtDateTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", {hour12: false});
}

function cleanText(value) {
  const text = String(value ?? "").trim();
  return ["", "-", "None", "null"].includes(text) ? "" : text;
}

function excerpt(value, limit = 420) {
  const text = cleanText(value);
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value || ""));
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch {
    return "";
  }
}

function externalLink(value, label) {
  const url = safeHttpUrl(value);
  return url
    ? `<a class="row-link" href="${esc(url)}" target="_blank" rel="noreferrer">${esc(label)} ↗</a>`
    : "";
}

async function api(path, options = {}) {
  const headers = {"Accept": "application/json", ...(options.headers || {})};
  if (options.method === "POST") {
    headers["Content-Type"] = "application/json";
    headers["X-Inference-Flow"] = "local-review";
  }
  const response = await fetch(path, {...options, headers});
  const text = await response.text();
  let body;
  try { body = text ? JSON.parse(text) : {}; } catch { body = {error: text}; }
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

let toastTimer;
function toast(message) {
  const element = document.getElementById("toast");
  element.textContent = message;
  element.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => element.classList.add("hidden"), 4200);
}

async function refreshRuns() {
  try {
    const body = await api("/api/runs");
    state.runs = body.runs;
    renderRunList();
    if (state.runId && !state.runs.some(run => run.id === state.runId)) state.runId = null;
    if (state.runId) {
      if (state.detail?.run?.id !== state.runId) await selectRun(state.runId);
    } else if (state.runs.length) {
      await selectRun(state.runs[0].id);
    }
    document.getElementById("connection").classList.remove("stale");
  } catch (error) {
    document.getElementById("connection").classList.add("stale");
    document.getElementById("connection").textContent = "连接失败";
  }
}

function renderRunList() {
  const container = document.getElementById("run-list");
  if (!state.runs.length) {
    container.innerHTML = `<p class="hint" style="padding:8px 6px">还没有 run。选择故障剧本并启动。</p>`;
    return;
  }
  container.innerHTML = state.runs.map(run => `
    <button class="run-item ${run.id === state.runId ? "active" : ""}" data-run-id="${esc(run.id)}">
      <div class="run-item-top">
        <span class="run-scenario">${esc(run.scenario)}</span>
        ${statusPill(run.status)}
      </div>
      <div class="run-id">${esc(shortId(run.id))}</div>
      <div class="run-meta"><span>${run.model_count || 0} models</span><span>${esc(fmtTime(run.created_at))}</span></div>
    </button>
  `).join("");
}

async function selectRun(runId) {
  state.runId = runId;
  const url = new URL(window.location.href);
  url.searchParams.set("run", runId);
  window.history.replaceState(null, "", url.pathname + url.search);
  state.detail = null;
  state.scope = "__overview__";
  state.signature = null;
  state.selectedNode = null;
  document.getElementById("inspector").classList.add("hidden");
  renderRunList();
  await refreshDetail();
}

function hydrateScopeModels(detail) {
  // The preflight output already carries immutable model identities. Use it
  // as a read-only fallback while model rows are being materialized, or if an
  // older run has Plan output but an empty model projection.
  if (detail.run.mode !== "real_plan") return;
  const outputFor = (nodeId, includeRunning = false) => detail.nodes.find(n =>
    n.node_id === nodeId && n.scope_key === "batch" && n.output &&
    (n.status === "success" || (includeRunning && n.status === "running")))?.output || {};
  const preflight = outputFor("integration_preflight");
  const existingKeys = new Set(detail.models.map(model => String(model.model_key)));
  const scopes = (preflight.models || []).filter(scope => !existingKeys.has(String(scope.configuration_id)));
  if (!scopes.length) return;
  const submit = outputFor("plan_submit");
  const poll = outputFor("plan_poll", true);
  const jobsByModel = new Map();
  for (const job of poll.jobs || []) {
    const key = String(job.model_case_id);
    if (!jobsByModel.has(key)) jobsByModel.set(key, []);
    jobsByModel.get(key).push(job);
  }
  const diagnosticsByModel = new Map();
  for (const diagnosis of poll.diagnostics || []) {
    const key = String(diagnosis.model_case_id);
    if (!diagnosticsByModel.has(key)) diagnosticsByModel.set(key, []);
    diagnosticsByModel.get(key).push(diagnosis);
  }
  const accepted = new Set(poll.snapshot_acceptance?.snapshot_succeeded_models || []);
  const pilotAccepted = new Set(poll.snapshot_acceptance?.pilot_succeeded_models || []);
  detail.models.push(...scopes.map(scope => {
    const key = String(scope.configuration_id);
    const jobs = jobsByModel.get(key) || [];
    const categories = new Set(jobs.map(job => job.category));
    const status = pilotAccepted.has(scope.configuration_id) ? "pilot_passed"
      : accepted.has(scope.configuration_id) ? "snapshot_passed"
      : [...categories].some(c => ["failed", "stopped", "inconclusive"].includes(c)) ? "failed"
      : jobs.length && [...categories].every(c => c === "successful") ? "passed"
      : jobs.length ? "running" : "pending";
    return {
      model_key: key, model_name: scope.model_name, region: scope.region,
      hardware: scope.hardware, bu: scope.bu, status, iteration: 1,
      external: {case_info_id: scope.parent_id, model_case_id: scope.configuration_id,
        case_uuid: scope.uuid, plan_id: submit.plan_id || poll.plan_id},
      data: {discovered: scope, current_node: jobs.length ? "plan_poll" : "integration_preflight",
        plan_jobs: jobs, job_status: [...categories],
        agent_diagnoses: diagnosticsByModel.get(key) || [],
        plan_last_poll_at: poll.last_poll_at},
    };
  }));
}

async function refreshDetail() {
  if (!state.runId || state.busy) return;
  try {
    const detail = await api(`/api/runs/${encodeURIComponent(state.runId)}`);
    hydrateScopeModels(detail);
    state.detail = detail;
    const signature = JSON.stringify([
      detail.run.status, detail.run.updated_at,
      detail.models.map(m => [m.model_key, m.status, m.iteration, m.external,
        m.data?.plan_last_poll_at, m.data?.job_status,
        m.data?.plan_jobs, m.data?.agent_diagnoses]),
      detail.nodes.map(n => [n.node_id, n.scope_key, n.status, n.attempt, n.updated_at,
        n.approval_id, n.output?.last_poll_at, n.output?.terminal, n.output?.jobs,
        n.output?.snapshot_acceptance, n.output?.diagnostics]),
      detail.events.map(e => [e.id, e.ts, e.kind, e.message]),
      detail.approvals.map(a => [a.id, a.status]),
    ]);
    if (signature !== state.signature) {
      state.signature = signature;
      renderDetail();
    }
    document.getElementById("connection").classList.remove("stale");
    document.getElementById("connection").innerHTML = '<span class="live-dot"></span>本地实时 · 1s 轮询';
  } catch (error) {
    toast(error.message);
    document.getElementById("connection").classList.add("stale");
  }
}

function renderDetail() {
  const {run, models} = state.detail;
  document.getElementById("empty-state").classList.add("hidden");
  document.getElementById("run-view").classList.remove("hidden");
  document.getElementById("run-id-short").textContent = shortId(run.id);
  const preflight = nodeRow("integration_preflight", "batch")?.output || {};
  const selection = run.config?.real_plan?.selection || preflight.selection;
  const selectionLabel = selection?.source === "mfu"
    ? `MFU ${String(selection.hardware || "").toUpperCase()} Top ${selection.top_n}`
    : selection?.source === "online"
      ? selection.model_name
      : `集合 ${preflight.collection_id || 139}`;
  document.getElementById("run-title").textContent = run.mode === "real_plan"
    ? `${run.scenario} · CN Serving · ${selectionLabel}`
    : `${run.scenario} · 推理迁移批次`;

  const planProgress = currentPlanProgress();
  const acceptance = planProgress?.snapshot_acceptance;
  const goal = acceptance?.acceptance_goal || run.config?.real_plan?.acceptance_goal || "snapshot";
  const snapshotMode = goal === "snapshot";
  const passed = models.filter(m => m.status === "passed" ||
    ((goal === "pilot") ? m.status === "pilot_passed" : m.status === "snapshot_passed")).length;
  const iterations = models.reduce((max, m) => Math.max(max, m.iteration || 1), 1);
  const approvals = state.detail.approvals.filter(a => a.status === "pending");
  document.getElementById("metric-models").textContent = models.length;
  document.getElementById("metric-models-sub").textContent = models.length ? "已按 region × hardware 展开" : "MFU TopN 后展开";
  document.getElementById("metric-passed").textContent = passed;
  document.getElementById("metric-passed-sub").textContent = planProgress
    ? (goal === "pilot"
      ? `${acceptance?.pilot_succeeded_models?.length || passed}/${models.length} 个 #45 断言成功 · Snapshot ${acceptance?.snapshot_succeeded_models?.length || 0} · 数值/Perf 另计`
      : snapshotMode
        ? `${acceptance?.snapshot_succeeded_models?.length || passed}/${models.length} 双侧 Snapshot 就绪 · Pilot/Perf 未验收`
        : `${planProgress.jobs_passed || 0}/${planProgress.jobs_total || models.length} Jobs 成功 · model reports 另计`)
    : "model reports";
  document.getElementById("metric-iteration").textContent = iterations;
  document.getElementById("metric-approval").textContent = approvals.length;
  renderApprovals(approvals);
  renderPlanOverview();
  renderModelStatusGraph();
  renderScopeOptions();
  renderGraph();
  renderModels();
  renderEvents();
  if (state.selectedNode) maybeRefreshInspector();
}

function renderApprovals(approvals) {
  const banner = document.getElementById("approval-banner");
  if (!approvals.length) {
    banner.classList.add("hidden");
    banner.innerHTML = "";
    return;
  }
  banner.classList.remove("hidden");
  banner.innerHTML = approvals.map(approval => `
    <div class="approval-head">
      <div>
        <div class="approval-title">◆ ${esc(approval.node_id)} · 等待本地审核</div>
        <div class="approval-copy">${esc(modelName(approval.scope_key))} · request <code>${esc(approval.request_hash.slice(0, 16))}</code>。
          ${state.detail.run.mode === "real_plan"
            ? "真实执行 gate：批准仅绑定下方 request hash；第二次 resolved preview 批准前不会提交 Plan。"
            : "这是模拟执行 gate，批准不会触发真实远端写入。"}</div>
      </div>
      <div class="approval-actions">
        <button class="button danger" data-approval="${esc(approval.id)}" data-decision="reject">拒绝并停止</button>
        <button class="button primary" data-approval="${esc(approval.id)}" data-decision="approve">批准并继续</button>
      </div>
    </div>
    <details class="approval-details">
      <summary>查看绑定到本次批准的 request / scope</summary>
      <pre>${esc(pretty(approval.request))}</pre>
    </details>
    <div class="approval-evidence">
      <input id="evidence-${esc(approval.id)}" value="reviewed in local observation UI" aria-label="审批说明">
    </div>
  `).join("");
}

function planJobKey(job) {
  return String(job.job_id || job.plan_job_id ||
    `${job.model_case_id}:${job.attempt ?? job.generation ?? "unknown"}`);
}

function currentPlanProgress() {
  if (!state.detail || state.detail.run.mode !== "real_plan") return null;
  const poll = nodeRow("plan_poll", "batch");
  const submit = nodeRow("plan_submit", "batch");
  const output = poll?.output || {};
  const submitted = submit?.output || {};
  const planId = output.plan_id || submitted.plan_id ||
    state.detail.models.find(m => m.external?.plan_id)?.external?.plan_id;
  if (!planId) return null;
  const jobsById = new Map();
  // Model projections carry per-model diagnostics; the batch poll output is
  // the complete, freshly enriched page and wins for duplicate Job IDs.
  for (const model of state.detail.models) {
    for (const job of model.data?.plan_jobs || []) jobsById.set(planJobKey(job), job);
  }
  for (const job of output.jobs || []) jobsById.set(planJobKey(job), job);
  return {
    ...output,
    plan_id: planId,
    plan_url: output.plan_url || submitted.plan_url,
    jobs: [...jobsById.values()],
    node_status: poll?.status || "waiting",
    node_error: poll?.error || "",
  };
}

function renderPlanOverview() {
  const container = document.getElementById("plan-overview");
  const plan = currentPlanProgress();
  if (!plan) {
    container.classList.add("hidden");
    container.innerHTML = "";
    return;
  }
  container.classList.remove("hidden");
  const localFailure = ["failed", "blocked"].includes(plan.node_status);
  const observationComplete = plan.observation_complete || plan.terminal || plan.node_status === "success";
  const acceptance = plan.snapshot_acceptance || {};
  const goal = acceptance.acceptance_goal || state.detail.run.config?.real_plan?.acceptance_goal || "snapshot";
  const snapshotPassed = !!acceptance.snapshot_passed;
  const pilotPassed = !!acceptance.pilot_passed;
  const goalPassed = goal === "pilot" ? pilotPassed : goal === "snapshot" ? snapshotPassed : !!acceptance.accepted;
  const remoteTerminal = plan.remote_plan_terminal ?? plan.terminal;
  const badCount = (plan.jobs_failed || 0) + (plan.jobs_stopped || 0) + (plan.jobs_unknown || 0);
  const status = localFailure ? "failed" : goal === "pilot" && pilotPassed ? "pilot_passed"
    : goal === "snapshot" && snapshotPassed ? "snapshot_passed"
    : observationComplete
      ? (badCount ? "partial_failed" : "succeeded") : "running";
  const headline = localFailure
    ? "本地轮询中断；这不代表远端 Plan 已停止，也不是远端根因结论"
    : goal === "pilot" && pilotPassed
      ? `全部 ${acceptance.expected_models || 0} 个模型的 #45 Pilot Diff 断言均为 success；Pilot 目标完成`
      : snapshotPassed
        ? `全部 ${acceptance.expected_models || 0} 个模型的 test/baseline Snapshot 均为 succeeded；Snapshot 结论已独立保留`
        : observationComplete
          ? (badCount ? "Plan Jobs 已结束，存在失败、停止或未知状态" : "Plan Jobs 已全部成功")
          : badCount
            ? "Plan 仍在运行，但已有 Job 失败 / 停止；其余 Job 的阶段继续更新"
            : "Plan 运行中；以下为最近一次完整分页读取";
  const completionNote = pilotPassed
    ? `#45 success 仅表示 Diff 断言执行/判定成功；原始 reason、数值比较和 Perf 必须分别解读，均未被扩大成全面通过。${remoteTerminal ? "远端 Plan 已到终态" : "远端 Plan 未取消，本地等待可结束"}。`
    : snapshotPassed && goal === "pilot"
      ? `Snapshot 已通过，继续等待精确覆盖的 #45 全部明确 success；后续 Job failed 不会抹掉 Snapshot。${remoteTerminal ? "远端已终态但 Pilot 目标未成立" : "远端 Plan 仍在运行，未发送 cancel"}。`
      : snapshotPassed
        ? `Pilot Diff / 数值 / Perf 不是本轮 Snapshot 目标，也未被判为通过；${remoteTerminal ? "远端 Plan 已到终态" : "远端 Plan 仍继续运行，本地未发送 cancel"}。`
        : "";
  const pollTime = Date.parse(plan.last_poll_at || "");
  const stale = plan.node_status === "running" && Number.isFinite(pollTime) &&
    Date.now() - pollTime > 120000;
  const counts = [
    ["Snapshot 通过", acceptance.snapshot_succeeded_models?.length || 0, "good"],
    ["#45 Pilot 通过", acceptance.pilot_succeeded_models?.length || 0, goal === "pilot" ? "good" : ""],
    ["Job 成功", plan.jobs_passed || 0, "good"],
    ["失败", plan.jobs_failed || 0, "critical"],
    ["停止", plan.jobs_stopped || 0, "critical"],
    ["运行", plan.jobs_running || 0, "accent"],
    ["未知", plan.jobs_unknown || 0, "warning"],
  ];
  const diagnostics = plan.diagnostics || state.detail.models.flatMap(m => m.data?.agent_diagnoses || []);
  const agentRunning = diagnostics.filter(d => ["queued", "running"].includes(d.status)).length;
  const agentCompleted = diagnostics.filter(d => d.status === "completed").length;
  const alerts = [];
  for (const job of plan.jobs) {
    const mid = String(job.model_case_id ?? "");
    const model = state.detail.models.find(m => m.model_key === mid);
    const name = model?.model_name || `model config ${mid || "—"}`;
    const reasons = [...new Set((job.failure_reasons || []).map(cleanText).filter(Boolean))];
    if (!reasons.length && ["failed", "stopped", "inconclusive"].includes(job.category)) {
      const reason = excerpt(job.reason || job.status_text || job.category, 600);
      if (reason) reasons.push(reason);
    }
    for (const reason of reasons.slice(0, 3)) {
      alerts.push(`<div class="plan-alert"><strong>#${esc(mid)} · ${esc(name)} · Job ${esc(job.job_id || "—")}</strong><span>${esc(reason)}</span></div>`);
    }
  }
  container.innerHTML = `
    <div class="plan-overview-head">
      <div>
        <div class="section-label">PLAN ${esc(plan.plan_id)} · ${esc(plan.plan_metadata?.train_id || plan.train_id || "")}</div>
        <div class="plan-title">${esc(headline)}</div>
        ${completionNote ? `<div class="cell-sub">${esc(completionNote)}</div>` : ""}
      </div>
      <div class="plan-overview-actions">
        ${statusPill(status)}
        ${externalLink(plan.plan_url, "打开 Moirai Plan")}
      </div>
    </div>
    <div class="plan-meta-line">
      <span>远端：${esc(plan.plan_status_desc || `status ${plan.plan_status ?? "—"}`)}${goalPassed && !remoteTerminal ? " · 未取消，继续运行" : ""}</span>
      <span>冻结目标：${goal === "pilot" ? "Snapshot + 每模型 #45 明确 success；数值 / Perf 不单独判过" : goal === "snapshot" ? "test/baseline 两侧 Snapshot succeeded；Pilot / Perf 不设为本轮 gate" : "legacy full Job terminal success"}</span>
      <span>最近成功读取：${esc(fmtDateTime(plan.last_poll_at))}${stale ? " · <b class=\"status-failed\">超过 120 秒未更新</b>" : ""}</span>
      <span>${plan.collection_complete ? `✓ 分页完整 · ${(plan.expected_model_ids || []).length || plan.jobs_total || plan.jobs.length}/${plan.jobs_total || plan.jobs.length} 个精确 model config` : "分页完整性待确认"}</span>
      ${plan.agent_invoked || diagnostics.length ? `<span>Agent：${agentRunning ? `${agentRunning} 个等待/运行中 · ` : ""}${agentCompleted} 个已完成；根因以证据引用和验证标记为准</span>` : ""}
    </div>
    <div class="plan-counts">
      ${counts.map(([label, value, kind]) => `<span class="plan-count plan-count-${kind}">${label}<b>${value}</b></span>`).join("")}
      <span class="plan-count">总计<b>${plan.jobs_total ?? plan.jobs.length}</b></span>
    </div>
    ${plan.node_error ? `<pre class="plan-local-error">${esc(plan.node_error)}</pre>` : ""}
    ${alerts.length ? `<div class="plan-alerts">${alerts.slice(0, 10).join("")}</div>` : ""}
    ${!alerts.length && badCount ? `<div class="plan-alert"><span>有 ${badCount} 个失败 / 停止 / 未知 Job；完整原因见下方模型表和 plan_poll output。</span></div>` : ""}
  `;
}

function renderScopeOptions() {
  const select = document.getElementById("scope-select");
  const previous = state.scope;
  const options = ['<option value="__overview__">全部模型 · 聚合流程节点</option>'];
  for (const model of state.detail.models) {
    options.push(`<option value="${esc(model.model_key)}">${esc(model.model_name)} · #${model.iteration}</option>`);
  }
  select.innerHTML = options.join("");
  state.scope = previous === "__overview__" || state.detail.models.some(m => m.model_key === previous)
    ? previous : "__overview__";
  select.value = state.scope;
}

function nodeRow(nodeId, scope) {
  return state.detail.nodes.find(n => n.node_id === nodeId && n.scope_key === scope);
}

function aggregateNode(node) {
  const rows = state.detail.nodes.filter(n => n.node_id === node.id &&
    (node.scope === "batch" || n.scope_key !== "batch"));
  if (!rows.length) return {status: "waiting", label: "0"};
  if (node.scope === "batch") return {...rows[0], label: ""};
  const statuses = rows.map(r => r.status);
  let status;
  if (statuses.every(s => s === "skipped")) status = "skipped";
  else if (statuses.every(s => s === "success" || s === "skipped")) status = "success";
  else if (statuses.includes("failed")) status = "failed";
  else if (statuses.includes("blocked")) status = "blocked";
  else if (statuses.includes("waiting_approval")) status = "waiting_approval";
  else if (statuses.includes("running")) status = "running";
  else if (statuses.includes("pending")) status = "pending";
  else status = "waiting";
  const done = statuses.filter(s => s === "success" || s === "skipped").length;
  return {status, label: `${done}/${rows.length}`, attempt: Math.max(...rows.map(r => r.attempt || 0))};
}

function displayNode(node) {
  if (state.scope === "__overview__") return aggregateNode(node);
  const scope = node.scope === "batch" ? "batch" : state.scope;
  return nodeRow(node.id, scope) || {status: "waiting", attempt: 0};
}

const GRAPH_LAYOUT = {
  colWidth: 244,
  nodeWidth: 184,
  nodeHeight: 58,
  rowHeight: 78,
  left: 18,
};

// Keep sequential execution stages separate even when they share a phase name.
// The diagnostic/repair branches also get their own columns instead of being
// piled into one tall column with overlapping back-edges.
const COLUMN_GROUPS = new Map([
  ["测试与提交", new Set([
    "migration_tests", "migration_gate", "repo_commit", "forge_compile",
  ])],
  ["失败分类", new Set(["failure_classify"])],
  ["偶发重试", new Set(["transient_retry", "advance_transient"])],
  ["深度诊断", new Set(["deep_diagnose"])],
  ["修复与重跑", new Set([
    "fix_proposal", "fix_gate", "human_intervention", "fix_validate", "advance_fix",
  ])],
]);

function phaseColumns() {
  const columns = [];
  const byName = new Map();
  const grouped = new Map();
  for (const [name, ids] of COLUMN_GROUPS) {
    for (const id of ids) grouped.set(id, name);
  }
  const nodes = [...state.graph.nodes].sort((a, b) => a.layer - b.layer);
  for (const node of nodes) {
    const name = grouped.get(node.id) || node.phase;
    if (!byName.has(name)) {
      const column = {name, nodes: []};
      byName.set(name, column);
      columns.push(column);
    }
    byName.get(name).nodes.push(node);
  }
  return columns;
}

function graphLayout() {
  const columns = phaseColumns();
  const positions = new Map();
  columns.forEach((column, col) => {
    const x = GRAPH_LAYOUT.left + col * GRAPH_LAYOUT.colWidth;
    column.nodes.forEach((node, row) => {
      positions.set(node.id, {
        x, row, col, y: 0,
        w: GRAPH_LAYOUT.nodeWidth,
        h: GRAPH_LAYOUT.nodeHeight,
      });
    });
  });

  const longEdgeCount = state.graph.edges.filter(([sourceId, targetId]) => {
    const source = positions.get(sourceId);
    const target = positions.get(targetId);
    return source && target && target.col - source.col > 1;
  }).length;
  const busStart = 48;
  const busSpacing = 12;
  const top = Math.max(66, busStart + Math.max(1, longEdgeCount) * busSpacing + 12);
  const maxRows = Math.max(...columns.map(column => column.nodes.length), 1);

  for (const position of positions.values()) {
    position.y = top + position.row * GRAPH_LAYOUT.rowHeight;
  }

  return {
    columns,
    positions,
    top,
    width: Math.max(900, columns.length * GRAPH_LAYOUT.colWidth + 20),
    height: Math.max(420, top + maxRows * GRAPH_LAYOUT.rowHeight + 26),
  };
}

function splitLabel(label) {
  const maxUnits = 26;
  const chars = Array.from(label);
  const charWidth = ch => (ch.codePointAt(0) > 0xff ? 2 : 1);
  const textWidth = text => Array.from(text).reduce((sum, ch) => sum + charWidth(ch), 0);
  if (textWidth(label) <= maxUnits) return [label, ""];

  let firstCount = 0;
  let firstWidth = 0;
  let lastSpace = -1;
  for (const ch of chars) {
    const width = charWidth(ch);
    if (firstWidth + width > maxUnits) break;
    firstWidth += width;
    firstCount += 1;
    if (/\s/.test(ch)) lastSpace = firstCount - 1;
  }

  let first = chars.slice(0, firstCount).join("");
  let rest = chars.slice(firstCount);
  if (lastSpace >= 4 && lastSpace < firstCount - 1) {
    first = chars.slice(0, lastSpace).join("").trim();
    rest = chars.slice(lastSpace + 1);
  }

  let secondCount = 0;
  let secondWidth = 0;
  for (const ch of rest) {
    const width = charWidth(ch);
    if (secondWidth + width > maxUnits) break;
    secondWidth += width;
    secondCount += 1;
  }
  const truncated = secondCount < rest.length;
  let second = rest.slice(0, secondCount).join("").trim();
  if (truncated) {
    while (second && textWidth(second) + 2 > maxUnits) second = Array.from(second).slice(0, -1).join("");
    second += "…";
  }
  return [first, second];
}

function renderGraph() {
  if (!state.graph) return;
  const {columns, positions, width, height} = graphLayout();
  const {nodeWidth, nodeHeight, colWidth} = GRAPH_LAYOUT;
  let svg = `<defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path class="graph-edge-arrow" d="M 0 0 L 8 4 L 0 8 z"/></marker></defs>`;

  columns.forEach((column, index) => {
    const x = GRAPH_LAYOUT.left + index * colWidth;
    svg += `<text class="graph-column-title" x="${x}" y="24">${esc(column.name)}</text>`;
    svg += `<line class="graph-column-rule" x1="${x}" y1="34" x2="${x + nodeWidth}" y2="34"/>`;
  });

  const edges = [];
  for (const [sourceId, targetId] of state.graph.edges) {
    const source = positions.get(sourceId);
    const target = positions.get(targetId);
    if (!source || !target) continue;
    const targetNode = state.graph.nodes.find(n => n.id === targetId);
    const conditional = Boolean(targetNode && (targetNode.when || (targetNode.when_any || []).length));
    edges.push({
      sourceId, targetId, source, target, conditional,
      sameColumn: source.col === target.col,
      directVertical: source.col === target.col && target.row === source.row + 1,
      long: target.col - source.col > 1,
      x1: source.x + source.w,
      y1: source.y + source.h / 2,
      x2: target.x,
      y2: target.y + target.h / 2,
    });
  }

  const sourceGroups = new Map();
  const targetGroups = new Map();
  for (const edge of edges) {
    if (edge.directVertical) continue;
    if (!sourceGroups.has(edge.sourceId)) sourceGroups.set(edge.sourceId, []);
    if (!targetGroups.has(edge.targetId)) targetGroups.set(edge.targetId, []);
    sourceGroups.get(edge.sourceId).push(edge);
    targetGroups.get(edge.targetId).push(edge);
  }
  for (const group of sourceGroups.values()) {
    group.sort((a, b) => a.target.y - b.target.y || a.targetId.localeCompare(b.targetId));
    const spacing = group.length > 4 ? 6 : 8;
    group.forEach((edge, index) => {
      // Outgoing ports occupy the upper part of the node. Keeping them disjoint
      // from incoming ports prevents collinear overlaps in the inter-column gaps.
      edge.y1 = edge.source.y + 14 + index * spacing;
    });
  }
  for (const group of targetGroups.values()) {
    group.sort((a, b) => a.source.y - b.source.y || a.sourceId.localeCompare(b.sourceId));
    group.forEach((edge, index) => {
      edge.y2 = edge.target.y + 40 + index * 7;
    });
  }

  const laneGroups = new Map();
  for (const edge of edges) {
    if (edge.directVertical) continue;
    const kind = edge.sameColumn ? "same" : "forward";
    const key = `${edge.source.col}:${kind}`;
    if (!laneGroups.has(key)) laneGroups.set(key, []);
    laneGroups.get(key).push(edge);
  }
  for (const group of laneGroups.values()) {
    group.sort((a, b) => a.y1 - b.y1 || a.y2 - b.y2 || a.targetId.localeCompare(b.targetId));
    group.forEach((edge, index) => {
      const right = edge.source.x + edge.source.w;
      edge.lane = right + (edge.sameColumn ? 8 + index * 7 : 30 + index * 8);
    });
  }

  const longEdges = edges.filter(edge => edge.long)
    .sort((a, b) => a.source.col - b.source.col || a.y1 - b.y1);
  longEdges.forEach((edge, index) => { edge.busY = 48 + index * 12; });

  for (const edge of edges) {
    const {source, target, x1, y1, x2, y2, lane} = edge;
    let path;
    if (edge.directVertical) {
      const centerX = source.x + source.w / 2;
      path = `M ${centerX} ${source.y + source.h} V ${target.y - 2}`;
    } else if (edge.sameColumn) {
      path = `M ${x1} ${y1} H ${lane} V ${y2} H ${x1 + 2}`;
    } else if (edge.long) {
      const targetLane = x2 - 14;
      path = `M ${x1} ${y1} H ${lane} V ${edge.busY} H ${targetLane} V ${y2} H ${x2 - 2}`;
    } else {
      path = `M ${x1} ${y1} H ${lane} V ${y2} H ${x2 - 2}`;
    }
    svg += `<path class="graph-edge ${edge.conditional ? "conditional" : ""}" d="${path}" marker-end="url(#arrow)"/>`;
  }

  for (const node of state.graph.nodes) {
    const position = positions.get(node.id);
    const display = displayNode(node);
    const meta = statusMeta(display.status);
    const [line1, line2] = splitLabel(node.label);
    const selected = state.selectedNode && state.selectedNode.id === node.id ? "selected" : "";
    const attempt = display.label || (display.attempt > 1 ? `#${display.attempt}` : "");
    const title = `${node.label}\n${node.id}\n状态: ${meta.label}\n${node.description || ""}`;
    svg += `<g class="graph-node ${selected}" data-node-id="${esc(node.id)}" data-status="${esc(display.status)}" tabindex="0" role="button" aria-label="${esc(node.label)}: ${esc(meta.label)}">
      <title>${esc(title)}</title>
      <rect x="${position.x}" y="${position.y}" width="${position.w}" height="${position.h}" rx="8"></rect>
      <text class="node-status status-${esc(display.status)}" x="${position.x + position.w - 17}" y="${position.y + 19}" text-anchor="end">${esc(meta.icon)}</text>
      <text class="node-label" x="${position.x + 10}" y="${position.y + 20}">${esc(line1)}</text>
      <text class="node-label" x="${position.x + 10}" y="${position.y + 33}">${esc(line2)}</text>
      <text class="node-id" x="${position.x + 10}" y="${position.y + 47}">${esc(node.id)}</text>
      <text class="node-attempt" x="${position.x + position.w - 9}" y="${position.y + 47}" text-anchor="end">${esc(attempt)}</text>
    </g>`;
  }

  const graph = document.getElementById("graph");
  graph.setAttribute("viewBox", `0 0 ${width} ${height}`);
  graph.style.width = `${Math.round(width * state.zoom)}px`;
  graph.style.height = `${Math.round(height * state.zoom)}px`;
  graph.innerHTML = svg;
  document.getElementById("zoom-label").textContent = `${Math.round(state.zoom * 100)}%`;
}

function shortServiceId(serviceId) {
  return String(serviceId || "").replace(/^snapshot\.daily\.test_plan\d+_case\d+_/, "");
}

function renderSnapshot(side, snapshot) {
  const labels = {failed: "失败", running: "运行中", waiting: "等待", succeeded: "完成",
    inconclusive: "待确认", not_created: "未创建"};
  const status = snapshot?.status || "not_created";
  const title = [snapshot?.service_id, snapshot?.reason].filter(Boolean).join("\n");
  return `<div class="snapshot-row snapshot-${esc(status)}" title="${esc(title)}">
    <div class="snapshot-head"><span class="snapshot-side">${esc(side)}</span><span>${esc(labels[status] || status)}</span></div>
    <div class="snapshot-stage">${esc(snapshot?.stage || (status === "not_created" ? "等待进入 Snapshot" : "Snapshot 阶段未知"))}</div>
    ${snapshot?.service_id || snapshot?.deployment_id ? `<div class="snapshot-service">${esc(shortServiceId(snapshot.service_id) || `deployment ${snapshot.deployment_id || "—"}`)}</div>` : ""}
    ${cleanText(snapshot?.reason) ? `<div class="snapshot-reason">${esc(excerpt(snapshot.reason, 220))}</div>` : ""}
  </div>`;
}

function planJobsForModel(plan, modelKey) {
  return (plan?.jobs || []).filter(job =>
    String(job.model_case_id ?? job.model_key ?? "") === String(modelKey));
}

function snapshotAcceptanceForJob(plan, model, job) {
  const entries = plan?.snapshot_acceptance?.models || [];
  const entry = entries.find(item =>
    String(item.model_case_id) === String(model.model_key) &&
    (item.job_id == null || String(item.job_id) === String(job?.job_id)));
  const sides = ["test", "baseline"].map(side => job?.snapshots?.[side]?.status || "missing");
  const directSuccess = sides.every(status => status === "succeeded");
  if (entry && entry.observed_jobs !== 1) {
    return {accepted: false, label: "验收未确认", hint: entry.reason || "同一模型有多个 Job", entry};
  }
  if (entry) {
    return {
      accepted: !!entry.accepted,
      label: entry.accepted ? "Snapshot 通过" : "Snapshot 未完成",
      hint: entry.accepted ? "test + baseline 均 succeeded" : (entry.reason || "等待两侧 Snapshot succeeded"),
      entry,
    };
  }
  return {
    accepted: directSuccess,
    label: directSuccess ? "双侧 Snapshot 完成" : "Snapshot 未完成",
    hint: directSuccess ? "直接状态证据；全批覆盖以 acceptance 为准" : "等待两侧 Snapshot succeeded",
    entry: null,
  };
}

function snapshotVerdict(snapshot, job) {
  if (snapshot.accepted) return {status: "snapshot_passed", label: "Snapshot 通过"};
  const sides = ["test", "baseline"].map(side => job?.snapshots?.[side]);
  const statuses = sides.map(side => side?.status || "missing");
  if (statuses.includes("failed")) return {status: "snapshot_failed", label: "Snapshot 失败"};
  if (["failed", "stopped", "inconclusive"].includes(job?.category)) {
    const untouched = statuses.every(status => ["not_created", "missing", "pending"].includes(status)) &&
      sides.every(side => !cleanText(side?.stage));
    const failureText = `${jobStageText(job)} ${(job?.failure_reasons || []).join(" ")} ${job?.reason || ""}`;
    const snapshotFailure = !untouched && /snapshot|快照|bernard|tos/i.test(failureText) &&
      !/pilot\s*diff|31000009/i.test(failureText);
    return snapshotFailure
      ? {status: "snapshot_failed", label: "Snapshot 失败"}
      : untouched
        ? {status: "snapshot_not_entered", label: "未进入 Snapshot"}
        : {status: "snapshot_incomplete", label: "Snapshot 未完成"};
  }
  if (job) return {status: "snapshot_running", label: "Snapshot 执行中"};
  return {status: "snapshot_waiting", label: "等待 Snapshot"};
}

function diagnosesForJob(model, job, plan) {
  const rows = [
    ...(model?.data?.agent_diagnoses || []),
    ...(plan?.diagnostics || []),
  ];
  const matching = rows.filter(diagnosis => {
    if (String(diagnosis.model_case_id ?? model?.model_key ?? "") !== String(model?.model_key)) return false;
    return diagnosis.plan_job_id == null || diagnosis.plan_job_id === "" ||
      String(diagnosis.plan_job_id) === String(job?.job_id);
  });
  const seen = new Set();
  return matching.filter(diagnosis => {
    const key = `${diagnosis.plan_job_id}:${diagnosis.updated_at || diagnosis.created_at || ""}:${diagnosis.status}:${diagnosis.summary || diagnosis.root_cause || ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function jobStageText(job) {
  if (!job) return "尚未读取 Plan Job";
  return `${job.assert_id ? `#${job.assert_id} ` : ""}${job.assert_label || job.progress_text || job.status_text || "阶段未知"}`;
}

function laterJobState(job, snapshot) {
  if (!job) return {status: "waiting", label: "等待 Job"};
  const failed = ["failed", "stopped", "inconclusive"].includes(job.category);
  const pilotTouched = !!(job.pilot_diff_job_id || job.pilot_diff_url ||
    /pilot\s*diff|采样请求不足|31000009|预估分/i.test(`${jobStageText(job)} ${job.reason || ""}`));
  if (snapshot.accepted) {
    if (job?.pilot_assertion?.status === "success") {
      return failed
        ? {status: "failed", label: "#45 Pilot 断言通过 · 后续 Job 失败；数值/Perf 未判定"}
        : {status: "success", label: "#45 Pilot 断言通过 · 数值/Perf 未单独验收"};
    }
    if (failed) return {status: "failed", label: pilotTouched ? "Snapshot 后 · Pilot Diff / 后续失败" : "Snapshot 后 · 后续 Job 失败"};
    if (job.category === "successful") return {status: "success", label: "Plan Job 成功 · Pilot/Perf 未单独验收"};
    return {status: "running", label: "Snapshot 已完成 · 后续仍在执行"};
  }
  if (failed) return {status: "failed", label: "Job 失败 · Snapshot 未完成"};
  if (pilotTouched) return {status: "running", label: "Pilot Diff 执行中"};
  if (job.category === "successful") return {status: "success", label: "Job 成功"};
  return {status: "running", label: "前置阶段执行中"};
}

function renderModelStatusGraph() {
  const container = document.getElementById("graph-model-board");
  const plan = currentPlanProgress();
  if (!plan || !state.detail.models.length && !plan.jobs.length) {
    container.classList.add("hidden");
    container.innerHTML = "";
    return;
  }
  container.classList.remove("hidden");
  const rows = [];
  const renderedJobs = new Set();
  const addRow = (model, job) => {
    const key = planJobKey(job || {model_case_id: model.model_key});
    if (job && renderedJobs.has(key)) return;
    if (job) renderedJobs.add(key);
    const snapshot = snapshotAcceptanceForJob(plan, model, job);
    const verdict = snapshotVerdict(snapshot, job);
    const later = laterJobState(job, snapshot);
    const diagnoses = diagnosesForJob(model, job, plan);
    const diagnosis = diagnoses[diagnoses.length - 1];
    const diagnosisLabels = {
      queued: "排队中", running: "Agent 分析中", completed: "Agent 已完成",
      failed: "Agent 失败", interrupted: "Agent 中断", short_conclusion: "前置失败 · 简短结论",
    };
    const agent = diagnosis
      ? `<span class="board-agent-status status-${esc(diagnosis.status || "unknown")}">${esc(diagnosisLabels[diagnosis.status] || diagnosis.status)}</span>
         <div class="board-agent-copy" title="${esc(cleanText(diagnosis.summary || diagnosis.root_cause))}">${esc(excerpt(cleanText(diagnosis.summary || diagnosis.root_cause), 150) || "等待结构化结论")}</div>
         ${diagnosis.evidence_artifact_id ? `<a href="/api/artifacts/${esc(diagnosis.evidence_artifact_id)}" target="_blank" rel="noreferrer">证据 JSON</a>` : ""}`
      : job?.agent_diagnosis_required
        ? '<span class="board-agent-status status-queued">等待 Agent 派发</span>'
        : '<span class="board-agent-empty">—</span>';
    const side = name => {
      const data = job?.snapshots?.[name];
      const status = data?.status || "not_created";
      const label = {succeeded: "完成", running: "运行中", failed: "失败", not_created: "未创建",
        pending: "等待", missing: "缺失", inconclusive: "待确认"}[status] || status;
      const title = [data?.stage, data?.reason, data?.service_id].filter(Boolean).join("\n");
      return `<div class="board-snapshot-side board-snapshot-${esc(status)}" title="${esc(title)}">
        <span>${name}</span><b>${esc(label)}</b><small>${esc(data?.stage || "—")}</small></div>`;
    };
    const reason = [...new Set((job?.failure_reasons || []).map(cleanText).filter(Boolean))]
      .join("；") || cleanText(job?.reason);
    const modelNameText = model.model_name || job?.name || `model config ${model.model_key}`;
    rows.push(`<article class="model-board-row" data-graph-model="${esc(model.model_key)}" data-plan-job="${esc(job?.job_id || "")}" data-snapshot-accepted="${snapshot.accepted}">
      <div class="board-model">
        <div class="model-name" title="${esc(modelNameText)}">#${esc(model.model_key)} · ${esc(modelNameText)}</div>
        <div class="cell-sub">${esc([model.region, model.hardware, model.bu].filter(Boolean).join(" · "))}</div>
        <div class="cell-sub">${job ? `Job ${esc(job.job_id || "—")} · ${esc(cleanText(job.status_text) || job.category || "状态未知")}` : "等待 Plan Job"}
          <button class="row-link" data-open-plan-poll="${esc(job?.job_id || "")}">原始输出</button></div>
      </div>
      <div class="board-verdict" title="${esc(snapshot.hint)}">
        ${statusPill(verdict.status)}
        <div class="cell-sub">${esc(snapshot.accepted ? "本轮验收完成" : excerpt(snapshot.hint, 72))}</div>
      </div>
      ${side("test")}
      ${side("baseline")}
      <div class="board-progress">
        <div class="board-stage">${esc(jobStageText(job))}</div>
        <div class="board-later status-${esc(later.status)}">${esc(later.label)}</div>
        ${reason ? `<div class="board-reason ${["failed", "stopped"].includes(job?.category) ? "status-failed" : ""}" title="${esc(reason)}">${esc(excerpt(reason, 180))}</div>` : ""}
        ${job?.pilot_diff_job_id ? `<div class="cell-sub">Diff ${esc(job.pilot_diff_job_id)} ${externalLink(job.pilot_diff_url, "打开")}</div>` : ""}
      </div>
      <div class="board-agent">${agent}</div>
    </article>`);
  };
  for (const model of state.detail.models) {
    const jobs = planJobsForModel(plan, model.model_key);
    if (!jobs.length) addRow(model, null);
    for (const job of jobs) addRow(model, job);
  }
  for (const job of plan.jobs) {
    if (renderedJobs.has(planJobKey(job))) continue;
    const key = String(job.model_case_id ?? "");
    addRow({model_key: key, model_name: job.name || `model config ${key}`, data: {}}, job);
  }
  container.innerHTML = `
    <div class="model-board-heading">
      <div><h2>全部模型 · 同一计算图视图</h2><p>每个 Case / Job 一行；Snapshot 验收与后续 Pilot Diff、Plan Job 状态分开显示。点击“原始输出”查看完整 plan_poll。</p></div>
      <span class="model-board-count">${state.detail.models.length} models · ${plan.jobs.length} jobs</span>
    </div>
    <div class="model-board-grid model-board-columns" aria-hidden="true">
      <span>模型 / Plan Job</span><span>本轮 Snapshot</span><span>test</span><span>baseline</span><span>当前阶段 / 后续结果</span><span>真实 Agent</span>
    </div>
    <div class="model-board-rows">${rows.join("")}</div>`;
}

function renderModels() {
  const body = document.getElementById("models-body");
  const plan = currentPlanProgress();
  const jobsForModel = model => (plan?.jobs || []).filter(job =>
    String(job.model_case_id ?? job.model_key ?? "") === String(model.model_key));
  const renderJob = (model, job) => {
    const ext = model.external || {};
    const commit = ext.forge_commit_id || model.data?.discovered?.package || "—";
    const caseIds = ext.case_info_id ? `${ext.case_info_id} / ${ext.model_case_id || model.model_key}` : `— / ${model.model_key}`;
    const planId = ext.plan_id || plan?.plan_id || "—";
    const current = model.data?.current_node || "—";
    const failures = job ? [...new Set((job.failure_reasons || []).map(cleanText).filter(Boolean))] : [];
    const mainReason = job ? cleanText(job.reason) : "";
    const showMain = mainReason && !failures.includes(mainReason) ? mainReason : "";
    const stage = job
      ? `${job.assert_id ? `#${job.assert_id} ` : ""}${job.assert_label || job.progress_text || job.status_text || "阶段未知"}`
      : "尚未读取 Plan Job";
    const snapshots = job?.snapshots || {};
    const snapshotHtml = ["test", "baseline"].map(side => renderSnapshot(side, snapshots[side])).join("");
    const allDiagnoses = model.data?.agent_diagnoses || [];
    const matchingDiagnoses = job
      ? allDiagnoses.filter(d => d.plan_job_id == null || String(d.plan_job_id) === String(job.job_id))
      : allDiagnoses;
    const diagnosis = matchingDiagnoses[matchingDiagnoses.length - 1];
    const agentLabels = {queued: "已排队", running: "Agent 分析中", completed: "Agent 已完成",
      failed: "Agent 失败", interrupted: "已中断，待重跑", short_conclusion: "浅层失败 · 简短结论"};
    const diagnosisHtml = diagnosis ? `<div class="agent-diagnosis agent-${esc(diagnosis.status || "unknown")}">
      <div class="agent-diagnosis-head"><b>${diagnosis.status === "short_conclusion" ? "前置失败 · 简短结论（未启动深度 Agent）" : `Agent · ${esc(agentLabels[diagnosis.status] || diagnosis.status)}`}</b>
      ${diagnosis.status === "short_conclusion" ? "<span>未做根因判定</span>" : diagnosis.root_cause_verified ? '<span class="agent-verified">Agent 标记已验证 · 待复核引用</span>' : '<span>根因未验证</span>'}</div>
      <div>${esc(excerpt(cleanText(diagnosis.summary || diagnosis.root_cause), 500))}</div>
      ${Array.isArray(diagnosis.evidence_refs) && diagnosis.evidence_refs.length ? `<div class="agent-refs">证据引用 ${diagnosis.evidence_refs.length} 条${diagnosis.confidence ? ` · 置信度 ${esc(diagnosis.confidence)}` : ""}</div>` : ""}
      ${diagnosis.evidence_artifact_id ? `<a href="/api/artifacts/${esc(diagnosis.evidence_artifact_id)}" target="_blank" rel="noreferrer">只读证据 JSON</a>` : ""}
    </div>` : (job?.agent_diagnosis_required ? `<div class="agent-diagnosis agent-queued"><b>Agent · 等待首次轮询派发</b></div>` : "");
    const rowClass = failures.length ? "row-has-failure" : "";
    const jobStatus = job?.category === "successful" ? "success" : (job?.category || model.status);
    const snapshot = snapshotAcceptanceForJob(plan, model, job);
    const verdict = snapshotVerdict(snapshot, job);
    const later = laterJobState(job, snapshot);
    const goal = plan?.snapshot_acceptance?.acceptance_goal || "snapshot";
    const primaryStatus = snapshot.accepted && ["snapshot", "pilot"].includes(goal)
      ? (goal === "pilot" && job?.pilot_assertion?.status === "success"
        ? "pilot_passed" : verdict.status)
      : jobStatus;
    const forgeId = ext.job_forge_id || job?.job_forge_id;
    const retry = plan?.retry_ledger?.[String(job?.model_case_id || model.model_key)];
    const retryLabel = retry
      ? `重试 ${retry.retries_used}/${retry.max_retries} · 代码代次 ${retry.code_generation}${retry.code_fix_required_for_more_retries ? " · 需 TMM 修复重置" : ""}`
      : `本地轮次 #${model.iteration || 1}`;
    return `<tr class="${rowClass}" data-model-case="${esc(model.model_key)}" data-plan-job="${esc(job?.job_id || "")}">
      <td><div class="model-name">${esc(model.model_name)}</div><div class="model-key">${esc(model.region)} · ${esc(model.hardware)} · ${esc(model.bu)}</div></td>
      <td>${statusPill(primaryStatus)}<div class="cell-sub">${job ? `Plan Job ${esc(job.job_id || "—")} · ${esc(cleanText(job.status_text) || job.category || "状态未知")}` : "Job 未就绪"}</div><div class="cell-sub status-${esc(later.status)}">${esc(later.label)}</div></td>
      <td class="mono">${esc(retryLabel)}</td>
      <td class="mono">${esc(commit)}<div class="cell-sub">主表 / config · ${esc(caseIds)}</div></td>
      <td class="mono">${plan && safeHttpUrl(plan.plan_url) ? externalLink(plan.plan_url, `Plan ${planId}`) : esc(planId)}<div class="cell-sub">${esc(forgeId ? `Forge ${forgeId}` : "")}</div></td>
      <td><button class="row-link" data-inspect-model="${esc(model.model_key)}">${esc(current)} →</button></td>
      <td class="progress-cell">
        <div class="assert-stage">${esc(stage)}</div>
        ${showMain ? `<div class="job-reason">${esc(excerpt(showMain, 300))}</div>` : ""}
        ${failures.map(reason => `<div class="job-reason job-reason-failed">${esc(excerpt(reason, 300))}</div>`).join("")}
        ${diagnosisHtml}
        ${job?.pilot_assertion?.observed ? `<div class="cell-sub">#45 Pilot Diff：${esc(job.pilot_assertion.status)}${job.pilot_assertion.reason ? ` · ${esc(excerpt(cleanText(job.pilot_assertion.reason), 240))}` : ""}</div>` : ""}
        ${job?.pilot_diff_job_id ? `<div class="cell-sub">Diff ${esc(job.pilot_diff_job_id)} ${externalLink(job.pilot_diff_url, "打开")}</div>` : ""}
        ${!job ? `<div class="cell-sub">${esc((model.data?.job_status || []).join(", ") || "等待 plan_poll")}</div>` : ""}
      </td>
      <td class="snapshot-cell">${job ? snapshotHtml : '<span class="cell-sub">等待 Job 后读取双侧 Snapshot</span>'}</td>
    </tr>`;
  };

  if (!state.detail.models.length && !(plan?.jobs || []).length) {
    const selection = state.detail.run.config?.real_plan?.selection ||
      nodeRow("integration_preflight", "batch")?.output?.selection;
    const scopeLabel = selection?.source === "mfu"
      ? `MFU ${String(selection.hardware || "").toUpperCase()} Top ${selection.top_n}`
      : selection?.source === "online"
        ? `在线模型 ${selection.model_name}`
        : `集合 ${nodeRow("integration_preflight", "batch")?.output?.collection_id || 139}`;
    body.innerHTML = `<tr><td colspan="8" class="cell-sub" style="text-align:center;padding:28px">${esc(scopeLabel)} 尚未产生模型配置；请检查 preflight 的精确 scope readback。</td></tr>`;
    return;
  }

  const rows = [];
  const matchedJobKeys = new Set();
  for (const model of state.detail.models) {
    const jobs = jobsForModel(model);
    if (!jobs.length) {
      rows.push(renderJob(model, null));
      continue;
    }
    for (const job of jobs) {
      matchedJobKeys.add(planJobKey(job));
      rows.push(renderJob(model, job));
    }
  }
  // Never silently omit a returned Job because its model projection is absent.
  for (const job of plan?.jobs || []) {
    if (matchedJobKeys.has(planJobKey(job))) continue;
    const key = String(job.model_case_id ?? "");
    rows.push(renderJob({
      model_key: key,
      model_name: job.model_name || `model config ${key || "—"}`,
      region: job.region || "", hardware: job.hardware || "", bu: job.bu || "",
      status: job.category || "running", iteration: 1, external: {}, data: {},
    }, job));
  }
  body.innerHTML = rows.join("");
}

function renderEvents() {
  const events = [...state.detail.events].reverse();
  document.getElementById("event-list").innerHTML = events.map(event => `
    <div class="event-row">
      <span class="event-time">${esc(fmtTime(event.ts))}</span>
      <span class="event-kind">${esc(event.kind)}</span>
      <span class="event-message">${esc(event.message)}</span>
      <span class="event-scope">${esc(event.scope_key || event.node_id || "")}</span>
      ${event.data ? `<div class="event-data">${esc(pretty(event.data))}</div>` : ""}
    </div>
  `).join("") || `<p class="hint">暂无事件。</p>`;
}

function scopeForNode(nodeId) {
  const graphNode = state.graph.nodes.find(n => n.id === nodeId);
  if (graphNode?.scope === "batch") return "batch";
  if (state.scope !== "__overview__") return state.scope;
  const rows = state.detail.nodes.filter(n => n.node_id === nodeId && n.scope_key !== "batch");
  const preferred = rows.find(n => ["failed", "blocked", "waiting_approval", "running"].includes(n.status)) || rows[0];
  return preferred?.scope_key || state.detail.models[0]?.model_key || "batch";
}

async function openNode(nodeId, scope) {
  state.selectedNode = {id: nodeId, scope};
  state.inspectorSignature = null;
  document.getElementById("inspector").classList.remove("hidden");
  renderGraph();
  await renderInspector(true);
}

function maybeRefreshInspector() {
  if (!state.selectedNode) return;
  const row = nodeRow(state.selectedNode.id, state.selectedNode.scope);
  const signature = row ? JSON.stringify([row.status, row.attempt, row.updated_at]) : "missing";
  if (signature !== state.inspectorSignature) renderInspector(false);
}

async function renderInspector(loadAttempts) {
  const selected = state.selectedNode;
  if (!selected || !state.detail) return;
  const graphNode = state.graph.nodes.find(n => n.id === selected.id);
  const row = nodeRow(selected.id, selected.scope);
  if (!graphNode) return;
  const meta = statusMeta(row?.status || "waiting");
  state.inspectorSignature = JSON.stringify([row?.status, row?.attempt, row?.updated_at]);
  document.getElementById("inspector-phase").textContent = `${graphNode.phase} · ${graphNode.skill}`;
  document.getElementById("inspector-title").textContent = graphNode.label;
  document.getElementById("inspector-id").textContent = graphNode.id;
  const artifacts = state.detail.artifacts.filter(a => a.node_id === selected.id && a.scope_key === selected.scope);
  const approval = state.detail.approvals.find(a => a.node_id === selected.id && a.scope_key === selected.scope);
  document.getElementById("inspector-body").innerHTML = `
    <div class="inspector-section">
      ${statusPill(row?.status || "waiting")}
      <p style="margin-top:9px">${esc(graphNode.description || "")}</p>
    </div>
    <div class="inspector-section">
      <h3>Execution</h3>
      <dl class="kv">
        <dt>scope</dt><dd>${esc(selected.scope)}</dd>
        <dt>attempt</dt><dd>${row?.attempt || 0}</dd>
        <dt>effect</dt><dd>${esc(graphNode.effect)}</dd>
        <dt>contract</dt><dd>${esc(graphNode.contract || "—")}</dd>
        <dt>updated</dt><dd>${esc(row?.updated_at || "—")}</dd>
      </dl>
      ${row?.error ? `<pre class="status-failed">${esc(row.error)}</pre>` : ""}
    </div>
    ${approval ? `<div class="inspector-section"><h3>Approval</h3><dl class="kv"><dt>status</dt><dd>${esc(approval.status)}</dd><dt>request hash</dt><dd>${esc(approval.request_hash)}</dd><dt>decision</dt><dd>${esc(approval.decision_digest || "—")}</dd></dl></div>` : ""}
    <div class="inspector-section"><h3>Output</h3><pre>${esc(pretty(row?.output))}</pre></div>
    <div class="inspector-section"><h3>Artifacts</h3>
      ${artifacts.length ? artifacts.map(a => `<a class="artifact-link" href="/api/artifacts/${esc(a.id)}" target="_blank" rel="noreferrer">${esc(a.name)} · ${esc(a.sha256.slice(0, 12))}</a>`).join("") : '<p>暂无产物。</p>'}
    </div>
    <div class="inspector-section"><h3>Attempt journal</h3><div id="attempt-list"><p class="hint">加载中…</p></div></div>
  `;
  if (loadAttempts !== false) await loadAttemptsForNode();
}

async function loadAttemptsForNode() {
  const selected = state.selectedNode;
  if (!selected) return;
  try {
    const query = new URLSearchParams({scope: selected.scope});
    const body = await api(`/api/runs/${encodeURIComponent(state.runId)}/nodes/${encodeURIComponent(selected.id)}/attempts?${query}`);
    if (!state.selectedNode || state.selectedNode.id !== selected.id || state.selectedNode.scope !== selected.scope) return;
    const container = document.getElementById("attempt-list");
    if (!container) return;
    container.innerHTML = body.attempts.length ? body.attempts.map(attempt => `
      <div class="attempt">
        <div class="attempt-head"><strong>#${attempt.attempt} · iteration ${attempt.iteration}</strong>${statusPill(attempt.status)}</div>
        <div class="attempt-meta">${esc(fmtTime(attempt.started_at))} · exit ${esc(attempt.exit_code ?? "—")} · idem ${esc((attempt.idempotency_key || "").slice(0, 24))}</div>
        <div class="attempt-meta">input sha ${esc((attempt.input_hash || "").slice(0, 20))} · output sha ${esc((attempt.output_hash || "").slice(0, 20))}</div>
        ${attempt.log_path ? `<a class="artifact-link" href="/api/attempts/${attempt.id}/log" target="_blank" rel="noreferrer">打开完整日志 ↗</a>` : ""}
      </div>
    `).join("") : '<p class="hint">尚未执行。</p>';
  } catch (error) {
    toast(error.message);
  }
}

function renderContracts() {
  if (!state.contracts) return;
  const skills = state.contracts.skills || [];
  const commands = skills.flatMap(s => s.commands || []);
  const gaps = state.contracts.unverified_contracts || [];
  document.getElementById("contract-summary").innerHTML = `
    <span class="contract-chip"><strong>${skills.length}</strong> skill / source</span>
    <span class="contract-chip"><strong>${commands.length}</strong> command / API contract</span>
    <span class="contract-chip"><strong>${commands.filter(c => c.write).length}</strong> gated write / build</span>
    <span class="contract-chip"><strong>${gaps.length}</strong> live gap</span>
    <span class="contract-chip">inventory v${esc(state.contracts.schema_version)}</span>
  `;
  document.getElementById("contract-list").innerHTML = skills.map(skill => `
    <article class="contract-card">
      <div class="contract-card-head">
        <div><h3>${esc(skill.name)}</h3><div class="contract-skill">${esc(skill.source || "")} ${esc(skill.version || "")}</div></div>
        <span class="tag ${skill.verified === true ? "verified" : "warning"}">${skill.verified === true ? "入口已核实" : (skill.verified === "partial" ? "部分核实 · 见缺口" : "待实测")}</span>
      </div>
      <p>${esc(skill.purpose || "")}</p>
      ${(skill.commands || []).map(command => `
        <div class="contract-meta">
          <span class="tag">${esc(command.node || command.nodes || "shared")}</span>
          <span class="tag ${command.write ? "warning" : "verified"}">${command.write ? "write / build · gate" : "read / local"}</span>
          ${esc(command.method || command.id || "")}
        </div>
        <pre>${esc(command.argv ? command.argv.join(" ") : (command.endpoint || command.command || pretty(command)))}</pre>
        ${command.note ? `<p>${esc(command.note)}</p>` : ""}
      `).join("")}
      ${(skill.gaps || []).length ? `<p class="status-waiting_approval">待核实：${esc(skill.gaps.join("；"))}</p>` : ""}
    </article>
  `).join("");
}

function setTab(tab) {
  state.tab = tab;
  document.querySelectorAll(".tab").forEach(button => button.classList.toggle("active", button.dataset.tab === tab));
  document.querySelectorAll(".tab-panel").forEach(panel => panel.classList.add("hidden"));
  document.getElementById(`tab-${tab}`).classList.remove("hidden");
  if (tab === "contracts") renderContracts();
  if (tab === "graph") requestAnimationFrame(() => {
    if (state.zoom === 1) fitGraph();
  });
}

function fitGraph() {
  const scroll = document.getElementById("graph-scroll");
  if (!state.graph || !scroll.clientWidth) return;
  const {width: fullWidth} = graphLayout();
  state.zoom = Math.max(0.3, Math.min(1.15, (scroll.clientWidth - 24) / fullWidth));
  renderGraph();
}

document.addEventListener("click", async event => {
  const runButton = event.target.closest("[data-run-id]");
  if (runButton) { await selectRun(runButton.dataset.runId); return; }
  const planPollButton = event.target.closest("[data-open-plan-poll]");
  if (planPollButton) { await openNode("plan_poll", "batch"); return; }
  const node = event.target.closest("[data-node-id]");
  if (node) { await openNode(node.dataset.nodeId, scopeForNode(node.dataset.nodeId)); return; }
  const modelButton = event.target.closest("[data-inspect-model]");
  if (modelButton) {
    state.scope = modelButton.dataset.inspectModel;
    document.getElementById("scope-select").value = state.scope;
    renderGraph();
    const first = state.graph.nodes.find(n => n.scope === "model" &&
      nodeRow(n.id, state.scope)?.status === "running") || state.graph.nodes.find(n => n.scope === "model");
    if (first) await openNode(first.id, state.scope);
    return;
  }
  const approvalButton = event.target.closest("[data-approval]");
  if (approvalButton) {
    const {approval, decision} = approvalButton.dataset;
    const evidence = document.getElementById(`evidence-${approval}`)?.value || "reviewed in local UI";
    approvalButton.disabled = true;
    try {
      await api(`/api/runs/${encodeURIComponent(state.runId)}/approvals/${encodeURIComponent(approval)}`, {
        method: "POST", body: JSON.stringify({decision, actor: "local-reviewer", evidence}),
      });
      toast(decision === "approve" ? "已批准，节点恢复执行" : "已拒绝，run 停止");
      await refreshDetail();
    } catch (error) { toast(error.message); approvalButton.disabled = false; }
    return;
  }
  const tab = event.target.closest("[data-tab]");
  if (tab) setTab(tab.dataset.tab);
});

function updateModelSourceControls() {
  const source = document.getElementById("model-source").value;
  document.getElementById("mfu-controls").classList.toggle("hidden", source !== "mfu");
  document.getElementById("online-controls").classList.toggle("hidden", source !== "online");
}

document.getElementById("model-source").addEventListener("change", updateModelSourceControls);

document.getElementById("new-run").addEventListener("click", async () => {
  const button = document.getElementById("new-run");
  button.disabled = true;
  try {
    const real = state.graph.id === "serving-plan";
    const scenario = real ? "lts19" : document.getElementById("scenario").value;
    const payload = {scenario};
    if (real) {
      const source = document.getElementById("model-source").value;
      const goal = document.getElementById("acceptance-goal").value;
      const testTemplate = {
        snapshot: document.getElementById("snapshot-template").value,
        pilot: document.getElementById("pilot-template").value,
      };
      const selection = source === "mfu"
        ? {
            source,
            hardware: document.getElementById("mfu-hardware").value,
            top_n: Number(document.getElementById("mfu-top-n").value),
          }
        : {
            source,
            model_name: document.getElementById("online-model-name").value.trim(),
            hardware: document.getElementById("online-hardware").value,
          };
      if (source === "mfu" && (!Number.isInteger(selection.top_n) ||
          selection.top_n < 1 || selection.top_n > 50)) {
        throw new Error("MFU Top N 必须是 1–50 的整数");
      }
      if (source === "online" && !/^[A-Za-z0-9_.-]{1,256}$/.test(selection.model_name)) {
        throw new Error("请输入 1–256 位完整在线模型名，仅允许字母、数字、点、下划线和连字符");
      }
      payload.config = {real_plan: {
        acceptance_goal: goal,
        selection,
        test_template: testTemplate,
      }};
    }
    const body = await api("/api/runs", {method: "POST", body: JSON.stringify(payload)});
    state.runId = null;
    await refreshRuns();
    await selectRun(body.run_id);
    toast(real
      ? "目标与模型选择已冻结；只读 preflight 后停在第一次确认"
      : `已创建 ${scenario} mock run`);
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});

document.getElementById("scope-select").addEventListener("change", event => {
  state.scope = event.target.value;
  state.selectedNode = null;
  document.getElementById("inspector").classList.add("hidden");
  renderGraph();
});
document.getElementById("inspector-close").addEventListener("click", () => {
  state.selectedNode = null;
  document.getElementById("inspector").classList.add("hidden");
  renderGraph();
});
document.getElementById("refresh-runs").addEventListener("click", refreshRuns);
document.getElementById("zoom-in").addEventListener("click", () => { state.zoom = Math.min(2, state.zoom + .1); renderGraph(); });
document.getElementById("zoom-out").addEventListener("click", () => { state.zoom = Math.max(.3, state.zoom - .1); renderGraph(); });
document.getElementById("zoom-reset").addEventListener("click", fitGraph);
document.getElementById("theme-toggle").addEventListener("click", () => {
  const current = document.documentElement.dataset.theme ||
    (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.documentElement.dataset.theme = current === "dark" ? "light" : "dark";
  localStorage.setItem("inference-flow-theme", document.documentElement.dataset.theme);
});

const savedTheme = localStorage.getItem("inference-flow-theme");
if (savedTheme) document.documentElement.dataset.theme = savedTheme;

const sidebarToggle = document.getElementById("sidebar-toggle");
function setSidebarCollapsed(collapsed, persist = true) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  sidebarToggle.setAttribute("aria-expanded", String(!collapsed));
  sidebarToggle.title = collapsed ? "显示侧边栏" : "隐藏侧边栏";
  sidebarToggle.setAttribute("aria-label", sidebarToggle.title);
  if (persist) localStorage.setItem("inference-flow-sidebar", collapsed ? "collapsed" : "expanded");
  requestAnimationFrame(() => {
    if (state.tab === "graph" && state.zoom === 1) fitGraph();
  });
}
sidebarToggle.addEventListener("click", () => {
  setSidebarCollapsed(!document.body.classList.contains("sidebar-collapsed"));
});
setSidebarCollapsed(localStorage.getItem("inference-flow-sidebar") === "collapsed", false);

async function init() {
  try {
    [state.graph, state.contracts] = await Promise.all([
      api("/api/graph"), api("/api/contracts"),
    ]);
    if (state.graph.id === "serving-plan") {
      document.getElementById("new-run-label").textContent = "触发新的测试 · 真实 PLAN";
      document.getElementById("mock-run-controls").classList.add("hidden");
      document.getElementById("real-run-controls").classList.remove("hidden");
      document.getElementById("new-run").textContent = "创建预检并冻结目标";
      document.getElementById("new-run-hint").textContent = "先实时发现并精确冻结模型 scope；第一次确认后生成 resolved preview，第二次确认前不会调用 create-task-new。不会修改共享 Case 或集合。";
      updateModelSourceControls();
    }
    await refreshRuns();
    fitGraph();
    setInterval(async () => { await refreshRuns(); await refreshDetail(); }, 1000);
  } catch (error) {
    toast(error.message);
  }
}

init();
