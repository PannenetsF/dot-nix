"""Read-only MFU discovery for exact existing Moirai model configurations.

The dashboard is an online-model discovery source, not a test-pass oracle.  It
returns stable model/PSM ranks; Moirai identity and scope checks happen later.
No static Top-N snapshot is embedded in this module.
"""
from __future__ import annotations

import json
import math
import re
import shlex
import shutil
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

DATASET_ID = "4408398"
REGION = "cn"
TABLE = "`[MFU大盘(serving)]`"
APP_ID = "556202"
DASHBOARD_ID = "1308265"


class MfuDiscoveryError(RuntimeError):
    pass


def _sql_string(value: str) -> str:
    if not re.fullmatch(r"[0-9A-Za-z_.:-]{1,128}", value):
        raise MfuDiscoveryError("unsafe MFU query value")
    return "'" + value + "'"


class MfuDiscovery:
    """Query Aeolus through local bytedcli or the existing read-only Mac bridge."""

    def __init__(self, config: dict[str, Any] | None = None, *, runner: Any = None):
        config = config or {}
        self.dataset_id = str(config.get("dataset_id", DATASET_ID))
        self.region = str(config.get("region", REGION))
        self.timeout = float(config.get("query_timeout_seconds", 180))
        self.row_limit = int(config.get("query_row_limit", 5000))
        self.lookback_days = int(config.get("partition_lookback_days", 14))
        self.ssh_host = str(config.get("ssh_host", "bytedance@host.docker.internal"))
        self.bytedcli = str(config.get("bytedcli_bin") or shutil.which("bytedcli") or
                            ("/opt/node-v22.24.0/bin/bytedcli"
                             if Path("/opt/node-v22.24.0/bin/bytedcli").exists() else "bytedcli"))
        self._runner = runner
        if not re.fullmatch(r"\d{4,16}", self.dataset_id):
            raise MfuDiscoveryError("invalid MFU dataset ID")
        if self.region != "cn":
            raise MfuDiscoveryError("only the verified CN MFU dataset is supported")
        if not 100 <= self.row_limit <= 10000:
            raise MfuDiscoveryError("MFU query row limit must be between 100 and 10000")
        if not 1 <= self.lookback_days <= 60:
            raise MfuDiscoveryError("MFU partition lookback must be between 1 and 60 days")

    def _run_json(self, args: list[str]) -> dict[str, Any]:
        if self._runner is not None:
            payload = self._runner(args)
        else:
            if shutil.which(self.bytedcli):
                command = [self.bytedcli, "--no-auto-upgrade", "--json", *args]
            else:
                remote = ("export PATH=\"$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH\"; "
                          + " ".join(shlex.quote(part) for part in
                                     ["bytedcli", "--no-auto-upgrade", "--json", *args]))
                command = ["ssh", "-F", "/dev/null", "-T", "-o", "BatchMode=yes",
                           "-o", "ConnectTimeout=20", "-o", "ServerAliveInterval=30",
                           self.ssh_host, remote]
            try:
                result = subprocess.run(command, capture_output=True,
                                        timeout=self.timeout, check=False)
            except (OSError, subprocess.TimeoutExpired):
                raise MfuDiscoveryError("MFU discovery source unavailable: query transport failed") from None
            if result.returncode != 0:
                raise MfuDiscoveryError(
                    "MFU discovery source unavailable: read-only Aeolus query failed")
            raw = result.stdout
            if len(raw) > 32 * 1024 * 1024:
                raise MfuDiscoveryError("MFU query response too large")
            try:
                payload = json.loads(raw.decode("utf-8", errors="strict"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                raise MfuDiscoveryError("MFU query returned non-JSON output") from None
        if not isinstance(payload, dict) or payload.get("status") != "success":
            error = payload.get("error") if isinstance(payload, dict) else None
            code = error.get("code") if isinstance(error, dict) else None
            raise MfuDiscoveryError(
                f"MFU discovery source unavailable: Aeolus status={payload.get('status') if isinstance(payload, dict) else 'invalid'}"
                + (f" code={code}" if code else ""))
        data = payload.get("data")
        if not isinstance(data, dict):
            raise MfuDiscoveryError("MFU query response has no data object")
        return data

    def query(self, sql: str) -> tuple[list[str], list[list[Any]], bool]:
        data = self._run_json(["aeolus", "query", "-r", self.region,
                               self.dataset_id, sql, "--limit", str(self.row_limit)])
        columns = data.get("columns")
        rows = data.get("rows")
        if (not isinstance(columns, list) or not all(isinstance(c, str) for c in columns)
                or not isinstance(rows, list)
                or any(not isinstance(row, list) or len(row) != len(columns) for row in rows)):
            raise MfuDiscoveryError("MFU query returned an invalid column/row shape")
        if data.get("truncated") is True:
            raise MfuDiscoveryError("MFU query result was truncated; refusing an incomplete Top-N")
        if len(rows) > self.row_limit:
            raise MfuDiscoveryError("MFU query exceeded the configured row limit")
        return columns, rows, bool(data.get("truncated"))

    def latest_partition(self) -> str:
        since = (datetime.now(timezone.utc) - timedelta(days=self.lookback_days)).date().isoformat()
        sql = (f"SELECT DISTINCT `[p_date]` FROM {TABLE} "
               f"WHERE `[p_date]` >= {_sql_string(since)} "
               "ORDER BY `[p_date]` DESC LIMIT 5")
        columns, rows, _ = self.query(sql)
        if columns != ["p_date"] or not rows:
            raise MfuDiscoveryError("no recent MFU partition is available")
        dates = [row[0] for row in rows]
        if any(not isinstance(value, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", value)
               for value in dates):
            raise MfuDiscoveryError("MFU returned an invalid partition date")
        if dates != sorted(set(dates), reverse=True):
            raise MfuDiscoveryError("MFU partition response is not strictly newest-first")
        return dates[0]

    def top(self, hardware: str, top_n: int) -> dict[str, Any]:
        normalized = str(hardware or "").lower()
        if normalized not in {"l20", "mlu580"}:
            raise MfuDiscoveryError("MFU hardware must be l20 or mlu580")
        if type(top_n) is not int or isinstance(top_n, bool) or not 1 <= top_n <= 50:
            raise MfuDiscoveryError("MFU top_n must be an integer from 1 to 50")
        partition = self.latest_partition()
        if normalized == "l20":
            hardware_filter = "`[gputype]` = 'l20'"
        else:
            hardware_filter = "`[gputype]` LIKE 'mlu580%'"
        # Importance is a model-level ranking signal.  Multiple run-step rows
        # for the same model/PSM are deduplicated before taking Top N.
        sql = (
            "SELECT `[p_date]`, `[modelname]`, `[psm]`, `[gputype]`, `[runstepname]`, "
            "`[importance]`, `[mfupercent]`, `[smactive]` "
            f"FROM {TABLE} WHERE `[p_date]` = {_sql_string(partition)} "
            f"AND {hardware_filter} AND `[importance]` IS NOT NULL "
            "ORDER BY `[importance]` DESC NULLS LAST, `[modelname]` ASC, `[psm]` ASC "
            f"LIMIT {self.row_limit}"
        )
        columns, rows, _ = self.query(sql)
        expected = ["p_date", "modelname", "psm", "gputype", "runstepname",
                    "importance", "mfupercent", "smactive"]
        if columns != expected:
            raise MfuDiscoveryError("MFU Top-N columns changed; refusing to guess")
        grouped: dict[tuple[str, str, str], dict[str, Any]] = {}
        for row in rows:
            record = dict(zip(columns, row))
            if record["p_date"] != partition:
                raise MfuDiscoveryError("MFU Top-N query mixed partitions")
            name, psm, gpu = record["modelname"], record["psm"], record["gputype"]
            if not all(isinstance(value, str) and value.strip() for value in (name, psm, gpu)):
                raise MfuDiscoveryError("MFU row lacks model name/PSM/GPU identity")
            importance = record["importance"]
            if (type(importance) not in (int, float) or isinstance(importance, bool)
                    or not math.isfinite(float(importance))):
                raise MfuDiscoveryError("MFU row has non-numeric importance")
            key = (name, psm, gpu.lower())
            group = grouped.setdefault(key, {
                "model_name": name, "psm": psm, "gputype": gpu.lower(),
                "importance": importance, "runsteps": [], "mfupercent": [],
            })
            group["importance"] = max(group["importance"], importance)
            runstep = record.get("runstepname")
            if isinstance(runstep, str) and runstep not in group["runsteps"]:
                group["runsteps"].append(runstep)
            mfu = record.get("mfupercent")
            if type(mfu) in (int, float) and not isinstance(mfu, bool):
                group["mfupercent"].append(mfu)
        ranked = sorted(grouped.values(),
                        key=lambda item: (-item["importance"], item["model_name"], item["psm"]))
        if len(ranked) < top_n:
            raise MfuDiscoveryError(
                f"MFU {partition} only returned {len(ranked)} distinct models for {hardware}; "
                f"cannot fill Top {top_n}")
        candidates = []
        for rank, item in enumerate(ranked[:top_n], 1):
            forge_ids = set(re.findall(r"model_(\d+)", item["psm"]))
            name_ids = set(re.findall(r"_r(\d+)_\d+$", item["model_name"]))
            if len(forge_ids) != 1 or (name_ids and name_ids != forge_ids):
                raise MfuDiscoveryError(
                    f"MFU model {item['model_name']} lacks one consistent Forge job identity")
            candidates.append({
                **item, "rank": rank, "source": "mfu", "partition": partition,
                "forge_job_id": int(next(iter(forge_ids))),
                "importance_basis": "maximum importance across run-step rows; descending, model/PSM ascending ties",
            })
        return {
            "source": "mfu", "dataset_id": self.dataset_id, "app_id": APP_ID,
            "dashboard_id": DASHBOARD_ID, "partition": partition,
            "hardware": normalized, "top_n": top_n,
            "ordering": "importance_desc_nulls_last_model_name_asc_then_psm; distinct model+PSM+GPU",
            "candidates": candidates,
            "partition_note": "latest nonempty visible p_date; query rows were not truncated",
        }
