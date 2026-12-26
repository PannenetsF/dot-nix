# Inference Flow

把《[Torch迁移] 推理自动迁移测试流程》落实为可持久化、可观测、带审批和修复循环的显式计算图。

> **当前版本：本地 mock/moco + 窄路径真实 Plan adapter。**
> 默认配置仍是 mock，不连接远端。只有显式使用 `plan.json` 与 `config/lts19.json` 才启用集合 139 的真实只读预检、双重审批和单次 Plan 提交；不会自动改 Case、发版、推代码或重跑失败 Case。

## 快速启动

要求 Python 3.11+（仅标准库）；前端是零构建的原生 HTML/CSS/JS。

```bash
cd /root/.config/nix-hm/inference-flow

# 校验图：41 nodes / 43 edges / global concurrency 5
./flow validate

# 运行全部单元测试
PYTHONPATH=src python3 -B -m unittest discover -s tests -p 'test_*.py' -v

# 完整成功剧本；无需人工 gate
./flow run --scenario success --wait --show

# 可重复的隔离 HTTP/UI 冒烟：静态资源、安全头、重试、日志、审批恢复
python3 -I tests/http_smoke.py

# 启动本地观测台
./flow serve --host 127.0.0.1 --port 8765
```

打开 <http://127.0.0.1:8765>。

`flow run` 不带 `--wait` 时只创建 queued run；需要由 `flow serve` 内的 scheduler 执行，或使用 `--wait` 启动一次性 scheduler。

默认数据目录是项目内 `var/flow.sqlite3`。可用全局参数隔离冒烟数据：

```bash
./flow --data /tmp/inference-flow-smoke run --scenario flaky --wait --show
./flow --data /tmp/inference-flow-smoke list
```

## Mock 剧本

| scenario | 行为 | 人工操作 |
|---|---|---|
| `success` | 3 个模型全部通过；beta 走缺失入库，alpha/gamma 跳过 | 无；scope/case/preview gate 在 mock 中自动生成 simulated approval |
| `flaky` | alpha 第 1 轮 Plan 失败，分类为 transient，从 `plan_submit` 开启第 2 轮 | 无；保留两个 Plan ID 和全部 attempt |
| `human` | beta 第 1 轮为代码失败，生成修复候选后停在 `fix_gate` | 在 UI/CLI 批准或拒绝；批准后从 `migration_tests` 完整重跑第 2 轮 |
| `fatal` | gamma 被分类为需要人工介入，停在 `human_intervention` | 明确批准“人工阻塞已解除”后继续；拒绝则 run 失败 |
| `mixed` | alpha 偶发失败，beta 代码修复 | 处理 beta 的 fix gate |

UI 中的“批准并继续”只改变本地 SQLite 审批状态，**不会批准任何真实远端请求**。真实 integration 需要分别绑定 request/scope digest 和 resolved preview digest，不能复用 mock approval。

CLI 审批：

```bash
./flow list
./flow show RUN_ID
./flow approve RUN_ID APPROVAL_ID --evidence "reviewed diff and test evidence"
./flow approve RUN_ID APPROVAL_ID --reject
```

## 新真实测试：先选目标与模型

真实模式侧栏只提交受控的 `acceptance_goal`、`selection` 和 `test_template`，不能自由覆盖镜像、SCM、ENV、阈值或 Agent 配置：

