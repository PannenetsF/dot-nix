from __future__ import annotations

import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from inference_flow.api import FlowServer
from inference_flow.engine import Engine
from inference_flow.mfu import MfuDiscovery, MfuDiscoveryError
from inference_flow.real_plan import (
    Moirai,
    RealPlanHandler,
    RealPlanValidationError,
    normalize_real_run_overrides,
    normalize_selection,
)
from inference_flow.retry import RetryLedger, RetryLedgerError
from inference_flow.store import Store

ROOT = Path(__file__).resolve().parents[1]


def raw_job(job_id, mid, *, status=13, assertion45=None, reason="-"):
    assertions = [] if assertion45 is None else [assertion45]
    return {
        "job_id": job_id,
        "job_case_id": mid,
        "job_status": status,
        "job_status_text": "state",
        "job_fail_reason": reason,
        "task_display": {"progress": {
            "assert_id": "65",
            "reason": reason,
            "assertions": assertions,
            "snapshots": {
                side: {
                    "service_id": f"snapshot.{side}.{job_id}",
                    "dump_ready": True,
                    "stages": [{"key": "dump", "status": "success"}],
                }
                for side in ("test", "baseline")
            },
        }},
    }


def progress_jobs(handler, raw):
    return [handler._job_progress(row)
            for row in handler._classified_jobs(raw)]


class GoalValidationTest(unittest.TestCase):
    def test_selection_and_goal_allowlist_is_strict(self):
        self.assertEqual(normalize_selection({
            "source": "online", "model_name": "model_r123_0", "hardware": "any",
        })["hardware"], None)
        mfu = normalize_selection({"source": "mfu", "hardware": "L20", "top_n": 5})
        self.assertEqual(mfu, {"source": "mfu", "hardware": "l20", "top_n": 5})
        overrides = normalize_real_run_overrides({"real_plan": {
            "acceptance_goal": "pilot",
            "selection": {"source": "online", "model_name": "model_r123_0"},
        }})
        self.assertEqual(overrides["real_plan"]["acceptance_goal"], "pilot")

        invalid = [
            {"real_plan": {"acceptance_goal": "full_plan"}},
            {"real_plan": {"acceptance_goal": "snapshot", "threshold": 0}},
            {"real_plan": {"selection": {"source": "mfu", "hardware": "l20"}}},
            {"real_plan": {"selection": {"source": "mfu", "hardware": "l20", "top_n": True}}},
            {"real_plan": {"selection": {"source": "mfu", "hardware": "l20", "top_n": 51}}},
            {"real_plan": {"selection": {"source": "online", "model_name": "../escape"}}},
            {"real_plan": {"test_template": {"snapshot": "1.9.x-pt210-daily"}}},
            {"real_plan": {"test_template": {
                "snapshot": "latest", "pilot": "1.9.x-pt210-daily"}}},
            {"real_plan": {"test_template": {
                "snapshot": "1.9.x-pt210-daily", "pilot": "1.9.x-pt210-daily",
                "extra": "x"}}},
            {"real_plan": {}},
            {"mode": "mock"},
        ]
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(RealPlanValidationError):
                normalize_real_run_overrides(value)

    def test_engine_freezes_goal_and_selection_in_run_config(self):
        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        with tempfile.TemporaryDirectory(prefix="flow-goal-freeze-") as tmp:
            store = Store(Path(tmp) / "test.sqlite3")
            engine = Engine(store, graph, Path(tmp), config)
            try:
                run_id = engine.create_run("lts19", {"real_plan": {
                    "acceptance_goal": "pilot",
                    "selection": {"source": "online", "model_name": "model_r123_0"},
                }})
                run = store.get_run(run_id)
                self.assertEqual(run["config"]["real_plan"]["acceptance_goal"], "pilot")
                self.assertEqual(run["config"]["real_plan"]["selection"], {
                    "source": "online", "model_name": "model_r123_0", "hardware": None,
                })
                self.assertEqual(run["config"]["real_plan"]["test_template"], {
                    "snapshot": "1.9.x-pt210-daily",
                    "pilot": "1.9.x-pt210-daily",
                })
                self.assertEqual(run["config"]["mode"], "real_plan")
                with self.assertRaises(ValueError):
                    engine.create_run("lts19", {"real_plan": {"acceptance_goal": "bad"}})
            finally:
                engine.close()
                store.close()


