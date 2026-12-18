import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { invariant } from '../errors.js'
import { assertSafePayload } from '../events/security.js'
import { requireOption, optionValues } from '../cli/args.js'
import { validateCommand } from '../cli/commands.js'
import { assertCanStartStage } from '../workflow/gates.js'
import { atomicJson, digest, inside, readJson, safeDirectory } from './storage.js'
import { sessionFile } from './context.js'
import { fingerprints, repositoryPaths, validateRepositoryPaths } from './evidence.js'

export const NO_PROGRESS_LIMIT = 2
export const DEFAULT_CONTINUATION_LIMIT = 20

function interruptFile(workspace, session, adapter = 'codex') {
  return path.join(workspace.root, '.harness', 'hooks', 'interrupts', path.basename(sessionFile(workspace, adapter, session)))
}

export async function interruptVersion(workspace, session, adapter = 'codex') {
  return (await readJson(interruptFile(workspace, session, adapter)))?.version ?? null
}

export async function markInterrupted(workspace, session, adapter = 'codex') {
  const file = interruptFile(workspace, session, adapter)
  await safeDirectory(workspace.root, path.dirname(file))
  // Independent of the Stop lock: a slow validation must not swallow interruption.
  await atomicJson(file, { version: randomUUID() })
}

export function observePrompt(saved, input) {
  const grant = saved.continuation
  if (grant && typeof input.prompt === 'string' && digest(input.prompt) === grant.generated_prompt_hash) {
    delete grant.generated_prompt_hash
    return
  }
  saved.user_epoch = randomUUID()
  if (!grant) return
  // Do not guess whether a new instruction means "stop", "status" or new scope.
  // The owner may re-enable only after checking the user's current request.
  grant.mode = 'paused'
  grant.last_outcome = 'new_user_prompt'
  delete grant.generated_prompt_hash
}

