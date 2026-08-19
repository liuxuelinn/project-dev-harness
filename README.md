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

## Preset

Preset 目录包含：

```text
preset.yaml
stages.yaml
task-profiles.yaml
skill-map.yaml
```

仓库内置 `presets/senguo`，作为森果研发流程发行配置；核心测试使用独立的中性 Preset。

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
review-config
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
