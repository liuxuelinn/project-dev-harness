# Project Dev Harness

面向不同项目和 Agent 运行环境的本地研发流程状态与门禁工具。

```text
Core        事件、投影、CLI、门禁和 Schema
Adapter     Codex 等 Agent 接入
Preset      团队研发阶段、任务画像和 Skill Map
Workspace   产品、仓库、存储路径和 Preset 选择
Task        events.jsonl 与 task.yaml
```

## 核心约束

- `events.jsonl` 是只追加事实来源。
- `task.yaml` 是可重建状态投影，不得手工编辑。
- 每个任务绑定 Preset 版本和配置指纹。
- Preset 变化后只允许查看，必须显式迁移才能继续。
- CLI 不直接修改业务代码、创建 MR、运行测试或发布。
- 事件不保存密钥、验证码、完整工具输出或模型思维过程。

## Workspace

项目在 `.harness/workspace.yaml` 中选择 Runtime、Adapter 和 Preset：

```yaml
schema_version: 2
workspace: example
runtime:
  home: ./project-dev-harness
adapter:
  type: codex
preset:
  path: ./.harness/preset
products_file: ./.harness/products.yaml
task_store: ./.harness/tasks
document_store: ./docs
repositories:
  web: ./web
  api: ./api
```

产品与仓库组合保存在 Workspace 的产品文件中，不属于核心或 Preset。

### 接入新项目

从 GitHub 全局安装一次：

```bash
npm install -g github:liuxuelinn/project-dev-harness
```

以后进入任意新项目，只需执行：

```bash
cd /path/to/project
pdh setup
```

`setup` 默认使用当前目录、内置 `senguo-3.5.0` Preset 和 Codex Adapter，并自动推导工作空间名称、产品名称和仓库映射，无需手工创建 `.harness`。旧 Workspace 不会自动迁移。

命令会自动完成：

- 创建 `.harness/workspace.yaml`、`.harness/products.yaml` 和任务存储目录；
- 将当前 Runtime 与所选 Preset 写入工作空间配置；
- 自动发现项目根仓库或一级子目录中的 Git 仓库；
- 创建默认产品，并关联发现到的全部仓库；
- 为 Codex 创建 `project-development-orchestrator` Skill 链接；
- 创建或安全追加带边界标记的 `AGENTS.md` 接入说明；
- 在接入说明中默认授予当前及后续任务的流程文档维护许可：可直接在 `document_store` 下创建、更新文档及附件，不再逐工作空间或逐任务询问落盘；草案如实标记，需求/方案内容、数据库结构变更及阶段审批仍单独执行，用户可撤销或限制本许可；
- Codex Adapter 自动检测全局 Hook：缺失则安装，完整已有安装只读复用，冲突则保留原配置并提示。

非 Git 目录或需要显式控制仓库 ID 时，可使用完整参数；`pdh workspace-init` 与 `pdh setup` 等价：

```bash
pdh workspace-init \
  --workspace /path/to/project \
  --name producer-suite \
  --preset senguo-3.5.0 \
  --repository mobile=./mobile \
  --repository admin=./admin \
  --repository backend=./backend \
  --product suite \
  --product-name "Product suite"
```

已有 `workspace.yaml` 或 `products.yaml` 时命令拒绝覆盖。使用 `--no-agents` 可跳过 `AGENTS.md` 写入；非 `codex` Adapter 不创建 Codex Skill 链接，也不触碰 Codex 全局 Hook。初始化前置检查失败时不会安装 Hook。

## Preset

Preset 目录包含：

```text
preset.yaml
stages.yaml
task-profiles.yaml
skill-map.yaml
evidence-catalog.yaml
```

仓库内置 `presets/senguo-3.5.0` 作为新 Workspace 默认发行配置；`presets/senguo-3.3.2` 为保持3.3阶段模型的审查自动推进补丁。保留 `presets/senguo-3.4.2`、`presets/senguo-3.4.0`、 `presets/senguo`（3.1.0）、`presets/senguo-3.2.0` 和 `presets/senguo-3.3.0` 供既有任务恢复，显式 `--preset senguo` 仍可选择旧版。核心测试使用独立的中性 Preset。

