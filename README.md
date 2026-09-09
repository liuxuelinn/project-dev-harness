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

`setup` 默认使用当前目录、内置 `senguo-3.2.0` Preset 和 Codex Adapter，并自动推导工作空间名称、产品名称和仓库映射，无需手工创建 `.harness`。旧 Workspace 不会自动迁移。

命令会自动完成：

- 创建 `.harness/workspace.yaml`、`.harness/products.yaml` 和任务存储目录；
- 将当前 Runtime 与所选 Preset 写入工作空间配置；
- 自动发现项目根仓库或一级子目录中的 Git 仓库；
- 创建默认产品，并关联发现到的全部仓库；
- 为 Codex 创建 `project-development-orchestrator` Skill 链接；
- 创建或安全追加带边界标记的 `AGENTS.md` 接入说明。

非 Git 目录或需要显式控制仓库 ID 时，可使用完整参数；`pdh workspace-init` 与 `pdh setup` 等价：

```bash
pdh workspace-init \
  --workspace /path/to/project \
  --name producer-suite \
  --preset senguo-3.2.0 \
  --repository mobile=./mobile \
  --repository admin=./admin \
  --repository backend=./backend \
  --product suite \
  --product-name "Product suite"
```

已有 `workspace.yaml` 或 `products.yaml` 时命令拒绝覆盖。使用 `--no-agents` 可跳过 `AGENTS.md` 写入；非 `codex` Adapter 不创建 Codex Skill 链接。

## Preset

Preset 目录包含：

```text
preset.yaml
stages.yaml
task-profiles.yaml
skill-map.yaml
evidence-catalog.yaml
```

仓库内置 `presets/senguo-3.2.0` 作为新 Workspace 默认发行配置；保留 `presets/senguo`（3.1.0）供既有任务恢复，显式 `--preset senguo` 仍可选择旧版。核心测试使用独立的中性 Preset。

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
record-artifact / record-check / approve
preset-status / bind-preset / migrate-preset
stage-contract
review-config
```

已被任务画像选中的阶段默认不能运行时跳过。Preset 可对特定阶段声明 `allow_user_skip: true`；这类阶段也只能由用户明确确认后执行：

```bash
pdh skip-stage TASK-1 S3 --reason "用户确认无需原型" --actor user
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
