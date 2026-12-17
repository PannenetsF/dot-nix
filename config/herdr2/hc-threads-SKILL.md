---
name: hc-threads
description: Native Herdr 2 (herdr-core / hc) project, worktree, and child-thread orchestration. Use when running inside Herdr 2 ($HC_TERMINAL_ID is set) and the user explicitly asks to spawn threads, delegate worktree tasks, or manage child agents across local and remote hc machines.
---

# hc-threads (Herdr 2 Native Project & Thread Workflow)

Use this workflow when you are running inside **Herdr 2** (`$HC_TERMINAL_ID` is set) and the user asks to spawn worker threads, isolate tasks in git worktrees, or coordinate child agents.

> Delegation is always opt-in: work directly in the current session by default; spawn threads only when the user asks to delegate or parallelize.

## How it maps to Herdr 2 & Ovis

- **Parent / child tree**: `hc-thread spawn` inherits `$HC_TERMINAL_ID` as `--parent` by default, so workers appear nested directly under your session in both `herdr-app` and Ovis sidebars, and blocked/finished states bubble up automatically.
- **Project & Role labels**: stamps `hp_project=<slug>` and `hp_role=thread` (plus `hp_branch=<branch>` for worktrees), keeping Project grouping consistent in `herdr-app` (`my-sheet-side`) and Ovis (`herdr-core` adapter).
- **Worktrees**: created under `~/.herdr/worktrees/<repo>/<branch>`, matching `herdr-app`'s built-in `worktree` dialog.

## Commands (`~/.local/bin/hc-thread`)

### 1. Spawn a thread in an isolated git worktree
```bash
hc-thread spawn \
  --project my-project \
  --repo ~/workspace/my-repo \
  --branch fix-regression \
  --agent claude \
  --name fix-regression \
  --prompt "Investigate and fix the regression; run unit tests and summarize findings."
```
- `--agent`: `claude` (default), `codex`, `agy` (Antigravity), `traex`, or `shell`.
- Extra agent flags go after `--`, e.g. `-- --effort max`.
- `--outlive-parent`: keep the worker alive even if the parent exits.
- `--on <machine>`: run on a peer machine configured in `hc machine ls` (pass `--cwd` explicitly for remote machines).

### 2. Wait for child threads (never busy-poll with `sleep`)
```bash
hc-thread wait            # wakes on next child done / blocked / error / message to you
hc-thread wait --all      # waits until all children finish
hc-thread wait t12        # waits on one specific thread
```

### 3. Inspect, follow up, and clean up
```bash
hc-thread ls                              # list active threads
hc-thread read t12 --lines 60             # read thread screen/history
hc-thread send t12 "Add a regression test too."
hc-thread close t12 --remove-worktree     # kill thread & remove its ~/.herdr/worktrees/ checkout
```

### 4. Promote a background worker to a visible tab in Herdr 2 GUI
From Mac (or inside `herdr-app`):
```bash
herdr-app do terminal.keep --terminal <addr>
```
Or click the nested helper row in the `herdr-app` sidebar to Peek (`terminal.peek`) and optionally Keep as Tab.