3.5.0 在正式用例设计前增加 `S6P 测试场景与范围确认 → 用户确认 → S6 测试类型选择、用例设计与精简评审`。`test-case-design` 先按需求、实际改动及必要回归列举场景，独立保存 `测试场景.md`，列场景ID、来源、具体预期、覆盖边界及明确不测项。完成S6P后等待真实用户明确确认当前清单，负责人才能执行 `approve <task> test_scenarios --actor user --confirm-content --note <真实确认来源与范围版本>`；未确认时CLI拒绝开始S6或提前登记用例证据。CLI检查审批记录和文件版本，确认来源的真实性由负责人核验，不能把命令flag当作用户已经确认的证据。

场景确认绑定独立场景文件内容，不绑定后续测试用例文档；仅改用例参数、精简或执行方式不会令范围审批失效。场景文件变化会在进入/完成后续阶段时拒绝旧确认，需要展示增量并取得真实用户决定，再依法重新登记。场景范围外的新增或预期变化不得在设计/执行时悄悄扩入。S2/S3只整理高层验收目标与候选场景，不提前展开正式用例；docs-only不选择S6P。旧任务按固定Preset恢复，不自动插入新门禁、补造确认或重测历史。

同版将测试按业务依赖组织成批次：执行前统一压缩，稳定版本集中测试，问题归并后集中修复/本地回归、集中复核与必要构建、定向复验。账务错误、数据破坏、主链阻断或共享环境必须变化时优先处理相关路径，其他独立项继续；不为每条断言/证据包重复造数、部署和独审。实际阶段审批及强制质量检查保留，端到端耗时包含准备、执行、修复构建、复核和等待。

3.4.0 将测试拆成 `S6 用例定稿与评审 → S6M 主流程测试 → 用户确认 → S7 全量测试 → S7A 测试后审查`。S6 在同一份全量用例中逐项标记 `main_flow=true/false`（可细化到参数/断言），主流程以快速跑通主要业务链路和本次开发主要逻辑为目标；通常不展开细节、边界、并发、权限，任务本身针对这些问题时必须入选。S6 新增 `main_flow_selection` 选择评审检查；S6M 仅执行入选项，登记 `main_flow_test_report`、`main_flow_test`。完成后必须展示结果和全量剩余范围，取得真实用户明确确认，再执行 `approve <task> main_flow_test --actor user --note <确认来源与范围>`；CLI 会阻止未确认时开始 S7，既有持续推进授权不能代替这次结果确认。

S7 的全量范围仍是 S6 完整用例集，已通过且版本/需求/环境/数据配置/依赖未受影响的主流程项引用原证据，不重复执行或计数。只补跑未覆盖、未通过及变化影响的项，按唯一用例ID/参数/断言汇总覆盖；剩余为空时记录复用依据，不为凑阶段重跑。主流程失败或未验证不能记通过；CLI 校验声明产物、检查和审批，主流程选择及逐项证据的语义由执行者核验。仅文档画像同时跳过 S6M。旧 Preset 原样保留，已有任务不自动迁移。

3.3.0 的 S2 按 `demand-analysis-investigator` → `requirement-implementation-plan` → `test-case-design` 执行。先生成并登记 `需求说明.md`（`requirement_document`），再以它为输入生成并登记 `需求实现方案.md`（`implementation_plan`）；需求说明重新登记后，较早的方案登记失效。CLI拒绝倒序登记，并在S2结束时重新检查两份独立Markdown文件实际存在、非空且位于任务文档目录，拒绝URL替代、空文件、重复inode和越界链接。`plan` 审批必须在完整展示两份文档正文并获得用户明确确认后执行 `approve <task> plan --actor user --confirm-content`；CLI记录两份文件的 SHA-256，后续阶段发现内容变化会要求重新确认。文件检查不证明内容正确，审批也不能用局部范围或数据库确认替代完整文档确认。

需要让旧Workspace中的新任务使用新版时，增加可选的 `new_task_preset: {path: /absolute/path/to/presets/senguo-3.5.0}`，保留原 `preset.path`。新任务在创建事件中固定Preset路径；已有记录路径的任务按其路径读取，旧事件未记录路径则沿用Workspace原preset。`stage-contract <stage> --task <task-id>`读取对应任务契约，无task时展示新任务默认契约。不能把新默认值当成旧任务迁移或历史证据通过。

