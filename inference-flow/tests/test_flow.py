from __future__ import annotations

import json
import tempfile
import threading
import time
import unittest
from pathlib import Path

from inference_flow.engine import Engine, MockHandler, validate_graph
from inference_flow.store import Store, digest, redact

ROOT = Path(__file__).resolve().parents[1]


class FlowTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="inference-flow-test-")
        self.data = Path(self.tmp.name)
        self.graph = json.loads((ROOT / "flow.json").read_text())
        self.config = json.loads((ROOT / "config/example.json").read_text())
        self.store = Store(self.data / "test.sqlite3")
        self.engine = Engine(self.store, self.graph, self.data, self.config)
        self.engine.start()

    def tearDown(self):
        self.engine.close()
        self.store.close()
        self.tmp.cleanup()

    def create(self, scenario="success"):
        run_id = self.engine.create_run(scenario)
        return run_id

    def wait_status(self, run_id, statuses, timeout=20):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            run = self.store.get_run(run_id)
            if run["status"] in statuses:
                return run
            time.sleep(0.03)
        self.fail(f"timeout waiting for {statuses}; last={self.store.get_run(run_id)}")

    def approve_all(self, run_id, rounds=5):
        for _ in range(rounds):
            run = self.wait_status(run_id, {"waiting_approval", "succeeded", "failed",
                                             "partial_failed", "blocked"})
            if run["status"] != "waiting_approval":
                return run
            pending = self.store.list_approvals(run_id, "pending")
            self.assertTrue(pending, "waiting_approval without pending approval")
            for approval in pending:
                self.engine.decide(run_id, approval["id"], "approve", "test-reviewer", "unit test")
        return self.wait_status(run_id, {"succeeded", "failed", "partial_failed", "blocked"})

    def test_graph_is_acyclic_and_conditions_exist(self):
        validate_graph(self.graph)
        self.assertEqual(self.graph["concurrency"], 5)
        self.assertGreaterEqual(len(self.graph["nodes"]), 40)
        ids = {n["id"] for n in self.graph["nodes"]}
        self.assertIn("final_report", ids)
        self.assertIn("human_intervention", ids)
        self.assertNotIn('"TORCH_CACHING_PRECOMPILE": "0"', json.dumps(self.graph))

    def test_mfu_topn_sorts_by_importance_desc_with_nulls_last(self):
        def row(name, importance):
            return {"model_name": name, "psm": f"pilot_gpu.{name}", "runstep_name": "predict_online",
                    "region": "cn", "hardware": "l20", "importance": importance}

        ctx = {"config": self.config, "batch": {}, "outputs": {"mfu_fetch": {"rows": [
            row("moco_low", 10), row("moco_missing", None), row("moco_high", 300),
            row("moco_mid", 80),
        ]}}}
        result = MockHandler(self.engine).n_mfu_top20(ctx)
        self.assertEqual([m["model_name"] for m in result["models"]],
                         ["moco_high", "moco_mid", "moco_low", "moco_missing"])
        self.assertEqual(result["sort_metric"], "importance")
        self.assertEqual(result["sort_direction"], "desc")
        self.assertEqual(result["groups"]["cn x l20"]["candidates"], 4)

    def test_success_expands_models_and_writes_batch_report(self):
        run_id = self.create("success")
        run = self.wait_status(run_id, {"succeeded", "failed", "blocked", "partial_failed"})
        self.assertEqual(run["status"], "succeeded", run.get("error"))
        models = self.store.list_models(run_id)
        self.assertEqual(len(models), 3)
        self.assertTrue(all(m["status"] == "passed" for m in models))
        beta = next(m for m in models if "beta" in m["model_name"])
        onboard = self.store.get_node(run_id, "repo_onboard", beta["model_key"])
        self.assertEqual(onboard["status"], "success")
        alpha = next(m for m in models if "alpha" in m["model_name"])
        self.assertEqual(self.store.get_node(run_id, "repo_onboard", alpha["model_key"])["status"], "skipped")
        final = self.store.get_node(run_id, "final_report", "batch")
        self.assertEqual(final["status"], "success")
        self.assertEqual(final["output"]["models_passed"], 3)
        self.assertTrue(final["output"]["notice"].startswith("MOCK ONLY"))
        # Every executed node has an attempt and an input hash.
        attempts = self.store.db.execute("SELECT COUNT(*) n FROM attempts WHERE run_id=?", (run_id,)).fetchone()["n"]
        self.assertGreater(attempts, 70)
        artifacts = self.store.list_artifacts(run_id)
        self.assertGreater(len(artifacts), 70)

    def test_transient_failure_retries_plan_without_losing_history(self):
        run_id = self.create("flaky")
        run = self.wait_status(run_id, {"succeeded", "failed", "blocked", "partial_failed"})
        self.assertEqual(run["status"], "succeeded", run.get("error"))
        model = next(m for m in self.store.list_models(run_id) if "alpha" in m["model_name"])
        self.assertEqual(model["iteration"], 2)
        submit = self.store.get_node(run_id, "plan_submit", model["model_key"])
        self.assertEqual(submit["attempt"], 2)
        attempts = self.store.list_attempts(run_id, "plan_submit", model["model_key"])
        self.assertEqual(len(attempts), 2)
        self.assertEqual({a["iteration"] for a in attempts}, {1, 2})
        plans = {a["external_ids"]["plan_id"] for a in attempts}
        self.assertEqual(len(plans), 2)
        report = self.store.get_node(run_id, "model_report", model["model_key"])
        self.assertEqual(report["output"]["iteration"], 2)

    def test_code_failure_waits_for_real_gate_then_runs_full_next_round(self):
        run_id = self.create("human")
        run = self.wait_status(run_id, {"waiting_approval", "failed", "blocked"})
        self.assertEqual(run["status"], "waiting_approval")
        approval = self.store.list_approvals(run_id, "pending")[0]
        self.assertEqual(approval["node_id"], "fix_gate")
        self.assertEqual(approval["request"]["node"], "fix_gate")
        # Same request cannot be approved twice.
        self.engine.decide(run_id, approval["id"], "approve", "test", "ok")
        with self.assertRaises(ValueError):
            self.engine.decide(run_id, approval["id"], "approve", "test", "again")
        run = self.wait_status(run_id, {"succeeded", "failed", "blocked", "partial_failed"})
        self.assertEqual(run["status"], "succeeded", run.get("error"))
        model = next(m for m in self.store.list_models(run_id) if "beta" in m["model_name"])
        self.assertEqual(model["iteration"], 2)
        # Full verification round reruns migration tests and Forge commit, not just Plan.
        for node_id in ("migration_tests", "repo_commit", "forge_compile", "case_create",
                        "integration_preview_gate", "plan_submit"):
            node = self.store.get_node(run_id, node_id, model["model_key"])
            self.assertEqual(node["attempt"], 2, node_id)
        self.assertEqual(self.store.get_node(run_id, "mock_run", model["model_key"])["attempt"], 1)

    def test_human_failure_blocks_until_explicit_decision(self):
        run_id = self.create("fatal")
        run = self.wait_status(run_id, {"waiting_approval", "failed", "blocked"})
        self.assertEqual(run["status"], "waiting_approval")
        pending = self.store.list_approvals(run_id, "pending")
        self.assertEqual({a["node_id"] for a in pending}, {"human_intervention"})
        # No automatic approval should be synthesized even after extra scheduler ticks.
        time.sleep(0.5)
        self.assertEqual(self.store.list_approvals(run_id, "pending")[0]["status"], "pending")
        run = self.approve_all(run_id)
        self.assertEqual(run["status"], "succeeded", run.get("error"))

    def test_rejected_gate_stops_run(self):
        run_id = self.create("human")
        self.wait_status(run_id, {"waiting_approval"})
        approval = self.store.list_approvals(run_id, "pending")[0]
        self.engine.decide(run_id, approval["id"], "reject", "test", "not acceptable")
        run = self.wait_status(run_id, {"failed"})
        self.assertEqual(run["status"], "failed")
        self.assertEqual(self.store.get_approval(approval["id"])["status"], "rejected")

    def test_interrupted_node_never_auto_replays_external_write(self):
        run_id = self.create("success")
        deadline = time.monotonic() + 10
        while not self.store.list_models(run_id) and time.monotonic() < deadline:
            time.sleep(0.03)
        self.assertTrue(self.store.list_models(run_id), "models were not expanded")
        # Simulate a crashed process by closing this engine's scheduler at the store level.
        self.engine.close()
        self.store.update_node(run_id, "plan_submit",
                               self.store.list_models(run_id)[0]["model_key"], status="running")
        self.store.recover_interrupted()
        blocked = self.store.get_node(run_id, "plan_submit", self.store.list_models(run_id)[0]["model_key"])
        self.assertEqual(blocked["status"], "blocked")
        self.assertIn("explicit recover", blocked["error"])

    def test_interrupted_read_only_plan_poll_resumes_only_after_submit(self):
        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        outcomes = {}
        for submitted in (True, False):
            run_id = f"run_poll_recovery_{submitted}"
            self.store.create_run(run_id, "lts19", graph, "test-hash", config)
            self.store.set_run_status(run_id, "running")
            if submitted:
                self.store.update_node(run_id, "plan_submit", "batch", status="success",
                                       output_json={"plan_id": 2994})
            self.store.update_node(run_id, "plan_poll", "batch", status="running", attempt=1,
                                   output_json={"last_poll_at": "2026-12-26T09:00:00+00:00"})
            attempt_id = self.store.start_attempt(run_id, "plan_poll", "batch", 1, 1,
                                                  {"runner": "real_plan"}, "input", "idem")
            outcomes[run_id] = attempt_id
        self.store.recover_interrupted()
        resumed = self.store.get_node("run_poll_recovery_True", "plan_poll", "batch")
        self.assertEqual(resumed["status"], "pending")
        self.assertEqual(resumed["output"]["last_poll_at"], "2026-12-26T09:00:00+00:00")
        self.assertEqual(self.store.get_attempt(outcomes["run_poll_recovery_True"])["status"],
                         "interrupted")
        self.assertEqual(self.store.get_run("run_poll_recovery_True")["status"], "running")
        blocked = self.store.get_node("run_poll_recovery_False", "plan_poll", "batch")
        self.assertEqual(blocked["status"], "blocked")
        self.assertIn("explicit recover", blocked["error"])
        self.assertEqual(self.store.get_run("run_poll_recovery_False")["status"], "blocked")

    def test_real_plan_progress_keeps_running_job_and_snapshot_failure_visible(self):
        from inference_flow.real_plan import RealPlanHandler

        raw = {
            "job_id": 22217, "job_case_id": 395, "job_status": 13,
            "job_status_text": "snapshot dump中", "job_fail_reason": "-",
            "task_display": {"progress": {
                "assert_id": "68", "status_text": "snapshot dump中",
                "reason": "测试：等待 Snapshot Dump 成功指标",
                "assertions": [{"assert_id": "68", "label": "test&base Snapshot Dump",
                                "status": "doing", "reason": "测试：等待 Snapshot Dump 成功指标"}],
                "snapshots": {
                    "test": {"service_id": "snapshot.test", "stages": [
                        {"key": "dump", "label": "Snapshot Dump", "status": "running"}]},
                    "baseline": {"service_id": "snapshot.base", "dump_failed": True,
                                 "dump_failure_reason": "baseline Snapshot Dump 失败",
                                 "stages": [{"key": "dump", "label": "Snapshot Dump",
                                             "status": "failed",
                                             "reason": "baseline Snapshot Dump 失败"}]},
                },
            }},
        }
        handler = RealPlanHandler.__new__(RealPlanHandler)
        row = handler._classified_jobs([raw])[0]
        counts = {key: int(row["category"] == key) for key in
                  ("successful", "failed", "stopped", "running", "inconclusive")}
        progress = handler._live_progress(2994, "https://example.invalid/plan/2994", {}, [395],
                                          [row], counts, terminal=False)
        encoded = json.dumps(progress, ensure_ascii=False, allow_nan=False)
        self.assertIn('"model_case_id": 395', encoded)
        job = progress["jobs"][0]
        self.assertEqual(job["category"], "running")
        self.assertEqual(job["assert_id"], "68")
        self.assertEqual(job["snapshots"]["baseline"]["status"], "failed")
        self.assertIn("baseline Snapshot Dump 失败", job["failure_reasons"])
        self.assertEqual(job["snapshots"]["test"]["service_id"], "snapshot.test")

    def test_correlated_snapshot_failure_reasons_are_collapsed_without_losing_side_detail(self):
        from inference_flow.real_plan import RealPlanHandler

        raw = {
            "job_id": 22217, "job_case_id": 395, "job_status": 2,
            "job_status_text": "已失败", "job_fail_reason": "-",
            "task_display": {"progress": {
                "assert_id": "68", "status_text": "获取tos路径中",
                "reason": "baseline Snapshot Dump 失败，test Snapshot Dump 失败",
                "assertions": [{"assert_id": "68", "label": "test&base Snapshot Dump",
                                "status": "failed",
                                "reason": "baseline Snapshot Dump 失败，test Snapshot Dump 失败"}],
                "snapshots": {
                    "test": {"service_id": "snapshot.test", "dump_failed": True,
                             "stages": [{"key": "dump", "status": "failed",
                                         "reason": "test Snapshot Dump 失败；原因：baseline Snapshot Dump 失败"}]},
                    "baseline": {"service_id": "snapshot.base", "dump_failed": True,
                                 "stages": [{"key": "dump", "status": "failed",
                                             "reason": "baseline Snapshot Dump 失败；原因：test Snapshot Dump 失败"}]},
                },
            }},
        }
        handler = RealPlanHandler.__new__(RealPlanHandler)
        job = handler._job_progress(handler._classified_jobs([raw])[0])
        self.assertEqual(job["failure_reasons"],
                         ["baseline Snapshot Dump 失败，test Snapshot Dump 失败"])
        self.assertIn("baseline Snapshot Dump 失败", job["snapshots"]["test"]["reason"])
        self.assertIn("test Snapshot Dump 失败", job["snapshots"]["baseline"]["reason"])

    def test_snapshot_only_requires_exact_coverage_and_both_dump_ready_sides(self):
        from inference_flow.real_plan import RealPlanHandler

        def raw_job(job_id, mid, status):
            return {
                "job_id": job_id, "job_case_id": mid, "job_status": status,
                "job_status_text": "pilot after snapshot", "job_fail_reason":
                    "创建 Pilot Diff 失败" if status == 2 else "-",
                "task_display": {"progress": {
                    "assert_id": "65", "reason": "later Pilot stage",
                    "snapshots": {
                        side: {"service_id": f"snapshot.{side}.{job_id}", "dump_ready": True,
                               "stages": [{"key": "dump", "label": "Snapshot Dump",
                                           "status": "success"}]}
                        for side in ("test", "baseline")}}},
            }

        handler = RealPlanHandler.__new__(RealPlanHandler)
        rows = [handler._job_progress(row) for row in handler._classified_jobs([
            raw_job(1, 395, 2), raw_job(2, 460, 13)])]
        cfg = {"acceptance_mode": "snapshot_only"}
        acceptance = handler._snapshot_acceptance([395, 460], rows, cfg)
        self.assertTrue(acceptance["accepted"])
        self.assertFalse(acceptance["remote_plan_cancelled"])
        self.assertFalse(acceptance["pilot_diff_and_perf_are_acceptance_gates"])
        self.assertEqual(acceptance["later_stage_failed_or_stopped_jobs"], 1)

        missing = handler._snapshot_acceptance([395, 460, 461], rows, cfg)
        self.assertFalse(missing["accepted"])
        self.assertEqual(missing["missing_model_ids"], [461])

        unknown = json.loads(json.dumps(rows))
        unknown[1]["snapshots"]["baseline"]["status"] = "inconclusive"
        self.assertFalse(handler._snapshot_acceptance([395, 460], unknown, cfg)["accepted"])

        failed = json.loads(json.dumps(rows))
        failed[0]["snapshots"]["test"]["status"] = "failed"
        failed[0]["snapshots"]["test"]["reason"] = "test dump failed"
        self.assertFalse(handler._snapshot_acceptance([395, 460], failed, cfg)["accepted"])

        duplicate = rows + [rows[0]]
        ambiguous = handler._snapshot_acceptance([395, 460], duplicate, cfg)
        self.assertFalse(ambiguous["accepted"])
        self.assertEqual(ambiguous["ambiguous_model_ids"], [395])

        full = handler._snapshot_acceptance([395, 460], rows, {"acceptance_mode": "full_plan"})
        self.assertFalse(full["accepted"])
        self.assertFalse(full["snapshot_only"])

    def test_snapshot_only_poll_finishes_locally_without_waiting_for_pilot_or_deep_output(self):
        from inference_flow.real_plan import RealPlanHandler

        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        config["real_plan"].update({
            "poll_interval_seconds": 0.01, "poll_timeout_seconds": 30,
            "service_readback_enabled": False, "live_inspect_enabled": False,
        })
        run_id = "run_snapshot_only_early"
        self.store.create_run(run_id, "lts19", graph, "test-hash", config)
        self.store.set_run_status(run_id, "waiting_approval")
        handler = RealPlanHandler(self.engine)
        models = [{"configuration_id": 395, "model_name": "case395", "region": "cn",
                   "hardware": "l20", "bu": "bu"},
                  {"configuration_id": 460, "model_name": "case460", "region": "cn",
                   "hardware": "l20", "bu": "bu"}]
        for model in models:
            self.store.add_model(run_id, str(model["configuration_id"]), model)
        state = {
            "plan_id": 2994, "request": {"plan_name": "plan", "plan_trigger": "tester"},
            "scope": {"collection_name": "collection", "collection_id": 139,
                      "parents": [{"parent_id": 226}], "models": models},
            "request_digest": "request-digest", "scope_digest": "scope-digest",
            "diagnostics": {},
        }
        handler.save({"run_id": run_id}, state)

        def raw_job(job_id, mid):
            return {"job_id": job_id, "job_case_id": mid, "job_status": 13,
                    "job_status_text": "pilot diff running", "job_fail_reason": "-",
                    "task_display": {"progress": {
                        "assert_id": "65", "status_text": "Pilot Diff running",
                        "snapshots": {side: {
                            "service_id": f"snapshot.{side}.{job_id}", "dump_ready": True,
                            "stages": [{"key": "dump", "status": "success"}]}
                            for side in ("test", "baseline")}}}}

        class FakeMoirai:
            calls = 0

            def jobs(self, *_args):
                self.calls += 1
                return [raw_job(1, 395), raw_job(2, 460)], {}

        moirai = FakeMoirai()
        handler.moirai = moirai
        ctx = {"run_id": run_id, "config": config, "outputs": {}, "batch": {}}
        poll = handler.n_plan_poll(ctx)
        self.assertEqual(moirai.calls, 1)
        self.assertTrue(poll["snapshot_acceptance"]["accepted"])
        self.assertTrue(poll["observation_complete"])
        self.assertEqual(poll["completion_reason"], "snapshot_only_accepted")
        self.assertFalse(poll["terminal"])
        self.assertFalse(poll["remote_plan_terminal"])
        self.assertEqual(poll["jobs_running"], 2)

        ctx["outputs"] = {"plan_poll": poll}
        report = handler.n_report_collect(ctx)
        self.assertEqual(report["test_status"], "snapshot_passed")
        self.assertTrue(report["local_observation_complete"])
        self.assertFalse(report["remote_plan_terminal"])
        self.assertFalse(report["remote_plan_cancelled"])
        self.assertFalse(report["pilot_diff_and_perf_passed"])

        ctx["outputs"] = {"plan_poll": poll, "report_collect": report}
        final = handler.n_final_report(ctx)  # failure_classify/deep_diagnose were skipped
        self.assertEqual(final["run_status"], "snapshot_succeeded")
        self.assertEqual(final["test_status"], "snapshot_passed")
        self.assertEqual(final["root_cause_verified"], False)
        self.assertFalse(final["remote_plan_cancelled"])
        stored_models = self.store.list_models(run_id)
        self.assertTrue(all(model["status"] == "snapshot_passed" for model in stored_models))

    def test_failed_job_agent_starts_before_other_jobs_finish_and_runs_once(self):
        from inference_flow.real_plan import RealPlanHandler

        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        config["real_plan"]["inspection"].update({
            "service_readback_enabled": False, "live_inspect_enabled": False})
        run_id = "run_partial_failure_agent"
        self.store.create_run(run_id, "lts19", graph, "test-hash", config)
        # Keep the mock scheduler out of this direct adapter test.
        self.store.set_run_status(run_id, "waiting_approval")
        handler = RealPlanHandler(self.engine)
        state = {
            "plan_id": 2994, "request": {"plan_name": "plan", "plan_trigger": "tester"},
            "scope": {"models": [{"configuration_id": 395, "model_name": "case395"},
                                 {"configuration_id": 460, "model_name": "case460"}]},
            "pilot_inputs": {"models": {}}, "diagnostics": {},
        }
        handler.save({"run_id": run_id}, state)

        def raw_job(job_id, mid, status, reason="-"):
            return {"job_id": job_id, "job_case_id": mid, "job_status": status,
                    "job_status_text": "state", "job_fail_reason": reason,
                    "task_display": {"progress": {
                        "reason": reason, "snapshots": {"baseline": {
                            "service_id": f"snapshot.base.{job_id}", "dump_failed": status == 2,
                            "stages": [{"key": "dump", "label": "Snapshot Dump",
                                        "status": "failed" if status == 2 else "running",
                                        "reason": reason}]}}}}}

        class FakeMoirai:
            calls = 0

            def jobs(self, *_args):
                self.calls += 1
                if self.calls == 1:
                    return [raw_job(22217, 395, 2, "baseline Snapshot Dump 失败"),
                            raw_job(22215, 460, 13)], {}
                return [raw_job(22217, 395, 2, "baseline Snapshot Dump 失败"),
                        raw_job(22215, 460, 1)], {}

        class FakeAgent:
            calls = 0
            evidence = None

            def analyze(self, evidence, _work_dir):
                self.calls += 1
                self.evidence = evidence
                return {"status": "completed", "runner": "fake-test-agent",
                        "summary": "direct log chain unavailable", "root_cause": None,
                        "root_cause_verified": False, "confidence": "unverified",
                        "evidence_refs": ["job.reason"], "next_checks": ["read conversion log"],
                        "candidate_fixes": []}

        moirai, agent = FakeMoirai(), FakeAgent()
        handler.moirai = moirai
        handler.agent = agent
        ctx = {"run_id": run_id, "config": config, "outputs": {}, "batch": {}}
        result = handler.n_plan_poll(ctx)
        self.assertEqual(moirai.calls, 2)
        self.assertEqual(agent.calls, 1)
        self.assertEqual(agent.evidence["job"]["job_id"], 22217)
        self.assertFalse(agent.evidence["safety"]["shared_case_modified"])
        self.assertEqual(result["diagnostics"][0]["status"], "completed")
        self.assertEqual(result["diagnostics"][0]["plan_job_id"], 22217)
        self.assertEqual(len(self.store.list_artifacts(run_id, node_id="deep_diagnose")), 1)

    def test_classification_keeps_all_failures_and_psm_normalization_is_identity_safe(self):
        from inference_flow.real_plan import (RealPlanHandler, normalize_pilot_sample_psm,
                                              _stage_hint)

        full = "pilot_gpu.live_aweme_cvr.model_21240229_age2.4x-nvidia.l20.64g.4x"
        self.assertEqual(normalize_pilot_sample_psm(full),
                         "pilot_gpu.live_aweme_cvr.model_21240229")
        self.assertEqual(normalize_pilot_sample_psm(
            "pilot_gpu.ad_aweme_ctr.model_21225312"),
            "pilot_gpu.ad_aweme_ctr.model_21225312")
        self.assertEqual(normalize_pilot_sample_psm("snapshot.other_age2.4x"), "")
        self.assertEqual(_stage_hint("创建 Pilot Diff 失败：采样请求不足 code=31000009"),
                         "pilot_diff")
        self.assertEqual(_stage_hint("fetch dense 权重下载失败"), "fetch_dense")

        handler = RealPlanHandler(self.engine)
        handler.load = lambda _ctx: {"diagnostics": {}}
        report = {"jobs": [
            {"job_id": 1, "model_case_id": 461, "category": "failed",
             "failure_stage_hint": "fetch_dense", "reason": "dense download",
             "agent_diagnosis_required": False},
            {"job_id": 2, "model_case_id": 395, "category": "failed",
             "failure_stage_hint": "snapshot_dump", "reason": "Snapshot Dump 失败",
             "agent_diagnosis_required": True},
        ]}
        ctx = {"outputs": {"report_collect": report}, "batch": {}}
        result = handler.n_failure_classify(ctx)
        self.assertEqual(result["failure_count"], 2)
        self.assertTrue(result["deep_diagnosis"])
        self.assertEqual(result["deep_job_ids"], [2])
        self.assertEqual({item["job_id"] for item in result["jobs"]}, {1, 2})
        self.assertIn("dense download", result["summary"])
        self.assertIn("Snapshot Dump", result["summary"])

    def test_pilot_sample_preflight_separates_base_and_full_psm_and_surfaces_query_errors(self):
        from unittest.mock import patch
        from inference_flow.real_plan import RealPlanHandler

        handler = RealPlanHandler.__new__(RealPlanHandler)
        ctx = {"config": {"real_plan": {
            "pilot_sample_check_enabled": True,
            "pilot_sample_compare_full_service_id": True,
            "pilot_req_num": 1000, "pilot_at_least_req_num": 200,
        }}}
        scope = {"models": [{
            "configuration_id": 460, "model_name": "case460",
            "pilot_service_id": "pilot_gpu.bu.model_1_age2.4x-nvidia.l20.64g.4x",
            "sample_source_psm": "pilot_gpu.bu.model_1",
            "sample_psm_source_field": "pilot_psm",
        }]}

        class FakeInputs:
            def __init__(self, _config):
                pass

            def query(self, psm, _model, req_num, minimum):
                if psm.endswith("model_1"):
                    return {"source_psm": psm, "path_count": 1000, "enough": True}
                from inference_flow.real_plan import RealPlanError
                raise RealPlanError("read-only query unavailable")

        with patch("inference_flow.real_plan.TlarchPilotInputs", FakeInputs):
            report = handler._pilot_sample_preflight(ctx, scope)
        entry = report["models"]["460"]
        self.assertEqual(report["status"], "complete_with_query_failures")
        self.assertEqual(entry["base_path_count"], 1000)
        self.assertEqual(entry["base_preflight"], "enough")
        self.assertEqual(entry["queries"][1]["status"], "unavailable")
        self.assertFalse(report["create_path_fix_claimed"])
        self.assertFalse(report["thresholds_lowered"])
        self.assertEqual(report["at_least_req_num"], 200)

    def test_agent_payload_parser_and_evidence_gate(self):
        import subprocess
        from unittest.mock import patch
        from inference_flow.agent_diagnosis import (ClaudeCodeAgent, parse_agent_payload,
                                                     AGENT_SCHEMA)

        diagnosis = {"summary": "short", "root_cause": "cause",
                     "root_cause_verified": True, "confidence": "high",
                     "evidence_refs": ["job.reason"], "next_checks": [],
                     "candidate_fixes": []}
        self.assertEqual(parse_agent_payload(json.dumps({"structured_output": diagnosis}))["summary"],
                         "short")
        fenced = {"result": "```json\n" + json.dumps(diagnosis) + "\n```"}
        self.assertEqual(parse_agent_payload(json.dumps(fenced))["root_cause"], "cause")
        agent = ClaudeCodeAgent({"agent_enabled": False})
        disabled = agent.analyze({}, self.data / "unused-agent-test")
        self.assertEqual(disabled["status"], "disabled")
        self.assertFalse(disabled["root_cause_verified"])
        self.assertIn("additionalProperties", AGENT_SCHEMA)

        unverified = {**diagnosis, "evidence_refs": []}
        completed = subprocess.CompletedProcess(
            args=[], returncode=0, stderr=b"",
            stdout=json.dumps({"structured_output": unverified}).encode())
        with patch("inference_flow.agent_diagnosis.subprocess.run", return_value=completed):
            result = ClaudeCodeAgent({}).analyze({"job": "reason"}, self.data / "agent")
        self.assertEqual(result["status"], "completed")
        self.assertFalse(result["root_cause_verified"])
        self.assertEqual(result["confidence"], "unverified")

    def test_stopped_run_does_not_resume_read_only_poll_after_restart(self):
        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        run_id = "run_stopped_poll_recovery"
        self.store.create_run(run_id, "lts19", graph, "test-hash", config)
        self.store.set_run_status(run_id, "running")
        self.store.update_node(run_id, "plan_submit", "batch", status="success",
                               output_json={"plan_id": 2994})
        self.store.update_node(run_id, "plan_poll", "batch", status="running", attempt=4)
        self.store.stop_run(run_id, "stopped for pipeline update")
        self.store.recover_interrupted()
        node = self.store.get_node(run_id, "plan_poll", "batch")
        self.assertEqual(node["status"], "blocked")
        self.assertNotEqual(node["status"], "pending")
        self.assertEqual(self.store.get_run(run_id)["status"], "blocked")

    def test_redaction_and_digest(self):
        secret = {"headers": {"Authorization": "Bearer abc"}, "access_token": "xyz",
                  "nested": {"cookie": "a=b"}, "safe": "kept"}
        value = redact(secret)
        self.assertEqual(value["headers"], "<redacted>")
        self.assertEqual(value["access_token"], "<redacted>")
        self.assertEqual(value["nested"]["cookie"], "<redacted>")
        self.assertEqual(value["safe"], "kept")
        self.assertEqual(digest({"a": 1, "b": 2}), digest({"b": 2, "a": 1}))
        self.assertNotEqual(digest({"a": 1}), digest({"a": 2}))


if __name__ == "__main__":
    unittest.main()
