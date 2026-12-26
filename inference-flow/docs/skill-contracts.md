# Skill / API 契约清单

机器可读的完整清单是 [`skill-contracts.json`](./skill-contracts.json)。当前共记录 **13 类 skill / source、69 个命令或 API 契约**；其中 8 项标记为真实写操作或构建。这里的“已提取”只表示入口、参数和证据边界已从文档或固定版本源码中摘出，**不表示已经连接真实环境或获得执行授权**。

## 1. 当前实现边界

- 默认配置使用 `MockHandler`；`plan.json` + `config/lts19.json` 是已接入的窄范围真实 Plan adapter。两者不能混用模拟审批与真实审批。
- `effect=external_write/external_build` 的节点在 mock 中也只生成本地记录，不调用远端。
- `config/example.json` 中的 `/absolute/path/...` 是显式占位符；mock 不访问这些路径。
- `MOCO_SNAPSHOT_MODEL_COMMIT` / `MOCO_PILOT_MODEL_COMMIT` 只用于演示数据流，**不是已核实的线上环境变量名**。
- 真实 headers 文件只通过 `MOIRAI_HEADERS_FILE` 或命令的 `--headers-file` 路径传入，不进入 run config、argv 示例、日志、产物或报告。
- 禁止把 `TORCH_CACHING_PRECOMPILE=0` 用作修复、绕过、重跑环境、对照实验或验证方案；Snapshot precompile 只核实 `=1`。深度排查所需的 `TORCH_LOGS=recompiles_verbose,guards,dynamic,+torch._dynamo.package,+graph_breaks` 只在受控开发复现或项目日志配置中临时启用，不直接改生产日志配置。

## 2. 原流程 15 步到计算图的映射

| 原步骤 | 图节点 | 确定性部分 | 仅在必要时交给 Agent 的部分 |
|---|---|---|---|
| 1. 指定模板 | `scope_gate` | 固定模板、region、硬件、BU、断言、镜像、TopN 口径和 request digest | 范围不明确时请求人补充 |
| 2. MFU Top 20 | `mfu_fetch` → `mfu_top20` | Aeolus 查询、分页、字段/分区/查询 SHA、分组、去重、按 Importance 降序物化模型 | 最新完整分区和去重粒度不明确时核对；Agent 不自行改成按 MFU 排序 |
| 3. Model Repo 检测/入库 | `repo_lookup` → `repo_onboard`（条件）→ `repo_validate` | 精确路径检测、repo tests、`validate_spec.py`、changelog 连续性和 Forge provenance | 缺失模型的 origin 确认、源码整理和入库修改 |
| 4. Torch 迁移 / Lego | `torch_migrate` → `image_pin` | allowlist 来源指纹、 scaffold、后续测试和版本解析 | 实际迁移、ABI/接口兼容判断、最小修复；Lego/HyperBlaze 是否发版 |
| 5. 镜像与 mock run | `image_pin` → `mock_run` | 模板镜像解析、一致性/digest 校验、模型显式入口、forward/编译证据 | 本地环境或模型入口无法复现时的排查 |
| 6. 全部测试后提交 | `migration_tests` → `migration_gate` → `repo_commit` → `forge_compile` | 每个登记 case 的结果、审核 gate、Forge commit/compile 状态和 framework provenance | 测试失败修复；审核由真实用户完成 |
| 7. Moirai Case + Model Commit ENV | `case_discover` → `case_prepare` → `case_gate` → `case_create` → `model_commit_env` | discover/prepare/create/recover、主表 ID 与 model config ID、ENV 映射和请求摘要 | 候选不唯一、权限/归属异常时的判断和人工处理 |
| 8. Lego SCM | `lego_scm`（条件） | 精确 repo/version/base commit/构建参数和产物核验 | 是否需要 Lego/HyperBlaze 发版及修复范围 |
| 9. Torch 2.10 SCM | `torch_scm` | `query_scm_versions.py`、region/arch/image/user_env 过滤、`build_ok` 和完整性检查 | 无匹配版本或配置冲突时的处理 |
| 10. 加入 `yunqian_test` | `collection_bind` | 先读原集合，再以完整列表替换；保留原 ID 和写后回读 | 真实 collection ID、权限或 Case owner 不满足时停止并找人 |
| 11. 触发测试 | `integration_draft` → `preflight` → scope gate → artifact discover → assemble → preview gate → `plan_submit` | draft/preflight、两次独立确认、产物查询、resolved preview、单次提交和幂等恢复 | 只有请求/范围无法自动解析时才需要补充信息 |
| 12. 轮询和失败排查 | `plan_poll`（即时逐 Job Agent）→ `report_collect` → `failure_classify`（全部失败）→ `deep_diagnose`（汇总） | Plan/Job/assertion 分页、报告完整性、失败阶段、日志/产物链接；每次完整分页后立即为新失败的 Snapshot/Pilot Job 收集证据并启动受限 Agent，不等其余 Job 终态 | 真实 Claude 只读分析已收集证据；只有真正进入 Snapshot Dump / Pilot Diff 的失败深度排查，权重、TOS、部署、镜像、构建等前置问题只形成简短结论 |
| 13. 偶发重试 / 代码修复 / 人工 | `transient_retry` / `deep_diagnose` → `fix_proposal` → `fix_gate` / `human_intervention` | 重试上限、修复轮次、候选 diff/测试、人工决策 digest、历史 Plan 保留 | 根因、最小 lgtorch/libtorch/Lego 修复和不能自动修复的阻塞 |
| 14. 修改后重跑 | `fix_validate` → `advance_fix` → 从 `migration_tests` 重置 | 完整测试、Forge、Case、SCM、preview 和 Plan 新一轮；旧 attempt 不覆盖 | 新的失败分类和下一轮修复 |
| 15. 环境变量报告 | `model_report` → `final_report` | commit、ENV、SCM、镜像、Case/Plan/Job、轮次、证据 SHA 和未验证项汇总 | 无；报告由结构化结果生成 |