`file_validation: {filename: 需求说明.md}` 和 `requires_artifacts: [requirement_document]` 是Evidence Catalog的可选通用产物约束；审批的可选 `content_artifacts: [test_scenarios]` 将确认绑定到其唯一所属阶段内的文件校验产物，未声明时保持原审批逻辑；没有这些字段的旧Preset与自定义Preset保持原行为。显式迁移仍需真实用户授权，可用 `migrate-preset <task> --preset <target-path> --actor user --note <reason>`，并核对已完成阶段的新文件门禁；不可合法补齐时保留原绑定。

`migrate-preset`同时同步该画像的阶段列表：追加可重放的`profile.migrated`事件，新选中阶段以pending插入目标顺序，画像未选中的新增阶段按原规则跳过；旧阶段状态、证据、审批和用户跳过决定保留。已被旧工具仅更新版本、遗漏新增阶段的任务，可使用同一条命令和相同Preset补齐阶段，不伪造版本升级；完全一致时拒绝重复写入。迁移不会删除/重排旧阶段、改变原选择、在已开始/已完成阶段之前插入新前置，或把历史缺少的新证据记为通过；此类不安全变更会在追加事件前拒绝。仅更新Runtime或读取旧任务不会自动迁移。



3.2.0 将关键验收标准前移到 S2/S3，S6 分开用例设计和评审门禁，S7 分开功能、视觉和产品一致性检查。无 UI 影响时界面检查仅表示不适用判定完成，报告和 summary 必须明示依据，不伪报视觉测试通过。CLI 校验产物/检查的存在和结果，不能验证截图内容或报告真实性。

升级既有 Workspace 必须先取得用户明确迁移确认，核对历史阶段的新证据缺口，再修改 Workspace 的 Preset 路径并对每个既有任务执行 `migrate-preset --actor user --note <原因>`。不能就地改共享旧 Preset，也不能将迁移成功当作历史测试已满足新要求；已完成阶段不能直接补记证据，无法合法补齐时保留旧绑定。新建 Workspace 默认值变化不改任何既有任务或审批。

### Evidence Contract

Preset 使用三层结构化契约定义阶段证据，不依赖在自然语言说明中埋入关键字符串：

- `stages.yaml` 声明确定性门禁：`required_artifacts`、`required_checks`、`approvals_after`；
- `skill-map.yaml` 通过 `outputs.artifacts`、`outputs.checks` 和 `approvals` 声明当前阶段的 Agent 交付责任；
- `evidence-catalog.yaml` 集中定义每个 Artifact、Check 和 Approval 的名称、含义、允许类型与审批 Actor。

Runtime 加载 Preset 时会交叉校验三者：阶段和 Skill Map 必须逐项一致，每个 ID 必须存在于 Evidence Catalog。证据登记时还会拒绝未在当前阶段声明的 ID，以及不符合 `allowed_kinds` 的 Artifact。

使用 `stage-contract` 可以读取 Runtime 合并并验证后的单一阶段契约，调用方无需自行拼接三份 YAML：

```bash
pdh stage-contract S5 --workspace /path/to/workspace --json
```

该契约从 Project Dev Harness `0.2.0`、Preset Manifest Schema `2` 开始启用。旧 Preset 需要增加 `evidence_catalog_file`、升级 `stages.yaml` 与 `skill-map.yaml`，并补齐结构化输出。Preset 内容或版本变化后，已有任务会按设计进入只读不匹配状态；确认历史证据仍符合新 Catalog 后，必须由用户显式执行 `migrate-preset`，Harness 不会自动迁移。

```yaml
# stages.yaml
- id: S5
  required_artifacts: [code_review_report]
  required_checks: [code_review]
  approvals_after: [code_review]

# skill-map.yaml
S5:
  instructions: 完成代码审查与修复闭环，并登记结构化结果。
  skills: [iterative-code-review, code-review-excellence]
  outputs:
    artifacts: [code_review_report]
    checks: [code_review]
  approvals: [code_review]

# evidence-catalog.yaml
artifacts:
  code_review_report:
    name: 代码审查报告
    description: 记录发现、修复、验证和干净复审结论。
    allowed_kinds: [path, url]
```

