---
name: project-development-orchestrator
description: 按 Project Dev Harness 的 Workspace、Preset 和任务状态初始化、恢复、编排与监督项目研发任务。用户要求开始、继续、恢复或完成一个受 Harness 管理的需求开发、Bug 修复、热修复、代码审查、测试交付或完整研发流程时使用；读取 task.yaml 和 Preset Skill Map 确定当前阶段，结合当前可用 Skills 与仓库内审查规范执行工作，并通过 dev-harness 记录事件和校验门禁。
---

# 项目研发流程编排

使用 Codex 负责推理与执行，使用 Workspace 选择产品，使用 Preset 定义阶段和门禁，使用 `dev-harness` 保存事件与状态。不要依赖聊天历史恢复任务。

## 定位运行环境

1. 向上查找 `.harness/workspace.yaml`。
2. 读取 `runtime.home`，定位 `<runtime-home>/bin/dev-harness.mjs`。
3. 确认 `adapter.type` 为 `codex`。
4. 运行 `preset-status`，确认当前 Preset 可加载。
5. 只使用当前会话已列出的 Skills；Preset Skill Map 中不存在或当前不可用的 Skill，改为手动执行对应阶段要求。

## 初始化或恢复

新任务先从 Workspace 产品文件选择产品，再从 Preset 选择任务画像：

```bash
node <runtime-home>/bin/dev-harness.mjs init <task-id> \
  --name <task-name> \
  --product <product> \
  --profile <profile> \
  --workspace <workspace-root> \
  --actor agent:codex
```

已有任务先运行：

```bash
node <runtime-home>/bin/dev-harness.mjs status <task-id> --workspace <workspace-root>
node <runtime-home>/bin/dev-harness.mjs preset-status <task-id> --workspace <workspace-root>
```

`preset_valid` 为 false 时不得推进。任务尚未绑定时，只有用户明确同意后才能执行 `bind-preset --actor user`；指纹变化时，只有用户明确同意后才能执行 `migrate-preset --actor user --note <reason>`。

## 阶段循环

1. 读取 `current_stage`、阶段状态、审批、阻塞项和缺失证据。
2. 从 Workspace 指定的 Preset 读取 `skill_map_file`，获取当前阶段的说明和建议 Skills。
3. 阶段为 `pending` 时调用 `start-stage --actor agent:codex`。
4. 使用当前可用的适用 Skill 或手动流程完成工作。
5. 使用 `record-artifact`、`record-check` 登记摘要证据；不要保存原始敏感输出。
6. 调用 `complete-stage --actor agent:codex`。
7. 门禁失败时补齐真实证据，不跳过、不手工修改事件或快照。
8. 遇到审批或阻塞立即暂停；恢复后重新读取状态。

## 仓库级循环代码审查

当前阶段的 Skill Map 包含 `review` 时：

1. 运行 `review-config <task-id> --stage <stage> --json`，不要用无边界文件搜索替代。
2. 使用 `controller_skill` 作为循环控制器，把每个仓库的 `review_skills` 和 `max_fix_rounds` 交给它；分支确认、快照、finding 确认、修复、验证和干净复审全部遵循该控制 Skill，不在本 Skill 重复定义。
3. 对 `review_skills` 中带 `path` 的仓库 Skill 完整读取其内容和直接引用规范；不安装到全局。Skill 存在但无法读取或规则冲突时暂停，不静默回退。
4. 等待控制 Skill 完成其强制预检确认和循环审查。多仓库分别使用各自的审查 Skills，每一轮及最终复审保持不变。
5. 审查完成后登记 `code_review_report` 和 `code_review=passed`，完成阶段并等待 Harness 的 `code_review` 用户审批；未批准前不得进入测试阶段。

## 审批与安全

- 只有用户明确确认后，才能记录 `approve ... --actor user`。
- Preset 事件、审批事件不能替代发布、生产数据、破坏性操作或外部系统的真实授权。
- 事件只记录已经发生的事实、摘要、相对路径、URL 和检查结果。
- 不保存 API Key、Token、Cookie、验证码、完整终端输出、系统提示词或思维过程。
- `task.yaml` 是生成文件。发现不一致时先运行 `validate`，再运行 `rebuild`，不得手工编辑。

## 完成

完成前运行 `validate` 和 `trace`。最终报告任务、Workspace、Preset 版本、产品、画像、已完成与跳过阶段、审批、证据和剩余风险；将“已登记证据”和“已向外部系统重新验证”明确区分。
