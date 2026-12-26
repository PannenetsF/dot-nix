"""Durable SQLite state for the inference flow.

The store is deliberately boring: one WAL-enabled SQLite database, JSON columns
for validated node I/O, append-only attempts/events, and no external services.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  scenario TEXT NOT NULL,
  mode TEXT NOT NULL,
  status TEXT NOT NULL,
  graph_id TEXT NOT NULL,
  graph_version TEXT NOT NULL,
  graph_hash TEXT NOT NULL,
  config_json TEXT NOT NULL,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS models (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  model_key TEXT NOT NULL,
  model_name TEXT NOT NULL,
  region TEXT NOT NULL,
  hardware TEXT NOT NULL,
  bu TEXT NOT NULL,
  status TEXT NOT NULL,
  iteration INTEGER NOT NULL DEFAULT 1,
  data_json TEXT NOT NULL,
  external_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(run_id, model_key)
);
CREATE TABLE IF NOT EXISTS nodes (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 0,
  output_json TEXT,
  error TEXT,
  approval_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(run_id, node_id, scope_key)
);
CREATE TABLE IF NOT EXISTS attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  iteration INTEGER NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  exit_code INTEGER,
  command_json TEXT,
  input_hash TEXT,
  output_hash TEXT,
  idempotency_key TEXT,
  log_path TEXT,
  external_ids_json TEXT
);
CREATE INDEX IF NOT EXISTS attempts_node ON attempts(run_id, node_id, scope_key, id);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  kind TEXT NOT NULL,
  node_id TEXT,
  scope_key TEXT,
  message TEXT NOT NULL,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS events_run ON events(run_id, seq);
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  request_json TEXT NOT NULL,
  status TEXT NOT NULL,
  actor TEXT,
  evidence TEXT,
  decision_digest TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX IF NOT EXISTS approvals_run ON approvals(run_id, status);
CREATE TABLE IF NOT EXISTS artifacts (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  attempt_id INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS artifacts_run ON artifacts(run_id, created_at);
"""

SENSITIVE_KEY = re.compile(
    r"(?i)(authorization|cookie|secret|token|password|passwd|access[_-]?key|"
    r"private[_-]?key|headers?|credential|jwt)"
)
SENSITIVE_TEXT = re.compile(
    r"(?i)(app_secret|access_token|refresh_token|tenant_access_token|"
    r"authorization\s*[:=]\s*bearer\s+)[^\s,}\"]+"
)


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def new_id(prefix: str = "") -> str:
    return prefix + uuid.uuid4().hex


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def digest(value: Any) -> str:
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def redact(value: Any) -> Any:
    if isinstance(value, dict):
        out = {}
        for key, item in value.items():
            if SENSITIVE_KEY.search(str(key)):
                out[key] = "<redacted>"
            else:
                out[key] = redact(item)
        return out
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        return SENSITIVE_TEXT.sub(lambda m: m.group(1) + "<redacted>", value)
    return value