class RealRunApiValidationTest(unittest.TestCase):
    def test_invalid_override_is_400_and_valid_goal_is_frozen(self):
        graph = json.loads((ROOT / "plan.json").read_text())
        config = json.loads((ROOT / "config/lts19.json").read_text())
        with tempfile.TemporaryDirectory(prefix="flow-real-http-") as tmp:
            store = Store(Path(tmp) / "test.sqlite3")
            engine = Engine(store, graph, Path(tmp), config)
            server = FlowServer(("127.0.0.1", 0), store, engine,
                                ROOT / "web", ROOT / "docs/skill-contracts.json")
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            base = f"http://127.0.0.1:{server.server_address[1]}"

            def post(value):
                request = urllib.request.Request(
                    base + "/api/runs", data=json.dumps(value).encode(), method="POST",
                    headers={"Content-Type": "application/json", "X-Inference-Flow": "local-review"})
                return urllib.request.urlopen(request, timeout=5)

            try:
                with self.assertRaises(urllib.error.HTTPError) as caught:
                    post({"scenario": "lts19", "config": {
                        "real_plan": {"acceptance_goal": "full_plan"}}})
                self.assertEqual(caught.exception.code, 400)

                with self.assertRaises(urllib.error.HTTPError) as bad_template:
                    post({"scenario": "lts19", "config": {"real_plan": {
                        "test_template": {"snapshot": "latest", "pilot": "latest"}}}})
                self.assertEqual(bad_template.exception.code, 400)

                response = post({"scenario": "lts19", "config": {"real_plan": {
                    "acceptance_goal": "snapshot",
                    "selection": {"source": "mfu", "hardware": "l20", "top_n": 3},
                    "test_template": {"snapshot": "1.9.x-pt210-daily",
                                      "pilot": "1.9.x-pt210-daily"},
                }}})
                created = json.loads(response.read())
                run = store.get_run(created["run_id"])
                self.assertEqual(run["config"]["real_plan"]["acceptance_goal"], "snapshot")
                self.assertEqual(run["config"]["real_plan"]["selection"]["top_n"], 3)
                self.assertEqual(run["config"]["real_plan"]["test_template"]["snapshot"],
                                 "1.9.x-pt210-daily")
            finally:
                server.shutdown()
                server.server_close()
                thread.join(timeout=5)
                engine.close()
                store.close()


