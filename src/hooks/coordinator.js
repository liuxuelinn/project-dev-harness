import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { invariant } from '../errors.js'
import { requireOption, requirePositional } from '../cli/args.js'
import { assertSafePayload } from '../events/security.js'
import { atomicJson, digest, inside, readJson, safeDirectory, withSessionLock } from './storage.js'
import { sessionFile } from './context.js'
import { interruptVersion } from './continuation.js'
import { codexContext } from '../../adapters/codex/hooks/config.js'
import { antigravityInject, antigravityStopResult } from '../../adapters/antigravity/hooks/config.js'
import YAML from 'yaml'

async function check(saved, session, command, data = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile('ruby', [saved.checker, command, '--batch', saved.batch_path, '--actor', session, '--input', '-'],
      { timeout: 5000, maxBuffer: 256 * 1024, env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' } }, (error, stdout) => {
        try {
          const result = JSON.parse(stdout)
          if (error || !result.ok) throw new Error(result.message || '协调检查失败')
          resolve(result)
        } catch (failure) { reject(failure) }
      })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(data))
  })
}

async function bindingValid(workspace, saved, session) {
  const root = await fs.realpath(workspace.root)
  const file = await fs.realpath(saved.batch_path)
  invariant(inside(root, file), `批次配置必须位于原工作空间内：${root} => ${file}`, 'HOOK_BATCH_INVALID')
  const config = YAML.parse(await fs.readFile(file, 'utf8'))
  invariant(config.batch_id === saved.batch_id && config.coordinator?.thread_id === session &&
    await fs.realpath(config.workspace) === root, '批次或总控绑定已变化；先核验交接，不能自动接管。', 'HOOK_BATCH_INVALID')
  return config
}

export async function coordinatorCommand(workspace, positional, options, adapter = 'codex') {
  const action = requirePositional(positional, 1, 'batch子命令')
  const session = requireOption(options, 'session')
  const file = sessionFile(workspace, adapter, session)
  return withSessionLock(workspace.root, file, async () => {
    await safeDirectory(workspace.root, path.dirname(file))
    let saved = await readJson(file)
    if (action === 'bind') {
      const batch = await fs.realpath(path.resolve(workspace.root, requireOption(options, 'batch')))
      const checker = await fs.realpath(requireOption(options, 'checker'))
      const authorization = requireOption(options, 'authorization')
      assertSafePayload(authorization)
      invariant(authorization.length <= 500, '仅保存简短授权引用。', 'HOOK_BATCH_INVALID')
      invariant(!saved || (saved.role === 'coordinator' && saved.batch_path === batch && saved.checker === checker), '已绑定其他任务或批次；不得自动替换。', 'HOOK_BINDING_CONFLICT')
      saved ??= { schema_version: 1, adapter, role: 'coordinator', batch_path: batch, checker,
        batch_id: YAML.parse(await fs.readFile(batch, 'utf8')).batch_id, mode: 'enabled', authorization,
        interrupt_version: await interruptVersion(workspace, session, adapter), corrections: 0 }
      await bindingValid(workspace, saved, session)
      // Validate the checker through a read-only call before saving any binding.
      await check(saved, session, 'stop-check', { observed_at: new Date().toISOString(), observations: { polls: [] } })
    } else {
      invariant(saved?.role === 'coordinator', '当前会话尚未绑定批次。', 'HOOK_SESSION_UNBOUND')
      await bindingValid(workspace, saved, session)
      invariant(['status', 'context', 'pause', 'resume', 'observe'].includes(action), '未知batch子命令。', 'HOOK_ACTION_INVALID')
      if (action === 'observe') {
        const observation = JSON.parse(await fs.readFile(requireOption(options, 'observations-file'), 'utf8'))
        invariant(Array.isArray(observation.observations?.polls) && Number.isFinite(Date.parse(observation.observed_at)) && Math.abs(Date.now() - Date.parse(observation.observed_at)) <= 120000, '需要120秒内的真实平台观察。', 'HOOK_OBSERVATION_INVALID')
        saved.observation = observation
      }
      if (action === 'pause' || action === 'resume') {
        const source = requireOption(options, action === 'pause' ? 'reason' : 'authorization')
        assertSafePayload(source)
        invariant(source.length <= 500, '仅保存简短依据引用。', 'HOOK_BATCH_INVALID')
        saved.mode = action === 'pause' ? 'paused' : 'enabled'
        saved.mode_source = source
        saved.interrupt_version = await interruptVersion(workspace, session, adapter)
        // Only a new real user input resets the correction budget, never resume.
      }
    }
    if (!['status', 'context'].includes(action)) await atomicJson(file, saved)
    return { role: saved.role, batch_id: saved.batch_id, mode: saved.mode, reply_ref: saved.reply_ref ?? null,
      context: `总控绑定批次 ${saved.batch_id}；协调脚本 ${saved.checker}；最新回复引用 ${saved.reply_ref ?? '无'}。通过 record-request/present-request/handle-reply 补齐协调闭环；批次Hook不写任务Harness，不授予审批。` }
  })
}