## CLI

```bash
npm install
node bin/dev-harness.mjs --help
node bin/dev-harness.mjs preset-status --workspace /path/to/workspace
node bin/dev-harness.mjs init TASK-1 \
  --name "Example task" \
  --product web-app \
  --profile standard \
  --workspace /path/to/workspace \
  --actor agent:codex
```

常用命令：

```text
init / status / trace / validate / rebuild
start-stage / complete-stage / block / unblock
record-recovery
record-artifact / record-check / approve
preset-status / bind-preset / migrate-preset
stage-contract
review-config
```

`status --json` 返回的 `task_status` 只有三种值：`executing`、`awaiting_user_confirmation`、`completed`；该字段同时写入任务投影。Harness 内部的 `active` 只表示任务尚未完成；存在待审批或未解决阻塞时，对外状态为 `awaiting_user_confirmation`。

阶段进入阻塞前必须先用 `record-recovery` 记录一次最新失败的恢复尝试；该尝试被 `block` 消费，解除阻塞后再次阻塞必须重新记录恢复结果。

任务画像选中的任意阶段都可以在用户明确确认后运行时跳过。跳过必须使用 CLI、当前阶段和 `--actor user`，并在 `stage.skipped` 事件中记录用户确认事实；不能手工改事件或快照：

```bash
pdh skip-stage TASK-1 S3 --reason "用户确认无需原型" --actor user --confirm-skip
```

S3 进入前，负责人应先评估页面影响。无页面改动，或仅在已有页面框架内新增简单字段且不改变结构、布局、核心交互、状态联动和视觉资产时，可由负责人自动跳过并记录评估类型：

```bash
pdh skip-stage TASK-1 S3 --actor agent:codex --auto-skip --assessment no-ui-change --reason "本次仅后端改动，无页面变化"
# 或：--assessment simple-existing-layout
```

已跳过阶段只能由用户明确撤销，使用 `unskip-stage`；该操作同样必须带 `--actor user --confirm-skip`。若阶段之后已有已完成阶段，还必须带 `--confirm-revoke-completed`，CLI 会重开后续已完成阶段、使旧证据失效，并在阶段重新完成后重新产生审批：

```bash
pdh unskip-stage TASK-1 S3 --reason "用户要求恢复原型阶段" --actor user --confirm-skip
# 有后续已完成阶段时：
pdh unskip-stage TASK-1 S3 --reason "用户确认撤销后续完成" --actor user --confirm-skip --confirm-revoke-completed
```

## Codex Adapter

项目级 Skill 位于：

```text
adapters/codex/skills/project-development-orchestrator
```

将其暴露到项目 `.agents/skills/` 后，Codex 会根据 Workspace、Preset 和任务状态编排当前阶段。

## 验证

```bash
npm test
npm run check
```


## Codex 生命周期 Hooks（第一版）

Hook 的定义、处理程序及安装器由本仓库维护。它们与编排 Skill 配合，复用任务的实际 Preset 和事件状态；不创建审批、不跳过或推进阶段、不把进程退出成功当成测试通过。此版本只支持 Codex，不改写已有任务、Preset 或其指纹。

`pdh setup` / `pdh workspace-init` 默认自动检测并按需安装全局 Hook，无需额外开关；所有已接入 Harness 的工作空间共用。原 `--hooks` 开关兼容为同一行为，不再额外安装项目级 Hook。

初始化返回结构化 `hooks.state`：

| 状态 | 行为 |
| --- | --- |
| `installed` | 缺少 Harness Hook，安装到用户级配置，保留第三方 Hook；按 `next` 提示在 Codex 审核信任 |
| `reused` | 已有完整安装，配置与安装清单均不重写，不自动升级或更换入口；版本不同或当前 Runtime 未登记时另行提示 |
| `conflict` | 自有条目被修改/删除、未登记的 Harness 条目、配置损坏等情况，保留原配置并提示人工核对 |
| `unavailable` | 目录或写入权限等问题导致无法接入，明确报告缺口，不误报安装成功 |
| `skipped` | 非 Codex Adapter，不读写 Codex 用户配置 |

