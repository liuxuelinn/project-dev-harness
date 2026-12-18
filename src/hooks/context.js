import fs from 'node:fs/promises'
import path from 'node:path'
import { loadRuntimeConfig } from '../workflow/config.js'
import { loadTask } from '../workspace/store.js'
import { presetMatches } from '../workflow/gates.js'
import { assertTaskId } from '../workspace/paths.js'
import { atomicJson, digest, readJson, safeDirectory, withSessionLock } from './storage.js'
import { invariant } from '../errors.js'

export function sessionFile(workspace, adapter, session) {
  invariant(typeof session === 'string' && session.length > 0 && session.length <= 512, '必须提供有效 --session。', 'HOOK_SESSION_REQUIRED')
  return path.join(workspace.root, '.harness', 'hooks', 'sessions', `${digest(`${adapter}:${session}`)}.json`)
}

export async function readBoundTask(engine, workspace, taskId) {
  const loaded = await loadTask(workspace, assertTaskId(taskId), engine.validators)
  const presetPath = loaded.state.preset?.path
    ? path.resolve(workspace.root, loaded.state.preset.path) : workspace.presetPath
  const config = await loadRuntimeConfig(engine, { ...workspace, presetPath })
  return { ...loaded, config, presetValid: presetMatches(config, loaded.state) }
}

export async function bindSession(engine, workspace, adapter, session, taskId) {
  const file = sessionFile(workspace, adapter, session)
  await readBoundTask(engine, workspace, taskId)
  return withSessionLock(workspace.root, file, async () => {
    await safeDirectory(workspace.root, path.dirname(file))
    const existing = await readJson(file)
    invariant(!existing || existing.task_id === taskId, '会话已绑定其他任务；请先 hooks unbind，再绑定。', 'HOOK_BINDING_CONFLICT')
    await atomicJson(file, existing ?? { schema_version: 1, task_id: taskId, adapter })
    return { bound: true, task_id: taskId, adapter }
  })
}

export async function unbindSession(workspace, adapter, session) {
  const file = sessionFile(workspace, adapter, session)
  return withSessionLock(workspace.root, file, async () => {
    await fs.rm(file, { force: true })
    return { bound: false }
  })
}

export async function candidateContext(engine, workspace, session, adapter = 'codex') {
  const entries = await fs.readdir(workspace.taskStore, { withFileTypes: true })
  const candidates = []
  // Bound the startup work; never choose the most recently updated task.
  for (const entry of entries.filter((item) => item.isDirectory()).slice(0, 100)) {
    try {
      const { state } = await loadTask(workspace, entry.name, engine.validators)
      if (state.status === 'active') candidates.push(`${state.task_id} (${state.current_stage})`)
    } catch { /* One damaged task must not prevent ordinary chat. */ }
    if (candidates.length === 10) break
  }
  const adapterFlag = adapter === 'codex' ? '' : ` --adapter ${adapter}`
  return `Project Dev Harness：当前会话尚未绑定任务，不自动选择任务或限制普通聊天。\n候选：${candidates.join('、') || '无进行中任务'}。\n仅在本聊天明确处理某任务时，使用 hooks bind <task>${adapterFlag} --session ${JSON.stringify(session)} --workspace ${JSON.stringify(workspace.root)}。绑定后调用 hooks context${adapterFlag} --session <同一ID> 获取契约。用户已授权持续推进时，按真实授权来源与阶段终点登记 hooks continuation enable${adapterFlag}；没有对应授权则不登记。不要因本次提示新建任务。`
}

export function taskContext(loaded, adapter = 'codex') {
  const { state, config, presetValid, projectionMatches } = loaded
  const definition = config.stages.find((item) => item.id === state.current_stage)
  const mapping = config.preset.skillMap[state.current_stage]
  const missingArtifacts = (definition?.required_artifacts ?? []).filter((type) => !state.artifacts.some((item) => item.stage === state.current_stage && item.type === type && !item.invalidated))
  const missingChecks = (definition?.required_checks ?? []).filter((name) => [...state.checks].reverse().find((item) => item.stage === state.current_stage && item.name === name && !item.invalidated)?.result !== 'passed')
  const pending = Object.entries(state.approvals).filter(([, item]) => item.status === 'pending').map(([name]) => name)
  const blockers = state.blockers.filter((item) => item.status === 'open').map((item) => item.id)
  const adapterFlag = adapter === 'codex' ? '' : ` --adapter ${adapter}`
  return [
    `Project Dev Harness：${state.task_id}；状态=${state.task_status ?? state.status}；阶段=${state.current_stage ?? '已结束'}。`,
    `Preset=${config.preset.version}，绑定匹配=${presetValid}；投影一致=${projectionMatches}。`,
    !presetValid || !projectionMatches ? '状态异常：停止依赖该状态的推进，按 CLI 和编排技能恢复；不要自动迁移或重建。' : '',
    `文档目录=${state.document_dir}；待审批=${pending.join(', ') || '无'}；开放阻塞=${blockers.join(', ') || '无'}。`,
    `当前缺少产物=${missingArtifacts.join(', ') || '无'}；尚未通过检查=${missingChecks.join(', ') || '无'}。`,
    mapping && presetValid && projectionMatches ? `当前技能=${mapping.skills.join(', ')}。阶段说明：${mapping.instructions.slice(0, 1600)}` : '',
    `需要自动续跑时，负责人依据已核验的用户指令调用 hooks continuation enable${adapterFlag} --session <当前会话ID> --through-stage <授权终点> --authorization <可定位来源>；不能从任务未完成推断授权。新用户输入会暂停旧续跑，重新核对指令后才恢复；询问用户前登记 continuation wait。`,
    `遵循任务实际阶段契约与既有授权。Hook 不批准、不跳过、不推进阶段、不登记通过。审查/测试证据登记后，用 hooks snapshot <task>${adapterFlag} --session <当前会话ID> --label review|test 保存对应代码摘要；使用独立 worktree 时为每个相关仓库传 --repository id=绝对路径。`,
  ].filter(Boolean).join('\n')
}
