"""Graph scheduler and deterministic mock adapters."""
from __future__ import annotations

import copy
import hashlib
import json
import threading
import time
import uuid
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from typing import Any

from .store import Store, canonical, digest, new_id, now


class NodeFailure(RuntimeError):
    def __init__(self, message: str, *, terminal: bool = False):
        super().__init__(message)
        self.terminal = terminal


def validate_graph(graph: dict[str, Any]) -> None:
    nodes = graph.get("nodes", [])
    ids = [n.get("id") for n in nodes]
    if not ids or len(ids) != len(set(ids)):
        raise ValueError("graph node IDs must be non-empty and unique")
    node_map = {n["id"]: n for n in nodes}
    for node in nodes:
        if node.get("scope") not in ("batch", "model"):
            raise ValueError(f"{node['id']}: scope must be batch or model")
        if not isinstance(node.get("layer"), int):
            raise ValueError(f"{node['id']}: integer layer required")
        for condition in [node.get("when")] + node.get("when_any", []):
            if condition and condition.get("node") not in node_map:
                raise ValueError(f"{node['id']}: unknown condition node {condition.get('node')}")
    edges = graph.get("edges", [])
    indegree = {node_id: 0 for node_id in ids}
    outgoing = {node_id: [] for node_id in ids}
    for edge in edges:
        if not isinstance(edge, list) or len(edge) != 2:
            raise ValueError(f"invalid edge {edge!r}")
        source, target = edge
        if source not in node_map or target not in node_map:
            raise ValueError(f"edge references unknown node: {edge!r}")
        if source == target:
            raise ValueError(f"self edge: {source}")
        outgoing[source].append(target)
        indegree[target] += 1
    queue = [node_id for node_id, degree in indegree.items() if degree == 0]
    seen = 0
    while queue:
        source = queue.pop()
        seen += 1
        for target in outgoing[source]:
            indegree[target] -= 1
            if indegree[target] == 0:
                queue.append(target)
    if seen != len(ids):
        raise ValueError("graph edges contain a cycle; use reset_cycles for explicit retry loops")
    for reset in graph.get("reset_cycles", []):
        if reset["from"] not in node_map:
            raise ValueError(f"reset source not found: {reset['from']}")


def merge_config(base: dict[str, Any], override: dict[str, Any] | None) -> dict[str, Any]:
    if not override:
        return copy.deepcopy(base)
    out = copy.deepcopy(base)
    for key, value in override.items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = merge_config(out[key], value)
        else:
            out[key] = copy.deepcopy(value)
    return out


def get_path(value: Any, path: str) -> Any:
    current = value
    for part in path.split("."):
        if not isinstance(current, dict) or part not in current:
            return None
        current = current[part]
    return current