Hook 冲突或安装失败不撤销已经完成的 Workspace 初始化；提示同时出现在 stderr 与返回的 `hooks.warning` 中，`--json` 的 stdout 保持纯 JSON。成功复用无需额外写权限；没有来源清单的已有 Harness 条目不会被自动认领。确认升级或调整入口后可显式管理：

```bash
pdh hooks install --global
pdh hooks doctor --global
pdh hooks update --global
pdh hooks uninstall --global
```

默认写入 `~/.codex/hooks.json`；设置了 `CODEX_HOME` 时使用该目录下的 `hooks.json`。这些命令无需在 Workspace 内执行。全局配置只注册一个通用入口，不固定 `--workspace`；每次从事件的会话 `cwd` 向上查找 `.harness/workspace.yaml`。未找到时返回空 JSON，不提示、不创建目录、不绑定任务；找到后读取该 Workspace 的配置，若 `runtime.home` 指向另一份已通过全局安装登记的 Runtime，则转交给它的 Hook 入口；未登记的 Runtime 只提示，不执行。可从目标 Runtime 显式执行 `hooks install --global` 完成登记，避免普通项目仅凭配置就执行任意脚本。旧 Runtime 未提供 Hook 入口时输出简短诊断，不自动升级或迁移。

子仓库、Workspace 内的 worktree 和以后新建的工作空间无需重复安装。位于 Workspace 外、且祖先目录没有标记的独立 worktree 不会被猜测关联；需要明确的 Workspace 接入或继续使用项目级入口。不会根据工具参数的 workdir 改变整个会话归属。

全局安装清单、备份和安装锁保存在 `<CODEX_HOME>/project-dev-harness/hooks/`；会话绑定与证据摘要仍位于各自 Workspace 的 `.harness/hooks/`，同一会话 ID 在不同 Workspace 内也不会混用任务。

兼容保留独立的项目级安装命令。需要显式固定某个 Workspace 时可用：

```bash
pdh hooks install --workspace /path/to/workspace
pdh hooks doctor --workspace /path/to/workspace
pdh hooks uninstall --workspace /path/to/workspace
# 项目级子目录入口仍可用 --target ./web
```

从项目级迁移到全局：先确认全局安装及 `doctor --global` 成功，再对旧 Workspace 执行 `hooks uninstall --workspace ...`；若曾使用 `--target`，对每个安装目标分别卸载。只移除安装清单中未被修改的 Harness 条目，保留第三方 Hook；不能把整个 `.codex/hooks.json` 覆盖或删除。不要同时保留全局和项目级的同一组 Harness Hook，否则 Codex 会合并执行。全局模式不修改 `config.toml`、其他工作空间或现有任务。

安装保留其他 Hook，重复安装不追加重复条目；更新/卸载只处理安装清单记录且未被修改的 Harness 条目。自有条目被手动修改或删除时拒绝覆盖，应先核对并恢复原条目。安装器使用锁和原子文件替换；异常遗留锁时，确认没有正在运行的相关进程后再清理。未登记而已存在的 Harness 条目不会被静默认领。

注册配置不等于已启用：在 Codex CLI `/hooks` 或桌面 Settings > Hooks 中审核信任，并在真实启动位置确认事件触发。`doctor` 检查本地配置，不推断 Codex 的信任状态、功能开关或托管策略。升级后先运行 `hooks update --global` / `doctor --global`，按 Codex 提示重新审核。

### 会话与任务绑定