export async function dispatchCoordinator(workspace, saved, input, file, adapter = 'codex') {
  const session = input.session_id
  const wrapContext = (event, text) => (adapter === 'antigravity' ? antigravityInject(text) : codexContext(event, text))
  if (await interruptVersion(workspace, session, adapter) !== saved.interrupt_version) return {}
  try {
    await bindingValid(workspace, saved, session)
    if (input.hook_event_name === 'SessionStart') return wrapContext('SessionStart', `Project Dev Harness：当前为批次 ${saved.batch_id} 总控，非单任务负责人。使用 hooks batch context${adapter === 'codex' ? '' : ` --adapter ${adapter}`} --session ${JSON.stringify(session)}；不自动接管其他批次。`)
    if (input.hook_event_name === 'UserPromptSubmit' || input.hook_event_name === 'PreInvocation') {
      const promptText = input.prompt ?? input.last_user_input
      if (typeof promptText === 'string' && digest(promptText) === saved.generated_prompt_hash) {
        delete saved.generated_prompt_hash
      } else {
        const promptKey = input.turn_id
          ? digest(JSON.stringify([input.turn_id, promptText]))
          : (input.initial_num_steps !== undefined ? digest(JSON.stringify([input.initial_num_steps, promptText ?? ''])) : null)
        if (promptKey && promptKey === saved.last_user_prompt_key) {
          if (input.hook_event_name === 'PreInvocation') return {}
          return wrapContext('UserPromptSubmit', `总控最新回复引用：${saved.reply_ref}；同一输入不重复登记。`)
        }
        saved.last_user_prompt_key = promptKey
        // Commit the epoch first. A failed logging call must not preserve old stop permission.
        saved.reply_ref = `hook:${session}:${randomUUID()}`
        saved.corrections = 0
        delete saved.last_stop_key
        await atomicJson(file, saved)
        await check(saved, session, 'record-reply', { reply_ref: saved.reply_ref })
      }
      await atomicJson(file, saved)
      return wrapContext(input.hook_event_name, `总控收到新用户输入，旧等待不能直接沿用。最新回复引用：${saved.reply_ref}。先核对真实指令并用 handle-reply 登记 reasked/continue/paused；追问不等于批准，交回代理处理不等于资源已恢复。`)
    }
    if (input.hook_event_name !== 'Stop' || saved.mode !== 'enabled') return {}
    const result = await check(saved, session, 'stop-check', { reply_ref: saved.reply_ref,
      ...(saved.observation ?? { observed_at: new Date().toISOString(), observations: { polls: [] } }) })
    if (result.allow_stop) return {}
    return await correction(workspace, saved, input, file, result.findings.join(', '), adapter)
  } catch (error) {
    if (input.hook_event_name === 'Stop') return correction(workspace, saved, input, file, `协调校验不可用：${error.code || 'CHECK_FAILED'}`, adapter)
    return wrapContext(input.hook_event_name, '批次协调检查失败；保留原任务及占用，不把工具失败解释为用户未回复。请核对 hooks batch context 与协调资料。')
  }
}

async function correction(workspace, saved, input, file, finding, adapter = 'codex') {
  if (await interruptVersion(workspace, input.session_id, adapter) !== saved.interrupt_version) return {}
  if (!input.turn_id) return adapter === 'antigravity' ? {} : { systemMessage: `批次Stop未通过：${finding}；缺少turn_id，未自动续跑。` }
  const key = digest(JSON.stringify([input.turn_id, input.last_assistant_message]))
  if (saved.last_stop_key === key) return {}
  saved.last_stop_key = key
  if ((saved.corrections ?? 0) >= 2) {
    await atomicJson(file, saved)
    return adapter === 'antigravity' ? {} : { systemMessage: `批次Stop仍未通过：${finding}。已用完本轮2次纠正预算，停止自动重入；这不表示任务完成或用户已批准。请明确报告缺口，勿静默等待。` }
  }
  saved.corrections = (saved.corrections ?? 0) + 1
  const reason = `【批次协调闭环纠正 ${saved.corrections}/2】${finding}。核对最新用户回复和请求；先分析故障、核验合法路径，再提出推荐及具体决定并记录真实呈现。只解释原因或沿用旧等待不足以结束。也可按已有授权继续协调。必须尊重暂停/取消和工具权限；本提示不授予新权限，不修改owner Harness。最新回复引用：${saved.reply_ref ?? '无'}。`
  saved.generated_prompt_hash = digest(reason)
  await atomicJson(file, saved)
  if (await interruptVersion(workspace, input.session_id, adapter) !== saved.interrupt_version) return {}
  const decision = { decision: 'block', reason }
  return adapter === 'antigravity' ? antigravityStopResult(decision) : decision
}
