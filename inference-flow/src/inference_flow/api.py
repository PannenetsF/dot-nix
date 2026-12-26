"""Loopback-only JSON API and static observation UI."""
from __future__ import annotations

import json
import mimetypes
import re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from .engine import Engine
from .store import Store


class FlowServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address: tuple[str, int], store: Store, engine: Engine,
                 web_dir: Path, contracts_path: Path, allowed_hosts: set[str] | None = None):
        super().__init__(address, FlowHandler)
        self.store = store
        self.engine = engine
        self.web_dir = web_dir
        self.contracts_path = contracts_path
        self.allowed_hosts = allowed_hosts or {"127.0.0.1", "localhost", "::1"}


class FlowHandler(BaseHTTPRequestHandler):
    server: FlowServer

    def log_message(self, fmt: str, *args) -> None:
        # Keep access logs on one line and never dump request bodies/headers.
        print(f"[http] {self.address_string()} {fmt % args}", flush=True)

    def _json(self, status: int, value) -> None:
        body = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
        self.end_headers()
        self.wfile.write(body)

    def _error(self, status: int, message: str) -> None:
        self._json(status, {"error": message})

    def _allowed_host(self) -> bool:
        try:
            host = urlparse("//" + self.headers.get("Host", "")).hostname
        except ValueError:
            return False
        return host in self.server.allowed_hosts

    def do_GET(self) -> None:  # noqa: N802
        if not self._allowed_host():
            self._error(403, "only loopback Host headers are accepted")
            return
        parsed = urlparse(self.path)
        path = parsed.path
        query = parse_qs(parsed.query)
        try:
            if path == "/api/health":
                mode = ("mock+real-plan" if self.server.engine.default_config.get("mode") == "real_plan"
                        else "mock-only")
                self._json(200, {"ok": True, "mode": mode,
                                 "graph_id": self.server.engine.graph.get("id"),
                                 "service": "inference-flow"})
                return
            if path == "/api/graph":
                self._json(200, self.server.engine.graph)
                return
            if path == "/api/contracts":
                self._json(200, json.loads(self.server.contracts_path.read_text()))
                return
            if path == "/api/runs":
                self._json(200, {"runs": self.server.store.list_runs()})
                return
            match = re.fullmatch(r"/api/runs/([^/]+)", path)
            if match:
                self._run_detail(unquote(match.group(1)), query)
                return
            match = re.fullmatch(r"/api/runs/([^/]+)/events", path)
            if match:
                run_id = unquote(match.group(1))
                after = int(query.get("after", ["0"])[0])
                self._json(200, {"events": self.server.store.events_after(run_id, after)})
                return
            match = re.fullmatch(r"/api/runs/([^/]+)/nodes/([^/]+)/attempts", path)
            if match:
                run_id, node_id = unquote(match.group(1)), unquote(match.group(2))
                scope = query.get("scope", ["batch"])[0]
                self._json(200, {"attempts": self.server.store.list_attempts(run_id, node_id, scope)})
                return
            match = re.fullmatch(r"/api/attempts/(\d+)/log", path)
            if match:
                attempt = self.server.store.get_attempt(int(match.group(1)))
                if not attempt:
                    self._error(404, "attempt not found")
                    return
                log_path = Path(attempt["log_path"]) if attempt.get("log_path") else None
                if not log_path or not log_path.is_file():
                    self._error(404, "log not found")
                    return
                body = log_path.read_bytes()[-512_000:]
                self.send_response(200)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
                self.end_headers()
                self.wfile.write(body)
                return
            match = re.fullmatch(r"/api/artifacts/([^/]+)", path)
            if match:
                artifact = self.server.store.artifact(unquote(match.group(1)))
                if not artifact or not Path(artifact["path"]).is_file():
                    self._error(404, "artifact not found")
                    return
                body = Path(artifact["path"]).read_bytes()[:2_000_000]
                self.send_response(200)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.send_header("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'")
                self.end_headers()
                self.wfile.write(body)
                return
            if path.startswith("/api/"):
                self._error(404, "API route not found")
                return
            self._static(path)
        except (ValueError, json.JSONDecodeError) as exc:
            self._error(400, str(exc))
        except Exception as exc:
            self._error(500, f"{type(exc).__name__}: {exc}")

    def _run_detail(self, run_id: str, query: dict[str, list[str]]) -> None:
        store = self.server.store
        run = store.get_run(run_id)
        if not run:
            self._error(404, "run not found")
            return
        models = store.list_models(run_id)
        for model in models:
            # Node outputs are already returned separately; avoid duplicating the whole context.
            model.get("data", {}).pop("outputs", None)
        scope = query.get("scope", [None])[0]
        nodes = store.list_nodes(run_id, scope) if scope else store.list_nodes(run_id)
        events = store.events_after(run_id, 0, limit=300)[-120:]
        self._json(200, {
            "run": run,
            "models": models,
            "nodes": nodes,
            "events": events,
            "approvals": store.list_approvals(run_id),
            "artifacts": store.list_artifacts(run_id, scope_key=scope) if scope else store.list_artifacts(run_id),
            "graph_hash": self.server.engine.graph_hash,
        })

    def _static(self, path: str) -> None:
        if path in ("", "/"):
            path = "/index.html"
        relative = unquote(path.lstrip("/"))
        candidate = (self.server.web_dir / relative).resolve()
        if self.server.web_dir.resolve() not in candidate.parents and candidate != self.server.web_dir.resolve():
            self._error(403, "invalid path")
            return
        if not candidate.is_file():
            candidate = self.server.web_dir / "index.html"
        body = candidate.read_bytes()
        content_type = mimetypes.guess_type(candidate.name)[0] or "application/octet-stream"
        if content_type.startswith("text/") or content_type in ("application/javascript", "application/json"):
            content_type += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
                         "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'")
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self) -> None:  # noqa: N802
        if not self._allowed_host():
            self._error(403, "only loopback Host headers are accepted")
            return
        origin = self.headers.get("Origin")
        if origin:
            host = self.headers.get("Host", "")
            if origin not in (f"http://{host}", f"http://127.0.0.1:{host.split(':')[-1]}",
                              f"http://localhost:{host.split(':')[-1]}"):
                self._error(403, "cross-origin POST rejected")
                return
        if self.headers.get("X-Inference-Flow") != "local-review":
            self._error(403, "missing local review header")
            return
        parsed = urlparse(self.path)
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if length > 1_000_000:
                self._error(413, "request body too large")
                return
            raw = self.rfile.read(length) if length else b"{}"
            body = json.loads(raw or b"{}")
            if not isinstance(body, dict):
                raise ValueError("JSON object required")
            if parsed.path == "/api/runs":
                scenario = str(body.get("scenario", "success"))
                real_mode = self.server.engine.default_config.get("mode") == "real_plan"
                allowed = ("lts19",) if real_mode else ("success", "flaky", "human", "fatal", "mixed")
                if scenario not in allowed:
                    raise ValueError(f"scenario must be one of {allowed}")
                config = body.get("config")
                if config is not None and not isinstance(config, dict):
                    raise ValueError("config must be an object")
                if real_mode and config is not None:
                    from .real_plan import normalize_real_run_overrides
                    config = normalize_real_run_overrides(config)
                run_id = self.server.engine.create_run(scenario, config)
                self._json(201, {"run_id": run_id})
                return
            match = re.fullmatch(r"/api/runs/([^/]+)/approvals/([^/]+)", parsed.path)
            if match:
                run_id, approval_id = unquote(match.group(1)), unquote(match.group(2))
                decision = str(body.get("decision", ""))
                if decision not in ("approve", "reject"):
                    raise ValueError("decision must be approve or reject")
                actor = str(body.get("actor", "local-reviewer"))[:120]
                evidence = str(body.get("evidence", "reviewed in local observation UI"))[:4000]
                approval = self.server.engine.decide(run_id, approval_id, decision, actor, evidence)
                self._json(200, {"approval": approval})
                return
            self._error(404, "POST route not found")
        except KeyError as exc:
            self._error(404, str(exc))
        except (ValueError, json.JSONDecodeError) as exc:
            self._error(400, str(exc))
        except Exception as exc:
            self._error(500, f"{type(exc).__name__}: {exc}")


def serve(store: Store, engine: Engine, host: str, port: int, web_dir: Path,
          contracts_path: Path, allowed_hosts: set[str] | None = None) -> None:
    if host not in ("127.0.0.1", "localhost", "::1"):
        raise ValueError("the local observation server only binds to loopback; "
                         "expose it through an explicitly configured reverse tunnel")
    httpd = FlowServer((host, port), store, engine, web_dir, contracts_path, allowed_hosts)
    print(f"inference-flow mock UI: http://{host}:{httpd.server_address[1]}", flush=True)
    httpd.serve_forever(poll_interval=0.25)