- **MFU 大盘**：实时查询 CN `4408398` 最新可见分区，选择 L20 / MLU580X6 与 Top 1–50，或两种卡型各取 Top N；按 Importance 降序、model/PSM 决胜，同一 model+PSM+GPU 的 run-step 行先聚合。每个候选保留自己的 query hardware，避免同名 L20/MLU child 混淆。查询失败会明确报“发现源不可用”，不回退到静态榜单。
- **在线模型**：输入完整精确模型名，可选卡型。必须在集合 139 中唯一解析到一个 enabled CN child model configuration，并通过 `/serving/discover-case-config` 的在线 ready/eligible、model_id、source type 和精确 snapshot/pilot service 回读。
- **目标 `snapshot`**：精确覆盖下每个模型恰好一个 Job，test/baseline Snapshot 均为 `succeeded`。后续 Pilot/Job failed/stopped 不覆盖已成立的 Snapshot 结论。
- **目标 `pilot`**：在 Snapshot 条件之外，每个模型的 #45 `Pilot Diff 结果` 必须明确为 `success`；missing/pending/failed/error 均不通过。#45 success 不是数值阈值、延迟或 Perf 通过，原始 reason 仍保留并分别展示 `numeric_comparison_status=not_evaluated`、`perf_status=not_evaluated`。

- **LTS 测试模板**：Snapshot/Pilot 必须分别显式选择当前审核允许的 `1.9.x-pt210-daily`（默认）或 `1.9.x-pt27-daily`，并作为 `test_template` 放在 `create-task-new` 请求顶层。preflight 对本次实际硬件逐服务只读查询产品中心，要求精确版本 `enabled`、组件 ID 和内容 SHA-256 完整、CN L/MLU runtime 唯一、基础镜像与 pt 版本一致、SCM 均带版本，并核实 `TORCH_CACHING_PRECOMPILE=1`；模板或 Case 中任何非 1/0 值、删除该 ENV 的操作都 fail closed，绝不把 `=0` 当作修复或重跑手段。Moirai 的合并顺序是 Case template 覆盖 task template，因此所选 child 若自带不同版本也会拒绝，而不会静默形成混合模板。组件证据、实际生效版本、SCM pins、镜像和配置 digest 进入 scope/preview/审批与提交前 readback。

新 run 在 preflight 前把 goal/selection/test_template 冻结进 SQLite config，并写入 scope digest、resolved preview、第一次 scope approval 和第二次 preview approval 的 request hash。MFU 候选在两次审批之间不重新排名；提交前用冻结候选重新解析，Case/断言/在线身份/模板内容变化会 fail closed。模板校验时间是观测字段，不参与 scope digest；组件内容、pins 和配置 digest 参与。新选择只发送 `case_collections + case_ids` 精确 child 过滤，绝不直接把多模型 BU parent 当作单个在线模型提交，也不会自动创建或修改共享 Case、集合成员和模型元数据。

历史 run 的 `acceptance_mode=snapshot_only` 继续按原语义提前结束本地等待；旧 `full_plan` 仍表示唯一 Job 全部 successful。远端 Plan 不会因本地目标完成而被取消。

### 重试台账

每个 model configuration、每个代码代次独立计数：首个 distinct Plan Job 是初始 attempt，之后最多 3 个 distinct retry Job；重复轮询同一 Job 不重复计数，latest 按 `(plan_id, job_id)` 而不是分页顺序确定。只有 3 次普通 retry 已用完、最新 Job 明确 failed，并且实际更新并回读 `torch_model_migration` MR 后，才能为指定模型记录新代次；必须绑定 MR IID/URL、完整 40 位 commit、带时区的验证时间和诊断/证据引用，并只把该模型计数归零，其他模型及历史记录不变。

`src/inference_flow/retry.py` 提供持久化到 plan state 的台账与审计事件；报告和模型行展示 `retries_used/3`、代码代次及是否需要 TMM 修复重置。**尚未核实 Serving 单 Job/Case rerun 写接口，因此不会臆造 endpoint 或自动重提 Plan**；在接入经核实的重试执行器前，台账不等于已经发起远端重试。

## 观测能力

