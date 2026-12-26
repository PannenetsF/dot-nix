from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from inference_flow.real_plan import (
    LtsTemplateResolver,
    Moirai,
    RealPlanHandler,
    RealPlanError,
    RealPlanValidationError,
    case_test_template,
    normalize_test_template,
    verify_case_precompile,
)
from inference_flow.store import digest


def runtime(image: str, *, precompile="1", scm_version="1.0.0"):
    return {
        "envs": [f"TORCH_CACHING_PRECOMPILE={precompile}", "COMPILATION=serving"],
        "config": {"custom_build_meta": {
            "base_image": image,
            "scms": [{"name": "aml/lagrange/torch_dev", "path": "torch_dev",
                      "version": scm_version}],
        }},
    }


def component():
    return {
        "id": 444, "version": "1.9.x-pt210-daily", "status": "enabled",
        "content_sha256": "a" * 64,
        "label_set_list": [
            {"region": "CN", "labels": [{"key": "gpu_type", "value": gpu},
                                          {"key": "framework", "value": "torch"},
                                          {"key": "architecture", "value": "upr"}],
             "content": {"runtime_template": json.dumps(runtime(image))}}
            for gpu, image in (
                ("L", "base/lagrange.torch210.cuda_serving:1.0.0.30"),
                ("MLU", "base/lagrange.torch210.mlu_serving:1.0.0.9"),
            )
        ],
    }


class TemplateValidationTest(unittest.TestCase):
    def test_strict_task_and_partial_case_versions(self):
        expected = {"snapshot": "1.9.x-pt210-daily", "pilot": "1.9.x-pt210-daily"}
        self.assertEqual(normalize_test_template(expected), expected)
        self.assertEqual(case_test_template({"test_template": {}}), {})
        self.assertEqual(case_test_template({
            "case_extra": json.dumps({"test_template": {"pilot": "1.9.x-pt27-daily"}})
        }), {"pilot": "1.9.x-pt27-daily"})
        for value in (
            None, {}, {"snapshot": expected["snapshot"]},
            {**expected, "perf": "x"},
            {**expected, "snapshot": "latest"},
            {**expected, "pilot": True},
        ):
            with self.subTest(value=value), self.assertRaises(RealPlanValidationError):
                normalize_test_template(value)

    def test_product_center_evidence_covers_l_and_mlu(self):
        resolver = LtsTemplateResolver(lambda: "unused-in-memory-token")
        version = component()
        resolver.component_version = lambda requested, service: version
        result = resolver.validate(
            {"snapshot": "1.9.x-pt210-daily", "pilot": "1.9.x-pt210-daily"},
            ["L20", "MLU580X6"])
        self.assertEqual(set(result["targets"]),
                         {"snapshot:L", "snapshot:MLU", "pilot:L", "pilot:MLU"})
        for target in result["targets"].values():
            self.assertEqual(target["component_version_id"], 444)
            self.assertEqual(target["content_sha256"], "a" * 64)
            self.assertEqual(target["precompile"], "1")
            self.assertEqual(target["scms"][0]["version"], "1.0.0")
            self.assertNotIn("envs", target)

    def test_any_zero_or_ambiguous_precompile_value_fails_closed(self):
        raw = component()
        resolver = LtsTemplateResolver(lambda: "unused")
        resolver._components[("1.9.x-pt210-daily", "snapshot")] = raw
        raw["label_set_list"][0]["content"]["runtime_template"] = json.dumps({
            "envs": ["TORCH_CACHING_PRECOMPILE=0", "TORCH_CACHING_PRECOMPILE=1"],
            "config": runtime("base/lagrange.torch210.cuda_serving:1")["config"],
        })
        with self.assertRaisesRegex(RealPlanError, "non-1"):
            resolver.resolve("1.9.x-pt210-daily", "snapshot", "L20")
        with self.assertRaisesRegex(RealPlanError, "must keep"):
            verify_case_precompile(1, {"snapshot_config": {
                "envs": {"upsert": {"TORCH_CACHING_PRECOMPILE": "0"}, "remove": []}}})
        with self.assertRaisesRegex(RealPlanError, "removes"):
            verify_case_precompile(1, {"pilot_config": {
                "envs": {"upsert": {}, "remove": ["TORCH_CACHING_PRECOMPILE"]}}})
        self.assertEqual(verify_case_precompile(1, {"snapshot_config": {
            "envs": {"upsert": {"TORCH_CACHING_PRECOMPILE": "1"}, "remove": []}}}),
            ["snapshot_config.envs.upsert"])