class Engine:
    def __init__(self, store: Store, graph: dict[str, Any], data_dir: Path,
                 default_config: dict[str, Any]):
        validate_graph(graph)
        self.store = store
        self.graph = graph
        self.default_config = copy.deepcopy(default_config)
        self.graph_hash = hashlib.sha256(canonical(graph).encode()).hexdigest()
        self.data_dir = Path(data_dir)
        self.executor = ThreadPoolExecutor(max_workers=5, thread_name_prefix="flow-node")
        self.futures: dict[Future, str] = {}
        self.future_lock = threading.Lock()
        self.wake = threading.Event()
        self.stop_event = threading.Event()
        self.thread: threading.Thread | None = None
        self.edges = graph["edges"]
        self.dependencies: dict[str, list[str]] = {node_id: [] for node_id in
                                                   (n["id"] for n in graph["nodes"])}
        for source, target in self.edges:
            self.dependencies[target].append(source)
        self.node_map = {n["id"]: n for n in graph["nodes"]}

    def start(self) -> None:
        self.store.recover_interrupted()
        self.thread = threading.Thread(target=self._loop, name="flow-scheduler", daemon=True)
        self.thread.start()

    def close(self) -> None:
        self.stop_event.set()
        self.wake.set()
        if self.thread:
            self.thread.join(timeout=3)
        self.executor.shutdown(wait=False, cancel_futures=True)

    def create_run(self, scenario: str = "success", config: dict[str, Any] | None = None,
                   run_id: str | None = None) -> str:
        cfg = merge_config(self.default_config, config)
        mode = self.default_config.get("mode", "mock")
        if mode not in ("mock", "real_plan"):
            raise ValueError(f"unsupported flow mode: {mode}")
        # A caller may not turn a reviewed mock configuration into a real one,
        # or silently turn the real Plan adapter back into mock execution.
        cfg["mode"] = mode
        if mode == "real_plan":
            if self.graph.get("id") != "serving-plan" or scenario != "lts19":
                raise ValueError("real_plan only supports scenario=lts19 with plan.json")
            from .real_plan import (DEFAULT_LTS_TEMPLATE, normalize_goal,
                                    normalize_real_run_overrides, normalize_test_template)
            if config is not None:
                config = normalize_real_run_overrides(config)
                cfg = merge_config(self.default_config, config)
                if "selection" in config["real_plan"]:
                    # Model selection is a union-tagged object, not a recursive
                    # merge: switching MFU -> online must not retain top_n.
                    cfg["real_plan"]["selection"] = copy.deepcopy(
                        config["real_plan"]["selection"])
            goal = cfg["real_plan"].get("acceptance_goal")
            if goal is not None:
                cfg["real_plan"]["acceptance_goal"] = normalize_goal(
                    goal, allow_legacy_full_plan=True)
            elif cfg["real_plan"].get("acceptance_mode") == "snapshot_only":
                # Freeze an explicit goal in every newly created run; old SQLite
                # rows without this field retain the legacy interpretation.
                cfg["real_plan"]["acceptance_goal"] = "snapshot"
            elif cfg["real_plan"].get("acceptance_mode", "full_plan") == "full_plan":
                cfg["real_plan"]["acceptance_goal"] = "full_plan"
                normalize_goal("full_plan", allow_legacy_full_plan=True)
            else:
                raise ValueError("unsupported real Plan acceptance mode")
            if cfg["real_plan"].get("selection") is not None:
                from .real_plan import normalize_selection
                cfg["real_plan"]["selection"] = normalize_selection(cfg["real_plan"]["selection"])
            configured_template = cfg["real_plan"].get("test_template")
            if configured_template is None:
                configured_template = {service: DEFAULT_LTS_TEMPLATE
                                       for service in ("snapshot", "pilot")}
            cfg["real_plan"]["test_template"] = normalize_test_template(configured_template)
        elif scenario not in ("success", "flaky", "human", "fatal", "mixed"):
            raise ValueError("unknown mock scenario")
        run_id = run_id or new_id("run_")
        self.store.create_run(run_id, scenario, self.graph, self.graph_hash, cfg)
        self.store.set_run_status(run_id, "running")
        self.wake.set()
        return run_id

    def wait_for_terminal(self, run_id: str, timeout: float = 30) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            run = self.store.get_run(run_id)
            if run and run["status"] in ("succeeded", "snapshot_succeeded", "pilot_succeeded",
                                         "failed", "partial_failed", "waiting_approval", "blocked"):
                return run
            time.sleep(0.05)
        raise TimeoutError(f"run {run_id} did not reach a terminal state")

    def _loop(self) -> None:
        while not self.stop_event.is_set():
            try:
                self._reap()
                self._schedule_all()
            except Exception as exc:  # scheduler must survive one bad run
                print(f"scheduler error: {exc!r}", flush=True)
            self.wake.wait(0.2)
            self.wake.clear()

    def _reap(self) -> None:
        with self.future_lock:
            done = [future for future in self.futures if future.done()]
            for future in done:
                run_id = self.futures.pop(future)
                try:
                    future.result()
                except Exception as exc:
                    self.store.event(run_id, "executor_error", repr(exc))
        if done:
            self.wake.set()

    def _schedule_all(self) -> None:
        with self.future_lock:
            active = len(self.futures)
        if active >= 5:
            return
        runs = self.store.db.execute(
            "SELECT id FROM runs WHERE status IN ('running','queued') ORDER BY created_at"
        ).fetchall()
        for row in runs:
            run_id = row["id"]
            self._schedule_run(run_id, 5 - active)
            with self.future_lock:
                active = len(self.futures)
            if active >= 5:
                break

    def _schedule_run(self, run_id: str, capacity: int) -> None:
        run = self.store.get_run(run_id)
        if not run:
            return
        nodes = self.store.list_nodes(run_id)
        by_key = {(n["node_id"], n["scope_key"]): n for n in nodes}
        models = self.store.list_models(run_id)
        scopes = ["batch"] + [m["model_key"] for m in models]
        submitted = 0
        for scope in scopes:
            for graph_node in self.graph["nodes"]:
                if submitted >= capacity:
                    break
                node_id = graph_node["id"]
                if graph_node.get("scope", "model") != ("batch" if scope == "batch" else "model"):
                    continue
                current = by_key.get((node_id, scope))
                if not current or current["status"] not in ("waiting", "pending"):
                    continue
                if graph_node.get("join") == "all_models":
                    if self._all_models_reported(run_id):
                        self._claim_and_submit(run_id, graph_node, scope)
                        submitted += 1
                    continue
                decision = self._dependency_decision(graph_node, scope, by_key)
                if decision == "wait":
                    continue
                if decision == "blocked":
                    self.store.update_node(run_id, node_id, scope, status="blocked",
                                           error="dependency failed or was blocked")
                    self.store.event(run_id, "node_blocked", f"{node_id} blocked by dependency",
                                     node_id, scope)
                    continue
                if decision == "skip":
                    self.store.update_node(run_id, node_id, scope, status="skipped")
                    self.store.event(run_id, "node_skipped", f"{node_id} condition false",
                                     node_id, scope)
                    continue
                self._claim_and_submit(run_id, graph_node, scope)
                submitted += 1
            if submitted >= capacity:
                break
        self._update_run_status(run_id)

    def _dependency_decision(self, node: dict[str, Any], scope: str,
                             by_key: dict[tuple[str, str], dict[str, Any]]) -> str:
        dep_statuses = []
        for dep_id in self.dependencies[node["id"]]:
            dep_graph = self.node_map[dep_id]
            if dep_graph.get("scope") == "batch" and scope != "batch":
                dep_scope = "batch"
            elif dep_graph.get("scope") == "model" and scope == "batch":
                continue
            else:
                dep_scope = scope
            dep = by_key.get((dep_id, dep_scope))
            if dep is None:
                return "wait"
            status = dep["status"]
            if status in ("pending", "waiting", "running", "queued", "waiting_approval"):
                return "wait"
            if status in ("failed", "blocked"):
                return "blocked"
            dep_statuses.append(dep)
        if not self._conditions_match(node, scope, by_key):
            return "skip"
        return "ready"

    def _conditions_match(self, node: dict[str, Any], scope: str,
                          by_key: dict[tuple[str, str], dict[str, Any]]) -> bool:
        single = [node["when"]] if node.get("when") else []
        for condition in single:
            if not self._condition_for(condition, scope, by_key):
                return False
        any_conditions = node.get("when_any", [])
        if any_conditions and not any(self._condition_for(c, scope, by_key)
                                      for c in any_conditions):
            return False
        return True

    def _condition_for(self, condition: dict[str, Any], scope: str,
                       by_key: dict[tuple[str, str], dict[str, Any]]) -> bool:
        dep_graph = self.node_map[condition["node"]]
        dep_scope = "batch" if dep_graph.get("scope") == "batch" else scope
        row = by_key.get((condition["node"], dep_scope))
        if not row or row["status"] != "success":
            return False
        output = row.get("output") or {}
        actual = get_path(output, condition.get("path", ""))
        if actual is None:
            return False
        return actual == condition.get("equals")

    def _claim_and_submit(self, run_id: str, node: dict[str, Any], scope: str) -> None:
        current = self.store.get_node(run_id, node["id"], scope)
        if not current or current["status"] not in ("pending", "waiting"):
            return
        attempt = current["attempt"] + 1
        self.store.update_node(run_id, node["id"], scope, status="running", attempt=attempt,
                               error=None)
        self.store.event(run_id, "node_started", f"{node['label']} (attempt {attempt})",
                         node["id"], scope, {"attempt": attempt})
        future = self.executor.submit(self._execute, run_id, node["id"], scope)
        with self.future_lock:
            self.futures[future] = run_id
        future.add_done_callback(lambda _: self.wake.set())

    def _context(self, run_id: str, scope: str) -> dict[str, Any]:
        rows = self.store.list_nodes(run_id, scope)
        outputs = {r["node_id"]: r.get("output") or {} for r in rows if r["status"] == "success"}
        batch_rows = self.store.list_nodes(run_id, "batch") if scope != "batch" else rows
        batch = {r["node_id"]: r.get("output") or {} for r in batch_rows
                 if r["status"] == "success" and r["scope_key"] == "batch"}
        run = self.store.get_run(run_id)
        model = self.store.get_model(run_id, scope) if scope != "batch" else None
        return {
            "run_id": run_id,
            "scenario": run["scenario"],
            "config": run["config"],
            "outputs": outputs,
            "batch": batch,
            "model": model,
            "iteration": model["iteration"] if model else 1,
        }

    def _execute(self, run_id: str, node_id: str, scope: str) -> None:
        graph_node = self.node_map[node_id]
        run = self.store.get_run(run_id)
        context = self._context(run_id, scope)
        iteration = context["iteration"]
        input_hash = digest({"node": node_id, "scope": scope, "iteration": iteration,
                             "outputs": context["outputs"], "batch": context["batch"],
                             "config": run["config"]})
        command = {
            "runner": "mock" if run["mode"] == "mock" else graph_node.get("kind"),
            "contract": graph_node.get("contract"),
            "effect": graph_node.get("effect"),
            "skill": graph_node.get("skill"),
            "node": node_id,
        }
        if graph_node.get("kind") == "command":
            command["real_command_status"] = "cataloged_not_executed_in_mock"
        idempotency_key = f"{run_id}:{node_id}:{scope}:{iteration}:{context['outputs'].get('plan_submit', {}).get('plan_id', '')}"
        attempt_id = self.store.start_attempt(run_id, node_id, scope,
                                              self.store.get_node(run_id, node_id, scope)["attempt"],
                                              iteration, command, input_hash, idempotency_key)
        log_lines = [
            f"run_id={run_id}", f"node={node_id}", f"scope={scope}",
            f"iteration={iteration}", f"mode={run['mode']}",
            ("notice=real narrow adapter; external writes occur only at plan_submit after two approvals"
             if run["mode"] == "real_plan" else
             "notice=deterministic mock execution; no remote API, build, commit, or test was called"),
        ]
        try:
            if graph_node["kind"] == "gate":
                result = self._gate_result(graph_node, context, run, scope)
            elif run["mode"] == "real_plan":
                from .real_plan import RealPlanHandler
                result = RealPlanHandler(self).handle(graph_node, context)
            else:
                result = MockHandler(self).handle(graph_node, context)
            if result.get("wait_for_approval"):
                approval = self.store.add_approval(run_id, node_id, scope, result["request"])
                log_lines.append(f"waiting_for_approval={approval['id']}")
                self._write_log(run_id, attempt_id, log_lines)
                self.store.finish_attempt(attempt_id, "waiting", 0, result,
                                          str(self._log_path(run_id, attempt_id)))
                self.store.update_node(run_id, node_id, scope, status="waiting_approval",
                                       approval_id=approval["id"])
                self.store.event(run_id, "approval_required", f"需要确认：{graph_node['label']}",
                                 node_id, scope, {"approval_id": approval["id"],
                                                  "request_hash": approval["request_hash"]})
                self.store.set_run_status(run_id, "waiting_approval")
                return
            output = {k: v for k, v in result.items() if k != "reset"}
            log_lines.append("status=success")
            log_lines.append(json.dumps(output, ensure_ascii=False, sort_keys=True)[:12000])
            log_path = self._write_log(run_id, attempt_id, log_lines)
            self.store.finish_attempt(attempt_id, "success", 0, output, str(log_path),
                                      output.get("external_ids"))
            self.store.update_node(run_id, node_id, scope, status="success", output_json=output,
                                   error=None)
            self.store.save_output(run_id, scope, node_id, output, output.get("external_ids"))
            if node_id == "mfu_top20":
                model_nodes = [n for n in self.graph["nodes"] if n.get("scope") == "model"]
                for model in output.get("models", []):
                    self.store.add_model(run_id, model["model_key"], model)
                    self.store.ensure_model_nodes(run_id, model["model_key"], model_nodes)
                self.store.event(run_id, "models_expanded",
                                 f"materialized {len(output.get('models', []))} model workflows",
                                 node_id, "batch")
            self.store.add_artifact(run_id, node_id, scope, attempt_id, "output.json", "json",
                                     self.data_dir / run_id / "artifacts" / f"{node_id}-{attempt_id}.json",
                                     (json.dumps(output, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode())
            self.store.event(run_id, "node_succeeded", f"{graph_node['label']} completed",
                             node_id, scope, self._event_summary(node_id, output))
            if scope != "batch":
                self._update_model_after_success(run_id, scope, node_id)
            reset = result.get("reset")
            if reset:
                self._advance_round(run_id, scope, reset)
        except Exception as exc:
            log_lines.append(f"status=failed\nerror={exc}")
            log_path = self._write_log(run_id, attempt_id, log_lines)
            self.store.finish_attempt(attempt_id, "failed", 1, {"error": str(exc)}, str(log_path))
            self.store.update_node(run_id, node_id, scope, status="failed", error=str(exc))
            if scope != "batch":
                self.store.update_model(run_id, scope, status="failed")
            self.store.event(run_id, "node_failed", f"{graph_node['label']}: {exc}",
                             node_id, scope, {"attempt_id": attempt_id})
        finally:
            self.wake.set()

    def _gate_result(self, node: dict[str, Any], context: dict[str, Any],
                     run: dict[str, Any], scope: str) -> dict[str, Any]:
        current = self.store.get_node(run["id"], node["id"], scope)
        approval = self.store.get_approval(current["approval_id"]) if current.get("approval_id") else None
        if approval and approval["status"] == "approved":
            return {"approved": True, "actor": approval["actor"],
                    "approval_id": approval["id"], "request_hash": approval["request_hash"],
                    "decision_digest": approval["decision_digest"]}
        request = self._gate_request(node["id"], context)
        scenario = run["scenario"]
        wait = (node["id"] == "human_intervention" or
                (node["id"] == "fix_gate" and scenario in ("human", "mixed")) or
                (run["mode"] == "real_plan" and not approval))
        if wait and not approval:
            return {"wait_for_approval": True, "request": request}
        if run["mode"] == "real_plan":
            raise ValueError(f"real gate {node['id']} requires an explicit approved decision")
        return {"approved": True, "actor": "mock-user", "evidence": "simulated approval; no remote write",
                "request_hash": digest(request), "mock": True}

    def _gate_request(self, node_id: str, context: dict[str, Any]) -> dict[str, Any]:
        keys = {
            "scope_gate": ["mfu_top20"],
            "migration_gate": ["repo_validate", "migration_tests", "torch_migrate"],
            "case_gate": ["case_prepare", "case_discover", "model_commit_env"],
            "integration_scope_gate": ["integration_preflight", "integration_draft"],
            "integration_preview_gate": ["integration_assemble", "torch_scm", "lego_scm",
                                          "model_commit_env", "collection_bind"],
            "fix_gate": ["failure_classify", "deep_diagnose", "fix_proposal"],
            "human_intervention": ["failure_classify", "report_collect"],
        }.get(node_id, [])
        return {"node": node_id, "iteration": context["iteration"],
                "scope": context["model"]["model_key"] if context["model"] else "batch",
                "snapshot": {key: context["outputs"].get(key) or context["batch"].get(key)
                             for key in keys}}

    def _write_log(self, run_id: str, attempt_id: int, lines: list[str]) -> Path:
        path = self._log_path(run_id, attempt_id)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return path

    def _log_path(self, run_id: str, attempt_id: int) -> Path:
        return self.data_dir / run_id / "logs" / f"attempt-{attempt_id}.log"

    def _event_summary(self, node_id: str, output: dict[str, Any]) -> dict[str, Any]:
        keys = ("model_name", "exists", "plan_id", "test_status", "route", "iteration",
                "case_info_id", "model_case_id", "forge_commit_id", "collection", "status",
                "models_total", "models_passed")
        return {key: output[key] for key in keys if key in output}

    def _update_model_after_success(self, run_id: str, scope: str, node_id: str) -> None:
        model = self.store.get_model(run_id, scope)
        data = model["data"]
        data["current_node"] = node_id
        report = self.store.get_node(run_id, "model_report", scope)
        status = "passed" if report and report["status"] == "success" else "running"
        self.store.update_model(run_id, scope, status=status, data_json=data)

    def _advance_round(self, run_id: str, scope: str, reset: dict[str, Any]) -> None:
        model = self.store.get_model(run_id, scope)
        iteration = model["iteration"] + 1
        self.store.update_model(run_id, scope, iteration=iteration, status="running")
        ids = self.store.reset_nodes_from_layer(run_id, scope, self.graph, reset["start_layer"])
        # The first node at/after the layer has its dependencies already satisfied.
        for node_id in ids:
            node = self.node_map[node_id]
            if int(node["layer"]) == reset["start_layer"]:
                self.store.set_node_pending(run_id, node_id, scope)
        self.store.event(run_id, "iteration_advanced", f"iteration {iteration}",
                         reset["from"], scope, {"iteration": iteration, "reset_nodes": ids})

    def _all_models_reported(self, run_id: str) -> bool:
        models = self.store.list_models(run_id)
        return bool(models) and all(m["status"] == "passed" for m in models)

    def _update_run_status(self, run_id: str) -> None:
        run = self.store.get_run(run_id)
        if not run or run["status"] not in ("running", "queued", "waiting_approval"):
            return
        nodes = self.store.list_nodes(run_id)
        if any(n["node_id"] == "final_report" and n["scope_key"] == "batch" and
               n["status"] == "success" for n in nodes):
            final = next(n for n in nodes if n["node_id"] == "final_report" and
                         n["scope_key"] == "batch" and n["status"] == "success")
            requested = (final.get("output") or {}).get("run_status")
            if run["mode"] == "real_plan" and requested in (
                    "succeeded", "snapshot_succeeded", "pilot_succeeded",
                    "failed", "partial_failed", "blocked"):
                self.store.set_run_status(run_id, requested)
                self.store.event(run_id, f"run_{requested}",
                                 f"real Plan report finished: {requested}")
            else:
                self.store.set_run_status(run_id, "succeeded")
                self.store.event(run_id, "run_succeeded", "all model reports passed")
            return
        active = [n for n in nodes if n["status"] in ("running", "pending", "queued")]
        waiting_approval = [n for n in nodes if n["status"] == "waiting_approval"]
        failed = [n for n in nodes if n["status"] in ("failed", "blocked")]
        waiting = [n for n in nodes if n["status"] == "waiting"]
        if active:
            if run["status"] != "running":
                self.store.set_run_status(run_id, "running")
            return
        if waiting_approval:
            self.store.set_run_status(run_id, "waiting_approval")
            return
        if failed and not waiting:
            status = "partial_failed" if any(m["status"] == "passed" for m in self.store.list_models(run_id)) else "failed"
            self.store.set_run_status(run_id, status,
                                      f"{len(failed)} node(s) failed or blocked; inspect first failure")
            self.store.event(run_id, "run_failed", f"run {status}")
            return
        # If only dependency-waiting nodes remain, the next scheduler pass will propagate blocks.
        if not waiting:
            self.store.set_run_status(run_id, "blocked", "no runnable nodes and no final report")

    def decide(self, run_id: str, approval_id: str, decision: str, actor: str,
               evidence: str) -> dict[str, Any]:
        approval = self.store.get_approval(approval_id)
        if not approval or approval["run_id"] != run_id:
            raise KeyError("approval not found for run")
        status = "approved" if decision == "approve" else "rejected"
        result = self.store.decide_approval(approval_id, status, actor, evidence)
        if status == "approved":
            self.store.set_run_status(run_id, "running")
        else:
            self.store.set_run_status(run_id, "failed", "approval rejected")
        self.wake.set()
        return result


class MockHandler:
    def __init__(self, engine: Engine):
        self.engine = engine
        self.store = engine.store

    def handle(self, node: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        name = node["id"]
        config = ctx["config"]
        failures = config.get("mock", {}).get("node_failures", {})
        if name in failures:
            raise NodeFailure(str(failures[name]))
        method = getattr(self, f"n_{name}", None)
        if method is None:
            return {"mock": True, "node": name, "status": "ok"}
        return method(ctx)

    @staticmethod
    def out(ctx: dict[str, Any], node: str) -> dict[str, Any]:
        return ctx["outputs"].get(node) or ctx["batch"].get(node) or {}

    @staticmethod
    def commit(ctx: dict[str, Any]) -> str:
        return MockHandler.out(ctx, "forge_compile").get("forge_commit_id", "moco-commit-missing")

    def n_mfu_fetch(self, ctx: dict[str, Any]) -> dict[str, Any]:
        mfu = ctx["config"]["mfu"]
        rows = copy.deepcopy(ctx["config"]["mock"]["models"])
        for row in rows:
            row.update({"region": ctx["config"]["template"]["region"],
                        "hardware": ctx["config"]["template"]["hardware"],
                        "runstep_name": "runtime", "partition": "moco-latest-complete"})
        return {"rows": rows, "dataset_id": mfu["dataset_id"], "app_id": mfu["app_id"],
                "dashboard_id": mfu["dashboard_id"], "window": mfu["window"],
                "query_sha256": digest({"mfu": mfu, "rows": rows}), "mock": True}

    def n_mfu_top20(self, ctx: dict[str, Any]) -> dict[str, Any]:
        mfu = ctx["config"]["mfu"]
        rows = self.out(ctx, "mfu_fetch")["rows"]
        groups: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            key = f"{row['region']} x {row['hardware']}"
            groups.setdefault(key, []).append(row)
        selected = []
        group_report = {}
        metric = mfu.get("sort_metric", "importance")
        descending = mfu.get("sort_direction", "desc") == "desc"

        def rank(item: dict[str, Any]) -> tuple[Any, ...]:
            raw = item.get(metric)
            numeric = raw if isinstance(raw, (int, float)) and not isinstance(raw, bool) else None
            # Missing/non-numeric values always sort last, in either direction.
            value = -numeric if descending and numeric is not None else numeric
            return (numeric is None, value if value is not None else 0,
                    str(item.get("model_name", "")), str(item.get("psm", "")),
                    str(item.get("runstep_name", "")))

        for key, items in groups.items():
            chosen = sorted(items, key=rank)[:int(mfu["top_n"])]
            group_report[key] = {"candidates": len(items), "selected": len(chosen),
                                  "selection_policy": mfu["selection_policy"],
                                  "sort_metric": metric,
                                  "sort_direction": mfu.get("sort_direction", "desc")}
            for item in chosen:
                selected.append({**item, "model_key": f"{item['region']}/{item['hardware']}/{item['model_name']}"})
        return {"models": selected, "groups": group_report, "models_total": len(selected),
                "selection_policy": mfu["selection_policy"],
                "sort_metric": metric, "sort_direction": mfu.get("sort_direction", "desc"),
                "calibration_warning": "Importance ordering is explicit; latest complete partition and dedupe grain still require live-adapter validation"}

    def n_repo_lookup(self, ctx: dict[str, Any]) -> dict[str, Any]:
        discovered = ctx["model"]["data"]["discovered"]
        root = ctx["config"]["model_repo"]["root"]
        path = f"{root}/models/{discovered['region'].lower()}/{discovered['model_name']}"
        return {"exists": bool(discovered.get("exists")), "path": path, "region": discovered["region"],
                "lookup": "exact_origin_model_name", "mock": True}

    def n_repo_onboard(self, ctx: dict[str, Any]) -> dict[str, Any]:
        lookup = self.out(ctx, "repo_lookup")
        return {"created": True, "path": lookup["path"], "version": "origin",
                "origin_forge_commit_id": "moco-origin-commit", "changelog": "CHANGELOG.jsonl",
                "review_required": True, "mock": True}

    def n_repo_validate(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"valid": True, "validator": "scripts/validate_spec.py", "unit_tests": {"total": 18, "passed": 18},
                "changelog_contiguous": True, "forge_provenance_checked": True, "mock": True}

    def n_torch_migrate(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"migrated": True, "migration_version": "after_01", "lego_release_required":
                bool(ctx["config"].get("scm", {}).get("lego", {}).get("required", False)),
                "changes": ["mock: replace deprecated API", "mock: preserve model-specific forward path"],
                "source_provenance_only": False, "prompt_driven": True, "mock": True}

    def n_image_pin(self, ctx: dict[str, Any]) -> dict[str, Any]:
        image = ctx["config"]["template"]["image"]
        if image.get("require_identical") and image["snapshot"] != image["pilot"]:
            raise NodeFailure("Snapshot and Pilot image references differ; resolve the template before mock run")
        return {"snapshot_image": image["snapshot"], "pilot_image": image["pilot"],
                "identical": image["snapshot"] == image["pilot"], "digest": image["digest"],
                "region": ctx["config"]["template"]["region"],
                "hardware": ctx["config"]["template"]["hardware"], "verified_by": "mock", "mock": True}

    def n_mock_run(self, ctx: dict[str, Any]) -> dict[str, Any]:
        safety = ctx["config"]["safety"]
        forbidden = safety.get("forbidden_env", {})
        for key, value in forbidden.items():
            if str(value) == "0" and ctx["config"]["template"].get("env", {}).get(key) == "0":
                raise NodeFailure(f"forbidden environment setting detected: {key}")
        return {"passed": True, "real_forward_executed": True, "compilation": "serving/runtime",
                "do_compile": "1", "unique_graphs": 3, "aotautograd_entries": 2,
                "torched_caching_precompile": safety.get("require_torch_caching_precompile", "1"),
                "forbidden_env_detected": False, "entrypoint": "mock://model/explicit-entrypoint",
                "image_digest": self.out(ctx, "image_pin")["digest"], "mock": True}

    def n_migration_tests(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"test_status": "passed", "cases_total": 12, "cases_passed": 12,
                "cases_failed": 0, "cases_not_run": 0,
                "cases": [{"id": f"moco-case-{i}", "status": "passed"} for i in range(1, 13)],
                "all_cases_executed": True, "mock": True}

    def n_repo_commit(self, ctx: dict[str, Any]) -> dict[str, Any]:
        name = ctx["model"]["model_name"]
        commit = f"moco-forge-{name}-r{ctx['iteration']}"
        return {"committed": True, "pushed": False, "forge_commit_id": commit,
                "repo_commit": f"moco-codebase-{ctx['iteration']}", "idempotent_recover_only": True,
                "external_ids": {"forge_commit_id": commit}, "mock": True}

    def n_forge_compile(self, ctx: dict[str, Any]) -> dict[str, Any]:
        commit = self.out(ctx, "repo_commit")["forge_commit_id"]
        return {"status": "success", "forge_commit_id": commit,
                "framework_version": ctx["config"]["template"]["pytorch_version"] + ".0-moco",
                "artifact_digest": f"sha256:moco-{ctx['iteration']}", "mock": True}

    def n_case_discover(self, ctx: dict[str, Any]) -> dict[str, Any]:
        model = ctx["model"]
        name = model["model_name"]
        package = "moco.package.l20.1x"
        return {"candidate_count": 1, "model_id": 700000 + (int(hashlib.sha256(name.encode()).hexdigest()[:6], 16) % 10000),
                "package": package, "snapshot_service_id": f"moco.snapshot.{name}.{package}",
                "pilot_service_id": f"moco.pilot.{name}.{package}", "weight_source_verified": True,
                "region_support_verified": True, "mock": True}

    def n_case_prepare(self, ctx: dict[str, Any]) -> dict[str, Any]:
        discovered = self.out(ctx, "case_discover")
        request = {"model_name": ctx["model"]["model_name"], "bu": ctx["model"]["bu"],
                   "region": ctx["model"]["region"], "hardware": ctx["model"]["hardware"],
                   "package": discovered["package"], "pytorch_version": "2.10",
                   "assert_type": ctx["config"]["template"]["assert_type"],
                   "forge_commit_id": self.commit(ctx)}
        return {"action": "create", "request": request, "request_digest": digest(request),
                "case_uuid": str(uuid.uuid5(uuid.NAMESPACE_URL, f"inference-flow:{ctx['run_id']}:{ctx['model']['model_key']}")),
                "existing_matches": [], "mock": True}

    def n_case_create(self, ctx: dict[str, Any]) -> dict[str, Any]:
        stable = int(hashlib.sha256(ctx["model"]["model_key"].encode()).hexdigest()[:8], 16)
        case_info_id = 20000 + stable % 50000
        model_case_id = case_info_id + 1
        return {"case_info_id": case_info_id, "model_case_id": model_case_id,
                "created": True, "readback_verified": True,
                "external_ids": {"case_info_id": case_info_id, "model_case_id": model_case_id},
                "mock": True}

    def n_model_commit_env(self, ctx: dict[str, Any]) -> dict[str, Any]:
        mapping = ctx["config"]["template"]["model_commit_env"]
        commit = self.commit(ctx)
        envs = {"snapshot": {mapping["snapshot"]: commit}, "pilot": {mapping["pilot"]: commit}}
        return {"commit": commit, "envs": envs, "contract_status": mapping.get("contract_status"),
                "warning": "MOCO_* names are simulation-only; live config must provide verified variable names",
                "changes": [{"target": side, "name": name, "value": commit, "source": "forge_compile"}
                            for side, values in envs.items() for name, value in values.items()]}

    def n_lego_scm(self, ctx: dict[str, Any]) -> dict[str, Any]:
        lego = ctx["config"]["scm"]["lego"]
        return {"required": True, "repo": lego.get("repo") or "moco/lego_ops",
                "version": lego.get("version") or f"moco-lego-{ctx['iteration']}",
                "installation_path": "/opt/tiger/lego_ops", "metadata_verified": True, "mock": True}

    def n_torch_scm(self, ctx: dict[str, Any]) -> dict[str, Any]:
        version = f"moco-2.10.{ctx['iteration']}"
        pins = [
            {"name": "aml/lagrange/pytorch", "path": "/opt/tiger/pytorch", "version": version},
            {"name": "aml/lagrange/torch_dev", "path": "/opt/tiger/torch_dev", "version": version},
            {"name": "data/aml/snapshot_model_optimizer", "path": "/opt/tiger/snapshot_model_optimizer", "version": version},
        ]
        return {"pins": pins, "config": ctx["config"]["scm"]["torch_config"],
                "selection": "build_ok+local_filters", "latest_verified": False, "mock": True}

    def n_collection_bind(self, ctx: dict[str, Any]) -> dict[str, Any]:
        collection = ctx["config"]["moirai"]["collection"]
        collection_id = ctx["config"]["moirai"].get("collection_id") or 99021
        case = self.out(ctx, "case_create")
        return {"collection": collection, "collection_id": collection_id,
                "before_ids": [], "after_ids": [collection_id],
                "case_info_id": case["case_info_id"], "ownership_verified": True,
                "warning": "mock collection id; live yunqian_test ID must be resolved exactly", "mock": True}

    def n_integration_draft(self, ctx: dict[str, Any]) -> dict[str, Any]:
        case = self.out(ctx, "case_create")
        request = {"bu_case_ids": [case["case_info_id"]], "pytorch_versions": ["2.10"],
                   "collection_ids": [self.out(ctx, "collection_bind")["collection_id"]],
                   "sources": {"torch_dev": {}}, "region_configs": "resolved-at-assemble"}
        return {"request": request, "draft_digest": digest(request), "run_file": "integration-run.json",
                "mock": True}

    def n_integration_preflight(self, ctx: dict[str, Any]) -> dict[str, Any]:
        case = self.out(ctx, "case_create")
        scope = {"case_info_id": case["case_info_id"], "model_case_id": case["model_case_id"],
                 "model_name": ctx["model"]["model_name"], "assertions": [53, 64, 65],
                 "region": ctx["model"]["region"], "hardware": ctx["model"]["hardware"]}
        return {"selected_cases": [scope], "request_digest": self.out(ctx, "integration_draft")["draft_digest"],
                "scope_digest": digest(scope), "collection_complete": True,
                "assertion_coverage_verified": True, "mock": True}

    def n_artifact_discover(self, ctx: dict[str, Any]) -> dict[str, Any]:
        commit = self.commit(ctx)
        return {"artifacts": [
            {"component": "torch_dev", "source_sha": commit, "status": "reused", "scm_version": f"moco-torch-{ctx['iteration']}"},
            {"component": "snapshot", "source_sha": commit, "status": "reused", "scm_version": f"moco-snapshot-{ctx['iteration']}"},
        ], "build_required": [], "compatibility_verified": True, "mock": True}

    def n_integration_assemble(self, ctx: dict[str, Any]) -> dict[str, Any]:
        resolved = {"case": self.out(ctx, "case_create"), "env": self.out(ctx, "model_commit_env")["envs"],
                    "scms": self.out(ctx, "torch_scm")["pins"],
                    "image": self.out(ctx, "image_pin")["digest"],
                    "collection": self.out(ctx, "collection_bind")["collection"]}
        if self.out(ctx, "lego_scm").get("repo"):
            resolved["lego"] = self.out(ctx, "lego_scm")
        return {"resolved": resolved, "preview_digest": digest(resolved), "plan_count": 1,
                "plan_scope": f"{ctx['model']['region']}/{ctx['model']['hardware']}/2.10", "mock": True}

    def n_plan_submit(self, ctx: dict[str, Any]) -> dict[str, Any]:
        token = hashlib.sha256(f"{ctx['run_id']}:{ctx['model']['model_key']}:{ctx['iteration']}".encode()).hexdigest()[:12]
        plan_id = f"moco-plan-{token}"
        return {"plan_id": plan_id, "plan_url": None, "submission": "mock",
                "idempotency_key": token, "external_ids": {"plan_id": plan_id}, "mock": True}

    def _failure(self, ctx: dict[str, Any]) -> str | None:
        plan = ctx["config"]["mock"].get("failure_plan", {})
        scenario = ctx["scenario"]
        name = ctx["model"]["model_name"]
        return plan.get(scenario, {}).get(name, {}).get(str(ctx["iteration"]))

    def n_plan_poll(self, ctx: dict[str, Any]) -> dict[str, Any]:
        time.sleep(float(ctx["config"]["poll"]["interval_seconds"]))
        failure = self._failure(ctx)
        stages = [
            {"name": "fetch_dense", "assertion": 53, "status": "success"},
            {"name": "snapshot_build_deploy", "assertion": 64, "status": "success"},
            {"name": "pilot_diff", "assertion": 65, "status": "success"},
        ]
        evidence = None
        if failure:
            stages[-1]["status"] = "failed"
            if failure == "transient":
                evidence = {"kind": "transient", "stage": "pilot_diff", "deep": False,
                            "reason": "simulated temporary coordinator timeout; same request may be retried"}
            elif failure == "code":
                evidence = {"kind": "code", "stage": "pilot_diff", "deep": True,
                            "reason": "simulated guard serialization TypeError after recompilation"}
            else:
                stages[-1]["status"] = "blocked"
                evidence = {"kind": "human", "stage": "service_build", "deep": False,
                            "reason": "simulated missing TOS artifact; owner action required"}
        return {"plan_id": self.out(ctx, "plan_submit")["plan_id"], "status": "failed" if failure else "success",
                "stages": stages, "jobs_total": 1, "jobs_passed": 0 if failure else 1,
                "jobs_failed": 1 if failure else 0, "jobs_running": 0, "jobs_unknown": 0,
                "failure_evidence": evidence, "mock": True}

    def n_report_collect(self, ctx: dict[str, Any]) -> dict[str, Any]:
        poll = self.out(ctx, "plan_poll")
        failed = poll["status"] != "success"
        return {"plan_id": poll["plan_id"], "test_status": "failed" if failed else "passed",
                "collection_status": "complete_for_declared_scope", "collection_complete": True,
                "jobs_total": poll["jobs_total"], "jobs_passed": poll["jobs_passed"],
                "jobs_failed": poll["jobs_failed"], "jobs_unknown": poll["jobs_unknown"],
                "failure_evidence": poll.get("failure_evidence"),
                "report_sha256": digest(poll), "exit_code_zero_means_collection_only": True, "mock": True}

    def n_failure_classify(self, ctx: dict[str, Any]) -> dict[str, Any]:
        evidence = self.out(ctx, "report_collect").get("failure_evidence") or {
            "kind": "human", "stage": "unknown", "deep": False, "reason": "missing evidence"}
        route = evidence["kind"]
        iteration = ctx["iteration"]
        safety = ctx["config"]["safety"]
        if route == "transient" and iteration > int(safety.get("max_transient_retries", 1)):
            route = "human"
            evidence = {**evidence, "reason": "transient retry budget exhausted"}
        if route == "code" and iteration > int(safety.get("max_fix_rounds", 2)):
            route = "human"
            evidence = {**evidence, "reason": "automatic fix round budget exhausted"}
        deep = bool(evidence.get("deep")) and evidence.get("stage") in ("snapshot_dump", "pilot_diff") \
            and route in ("code", "human")
        return {"route": route, "deep_diagnosis": deep, "stage": evidence.get("stage"),
                "reason": evidence.get("reason"), "iteration": iteration,
                "classification": "simulated_not_a_root_cause", "mock": True}

    def n_transient_retry(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"retry_allowed": True, "previous_plan_id": self.out(ctx, "plan_submit")["plan_id"],
                "max_transient_retries": ctx["config"]["safety"]["max_transient_retries"], "mock": True}

    def n_deep_diagnose(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"prompt": "snapshot-pilot-diagnosis-v1", "findings": "simulated evidence points to a serialization compatibility issue",
                "root_cause_verified": False, "forbidden_precompile_zero_used": False,
                "evidence_links": ["moco://logs/pilot-diff"], "mock": True}

    def n_fix_proposal(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"candidate_id": f"moco-fix-{ctx['iteration']}", "component": "lgtorch",
                "worktree": "moco://isolated-worktree", "diff_summary": "simulated minimal serialization fix",
                "commit_or_release_performed": False, "tests": {"targeted": "passed"}, "mock": True}

    def n_fix_validate(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return {"passed": True, "targeted_tests": 4, "targeted_passed": 4,
                "next": "migration_tests", "mock": True}

    def n_advance_transient(self, ctx: dict[str, Any]) -> dict[str, Any]:
        reset = next(r for r in self.engine.graph["reset_cycles"] if r["from"] == "advance_transient")
        return {"advanced": True, "next_iteration": ctx["iteration"] + 1, "reset": reset, "mock": True}

    def n_advance_fix(self, ctx: dict[str, Any]) -> dict[str, Any]:
        reset = next(r for r in self.engine.graph["reset_cycles"] if r["from"] == "advance_fix")
        return {"advanced": True, "next_iteration": ctx["iteration"] + 1, "reset": reset, "mock": True}

    def n_model_report(self, ctx: dict[str, Any]) -> dict[str, Any]:
        env = self.out(ctx, "model_commit_env")
        scm = self.out(ctx, "torch_scm")
        case = self.out(ctx, "case_create")
        plan = self.out(ctx, "plan_submit")
        return {
            "status": "passed",
            "model_name": ctx["model"]["model_name"],
            "iteration": ctx["iteration"],
            "forge_commit_id": self.commit(ctx),
            "case_info_id": case["case_info_id"],
            "model_case_id": case["model_case_id"],
            "plan_id": plan["plan_id"],
            "environment_changes": env["changes"] + [
                {"target": "scm", "name": pin["name"], "value": pin["version"], "source": "torch_scm"}
                for pin in scm["pins"]
            ],
            "image": self.out(ctx, "image_pin")["digest"],
            "collection": self.out(ctx, "collection_bind")["collection"],
            "evidence_gaps": ["all values are mock evidence until live adapters and contracts are enabled"],
            "mock": True,
        }

    def n_final_report(self, ctx: dict[str, Any]) -> dict[str, Any]:
        reports = []
        for model in self.store.list_models(ctx["run_id"]):
            node = self.store.get_node(ctx["run_id"], "model_report", model["model_key"])
            if node and node["status"] == "success":
                reports.append({"model_key": model["model_key"], **node["output"]})
        changes = [change for report in reports for change in report.get("environment_changes", [])]
        return {"status": "passed", "models_total": len(reports), "models_passed": len(reports),
                "environment_changes": changes, "reports": reports,
                "notice": "MOCK ONLY — not a live environment modification report", "mock": True}