## 3. 主要确定性入口

以下命令中的 `$SKILL_DIR` 指固定版本的 `moirai-serving-test` 解包目录。实际执行使用 `python3 -B`；读取下载代码或离线报告时使用 `python3 -I`，且不执行其中来源不明的安装或业务逻辑。

### 3.1 Moirai Case

固定审计版本：`moirai-serving-test 1.0.8`，ZIP SHA-256：

```text
6f0c2a3546930529aec80b80e8846831938d6dc592b3c40f183430c6ce2f0aa2
```

```bash
# 只读发现 / 查重 / 策略 / 断言
python3 -B "$SKILL_DIR/scripts/model_case.py" discover \
  --model MODEL_NAME --bu BU --output discovery.json
python3 -B "$SKILL_DIR/scripts/bu_case.py" strategies --output strategies.json
python3 -B "$SKILL_DIR/scripts/bu_case.py" find --case-uuid FIXED_CASE_UUID
python3 -B "$SKILL_DIR/scripts/bu_case.py" info --case-id CASE_INFO_ID
python3 -B "$SKILL_DIR/scripts/case_query.py" list --bu BU --include-model-cases
python3 -B "$SKILL_DIR/scripts/case_query.py" history \
  --case-id CASE_INFO_ID --page 1 --page-size 10
python3 -B "$SKILL_DIR/scripts/case_query.py" assertions --output assertions.json

# 本地 prepare / preview
python3 -B "$SKILL_DIR/scripts/model_case.py" prepare \
  --file model-spec.json --discovery-file discovery.json --run model-run.json
python3 -B "$SKILL_DIR/scripts/model_case.py" create --run model-run.json
python3 -B "$SKILL_DIR/scripts/case_edit.py" prepare \
  --file edit-spec.json --run edit-run.json
python3 -B "$SKILL_DIR/scripts/case_edit.py" apply --run edit-run.json

# 真实写入：必须在 request/scope gate 后，单次执行
python3 -B "$SKILL_DIR/scripts/model_case.py" create --run model-run.json --execute
python3 -B "$SKILL_DIR/scripts/case_edit.py" apply --run edit-run.json --execute

# 结果未知时恢复原请求，不重新生成 UUID 后重试
python3 -B "$SKILL_DIR/scripts/model_case.py" recover --run model-run.json
python3 -B "$SKILL_DIR/scripts/case_edit.py" recover --run edit-run.json
```

