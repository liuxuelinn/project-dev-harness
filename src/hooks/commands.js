import path from 'node:path'
import fs from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { invariant } from '../errors.js'
import { optionValues, optionalOption, requireOption, requirePositional } from '../cli/args.js'
import { loadWorkspaceConfig } from '../workflow/config.js'
import { findWorkspaceRoot } from '../workspace/paths.js'
import { validateCommand } from '../cli/commands.js'
import { codexContext, codexDeny, HOOK_VERSION } from '../../adapters/codex/hooks/config.js'
import { atomicJson, digest, inside, readJson, withLock } from './storage.js'
import { bindSession, candidateContext, readBoundTask, sessionFile, taskContext, unbindSession } from './context.js'
import { changedRepositories, fingerprints, repositoryPaths, validateRepositoryPaths } from './evidence.js'
import { installedRuntime, manageHooks } from './install.js'
import { configureContinuation, continuationDecision, interruptVersion, markInterrupted, observePrompt } from './continuation.js'
import { coordinatorCommand, dispatchCoordinator } from './coordinator.js'
import { guardStateFiles } from './policy.js'

async function readInput(stream) {
  let source = ''
  for await (const chunk of stream) {
    source += chunk
    invariant(Buffer.byteLength(source) <= 1024 * 1024, 'Hook 输入超过 1 MiB。', 'HOOK_INPUT_INVALID')
  }
  const input = JSON.parse(source)
  invariant(input && typeof input === 'object' && !Array.isArray(input), 'Hook 输入必须为对象。', 'HOOK_INPUT_INVALID')
  return input
}

export async function dispatchHook(engine, workspace, input) {
  const event = input.hook_event_name
  if (!['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Interrupt'].includes(event)) return {}
  if (event === 'PreToolUse') {
    const denial = await guardStateFiles(workspace, input)
    return denial ? codexDeny(denial) : {}
  }
  const session = input.session_id
  const file = sessionFile(workspace, 'codex', session)
  const existing = await readJson(file)
  if (!existing) return event === 'SessionStart' ? codexContext(event, await candidateContext(engine, workspace, session)) : {}
  if (event === 'Interrupt') { await markInterrupted(workspace, session); return {} }
  return withLock(workspace.root, file, async () => {
    const saved = await readJson(file)
    if (!saved) return {}
    if (saved.role === 'coordinator') return dispatchCoordinator(workspace, saved, input, file)
    const loaded = await readBoundTask(engine, workspace, saved.task_id)
    const { state } = loaded
    const messages = []
    if (event === 'UserPromptSubmit') {
      const enabled = saved.continuation?.mode === 'enabled'
      observePrompt(saved, input)
      if (enabled && saved.continuation.mode === 'paused') messages.push('Harness：新的用户输入已暂停旧的自动续跑；先核对本次指令，仅在仍授权推进时重新登记 continuation enable。')
    }
    if (event === 'SessionStart' || (event === 'UserPromptSubmit' && (saved.context_event !== state.last_event_id || saved.context_version !== HOOK_VERSION))) {
      saved.context_event = state.last_event_id
      saved.context_version = HOOK_VERSION
      messages.push(`当前 Hook 会话 ID=${JSON.stringify(session)}。\n${taskContext(loaded)}`)
    }
    const status = state.task_status ?? state.status
    if (['PostToolUse', 'Stop'].includes(event)) {
      if (saved.notified_status !== status && ['awaiting_user_confirmation', 'completed'].includes(status)) messages.push(`Harness ${state.task_id} 状态变化：${status}。请按真实状态处理或向用户报告。`)
      saved.notified_status = status
    }
    if (event === 'Stop') {
      for (const snapshot of Object.values(saved.snapshots ?? {})) {
        const current = await fingerprints(workspace, snapshot.repositories)
        const changed = changedRepositories(snapshot.fingerprints, current)
        const warning = changed.length ? `Harness：${snapshot.label} 代码摘要已变化或无法核验：${changed.join(', ')}。原摘要不再代表当前代码；评估受影响审查/测试，不自动撤销历史事件。` : ''
        if (warning && snapshot.drift_warning !== digest(warning)) messages.push(warning)
        snapshot.drift_warning = warning ? digest(warning) : null
      }
      try {
        await validateCommand({ workspace, config: loaded.config }, [state.task_id])
        saved.validation_error = null
      } catch (error) {
        const code = error.code ?? 'VALIDATION_FAILED'
        if (saved.validation_error !== code) messages.push(`Harness 一致性检查未通过：${code}。运行 validate 查看原因；Hook 不自动修复。`)
        saved.validation_error = code
      }
      const summary = taskContext(loaded).split('\n').filter((line) => line.startsWith('当前缺少产物='))[0]
      if (summary && summary !== '当前缺少产物=无；尚未通过检查=无。' && saved.missing_summary !== summary) messages.push(`Harness ${state.task_id}：${summary}`)
      saved.missing_summary = summary
    }
    const decision = event === 'Stop' ? await continuationDecision(workspace, loaded, saved, input) : {}
    await atomicJson(file, saved)
    if (decision.decision === 'block' && await interruptVersion(workspace, session) !== saved.continuation.interrupt_version) return {}
    const output = codexContext(event, messages.join('\n'))
    if (decision.systemMessage) output.systemMessage = [output.systemMessage, decision.systemMessage].filter(Boolean).join('\n')
    if (decision.decision) Object.assign(output, { decision: decision.decision, reason: decision.reason })
    return output
  })
}