class FakeTemplateResolver:
    def __init__(self):
        self.calls = []
        self.verified_at = "2026-12-26T00:00:00+00:00"

    def validate(self, template, hardware_types):
        self.calls.append((dict(template), list(hardware_types)))
        targets = {}
        for hardware in sorted(set(hardware_types)):
            gpu = LtsTemplateResolver.gpu_type(hardware)
            for service in ("snapshot", "pilot"):
                targets[f"{service}:{gpu}"] = {
                    "version": template[service], "gpu_type": gpu,
                    "component_version_id": 444 if service == "snapshot" else 442,
                    "content_sha256": ("a" if service == "snapshot" else "b") * 64,
                    "config_digest": digest([service, gpu]),
                    "precompile": "1",
                }
        return {
            "product_name": "Inference", "region": "CN", "template": dict(template),
            "targets": targets, "template_digest": digest(targets),
            "verified_at": self.verified_at,
        }


class FakeStore:
    def __init__(self):
        self.events = []

    def add_model(self, *args):
        return None

    def get_model(self, *args):
        return None

    def update_model(self, *args, **kwargs):
        return None

    def event(self, *args):
        self.events.append(args)


class FakeMoirai(Moirai):
    def __init__(self):
        self.created = None
        self.raw_templates = {}
        self.precompile = {}

    @staticmethod
    def model(mid, name, hardware, forge_id):
        uuid = f"uuid-{mid}"
        return {
            "model_case_id": mid, "case_uuid": uuid, "model_name": name,
            "model_id": str(100 + mid), "case_status": 1, "case_region": "CN",
            "hardware": hardware, "source_type": hardware,
            "snapshot_service_id": f"snapshot-{mid}",
            "pilot_service_id": f"pilot-{mid}",
            "base_pilot_service_id": f"pilot-{mid}",
            "forge_job_id": forge_id,
        }

    def setup_two(self):
        self.models = [
            self.model(1, "target_l20_r1_0", "L20", 1),
            self.model(2, "target_mlu_r2_0", "MLU580X6", 2),
        ]
        return self

    def collection(self, collection_id):
        return {"collection_uuid": "collection-uuid", "collection_name": "yunqian_lts1.9_test",
                "collection_status": 1, "collection_domain": "serving"}

    def catalog(self):
        assertions = {aid: {"id": aid, "status": 1} for aid in (45, 53, 64, 65)}
        return {"assertions": assertions, "catalog_digest": "catalog", "total": 4}

    def parents(self, collection_id):
        return [{"id": 900, "model_cases": self.models}]

    def _verify_online_model(self, parent_id, info, model, raw):
        return {"status": "verified", "discovery_digest": f"online-{raw['id']}"}

    def post(self, path, body):
        if path == "/serving/get-bu-case-info":
            return {"case_info": {
                "id": 900, "case_type": "BU_CASE", "case_status": 1,
                "case_region": "CN", "bu": "demo", "qa": "tester",
                "collection_ids": [139], "model_cases": self.models,
            }}
        if path == "/serving/get-case-detail":
            mid = body["case_id"]
            source = next(model for model in self.models if model["model_case_id"] == mid)
            raw = {
                key: value for key, value in source.items()
                if key not in {"model_case_id", "model_id", "forge_job_id"}
            }
            raw.update({
                "id": mid, "case_info_id": 900, "model_status": 1,
                "model_case_extra1": str(100 + mid),
                "model_case_extra3": f"age2.demo.{mid}",
                "case_assert": [53, 64, 65], "test_template": self.raw_templates.get(mid, {}),
                "snapshot_config": {"envs": {"upsert": {}, "remove": []}},
                "pilot_config": {"envs": {"upsert": {}, "remove": []}},
            })
            if mid in self.precompile:
                raw["snapshot_config"]["envs"]["upsert"]["TORCH_CACHING_PRECOMPILE"] = \
                    self.precompile[mid]
            return {"case_info": raw}
        if path == "/serving/create-task-new":
            self.created = body
            return {"code": 0, "plan_id": 3099}
        raise AssertionError(f"unexpected Moirai path {path}")