class PilotAcceptanceTest(unittest.TestCase):
    def setUp(self):
        self.handler = RealPlanHandler.__new__(RealPlanHandler)

    def acceptance(self, assertion45, *, goal="pilot", status=13, reason="-",
                   remote_terminal=False):
        rows = progress_jobs(self.handler, [
            raw_job(1, 395, status=status, assertion45=assertion45, reason=reason),
            raw_job(2, 460, status=status, assertion45=assertion45, reason=reason),
        ])
        cfg = {"acceptance_goal": goal}
        return self.handler._snapshot_acceptance(
            [395, 460], rows, cfg, remote_terminal=remote_terminal)

    def test_snapshot_success_is_monotonic_but_pilot_requires_explicit_45_success(self):
        for assertion, expected_status in (
            (None, "waiting"),
            ({"assert_id": "45", "status": "pending"}, "waiting"),
            ({"assert_id": "45", "status": "running"}, "waiting"),
            ({"assert_id": "45", "status": "failed", "reason": "diff failed"}, "failed"),
            ({"assert_id": "45", "status": "error"}, "failed"),
        ):
            with self.subTest(assertion=assertion):
                result = self.acceptance(assertion)
                self.assertTrue(result["snapshot_passed"])
                self.assertEqual(len(result["snapshot_succeeded_models"]), 2)
                self.assertFalse(result["pilot_passed"])
                self.assertFalse(result["accepted"])
                self.assertEqual(result["pilot_diff_status"], expected_status)

    def test_45_success_is_not_numeric_or_perf_pass(self):
        assertion = {
            "assert_id": "45", "status": "success",
            "reason": "预估分 AVG DIFF > 3%; 延迟 DIFF 超阈值; Perf separately failed",
        }
        result = self.acceptance(assertion, status=2, reason="later Perf failed")
        self.assertTrue(result["accepted"])
        self.assertTrue(result["snapshot_passed"])
        self.assertTrue(result["pilot_passed"])
        self.assertEqual(result["pilot_succeeded_models"], [395, 460])
        self.assertEqual(result["numeric_comparison_status"], "not_evaluated")
        self.assertIsNone(result["numeric_comparison_passed"])
        self.assertEqual(result["perf_status"], "not_evaluated")
        self.assertIsNone(result["perf_passed"])
        self.assertEqual(result["pilot_diff_status"], "passed")

    def test_pilot_failure_and_terminal_missing_keep_snapshot_evidence(self):
        failed = self.acceptance(
            {"assert_id": "45", "status": "failed", "reason": "0 samples"},
            status=2, reason="创建 Pilot Diff 失败", remote_terminal=True)
        self.assertFalse(failed["accepted"])
        self.assertTrue(failed["snapshot_passed"])
        self.assertEqual(failed["pilot_diff_status"], "failed")
        self.assertEqual(failed["later_stage_failed_or_stopped_jobs"], 2)

        missing = self.acceptance(None, status=2, reason="fetch dense failed",
                                  remote_terminal=True)
        self.assertEqual(missing["pilot_diff_status"], "not_passed_at_terminal")
        self.assertTrue(missing["snapshot_passed"])

    def test_snapshot_goal_does_not_require_45_and_legacy_full_plan_still_works(self):
        result = self.acceptance(None, goal="snapshot", status=2,
                                 reason="创建 Pilot Diff 失败")
        self.assertTrue(result["accepted"])
        self.assertFalse(result["pilot_passed"])
        self.assertEqual(result["pilot_diff_status"], "not_an_acceptance_gate")

        full = self.acceptance(None, goal="full_plan", status=1)
        self.assertTrue(full["accepted"])
        self.assertTrue(full["full_plan_passed"])


class SelectionResolutionTest(unittest.TestCase):
    def parent(self, parent_id, children):
        return {"id": parent_id, "model_cases": children}

    def child(self, mid, name, hardware="L20"):
        return {
            "model_case_id": mid, "model_name": name, "hardware": hardware,
            "case_status": 1, "case_region": "CN",
        }

    def test_online_match_selects_child_not_multi_model_bu_parent(self):
        parents = [self.parent(226, [
            self.child(395, "other_r1_0"),
            self.child(460, "target_r123_0"),
        ])]
        selection = normalize_selection({
            "source": "online", "model_name": "target_r123_0", "hardware": "l20",
        })
        matched = Moirai._match_selection(parents, selection, [{
            "model_name": "target_r123_0", "hardware": "l20", "source": "online",
        }])
        self.assertEqual(matched, {226: [{
            "configuration_id": 460,
            "candidate": {"model_name": "target_r123_0", "hardware": "l20", "source": "online"},
            "listed_model": parents[0]["model_cases"][1],
        }]})

    def test_zero_and_ambiguous_matches_fail_closed(self):
        parents = [self.parent(226, [
            self.child(460, "target_r123_0", "L20"),
            self.child(461, "target_r123_0", "MLU580X6"),
        ])]
        with self.assertRaisesRegex(RuntimeError, "ambiguous exact model selection"):
            Moirai._match_selection(parents, normalize_selection({
                "source": "online", "model_name": "target_r123_0",
            }), [{"model_name": "target_r123_0", "hardware": None}])
        with self.assertRaisesRegex(RuntimeError, "no enabled CN model config"):
            Moirai._match_selection(parents, normalize_selection({
                "source": "online", "model_name": "missing_r1_0",
            }), [{"model_name": "missing_r1_0", "hardware": None}])
        selected = Moirai._match_selection(parents, normalize_selection({
            "source": "online", "model_name": "target_r123_0", "hardware": "mlu580",
        }), [{"model_name": "target_r123_0", "hardware": "mlu580"}])
        self.assertEqual([x["configuration_id"] for x in selected[226]], [461])

    def test_mfu_candidate_inherits_the_query_hardware_filter(self):
        parents = [self.parent(226, [
            self.child(460, "target_r123_0", "L20"),
            self.child(461, "target_r123_0", "MLU580X6"),
        ])]
        selection = normalize_selection({"source": "mfu", "hardware": "l20", "top_n": 1})
        candidates = [{"model_name": "target_r123_0", "gputype": "l20",
                       "source": "mfu", "rank": 1}]
        matched = Moirai._match_selection(parents, selection, candidates)
        self.assertEqual([item["configuration_id"] for item in matched[226]], [460])

    def test_duplicate_configuration_across_parents_is_rejected(self):
        child = self.child(460, "target_r123_0")
        parents = [self.parent(226, [child]), self.parent(227, [child])]
        with self.assertRaisesRegex(RuntimeError, "ambiguous exact model selection"):
            Moirai._match_selection(parents, normalize_selection({
                "source": "online", "model_name": "target_r123_0", "hardware": "l20",
            }), [{"model_name": "target_r123_0", "hardware": "l20"}])


