"""Per-model retry accounting for real Serving Plan Jobs.

The first observed Job in a code generation is the initial attempt.  Later
distinct Plan Jobs consume the three-retry allowance.  A verified TMM MR
update opens a new generation for exactly that model; all old attempts and
counts remain in the audit history.  This module only accounts for retries:
it never invokes a remote write or guesses a Moirai rerun endpoint.
"""
from __future__ import annotations

import copy
import re
from datetime import datetime, timezone
from typing import Any

MAX_RETRIES_PER_GENERATION = 3
TMM_REPOSITORY = "fanyunqian.1/torch_model_migration"
TERMINAL_FAILURES = {"failed", "stopped"}
CODE_FIX_RESET_STATUSES = {"failed"}


class RetryLedgerError(ValueError):
    pass


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _model_id(value: Any) -> str:
    if type(value) is int and value > 0:
        return str(value)
    if isinstance(value, str) and value.isdigit() and int(value) > 0:
        return str(int(value))
    raise RetryLedgerError("model_case_id must be a positive integer")


def _commit(value: Any) -> str:
    commit = str(value or "").strip().lower()
    if not re.fullmatch(r"[0-9a-f]{40}", commit):
        raise RetryLedgerError("code-fix reset requires the full 40-character MR commit SHA")
    return commit