- **计算图**：按 phase 分列，支持全部模型聚合或单模型状态、缩放、节点点击。
- **节点 inspector**：当前状态、effect、contract、输入/输出摘要、approval hash、artifact 和 attempt journal。
- **模型 / Plan**：每个 Plan Job 独立一行，显示模型名、重试计数/代码代次、Forge commit、`case_info_id` / `model_case_id`、Plan/Job ID、当前断言、#45 状态、失败/等待原因，以及 test/baseline Snapshot 的 `not_created` / running / succeeded / failed 状态、阶段和精确 service ID。Plan 未全部结束时也会显示已失败的 Job；Snapshot Dump / Pilot Diff 失败会立即排队独立 Agent 证据分析，不必等待其余 Job 终态。权重下载等前置失败只保留简短结论，不显示为已启动深度 Agent。Snapshot 目标要求精确覆盖、每模型恰好一个 Job 且双侧 projection `succeeded`；提前完成本地观测时明确显示 Pilot/数值/Perf 未验收、远端未终态且未取消。
- **Agent 诊断**：逐 Job 显示 queued/running/completed/failed/interrupted、简短结论、根因验证标记和证据 JSON。多个失败分别保留；权重下载、TOS、部署、镜像/构建等前置失败只形成简短结论。Agent 输出必须带 evidence refs，否则“已验证根因”会被降级。
- **事件流**：持久化的调度、gate、轮次推进和错误事件。
- **Skill / API 契约**：13 类来源、69 个命令/API 入口、写操作标记和实时缺口。
- **日志 / 产物**：每次 attempt 的脱敏日志、输入/输出 hash、幂等键和 artifact SHA-256。

状态同时使用 icon + 文字，不只依赖颜色；支持明暗主题。

## 图语义

`flow.json` 是版本化事实来源：

- 4 个 batch-scoped 节点，37 个 model-scoped 节点；MFU TopN 后动态物化模型工作流。
- 条件边用于 repo 已存在、Lego 发版、测试通过/失败、transient/code/human/deep-diagnosis 等分支。
- 重试不画成隐式死循环，而由显式 `reset_cycles` 开启新 iteration：
  - `advance_transient`：从 layer 27（`plan_submit`）重提，保留原 Plan/Job。
  - `advance_fix`：从 layer 9（`migration_tests`）完整重跑，强制重新经过 repo/Forge/Case/preview gate。
- 全局最多 5 个节点执行；模型之间并发，模型内部按 DAG 依赖调度。
- `max_transient_retries=1`、`max_fix_rounds=2`；超过上限转人工，不会无限重试。
- 进程重启后，遗留 running/queued 外部执行节点进入 `blocked / requires explicit recover`，不会自动重放。唯一的例外是已成功提交 `plan_submit` 且 run 仍为 running/queued 的 batch `plan_poll`：它是只读轮询，会保留最近一次 progress output 并重新调度，不会重提 Plan。已 stopped/blocked 的 run 不会借只读轮询复活；停止本地 scheduler 不会自动取消远端 Plan。

## 数据与安全

SQLite 表：`runs`、`models`、`nodes`、`attempts`、`events`、`approvals`、`artifacts`。WAL 模式；JSON 字段保存上下文，attempt/event 只追加，节点保存当前状态和 attempt 计数。

安全边界：

- HTTP 服务默认只接受 loopback Host；经 `--allow-host` 显式加入的 tunnel Host 也按白名单精确校验。POST 要求 `X-Inference-Flow: local-review`，并校验 Origin、JSON object 和 1 MB 请求体上限。
- 静态页 CSP 禁止内联脚本、外部脚本和外部资源；POST 不记录 body 或 headers。
- authorization/cookie/secret/token/password/access key/private key/headers/JWT 等字段整体脱敏。
- 真实 Moirai headers 文件只能按私有路径传入，不复制进仓库、run config、日志或报告。
- 禁止把 `TORCH_CACHING_PRECOMPILE=0` 作为修复、绕过、重跑环境、对照实验或验证方案；只能核实 `=1`。
- 深度排查只在真正进入 Snapshot Dump / Pilot Diff 等执行阶段失败后创建；权重下载、TOS、部署、镜像和构建等前置问题不进入深度 Agent 循环。
- 真实诊断 Agent 通过 `claude -p --bare --restricted --tools Read,Grep,Glob` 分析适配器预先收集的本地证据，没有 Bash 或写工具；远端只读查询仍由确定性适配器执行。Agent 不能自行重试 Case、修改共享配置或宣称已执行修复。
- Pilot 样本查询把**基础 PSM**（去掉 `_age2...` / `_are3...` package 后缀）与**完整 service ID** 分开：前者仅用于 `get_model_inputs` / TOS 样本身份核查，后者仍用于部署和精确实例回读。预检会进入 scope/preview，但不是 Moirai 创建 Diff 时实际 `source_psm` 的证明，也没有改写共享 Case 或创建路径。
- 下载的仓库、ZIP、卡片、JSONL 和报告均按不可信数据处理；读取离线代码/数据使用 `python3 -I`，不执行其中来源不明的逻辑。