`bu_case.py create` 使用 `--submit` 而不是 `--execute`；不带 `--submit` 是 preview。

身份约定：

- `case_info_id`：统一主表 ID；`bu_case_ids` 仍接收这个 ID。
- `model_case_id`：主记录下的模型配置 ID，不能替代主表 ID。
- `case_ids` 在集合提交中只筛选集合内模型配置，并且必须与集合参数一起使用。
- `case_edit.py` 修改 `collection_ids` 是完整替换；追加 `yunqian_test` 前必须读取并保留原集合。
- 编辑要求主记录 qa 负责人是当前登录用户；`updated_by` 或子配置 owner 不能替代。
- `yunqian_test` 的真实 collection ID、权限和现有绑定尚未查询。禁止按名称猜 ID 或自动建集。

### 3.2 Integration / Plan

```bash
python3 -B "$SKILL_DIR/scripts/integration.py" draft \
  --file test-spec.json --output run.json
python3 -B "$SKILL_DIR/scripts/integration.py" preflight --run run.json

# 第一次确认：request_digest + scope_digest
python3 -B "$SKILL_DIR/scripts/integration.py" confirm \
  --run run.json --evidence-file scoped-confirmation.json
python3 -B "$SKILL_DIR/scripts/integration.py" check-confirmation --run run.json

python3 -B "$SKILL_DIR/scripts/integration.py" discover \
  --run run.json --output-dir new-artifact-query-dir
python3 -B "$SKILL_DIR/scripts/integration.py" assemble \
  --run run.json --artifacts-file new-artifact-query-dir/artifacts.json

# 第二次确认：resolved preview_digest
python3 -B "$SKILL_DIR/scripts/integration.py" confirm \
  --run run.json --evidence-file preview-confirmation.json
python3 -B "$SKILL_DIR/scripts/integration.py" submit --run run.json
python3 -B "$SKILL_DIR/scripts/integration.py" submit --run run.json --execute
python3 -B "$SKILL_DIR/scripts/integration.py" recover --run run.json
```

`artifact_reuse.py` 支持 `--run`、`--torch-ref`、`--snapshot-ref`、`--components`、`--pytorch-versions`、`--regions`、`--platforms`、`--arch`、`--rebuild-components`、`--output-dir`、`--resume` 和 `--input`。固定 SHA 与复用已有产物不等于 ABI、硬件或构建兼容性已验证；缺失构建必须单独审核。

报告采集：

```bash
python3 -I -B "$SKILL_DIR/scripts/collect_plan.py" \
  --plan-id PLAN_ID --output-dir NEW_EMPTY_REPORT_DIR
python3 -I -B "$SKILL_DIR/scripts/collect_plan.py" \
  --input report-page.json --output-dir NEW_EMPTY_REPORT_DIR
```

输出目录必须尚不存在。`collect_plan.py` 退出 0 只代表分页和报告采集完整，不代表测试通过；退出 2 表示部分或不一致，1 表示输入/传输错误或没有有效报告。0 Job、0 Case 或未知状态不能判为通过。

Plan URL：

```text
https://lagrange-admin.bytedance.net/coresrv/product_center/product_list?name=Inference&region=cn&tab=integration_test&integration_test_tab=plan&integration_test_plan_id=<PLAN_ID>
```

已静态确认的主要 Moirai API：

```text
POST /platform/assert-list
POST /platform/serving/get-bu-case-list
POST /platform/serving/get-bu-case-info
POST /platform/serving/get-case-detail
POST /platform/serving/get-bu-model-select-strategy
POST /platform/serving/discover-case-config
POST /platform/serving/create-bu-case
POST /platform/serving/update-bu-case
POST /platform/serving/sync-bu-case-models
POST /platform/serving/get-bu-case-sync-status
POST /platform/serving/create-task-new
POST /platform/serving/get-plan-detail
POST /platform/serving/get-plan-list
```

