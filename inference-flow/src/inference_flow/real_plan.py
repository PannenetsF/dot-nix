"""Real, auditable CN Serving collection-Plan adapter.

The adapter intentionally implements a narrow path: an existing test collection,
inherited Case/service baselines, and no fabricated source or SCM versions.
Nothing in this module treats Plan creation or complete pagination as test pass.
"""
from __future__ import annotations

import hashlib
import json
import re
import shlex
import shutil
import subprocess
import time
import urllib.error
import urllib.request
from concurrent.futures import Future, ThreadPoolExecutor, wait
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .agent_diagnosis import ClaudeCodeAgent
from .store import digest, redact

MOIRAI = "https://moirai.byted.org/platform"
SUCCESS = {1, 5, 6}
FAILED = {2}
STOPPED = {3, 4}
RUNNING = {0, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17, 18, 19}
PACKAGE_RE = re.compile(r"((?:age2|are3)\.[A-Za-z0-9._-]+)$")
FORBIDDEN_PRECOMPILE_ZERO = "TORCH_CACHING_PRECOMPILE=0"
REPRO_LOGS = "recompiles_verbose,guards,dynamic,+torch._dynamo.package,+graph_breaks"


class RealPlanError(RuntimeError):
    pass


class RealPlanValidationError(RealPlanError, ValueError):
    """Invalid run input; safe to return as an HTTP 400."""


HARDWARE_BY_SELECTOR = {"l20": "L20", "mlu580": "MLU580X6"}
MFU_HARDWARE_CHOICES = {*HARDWARE_BY_SELECTOR, "both"}
LTS_TEMPLATE_VERSIONS = {"1.9.x-pt27-daily", "1.9.x-pt210-daily"}
DEFAULT_LTS_TEMPLATE = "1.9.x-pt210-daily"
PRODUCT_CENTER_PATH = "/api/v3/tlearner2/product_center/component_versions/detail"
TEMPLATE_EXCLUDED_ENVS = {"HARDWARE_TYPE", "METRICS_PREFIX", "PACKAGE_TYPE"}


def normalize_selection(value: Any) -> dict[str, Any]:
    """Validate only the run-level model selector; remote resolution comes later."""
    if not isinstance(value, dict):
        raise RealPlanValidationError("selection must be an object")
    source = value.get("source")
    if source == "mfu":
        allowed = {"source", "hardware", "top_n"}
        if set(value) != allowed:
            raise RealPlanValidationError("MFU selection requires exactly source, hardware and top_n")
        hardware = str(value.get("hardware") or "").lower()
        if hardware not in MFU_HARDWARE_CHOICES:
            raise RealPlanValidationError("MFU hardware must be l20, mlu580 or both")
        top_n = value.get("top_n")
        if type(top_n) is not int or isinstance(top_n, bool) or not 1 <= top_n <= 50:
            raise RealPlanValidationError("MFU top_n must be an integer from 1 to 50")
        return {"source": "mfu", "hardware": hardware, "top_n": top_n}
    if source == "online":
        allowed = {"source", "model_name", "hardware"}
        if set(value) - allowed or not {"source", "model_name"} <= set(value):
            raise RealPlanValidationError("online selection allows source, exact model_name and optional hardware")
        name = value.get("model_name")
        if (not isinstance(name, str) or not 1 <= len(name) <= 256 or
                not re.fullmatch(r"[A-Za-z0-9_.-]+", name)):
            raise RealPlanValidationError("online model_name must be the complete exact model name")
        hardware = value.get("hardware")
        if hardware in (None, "", "any"):
            hardware = None
        else:
            hardware = str(hardware).lower()
            if hardware not in HARDWARE_BY_SELECTOR:
                raise RealPlanValidationError("online hardware filter must be empty, l20 or mlu580")
        return {"source": "online", "model_name": name, "hardware": hardware}
    raise RealPlanValidationError("selection.source must be mfu or online")


def normalize_goal(value: Any, *, allow_legacy_full_plan: bool = False) -> str:
    goal = str(value or "").strip()
    if goal not in {"snapshot", "pilot"} | ({"full_plan"} if allow_legacy_full_plan else set()):
        raise RealPlanValidationError("acceptance_goal must be snapshot or pilot")
    return goal


def normalize_test_template(value: Any, *, require_both: bool = True) -> dict[str, str]:
    """Validate explicit task versions and partial Case-level overrides."""
    if not isinstance(value, dict):
        raise RealPlanValidationError("test_template must be a JSON object")
    if set(value) - {"snapshot", "pilot"}:
        raise RealPlanValidationError("test_template accepts only snapshot/pilot")
    if require_both and set(value) != {"snapshot", "pilot"}:
        raise RealPlanValidationError(
            "test_template must contain exactly snapshot and pilot LTS versions")
    result = {}
    for service, version in value.items():
        if not isinstance(version, str) or version.strip() not in LTS_TEMPLATE_VERSIONS:
            if require_both:
                raise RealPlanValidationError(
                    f"test_template.{service} must be one of: {', '.join(sorted(LTS_TEMPLATE_VERSIONS))}")
            raise RealPlanValidationError(
                f"Case test_template.{service} is not an allowlisted LTS version")
        result[service] = version.strip()
    return result


def case_test_template(raw: dict[str, Any]) -> dict[str, str]:
    """Mirror Moirai: an explicit Case test_template wins over case_extra."""
    if "test_template" in raw:
        value = raw.get("test_template")
    else:
        extra = raw.get("case_extra")
        if isinstance(extra, str):
            try:
                extra = json.loads(extra) if extra else {}
            except json.JSONDecodeError:
                raise RealPlanError("model Case has invalid case_extra JSON") from None
        value = extra.get("test_template") if isinstance(extra, dict) else None
    return normalize_test_template(value, require_both=False) if value is not None else {}


def normalize_real_run_overrides(config: Any) -> dict[str, Any]:
    """API whitelist: callers may choose goal/models/template but not execution defaults."""
    if not isinstance(config, dict) or set(config) != {"real_plan"}:
        raise RealPlanValidationError("real Plan overrides may only contain real_plan")
    overrides = config["real_plan"]
    allowed = {"acceptance_goal", "selection", "test_template"}
    if not isinstance(overrides, dict) or set(overrides) - allowed:
        raise RealPlanValidationError(
            "only acceptance_goal, selection and test_template may be overridden for a real Plan run")
    result: dict[str, Any] = {}
    if "acceptance_goal" in overrides:
        result["acceptance_goal"] = normalize_goal(overrides["acceptance_goal"])
    if "selection" in overrides:
        result["selection"] = normalize_selection(overrides["selection"])
    if "test_template" in overrides:
        result["test_template"] = normalize_test_template(overrides["test_template"])
    if not result:
        raise RealPlanValidationError("empty real Plan override")
    return {"real_plan": result}


def _parse_json_container(value: Any) -> Any:
    if isinstance(value, str) and value.lstrip().startswith(("{", "[")):
        try:
            return json.loads(value)
        except json.JSONDecodeError:
            return value
    return value


def verify_case_precompile(model_id: int, raw: dict[str, Any]) -> list[str]:
    """Reject Case env overrides/removals that would defeat template =1.

    Only configuration fields that participate in task composition are read;
    unrelated historical run evidence in case_extra is not treated as current
    configuration.  Values are never copied into scope or reports.
    """
    checked = []

    def visit(value: Any, path: str) -> None:
        value = _parse_json_container(value)
        if isinstance(value, dict):
            if "TORCH_CACHING_PRECOMPILE" in value:
                if str(value["TORCH_CACHING_PRECOMPILE"]) != "1":
                    raise RealPlanError(
                        f"model config {model_id}: {path} must keep TORCH_CACHING_PRECOMPILE=1")
                checked.append(path)
            remove = value.get("remove")
            if isinstance(remove, list) and "TORCH_CACHING_PRECOMPILE" in remove:
                raise RealPlanError(
                    f"model config {model_id}: {path} removes TORCH_CACHING_PRECOMPILE")
            for key in ("envs", "upsert"):
                if key in value:
                    visit(value[key], f"{path}.{key}" if path else key)
        elif isinstance(value, list):
            for index, item in enumerate(value):
                if isinstance(item, str):
                    if item.startswith("TORCH_CACHING_PRECOMPILE="):
                        if item != "TORCH_CACHING_PRECOMPILE=1":
                            raise RealPlanError(
                                f"model config {model_id}: {path} must keep TORCH_CACHING_PRECOMPILE=1")
                        checked.append(f"{path}[{index}]")
                else:
                    visit(item, f"{path}[{index}]")
        elif isinstance(value, str) and "TORCH_CACHING_PRECOMPILE" in value:
            raise RealPlanError(
                f"model config {model_id}: ambiguous {path} precompile setting; refusing to guess")

    for field in ("snapshot_config", "pilot_config", "snapshot_update_env",
                  "pilot_update_env", "env_info"):
        if field in raw:
            visit(raw[field], field)
    return sorted(set(checked))


def _canonical(value: Any) -> bytes:
    return json.dumps(value, ensure_ascii=False, sort_keys=True,
                      separators=(",", ":"), allow_nan=False).encode()


def _write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_bytes(_canonical(value) + b"\n")
    temporary.chmod(0o600)
    temporary.replace(path)


def _ids(value: Any) -> list[int]:
    if value is None:
        return []
    parts = value if isinstance(value, list) else str(value or "").split(",")
    result = []
    for part in parts:
        text = str(part).strip()
        if text.isdigit() and int(text) > 0:
            result.append(int(text))
    return sorted(set(result))


def _package(raw: dict[str, Any], linked: dict[str, Any]) -> tuple[str, str]:
    value = str(raw.get("model_case_extra3") or linked.get("model_case_extra3") or
                linked.get("package") or "").strip()
    if value:
        return value, "model_case_extra3"
    # Cases 395/408 predate persisted package names. Their explicit source
    # services still end in the exact package; do not mutate the shared Cases.
    candidates = []
    for field in ("pilot_service_id", "snapshot_service_id"):
        service = str(raw.get(field) or linked.get(field) or "")
        match = PACKAGE_RE.search(service)
        candidates.append(match.group(1) if match else "")
    if candidates[0] and candidates[0] == candidates[1]:
        return candidates[0], "source_service_suffix_compatibility"
    raise RealPlanError(f"model {raw.get('id')}: package is empty and source-service suffixes disagree")


def _stage_hint(reason: str) -> str:
    text = str(reason or "").lower()
    patterns = (
        ("fetch_dense", r"fetch\s*dense|dense.*(?:下载|拉取)"),
        ("version_resolution", r"版本.*(?:查询|解析).*失败|version.*(?:query|resolve|lookup).*fail"),
        ("baseline_setup", r"基准.*部署.*失败|baseline.*deployment"),
        ("perf", r"maas\s*perf|open\s*perf|压测"),
        # 31000009 is a Diff sample-threshold failure even when Moirai's
        # generic operation label says "create Pilot Diff".
        ("pilot_diff", r"31000009|采样请求不足|样本.*不足|pilot\s*diff|预估分|prediction.*diff"),
        ("snapshot_dump", r"snapshot.*dump|dump.*失败|torch_dense_convert"),
        ("pilot_create", r"创建.*pilot|create.*pilot"),
        ("artifact_resolve", r"tos.*路径|上传.*tos"),
        ("build", r"构建|build"),
        ("deployment", r"部署|扩容|deployment"),
    )
    for stage, pattern in patterns:
        if re.search(pattern, text):
            return stage
    return "unknown"


def normalize_pilot_sample_psm(value: Any) -> str:
    """Return the base PSM used by request-sample/TOS namespace lookups.

    Full Bernard IDs such as ``pilot_gpu.bu.model_123_age2.4x-nvidia.l20...``
    remain untouched for deployment reads.  Only a recognized package suffix
    is removed here; malformed or non-Pilot values return an empty string.
    """
    text = str(value or "").strip()
    if not re.match(r"^pilot(?:_[a-z0-9]+)?\.[A-Za-z0-9_.-]+\.model_\d+", text):
        return ""
    return re.sub(r"_(?:age2|are3)\.[A-Za-z0-9._-]+$", "", text)


def pilot_sample_psm(model: dict[str, Any]) -> tuple[str, str]:
    for field in ("base_pilot_service_id", "pilot_psm", "pilot_service_id"):
        raw = model.get(field)
        base = normalize_pilot_sample_psm(raw)
        if base:
            return base, field
    return "", ""


