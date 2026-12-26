#!/usr/bin/env python3
"""Repeatable loopback HTTP/UI smoke test; starts an isolated mock server.

Run with: python3 -I tests/http_smoke.py
No external service, credential, commit, Case, Plan or build is used.
"""
from __future__ import annotations

import json
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="inference-flow-http-") as tmp:
        log_path = Path(tmp) / "server.log"
        port = free_port()
        base = f"http://127.0.0.1:{port}"
        with log_path.open("wb") as log:
            process = subprocess.Popen(
                [str(ROOT / "flow"), "--data", tmp, "serve",
                 "--host", "127.0.0.1", "--port", str(port)],
                cwd=ROOT, stdout=log, stderr=subprocess.STDOUT,
            )
            try:
                return run_checks(process, base)
            except Exception:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                print(log_path.read_text(errors="replace")[-8000:])
                raise
            finally:
                if process.poll() is None:
                    process.terminate()
                    try:
                        process.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        process.kill()


def run_checks(process: subprocess.Popen, base: str) -> int:
    def request(path: str, value=None, headers: dict[str, str] | None = None):
        body = None if value is None else json.dumps(value).encode()
        merged = dict(headers or {})
        if value is not None:
            merged["Content-Type"] = "application/json"
            merged["X-Inference-Flow"] = "local-review"
        req = urllib.request.Request(
            base + path, data=body, headers=merged,
            method="POST" if value is not None else "GET",
        )
        with urllib.request.urlopen(req, timeout=10) as response:
            raw = response.read()
            content_type = response.headers.get("Content-Type", "")
            parsed = json.loads(raw) if "json" in content_type else raw
            return response, parsed

    deadline = time.monotonic() + 15
    while True:
        if process.poll() is not None:
            raise AssertionError(f"server exited with {process.returncode}")
        try:
            _, health = request("/api/health")
            if health["mode"] == "mock-only":
                break
        except (OSError, urllib.error.URLError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.1)

    _, graph = request("/api/graph")
    assert len(graph["nodes"]) == 41
    _, contracts = request("/api/contracts")
    assert len(contracts["skills"]) == 13
    response, index = request("/")
    assert b"/app.js" in index
    assert b"style-src 'self' 'unsafe-inline'" in response.headers["Content-Security-Policy"].encode()
    for asset in ("/app.js", "/styles.css"):
        _, body = request(asset)
        assert body

    req = urllib.request.Request(base + "/api/runs", data=b"{}", method="POST",
                                headers={"Content-Type": "application/json"})
    try:
        urllib.request.urlopen(req, timeout=5)
        raise AssertionError("POST without review header was accepted")
    except urllib.error.HTTPError as exc:
        assert exc.code == 403

    def wait(run_id: str, wanted: set[str], timeout: float = 45):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            _, detail = request(f"/api/runs/{run_id}")
            if detail["run"]["status"] in wanted:
                return detail
            time.sleep(0.1)
        raise AssertionError(f"timeout: {detail['run']}")

    _, created = request("/api/runs", {"scenario": "flaky"})
    flaky_id = created["run_id"]
    detail = wait(flaky_id, {"succeeded", "failed", "blocked", "partial_failed"})
    assert detail["run"]["status"] == "succeeded", detail["run"]
    alpha = next(model for model in detail["models"] if "alpha" in model["model_name"])
    assert alpha["iteration"] == 2
    scope = urllib.parse.quote(alpha["model_key"], safe="")
    _, attempts = request(
        f"/api/runs/{flaky_id}/nodes/plan_submit/attempts?scope={scope}"
    )
    assert len(attempts["attempts"]) == 2
    _, log = request("/api/attempts/" + str(attempts["attempts"][0]["id"]) + "/log")
    assert b"deterministic mock execution" in log
    assert detail["artifacts"]

    _, created = request("/api/runs", {"scenario": "human"})
    human_id = created["run_id"]
    detail = wait(human_id, {"waiting_approval", "failed", "blocked"})
    assert detail["run"]["status"] == "waiting_approval", detail["run"]
    pending = [a for a in detail["approvals"] if a["status"] == "pending"]
    assert len(pending) == 1 and pending[0]["node_id"] == "fix_gate"
    request(f"/api/runs/{human_id}/approvals/{pending[0]['id']}", {
        "decision": "approve", "actor": "http-smoke", "evidence": "repeatable smoke",
    })
    detail = wait(human_id, {"succeeded", "failed", "blocked", "partial_failed"})
    assert detail["run"]["status"] == "succeeded", detail["run"]

    print("HTTP_SMOKE_OK: static UI, security headers, flaky retry, logs/artifacts, approval/resume")
    print(f"isolated runs: {flaky_id}, {human_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