`runtime_scms.py` 还会构造 `/platform/PyTorch/...`、`/platform/storage/PyTorch/...` 和 `/platform/service/...` 的运行时元数据请求；在没有逐个核实 action 和 payload 前，不把省略号猜成完整 endpoint。LG artifact API 优先使用已核实的 `bytedcli lg-admin` 命令，不直接猜测 HTTP。

### 3.3 Model Repo 与 Torch migration

```bash
python3 -m unittest discover -s tests -p 'test_*.py' -v
python3 scripts/validate_spec.py

python3 <TORCH_MIGRATION_SKILL>/scripts/case.py init NEW_CASE_DIR
python3 <TORCH_MIGRATION_SKILL>/scripts/case.py snapshot \
  --root SOURCE_ROOT --allowlist ALLOWLIST.json --output MANIFEST.json
python3 <TORCH_MIGRATION_SKILL>/scripts/case.py verify \
  --root SOURCE_ROOT --manifest MANIFEST.json
```

Repo 结构固定为：

```text
models/{cn|i18n|eu-ttp|us-ttp}/{origin_model_name}/
├── origin/
├── after_01/
├── after_02/
└── CHANGELOG.jsonl
```

`after_NN` 必须从上一版派生且编号连续，不能覆盖。`CHANGELOG.jsonl` 每行至少包含 `version`、`base_version`、`region`、`model_name`、`forge_commit_id`、`framework_version`、`changes`；每个 Forge commit 必须真实且编译成功。

`case.py verify` 只提供 `scope=source_provenance_only`、`migration_verified=false` 的来源指纹校验，不是迁移、数值或硬件测试通过。

### 3.4 Forge / SCM / LG Admin

```bash
# Forge：site 必须从模板或 URL 明确并在同一工作流保持不变
forge code commit create --code-type model \
  --description REVIEWED_DESCRIPTION --dry-run --site cn
forge code commit create --code-type model \
  --description REVIEWED_DESCRIPTION --site cn
forge code commit get --commit-id COMMIT_ID --output-dir EMPTY_DIR --site cn
forge code compile create --commit-id COMMIT_ID --site cn
forge code compile get --code-type model --commit-id COMMIT_ID --wait --site cn

# lagrange/torch：verify 只检查现有 pin，不检查是否最新
python3 .codebase/scripts/query_scm_version.py \
  --verify-config ci/images/torch/query_scm_versions.yaml
python3 .codebase/scripts/query_scm_version.py \
  --config ci/images/torch/query_scm_versions.yaml

# LG package：顶层 status 成功仍不够，必须 require-complete
bytedcli --no-auto-upgrade --json lg-admin torch release package get \
  --release-version RELEASE_VERSION --require-complete
bytedcli --no-auto-upgrade --json lg-admin maas model get \
  --bu BU --model-name MODEL_NAME
bytedcli --no-auto-upgrade --json lg-admin torch serving get --job-id JOB_ID
```

`query_scm_versions.py` 的非 verify 模式可能改写 pin 文件。真实适配器必须在临时 worktree 中运行并审阅 diff，不能把“命令退出 0”当成目标版本正确。SCM 版本需按 repo/branch/region/arch/build image/user env 等条件筛选 `build_ok`，并核对 `base_commit_hash` 和 artifact 状态。

LG package 只有在 `integrity.status=complete` 且 `version_meta.supported_platforms` 覆盖目标平台时才能交给 ForgeFE。ROW ForgeFE 发布使用 `--regions cn,va`，不能只复制历史 VA-only 配置。

### 3.5 MFU

CN 已验证字段发现入口：

```bash
bytedcli --no-auto-upgrade --json aeolus dataset-fields --region cn 4408398
```

已知 CN dataset/app/dashboard 为 `4408398` / `556202` / `1308265`；I18N、EU-TTP、US-TTP 的 ID 记录在 JSON 清单中，但 site 映射和权限尚未全部实测。