async function documentDigest(workspace, state) {
  const rows = []
  let bytes = 0
  let count = 0
  try {
    const directory = await fs.realpath(path.resolve(workspace.root, state.document_dir))
    invariant(inside(await fs.realpath(workspace.documentStore), directory), '文档目录超出范围。', 'HOOK_PROGRESS_INVALID')
    async function visit(current) {
      const entries = (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
      for (const entry of entries) {
        invariant(++count <= 200, '文档项过多。', 'HOOK_PROGRESS_LIMIT')
        const file = path.join(current, entry.name)
        invariant(!entry.isSymbolicLink(), '不跟随文档符号链接。', 'HOOK_PROGRESS_INVALID')
        if (entry.isDirectory()) await visit(file)
        else if (entry.isFile()) {
          const stat = await fs.stat(file)
          bytes += stat.size
          invariant(bytes <= 8 * 1024 * 1024, '文档摘要超限。', 'HOOK_PROGRESS_LIMIT')
          rows.push([path.relative(directory, file), digest(await fs.readFile(file))])
        }
      }
    }
    await visit(directory)
    return { directory, complete: true, sha256: digest(JSON.stringify(rows)) }
  } catch { return { complete: false } }
}

export async function progressSnapshot(workspace, state, repositories) {
  const latestChecks = new Map()
  for (const item of state.checks) {
    if (!item.invalidated) latestChecks.set(`${item.stage}:${item.name}`, item.result)
  }
  const passed = [...latestChecks].filter(([, result]) => result === 'passed').sort()
  const artifacts = state.artifacts.filter((item) => !item.invalidated)
    .map((item) => [item.stage, item.type, item.kind, item.value])
  // Keep independently reliable components; availability itself is not progress.
  return { schema_version: 1,
    task: { complete: true, sha256: digest(JSON.stringify({ stage: state.current_stage,
      stages: state.selected_stages.map((id) => [id, state.stages[id].status]),
      passed, artifacts: [...new Set(artifacts.map((item) => JSON.stringify(item)))].sort(),
    })) },
    documents: await documentDigest(workspace, state),
    repositories: await fingerprints(workspace, repositories, { excludeHarnessState: true }),
  }
}

// Retained for callers that need a stateless observation digest, not a progress decision.
export async function progressDigest(workspace, state, repositories) {
  return digest(JSON.stringify(await progressSnapshot(workspace, state, repositories)))
}

export function mergeReliableProgress(previous, observation) {
  const snapshot = previous?.schema_version === 1 ? structuredClone(previous)
    : { schema_version: 1, repositories: {} }
  snapshot.repositories ??= {}
  let changed = false
  const accept = (old, current) => {
    if (!current?.complete) return old
    if (old?.complete && old.directory === current.directory && old.sha256 !== current.sha256) changed = true
    return current
  }
  snapshot.task = accept(snapshot.task, observation.task)
  snapshot.documents = accept(snapshot.documents, observation.documents)
  for (const [id, current] of Object.entries(observation.repositories)) {
    const reliable = accept(snapshot.repositories[id], current)
    if (reliable) snapshot.repositories[id] = reliable
  }
  return { snapshot, changed }
}

async function continuationRepositories(workspace, state, previous, options) {
  const specs = optionValues(options, 'repository').map(String)
  const resolved = repositoryPaths(workspace, state, specs)
  const explicit = Object.fromEntries(specs.map((spec) => {
    const id = spec.slice(0, spec.indexOf('='))
    return [id, resolved[id]]
  }))
  await validateRepositoryPaths(workspace, explicit)
  // An omitted override must not revert a previously selected worktree.
  return Object.fromEntries(state.repositories.map((id) => [id,
    explicit[id] ?? previous?.repositories?.[id] ?? resolved[id],
  ]))
}

export async function configureContinuation(workspace, loaded, saved, session, action, options, adapter = 'codex') {
  if (action === 'status') return { task_id: saved.task_id, continuation: saved.continuation ?? null }
  invariant(['enable', 'pause', 'wait'].includes(action), '续跑操作只能是 enable/pause/wait/status。', 'HOOK_CONTINUATION_ACTION_INVALID')
  if (action !== 'enable') {
    const reason = requireOption(options, 'reason')
    invariant(reason.length <= 500, '原因应为简短摘要。', 'HOOK_CONTINUATION_INVALID')
    assertSafePayload(reason)
    saved.continuation ??= {}
    Object.assign(saved.continuation, { mode: action === 'wait' ? 'waiting' : 'paused', last_outcome: action, pause_reason: reason })
    delete saved.continuation.generated_prompt_hash
    return { task_id: saved.task_id, mode: saved.continuation.mode }
  }
  const source = requireOption(options, 'authorization')
  invariant(source.length <= 500, '授权来源应为简短可定位引用，不保存对话原文。', 'HOOK_CONTINUATION_INVALID')
  assertSafePayload(source)
  const { state, config } = loaded
  invariant(state.status === 'active' && state.current_stage, '任务已结束，不能开启续跑。', 'HOOK_CONTINUATION_INVALID')
  await validateCommand({ workspace, config }, [state.task_id])
  const through = requireOption(options, 'through-stage')
  const end = state.selected_stages.indexOf(through)
  const current = state.selected_stages.indexOf(state.current_stage)
  invariant(end >= current && current >= 0, '授权终点必须是当前或后续已选阶段。', 'HOOK_CONTINUATION_SCOPE_INVALID')
  const limit = options['max-continuations'] === undefined ? DEFAULT_CONTINUATION_LIMIT : Number(requireOption(options, 'max-continuations'))
  invariant(Number.isInteger(limit) && limit >= 1 && limit <= 100, '续跑上限必须为 1–100。', 'HOOK_CONTINUATION_INVALID')
  const previous = saved.continuation
  const epoch = saved.user_epoch ?? null
  const repositories = await continuationRepositories(workspace, state, previous, options)
  if (previous?.stages && previous.user_epoch === epoch) {
    invariant(previous.through_stage === through && previous.limit === limit
      && previous.preset_fingerprint === state.preset.fingerprint,
    '没有新的用户输入，不能扩大续跑范围或重置预算。', 'HOOK_CONTINUATION_RESET_REQUIRED')
    invariant(previous.mode !== 'paused', '自动续跑已暂停；核验新的用户继续指令后才能重新启用。', 'HOOK_CONTINUATION_RESET_REQUIRED')
    invariant(await interruptVersion(workspace, session, adapter) === previous.interrupt_version,
      '用户已中断，需新的用户继续指令。', 'HOOK_CONTINUATION_RESET_REQUIRED')
    const changedIds = Object.keys(repositories).filter((id) => repositories[id] !== previous.repositories[id])
    if (changedIds.length) {
      const observations = await fingerprints(workspace, Object.fromEntries(changedIds.map((id) => [id, repositories[id]])), { excludeHarnessState: true })
      const baseline = previous.last_progress_snapshot?.schema_version === 1
        ? structuredClone(previous.last_progress_snapshot) : { schema_version: 1, repositories: {} }
      baseline.repositories ??= {}
      for (const id of changedIds) {
        // Changing targets establishes a new baseline, never evidence of progress.
        delete baseline.repositories[id]
        if (observations[id]?.complete) baseline.repositories[id] = observations[id]
      }
      previous.last_progress_snapshot = baseline
    }
    previous.repositories = repositories
    // Repeated enable never clears budgets, even when observation paths change.
    previous.mode = 'enabled'
    return { task_id: state.task_id, mode: 'enabled', through_stage: through,
      max_continuations: previous.limit, continued: previous.continued, reused: true,
      observations_updated: changedIds.length > 0, repositories }
  }
  const observation = await progressSnapshot(workspace, state, repositories)
  saved.continuation = { mode: 'enabled', source, user_epoch: epoch, through_stage: through,
    stages: state.selected_stages.slice(current, end + 1), preset_fingerprint: state.preset.fingerprint,
    interrupt_version: await interruptVersion(workspace, session, adapter), repositories,
    limit, continued: 0, no_progress: 0, last_progress_snapshot: mergeReliableProgress(null, observation).snapshot,
    last_outcome: 'enabled',
  }
  return { task_id: state.task_id, mode: 'enabled', through_stage: through, max_continuations: limit,
    note: '仅记录已有用户授权的范围；此命令不产生新的审批、发布或数据操作权限。' }
}

function appearsToAwaitInput(text) {
  if (typeof text !== 'string') return false
  return text.split('\n').some((line) => {
    if (/无需|不需要|不必|不用|不要等待|无需等待|no need|do not need|don't need/i.test(line)) return false
    return /(?:请(?:你|您|用户)?(?:先|明确|进一步|回复)?(?:确认|提供|选择|决定|授权)|等待(?:你|您|用户)(?:确认|回复|输入|审批)|需要(?:你|您|用户)(?:确认|提供|选择|授权))/.test(line.trim())
      || /\b(?:please (?:confirm|provide|choose|approve)|waiting for (?:your|user)|need (?:your|user) (?:input|approval)|would you like me|shall I|should I)\b/i.test(line.trim())
  })
}

export async function continuationDecision(workspace, loaded, saved, input, adapter = 'codex') {
  const grant = saved.continuation
  const { state, config } = loaded
  if (!grant || grant.mode !== 'enabled') return {}
  const stop = (outcome, warning = null, pause = false) => {
    grant.last_outcome = outcome
    if (pause) { grant.mode = 'paused'; delete grant.generated_prompt_hash }
    return warning ? { systemMessage: warning } : {}
  }
  if (await interruptVersion(workspace, input.session_id, adapter) !== grant.interrupt_version) return stop('interrupted', null, true)
  if (input.permission_mode === 'plan') return stop('plan_mode')
  if (state.status !== 'active' || !state.current_stage) return stop('completed', null, true)
  if (state.task_status !== 'executing'
    || state.blockers.some((item) => item.status === 'open')
    || Object.values(state.approvals).some((item) => item.status === 'pending')) return stop('awaiting_gate')
  if (!loaded.presetValid || !loaded.projectionMatches || saved.validation_error) return stop('invalid_state')
  if (grant.preset_fingerprint !== state.preset.fingerprint) return stop('authorization_stale', 'Harness：任务契约已变化，自动续跑范围需重新核验。', true)
  if (!grant.stages.includes(state.current_stage)) return stop('scope_finished', null, true)
  if (state.stages[state.current_stage]?.status === 'pending') {
    try { assertCanStartStage(config, state, state.current_stage) }
    catch { return stop('stage_gate') }
  }
  if (appearsToAwaitInput(input.last_assistant_message)) return stop('unrecorded_wait', 'Harness：回复中存在等待用户输入的提示，未自动续跑；请核对并登记实际等待原因。')
  if (typeof input.turn_id !== 'string' || !input.turn_id) return stop('missing_turn_id')
  const key = digest(JSON.stringify([input.turn_id, input.stop_hook_active, input.last_assistant_message]))
  if (grant.last_stop_key === key) return {}
  grant.last_stop_key = key
  if (grant.continued >= grant.limit) return stop('limit_reached', `Harness：已达到本次授权的 ${grant.limit} 轮自动续跑上限，请检查实际进展。`, true)
  const observation = await progressSnapshot(workspace, state, grant.repositories)
  const progress = mergeReliableProgress(grant.last_progress_snapshot, observation)
  grant.no_progress = progress.changed ? 0 : grant.no_progress + 1
  grant.last_progress_snapshot = progress.snapshot
  delete grant.last_progress
  if (grant.no_progress >= NO_PROGRESS_LIMIT) return stop('no_progress', 'Harness：连续两轮未发现代码、文档或阶段结果进展，已停止自动续跑。', true)
  // Check again after potentially slow Git/document reads.
  if (await interruptVersion(workspace, input.session_id, adapter) !== grant.interrupt_version) return stop('interrupted', null, true)
  grant.continued += 1
  grant.last_outcome = 'continued'
  const adapterFlag = adapter === 'codex' ? '' : ` --adapter ${adapter}`
  const reason = `【dev-harness 自动续跑 ${grant.continued}/${grant.limit}】任务 ${state.task_id} 仍处于 ${state.current_stage}，原授权截至 ${grant.through_stage}，来源：${grant.source}。请重新读取当前状态和阶段契约，继续完成已有授权范围内的下一步；本提示不构成新审批或新授权，不得越过审批、阻塞或阶段门禁。确需用户输入时先使用 hooks continuation wait${adapterFlag} --session ${JSON.stringify(input.session_id)} --reason <实际原因>，再说明问题；原范围完成或用户暂停时使用 hooks continuation pause${adapterFlag} --session <同一ID> --reason <原因>。不要仅汇报仍在继续就结束；若没有可执行的已授权工作，请如实记录原因后停止。`
  grant.generated_prompt_hash = digest(reason)
  return { decision: 'block', reason }
}
