"""Command line entry point for local smoke/mock runs and the observation UI."""
from __future__ import annotations

import argparse
import json
import sys
import time
from pathlib import Path

from .api import serve
from .engine import Engine, validate_graph
from .store import Store

ROOT = Path(__file__).resolve().parents[2]


def load_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def build_engine(args) -> tuple[Store, Engine, dict]:
    graph = load_json(Path(args.graph))
    config = load_json(Path(args.config))
    store = Store(Path(args.data) / "flow.sqlite3")
    engine = Engine(store, graph, Path(args.data), config)
    return store, engine, config


def print_run(store: Store, run_id: str) -> None:
    run = store.get_run(run_id)
    models = store.list_models(run_id)
    nodes = store.list_nodes(run_id)
    print(json.dumps({
        "run": run,
        "models": [{k: m[k] for k in ("model_key", "status", "iteration", "external")}
                   for m in models],
        "nodes": [{"node": n["node_id"], "scope": n["scope_key"], "status": n["status"],
                   "attempt": n["attempt"], "error": n["error"]}
                  for n in nodes if n["status"] not in ("waiting", "skipped")],
    }, ensure_ascii=False, indent=2))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="flow", description="Local Torch inference migration graph")
    parser.add_argument("--graph", default=str(ROOT / "flow.json"))
    parser.add_argument("--config", default=str(ROOT / "config" / "example.json"))
    parser.add_argument("--data", default=str(ROOT / "var"))
    sub = parser.add_subparsers(dest="command", required=True)

    sub.add_parser("validate", help="validate graph and print node/edge counts")

    run_p = sub.add_parser("run", help="create a mock or reviewed real-Plan run")
    run_p.add_argument("--scenario", default="success",
                       help="success/flaky/human/fatal/mixed for mock; lts19 for real Plan")
    run_p.add_argument("--wait", action="store_true")
    run_p.add_argument("--timeout", type=float, default=60)
    run_p.add_argument("--show", action="store_true")

    list_p = sub.add_parser("list", help="list recent runs")
    list_p.add_argument("--json", action="store_true")

    show_p = sub.add_parser("show", help="show one run")
    show_p.add_argument("run_id")

    approve_p = sub.add_parser("approve", help="approve/reject a pending local gate")
    approve_p.add_argument("run_id")
    approve_p.add_argument("approval_id")
    approve_p.add_argument("--reject", action="store_true")
    approve_p.add_argument("--actor", default="local-reviewer")
    approve_p.add_argument("--evidence", default="reviewed through CLI")

    serve_p = sub.add_parser("serve", help="start loopback observation UI")
    serve_p.add_argument("--host", default="127.0.0.1")
    serve_p.add_argument("--port", type=int, default=8765)
    serve_p.add_argument("--allow-host", action="append", default=[],
                         help="additional exact HTTP Host name allowed through a reverse tunnel; repeatable")

    args = parser.parse_args(argv)

    if args.command == "validate":
        graph = load_json(Path(args.graph))
        validate_graph(graph)
        model_nodes = sum(n.get("scope") == "model" for n in graph["nodes"])
        print(f"valid: {len(graph['nodes'])} nodes ({model_nodes} model-scoped), "
              f"{len(graph['edges'])} edges, concurrency={graph['concurrency']}")
        return 0

    store, engine, _ = build_engine(args)
    try:
        if args.command == "serve":
            engine.start()
            try:
                serve(store, engine, args.host, args.port, ROOT / "web",
                      ROOT / "docs" / "skill-contracts.json",
                      {"127.0.0.1", "localhost", "::1", *args.allow_host})
            except KeyboardInterrupt:
                pass
            finally:
                engine.close()
            return 0

        if args.command == "list":
            runs = store.list_runs()
            if args.json:
                print(json.dumps(runs, ensure_ascii=False, indent=2))
            else:
                for run in runs:
                    print(f"{run['id']}  {run['status']:18} {run['scenario']:8} "
                          f"models={run['model_count']}  {run['created_at']}")
            return 0

        if args.command == "show":
            print_run(store, args.run_id)
            return 0

        if args.command == "approve":
            result = engine.decide(args.run_id, args.approval_id,
                                   "reject" if args.reject else "approve",
                                   args.actor, args.evidence)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return 0

        if args.command == "run":
            run_id = engine.create_run(args.scenario)
            print(run_id)
            if args.wait:
                engine.start()
                try:
                    run = engine.wait_for_terminal(run_id, args.timeout)
                    if args.show or run["status"] not in ("succeeded",):
                        print_run(store, run_id)
                    print(f"status={run['status']}")
                    return 0 if run["status"] == "succeeded" else 3
                finally:
                    engine.close()
            else:
                print("run created; start `flow serve` to schedule it", file=sys.stderr)
                return 0
        return 2
    finally:
        if args.command != "serve":
            store.close()


if __name__ == "__main__":
    raise SystemExit(main())