已实测 CN 数据集字段、模型和有界 SQL 查询；历史查询观察到 `p_date=2026-12-24`，后续 Top5 冻结使用过 `2026-12-25`。排序口径为 **Importance 降序，不按 MFU 排序**；空 Importance 排最后，同值按 model/PSM 升序。Importance 是模型重要性（等效 T4 GPU 卡数），同一模型/PSM/GPU/runstep 的多条记录会重复出现该值，因此先按 model+PSM+GPU 聚合 run-step 行，再截断 TopN，不能对重复行求和。

`MfuDiscovery` 已实现最新可见分区查询、L20/MLU580X6 映射、分组排名、截断和 Forge 身份一致性校验，并有 fake-runner 单元测试；**尚未对新适配器做一次真实 Aeolus 端到端查询**。响应截断、字段或行形状异常、非有限 Importance、同一 model+PSM+GPU 的 Forge 身份冲突都必须失败关闭，不能回退到静态 Top5。I18N/EU/US 的 dataset/site 映射仍未实测。

## 4. 每次执行必须保存的证据

`attempts` / `nodes` / `artifacts` 至少保留：

- run、model scope、node、iteration、attempt 和状态；
- 实际 argv（脱敏）、cwd、输入 canonical JSON 和 SHA-256；
- idempotency key、开始/结束时间、exit code、错误和日志路径；
- 输出 JSON、output hash、外部资源 ID 和 artifact SHA-256/size；
- approval request、request hash、actor、evidence、decision 和 decision digest；
- Plan/Job/assertion、Case 主表/模型配置、Forge commit、SCM/ENV、镜像 digest 的历史值。

节点状态包括 `waiting`、`pending`、`running`、`waiting_approval`、`success`、`failed`、`blocked`、`skipped`。条件边不满足时显式记 `skipped`，不能让下游无限等待。

真实外部写操作必须采用：

```text
draft → preflight/readback（含 Pilot 样本 PSM 只读预检）
      → request/scope confirmation
      → resolved preview confirmation → submitting journal
      → exactly one execute → readback / recover
```

超时、断连或进程重启后不得盲目重发。当前版本重启时会把遗留 running/queued 外部执行节点标为 `blocked / requires explicit recover`，不会自动重放；唯一自动恢复的是已存在成功 `plan_submit` 记录且 run 仍 active 的 batch `plan_poll`：它只读取已提交 Plan，保留最近 progress，并重新进入轮询，不需要也不会重提 Plan。已 stopped/blocked 的 run 不会因此复活；停止本地调度不等于远端 Plan 已取消。其他节点尚没有“一键恢复并继续”按钮。

## 5. 接入真实 adapter 的顺序

1. 只读 MFU 口径校准和 Aeolus 查询。
2. Model Repo lookup、Forge commit provenance、SCM query、LG package/image 解析。
3. Moirai discover、case list/info/strategies/assertions、integration preflight 和 report collect。
4. local-serving-helper 与每模型 mock run 入口；先在隔离开发环境验证真实 forward 和编译证据。
5. 准确的 Snapshot/Pilot Model Commit ENV 名称、`yunqian_test` collection ID/权限。
6. 最后分别开启 Case 写、collection 编辑、Forge commit/compile、integration submit，并复用同一 approval/idempotency/recovery 契约。

尚未解决的实时缺口以 JSON 的 `unverified_contracts` 为准；不得把未验证值伪装成已解析版本或已通过证据。若缺口是当前写入的必要条件，对应节点必须 `blocked`；若选择“仅继承 Case/源服务基线”，必须在 request/preview 中明确这一限制并由真实批准确认。

## 6. `yunqian_lts1.9_test` / collection 139 实测范围

2026-12-26 已通过实时只读接口核对集合 **139 / `yunqian_lts1.9_test` / `126db2ce`**，当前冻结范围为十个启用的 CN `MODEL_CASE`（L20、MLU580X6 各五个）：