class TlarchPilotInputs:
    """Read-only Pilot sample lookup; credentials stay in process memory."""

    def __init__(self, config: dict[str, Any] | None = None, timeout: float = 45):
        config = config or {}
        self.timeout = float(config.get("sample_query_timeout_seconds", timeout))
        self.bytedcli = (config.get("bytedcli_bin") or shutil.which("bytedcli") or
                         ("/opt/node-v22.24.0/bin/bytedcli"
                          if Path("/opt/node-v22.24.0/bin/bytedcli").exists() else "bytedcli"))
        self._token: str | None = None

    def jwt(self) -> str:
        if self._token:
            return self._token
        try:
            result = subprocess.run([self.bytedcli, "--json", "auth", "get-bytecloud-jwt-token"],
                                    capture_output=True, timeout=30, check=False)
            payload = json.loads(result.stdout.decode("utf-8", errors="replace"))
            token = (payload.get("data") or {}).get("jwt")
            if result.returncode != 0 or not isinstance(token, str) or not token:
                raise ValueError("JWT unavailable")
            self._token = token
            return token
        except (OSError, subprocess.TimeoutExpired, json.JSONDecodeError, ValueError):
            raise RealPlanError("read-only TLArch authentication unavailable") from None

    def query(self, source_psm: str, model_name: str, req_num: int = 1000,
              at_least_req_num: int = 200) -> dict[str, Any]:
        body = {"source_psm": source_psm, "model_names": [model_name],
                "req_num": req_num, "at_least_req_num": at_least_req_num,
                "model_framework": "manhattan"}
        request = urllib.request.Request(
            "https://tlarch-api.bytedance.net/api/v3/tlearner2/pilot_testing/get_model_inputs",
            data=_canonical(body),
            headers={"Content-Type": "application/json", "Accept": "application/json",
                     "x-jwt-token": self.jwt(), "x-lgx-admin-control-plane": "cn",
                     "x-lgx-admin-region": "cn", "x-lgx-admin-domain-id": "online",
                     "X-Lagrange-Platform": "LagrangeAdmin"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read(8 * 1024 * 1024 + 1)
            payload = json.loads(raw)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            raise RealPlanError("get_model_inputs transport/response failure") from None
        if not isinstance(payload, dict) or payload.get("code") not in (0, None):
            raise RealPlanError("get_model_inputs returned a nonzero code")
        items = (payload.get("data") or {}).get("model_input_items") or []
        item = next((x for x in items if isinstance(x, dict) and
                     x.get("model_name") == model_name), items[0] if items else {})
        paths = item.get("req_tos_paths") or []
        if not isinstance(paths, list):
            raise RealPlanError("get_model_inputs returned invalid req_tos_paths")
        partitions = []
        for path in paths:
            match = re.search(r"/predict_online/([^/]+)/", str(path))
            if match and match.group(1) not in partitions:
                partitions.append(match.group(1))
        return {"source_psm": source_psm, "model_name": model_name,
                "path_count": len(paths), "enough": item.get("enough"),
                "partitions": partitions[-8:], "req_num": req_num,
                "at_least_req_num": at_least_req_num,
                "identity_basis": "get_model_inputs; not proof of the backend create-Job request"}



class LtsTemplateResolver:
    """Read-only product-center validation and freeze of explicit LTS templates."""

    def __init__(self, jwt_provider: Any, *, timeout: float = 30):
        self.jwt_provider = jwt_provider
        self.timeout = timeout
        self._components: dict[tuple[str, str], dict[str, Any]] = {}

    @staticmethod
    def gpu_type(hardware: str) -> str:
        value = str(hardware or "").upper()
        if value == "L20":
            return "L"
        if value == "MLU580X6":
            return "MLU"
        raise RealPlanError(f"cannot choose an LTS template for hardware {hardware!r}")

    def component_version(self, version: str, service: str) -> dict[str, Any]:
        component = {"snapshot": "Snapshot", "pilot": "Pilot"}[service]
        cache_key = (version, service)
        if cache_key in self._components:
            return self._components[cache_key]
        request = urllib.request.Request(
            "https://tlarch-api.bytedance.net" + PRODUCT_CENTER_PATH,
            data=_canonical({"product_name": "Inference", "component_name": component,
                             "version": version}),
            headers={"Content-Type": "application/json", "Accept": "application/json",
                     "x-jwt-token": self.jwt_provider(), "x-lgx-admin-control-plane": "cn",
                     "x-lgx-admin-region": "cn", "x-lgx-admin-domain-id": "online",
                     "X-Lagrange-Platform": "LagrangeAdmin"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read(32 * 1024 * 1024 + 1)
            payload = json.loads(raw)
        except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
            raise RealPlanError(f"LTS template lookup unavailable: {component}/{version}") from None
        if (not isinstance(payload, dict) or payload.get("code") not in (0, None) or
                not isinstance(payload.get("data"), dict) or
                not isinstance(payload["data"].get("component_version"), dict)):
            raise RealPlanError(f"LTS template does not exist or is invalid: {component}/{version}")
        component_version = payload["data"]["component_version"]
        if (component_version.get("version") != version or
                component_version.get("status") != "enabled" or
                type(component_version.get("id")) is not int or
                not isinstance(component_version.get("content_sha256"), str) or
                not re.fullmatch(r"[0-9a-f]{64}", component_version["content_sha256"])):
            raise RealPlanError(
                f"LTS template is not enabled with stable version evidence: {component}/{version}")
        self._components[cache_key] = component_version
        return component_version

    def resolve(self, version: str, service: str, hardware: str) -> dict[str, Any]:
        gpu = self.gpu_type(hardware)
        component_version = self.component_version(version, service)
        matched = []
        for item in component_version.get("label_set_list") or []:
            if not isinstance(item, dict) or item.get("region") != "CN":
                continue
            labels = {str(label.get("key")): str(label.get("value"))
                      for label in item.get("labels") or [] if isinstance(label, dict)}
            if labels.get("gpu_type") != gpu:
                continue
            if labels.get("framework") not in (None, "torch"):
                continue
            if labels.get("architecture") not in (None, "upr"):
                continue
            content = item.get("content")
            raw = content.get("runtime_template") if isinstance(content, dict) else None
            if isinstance(raw, str):
                try:
                    raw = json.loads(raw)
                except json.JSONDecodeError:
                    raise RealPlanError(
                        f"LTS runtime template is not valid JSON: {service}/{version}/{gpu}") from None
            if isinstance(raw, dict):
                matched.append(raw)
        if len(matched) != 1:
            raise RealPlanError(
                f"LTS template must have exactly one CN {gpu} runtime config: "
                f"{service}/{version}; matched={len(matched)}")
        raw = matched[0]
        env = {}
        for line in raw.get("envs") or []:
            if not isinstance(line, str) or "=" not in line:
                continue
            name, value = line.split("=", 1)
            name = name.strip()
            if name == "TORCH_CACHING_PRECOMPILE" and value != "1":
                raise RealPlanError(
                    f"LTS template contains forbidden/non-1 TORCH_CACHING_PRECOMPILE: "
                    f"{service}/{version}/{gpu}")
            if name and name not in TEMPLATE_EXCLUDED_ENVS:
                env[name] = value
        if env.get("TORCH_CACHING_PRECOMPILE") != "1":
            raise RealPlanError(
                f"LTS template must explicitly verify TORCH_CACHING_PRECOMPILE=1: "
                f"{service}/{version}/{gpu}")
        meta = ((raw.get("config") or {}).get("custom_build_meta") or {})
        scms = meta.get("scms") or []
        if not isinstance(scms, list) or not scms:
            raise RealPlanError(f"LTS template has no frozen SCM list: {service}/{version}/{gpu}")
        pins = []
        for scm in scms:
            if (not isinstance(scm, dict) or
                    not all(isinstance(scm.get(field), str) and scm[field].strip()
                            for field in ("name", "path", "version"))):
                raise RealPlanError(f"LTS template has a versionless/invalid SCM: {service}/{version}/{gpu}")
            pins.append(scm)
        image = meta.get("base_image")
        if not isinstance(image, str) or not image.strip():
            raise RealPlanError(f"LTS template has no base image: {service}/{version}/{gpu}")
        pt_match = re.search(r"-pt(\d+)-daily$", version)
        if not pt_match or f"torch{pt_match.group(1)}" not in image.lower():
            raise RealPlanError(f"LTS template version and base image disagree: {service}/{version}/{gpu}")
        config = {"envs": {"upsert": env, "remove": []},
                  "scms": {"upsert": pins, "remove": []}, "base_image": image.strip()}
        return {
            "version": version, "component": "Snapshot" if service == "snapshot" else "Pilot",
            "component_version_id": component_version.get("id"),
            "status": component_version.get("status"),
            "content_sha256": component_version.get("content_sha256"),
            "region": "CN", "gpu_type": gpu, "base_image": image.strip(),
            "scms": [{"name": scm["name"], "path": scm["path"], "version": scm["version"]}
                     for scm in pins],
            "env_names": sorted(env), "precompile": env["TORCH_CACHING_PRECOMPILE"],
            "config_digest": digest(config),
        }

    def validate(self, template: dict[str, str], hardware_types: list[str]) -> dict[str, Any]:
        # Cache only within this hardware fan-out.  A later preflight/submit
        # readback must observe the current enabled/content hash again.
        self._components.clear()
        targets = {}
        for hardware in sorted(set(hardware_types)):
            for service in ("snapshot", "pilot"):
                evidence = self.resolve(template[service], service, hardware)
                targets[f"{service}:{evidence['gpu_type']}"] = evidence
        return {
            "product_name": "Inference", "region": "CN",
            "template": dict(template), "targets": targets,
            "template_digest": digest(targets),
            "verified_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "validation": "enabled exact product-center version; unique CN L/MLU runtime; "
                          "versioned SCMs and base image; TORCH_CACHING_PRECOMPILE=1",
        }


def task_url(plan_id: int) -> str:
    return ("https://lagrange-admin.bytedance.net/coresrv/product_center/product_list?"
            "name=Inference&region=cn&tab=integration_test&integration_test_tab=plan"
            f"&integration_test_plan_id={plan_id}")


class Moirai:
    def __init__(self, timeout: float = 90):
        self.timeout = timeout

    def post(self, path: str, body: dict[str, Any]) -> dict[str, Any]:
        request = urllib.request.Request(
            MOIRAI + path, data=_canonical(body),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                raw = response.read(32 * 1024 * 1024 + 1)
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                payload = json.loads(exc.read(8192))
                detail = str(payload.get("msg") or payload.get("error") or "")[:500]
            except Exception:
                pass
            raise RealPlanError(f"Moirai HTTP {exc.code} {path}: {detail}") from None
        except (urllib.error.URLError, TimeoutError) as exc:
            raise RealPlanError(f"Moirai transport failure {path}: {type(exc).__name__}") from None
        if len(raw) > 32 * 1024 * 1024:
            raise RealPlanError(f"Moirai response too large: {path}")
        try:
            data = json.loads(raw)
        except json.JSONDecodeError:
            raise RealPlanError(f"Moirai returned non-JSON: {path}") from None
        if not isinstance(data, dict):
            raise RealPlanError(f"Moirai response is not an object: {path}")
        if data.get("code") not in (0, None):
            raise RealPlanError(f"Moirai {path}: code={data.get('code')} msg={str(data.get('msg'))[:500]}")
        return data

    def collection(self, collection_id: int) -> dict[str, Any]:
        found = []
        total = None
        for page in range(1, 51):
            data = self.post("/test-collection/list", {
                "page": page, "page_size": 200,
                "collection_domain": "serving", "domain": "serving",
            })
            rows = data.get("collection_list")
            count = data.get("total")
            if not isinstance(rows, list) or type(count) is not int:
                raise RealPlanError("invalid collection-list pagination")
            total = count if total is None else total
            if total != count:
                raise RealPlanError("collection list changed during pagination")
            found.extend(row for row in rows if row.get("collection_id") == collection_id)
            if len(rows) + (page - 1) * 200 >= count:
                break
            if not rows:
                raise RealPlanError("incomplete collection pagination")
        if len(found) != 1:
            raise RealPlanError(f"collection {collection_id} must resolve exactly once")
        row = found[0]
        if (row.get("collection_name") != "yunqian_lts1.9_test" or
                row.get("collection_domain") != "serving" or
                row.get("collection_status") != 1):
            raise RealPlanError("collection name/domain/status does not match the approved target")
        return row

    def parents(self, collection_id: int) -> list[dict[str, Any]]:
        result, total = [], None
        for page in range(1, 101):
            data = self.post("/serving/get-bu-case-list", {
                "collection_ids": [collection_id], "page": page, "page_size": 100,
            })
            rows, count = data.get("case_list"), data.get("total")
            if (not isinstance(rows, list) or type(count) is not int or
                    data.get("page") != page or data.get("page_size") != 100):
                raise RealPlanError("invalid parent Case pagination")
            total = count if total is None else total
            if total != count:
                raise RealPlanError("parent Case list changed during pagination")
            result.extend(rows)
            if len(result) >= count:
                break
            if not rows:
                raise RealPlanError("incomplete parent Case pagination")
        if len(result) != total or len({row.get("id") for row in result}) != total or total == 0:
            raise RealPlanError("inconsistent parent Case scope")
        return result

    def catalog(self) -> dict[str, Any]:
        rows, total = [], None
        for page in range(1, 21):
            data = self.post("/assert-list", {"page": page, "page_size": 100})
            batch = data.get("assert_list")
            count = data.get("total")
            if not isinstance(batch, list) or type(count) is not int:
                raise RealPlanError("invalid assertion catalog page")
            total = count if total is None else total
            if total != count:
                raise RealPlanError("assertion catalog changed during pagination")
            rows.extend(batch)
            if len(rows) >= count:
                break
            if not batch:
                raise RealPlanError("incomplete assertion catalog pagination")
        by_id = {}
        for row in rows:
            identity = row.get("assert_id")
            if type(identity) is not int:
                raise RealPlanError("invalid assertion ID")
            by_id[identity] = {
                "id": identity, "code": row.get("assert_code"),
                "handler": row.get("assert_handler"), "status": row.get("assert_status"),
                "uuid": row.get("assert_uuid"),
            }
        return {"total": total, "assertions": by_id, "catalog_digest": digest(by_id)}

    def _resolve_selection_candidates(self, selection: dict[str, Any],
                                      discovery_config: dict[str, Any] | None = None
                                      ) -> tuple[list[dict[str, Any]], dict[str, Any] | None]:
        if selection["source"] == "online":
            return [{"model_name": selection["model_name"],
                      "hardware": selection.get("hardware"), "source": "online"}], None
        from .mfu import MfuDiscovery
        discovery = MfuDiscovery(discovery_config or {})
        hardware = selection["hardware"]
        if hardware != "both":
            report = discovery.top(hardware, selection["top_n"])
            candidates = [{**candidate, "query_hardware": hardware}
                          for candidate in report["candidates"]]
            return candidates, report
        reports = {}
        candidates = []
        for selector in ("l20", "mlu580"):
            report = discovery.top(selector, selection["top_n"])
            reports[selector] = report
            candidates.extend({**candidate, "query_hardware": selector}
                               for candidate in report["candidates"])
        return candidates, {
            "source": "mfu", "hardware": "both", "top_n": selection["top_n"],
            "selection_policy": "independent Top-N for l20 and mlu580; exact child IDs",
            "queries": reports,
        }

    @staticmethod
    def _match_selection(listed_parents: list[dict[str, Any]], selection: dict[str, Any],
                         candidates: list[dict[str, Any]]) -> dict[int, list[dict[str, Any]]]:
        """Resolve name+hardware to unique existing collection child configs.

        A BU parent may contain many model configurations.  Matching stops at
        the child ID; direct BU parent IDs are never submitted on their own.
        """
        records = []
        for parent in listed_parents:
            parent_id = parent.get("id")
            if type(parent_id) is not int:
                raise RealPlanError("invalid parent ID during model selection")
            for model in parent.get("model_cases") or []:
                if (not isinstance(model, dict) or model.get("case_status") != 1 or
                        model.get("case_region") != "CN"):
                    continue
                mid = model.get("model_case_id")
                if type(mid) is int:
                    records.append((parent_id, model))
        selected: dict[int, list[dict[str, Any]]] = {}
        used_ids: set[int] = set()
        errors = []
        for candidate in candidates:
            name = candidate.get("model_name")
            if selection["source"] == "mfu":
                # Each discovery query carries its own GPU filter.  This is
                # essential for hardware=both and for same-named L20/MLU children.
                query_hardware = candidate.get("query_hardware")
                if query_hardware is None and selection["hardware"] != "both":
                    query_hardware = selection["hardware"]
                if query_hardware not in HARDWARE_BY_SELECTOR:
                    errors.append(f"discovery candidate lacks exact query hardware: {name}")
                    continue
                wanted = HARDWARE_BY_SELECTOR[str(query_hardware)]
            else:
                wanted = candidate.get("hardware")
                if wanted:
                    wanted = HARDWARE_BY_SELECTOR[str(wanted).lower()]
            matches = []
            for parent_id, model in records:
                if str(model.get("model_name")) != str(name):
                    continue
                hardware = str(model.get("hardware") or "").upper()
                if wanted and hardware != wanted:
                    continue
                matches.append((parent_id, model))
            identities = {(parent_id, model["model_case_id"]) for parent_id, model in matches}
            if len(identities) != 1:
                label = f"{name} / {wanted or 'any hardware'}"
                if not identities:
                    errors.append(f"no enabled CN model config in collection 139: {label}")
                else:
                    choices = sorted({(mid, str(model.get("hardware"))) for _, model in matches
                                      for mid in [model.get("model_case_id")]})
                    errors.append(f"ambiguous exact model selection {label}: {choices}; "
                                  "specify hardware or a unique model configuration")
                continue
            parent_id, mid_model = next((p, m) for p, m in matches
                                        if (p, m["model_case_id"]) in identities)
            mid = mid_model["model_case_id"]
            if mid in used_ids:
                errors.append(f"multiple discovery candidates resolved to model config {mid}")
                continue
            used_ids.add(mid)
            selected.setdefault(parent_id, []).append({
                "configuration_id": mid, "candidate": candidate, "listed_model": mid_model})
        if errors:
            raise RealPlanError("; ".join(errors))
        return selected

    def _verify_online_model(self, parent_id: int, info: dict[str, Any],
                             model: dict[str, Any], raw: dict[str, Any]) -> dict[str, Any]:
        """Verify current online identity and exact source services, read-only."""
        name = str(raw.get("model_name") or "")
        bu = str(info.get("bu") or "")
        if not bu:
            raise RealPlanError(f"model config {raw.get('id')}: parent BU is empty")
        response = self.post("/serving/discover-case-config",
                             {"model_name": name, "bu": bu})
        data = response.get("data")
        if (not isinstance(data, dict) or data.get("model_name") != name or
                str(data.get("biz_unit")) != bu or data.get("ready") is not True or
                data.get("eligible") is not True):
            raise RealPlanError(f"model config {raw.get('id')}: exact online model is not ready/eligible")
        choices = []
        for candidate in data.get("candidates") or []:
            if not isinstance(candidate, dict) or candidate.get("ready") is not True:
                continue
            if str(candidate.get("source_type") or "") != str(raw.get("source_type") or ""):
                continue
            if (str(candidate.get("pilot_service_id") or "") == str(raw.get("pilot_service_id") or "") and
                    str(candidate.get("snapshot_service_id") or "") == str(raw.get("snapshot_service_id") or "")):
                choices.append(candidate)
        if len(choices) != 1:
            raise RealPlanError(
                f"model config {raw.get('id')}: online package/service identity must match exactly one candidate")
        if str(data.get("model_id")) != str(raw.get("model_case_extra1")):
            raise RealPlanError(f"model config {raw.get('id')}: online model_id mismatch")
        return {"status": "verified", "bu": bu, "model_id": str(data.get("model_id")),
                "source_type": choices[0].get("source_type"),
                "package": choices[0].get("package"),
                "discovery_digest": digest(data)}

    def freeze_scope(self, collection_id: int, expected_ids: list[int] | None = None,
                     selection: dict[str, Any] | None = None,
                     selection_candidates: list[dict[str, Any]] | None = None,
                     selection_discovery: dict[str, Any] | None = None,
                     discovery_config: dict[str, Any] | None = None,
                     acceptance_goal: str = "snapshot",
                     test_template: dict[str, str] | None = None,
                     template_resolver: Any | None = None) -> dict[str, Any]:
        acceptance_goal = normalize_goal(acceptance_goal, allow_legacy_full_plan=True)
        if test_template is not None:
            test_template = normalize_test_template(test_template)
            if template_resolver is None:
                raise RealPlanError("an LTS template resolver is required for task submission")
        collection = self.collection(collection_id)
        catalog = self.catalog()
        parents = self.parents(collection_id)
        discovery_report = selection_discovery
        if selection is not None:
            selection = normalize_selection(selection)
            if selection_candidates is None:
                selection_candidates, discovery_report = self._resolve_selection_candidates(
                    selection, discovery_config)
            if not isinstance(selection_candidates, list) or not selection_candidates:
                raise RealPlanError("selected model discovery is empty")
            selected_by_parent = self._match_selection(parents, selection, selection_candidates)
            selected_ids = sorted(item["configuration_id"]
                                  for items in selected_by_parent.values() for item in items)
            if expected_ids is not None and selected_ids != sorted(expected_ids):
                raise RealPlanError("frozen selection no longer resolves to the expected model IDs")
        else:
            selected_by_parent = {row["id"]: None for row in parents}
            selected_ids = sorted(int(m.get("model_case_id")) for row in parents
                                  for m in row.get("model_cases") or []
                                  if isinstance(m, dict) and m.get("case_status") == 1 and
                                  m.get("case_region") == "CN")
        models = []
        parent_rows = []
        online_evidence = {}
        for listed in parents:
            parent_id = listed.get("id")
            if parent_id not in selected_by_parent:
                continue
            selected_children = selected_by_parent[parent_id]
            selected_mids = ({item["configuration_id"] for item in selected_children}
                             if selected_children is not None else None)
            candidate_by_mid = ({item["configuration_id"]: item["candidate"]
                                 for item in selected_children}
                                if selected_children is not None else {})
            if type(parent_id) is not int:
                raise RealPlanError("invalid parent ID")
            response = self.post("/serving/get-bu-case-info", {"case_id": parent_id})
            info = response.get("case_info")
            if (not isinstance(info, dict) or info.get("id") != parent_id or
                    info.get("case_type") not in {"MODEL_CASE", "BU_CASE"} or
                    info.get("case_status") != 1 or info.get("case_region") != "CN"):
                raise RealPlanError(f"parent Case {parent_id} is not enabled CN/model scope")
            linked = [m for m in info.get("model_cases") or []
                      if isinstance(m, dict) and m.get("case_status") == 1 and
                      m.get("case_region") == "CN"]
            if (collection_id in _ids(info.get("collection_ids")) or
                    any(collection_id in _ids(m.get("collection_ids")) for m in linked)):
                pass
            else:
                raise RealPlanError(f"parent/model Case {parent_id} no longer belongs to collection {collection_id}")
            if info.get("case_type") == "MODEL_CASE" and len(linked) != 1:
                raise RealPlanError(f"MODEL_CASE {parent_id} must have exactly one enabled CN model")
            parent_rows.append({"parent_id": parent_id, "uuid": info.get("case_uuid"),
                                "bu": info.get("bu"), "type": info.get("case_type"),
                                "qa": info.get("qa"), "parent_digest": digest(info)})
            for model in linked:
                mid = model.get("model_case_id")
                if selected_mids is not None and mid not in selected_mids:
                    continue
                if type(mid) is not int:
                    raise RealPlanError(f"parent {parent_id}: invalid model config ID")
                raw_response = self.post("/serving/get-case-detail", {"case_id": mid})
                raw = raw_response.get("case_info")
                if not isinstance(raw, dict) or raw.get("id", raw.get("case_id")) != mid:
                    raise RealPlanError(f"model config {mid}: identity mismatch")
                if raw.get("model_status") != 1 or raw.get("case_status") != 1:
                    raise RealPlanError(f"model config {mid}: disabled")
                if raw.get("case_uuid") != model.get("case_uuid"):
                    raise RealPlanError(f"model config {mid}: UUID mismatch")
                if raw.get("case_info_id", parent_id) != parent_id:
                    raise RealPlanError(f"model config {mid}: parent linkage mismatch")
                if str(raw.get("model_name")) != str(model.get("model_name")):
                    raise RealPlanError(f"model config {mid}: model name mismatch")
                if str(raw.get("model_case_extra1")) != str(model.get("model_id")):
                    raise RealPlanError(f"model config {mid}: model_id mismatch")
                for field in ("snapshot_service_id", "pilot_service_id", "base_pilot_service_id"):
                    if field in model and field in raw and str(model.get(field) or "") != str(raw.get(field) or ""):
                        raise RealPlanError(f"model config {mid}: {field} mismatch")
                package, package_basis = _package(raw, model)
                hardware = str(raw.get("source_type") or model.get("hardware") or "")
                if hardware not in {"L20", "MLU580X6"}:
                    raise RealPlanError(f"model config {mid}: unexpected hardware {hardware}")
                case_template = case_test_template(raw)
                precompile_overrides = verify_case_precompile(mid, raw)
                effective_template = ({**(test_template or {}), **case_template}
                                      if test_template is not None else case_template)
                if test_template is not None:
                    conflicting = {service: version for service, version in case_template.items()
                                   if version != test_template[service]}
                    if conflicting:
                        raise RealPlanError(
                            f"model config {mid}: Case test_template overrides the reviewed task "
                            f"template; refusing an invisible mixed-template run: {conflicting}")
                    if set(effective_template) != {"snapshot", "pilot"}:
                        raise RealPlanError(f"model config {mid}: incomplete effective test_template")
                assertion_ids = _ids(raw.get("case_assert"))
                missing = sorted({53, 64, 65} - set(assertion_ids))
                if missing:
                    raise RealPlanError(f"model config {mid}: missing required assertions {missing}")
                for assertion in assertion_ids:
                    entry = catalog["assertions"].get(assertion)
                    if not entry or entry["status"] != 1:
                        raise RealPlanError(f"model config {mid}: assertion {assertion} is not enabled")
                forge_match = re.search(r"_r(\d+)_\d+$", str(raw.get("model_name") or ""))
                forge_job_id = int(forge_match.group(1)) if forge_match else None
                candidate = candidate_by_mid.get(mid) or {}
                if candidate.get("forge_job_id") is not None:
                    if forge_job_id != int(candidate["forge_job_id"]):
                        raise RealPlanError(f"model config {mid}: Forge identity differs from discovery")
                if selection is not None:
                    online_evidence[str(mid)] = self._verify_online_model(parent_id, info, model, raw)
                if acceptance_goal == "pilot":
                    assertion45 = catalog["assertions"].get(45)
                    if not assertion45 or assertion45["status"] != 1:
                        raise RealPlanError("Pilot goal requires enabled assertion #45 in the catalog")
                sample_psm, sample_psm_field = pilot_sample_psm(raw)
                models.append({
                    "configuration_id": mid, "parent_id": parent_id,
                    "uuid": raw.get("case_uuid"), "model_id": str(raw.get("model_case_extra1")),
                    "model_name": raw.get("model_name"), "bu": info.get("bu"),
                    "region": "CN", "hardware": hardware,
                    "platform": "mlu" if hardware.startswith("MLU") else "cuda",
                    "package": package, "package_basis": package_basis,
                    "case_test_template": case_template,
                    "effective_test_template": effective_template,
                    "precompile_case_overrides": precompile_overrides,
                    "snapshot_service_id": raw.get("snapshot_service_id"),
                    "pilot_service_id": raw.get("pilot_service_id"),
                    "base_pilot_service_id": raw.get("base_pilot_service_id"),
                    "pilot_psm": raw.get("pilot_psm"),
                    "sample_source_psm": sample_psm,
                    "sample_psm_source_field": sample_psm_field,
                    "assertion_ids": assertion_ids,
                    "source_forge_job_id": forge_job_id,
                    "selection_rank": candidate.get("rank"),
                    "selection_importance": candidate.get("importance"),
                    "raw_digest": digest(raw),
                })
        models.sort(key=lambda m: m["configuration_id"])
        actual = [m["configuration_id"] for m in models]
        if len(actual) != len(set(actual)):
            raise RealPlanError("duplicate model configuration across parents")
        if selection is not None:
            if actual != selected_ids:
                raise RealPlanError(f"selected model scope changed: expected {selected_ids}, got {actual}")
        elif expected_ids is not None and actual != sorted(expected_ids):
            raise RealPlanError(f"scope changed: expected {sorted(expected_ids)}, got {actual}")
        template_validation = None
        if test_template is not None:
            template_validation = template_resolver.validate(
                test_template, [m["hardware"] for m in models])
            expected_targets = {f"{service}:{LtsTemplateResolver.gpu_type(m['hardware'])}"
                                for m in models for service in ("snapshot", "pilot")}
            if set(template_validation.get("targets") or {}) != expected_targets:
                raise RealPlanError("LTS template validation does not cover every selected hardware/service")
        scope = {
            "collection_id": collection_id, "collection_uuid": collection.get("collection_uuid"),
            "collection_name": collection.get("collection_name"),
            "parents": sorted(parent_rows, key=lambda p: p["parent_id"]), "models": models,
            "selection": selection,
            "selection_candidates": selection_candidates if selection is not None else None,
            "selection_discovery": discovery_report,
            "selected_case_ids": actual if selection is not None else [],
            "exact_case_id_filter": selection is not None,
            "acceptance_goal": acceptance_goal,
            "test_template": test_template,
            "template_validation": template_validation,
            "online_evidence": online_evidence,
        }
        # Verification time is an observation, not a drift-bearing template
        # value.  Component IDs, content hashes, pins and config digests remain
        # inside the immutable scope digest used by both approvals/readback.
        digest_scope = dict(scope)
        if template_validation is not None:
            digest_scope["template_validation"] = {
                key: value for key, value in template_validation.items() if key != "verified_at"}
        scope["scope_digest"] = digest(digest_scope)
        scope["assertion_catalog_digest"] = catalog["catalog_digest"]
        scope["assertion_catalog_total"] = catalog["total"]
        return scope

    def jobs(self, plan_id: int, expected_ids: list[int], plan_name: str | None = None,
             plan_trigger: str | None = None) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        jobs, total, metadata, seen_job_ids = [], None, {}, set()
        for page in range(1, 101):
            data = self.post("/serving/get-plan-detail", {
                "plan_id": plan_id, "page": page, "page_size": 50,
            })
            batch = data.get("job_list")
            count = data.get("total")
            if not isinstance(batch, list) or type(count) is not int or count < 1:
                raise RealPlanError(f"Plan {plan_id} has no verifiable jobs or invalid pagination")
            if data.get("plan_id") not in (None, plan_id):
                raise RealPlanError("Plan detail identity mismatch")
            total = count if total is None else total
            if total != count:
                raise RealPlanError("Plan job total changed during pagination")
            metadata = {k: data.get(k) for k in ("plan_id", "plan_name", "plan_trigger",
                                                "plan_status", "plan_status_desc", "train_id")}
            if ((plan_name and metadata.get("plan_name") != plan_name) or
                    (plan_trigger and metadata.get("plan_trigger") != plan_trigger)):
                raise RealPlanError("Plan detail name/trigger does not match the submitted immutable request")
            for job in batch:
                job_id = job.get("job_id")
                if type(job_id) is int:
                    if job_id in seen_job_ids:
                        raise RealPlanError(f"duplicate Job ID {job_id} during pagination")
                    seen_job_ids.add(job_id)
            jobs.extend(batch)
            if len(jobs) >= count:
                break
            if not batch:
                raise RealPlanError("incomplete Plan job pagination")
        if len(jobs) != total:
            raise RealPlanError("Plan jobs incomplete")
        actual = {job.get("job_case_id") for job in jobs}
        if actual != set(expected_ids):
            raise RealPlanError(f"Plan model scope differs: expected {expected_ids}, actual {sorted(actual, key=str)}")
        return jobs, metadata

    def recover(self, plan_name: str, trigger: str) -> list[dict[str, Any]]:
        matches, seen, total = [], set(), None
        for page in range(1, 101):
            data = self.post("/serving/get-plan-list", {
                "plan_name": plan_name, "plan_trigger": trigger,
                "page": page, "page_size": 50,
            })
            rows, count = data.get("plan_list"), data.get("total")
            if not isinstance(rows, list) or type(count) is not int:
                raise RealPlanError("invalid Plan-list recovery pagination")
            total = count if total is None else total
            if total != count:
                raise RealPlanError("Plan-list total changed during recovery")
            for row in rows:
                plan_id = row.get("plan_id")
                if type(plan_id) is int and plan_id not in seen:
                    seen.add(plan_id)
                    if row.get("plan_name") == plan_name and row.get("plan_trigger") == trigger:
                        matches.append(row)
            if len(seen) >= count:
                break
            if not rows:
                raise RealPlanError("incomplete Plan-list recovery")
        if len(matches) > 1:
            raise RealPlanError("multiple Plans match the supposedly unique name; refusing to choose")
        return matches


class LgAdmin:
    """Host-side read-only serving inspection through the existing SSH bridge."""

    def __init__(self, config: dict[str, Any]):
        self.host = config.get("ssh_host", "bytedance@host.docker.internal")
        self.enabled = bool(config.get("inspect_enabled", True))

    def _run(self, args: list[str], timeout: int) -> dict[str, Any]:
        if not self.enabled:
            return {"status": "disabled"}
        remote = ("export PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; "
                  + " ".join(shlex.quote(part) for part in args))
        command = ["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes",
                   "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=30",
                   self.host, remote]
        try:
            result = subprocess.run(command, capture_output=True, timeout=timeout, check=False)
        except (subprocess.TimeoutExpired, OSError) as exc:
            return {"status": "transport_error", "error": type(exc).__name__}
        output = result.stdout.decode("utf-8", errors="replace")
        if result.returncode != 0:
            return {"status": "command_failed", "exit_code": result.returncode,
                    "stderr_tail": result.stderr.decode("utf-8", errors="replace")[-1000:]}
        try:
            return json.loads(output)
        except json.JSONDecodeError:
            return {"status": "non_json", "stdout_tail": output[-4000:]}

    def get(self, job_id: int) -> dict[str, Any]:
        return self._run(["bytedcli", "--json", "lg-admin", "torch", "serving", "get",
                          "--job-id", str(job_id)], 180)

    def service_get(self, service_id: str) -> dict[str, Any]:
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,256}", service_id):
            return {"status": "invalid_service_id"}
        return self._run(["bytedcli", "--json", "merlin", "deploy", "service", "get",
                          "--service-id", service_id], 180)

    def inspect(self, job_id: int, instance: str, target: str) -> dict[str, Any]:
        if not re.fullmatch(r"[0-9A-Fa-f:.]{3,128}", instance):
            raise RealPlanError("invalid instance address from serving inventory")
        if target not in {"snapshot", "pilot"}:
            raise RealPlanError("invalid inspection target")
        if target == "snapshot":
            exec_command = ("ls -l /opt/tiger/inductor/write_done /opt/tiger/inductor/inductor.lock 2>/dev/null; "
                            "tail -n 100 /var/log/tiger/data.manhattan.log 2>/dev/null; "
                            "grep -hEi 'recompil|guard fail|graph break|torch._dynamo|traceback|runtime error' "
                            "/var/log/tiger/worker_*.stderr 2>/dev/null | tail -n 160")
        else:
            exec_command = ("ls -l /opt/tiger/inductor/write_done /opt/tiger/inductor/inductor.lock 2>/dev/null; "
                            "grep -c 'warmup model success' /var/log/tiger/data.manhattan.log 2>/dev/null; "
                            "grep -hEi 'recompil|guard fail|graph break|torch._dynamo|traceback|runtime error' "
                            "/var/log/tiger/worker_*.stderr 2>/dev/null | tail -n 160")
        return self._run(["bytedcli", "--json", "lg-admin", "torch", "serving", "inspect",
                          "--job-id", str(job_id), "--target", target, "--instance", instance,
                          "--yes", "--exec", exec_command, "--exec-max-bytes", "200000",
                          "--exec-timeout-ms", "60000", "--locate-timeout-ms", "90000"], 900)

    @staticmethod
    def first_instance(serving: dict[str, Any], target: str,
                       service_ids: set[str] | None = None, psm: str | None = None,
                       plan_token: str | None = None) -> dict[str, Any] | None:
        data = serving.get("data") if isinstance(serving.get("data"), dict) else serving
        candidates = []
        for service in data.get("services") or []:
            kind = str(service.get("kind") or "")
            if target == "snapshot" and kind != "snapshot":
                continue
            if target == "pilot" and not kind.startswith("pilot"):
                continue
            service_id = str(service.get("service_id") or "")
            service_psm = str(service.get("psm") or "")
            if service_ids:
                if service_id not in service_ids:
                    continue
            elif psm:
                if service_psm != psm:
                    continue
            elif plan_token:
                if plan_token not in service_id and plan_token not in service_psm:
                    continue
            else:
                # Never fall back to an unrelated online/source service when
                # the failed Plan's exact deployment cannot be identified.
                continue
            for deployment in service.get("deployments") or []:
                for instance in deployment.get("instances") or []:
                    host = instance.get("host")
                    if host and instance.get("state", "TASK_RUNNING") == "TASK_RUNNING":
                        candidates.append({"host": host, "pod_name": instance.get("pod_name"),
                                           "container_id": instance.get("container_id"),
                                           "idc": instance.get("idc") or deployment.get("region"),
                                           "service_id": service_id, "psm": service_psm})
        return sorted(candidates, key=lambda item: (item.get("idc") or "", item["host"]))[0] if candidates else None


class RealPlanHandler:
    def __init__(self, engine: Any):
        self.engine = engine
        self.store = engine.store
        self.moirai = Moirai()
        self.template_resolver = LtsTemplateResolver(
            TlarchPilotInputs(engine.default_config.get("real_plan", {})).jwt)
        self.agent: ClaudeCodeAgent | Any | None = None

    def out(self, ctx: dict[str, Any], node: str) -> dict[str, Any]:
        return ctx["outputs"].get(node) or ctx["batch"].get(node) or {}

    def state_path(self, ctx: dict[str, Any]) -> Path:
        return self.engine.data_dir / ctx["run_id"] / "plan-state.json"

    def load(self, ctx: dict[str, Any]) -> dict[str, Any]:
        return json.loads(self.state_path(ctx).read_text())

    def save(self, ctx: dict[str, Any], state: dict[str, Any]) -> None:
        _write_json(self.state_path(ctx), state)

    def handle(self, node: dict[str, Any], ctx: dict[str, Any]) -> dict[str, Any]:
        method = getattr(self, "n_" + node["id"], None)
        if method is None:
            return {"status": "ok", "real": True}
        return method(ctx)

    def _materialize(self, ctx: dict[str, Any], scope: dict[str, Any]) -> None:
        for model in scope["models"]:
            key = str(model["configuration_id"])
            self.store.add_model(ctx["run_id"], key, model)
            external = {"case_info_id": model["parent_id"],
                        "model_case_id": model["configuration_id"],
                        "case_uuid": model["uuid"]}
            current = self.store.get_model(ctx["run_id"], key)
            data = current["data"] if current else {"discovered": model}
            data["current_node"] = "integration_preflight"
            self.store.update_model(ctx["run_id"], key, status="running",
                                    data_json=data, external_json=external)

    def _approved(self, ctx: dict[str, Any], gate: str) -> None:
        output = self.out(ctx, gate)
        expected = digest(self.engine._gate_request(gate, ctx))
        if not output.get("approved") or output.get("request_hash") != expected:
            raise RealPlanError(f"{gate} approval is missing or is not bound to the current request")

    def n_collection_bind(self, ctx: dict[str, Any]) -> dict[str, Any]:
        cfg = ctx["config"].get("real_plan", {})
        collection_id = int(cfg.get("collection_id", 139))
        collection = self.moirai.collection(collection_id)
        return {"collection_id": collection_id, "collection": collection["collection_name"],
                "collection_uuid": collection["collection_uuid"], "case_count": collection["case_count"],
                "domain": "serving", "write_performed": False, "real": True}

    def _pilot_sample_preflight(self, ctx: dict[str, Any],
                               scope: dict[str, Any]) -> dict[str, Any]:
        cfg = ctx["config"].get("real_plan", {})
        req_num = int(cfg.get("pilot_req_num", 1000))
        minimum = int(cfg.get("pilot_at_least_req_num", 200))
        report: dict[str, Any] = {
            "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "req_num": req_num, "at_least_req_num": minimum,
            "thresholds_lowered": False,
            "read_only": True,
            "create_path_fix_claimed": False,
            "note": ("基础 PSM 仅用于样本/TOS 查询；完整 service ID 仍用于部署。"
                     "该预检不等于 Moirai 创建 Diff 时实际使用的 source_psm。"),
            "models": {},
        }
        if not cfg.get("pilot_sample_check_enabled", True):
            report["status"] = "disabled"
            return report
        client = TlarchPilotInputs(cfg)
        compare_full = cfg.get("pilot_sample_compare_full_service_id", True)
        for model in scope["models"]:
            mid = str(model["configuration_id"])
            base = model.get("sample_source_psm") or ""
            full = str(model.get("pilot_service_id") or "")
            candidates = []
            if base:
                candidates.append(("normalized_base_psm", base))
            if compare_full and full and full != base:
                candidates.append(("full_service_id_comparison", full))
            entry: dict[str, Any] = {"sample_source_psm": base,
                                     "source_field": model.get("sample_psm_source_field"),
                                     "queries": []}
            for basis, psm in candidates:
                try:
                    result = client.query(psm, model["model_name"], req_num, minimum)
                    entry["queries"].append({"basis": basis, "status": "ok", **result})
                except RealPlanError as exc:
                    entry["queries"].append({"basis": basis, "source_psm": psm,
                                             "status": "unavailable", "error": str(exc)[:500]})
            usable = [q for q in entry["queries"]
                      if q["basis"] == "normalized_base_psm" and q["status"] == "ok"]
            if usable:
                query = usable[0]
                entry["base_path_count"] = query["path_count"]
                entry["base_enough"] = query["enough"]
                entry["base_preflight"] = ("enough" if query.get("enough") is True else
                                           "insufficient_or_unverified")
            else:
                entry["base_preflight"] = "unavailable"
            report["models"][mid] = entry
        report["status"] = "complete_with_query_failures" if any(
            q["status"] == "unavailable" for m in report["models"].values()
            for q in m["queries"]) else "complete"
        return report

    @staticmethod
    def _retry_policy() -> dict[str, Any]:
        return {
            "max_retries_per_code_generation": 3,
            "attempt_basis": "the first distinct Plan Job is initial; up to three later distinct Plan Jobs are retries",
            "scope": "per model configuration and code generation; one model's retries do not consume another's budget",
            "code_fix_reset": ("after all three ordinary retries are exhausted, the latest Job failed, "
                               "and the torch_model_migration MR update is read back, only that "
                               "model's retry count resets to 0"),
            "reset_requires": ["repository", "mr_iid_and_url", "full_40_char_commit_sha",
                               "verified_at_with_timezone", "diagnosis_or_evidence_ref"],
            "remote_retry_execution": ("ledger records observed Plan Jobs; no Serving rerun endpoint "
                                        "has been verified, so no remote retry is submitted automatically"),
            "automatic_submit_without_scope_preview": False,
            "precompile_zero_retry_allowed": False,
        }

    @staticmethod
    def _acceptance_mode(cfg: dict[str, Any]) -> str:
        if cfg.get("acceptance_goal") in {"snapshot", "pilot", "full_plan"}:
            return str(cfg["acceptance_goal"])
        mode = str(cfg.get("acceptance_mode", "full_plan"))
        if mode not in {"full_plan", "snapshot_only"}:
            raise RealPlanError(f"unsupported acceptance_mode: {mode}")
        return mode

    @classmethod
    def _acceptance_contract(cls, cfg: dict[str, Any]) -> dict[str, Any]:
        mode = cls._acceptance_mode(cfg)
        goal = "snapshot" if mode == "snapshot_only" else mode
        snapshot_goal = goal == "snapshot"
        pilot_goal = goal == "pilot"
        return {
            "mode": "snapshot_only" if snapshot_goal else goal,
            "acceptance_goal": goal,
            "snapshot_only": snapshot_goal,
            "criterion": (
                "every expected model has exactly one observed Job and both "
                "test/baseline Snapshot sides succeeded"
                if snapshot_goal else
                "Snapshot coverage plus explicit assertion #45 status=success for every expected model; "
                "this does not prove numerical thresholds or Perf passed"
                if pilot_goal else
                "every expected model has exactly one successful terminal Job"),
            # Legacy full_plan means unique successful terminal Jobs; it does
            # not turn unrecorded numerical/Perf results into evidence.
            "pilot_diff_and_perf_are_acceptance_gates": goal == "full_plan",
            "pilot_assertion_is_acceptance_gate": goal == "pilot",
            "pilot_assertion_id": "45" if pilot_goal else None,
            "numerical_comparison_is_acceptance_gate": False,
            "perf_is_acceptance_gate": False,
            "remote_plan_is_cancelled_on_early_local_completion": False,
        }

    def n_integration_preflight(self, ctx: dict[str, Any]) -> dict[str, Any]:
        cfg = ctx["config"].get("real_plan", {})
        acceptance = self._acceptance_contract(cfg)
        collection_id = int(cfg.get("collection_id", 139))
        operator = str(cfg.get("operator", "fanyunqian.1"))
        plan_name = str(cfg.get("plan_name_prefix", "yunqian_lts1.9_inherited_baseline"))
        plan_name = f"{plan_name}_{ctx['run_id'].removeprefix('run_')[:12]}"[:160]
        expected = cfg.get("expected_model_ids")
        goal = self._acceptance_contract(cfg)["acceptance_goal"]
        selection = cfg.get("selection")
        if selection is not None:
            selection = normalize_selection(selection)
        configured_template = cfg.get("test_template")
        if configured_template is None:
            configured_template = {service: DEFAULT_LTS_TEMPLATE
                                   for service in ("snapshot", "pilot")}
        test_template = normalize_test_template(configured_template)
        scope = self.moirai.freeze_scope(
            collection_id, expected if selection is None else None,
            selection=selection, discovery_config=cfg, acceptance_goal=goal,
            test_template=test_template, template_resolver=self.template_resolver)
        # Make the frozen names visible immediately, before potentially slow
        # sample queries; a preflight query failure must not hide the scope.
        self._materialize(ctx, scope)
        pilot_inputs = self._pilot_sample_preflight(ctx, scope)
        runtimes = sorted({m["platform"] for m in scope["models"]})
        service_configs = {}
        for runtime in runtimes:
            service_configs[runtime] = {
                "snapshot_config": {"scms": {"upsert": [], "remove": []},
                                    "envs": {"upsert": {}, "remove": []}, "base_image": ""},
                "pilot_config": {"scms": {"upsert": [], "remove": []},
                                 "envs": {"upsert": {}, "remove": []}, "base_image": ""},
            }
        payload = {
            "case_collections": [scope["collection_name"]],
            "case_ids": scope["selected_case_ids"], "bu_case_ids": [],
            "which_region": ["CN"], "plan_name": plan_name, "plan_trigger": operator,
            "chat_ids": [], "train_id": "",
            "test_template": test_template,
            "region_configs": {"CN": {"runtime_configs": service_configs}},
        }
        state = {"schema": "real_serving_plan_v2", "request": payload,
                 "request_digest": digest(payload), "scope": scope,
                 "scope_digest": scope["scope_digest"], "phase": "preflight",
                 "acceptance": acceptance, "acceptance_goal": goal,
                 "selection": selection, "test_template": test_template,
                 "retry_policy": self._retry_policy(),
                 "attempted": False, "plan_id": None, "created": None,
                 "pilot_inputs": pilot_inputs}
        self.save(ctx, state)
        self.store.event(ctx["run_id"], "pilot_sample_preflight",
                         "Pilot 样本只读预检完成；未降低阈值，也未修改共享 Case/PSM",
                         "integration_preflight", "batch",
                         {"status": pilot_inputs["status"],
                          "models": {mid: {"sample_source_psm": m["sample_source_psm"],
                                           "base_path_count": m.get("base_path_count"),
                                           "base_preflight": m.get("base_preflight")}
                                     for mid, m in pilot_inputs["models"].items()}})
        return {
            "collection_id": collection_id, "collection": scope["collection_name"],
            "parents": [p["parent_id"] for p in scope["parents"]],
            "expected_model_ids": [m["configuration_id"] for m in scope["models"]],
            "models": [{k: m[k] for k in ("configuration_id", "parent_id", "uuid", "model_id",
                                          "model_name", "bu", "hardware", "platform", "package",
                                          "package_basis", "snapshot_service_id", "pilot_service_id",
                                          "base_pilot_service_id", "pilot_psm", "sample_source_psm",
                                          "sample_psm_source_field", "assertion_ids",
                                          "source_forge_job_id")}
                        for m in scope["models"]],
            "pilot_input_preflight": pilot_inputs,
            "request": payload,
            "plan_name": plan_name, "plan_trigger": operator, "region": "CN",
            "baseline": "inherited_case_and_source_service_defaults",
            "source_components": [], "pytorch_versions": [],
            "request_digest": state["request_digest"], "scope_digest": scope["scope_digest"],
            "assertion_catalog_digest": scope["assertion_catalog_digest"],
            "acceptance": acceptance, "acceptance_goal": goal,
            "selection": selection,
            "test_template": test_template,
            "template_validation": scope["template_validation"],
            "selection_discovery": scope.get("selection_discovery"),
            "selected_case_ids": scope["selected_case_ids"],
            "retry_policy": state["retry_policy"],
            "scope_warnings": ["Some package metadata was recovered from an explicit source-service suffix; shared Cases were not modified"]
                              if any(m["package_basis"] != "model_case_extra3" for m in scope["models"]) else [],
            "real": True,
        }

    def n_integration_assemble(self, ctx: dict[str, Any]) -> dict[str, Any]:
        self._approved(ctx, "integration_scope_gate")
        state = self.load(ctx)
        if state["phase"] not in {"preflight", "assembled"}:
            raise RealPlanError(f"cannot assemble from phase {state['phase']}")
        payload = state["request"]
        preview = {
            "plan_count": 1, "plans": [{"payload": payload, "payload_digest": digest(payload),
                                        "expected_model_ids": [m["configuration_id"] for m in state["scope"]["models"]]}],
            "parents": [p["parent_id"] for p in state["scope"]["parents"]],
            "models": state["scope"]["models"],
            "acceptance": state.get("acceptance") or self._acceptance_contract(
                ctx["config"].get("real_plan", {})),
            "acceptance_goal": state.get("acceptance_goal"),
            "selection": state["scope"].get("selection"),
            "test_template": state.get("test_template"),
            "template_validation": state["scope"].get("template_validation"),
            "selected_case_ids": state["scope"].get("selected_case_ids", []),
            "retry_policy": state.get("retry_policy"),
            "pilot_input_preflight": state.get("pilot_inputs", {"status": "not_collected"}),
            "baseline": ("inherited Case/service settings composed with validated LTS templates; "
                         "no Model Commit or unreviewed package release override"),
            "request_digest": state["request_digest"], "scope_digest": state["scope_digest"],
            "service_changes": payload["region_configs"],
            "coverage_qualification": "request preview only; does not prove installation, execution, measurement or passing assertions",
        }
        state.update(phase="assembled", preview=preview, preview_digest=digest(preview))
        self.save(ctx, state)
        return {"plan_count": 1, "payload": payload, "payload_digest": digest(payload),
                "preview_digest": state["preview_digest"], "scope_digest": state["scope_digest"],
                "pilot_input_preflight": state.get("pilot_inputs", {"status": "not_collected"}),
                "acceptance": preview["acceptance"],
                "test_template": preview["test_template"],
                "template_validation": preview["template_validation"],
                "expected_model_ids": preview["plans"][0]["expected_model_ids"], "real": True}

    def n_plan_submit(self, ctx: dict[str, Any]) -> dict[str, Any]:
        self._approved(ctx, "integration_scope_gate")
        self._approved(ctx, "integration_preview_gate")
        state = self.load(ctx)
        if state.get("plan_id"):
            return self._submitted_output(state)
        if state["phase"] != "assembled":
            raise RealPlanError("resolved preview was not assembled")
        # Scope is re-read immediately before dispatch and must be identical.
        # New selections reuse the frozen discovery candidates, not a fresh
        # MFU Top-N query whose ranks may have moved between approvals.
        frozen_scope = state["scope"]
        current = self.moirai.freeze_scope(
            frozen_scope["collection_id"],
            [m["configuration_id"] for m in frozen_scope["models"]]
            if frozen_scope.get("selection") is None else None,
            selection=frozen_scope.get("selection"),
            selection_candidates=frozen_scope.get("selection_candidates"),
            selection_discovery=frozen_scope.get("selection_discovery"),
            acceptance_goal=(state.get("acceptance_goal")
                             or state.get("acceptance", {}).get("acceptance_goal")
                             or self._acceptance_contract(ctx["config"].get("real_plan", {}))["acceptance_goal"]),
            test_template=frozen_scope.get("test_template"),
            template_resolver=self.template_resolver)
        if current["scope_digest"] != state["scope_digest"]:
            state["phase"] = "scope_changed"
            self.save(ctx, state)
            raise RealPlanError("live Case/assertion scope changed after preview; prepare a new preflight and approval")
        payload = state["request"]
        if state.get("attempted"):
            matches = self.moirai.recover(payload["plan_name"], payload["plan_trigger"])
            if len(matches) == 1:
                return self._record_created(ctx, state, matches[0]["plan_id"], "plan_list_recovery")
            raise RealPlanError("previous submission outcome unknown and unique Plan was not found; no POST will be retried")
        state.update(attempted=True, phase="submitting")
        self.save(ctx, state)
        try:
            response = self.moirai.post("/serving/create-task-new", payload)
        except Exception as exc:
            state["last_error"] = str(exc)
            self.save(ctx, state)
            matches = self.moirai.recover(payload["plan_name"], payload["plan_trigger"])
            if len(matches) == 1:
                return self._record_created(ctx, state, matches[0]["plan_id"], "plan_list_recovery_after_error")
            raise RealPlanError("submission outcome unknown; recovery found no unique Plan. Automatic retry is forbidden") from None
        plan_id = response.get("plan_id")
        if type(plan_id) is not int or plan_id <= 0:
            matches = self.moirai.recover(payload["plan_name"], payload["plan_trigger"])
            if len(matches) == 1:
                return self._record_created(ctx, state, matches[0]["plan_id"], "plan_list_recovery")
            raise RealPlanError("create response lacked plan_id and recovery did not find a unique Plan; do not repost")
        return self._record_created(ctx, state, plan_id, "create_response")

    def _record_created(self, ctx: dict[str, Any], state: dict[str, Any], plan_id: int,
                        verification: str) -> dict[str, Any]:
        state.update(plan_id=plan_id, phase="submitted",
                     created={"verification": verification, "url": task_url(plan_id)})
        self.save(ctx, state)
        for model in state["scope"]["models"]:
            key = str(model["configuration_id"])
            current = self.store.get_model(ctx["run_id"], key)
            data = current["data"] if current else {"discovered": model}
            data["current_node"] = "plan_submit"
            external = current["external"] if current else {}
            external.update({"plan_id": plan_id, "plan_url": task_url(plan_id)})
            self.store.update_model(ctx["run_id"], key, status="running", data_json=data,
                                    external_json=external)
        self.store.event(ctx["run_id"], "real_plan_created", f"Plan {plan_id} created ({verification})",
                         "plan_submit", "batch", {"plan_id": plan_id, "url": task_url(plan_id)})
        return self._submitted_output(state)

    def _submitted_output(self, state: dict[str, Any]) -> dict[str, Any]:
        plan_id = state["plan_id"]
        return {"plan_id": plan_id, "plan_url": task_url(plan_id),
                "plan_name": state["request"]["plan_name"], "verified": True,
                "verification": state.get("created", {}).get("verification", "known_plan_id"),
                "external_ids": {"plan_id": plan_id}, "real": True}

    @staticmethod
    def _snapshot_progress(raw: Any) -> dict[str, Any]:
        snapshot = raw if isinstance(raw, dict) else {}
        stages = [s for s in snapshot.get("stages", []) if isinstance(s, dict)]
        service_id = next((str(snapshot.get(key)) for key in ("service_id", "requested_service_id")
                           if snapshot.get(key) and str(snapshot[key]) not in {"-", "None", "null"}), "")
        failed = next((s for s in reversed(stages)
                       if str(s.get("status", "")).lower() in {"failed", "error"}), None)
        failure_reason = ""
        if snapshot.get("dump_failed"):
            failure_reason = str(snapshot.get("dump_failure_reason") or "Snapshot Dump 失败")
            if failed is None:
                failed = {"key": "dump", "label": "Snapshot Dump", "status": "failed",
                          "reason": failure_reason}
        if failed is not None:
            failure_reason = (str(failed.get("reason") or "") or failure_reason or
                              str(snapshot.get("dump_failure_reason") or "Snapshot 阶段失败"))
        active = next((s for s in reversed(stages)
                       if str(s.get("status", "")).lower() in {"running", "doing"}), None)
        pending = next((s for s in stages
                        if str(s.get("status", "")).lower() in {"pending", "queued"}), None)
        chosen = failed or active or pending
        if not service_id and not snapshot.get("deployment_id"):
            return {"status": "not_created", "stage": "", "reason": "",
                    "service_id": "", "deployment_id": None}
        if failed is not None:
            status = "failed"
        elif active is not None:
            status = "running"
        elif pending is not None:
            status = "waiting"
        elif snapshot.get("dump_ready"):
            status = "succeeded"
        else:
            status = "inconclusive"
        stage = ""
        if chosen:
            stage = str(chosen.get("label") or chosen.get("key") or "")
        elif snapshot.get("dump_ready"):
            stage = "Snapshot Dump"
        return {
            "status": status,
            "stage": stage,
            "reason": failure_reason[:2000],
            "service_id": service_id,
            "deployment_id": snapshot.get("deployment_id"),
            "dump_ready": snapshot.get("dump_ready"),
            "tos_path": snapshot.get("tos_path"),
        }

    @staticmethod
    def _generic_snapshot_failure(reason: str) -> bool:
        """Recognize platform summaries that only restate one/both sides failed.

        Moirai can echo "test failed because baseline failed" from both sides.
        Those cross-references are correlated summaries, not separate root causes.
        Keep side-specific residuals such as an exception or missing artifact.
        """
        text = str(reason or "").lower()
        text = re.sub(
            r"(?:test\s*[&和/]\s*base|both|test|baseline|测试|基准)?\s*"
            r"snapshot\s*dump\s*(?:失败|failed)", "", text)
        text = re.sub(r"[\s，,；;。:：、原因]+", "", text)
        return not text

    @classmethod
    def _job_progress(cls, row: dict[str, Any]) -> dict[str, Any]:
        display = row.get("task_display") if isinstance(row.get("task_display"), dict) else {}
        progress = display.get("progress") if isinstance(display.get("progress"), dict) else {}
        assertions = [a for a in progress.get("assertions", []) if isinstance(a, dict)]
        failed_assertion = next((a for a in assertions
                                 if str(a.get("status", "")).lower() in {"failed", "error"}), None)
        current_assertion = next((a for a in assertions
                                  if str(a.get("status", "")).lower() in {"doing", "running"}), None)
        if current_assertion is None and progress.get("assert_id"):
            current_assertion = next((a for a in assertions
                                      if str(a.get("assert_id")) == str(progress["assert_id"])), None)
        assertion = failed_assertion or current_assertion or {}
        assertion45 = next((a for a in assertions if str(a.get("assert_id")) == "45"), None)
        pilot_result = {
            "assert_id": "45", "label": "Pilot Diff 结果",
            "status": str((assertion45 or {}).get("status") or "missing").lower(),
            "observed": assertion45 is not None,
            "reason": str((assertion45 or {}).get("reason") or "")[:4000],
            "diff_job_id": ((assertion45 or {}).get("diff_job_id") or
                            progress.get("diff_job_id") or row.get("pilot_diff_job_id")),
            "diff_url": ((assertion45 or {}).get("diff_url") or row.get("pilot_diff_url")),
            "success_means": "Moirai assertion executed/succeeded; numerical thresholds and Perf are separate",
        }
        snapshots_raw = progress.get("snapshots") if isinstance(progress.get("snapshots"), dict) else {}
        snapshots = {side: cls._snapshot_progress(snapshots_raw.get(side))
                     for side in ("test", "baseline")}
        failure_reasons = []
        for reason in [row.get("reason"),
                       failed_assertion.get("reason") if failed_assertion else ""]:
            text = str(reason or "").strip()
            if text and text not in {"-", "None", "null"} and text not in failure_reasons:
                failure_reasons.append(text)
        primary_reason_count = len(failure_reasons)
        for snapshot in snapshots.values():
            if snapshot["status"] != "failed":
                continue
            text = str(snapshot["reason"] or "").strip()
            if not text or text in {"-", "None", "null"} or text in failure_reasons:
                continue
            if cls._generic_snapshot_failure(text):
                # A failed assertion already carries the correlated summary. If it
                # does not, show only one generic summary; both sides remain in
                # snapshots[].reason and the unmodified raw Plan response.
                if primary_reason_count or any(
                        cls._generic_snapshot_failure(existing) for existing in failure_reasons):
                    continue
            failure_reasons.append(text)
        reason = str(progress.get("reason") or "").strip()
        if not reason or reason in {"-", "None", "null"}:
            reason = str(row.get("reason") or "")
        return {
            "job_id": row.get("job_id"),
            "model_case_id": row.get("model_case_id"),
            "name": row.get("name"),
            "category": row.get("category"),
            "status": row.get("status"),
            "status_text": row.get("status_text"),
            "assert_id": assertion.get("assert_id") or progress.get("assert_id"),
            "assert_label": assertion.get("label") or "",
            "stage": assertion.get("label") or str(progress.get("status_text") or ""),
            "progress_text": str(progress.get("status_text") or ""),
            "reason": reason[:4000],
            "failure_reasons": failure_reasons,
            "job_forge_id": row.get("job_forge_id"),
            "pilot_diff_job_id": row.get("pilot_diff_job_id"),
            "pilot_diff_url": row.get("pilot_diff_url"),
            "pilot_assertion": pilot_result,
            "snapshots": snapshots,
            "snapshot_service_ids": row.get("snapshot_service_ids", []),
        }

    @staticmethod
    def _snapshot_acceptance(expected: list[int], jobs: list[dict[str, Any]],
                             cfg: dict[str, Any], remote_terminal: bool = False) -> dict[str, Any]:
        """Evaluate Snapshot coverage and the frozen overall goal separately.

        Snapshot success is monotonic evidence: a later Pilot/Job failure does
        not erase it.  Pilot pass additionally requires assertion #45 to be
        explicitly ``success`` on every exactly-covered model.  Neither result
        claims numerical-threshold or Perf success.
        """
        contract = RealPlanHandler._acceptance_contract(cfg)
        goal = contract["acceptance_goal"]
        expected_ids = sorted({int(mid) for mid in expected})
        by_model: dict[int, list[dict[str, Any]]] = {}
        unexpected: list[Any] = []
        expected_set = set(expected_ids)
        for job in jobs:
            raw_mid = job.get("model_case_id")
            try:
                mid = int(raw_mid)
            except (TypeError, ValueError):
                unexpected.append(raw_mid)
                continue
            if mid not in expected_set:
                unexpected.append(mid)
                continue
            by_model.setdefault(mid, []).append(job)

        models = []
        for mid in expected_ids:
            model_jobs = by_model.get(mid, [])
            entry: dict[str, Any] = {
                "model_case_id": mid, "observed_jobs": len(model_jobs),
                "accepted": False, "snapshot_passed": False, "pilot_passed": False,
                "job_id": None, "category": None,
                "test": "missing_job", "baseline": "missing_job", "reason": "",
                "pilot_assertion_status": "missing", "pilot_assertion_reason": "",
                "pilot_diff_job_id": None, "pilot_diff_url": None,
            }
            if len(model_jobs) != 1:
                entry["reason"] = ("missing Job" if not model_jobs else
                                   "multiple Jobs for one model; refusing ambiguous acceptance")
                models.append(entry)
                continue
            job = model_jobs[0]
            snapshots = job.get("snapshots") if isinstance(job.get("snapshots"), dict) else {}
            sides = {side: (snapshots.get(side) or {}).get("status") or "missing"
                     for side in ("test", "baseline")}
            pilot = job.get("pilot_assertion") if isinstance(job.get("pilot_assertion"), dict) else {}
            pilot_status = str(pilot.get("status") or "missing").lower()
            snapshot_passed = sides == {"test": "succeeded", "baseline": "succeeded"}
            entry.update({
                "job_id": job.get("job_id"), "category": job.get("category"),
                "test": sides["test"], "baseline": sides["baseline"],
                "snapshot_passed": snapshot_passed,
                "pilot_assertion_status": pilot_status,
                "pilot_assertion_reason": str(pilot.get("reason") or "")[:4000],
                "pilot_diff_job_id": pilot.get("diff_job_id") or job.get("pilot_diff_job_id"),
                "pilot_diff_url": pilot.get("diff_url") or job.get("pilot_diff_url"),
                "reason": "; ".join(str((snapshots.get(side) or {}).get("reason") or "")
                                    for side in ("test", "baseline")
                                    if sides[side] != "succeeded" and
                                    (snapshots.get(side) or {}).get("reason")),
            })
            entry["accepted"] = snapshot_passed
            entry["pilot_passed"] = snapshot_passed and pilot_status == "success"
            if not snapshot_passed and not entry["reason"]:
                entry["reason"] = "both test and baseline Snapshot projections must be succeeded"
            models.append(entry)

        missing = [mid for mid in expected_ids if mid not in by_model]
        ambiguous = [mid for mid, rows in by_model.items() if len(rows) > 1]
        coverage_ok = (not unexpected and not missing and not ambiguous and bool(expected_ids))
        snapshot_passed = coverage_ok and all(item["snapshot_passed"] for item in models)
        pilot_passed = snapshot_passed and all(item["pilot_passed"] for item in models)
        full_plan_passed = (coverage_ok and all(
            len(by_model[mid]) == 1 and by_model[mid][0].get("category") == "successful"
            for mid in expected_ids))
        if goal == "snapshot":
            accepted = snapshot_passed
        elif goal == "pilot":
            accepted = pilot_passed
        else:
            accepted = full_plan_passed
        pilot_failed = any(item["pilot_assertion_status"] in {"failed", "error"}
                           for item in models)
        if pilot_passed:
            pilot_status = "passed"
        elif goal != "pilot":
            pilot_status = "not_an_acceptance_gate" if goal == "snapshot" else "included_in_full_job_terminal_success"
        elif pilot_failed:
            pilot_status = "failed"
        elif remote_terminal and coverage_ok:
            pilot_status = "not_passed_at_terminal"
        else:
            pilot_status = "waiting"
        later_failures = [item for item in models
                          if item["accepted"] and item["category"] in {"failed", "stopped"}]
        return {
            **contract,
            "accepted": accepted,
            "goal_passed": accepted,
            "snapshot_coverage_ok": coverage_ok,
            "snapshot_passed": snapshot_passed,
            "pilot_passed": pilot_passed,
            "full_plan_passed": full_plan_passed,
            "expected_models": len(expected_ids),
            "snapshot_succeeded_models": [item["model_case_id"] for item in models
                                          if item["snapshot_passed"]],
            "pilot_succeeded_models": [item["model_case_id"] for item in models
                                       if item["pilot_passed"]],
            "missing_model_ids": missing,
            "ambiguous_model_ids": ambiguous,
            "unexpected_model_ids": unexpected,
            "later_stage_failed_or_stopped_jobs": len(later_failures),
            "remote_plan_cancelled": False,
            "pilot_diff_status": pilot_status,
            "pilot_diff_passed": pilot_passed if goal == "pilot" else None,
            "numeric_comparison_status": "not_evaluated",
            "numeric_comparison_passed": None,
            "perf_status": "not_evaluated",
            "perf_passed": None,
            "note": ("Snapshot pass is retained independently. #45 success is assertion-level "
                     "Pilot Diff evidence only; numerical thresholds and Perf are not evaluated."
                     if goal == "pilot" else
                     "Local observation can finish once every expected model has both "
                     "Snapshot sides ready. Pilot Diff/Perf are not passed, the remote "
                     "Plan is not terminal merely because local waiting stopped, and no "
                     "remote cancel is sent." if goal == "snapshot" else
                     "Full Job success remains the legacy acceptance mode."),
            "models": models,
        }

    def _live_progress(self, plan_id: int, plan_url: str, metadata: dict[str, Any],
                      expected: list[int], rows: list[dict[str, Any]],
                      counts: dict[str, int], *, terminal: bool) -> dict[str, Any]:
        jobs = [self._job_progress(row) for row in rows]
        return {
            "real": True,
            "plan_id": plan_id,
            "plan_url": plan_url,
            "plan_metadata": metadata,
            "plan_status": metadata.get("plan_status"),
            "plan_status_desc": metadata.get("plan_status_desc") or "",
            "train_id": metadata.get("train_id") or "",
            "last_poll_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            "collection_complete": True,
            "coverage_basis": "get_plan_detail_all_pages_exact_model_ids",
            "expected_model_ids": expected,
            "jobs_total": len(rows),
            "jobs_passed": counts["successful"],
            "jobs_failed": counts["failed"],
            "jobs_stopped": counts["stopped"],
            "jobs_running": counts["running"],
            "jobs_unknown": counts["inconclusive"],
            "has_failures": bool(counts["failed"] or counts["stopped"] or counts["inconclusive"]),
            "terminal": terminal,
            "jobs": jobs,
        }

    def _classified_jobs(self, jobs: list[dict[str, Any]]) -> list[dict[str, Any]]:
        result = []
        for job in jobs:
            raw = job.get("job_status")
            status = raw if type(raw) is int else None
            if status in SUCCESS:
                category = "successful"
            elif status in FAILED:
                category = "failed"
            elif status in STOPPED:
                category = "stopped"
            elif status in RUNNING:
                category = "running"
            elif status == 12:
                service = str(job.get("job_snapshot_service_id") or job.get("job_forge_id") or "")
                category = "running" if service and service not in {"-", "None", "null"} else "inconclusive"
            else:
                category = "inconclusive"
            reason = str(job.get("job_fail_reason") or "")
            display = job.get("task_display") if isinstance(job.get("task_display"), dict) else {}
            snapshots = ((display.get("progress") or {}).get("snapshots")
                         if isinstance(display.get("progress"), dict) else {}) or {}
            service_ids = {str(value) for value in (
                job.get("job_snapshot_service_id"), display.get("test_service_id"),
                display.get("base_service_id"),
                (snapshots.get("test") or {}).get("service_id"),
                (snapshots.get("test") or {}).get("requested_service_id"),
                (snapshots.get("baseline") or {}).get("service_id"),
                (snapshots.get("baseline") or {}).get("requested_service_id"),
            ) if value and str(value) not in {"-", "None", "null"}}
            result_row = {
                "job_id": job.get("job_id"), "model_case_id": job.get("job_case_id"),
                "name": job.get("job_case_name"), "status": raw,
                "status_text": job.get("job_status_text") or "", "category": category,
                "reason": reason[:4000], "failure_stage_hint": _stage_hint(reason),
                "job_forge_id": job.get("job_forge_id"),
                "job_snapshot_service_id": job.get("job_snapshot_service_id"),
                "snapshot_service_ids": sorted(service_ids),
                "pilot_psm": job.get("pilot_psm"),
                "sample_source_psm": normalize_pilot_sample_psm(job.get("pilot_psm")),
                "snapshot_pod_name": job.get("snapshot_pod_name"),
                "pilot_dc": job.get("pilot_dc"),
                "pilot_diff_job_id": ((display.get("progress") or {}).get("diff_job_id")
                                      if isinstance(display.get("progress"), dict) else None),
                "pilot_diff_url": job.get("job_diff_url"),
                "task_display": display,
            }
            progress = self._job_progress(result_row)
            stage_text = "\n".join([
                reason, progress.get("reason", ""), progress.get("assert_label", ""),
                progress.get("progress_text", ""),
                *(f"{side} {snap.get('stage', '')} {snap.get('reason', '')}"
                  for side, snap in progress.get("snapshots", {}).items()),
            ])
            stage = _stage_hint(stage_text)
            if any(snap.get("status") == "failed" and
                   "snapshot" in str(snap.get("stage", "")).lower()
                   for snap in progress.get("snapshots", {}).values()):
                stage = "snapshot_dump"
            result_row["failure_stage_hint"] = stage
            result_row["agent_diagnosis_required"] = (
                category in {"failed", "stopped"} and stage in {"snapshot_dump", "pilot_diff"})
            result_row["diagnosis_route"] = (
                "agent_evidence_and_analysis" if result_row["agent_diagnosis_required"]
                else "short_non_deep_conclusion")
            result.append(result_row)
        return result

    @staticmethod
    def _diagnosis_list(state: dict[str, Any]) -> list[dict[str, Any]]:
        return sorted(state.get("diagnostics", {}).values(),
                      key=lambda item: int(item.get("plan_job_id") or 0))

    @staticmethod
    def _service_version_evidence(service_id: str, response: dict[str, Any]) -> dict[str, Any]:
        """Project only build/SCM and non-secret runtime switches from Bernard."""
        if not isinstance(response, dict):
            return {"service_id": service_id, "status": "invalid_response"}
        if response.get("status") in {"transport_error", "command_failed", "non_json",
                                      "disabled", "invalid_service_id"}:
            return {"service_id": service_id, "status": response.get("status"),
                    "error": str(response.get("error") or response.get("stderr_tail") or "")[:500]}
        scms: dict[str, dict[str, Any]] = {}
        envs: dict[str, str] = {}
        images, builds = set(), set()
        sensitive = re.compile(r"(?i)(secret|token|password|passwd|cookie|authorization|"
                               r"access[_-]?key|private[_-]?key|credential)")
        allowed_env = re.compile(r"^(?:ENABLE_DUMP|DUMP_|DISABLE_CLEAR_DUMP|ENABLE_TWO_STAGE|"
                                 r"TORCH_|LOCAL_TRAINING_MODEL_WEIGHT_PATH)")

        def walk(value: Any, env_context: bool = False) -> None:
            if isinstance(value, dict):
                name, version = value.get("name"), value.get("version")
                if (isinstance(name, str) and isinstance(version, str) and
                        any(key in value for key in ("path", "repo", "scm", "repo_name"))):
                    scms[name] = {"name": name, "version": version,
                                  "path": str(value.get("path") or "")[:300]}
                env_name = value.get("name")
                env_value = value.get("value", value.get("env_value"))
                if (isinstance(env_name, str) and allowed_env.search(env_name) and
                        not sensitive.search(env_name) and
                        isinstance(env_value, (str, int, float, bool))):
                    envs[env_name] = str(env_value)[:1000]
                for key, item in value.items():
                    lower = str(key).lower()
                    if sensitive.search(str(key)):
                        continue
                    if lower == "base_image" and isinstance(item, str) and item:
                        images.add(item[:500])
                    if lower in {"build_id", "buildid"} and item:
                        builds.add(str(item)[:100])
                    walk(item, env_context or "env" in lower)
            elif isinstance(value, list):
                for item in value:
                    walk(item, env_context)
            elif isinstance(value, str) and env_context:
                match = re.match(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)", value)
                if match and allowed_env.search(match.group(1)) and not sensitive.search(match.group(1)):
                    envs[match.group(1)] = match.group(2)[:1000]

        walk(response.get("data") if isinstance(response.get("data"), dict) else response)
        return {"service_id": service_id, "status": "read", "scms": list(scms.values()),
                "runtime_env": envs, "base_images": sorted(images),
                "build_ids": sorted(builds)}

    def _collect_job_evidence(self, ctx: dict[str, Any], state: dict[str, Any],
                              job: dict[str, Any], model: dict[str, Any],
                              sample: dict[str, Any] | None) -> dict[str, Any]:
        cfg = ctx["config"].get("real_plan", {}).get("inspection", {})
        lg = LgAdmin(cfg)
        services = []
        service_ids = list(job.get("snapshot_service_ids") or [])
        if cfg.get("service_readback_enabled", True):
            if job.get("failure_stage_hint") == "pilot_diff" and job.get("pilot_psm"):
                service_ids.append(str(job["pilot_psm"]))
            for service_id in list(dict.fromkeys(service_ids))[:4]:
                services.append(self._service_version_evidence(
                    service_id, lg.service_get(service_id)))
        inspections = []
        if cfg.get("live_inspect_enabled", True):
            forge_job_id = (job.get("job_forge_id") if type(job.get("job_forge_id")) is int
                            else model.get("source_forge_job_id"))
            if forge_job_id:
                serving = lg.get(int(forge_job_id))
                for target in ("snapshot", "pilot"):
                    if target == "snapshot":
                        instance = lg.first_instance(
                            serving, target, service_ids=set(job.get("snapshot_service_ids") or []),
                            plan_token=f"plan{state['plan_id']}")
                    else:
                        instance = lg.first_instance(
                            serving, target, psm=job.get("pilot_psm"),
                            plan_token=f"plan{state['plan_id']}")
                    if not instance:
                        inspections.append({"target": target,
                                            "status": "no_exact_live_plan_instance"})
                        continue
                    try:
                        result = lg.inspect(int(forge_job_id), instance["host"], target)
                        inspections.append({"target": target, "status": "inspect_attempted",
                                            "instance": instance, "result": result})
                    except Exception as exc:
                        inspections.append({"target": target, "status": "inspect_error",
                                            "error": type(exc).__name__})
        return {
            "plan_id": state["plan_id"], "plan_url": task_url(state["plan_id"]),
            "job": job, "source_case": model,
            "pilot_sample_preflight": sample or {"status": "not_available_for_this_model"},
            "service_readback": services, "live_inspections": inspections,
            "safety": {"read_only": True, "shared_case_modified": False,
                       "remote_plan_retried": False, "precompile_zero_used": False,
                       "reproduction_logs_only_on_staged_reproduction": True},
        }

    def _diagnose_job(self, ctx: dict[str, Any], state: dict[str, Any],
                      job: dict[str, Any], model: dict[str, Any],
                      sample: dict[str, Any] | None) -> dict[str, Any]:
        evidence = self._collect_job_evidence(ctx, state, job, model, sample)
        mid = str(job.get("model_case_id"))
        artifact_name = f"evidence-job-{job.get('job_id')}.json"
        artifact_path = self.engine.data_dir / ctx["run_id"] / "evidence" / artifact_name
        content = _canonical(redact(evidence)) + b"\n"
        artifact = self.store.add_artifact(
            ctx["run_id"], "deep_diagnose", mid, None, artifact_name, "json",
            artifact_path, content)
        work_dir = self.engine.data_dir / ctx["run_id"] / "agent" / f"job-{job.get('job_id')}"
        agent = self.agent or ClaudeCodeAgent(ctx["config"].get("real_plan", {}).get("agent", {}))
        result = agent.analyze(evidence, work_dir)
        if isinstance(result, dict):
            result["evidence_artifact_id"] = artifact["id"]
            result["evidence_artifact"] = artifact_name
            result["service_readback_count"] = len(evidence.get("service_readback", []))
            result["live_inspection_attempted"] = sum(
                item.get("status") == "inspect_attempted"
                for item in evidence.get("live_inspections", []))
        return result

    def _queue_diagnoses(self, ctx: dict[str, Any], state: dict[str, Any],
                         rows: list[dict[str, Any]], pool: ThreadPoolExecutor,
                         futures: dict[Future, str]) -> bool:
        diagnostics = state.setdefault("diagnostics", {})
        models = {m["configuration_id"]: m for m in state["scope"]["models"]}
        samples = state.get("pilot_inputs", {}).get("models", {})
        changed = False
        for job in rows:
            if job.get("category") not in {"failed", "stopped"}:
                continue
            key = str(job.get("job_id"))
            current = diagnostics.get(key) or {}
            if not job.get("agent_diagnosis_required"):
                if key not in diagnostics:
                    diagnostics[key] = {
                        "plan_job_id": job.get("job_id"),
                        "model_case_id": job.get("model_case_id"),
                        "stage": job.get("failure_stage_hint"),
                        "status": "short_conclusion",
                        "summary": "未进入 Snapshot Dump / Pilot Diff 深度执行阶段；按前置或外部失败保留简短结论，不启动深度 Agent。",
                        "root_cause": None, "root_cause_verified": False,
                        "confidence": "unverified", "agent_invoked": False,
                    }
                    changed = True
                continue
            if current.get("status") in {"queued", "running", "completed"}:
                continue
            if current.get("status") == "failed" and int(current.get("attempts") or 0) >= 1:
                continue
            attempts = int(current.get("attempts") or 0) + 1
            record = {
                **current,
                "plan_job_id": job.get("job_id"),
                "model_case_id": job.get("model_case_id"),
                "job_forge_id": job.get("job_forge_id"),
                "stage": job.get("failure_stage_hint"),
                "status": "queued", "attempts": attempts,
                "agent_invoked": True, "queued_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                "summary": "已发现深度执行失败，正在收集只读证据并等待 Agent 分析。",
                "root_cause_verified": False, "confidence": "unverified",
            }
            diagnostics[key] = record
            model = models.get(job.get("model_case_id"), {})
            sample = samples.get(str(job.get("model_case_id")))
            future = pool.submit(self._diagnose_job, ctx, state, job, model, sample)
            futures[future] = key
            changed = True
            self.store.event(ctx["run_id"], "agent_queued",
                             f"Job {job.get('job_id')} / Case {job.get('model_case_id')} 已进入 Agent 诊断队列",
                             "deep_diagnose", str(job.get("model_case_id")),
                             {"plan_job_id": job.get("job_id"), "stage": record["stage"],
                              "attempt": attempts})
        if changed:
            self.save(ctx, state)
        return changed

    def _collect_diagnoses(self, ctx: dict[str, Any], state: dict[str, Any],
                           futures: dict[Future, str]) -> bool:
        changed = False
        for future, key in futures.items():
            record = state["diagnostics"][key]
            if future.running() and record.get("status") == "queued":
                record["status"] = "running"
                record["started_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
                changed = True
        done = [future for future in futures if future.done()]
        for future in done:
            key = futures.pop(future)
            record = state["diagnostics"][key]
            try:
                result = future.result()
                record.update(result)
            except Exception as exc:
                record.update({"status": "failed", "agent_invoked": True,
                               "summary": f"证据收集/Agent 执行失败：{type(exc).__name__}",
                               "root_cause": None, "root_cause_verified": False,
                               "confidence": "unverified"})
            record["finished_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            changed = True
            self.store.event(ctx["run_id"], "agent_finished",
                             f"Job {record.get('plan_job_id')} Agent 状态：{record.get('status')}",
                             "deep_diagnose", str(record.get("model_case_id")),
                             {"plan_job_id": record.get("plan_job_id"),
                              "status": record.get("status"),
                              "root_cause_verified": bool(record.get("root_cause_verified"))})
        if changed:
            self.save(ctx, state)
        return changed

    def n_plan_poll(self, ctx: dict[str, Any]) -> dict[str, Any]:
        state = self.load(ctx)
        from .retry import RetryLedger
        retry_ledger = (RetryLedger(state["retry_ledger"])
                        if state.get("retry_ledger") else RetryLedger())
        plan_id = int(state["plan_id"])
        expected = [m["configuration_id"] for m in state["scope"]["models"]]
        cfg = ctx["config"].get("real_plan", {})
        interval = float(cfg.get("poll_interval_seconds", 30))
        deadline = time.monotonic() + float(cfg.get("poll_timeout_seconds", 21600))
        last_signature = None
        plan_url = task_url(plan_id)
        rows: list[dict[str, Any]] = []
        metadata: dict[str, Any] = {}
        counts = {key: 0 for key in ("successful", "failed", "stopped", "running", "inconclusive")}
        terminal = False
        observation_complete = False
        acceptance: dict[str, Any] = {}
        diagnostics = state.setdefault("diagnostics", {})
        for record in diagnostics.values():
            if record.get("status") in {"queued", "running"}:
                record["status"] = "interrupted"
                record["summary"] = "服务重启中断了本地 Agent；将按同一 Plan Job 重新执行只读分析。"
        self.save(ctx, state)
        pool = ThreadPoolExecutor(max_workers=int(cfg.get("agent_max_concurrency", 2)),
                                  thread_name_prefix="flow-agent-evidence")
        futures: dict[Future, str] = {}
        try:
            while True:
                if not observation_complete:
                    jobs, metadata = self.moirai.jobs(
                        plan_id, expected, state["request"]["plan_name"],
                        state["request"]["plan_trigger"])
                    rows = self._classified_jobs(jobs)
                    scope_models = {m["configuration_id"]: m for m in state["scope"]["models"]}
                    for row in rows:
                        if row.get("sample_source_psm"):
                            continue
                        scope_model = scope_models.get(row.get("model_case_id")) or {}
                        sample_psm, source_field = pilot_sample_psm(scope_model)
                        row["sample_source_psm"] = sample_psm
                        row["sample_psm_source_field"] = source_field
                    # Plan-detail order is not an attempt-order contract.  In
                    # particular, recovery may first observe several distinct
                    # Jobs at once; increasing Plan Job IDs give a stable local
                    # ordering for per-model initial/retry accounting.
                    retry_rows = sorted(
                        rows, key=lambda row: (str(row.get("model_case_id") or ""),
                                               int(row.get("job_id") or 0)))
                    for row in retry_rows:
                        retry_ledger.observe_job(
                            row["model_case_id"], plan_id=plan_id, job_id=row["job_id"],
                            status=row["category"])
                    counts = {key: sum(row["category"] == key for row in rows)
                              for key in ("successful", "failed", "stopped", "running", "inconclusive")}
                    state["retry_ledger"] = retry_ledger.to_dict()
                    self.save(ctx, state)
                    terminal = not counts["running"] and not counts["inconclusive"]
                    acceptance = self._snapshot_acceptance(
                        expected, [self._job_progress(row) for row in rows], cfg,
                        remote_terminal=terminal)
                    goal = acceptance.get("acceptance_goal", "snapshot")
                    observation_complete = terminal or bool(acceptance["accepted"])
                    if acceptance["snapshot_passed"] and not state.get("snapshot_accepted_announced"):
                        message = (f"Plan {plan_id}: 全部 {len(expected)} 个模型双侧 Snapshot 已通过；"
                                   + ("继续等待 #45 Pilot Diff 明确 success，后续失败不覆盖 Snapshot 结论"
                                      if goal == "pilot" else
                                      "本地 Snapshot 目标完成，Pilot/数值/Perf 不判通过，远端 Plan 不取消"))
                        self.store.event(
                            ctx["run_id"], "snapshot_acceptance_passed", message,
                            "plan_poll", "batch",
                            {"expected_model_ids": expected, "remote_terminal": terminal,
                             "acceptance_goal": goal,
                             "later_stage_failed_or_stopped_jobs":
                                 acceptance["later_stage_failed_or_stopped_jobs"]})
                        state["snapshot_accepted_announced"] = True
                        self.save(ctx, state)
                    if (goal == "pilot" and acceptance["pilot_passed"] and
                            not state.get("pilot_accepted_announced")):
                        self.store.event(
                            ctx["run_id"], "pilot_acceptance_passed",
                            f"Plan {plan_id}: 全部 {len(expected)} 个模型的 #45 Pilot Diff 断言均为 success；"
                            "这不是数值阈值或 Perf 全面通过，远端 Plan 不取消",
                            "plan_poll", "batch",
                            {"expected_model_ids": expected, "remote_terminal": terminal,
                             "assertion_id": "45"})
                        state["pilot_accepted_announced"] = True
                        self.save(ctx, state)
                    signature = json.dumps(counts, sort_keys=True)
                    if signature != last_signature:
                        self.store.event(ctx["run_id"], "plan_progress",
                                         f"Plan {plan_id}: " + ", ".join(f"{k}={v}" for k, v in counts.items()),
                                         "plan_poll", "batch", counts)
                        last_signature = signature
                elif futures:
                    # Once the remote Plan is terminal, keep publishing Agent
                    # progress while the last evidence/analysis tasks finish.
                    wait(futures, timeout=min(interval, 5.0))

                # Failed Jobs are dispatched on this poll, before other Jobs
                # finish and before report_collect/failure_classify become runnable.
                self._queue_diagnoses(ctx, state, rows, pool, futures)
                self._collect_diagnoses(ctx, state, futures)
                diagnostic_rows = self._diagnosis_list(state)
                progress = self._live_progress(plan_id, plan_url, metadata, expected, rows,
                                                counts, terminal=terminal)
                progress["diagnostics"] = diagnostic_rows
                progress["diagnostics_running"] = sum(
                    item.get("status") in {"queued", "running"} for item in diagnostic_rows)
                progress["agent_invoked"] = any(item.get("agent_invoked") for item in diagnostic_rows)
                progress["snapshot_acceptance"] = acceptance
                progress["retry_ledger"] = retry_ledger.all_statuses()
                progress["remote_plan_terminal"] = terminal
                progress["observation_complete"] = observation_complete
                progress["completion_reason"] = (
                    "pilot_assertion_passed" if acceptance.get("accepted") and
                    acceptance.get("acceptance_goal") == "pilot" else
                    "snapshot_only_accepted" if acceptance.get("accepted") and
                    acceptance.get("acceptance_goal") == "snapshot" else
                    "remote_terminal" if terminal else "waiting_for_acceptance")
                self.store.update_node(ctx["run_id"], "plan_poll", "batch", output_json=progress)

                by_model = {}
                for row in progress["jobs"]:
                    by_model.setdefault(row["model_case_id"], []).append(row)
                diagnostics_by_model: dict[Any, list[dict[str, Any]]] = {}
                for record in diagnostic_rows:
                    diagnostics_by_model.setdefault(record.get("model_case_id"), []).append(record)
                raw_by_model = {}
                for row in rows:
                    raw_by_model.setdefault(row["model_case_id"], []).append(row)
                for mid, model_jobs in raw_by_model.items():
                    key = str(mid)
                    if not self.store.get_model(ctx["run_id"], key):
                        continue
                    statuses = {row["category"] for row in model_jobs}
                    snapshot_accepted = mid in set(acceptance.get("snapshot_succeeded_models", []))
                    pilot_accepted = mid in set(acceptance.get("pilot_succeeded_models", []))
                    status = "pilot_passed" if pilot_accepted else \
                             "snapshot_passed" if snapshot_accepted else \
                             "failed" if statuses & {"failed", "stopped", "inconclusive"} else \
                             "passed" if statuses == {"successful"} else "running"
                    current = self.store.get_model(ctx["run_id"], key)
                    data = current["data"]
                    data["current_node"] = "plan_poll"
                    data["job_status"] = sorted(statuses)
                    data["snapshot_acceptance"] = next(
                        (item for item in acceptance.get("models", [])
                         if item["model_case_id"] == mid), {})
                    data["snapshot_passed"] = snapshot_accepted
                    data["pilot_assertion_passed"] = pilot_accepted
                    data["plan_jobs"] = by_model.get(mid, [])
                    data["agent_diagnoses"] = diagnostics_by_model.get(mid, [])
                    data["plan_last_poll_at"] = progress["last_poll_at"]
                    self.store.update_model(ctx["run_id"], key, status=status, data_json=data)

                if observation_complete and not futures:
                    enriched = [{**row, **self._job_progress(row)} for row in rows]
                    return {**progress, "jobs": enriched,
                            "expected_model_ids": expected, "real": True}
                if not observation_complete and time.monotonic() >= deadline:
                    raise RealPlanError(f"Plan {plan_id} did not reach the configured acceptance state before timeout; unknown remains unknown")
                if not observation_complete:
                    time.sleep(interval)
        finally:
            pool.shutdown(wait=True, cancel_futures=True)

    def n_report_collect(self, ctx: dict[str, Any]) -> dict[str, Any]:
        poll = self.out(ctx, "plan_poll")
        rows = poll["jobs"]
        expected = set(poll["expected_model_ids"])
        cfg = ctx["config"].get("real_plan", {})
        state = self.load(ctx)
        acceptance = poll.get("snapshot_acceptance") or self._snapshot_acceptance(
            poll["expected_model_ids"], rows, cfg)
        snapshot_only = bool(acceptance.get("snapshot_only"))
        goal = acceptance.get("acceptance_goal", "snapshot" if snapshot_only else "full_plan")
        snapshot_passed = bool(acceptance.get("snapshot_passed", acceptance.get("accepted")
                                               if snapshot_only else False))
        pilot_passed = bool(acceptance.get("pilot_passed"))
        if goal == "snapshot":
            passed = snapshot_passed
        elif goal == "pilot":
            passed = pilot_passed
        else:
            passed = (len(rows) == len(expected) and
                      {row["model_case_id"] for row in rows} == expected and
                      all(row["category"] == "successful" for row in rows))
        failed = any(row["category"] in {"failed", "stopped"} for row in rows)
        if passed and goal == "snapshot":
            test_status = "snapshot_passed"
        elif passed and goal == "pilot":
            test_status = "pilot_passed"
        else:
            test_status = "passed" if passed else "failed" if failed and not poll["jobs_running"] else "unknown"
        report = {"plan_id": poll["plan_id"], "plan_url": poll["plan_url"],
                  "test_status": test_status, "collection_status": "complete",
                  "collection_complete": True, "coverage_basis": "get_plan_detail_all_pages",
                  "acceptance_mode": acceptance.get("mode", "full_plan"),
                  "acceptance_goal": goal,
                  "acceptance": acceptance,
                  "snapshot_status": "passed" if snapshot_passed else "not_passed",
                  "snapshot_passed": snapshot_passed,
                  "pilot_diff_status": acceptance.get("pilot_diff_status", "not_evaluated"),
                  "pilot_diff_passed": pilot_passed if goal == "pilot" else None,
                  "numeric_comparison_status": "not_evaluated",
                  "numeric_comparison_passed": None,
                  "perf_status": "not_evaluated", "perf_passed": None,
                  "retry_policy": state.get("retry_policy") or self._retry_policy(),
                  "retry_ledger": (poll.get("retry_ledger") or
                                   (state.get("retry_ledger", {}).get("models", {}))),
                  "local_observation_complete": bool(poll.get("observation_complete",
                                                             poll.get("terminal"))),
                  "remote_plan_terminal": bool(poll.get("remote_plan_terminal",
                                                         poll.get("terminal"))),
                  "remote_plan_cancelled": False,
                  "pilot_diff_and_perf_passed": (
                      False if goal == "snapshot" else
                      "pilot_assertion_passed_only_numeric_and_perf_not_evaluated"
                      if passed and goal == "pilot" else "not_passed"),
                  "jobs_total": len(rows), "jobs_passed": poll["jobs_passed"],
                  "jobs_failed": poll["jobs_failed"], "jobs_unknown": poll["jobs_unknown"],
                  "jobs_running": poll.get("jobs_running", 0),
                  "jobs_stopped": poll.get("jobs_stopped", 0),
                  "has_failures": failed,
                  "jobs": rows, "report_sha256": digest(rows),
                  "exit_code_zero_means_collection_only": True,
                  "assertion_level_verification": "job/task_display retained; no inferred root cause",
                  "real": True}
        state["report"] = {k: v for k, v in report.items() if k != "jobs"}
        self.save(ctx, state)
        return report

    def n_failure_classify(self, ctx: dict[str, Any]) -> dict[str, Any]:
        report = self.out(ctx, "report_collect")
        state = self.load(ctx)
        diagnoses = {str(item.get("plan_job_id")): item
                     for item in state.get("diagnostics", {}).values()}
        failures = [row for row in report.get("jobs", [])
                    if row["category"] in {"failed", "stopped"}]
        classified = []
        for row in failures:
            stage = row.get("failure_stage_hint") or _stage_hint(
                "\n".join(str(row.get(key) or "") for key in
                          ("reason", "progress_text", "assert_label"))) or "unknown"
            deep = bool(row.get("agent_diagnosis_required") or
                        stage in {"snapshot_dump", "pilot_diff"})
            diagnosis = diagnoses.get(str(row.get("job_id")), {})
            if deep:
                summary = diagnosis.get("summary") or (
                    f"Job {row.get('job_id')} 在 {stage} 阶段失败；Agent 证据分析状态 "
                    f"{diagnosis.get('status', 'missing')}，原因：{row.get('reason', '')[:1000] or '未提供'}；"
                    "根因未确认。")
                route = "execution_failure_needs_agent_analysis"
            else:
                summary = (diagnosis.get("summary") or
                           f"Job {row.get('job_id')} 在 {stage} 阶段失败；按前置/非深度排查路径简短处理，"
                           f"原因：{row.get('reason', '')[:1000] or '未提供'}；根因尚未确认。")
                route = "precheck_or_external_failure"
            classified.append({
                "job_id": row.get("job_id"), "model_case_id": row.get("model_case_id"),
                "stage": stage, "deep_diagnosis": deep, "route": route,
                "summary": summary, "known_reason": row.get("reason", "")[:1000],
                "agent_status": diagnosis.get("status", "not_required"),
                "root_cause": diagnosis.get("root_cause"),
                "root_cause_verified": bool(diagnosis.get("root_cause_verified", False)),
                "confidence": diagnosis.get("confidence", "unverified"),
            })
        deep_jobs = [item for item in classified if item["deep_diagnosis"]]
        first = deep_jobs[0] if deep_jobs else (classified[0] if classified else {
            "model_case_id": None, "job_id": None, "stage": "unknown",
            "summary": report.get("test_status")})
        if classified:
            summary = "；".join(f"Job {item['job_id']}: {item['summary']}"
                                for item in classified)
        else:
            summary = "没有 failed/stopped Job；未知状态不得当作通过。"
        return {"route": "multiple_failure_routes" if len(classified) > 1 else first.get("route"),
                "deep_diagnosis": bool(deep_jobs),
                "stage": first.get("stage"), "job_id": first.get("job_id"),
                "model_case_id": first.get("model_case_id"),
                "jobs": classified, "deep_job_ids": [item["job_id"] for item in deep_jobs],
                "failure_count": len(classified), "summary": summary[:12000],
                "root_cause": first.get("root_cause"),
                "root_cause_verified": any(item["root_cause_verified"] for item in classified),
                "confidence": "unverified", "known_reason": first.get("known_reason", ""),
                "forbidden_precompile_zero_used": False, "real": True}

    def n_deep_diagnose(self, ctx: dict[str, Any]) -> dict[str, Any]:
        classification = self.out(ctx, "failure_classify")
        state = self.load(ctx)
        diagnoses = {str(item.get("plan_job_id")): item
                     for item in state.get("diagnostics", {}).values()}
        results = []
        for failure in classification.get("jobs", []):
            job_id = failure.get("job_id")
            if not failure.get("deep_diagnosis"):
                results.append({**failure, "agent_invoked": False,
                                 "status": "short_conclusion"})
                continue
            diagnosis = diagnoses.get(str(job_id))
            if not diagnosis:
                diagnosis = {"status": "missing", "agent_invoked": False,
                             "summary": "没有找到该 Job 的 Agent 诊断记录；不能视为已排查。",
                             "root_cause": None, "root_cause_verified": False,
                             "confidence": "unverified"}
            results.append({**failure, **diagnosis, "job_id": job_id,
                            "model_case_id": failure.get("model_case_id"),
                            "stage": failure.get("stage")})
        deep_results = [item for item in results if item.get("deep_diagnosis")]
        completed = sum(item.get("status") == "completed" for item in deep_results)
        verified = [item for item in results if item.get("root_cause_verified")]
        inspected = sum(int(item.get("live_inspection_attempted") or 0) for item in results)
        artifacts = [item.get("evidence_artifact_id") for item in results
                     if item.get("evidence_artifact_id")]
        if deep_results:
            summary = (f"{len(deep_results)} 个 Snapshot/Pilot 深度失败已分别处理；"
                       f"Agent 完成 {completed} 个，已验证根因 {len(verified)} 个，"
                       f"尝试精确现场 inspect {inspected} 次。")
        else:
            summary = "本轮没有进入 Snapshot Dump / Pilot Diff 的深度失败；前置或外部失败仅保留简短结论。"
        return {
            "summary": summary,
            "results": results,
            "agent_runtime": "claude-code-restricted-readonly",
            "agent_invoked": any(item.get("agent_invoked") for item in results),
            "agent_completed": completed,
            "agent_required": len(deep_results),
            "evidence_artifact_ids": artifacts,
            "root_causes": [{"job_id": item.get("job_id"), "root_cause": item.get("root_cause"),
                             "verified": bool(item.get("root_cause_verified"))}
                            for item in verified],
            "root_cause": verified[0].get("root_cause") if len(verified) == 1 else None,
            "root_cause_verified": bool(verified),
            "confidence": "verified" if len(verified) == len(deep_results) and deep_results else "unverified",
            "machines_alive": inspected > 0, "inspect_count": inspected,
            "evidence": [{"model_case_id": item.get("model_case_id"),
                           "plan_job_id": item.get("job_id"),
                           "status": item.get("status"),
                           "artifact": item.get("evidence_artifact"),
                           "artifact_id": item.get("evidence_artifact_id")}
                          for item in results],
            "reproduction_required": any(not item.get("root_cause_verified") for item in deep_results),
            "reproduction_policy": {
                "only_after_live_scene_or_log_inspection": True,
                "find_real_development_or_reproduction_machine_if_scene_gone": True,
                "temporary_logs_only_on_reproduction_environment": True,
                "TORCH_LOGS": REPRO_LOGS, "modify_production_logging": False,
                "forbidden": FORBIDDEN_PRECOMPILE_ZERO,
                "forbidden_use": "never a fix, workaround, rerun environment, control or validation",
            },
            "real": True,
        }

    def n_final_report(self, ctx: dict[str, Any]) -> dict[str, Any]:
        report = self.out(ctx, "report_collect")
        classification = self.out(ctx, "failure_classify")
        diagnosis = self.out(ctx, "deep_diagnose")
        state = self.load(ctx)
        status = report["test_status"]
        goal = report.get("acceptance_goal", "snapshot")
        snapshot_passed = bool(report.get("snapshot_passed") or status == "snapshot_passed")
        pilot_passed = bool(report.get("pilot_diff_passed") or status == "pilot_passed")
        goal_passed = ((snapshot_passed if goal == "snapshot" else
                        pilot_passed if goal == "pilot" else status == "passed"))
        for model in state["scope"]["models"]:
            key = str(model["configuration_id"])
            current = self.store.get_model(ctx["run_id"], key)
            if current:
                data = current["data"]
                data["current_node"] = "final_report"
                data["snapshot_passed"] = snapshot_passed
                data["pilot_assertion_passed"] = pilot_passed
                self.store.update_model(ctx["run_id"], key,
                                        status="pilot_passed" if pilot_passed else
                                               "snapshot_passed" if snapshot_passed else
                                               "passed" if status == "passed" else
                                               "failed" if status == "failed" else "running",
                                        data_json=data)
        if goal_passed and goal == "snapshot":
            run_status = "snapshot_succeeded"
        elif goal_passed and goal == "pilot":
            run_status = "pilot_succeeded"
        else:
            run_status = ("succeeded" if status == "passed" else
                          "partial_failed" if report["jobs_passed"] else "failed")
        evidence_gaps = ["Plan job success is retained as job-level evidence, not independent migration verification",
                         "Case-specific ENV/image precedence and inherited source services remain bounded to the live readback; template validation is not numeric or Perf acceptance"]
        if goal_passed and goal == "snapshot":
            evidence_gaps.append("Pilot Diff, numerical comparison and Perf were not acceptance gates and are not claimed as passed")
            if not report.get("remote_plan_terminal"):
                evidence_gaps.append("local waiting ended before remote Plan terminal state; no remote cancel was sent")
        elif goal == "pilot":
            evidence_gaps.append("Pilot #45 success is assertion-level evidence only; numerical comparison and Perf were not evaluated or passed")
            if not report.get("remote_plan_terminal"):
                evidence_gaps.append("local waiting ended after all #45 assertions succeeded but before remote Plan terminal state; no remote cancel was sent")
        return {
            "run_status": run_status,
            "test_status": status, "collection_complete": report["collection_complete"],
            "acceptance_mode": report.get("acceptance_mode", "full_plan"),
            "acceptance_goal": goal,
            "acceptance": report.get("acceptance"),
            "snapshot_status": report.get("snapshot_status"),
            "snapshot_passed": snapshot_passed,
            "pilot_diff_status": report.get("pilot_diff_status"),
            "pilot_diff_passed": pilot_passed if goal == "pilot" else None,
            "numeric_comparison_status": "not_evaluated",
            "numeric_comparison_passed": None,
            "perf_status": "not_evaluated", "perf_passed": None,
            "retry_policy": report.get("retry_policy"),
            "retry_ledger": report.get("retry_ledger"),
            "selection": state["scope"].get("selection"),
            "test_template": state.get("test_template") or state["scope"].get("test_template"),
            "template_validation": state["scope"].get("template_validation"),
            "selected_case_ids": state["scope"].get("selected_case_ids", []),
            "local_observation_complete": report.get("local_observation_complete"),
            "remote_plan_terminal": report.get("remote_plan_terminal"),
            "remote_plan_cancelled": False,
            "pilot_diff_and_perf_passed": report.get("pilot_diff_and_perf_passed"),
            "collection": state["scope"]["collection_name"], "collection_id": state["scope"]["collection_id"],
            "parents": [p["parent_id"] for p in state["scope"]["parents"]],
            "expected_model_ids": [m["configuration_id"] for m in state["scope"]["models"]],
            "request_digest": state["request_digest"], "scope_digest": state["scope_digest"],
            "preview_digest": state.get("preview_digest"), "plan_id": state.get("plan_id"),
            "plan_url": task_url(state["plan_id"]) if state.get("plan_id") else None,
            "jobs_total": report["jobs_total"], "jobs_passed": report["jobs_passed"],
            "jobs_failed": report["jobs_failed"], "jobs_unknown": report["jobs_unknown"],
            "failure_summary": classification.get("summary") or (
                (f"{goal} 目标已通过；后续 Job 的失败或停止仍保留在 jobs 中，不覆盖已成立的 Snapshot/Pilot 结论。"
                 if goal_passed and (report.get("jobs_failed") or report.get("jobs_stopped")) else "")),
            "root_cause_verified": bool(diagnosis.get("root_cause_verified", False)),
            "evidence_gaps": evidence_gaps,
            "real": True,
        }