任务初始化或恢复后，Codex 编排负责人必须先完成“绑定当前聊天 → 读取契约 → 核验已有授权 → 登记续跑终点 → 读回状态”，再开始阶段工作。具体执行规则见 [编排 Skill 的初始化或恢复流程](adapters/codex/skills/project-development-orchestrator/SKILL.md#当前聊天接入与自动续跑初始化恢复均执行)。`init` 本身不自动绑定聊天或推断授权范围；全局 Hook 的安装和信任也不等于自动续跑已登记。会话 ID 使用 Hook 或当前进程环境明确提供的真实值。

`SessionStart`（包括恢复、压缩后的启动）提供候选任务，不按最近更新时间自动选择。只有本聊天明确处理某任务时，按 Hook 提供的真实会话 ID 绑定：

```bash
pdh hooks bind TASK-1 --session SESSION-ID --workspace /path/to/workspace
pdh hooks context --session SESSION-ID --workspace /path/to/workspace --json
pdh hooks unbind --session SESSION-ID --workspace /path/to/workspace
```

切换任务须先解绑；不同会话分别绑定。会话辅助数据按 adapter/session 哈希隔离，不属于任务事件，不保存提示词、聊天原文、工具输出或凭据。不自动从父会话继承绑定。

### 行为与证据版本

- `SessionStart`、`UserPromptSubmit`：读取真实事件重建的状态及该任务绑定的阶段契约；状态变化时更新上下文。失配时提示恢复，不自动迁移或重建。
- `PreToolUse`：保护任务目录中的 `task.yaml` 和 `events.jsonl`，识别结构化编辑、patch 以及显式 shell 写入。合法 CLI 不受影响。shell 动态路径、脚本间接写入、交互 stdin 和不经 Hook 的工具不能完整覆盖，Hook 不是安全隔离边界。
- `PostToolUse` 在任务进入待确认或完成时提示状态。任务退出验收时，若有待核对的改动，会在当前会话提供汇总，不发送外部消息。
- `Stop`：检查一致性、证据缺口和代码摘要；未登记续跑授权时仅提示，登记后按下述规则判断是否继续。
- `Interrupt`：记录用户主动中断，独立于 Stop 锁；不阻止中断、不自动重启。

审查或测试完成、合法登记证据后，负责人显式建立代码摘要：

```bash
pdh hooks snapshot TASK-1 --session SESSION-ID --label review --workspace /path/to/workspace
pdh hooks snapshot TASK-1 --session SESSION-ID --label test --workspace /path/to/workspace
```

使用独立 worktree 时，必须传入每个实际工作仓库路径，例如 `--repository web=/path/to/workspace/.worktrees/TASK-1/web`。默认使用 Workspace 中该任务的仓库映射，不从自由文本分支证据猜测目录。

Workspace 外的 Codex 受管目录可显式传入真实绝对路径，但仅接受配置仓库的同源已登记 linked worktree：Git common-dir 必须相同，worktree 管理目录及 gitdir 反向指针必须匹配实际 Git 根目录。不以相同 origin URL 判定同源；独立 clone、其他仓库、子目录、失效/伪造登记或符号链接逃逸均被拒绝。未指定覆盖时不会自动搜索外部工作树，也不改变会话所属 Workspace、owner、Preset 或审批。校验兼容 Git 2.33，不依赖 `git worktree list --porcelain -z`。

review/test 摘要分别保存 HEAD、分支、暂存/未暂存 diff 和未跟踪文件内容的综合哈希，仅保存哈希，不保存 diff 或文件正文。摘要本身不证明测试或审查发生；若登记后才改代码再建立摘要，也不能证明旧证据适用于新代码。出现版本变化或无法完整读取时提示人工评估，不改写历史通过记录。Git 命令超时、超过 200 个未跟踪文件或摘要大小限制等情况不建立伪完整摘要；子模块内部变更需另行核验。

### 验收期间的代码变更

Codex 和 Antigravity 根据已绑定阶段的检查项和产物识别主流程测试、环境验收和方案文档阶段。连续验收期间，首次检测到代码变化只提醒一次。后续增改仓库会更新待核对范围。仓库无法读取或工作树登记失效时会单独提醒，相同异常去重。

退出验收、进入终审或交付时，Hook 重新对比当前代码，汇总仍需处理的仓库。运行 `pdh hooks context --session SESSION-ID` 可随时查看最新范围，不会消耗提醒。验收结束后，负责人按实际差异集中补审、复验受影响场景，登记证据后分别更新 review 和 test 摘要。仅更新测试摘要时，审查范围继续保留。Hook 不自动登记审查、测试通过或修改任务审批。

### Stop Hook 自动续跑

仅绑定任务不足以开启自动续跑。负责人应先核验真实用户指令、已有持久授权及本次工作范围，再登记本会话的授权终点与可定位来源；不因任务尚未完成就推断执行授权，无需用户重复批准已经明确授权的事项。

初始化或恢复时若仍有授权范围内工作，执行 enable 后必须用 status 核对任务 ID、`continuation.mode=enabled` 和 `through_stage`；CLI 失败或只完成安装检查不能报告续跑已登记。没有剩余授权工作不启用；等待用户决定时用 wait，用户暂停或范围结束时用 pause。收到新的真实用户输入后重新核对任务及授权，仍需推进时重新 enable 并读回状态，保留现有预算及阶段门禁。任务状态、真实 Stop 触发和应用信任状态分别核验，不以其中一项代替其余项。

```bash
pdh hooks continuation enable --session SESSION-ID --workspace /path/to/workspace \
  --through-stage S7 --authorization "本聊天用户要求完成 S7 验收，来源 message-id"
pdh hooks continuation status --session SESSION-ID --workspace /path/to/workspace
pdh hooks continuation wait --session SESSION-ID --workspace /path/to/workspace --reason "需要用户决定范围"
pdh hooks continuation pause --session SESSION-ID --workspace /path/to/workspace --reason "用户要求暂停或本次范围已完成"
```

`--through-stage` 必须为当前或后续已选阶段。只记录当前至终点的阶段范围及 Preset 指纹，契约变化或超过终点后不再续跑；阶段内还需负责人遵守真实授权的具体动作限制。CLI 只登记来源摘要，不验证其语义真实性，不产生新的业务、发布、数据库权限或用户审批。使用独立 worktree 时同样传 `--repository id=绝对路径`，否则首次启用只能观测 Workspace 默认仓库映射。同一次授权内可再次 enable 补充或更新观测路径：显式路径须为 Workspace 内可读取的 Git 根目录，或上文规定的同源已登记外部 linked worktree；未再次指定的仓库保留原 worktree，保留的外部路径在重新 enable 时也重新验证。每次快照和后续代码观测均重新验证身份，登记失效时不生成伪完整摘要、不回退共享 checkout 或把可用性变化算作进展。更新路径仅为新目标建立基线，不计为工作进展，原授权、已用轮数、无进展计数及总预算均保留；暂停后的重新启用仍遵守新用户输入要求。

正常 Stop 时，仅在任务为 `executing`、无开放阻塞或待审批、一致性校验通过、阶段位于授权范围内且通过开始阶段门禁时，返回原生 `decision: block` 和续跑原因。Codex 会据此生成续跑提示；提示明确沿用原授权，不能把它当成新的用户批准。任务完成、范围结束、计划模式、状态异常、缺少 turn_id 或明显正在询问用户时，正常结束回合。

用户点击停止触发 `Interrupt` 时写入独立中断标记，不等待慢的 Stop 检查；Stop 在检查前后及返回前核验该标记，不自动重启。所有新的真实 `UserPromptSubmit` 输入都会暂停旧续跑，包括“暂停”“取消”“进度询问”和新的任务指令；负责人核对新输入后按其实际授权重新登记 enable。Hook 自己生成的续跑提示用一次性哈希识别，不重置授权、预算或无进展计数。对话和提示正文均不持久化。

连续两次 Stop 观测不到代码、任务文档或阶段结果的实质变化，就暂停续跑并说明原因。事件编号、恢复日志、重复登记同值证据、工具调用次数和 Hook 自己的辅助文件不算进展。代码摘要排除 `.harness`、`.codex`，避免 Hook 写自己制造假进展；文档最多读取 200 项、8 MiB。任务结果、文档和各仓库分别保留最后一次可靠摘要；读取失败或超限时保留旧摘要，不用“未知”覆盖可靠内容，也不因可用性变化清零计数。恢复后与最后可靠内容比较：同内容恢复不算进展，确有可核实变化才计为进展。从未成功读取的部分首次可读时仅建立基线，不当成进展；其他可比较的可靠部分仍可独立证明进展。旧版单一摘要缓存首次运行会保守建立新基线，保留已消耗轮数和无进展计数，不把迁移算成进展。单次授权默认最多 20 轮自动续跑，可用 `--max-continuations 1–100` 设置；即使内容持续变化也有总限额。重复 enable 在同一用户请求内复用原计数，不清空预算、不扩大范围；预算耗尽、无进展或主动暂停后，必须观察到新的真实用户输入且负责人核验其继续授权，才可重新启用。达到限额或无进展时只暂停会话续跑，不伪造 Harness block、不改任务状态、不删除历史通过事实。

进展摘要是程序可核验的内容变化，并不证明业务结果正确；最终验收仍由阶段证据与执行者判断。`Stop` 只处理正常结束回合，不负责恢复应用退出、模型/API 故障或额度限制。新增 `Interrupt` 注册后需按 Codex 提示审核信任；`setup` 仍遵循已有全局配置只读复用，升级请显式执行 `hooks update --global`。

### 失败与并发

Hook 失败输出简短诊断。状态文件保护仅对明确识别到的直接写入返回 deny。关键门禁仍由 Runtime 和发布入口执行。

同一会话的写入使用独占锁。遇到占用时，Hook 逐步延长重试间隔，最多等待 3 秒。超时保留持有者的锁，已执行的操作不会被重放。不同会话互不等待，安装锁仍在冲突时立即返回。每次核验最多并行读取 3 个仓库，审查和测试使用相同仓库路径时共用本次读取结果。摘要应在代码稳定后建立，若遇并发写入应重新核验。

协议依据：[Codex Hooks](https://learn.chatgpt.com/docs/hooks)。源码中 `src/hooks/` 是公共处理层，`adapters/codex/hooks/` 封装 Codex 配置和返回格式。

### 总控批次 Stop 门禁

多任务总控可显式使用 `hooks batch bind --batch <批次配置> --checker <coordination.rb> --session <真实总控ID> --authorization <真实来源>`；绑定在原workspace内，须匹配批次总控。不会自动绑定普通聊天、fork会话或现存批次。`hooks batch context|status|observe|pause|resume`管理该绑定；不写owner Harness。总控新输入触发回复引用登记，Stop调用协调脚本检查闭环；每次真实用户输入最多纠正2次，Interrupt优先，超限明确告警。推荐和审批语义仍由模型及真实用户核验。完整契约见 parallel-development-coordinator 的 `references/coordinator-stop-hook.md`。

联动回归：`COORDINATION_CHECKER=<skill>/scripts/coordination.rb node --test test/coordinator-hook.test.js`（未提供checker时显式skip，不冒充已联测）。

### 项目组件原型补丁（3.3.1 / 3.4.1）

S3 默认绑定 `web-prototype-design`：按目标项目原技术栈直接复用现有组件、样式及准确资产，用隔离模拟数据生成可运行原型，交付源码/引用版本清单、启动命令和路由，经真实浏览器评审后等待原有 prototype 确认。S3允许原型代码，S4才实施正式产品功能、真实接口及后端逻辑；原型入口不得进入生产构建，原型通过不替代S7真实页面验收。

3.3.1保持3.3.0阶段/检查/审批模型；3.4.1保持3.4.0主流程测试模型。沿用现有原型证据ID，不新增阶段或门禁，不改变Runtime版本。旧Preset目录保留且不原地修改；既有任务不自动迁移，Workspace只改变新任务默认值时保留preset.path。

### 审查无遗留自动推进（3.3.2 / 3.4.2）

S5取消固定的code_review人工审批，S5与S7A新增review_clean检查。最终独立复审收敛、所有级别的有效发现均已解决且没有未裁定发现，报告及其他检查齐全后直接进入下一阶段。仅P0/P1清零或达到轮数上限不足以通过；有遗留问题继续修复，确需用户取舍时请求决定。执行者核验报告语义和证据，CLI校验声明的检查及产物，不能自动识别报告中隐藏的遗留。方案、原型及适用的主流程测试审批保持原规则。

旧Preset指纹与任务事件保持不变，已有任务必须明确授权后通过migrate-preset迁移；已完成S5/S7A的任务须先核验真实历史报告并合法补齐review_clean证据，不能凭旧passed检查或迁移成功冒充无遗留。保留code_review审批目录以兼容历史记录，显式登记的待审批不会自动消失。