| 父 Case `case_info_id` | 模型配置 `model_case_id` | runtime | 源 Forge Job | 套餐来源 |
|---:|---:|---|---:|---|
| 161 | 395 | cuda / L20 | 21225312 | 显式源服务后缀兼容恢复 |
| 174 | 408 | mlu / MLU580X6 | 21225312 | 显式源服务后缀兼容恢复 |
| 222 | 460 | cuda / L20 | 21240229 | `model_case_extra3` |
| 223 | 461 | cuda / L20 | 21605114 | `model_case_extra3` |
| 224 | 462 | mlu / MLU580X6 | 21372685 | `model_case_extra3` |
| 225 | 463 | mlu / MLU580X6 | 21358641 | `model_case_extra3` |
| 226 | 464 | cuda / L20 | 21358641 | `model_case_extra3` |
| 227 | 465 | cuda / L20 | 20833248 | `model_case_extra3` |
| 228 | 466 | mlu / MLU580X6 | 21689925 | `model_case_extra3` |
| 229 | 467 | mlu / MLU580X6 | 20340591 | `model_case_extra3` |

464–467 是 2026-12-26 按 CN 推理大盘 `2026-12-25` 完整分区的 Importance 降序 Top5 补齐的四个缺失硬件配置；创建前做了 fresh duplicate 检查，创建后由 `freeze_scope` 完整读回 UUID、模型、服务、package、状态和断言。Top5 中共同出现的模型分别保留 L20 与 MLU 配置，因此是十个 model/hardware Case，而不是五个。

395/408 的共享父 Case 未被修改。两者的 `model_case_extra3` 为空；只有 Snapshot/Pilot 显式源服务后缀一致时，preflight 才记录 `source_service_suffix_compatibility`，否则阻断。该值用于范围展示，不伪装成已修改的 Case 字段。

`plan.json` 使用当前浏览器请求形状：`case_collections` 传集合名，`bu_case_ids=[]`，CN 下按实际范围生成 `cuda`、`mlu` 两个 runtime 分支。历史全集合请求的 `case_ids=[]` 表示不额外过滤；每个新 MFU/在线选择都必须把冻结的精确 child model configuration IDs 放入 `case_ids`，不能把多模型 BU parent 放进 `bu_case_ids`。Snapshot/Pilot 的 `scms.upsert/remove`、`envs.upsert/remove` 和 `base_image` 均为空操作，表示继承 Case/源服务基线，**不表示已经解析或验证某个 Torch 版本**。

真实入口：

```bash
./flow --graph plan.json --config config/lts19.json serve --host 127.0.0.1 --port 8765
```

运行先冻结实时 scope，停在 `integration_scope_gate`；批准后生成不可变 payload/preview，再停在 `integration_preview_gate`。两次批准绑定各自 hash，提交前再次完整读取并比较 scope。`create-task-new` 只允许在第二次批准后发送一次；未知结果按完整分页的唯一 `plan_name + plan_trigger` 恢复。Plan 创建成功、Job 采集完整和测试通过是三个不同状态。

### 6.1 冻结目标：`snapshot` / `pilot`

新 run 在 preflight 前把 `acceptance_goal` 写入 SQLite run config；API 只接受 `real_plan.acceptance_goal`、`real_plan.selection` 和 `real_plan.test_template` 三个受控覆盖。goal/selection/test_template 进入 scope digest、preflight、resolved preview 及两次审批的 request hash，不能在审批后替换。

**共同 Snapshot 前置条件**：

- `expected_model_ids` 中每个模型恰好对应一个已观测 Job，不能缺 Job、出现重复 Job 或混入 scope 外模型；
- 每个 Job 的 `progress.snapshots.test` 与 `progress.snapshots.baseline` 都必须解析为 `succeeded`；`dump_ready` 只是证据之一，不能覆盖仍在上传或未完成的状态；
- 任一侧 `not_created`、`waiting`、`running`、`inconclusive` 或 `failed` 都不能判成功。

两种目标分别为：

| goal | 通过条件 | 本地等待与报告 |
|---|---|---|
| `snapshot` | 上述全批 Snapshot 条件 | 可在 Pilot/数值/Perf 未结束时结束本地等待；`test_status=snapshot_passed`、`run_status=snapshot_succeeded` |
| `pilot` | Snapshot 条件 + 每模型 #45 `Pilot Diff 结果` 明确 `status=success` | Snapshot 后继续等待 #45；通过时 `test_status=pilot_passed`、`run_status=pilot_succeeded`；missing/pending/failed/error 不通过 |