## 目录

```text
flow.json                    # 图定义、条件边、reset cycles
config/example.json          # 本地 moco 模型与安全上限
src/inference_flow/
  engine.py                  # 调度、条件、gate、reset、MockHandler
  store.py                   # SQLite、脱敏、digest、恢复
  api.py                     # loopback HTTP API + static UI
  mfu.py                     # 实时只读 MFU 发现与分组排名
  retry.py                   # 每模型/代码代次的重试台账和 TMM 重置审计
  cli.py                     # flow 命令
web/                         # 零构建观测台
docs/
  skill-contracts.json       # 机器可读完整命令/API 清单
  skill-contracts.md         # 15 步映射、关键命令、证据和实时缺口
tests/test_flow.py           # 成功/重试/修复/人工/拒绝/恢复/脱敏
tests/test_goals_selection.py # goal/selection/Pilot/MFU/retry 台账
tests/test_lts_templates.py   # LTS 产品中心证据、Case 合并冲突、payload/审批 scope
tests/http_smoke.py          # 隔离的 loopback HTTP + 静态 UI 冒烟
var/                         # 本地运行数据，git 忽略
```

## 尚未接入或尚未完成实测的真实契约

以下边界仍需单独核实或实现：

1. 新 `MfuDiscovery` 的真实 Aeolus 端到端查询，以及各 region site 映射；最新分区、本地分组/去重和 Importance 排序已有 fake-runner 测试。
2. Snapshot/Pilot **Model Commit 的准确 ENV 名称**；`MOCO_*` 不能用于 live。
3. `yunqian_test` 的真实 collection ID、原集合读取、Case owner 和编辑权限；新 run 只读取并筛选已冻结的集合 139，不创建或修改集合。
4. local-serving-helper 的固定版本、镜像/digest、GPU 环境和每模型 mock run 入口。
5. `lego_ops` 的准确 SCM repo/child artifact，以及 HyperBlaze 按模型和 Torch/后端组合的构建入口。
6. Forge site/workspace、commit/compile 配置和各 region × hardware 的可用版本。
7. 迁移/修复 Agent 的代码修改、worktree 隔离、测试命令和候选 diff 验证 schema；失败证据诊断 Agent 已接入，但不等于自动修复 Agent 已接入。
8. 崩溃后的外部节点 recover/resume 操作；当前只安全阻断，不自动恢复（已提交 Plan 的只读 `plan_poll` 除外）。
9. Serving 单 Job/Case rerun 的已验证写接口、按模型幂等提交和 unknown-submission 恢复；当前 retry ledger 只审计计数，不会自动重试。

完整清单见 [docs/skill-contracts.md](docs/skill-contracts.md)。真实 adapter 的已验证范围、实时缺口和恢复边界以该清单及 run journal 为准。

## Review 边界

真实远端写操作必须以对应 run 的审批、不可变请求摘要和 submitting journal 为准；隔离 mock/HTTP 测试不会创建真实 Case、Plan、构建或代码写入。仓库中的测试与 fake-runner 证据不代表已经执行新的真实 MFU 查询、Plan、TMM MR 更新或远端重试。