class Store:
    def __init__(self, path: Path):
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.db = sqlite3.connect(self.path, check_same_thread=False, timeout=30)
        self.db.row_factory = sqlite3.Row
        with self.lock:
            self.db.executescript(SCHEMA)
            self.db.commit()

    def close(self) -> None:
        with self.lock:
            self.db.close()

    def _row(self, row: sqlite3.Row | None) -> dict[str, Any] | None:
        if row is None:
            return None
        item = dict(row)
        for key in ("config_json", "data_json", "external_json", "output_json",
                    "command_json", "external_ids_json", "request_json",
                    "data_json"):
            if key in item and item[key] is not None:
                target = key[:-5] if key.endswith("_json") else key
                try:
                    item[target] = json.loads(item.pop(key))
                except (TypeError, json.JSONDecodeError):
                    item[target] = item.pop(key)
        return item

    def create_run(self, run_id: str, scenario: str, graph: dict[str, Any],
                   graph_hash: str, config: dict[str, Any]) -> None:
        ts = now()
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO runs VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (run_id, scenario, config.get("mode", "mock"), "queued",
                 graph["id"], graph["version"], graph_hash, canonical(redact(config)),
                 None, ts, ts),
            )
            batch_nodes = [n for n in graph["nodes"] if n.get("scope", "model") == "batch"]
            for node in batch_nodes:
                self.db.execute(
                    "INSERT INTO nodes(run_id,node_id,scope_key,status,attempt,updated_at) "
                    "VALUES (?,?, 'batch', ?, 0, ?)",
                    (run_id, node["id"], "pending" if node["id"] == "scope_gate" else "waiting", ts),
                )
            self.event(run_id, "run_created",
                       f"{'real Plan' if config.get('mode') == 'real_plan' else 'mock'} run {scenario} created",
                       data={"graph_version": graph["version"], "graph_hash": graph_hash})

    def event(self, run_id: str, kind: str, message: str, node_id: str | None = None,
              scope_key: str | None = None, data: Any = None) -> int:
        with self.lock, self.db:
            cur = self.db.execute(
                "INSERT INTO events(run_id,ts,kind,node_id,scope_key,message,data_json) "
                "VALUES (?,?,?,?,?,?,?)",
                (run_id, now(), kind, node_id, scope_key, message,
                 canonical(redact(data)) if data is not None else None),
            )
            self.db.execute("UPDATE runs SET updated_at=? WHERE id=?", (now(), run_id))
            return int(cur.lastrowid)

    def list_runs(self) -> list[dict[str, Any]]:
        with self.lock:
            rows = self.db.execute("SELECT * FROM runs ORDER BY created_at DESC LIMIT 100").fetchall()
            runs = [self._row(r) for r in rows]
            for run in runs:
                counts = self.db.execute(
                    "SELECT status, COUNT(*) AS n FROM models WHERE run_id=? GROUP BY status",
                    (run["id"],),
                ).fetchall()
                run["model_status_counts"] = {r["status"]: r["n"] for r in counts}
                run["model_count"] = self.db.execute(
                    "SELECT COUNT(*) n FROM models WHERE run_id=?", (run["id"],)
                ).fetchone()["n"]
            return runs

    def get_run(self, run_id: str) -> dict[str, Any] | None:
        with self.lock:
            return self._row(self.db.execute("SELECT * FROM runs WHERE id=?", (run_id,)).fetchone())

    def set_run_status(self, run_id: str, status: str, error: str | None = None) -> None:
        with self.lock, self.db:
            if error is None:
                self.db.execute("UPDATE runs SET status=?,updated_at=? WHERE id=?", (status, now(), run_id))
            else:
                self.db.execute("UPDATE runs SET status=?,error=?,updated_at=? WHERE id=?",
                                (status, error, now(), run_id))

    def add_model(self, run_id: str, model_key: str, model: dict[str, Any]) -> None:
        ts = now()
        with self.lock, self.db:
            self.db.execute(
                "INSERT OR IGNORE INTO models(run_id,model_key,model_name,region,hardware,bu,"
                "status,iteration,data_json,external_json,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (run_id, model_key, model["model_name"], model["region"], model["hardware"],
                 model["bu"], "pending", 1, canonical({"discovered": model}), "{}", ts),
            )

    def list_models(self, run_id: str) -> list[dict[str, Any]]:
        with self.lock:
            return [self._row(r) for r in self.db.execute(
                "SELECT * FROM models WHERE run_id=? ORDER BY model_key", (run_id,)
            ).fetchall()]

    def get_model(self, run_id: str, model_key: str) -> dict[str, Any] | None:
        with self.lock:
            return self._row(self.db.execute(
                "SELECT * FROM models WHERE run_id=? AND model_key=?", (run_id, model_key)
            ).fetchone())

    def update_model(self, run_id: str, model_key: str, **fields: Any) -> None:
        allowed = {"status", "iteration", "data_json", "external_json"}
        if not fields:
            return
        with self.lock, self.db:
            sets, values = [], []
            for key, value in fields.items():
                if key not in allowed:
                    raise ValueError(f"bad model field {key}")
                sets.append(f"{key}=?")
                values.append(canonical(value) if key.endswith("_json") else value)
            sets.append("updated_at=?")
            values.extend([now(), run_id, model_key])
            self.db.execute(f"UPDATE models SET {','.join(sets)} WHERE run_id=? AND model_key=?", values)

    def save_output(self, run_id: str, scope_key: str, node_id: str, output: dict[str, Any],
                    external: dict[str, Any] | None = None) -> None:
        if scope_key == "batch":
            return
        with self.lock:
            model = self.get_model(run_id, scope_key)
            if model is None:
                return
            data = model["data"]
            data.setdefault("outputs", {})[node_id] = redact(output)
            ext = model["external"]
            if external:
                ext.update(redact(external))
            self.update_model(run_id, scope_key, data_json=data, external_json=ext)

    def ensure_model_nodes(self, run_id: str, model_key: str, nodes: list[dict[str, Any]]) -> None:
        ts = now()
        with self.lock, self.db:
            for node in nodes:
                self.db.execute(
                    "INSERT OR IGNORE INTO nodes(run_id,node_id,scope_key,status,attempt,updated_at) "
                    "VALUES (?,?,?,?,0,?)",
                    (run_id, node["id"], model_key, "pending" if node["id"] == "repo_lookup" else "waiting", ts),
                )

    def list_nodes(self, run_id: str, scope_key: str | None = None) -> list[dict[str, Any]]:
        query = "SELECT * FROM nodes WHERE run_id=?"
        args: list[Any] = [run_id]
        if scope_key is not None:
            query += " AND scope_key=?"
            args.append(scope_key)
        query += " ORDER BY node_id,scope_key"
        with self.lock:
            return [self._row(r) for r in self.db.execute(query, args).fetchall()]

    def get_node(self, run_id: str, node_id: str, scope_key: str) -> dict[str, Any] | None:
        with self.lock:
            return self._row(self.db.execute(
                "SELECT * FROM nodes WHERE run_id=? AND node_id=? AND scope_key=?",
                (run_id, node_id, scope_key),
            ).fetchone())

    def update_node(self, run_id: str, node_id: str, scope_key: str, **fields: Any) -> None:
        allowed = {"status", "attempt", "output_json", "error", "approval_id"}
        with self.lock, self.db:
            sets, values = [], []
            for key, value in fields.items():
                if key not in allowed:
                    raise ValueError(f"bad node field {key}")
                sets.append(f"{key}=?")
                if key == "output_json":
                    value = canonical(redact(value)) if value is not None else None
                values.append(value)
            sets.append("updated_at=?")
            values.extend([now(), run_id, node_id, scope_key])
            self.db.execute(
                f"UPDATE nodes SET {','.join(sets)} WHERE run_id=? AND node_id=? AND scope_key=?",
                values,
            )

    def start_attempt(self, run_id: str, node_id: str, scope_key: str, attempt: int,
                      iteration: int, command: Any, input_hash: str,
                      idempotency_key: str | None) -> int:
        with self.lock, self.db:
            cur = self.db.execute(
                "INSERT INTO attempts(run_id,node_id,scope_key,attempt,iteration,status,started_at,"
                "command_json,input_hash,idempotency_key) VALUES (?,?,?,?,?,?,?,?,?,?)",
                (run_id, node_id, scope_key, attempt, iteration, "running", now(),
                 canonical(redact(command)) if command is not None else None,
                 input_hash, idempotency_key),
            )
            return int(cur.lastrowid)

    def finish_attempt(self, attempt_id: int, status: str, exit_code: int | None = None,
                       output: Any = None, log_path: str | None = None,
                       external_ids: dict[str, Any] | None = None) -> None:
        with self.lock, self.db:
            self.db.execute(
                "UPDATE attempts SET status=?,finished_at=?,exit_code=?,output_hash=?,"
                "log_path=?,external_ids_json=? WHERE id=?",
                (status, now(), exit_code, digest(output) if output is not None else None,
                 log_path, canonical(redact(external_ids)) if external_ids else None, attempt_id),
            )

    def list_attempts(self, run_id: str, node_id: str, scope_key: str) -> list[dict[str, Any]]:
        with self.lock:
            return [self._row(r) for r in self.db.execute(
                "SELECT * FROM attempts WHERE run_id=? AND node_id=? AND scope_key=? ORDER BY id DESC",
                (run_id, node_id, scope_key),
            ).fetchall()]

    def get_attempt(self, attempt_id: int) -> dict[str, Any] | None:
        with self.lock:
            return self._row(self.db.execute("SELECT * FROM attempts WHERE id=?", (attempt_id,)).fetchone())

    def add_approval(self, run_id: str, node_id: str, scope_key: str,
                     request: dict[str, Any]) -> dict[str, Any]:
        approval_id = new_id("apr_")
        request = redact(request)
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (approval_id, run_id, node_id, scope_key, digest(request), canonical(request),
                 "pending", None, None, None, now(), None),
            )
        return self.get_approval(approval_id)

    def get_approval(self, approval_id: str) -> dict[str, Any] | None:
        with self.lock:
            return self._row(self.db.execute(
                "SELECT * FROM approvals WHERE id=?", (approval_id,)
            ).fetchone())

    def latest_approval(self, run_id: str, node_id: str, scope_key: str) -> dict[str, Any] | None:
        with self.lock:
            row = self.db.execute(
                "SELECT * FROM approvals WHERE run_id=? AND node_id=? AND scope_key=? "
                "ORDER BY created_at DESC LIMIT 1",
                (run_id, node_id, scope_key),
            ).fetchone()
            return self._row(row)

    def decide_approval(self, approval_id: str, status: str, actor: str,
                        evidence: str) -> dict[str, Any]:
        with self.lock, self.db:
            approval = self.get_approval(approval_id)
            if not approval:
                raise KeyError("approval not found")
            if approval["status"] != "pending":
                raise ValueError("approval already decided")
            decision_digest = digest({"id": approval_id, "status": status, "actor": actor,
                                      "evidence": evidence, "request_hash": approval["request_hash"]})
            self.db.execute(
                "UPDATE approvals SET status=?,actor=?,evidence=?,decision_digest=?,decided_at=? "
                "WHERE id=?",
                (status, actor, evidence, decision_digest, now(), approval_id),
            )
            node_status = "pending" if status == "approved" else "blocked"
            self.db.execute(
                "UPDATE nodes SET status=?,approval_id=?,updated_at=? "
                "WHERE run_id=? AND node_id=? AND scope_key=?",
                (node_status, approval_id, now(), approval["run_id"], approval["node_id"],
                 approval["scope_key"]),
            )
            self.event(approval["run_id"], "approval_decided",
                       f"{approval['node_id']}: {status}", approval["node_id"],
                       approval["scope_key"], {"approval_id": approval_id, "actor": actor,
                                               "decision_digest": decision_digest})
            return self.get_approval(approval_id)

    def reset_nodes_from_layer(self, run_id: str, scope_key: str, graph: dict[str, Any],
                                start_layer: int) -> list[str]:
        ids = [n["id"] for n in graph["nodes"]
               if n.get("scope", "model") == "model" and int(n["layer"]) >= start_layer]
        if not ids:
            return []
        ts = now()
        with self.lock, self.db:
            for node_id in ids:
                self.db.execute(
                    "UPDATE nodes SET status='waiting',output_json=NULL,error=NULL,"
                    "approval_id=NULL,updated_at=? WHERE run_id=? AND node_id=? AND scope_key=?",
                    (ts, run_id, node_id, scope_key),
                )
        return ids

    def set_node_pending(self, run_id: str, node_id: str, scope_key: str) -> None:
        self.update_node(run_id, node_id, scope_key, status="pending", error=None, approval_id=None)

    def list_approvals(self, run_id: str, status: str | None = None) -> list[dict[str, Any]]:
        query = "SELECT * FROM approvals WHERE run_id=?"
        args: list[Any] = [run_id]
        if status:
            query += " AND status=?"
            args.append(status)
        query += " ORDER BY created_at DESC"
        with self.lock:
            return [self._row(r) for r in self.db.execute(query, args).fetchall()]

    def events_after(self, run_id: str, seq: int, limit: int = 500) -> list[dict[str, Any]]:
        with self.lock:
            rows = self.db.execute(
                "SELECT * FROM events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?",
                (run_id, seq, limit),
            ).fetchall()
            return [self._row(r) for r in rows]

    def add_artifact(self, run_id: str, node_id: str, scope_key: str, attempt_id: int | None,
                     name: str, kind: str, path: Path, content: bytes) -> dict[str, Any]:
        artifact_id = new_id("art_")
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(path.suffix + ".tmp")
        tmp.write_bytes(content)
        os.replace(tmp, path)
        sha = hashlib.sha256(content).hexdigest()
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                (artifact_id, run_id, node_id, scope_key, attempt_id, name, kind, str(path),
                 sha, len(content), now()),
            )
        return {"id": artifact_id, "name": name, "kind": kind, "sha256": sha, "size": len(content)}

    def list_artifacts(self, run_id: str, node_id: str | None = None,
                       scope_key: str | None = None) -> list[dict[str, Any]]:
        query = "SELECT id,run_id,node_id,scope_key,attempt_id,name,kind,sha256,size,created_at " \
                "FROM artifacts WHERE run_id=?"
        args: list[Any] = [run_id]
        if node_id:
            query += " AND node_id=?"
            args.append(node_id)
        if scope_key:
            query += " AND scope_key=?"
            args.append(scope_key)
        query += " ORDER BY created_at DESC LIMIT 200"
        with self.lock:
            return [dict(r) for r in self.db.execute(query, args).fetchall()]

    def artifact(self, artifact_id: str) -> dict[str, Any] | None:
        with self.lock:
            row = self.db.execute("SELECT * FROM artifacts WHERE id=?", (artifact_id,)).fetchone()
            return dict(row) if row else None

    def stop_run(self, run_id: str, reason: str, *, remote_canceled: bool = False) -> None:
        """Stop local scheduling without implying cancellation of a remote Plan."""
        with self.lock, self.db:
            run = self.get_run(run_id)
            if not run:
                raise KeyError("run not found")
            ts = now()
            self.db.execute(
                "UPDATE nodes SET status='blocked',error=?,updated_at=? "
                "WHERE run_id=? AND status IN ('running','queued','pending')",
                (reason, ts, run_id),
            )
            self.db.execute(
                "UPDATE runs SET status='blocked',error=?,updated_at=? WHERE id=?",
                (reason, ts, run_id),
            )
            self.event(run_id, "run_stopped", reason, data={
                "remote_canceled": remote_canceled,
                "scope": "local_scheduler_only" if not remote_canceled else "local_and_remote",
            })
            self.db.commit()

    def recover_interrupted(self) -> None:
        """Never silently replay an external write after a process crash.

        A batch Plan poll is read-only and has an already-submitted Plan ID, so
        it can be scheduled again. Every other interrupted node, including
        plan_submit, remains blocked for explicit recovery inspection. Nodes
        belonging to a stopped/canceled run are never resurrected.
        """
        with self.lock, self.db:
            rows = self.db.execute(
                "SELECT n.run_id,n.node_id,n.scope_key,r.mode,r.status AS run_status "
                "FROM nodes n JOIN runs r ON r.id=n.run_id "
                "WHERE n.status IN ('running','queued')"
            ).fetchall()
            blocked_runs = set()
            resumed_runs = set()
            ts = now()
            for row in rows:
                run_id, node_id, scope = row["run_id"], row["node_id"], row["scope_key"]
                resumable_poll = (
                    row["run_status"] in ("running", "queued") and
                    row["mode"] == "real_plan" and node_id == "plan_poll" and scope == "batch" and
                    self.db.execute(
                        "SELECT 1 FROM nodes WHERE run_id=? AND node_id='plan_submit' "
                        "AND scope_key='batch' AND status='success' LIMIT 1", (run_id,)
                    ).fetchone() is not None
                )
                self.db.execute(
                    "UPDATE attempts SET status='interrupted',finished_at=? "
                    "WHERE run_id=? AND node_id=? AND scope_key=? AND status='running'",
                    (ts, run_id, node_id, scope),
                )
                if resumable_poll:
                    self.db.execute(
                        "UPDATE nodes SET status='pending',error=NULL "
                        "WHERE run_id=? AND node_id=? AND scope_key=?",
                        (run_id, node_id, scope),
                    )
                    resumed_runs.add(run_id)
                    self.event(run_id, "read_only_poll_recovered",
                               "plan_poll will resume against the submitted Plan; plan_submit will not replay",
                               node_id, scope)
                    continue
                blocked_runs.add(run_id)
                self.db.execute(
                    "UPDATE nodes SET status='blocked',error=? WHERE run_id=? AND node_id=? AND scope_key=?",
                    ("process restarted while node was running; inspect attempt and use explicit recover",
                     run_id, node_id, scope),
                )
                self.event(run_id, "recovery_required",
                           f"{node_id} requires recovery inspection", node_id,
                           scope)
            for run_id in blocked_runs:
                self.db.execute("UPDATE runs SET status='blocked',updated_at=? WHERE id=?", (ts, run_id))
            for run_id in resumed_runs - blocked_runs:
                self.db.execute(
                    "UPDATE runs SET status='running',updated_at=? WHERE id=? "
                    "AND status IN ('running','queued')", (ts, run_id))
            self.db.commit()