Snapshot 成功是单调保留的子结论，后续 Job failed/stopped 不擦除它。#45 success 只表示该 Diff 断言执行/判定成功；即使 reason 中仍有预估分、延迟阈值或 Perf 文本，也必须保留原文，并分别报告 `numeric_comparison_status=not_evaluated`、`numeric_comparison_passed=null`、`perf_status=not_evaluated`、`perf_passed=null`。不把 #45 success 或 Snapshot success 扩大成数值、延迟、Perf 全面通过。

提前完成本地观测时，报告保留远端原始 Job 状态和后续失败，明确 `remote_plan_terminal=false`（若确实未终态）、`remote_plan_cancelled=false`；仍等待在途诊断收尾。没有达到冻结目标时等待远端终态，失败/停止/未知不得包装成成功。

历史 `acceptance_mode=snapshot_only` run 继续使用原提前结束和报告语义；旧 `acceptance_mode=full_plan` 保留“所有预期模型的唯一 Job 全部 successful”的完整 Job 口径。

### 6.2 LTS 测试模板入口与校验

每个新 run 必须显式冻结 Snapshot/Pilot 两个版本，当前只允许 `1.9.x-pt210-daily`（默认）和 `1.9.x-pt27-daily`；提交时放在 `create-task-new` 顶层 `test_template`，不能只依赖 Case 中历史配置。preflight 按实际选中的 L20/MLU580X6 分别查询产品中心，要求精确版本 enabled、组件 ID 与 SHA-256 完整、CN `gpu_type=L|MLU` 且 torch/upr runtime 唯一、镜像与 pt 版本一致、SCM 全部带版本，并核实 `TORCH_CACHING_PRECOMPILE=1`。模板或 Case 出现 0/非 1、删除该 ENV 的操作均拒绝；`=0` 永远不是修复、绕过、重跑或对照方案。

Moirai 的实际合并是 `{**task_template, **case_template}`，Case 优先。因此还要读取每个 child 的 `test_template` / `case_extra.test_template`；若它覆盖成不同版本，本流水线 fail closed，相同的部分覆盖则逐模型冻结。组件内容、SCM pins、镜像、实际生效版本和配置 digest 进入 scope；校验时间只作为观测字段，不参与 scope digest。提交前重新读取产品中心与 Case，内容漂移会使审批失效。

2026-12-26 已对 pt210 完成真实只读校验：Snapshot component version 444、Pilot 442，L/MLU 四个组合均有唯一 CN runtime，precompile 均为 1；模板 digest 为 `25d56624a77afa158579b1fb2a457c1dbeffb5892865506b8101fefe263dbbfc`。这只证明模板存在且通过上述静态/配置检查，不证明任何模型数值或 Perf 通过。

### 6.3 模型来源与精确 scope

- MFU：实时查询最新可见完整 `p_date`，接受 L20 / MLU580X6、Top 1–50，或 `hardware=both` 时各取 Top N；同 model/PSM/GPU 的 run-step 行聚合，Importance 降序并以 model/PSM 升序决胜。每个候选保留 query hardware，`both` 合并后必须解析为无重复的精确 child IDs。响应截断、列变化、非数值或 Forge 身份冲突均 fail closed，不以静态 Top5 代替实时查询。
- 在线：完整模型名精确匹配，可选硬件；零匹配、多硬件/多 child 或跨 parent 歧义均拒绝。随后验证在线 ready/eligible、model_id、source type 与精确 snapshot/pilot service。
- 新选择只提交 `case_collections` + 精确 `case_ids`，`bu_case_ids=[]`。禁止为了单个在线模型直接运行多模型 BU parent；不自动创建/修改共享 Case、集合或模型元数据。
- 两次审批之间保留冻结候选，不重新查询移动中的 MFU 排名；提交前重新解析并比较完整 scope digest。

### 6.4 每模型重试台账