class RetryLedgerTest(unittest.TestCase):
    def test_three_retries_are_per_model_and_tmm_fix_resets_only_target(self):
        ledger = RetryLedger()
        commit = "a" * 40

        def observe(mid, job, status="failed"):
            return ledger.observe_job(mid, plan_id=3000, job_id=job, status=status,
                                       observed_at="2026-12-26T18:00:00+00:00")

        first = observe(395, 1)
        self.assertEqual(first["retries_used"], 0)
        self.assertTrue(first["retry_allowed_after_terminal_failure"])
        observe(395, 1)  # repeated poll is not another attempt
        self.assertEqual(ledger.status(395)["retries_used"], 0)

        observe(460, 101)
        for offset in range(1, 4):
            status = observe(395, 1 + offset)
            self.assertEqual(status["retries_used"], offset)
        self.assertEqual(status["retries_remaining"], 0)
        self.assertTrue(status["code_fix_required_for_more_retries"])
        self.assertFalse(status["retry_allowed_after_terminal_failure"])
        self.assertEqual(ledger.status(460)["retries_used"], 0)

        event = ledger.record_verified_tmm_fix(
            395, mr_iid=12,
            mr_url="https://code.byted.org/fanyunqian.1/torch_model_migration/merge_requests/12",
            commit_sha=commit, verified_at="2026-12-26T18:30:00Z",
            diagnosis_ref="artifact:diagnosis-395")
        self.assertEqual(event["previous_retries_used"], 3)
        reset = ledger.status(395)
        self.assertEqual(reset["code_generation"], 1)
        self.assertEqual(reset["retries_used"], 0)
        self.assertEqual(reset["code_fixes"][0]["commit_sha"], commit)
        self.assertEqual(ledger.status(460)["code_generation"], 0)

        new_initial = observe(395, 201)
        self.assertEqual(new_initial["retries_used"], 0)
        self.assertEqual(new_initial["latest_job_id"], 201)
        restored = RetryLedger(ledger.to_dict())
        self.assertEqual(restored.status(395), new_initial)
        self.assertEqual(len(restored.to_dict()["models"]["395"]["generations"][0]["jobs"]), 4)

    def test_code_fix_reset_requires_exhausted_retries_and_failed_latest_job(self):
        ledger = RetryLedger()
        kwargs = {
            "mr_iid": 12,
            "mr_url": "https://code.byted.org/fanyunqian.1/torch_model_migration/merge_requests/12",
            "commit_sha": "a" * 40, "verified_at": "2026-12-26T18:30:00Z",
            "diagnosis_ref": "artifact:diagnosis-395",
        }
        ledger.observe_job(395, plan_id=3000, job_id=1, status="failed")
        with self.assertRaisesRegex(RetryLedgerError, "all ordinary retries"):
            ledger.record_verified_tmm_fix(395, **kwargs)
        for job_id in (2, 3, 4):
            ledger.observe_job(395, plan_id=3000, job_id=job_id, status="failed")
        ledger.observe_job(395, plan_id=3000, job_id=4, status="successful")
        with self.assertRaisesRegex(RetryLedgerError, "latest Job failed"):
            ledger.record_verified_tmm_fix(395, **kwargs)
        ledger.observe_job(395, plan_id=3000, job_id=4, status="failed")
        self.assertEqual(ledger.record_verified_tmm_fix(395, **kwargs)["new_generation"], 1)

    def test_latest_job_uses_ids_not_pagination_or_observation_order(self):
        ledger = RetryLedger()
        for job_id in (4, 2, 3, 1):
            ledger.observe_job(395, plan_id=3000, job_id=job_id, status="failed")
        status = ledger.status(395)
        self.assertEqual(status["retries_used"], 3)
        self.assertEqual(status["latest_job_id"], 4)

    def test_code_fix_reset_requires_exact_mr_and_full_commit(self):
        ledger = RetryLedger()
        kwargs = {
            "mr_iid": 12,
            "mr_url": "https://code.byted.org/fanyunqian.1/torch_model_migration/merge_requests/12",
            "commit_sha": "abc123", "verified_at": "2026-12-26T18:30:00Z",
            "diagnosis_ref": "artifact:diagnosis-395",
        }
        for changes in (
            {"commit_sha": "abc123"},
            {"mr_url": "https://example.invalid/merge_requests/12"},
            {"verified_at": "2026-12-26T18:30:00"},
            {"diagnosis_ref": ""},
            {"repository": "someone/other"},
        ):
            with self.subTest(changes=changes), self.assertRaises(RetryLedgerError):
                ledger.record_verified_tmm_fix(395, **{**kwargs, **changes})
        self.assertEqual(ledger.status(395)["code_generation"], 0)


