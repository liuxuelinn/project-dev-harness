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

`setup` 默认使用当前目录、内置 `senguo-3.3.0` Preset 和 Codex Adapter，并自动推导工作空间名称、产品名称和仓库映射，无需手工创建 `.harness`。旧 Workspace 不会自动迁移。

命令会自动完成：

- 创建 `.harness/workspace.yaml`、`.harness/products.yaml` 和任务存储目录；
- 将当前 Runtime 与所选 Preset 写入工作空间配置；
- 自动发现项目根仓库或一级子目录中的 Git 仓库；
- 创建默认产品，并关联发现到的全部仓库；
- 为 Codex 创建 `project-development-orchestrator` Skill 链接；
- 创建或安全追加带边界标记的 `AGENTS.md` 接入说明；
- Codex Adapter 自动检测全局 Hook：缺失则安装，完整已有安装只读复用，冲突则保留原配置并提示。

非 Git 目录或需要显式控制仓库 ID 时，可使用完整参数；`pdh workspace-init` 与 `pdh setup` 等价：

```bash
pdh workspace-init \
  --workspace /path/to/project \
  --name producer-suite \
  --preset senguo-3.3.0 \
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

仓库内置 `presets/senguo-3.3.0` 作为新 Workspace 默认发行配置；保留 `presets/senguo`（3.1.0）和 `presets/senguo-3.2.0` 供既有任务恢复，显式 `--preset senguo` 仍可选择旧版。核心测试使用独立的中性 Preset。

3.3.0 的 S2 按 `demand-analysis-investigator` → `requirement-implementation-plan` → `test-case-design` 执行。先生成并登记 `需求说明.md`（`requirement_document`），再以它为输入生成并登记 `需求实现方案.md`（`implementation_plan`）；需求说明重新登记后，较早的方案登记失效。CLI拒绝倒序登记，并在S2结束时重新检查两份独立Markdown文件实际存在、非空且位于任务文档目录，拒绝URL替代、空文件、重复inode和越界链接。`plan` 审批必须在完整展示两份文档正文并获得用户明确确认后执行 `approve <task> plan --actor user --confirm-content`；CLI记录两份文件的 SHA-256，后续阶段发现内容变化会要求重新确认。文件检查不证明内容正确，审批也不能用局部范围或数据库确认替代完整文档确认。

需要让旧Workspace中的新任务使用新版时，增加可选的 `new_task_preset: {path: /absolute/path/to/presets/senguo-3.3.0}`，保留原 `preset.path`。新任务在创建事件中固定Preset路径；已有记录路径的任务按其路径读取，旧事件未记录路径则沿用Workspace原preset。`stage-contract <stage> --task <task-id>`读取对应任务契约，无task时展示新任务默认契约。不能把新默认值当成旧任务迁移或历史证据通过。

`file_validation: {filename: 需求说明.md}` 和 `requires_artifacts: [requirement_document]` 是Evidence Catalog的可选通用产物约束；没有这些字段的旧Preset与自定义Preset保持原行为。显式迁移仍需真实用户授权，可用 `migrate-preset <task> --preset <target-path> --actor user --note <reason>`，并核对已完成阶段的新文件门禁；不可合法补齐时保留原绑定。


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
- `PostToolUse`：仅在任务进入待用户确认或完成时提供界面提示，不发送外部消息、不运行系统通知命令。
- `Stop`：检查一致性、证据缺口和代码摘要；未登记续跑授权时仅提示，登记后按下述规则判断是否继续。
- `Interrupt`：记录用户主动中断，独立于 Stop 锁；不阻止中断、不自动重启。

审查或测试完成、合法登记证据后，负责人显式建立代码摘要：

```bash
pdh hooks snapshot TASK-1 --session SESSION-ID --label review --workspace /path/to/workspace
pdh hooks snapshot TASK-1 --session SESSION-ID --label test --workspace /path/to/workspace
```

使用独立 worktree 时，必须传入每个实际工作仓库路径，例如 `--repository web=/path/to/workspace/.worktrees/TASK-1/web`。默认使用 Workspace 中该任务的仓库映射，不从自由文本分支证据猜测目录。

review/test 摘要分别保存 HEAD、分支、暂存/未暂存 diff 和未跟踪文件内容的综合哈希，仅保存哈希，不保存 diff 或文件正文。摘要本身不证明测试或审查发生；若登记后才改代码再建立摘要，也不能证明旧证据适用于新代码。出现版本变化或无法完整读取时提示人工评估，不改写历史通过记录。Git 命令超时、超过 200 个未跟踪文件或摘要大小限制等情况不建立伪完整摘要；子模块内部变更需另行核验。

### Stop Hook 自动续跑

仅绑定任务不足以开启自动续跑。负责人应先核验真实用户指令、已有持久授权及本次工作范围，再登记本会话的授权终点与可定位来源；不因任务尚未完成就推断执行授权，无需用户重复批准已经明确授权的事项。

```bash
pdh hooks continuation enable --session SESSION-ID --workspace /path/to/workspace \
  --through-stage S7 --authorization "本聊天用户要求完成 S7 验收，来源 message-id"