首个 distinct Plan Job 为初始 attempt，之后每模型、每代码代次最多 3 个 retry Job；同一 `plan_id:job_id` 的重复轮询不重复计数。轮询行先按模型和 Job ID 稳定排序，状态中的 latest 取最大的 `(plan_id, job_id)`，不能把分页顺序当成重试顺序。只有 3 次普通 retry 已用完且最新 Job 明确 `failed`，才允许记录 TMM 代码修复后的新代次；必须先实际更新并回读 `fanyunqian.1/torch_model_migration` MR，再调用 `record_verified_tmm_fix`，绑定 MR IID/URL、完整 40 位 commit、带时区验证时间和诊断证据引用。重置只针对指定模型，旧代次计数和审计历史保留，其他模型不受影响。当前只接入台账和报告，未核实 Serving rerun 写接口，不自动发起远端重试或盲目重提 Plan。

### 6.5 Pilot 样本查询 PSM 核查

2026-12-26 使用 `get_model_inputs`、`req_num=1000`、`at_least_req_num=200`、`model_framework=manhattan` 对首轮六个配置做只读核查；464–467 的样本查询以各自新 run 的 preflight 结果为准，不沿用旧模型或旧硬件结论：

| model config | 基础 PSM 查询返回 path 数 | `enough` |
|---:|---:|---|
| 395 | 1000 | true |
| 408 | 1000 | true |
| 460 | 1000 | true |
| 461 | 2000 | true |
| 462 | 3000 | true |
| 463 | 1000 | true |

Case 460 的对照中，基础 PSM `pilot_gpu.live_aweme_cvr.model_21240229` 返回 1000 条且 `enough=true`；完整 package ID `pilot_gpu.live_aweme_cvr.model_21240229_age2.4x-nvidia.l20.64g.4x` 返回 0 条且 `enough=false`。因此流水线约定：

- `base_pilot_service_id` / `pilot_psm` / `pilot_service_id` 中可识别的 package 后缀只在**样本查询**时去掉；
- 部署、Bernard service readback 和精确实例匹配仍保留完整 ID；
- 查询失败显示 `unavailable`，不能写成 0 或“无 dump”；
- 预检只证明 `get_model_inputs` 在该身份、模型名和阈值下的响应，**不证明 Moirai 后端创建 Diff 时实际传了哪个 `source_psm`，也没有修复该创建路径**；
- 不修改共享 Case、不降低 200 条阈值、不伪造 `source_psm` 覆盖字段。

## 7. 即时逐 Job Agent 诊断边界

`plan_poll` 每完成一次全量分页，就检查所有 failed/stopped Job。新出现的 Snapshot Dump / Pilot Diff Job 以 Plan Job ID 去重，立即进入最多两个 worker 的证据收集与分析队列；其他 Job 仍在运行时也会执行。远端到达终态，或冻结目标已经成立（历史 `snapshot_only` / 新 `snapshot` 的全批 Snapshot，或 `pilot` 的 Snapshot + 全量 #45 success）后，轮询节点停止发起新分页并等待在途诊断结束，再让 batch `failure_classify` / `deep_diagnose` 读取结果。`snapshot_passed` 只跳过“没有任何 failed/stopped Job”的完整失败分类；若已有后续 Pilot 等失败，仍逐个分类并按需汇总 Agent 结果，不能因 Snapshot 已通过而隐藏这些失败。

真实 runtime 是 `claude -p --bare --restricted --tools Read,Grep,Glob`，输出受 JSON Schema 约束；超时、非零退出和非法 JSON 都显示为失败，不会显示成“分析完成”。没有 evidence refs 的 `root_cause_verified=true` 会被降级。证据来自适配器的只读 Plan/Snapshot 进度、精确 service readback、Pilot 样本预检和仍存活的精确实例 inspect；Agent 本身没有 Bash、写文件或远端查询工具。

前置失败不启动深度 Agent，只在原 Job/失败分类中保留简短原因。服务重启会把遗留 queued/running 记录标为 interrupted，并允许同一 Plan Job 再执行一次；当前去重尚未区分后端新的 attempt/generation。已退出 pod 的最终转换日志若未被适配器取得，Agent 必须给出未知和最小下一步，不能补造异常栈。