class MfuDiscoveryTest(unittest.TestCase):
    def envelope(self, columns, rows):
        return {"status": "success", "data": {
            "columns": columns, "rows": rows, "truncated": False,
        }}

    def test_latest_partition_and_grouped_topn(self):
        top_columns = ["p_date", "modelname", "psm", "gputype", "runstepname",
                        "importance", "mfupercent", "smactive"]

        def runner(args):
            sql = args[-3]
            if "SELECT DISTINCT" in sql:
                return self.envelope(["p_date"], [["2026-12-25"]])
            self.assertIn("`[p_date]` = '2026-12-25'", sql)
            return self.envelope(top_columns, [
                ["2026-12-25", "low_r1_0", "pilot_gpu.bu.model_1", "l20", "predict", 10, 1, 2],
                ["2026-12-25", "target_r123_0", "pilot_gpu.bu.model_123", "l20", "predict", 50, 3, 4],
                ["2026-12-25", "target_r123_0", "pilot_gpu.bu.model_123", "l20", "other", 100, 5, 6],
            ])

        discovery = MfuDiscovery({"bytedcli_bin": "unused"}, runner=runner)
        report = discovery.top("l20", 1)
        self.assertEqual(report["partition"], "2026-12-25")
        self.assertEqual(len(report["candidates"]), 1)
        candidate = report["candidates"][0]
        self.assertEqual(candidate["model_name"], "target_r123_0")
        self.assertEqual(candidate["importance"], 100)
        self.assertEqual(candidate["forge_job_id"], 123)
        self.assertEqual(candidate["runsteps"], ["predict", "other"])

    def test_truncation_and_inconsistent_forge_identity_fail_closed(self):
        columns = ["p_date", "modelname", "psm", "gputype", "runstepname",
                   "importance", "mfupercent", "smactive"]

        def truncated(args):
            if "SELECT DISTINCT" in args[-3]:
                return self.envelope(["p_date"], [["2026-12-25"]])
            payload = self.envelope(columns, [])
            payload["data"]["truncated"] = True
            return payload

        with self.assertRaisesRegex(MfuDiscoveryError, "truncated"):
            MfuDiscovery(runner=truncated).top("l20", 1)

        def mismatch(args):
            if "SELECT DISTINCT" in args[-3]:
                return self.envelope(["p_date"], [["2026-12-25"]])
            return self.envelope(columns, [[
                "2026-12-25", "target_r123_0", "pilot_gpu.bu.model_456",
                "l20", "predict", 100, 1, 1,
            ]])

        with self.assertRaisesRegex(MfuDiscoveryError, "consistent Forge"):
            MfuDiscovery(runner=mismatch).top("l20", 1)


if __name__ == "__main__":
    unittest.main()