pdh hooks continuation status --session SESSION-ID --workspace /path/to/workspace
pdh hooks continuation wait --session SESSION-ID --workspace /path/to/workspace --reason "需要用户决定范围"
pdh hooks continuation pause --session SESSION-ID --workspace /path/to/workspace --reason "用户要求暂停或本次范围已完成"
```

`--through-stage` 必须为当前或后续已选阶段。只记录当前至终点的阶段范围及 Preset 指纹，契约变化或超过终点后不再续跑；阶段内还需负责人遵守真实授权的具体动作限制。CLI 只登记来源摘要，不验证其语义真实性，不产生新的业务、发布、数据库权限或用户审批。使用独立 worktree 时同样传 `--repository id=绝对路径`，否则首次启用只能观测 Workspace 默认仓库映射。同一次授权内可再次 enable 补充或更新观测路径：显式路径须为 Workspace 内可读取的 Git 根目录，未再次指定的仓库保留原 worktree。更新路径仅为新目标建立基线，不计为工作进展，原授权、已用轮数、无进展计数及总预算均保留；暂停后的重新启用仍遵守新用户输入要求。

正常 Stop 时，仅在任务为 `executing`、无开放阻塞或待审批、一致性校验通过、阶段位于授权范围内且通过开始阶段门禁时，返回原生 `decision: block` 和续跑原因。Codex 会据此生成续跑提示；提示明确沿用原授权，不能把它当成新的用户批准。任务完成、范围结束、计划模式、状态异常、缺少 turn_id 或明显正在询问用户时，正常结束回合。

用户点击停止触发 `Interrupt` 时写入独立中断标记，不等待慢的 Stop 检查；Stop 在检查前后及返回前核验该标记，不自动重启。所有新的真实 `UserPromptSubmit` 输入都会暂停旧续跑，包括“暂停”“取消”“进度询问”和新的任务指令；负责人核对新输入后按其实际授权重新登记 enable。Hook 自己生成的续跑提示用一次性哈希识别，不重置授权、预算或无进展计数。对话和提示正文均不持久化。

连续两次 Stop 观测不到代码、任务文档或阶段结果的实质变化，就暂停续跑并说明原因。事件编号、恢复日志、重复登记同值证据、工具调用次数和 Hook 自己的辅助文件不算进展。代码摘要排除 `.harness`、`.codex`，避免 Hook 写自己制造假进展；文档最多读取 200 项、8 MiB。任务结果、文档和各仓库分别保留最后一次可靠摘要；读取失败或超限时保留旧摘要，不用“未知”覆盖可靠内容，也不因可用性变化清零计数。恢复后与最后可靠内容比较：同内容恢复不算进展，确有可核实变化才计为进展。从未成功读取的部分首次可读时仅建立基线，不当成进展；其他可比较的可靠部分仍可独立证明进展。旧版单一摘要缓存首次运行会保守建立新基线，保留已消耗轮数和无进展计数，不把迁移算成进展。单次授权默认最多 20 轮自动续跑，可用 `--max-continuations 1–100` 设置；即使内容持续变化也有总限额。重复 enable 在同一用户请求内复用原计数，不清空预算、不扩大范围；预算耗尽、无进展或主动暂停后，必须观察到新的真实用户输入且负责人核验其继续授权，才可重新启用。达到限额或无进展时只暂停会话续跑，不伪造 Harness block、不改任务状态、不删除历史通过事实。

进展摘要是程序可核验的内容变化，并不证明业务结果正确；最终验收仍由阶段证据与执行者判断。`Stop` 只处理正常结束回合，不负责恢复应用退出、模型/API 故障或额度限制。新增 `Interrupt` 注册后需按 Codex 提示审核信任；`setup` 仍遵循已有全局配置只读复用，升级请显式执行 `hooks update --global`。

### 失败与并发

Hook 失败输出简短诊断，不自动批准或伪造成功。状态文件保护只在明确识别到直接写入时返回 deny，其他异常按提示排查；关键门禁仍由 Runtime 和发布入口执行。安装和同会话辅助状态使用独占锁，Hook 不并发写任务事件。多仓库摘要为顺序读取，不是文件系统事务快照，必须在代码稳定后建立，后续有并发写入应重新核验。

协议依据：[Codex Hooks](https://learn.chatgpt.com/docs/hooks)。源码中 `src/hooks/` 是公共处理层，`adapters/codex/hooks/` 封装 Codex 配置和返回格式。