export async function hooksCommand(engine, positional, options, environment = {}) {
  const action = requirePositional(positional, 0, 'Hook 子命令')
  const adapter = optionalOption(options, 'adapter', 'codex')
  invariant(adapter === 'codex', '第一版 Hook 仅支持 Codex。', 'HOOK_ADAPTER_UNSUPPORTED')
  if (options.global && ['install', 'update', 'uninstall', 'doctor'].includes(action)) {
    return manageHooks({ toolRoot: engine.toolRoot, codexHome: environment.codexHome }, action, options)
  }
  let input
  if (action === 'dispatch') input = await readInput(environment.stdin ?? process.stdin)
  let root
  if (action === 'dispatch' && !options.workspace) {
    // Use the event's session cwd, never the launcher's cwd or a tool workdir.
    if (typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd)) return {}
    try { root = await findWorkspaceRoot(input.cwd) }
    catch (error) { if (error.code === 'WORKSPACE_NOT_FOUND') return {}; throw error }
  } else {
    root = await findWorkspaceRoot(environment.cwd ?? process.cwd(), optionalOption(options, 'workspace'))
  }
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  if (['install', 'update', 'uninstall', 'doctor'].includes(action)) return manageHooks({ workspace, toolRoot: engine.toolRoot }, action, options)
  if (action === 'dispatch') {
    if (await fs.realpath(workspace.runtimeHome) !== await fs.realpath(engine.toolRoot)) {
      invariant(await installedRuntime(environment.codexHome, workspace.runtimeHome),
        'Workspace Runtime 未经过全局安装登记；请先从该 Runtime 执行 hooks install --global。', 'HOOK_RUNTIME_UNREGISTERED')
      const stdout = await new Promise((resolve, reject) => {
        const child = execFile(process.execPath,
        [path.join(workspace.runtimeHome, 'bin', 'dev-harness.mjs'), 'hooks', 'dispatch', '--adapter', adapter, '--workspace', root],
        { timeout: 8000, maxBuffer: 1024 * 1024 }, (error, stdout) => error ? reject(error) : resolve(stdout))
        child.stdin.on('error', () => {})
        child.stdin.end(JSON.stringify(input))
      })
      return JSON.parse(stdout)
    }
    return dispatchHook(engine, workspace, input)
  }
  const session = requireOption(options, 'session')
  if (action === 'batch') return coordinatorCommand(workspace, positional, options)
  if (action === 'bind') return bindSession(engine, workspace, adapter, session, requirePositional(positional, 1, 'task'))
  if (action === 'unbind') return unbindSession(workspace, adapter, session)
  const file = sessionFile(workspace, adapter, session)
  const saved = await readJson(file)
  invariant(saved, '会话尚未绑定任务。', 'HOOK_SESSION_UNBOUND')
  invariant(saved.role !== 'coordinator', '总控请使用 hooks batch 子命令。', 'HOOK_BINDING_CONFLICT')
  if (action === 'context') return { context: taskContext(await readBoundTask(engine, workspace, saved.task_id)) }
  if (action === 'continuation') {
    return withLock(workspace.root, file, async () => {
      const current = await readJson(file)
      invariant(current?.task_id === saved.task_id, '会话绑定已变化。', 'HOOK_BINDING_CONFLICT')
      const loaded = await readBoundTask(engine, workspace, current.task_id)
      if (positional[1] === 'enable') {
        const overridden = new Set(optionValues(options, 'repository').map((spec) => String(spec).split('=')[0]))
        const retainedExternal = Object.fromEntries(Object.entries(current.continuation?.repositories ?? {})
          .filter(([id, directory]) => !overridden.has(id) && !inside(workspace.root, directory)))
        await validateRepositoryPaths(workspace, retainedExternal)
      }
      const result = await configureContinuation(workspace, loaded, current, session, requirePositional(positional, 1, '续跑操作'), options)
      if (positional[1] !== 'status') await atomicJson(file, current)
      return result
    })
  }
  if (action === 'snapshot') {
    const taskId = requirePositional(positional, 1, 'task')
    invariant(taskId === saved.task_id, '不能为其他任务写入当前会话摘要。', 'HOOK_BINDING_CONFLICT')
    const label = requireOption(options, 'label')
    invariant(['review', 'test'].includes(label), '--label 只能是 review 或 test。', 'HOOK_LABEL_INVALID')
    return withLock(workspace.root, file, async () => {
      const current = await readJson(file)
      invariant(current?.task_id === taskId, '会话绑定已变化。', 'HOOK_BINDING_CONFLICT')
      const { state } = await readBoundTask(engine, workspace, taskId)
      const specs = optionValues(options, 'repository').map(String)
      const repositories = repositoryPaths(workspace, state, specs)
      await validateRepositoryPaths(workspace, Object.fromEntries(specs.map((spec) => {
        const id = spec.slice(0, spec.indexOf('='))
        return [id, repositories[id]]
      })))
      const hashes = await fingerprints(workspace, repositories)
      invariant(Object.values(hashes).every((item) => item.complete), '部分仓库摘要不完整；检查仓库根目录、未跟踪文件和 --repository 覆盖。', 'HOOK_SNAPSHOT_INCOMPLETE')
      current.snapshots ??= {}
      current.snapshots[label] = { label, repositories, fingerprints: hashes, event_id: state.last_event_id }
      await atomicJson(file, current)
      return { task_id: taskId, label, repositories: Object.keys(repositories), note: '仅保存代码版本摘要，不证明审查或测试已经通过。' }
    })
  }
  invariant(false, `未知 Hook 子命令：${action}`, 'HOOK_ACTION_INVALID')
}