class RetryLedger:
    def __init__(self, data: dict[str, Any] | None = None, *,
                 max_retries: int = MAX_RETRIES_PER_GENERATION):
        if type(max_retries) is not int or max_retries < 0:
            raise RetryLedgerError("max_retries must be a non-negative integer")
        self.max_retries = max_retries
        if data is None:
            self.models: dict[str, Any] = {}
            return
        if (not isinstance(data, dict) or
                data.get("schema") != "per_model_retry_ledger_v1" or
                data.get("max_retries_per_generation") != max_retries or
                not isinstance(data.get("models"), dict)):
            raise RetryLedgerError("invalid or incompatible retry ledger")
        self.models = data["models"]

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": "per_model_retry_ledger_v1",
            "max_retries_per_generation": self.max_retries,
            "models": copy.deepcopy(self.models),
        }

    @staticmethod
    def _new_generation(number: int) -> dict[str, Any]:
        return {"generation": number, "retries_used": 0, "jobs": {}}

    def _model(self, model_case_id: Any) -> dict[str, Any]:
        key = _model_id(model_case_id)
        model = self.models.get(key)
        if model is None:
            model = {
                "model_case_id": int(key),
                "generation": 0,
                "generations": [self._new_generation(0)],
                "code_fixes": [],
            }
            self.models[key] = model
        if (not isinstance(model, dict) or not model.get("generations") or
                model.get("generation") != len(model["generations"]) - 1):
            raise RetryLedgerError(f"corrupt retry ledger for model {key}")
        return model

    @staticmethod
    def _generation(model: dict[str, Any]) -> dict[str, Any]:
        return model["generations"][model["generation"]]

    def observe_job(self, model_case_id: Any, *, plan_id: int, job_id: int,
                    status: str, observed_at: str | None = None) -> dict[str, Any]:
        """Insert or update one distinct Plan Job; repeated polls do not recount."""
        if type(plan_id) is not int or type(job_id) is not int:
            raise RetryLedgerError("plan_id and job_id must be integers")
        status = str(status or "unknown")
        model = self._model(model_case_id)
        generation = self._generation(model)
        job_key = f"{plan_id}:{job_id}"
        jobs = generation["jobs"]
        if job_key in jobs:
            jobs[job_key].update({"status": status, "last_observed_at": observed_at or _utc_now()})
        else:
            # The first distinct Job in a generation is the initial attempt.
            # Every later distinct Job is one retry, including a retry that is
            # currently running or eventually succeeds.  Count distinct IDs,
            # not the order in which paginated rows happened to be observed.
            generation["retries_used"] = len(jobs)
            jobs[job_key] = {
                "plan_id": plan_id, "job_id": job_id, "status": status,
                "first_observed_at": observed_at or _utc_now(),
                "last_observed_at": observed_at or _utc_now(),
            }
        if generation["retries_used"] != len(jobs) - 1:
            raise RetryLedgerError(f"corrupt retry count for model {key}")
        if generation["retries_used"] > self.max_retries:
            raise RetryLedgerError("retry allowance exceeded; refusing to rewrite history")
        return self.status(model_case_id)

    def status(self, model_case_id: Any) -> dict[str, Any]:
        model = self._model(model_case_id)
        generation = self._generation(model)
        jobs = list(generation["jobs"].values())
        latest = max(jobs, key=lambda job: (job["plan_id"], job["job_id"])) if jobs else None
        used = generation["retries_used"]
        latest_failed = bool(latest and latest["status"] in TERMINAL_FAILURES)
        allowed = latest_failed and used < self.max_retries
        return {
            "model_case_id": model["model_case_id"],
            "code_generation": model["generation"],
            "retries_used": used,
            "max_retries": self.max_retries,
            "retries_remaining": max(0, self.max_retries - used),
            "latest_plan_id": latest["plan_id"] if latest else None,
            "latest_job_id": latest["job_id"] if latest else None,
            "latest_status": latest["status"] if latest else None,
            "retry_allowed_after_terminal_failure": allowed,
            "code_fix_required_for_more_retries": latest_failed and used >= self.max_retries,
            "code_fixes": copy.deepcopy(model["code_fixes"]),
        }

    def record_verified_tmm_fix(self, model_case_id: Any, *, mr_iid: int,
                                mr_url: str, commit_sha: str, verified_at: str,
                                diagnosis_ref: str, repository: str = TMM_REPOSITORY,
                                ) -> dict[str, Any]:
        """Reset only this model after the caller has read back the TMM MR.

        ``verified_at`` and ``diagnosis_ref`` are audit coordinates supplied by
        the actual MR update/readback flow.  This method does not verify Git or
        claim that a package/release was built.
        """
        if type(mr_iid) is not int or mr_iid <= 0:
            raise RetryLedgerError("mr_iid must be a positive integer")
        repository = str(repository or "").strip()
        if repository not in {TMM_REPOSITORY, f"https://code.byted.org/{TMM_REPOSITORY}",
                              f"git@code.byted.org:{TMM_REPOSITORY}.git"}:
            raise RetryLedgerError("code-fix resets are restricted to torch_model_migration")
        expected_url = f"https://code.byted.org/{TMM_REPOSITORY}/merge_requests/{mr_iid}"
        if str(mr_url or "").strip() != expected_url:
            raise RetryLedgerError("mr_url does not match the verified TMM MR IID")
        commit = _commit(commit_sha)
        verified_at = str(verified_at or "").strip()
        try:
            parsed = datetime.fromisoformat(verified_at.replace("Z", "+00:00"))
        except ValueError:
            raise RetryLedgerError("verified_at must be an ISO-8601 timestamp") from None
        if parsed.tzinfo is None:
            raise RetryLedgerError("verified_at must include a timezone")
        diagnosis_ref = str(diagnosis_ref or "").strip()
        if not diagnosis_ref:
            raise RetryLedgerError("code-fix reset requires a diagnosis/evidence reference")

        model = self._model(model_case_id)
        previous = self.status(model_case_id)
        if (previous["retries_used"] < self.max_retries or
                previous["latest_status"] not in CODE_FIX_RESET_STATUSES):
            raise RetryLedgerError(
                "a TMM code-fix reset is allowed only after all ordinary retries "
                "are consumed and the latest Job failed")
        old_generation = model["generation"]
        new_generation = old_generation + 1
        event = {
            "repository": TMM_REPOSITORY,
            "mr_iid": mr_iid,
            "mr_url": expected_url,
            "commit_sha": commit,
            "verified_at": verified_at,
            "recorded_at": _utc_now(),
            "diagnosis_ref": diagnosis_ref,
            "previous_generation": old_generation,
            "previous_retries_used": previous["retries_used"],
            "new_generation": new_generation,
            "retries_used_after_reset": 0,
        }
        model["code_fixes"].append(event)
        model["generations"].append(self._new_generation(new_generation))
        model["generation"] = new_generation
        return copy.deepcopy(event)

    def all_statuses(self) -> dict[str, dict[str, Any]]:
        return {key: self.status(int(key)) for key in sorted(self.models, key=int)}