class TaskTemplateScopeTest(unittest.TestCase):
    def setUp(self):
        self.moirai = FakeMoirai().setup_two()
        self.resolver = FakeTemplateResolver()
        self.template = {"snapshot": "1.9.x-pt210-daily",
                         "pilot": "1.9.x-pt210-daily"}
        self.candidates = [
            {"model_name": "target_l20_r1_0", "query_hardware": "l20",
             "forge_job_id": 1, "rank": 1},
            {"model_name": "target_mlu_r2_0", "query_hardware": "mlu580",
             "forge_job_id": 2, "rank": 1},
        ]
        self.selection = {"source": "mfu", "hardware": "both", "top_n": 1}

    def freeze(self):
        return self.moirai.freeze_scope(
            139, selection=self.selection, selection_candidates=self.candidates,
            selection_discovery={"source": "mfu", "hardware": "both"},
            acceptance_goal="snapshot", test_template=self.template,
            template_resolver=self.resolver)

    def test_both_hardware_scope_freezes_templates_and_ignores_check_time_for_drift(self):
        scope = self.freeze()
        self.assertEqual(scope["selected_case_ids"], [1, 2])
        self.assertEqual([m["hardware"] for m in scope["models"]], ["L20", "MLU580X6"])
        self.assertEqual(scope["test_template"], self.template)
        self.assertTrue(all(m["effective_test_template"] == self.template
                            for m in scope["models"]))
        first_digest = scope["scope_digest"]
        self.resolver.verified_at = "2026-12-26T00:01:00+00:00"
        reread = self.freeze()
        self.assertEqual(reread["scope_digest"], first_digest)
        self.assertEqual(len(self.resolver.calls), 2)

    def test_conflicting_case_template_and_precompile_override_reject_scope(self):
        self.moirai.raw_templates[1] = {"snapshot": "1.9.x-pt27-daily"}
        with self.assertRaisesRegex(RealPlanError, "conflicting|mixed-template"):
            self.freeze()
        self.moirai.raw_templates[1] = {}
        self.moirai.precompile[1] = "0"
        with self.assertRaisesRegex(RealPlanError, "must keep"):
            self.freeze()

    def test_preflight_preview_and_create_payload_carry_top_level_template(self):
        with tempfile.TemporaryDirectory(prefix="flow-template-submit-") as tmp:
            handler = RealPlanHandler.__new__(RealPlanHandler)
            handler.engine = SimpleNamespace(data_dir=Path(tmp), default_config={})
            handler.store = FakeStore()
            handler.moirai = self.moirai
            handler.template_resolver = self.resolver
            handler._pilot_sample_preflight = lambda ctx, scope: {
                "status": "disabled", "models": {}}
            handler._approved = lambda ctx, gate: None
            self.moirai._resolve_selection_candidates = lambda selection, config: (
                self.candidates, {"source": "mfu", "hardware": "both"})
            ctx = {
                "run_id": "run_template01",
                "config": {"real_plan": {
                    "collection_id": 139, "operator": "tester",
                    "plan_name_prefix": "pt210_test", "acceptance_goal": "snapshot",
                    "selection": dict(self.selection),
                }},
            }
            preflight = handler.n_integration_preflight(ctx)
            self.assertEqual(preflight["test_template"], self.template)
            self.assertEqual(preflight["request"]["test_template"], self.template)
            state = handler.load(ctx)
            self.assertEqual(state["request_digest"], digest(state["request"]))
            handler.n_integration_assemble(ctx)
            submitted = handler.n_plan_submit(ctx)
            self.assertEqual(submitted["plan_id"], 3099)
            self.assertIsNotNone(self.moirai.created)
            self.assertEqual(self.moirai.created["test_template"], self.template)
            self.assertEqual(self.moirai.created["case_ids"], [1, 2])
            self.assertEqual(self.moirai.created["bu_case_ids"], [])
            self.assertEqual(handler.load(ctx)["phase"], "submitted")

    def test_top_five_each_resolves_ten_distinct_children(self):
        models, candidates = [], []
        for selector, hardware, prefix in (
                ("l20", "L20", "l"), ("mlu580", "MLU580X6", "m")):
            for rank in range(1, 6):
                mid = len(models) + 1
                name = f"{prefix}_model_{rank}_r{mid}_0"
                models.append(self.moirai.model(mid, name, hardware, mid))
                candidates.append({"model_name": name, "query_hardware": selector,
                                   "forge_job_id": mid, "rank": rank})
        parents = [{"id": 900, "model_cases": models}]
        selected = Moirai._match_selection(parents, self.selection | {"top_n": 5}, candidates)
        ids = [item["configuration_id"] for items in selected.values() for item in items]
        self.assertEqual(len(ids), 10)
        self.assertEqual(len(set(ids)), 10)
        self.assertEqual(sum(1 for item in selected[900]
                             if item["listed_model"]["hardware"] == "L20"), 5)
        self.assertEqual(sum(1 for item in selected[900]
                             if item["listed_model"]["hardware"] == "MLU580X6"), 5)


if __name__ == "__main__":
    unittest.main()
