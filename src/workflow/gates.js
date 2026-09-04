import { HarnessError, invariant } from '../errors.js'

function stageConfig(config, stageId) {
  const stage = config.stages.find((item) => item.id === stageId)
  if (!stage) throw new HarnessError(`未知阶段：${stageId}`, 'STAGE_UNKNOWN')
  return stage
}

function latestCheck(state, stageId, name) {
  return [...state.checks]
    .reverse()
    .find((check) => check.stage === stageId && check.name === name)
}

function hasArtifact(state, stageId, type) {
  return state.artifacts.some((artifact) => artifact.stage === stageId && artifact.type === type)
}

function openBlockers(state) {
  return state.blockers.filter((blocker) => blocker.status === 'open')
}

function pendingApprovals(state) {
  return Object.entries(state.approvals).filter(([, approval]) => approval.status === 'pending')
}

export function presetMatches(config, state) {
  return Boolean(
    state.preset
    && state.preset.id === config.preset.id
    && state.preset.version === config.preset.version
    && state.preset.fingerprint === config.preset.fingerprint,
  )
}

export function assertPresetCurrent(config, state) {
  invariant(state.preset, '任务尚未绑定 Preset，请先执行 bind-preset。', 'PRESET_NOT_BOUND')
  invariant(state.preset.id === config.preset.id, `任务绑定 ${state.preset.id}，当前 Workspace 使用 ${config.preset.id}。`, 'PRESET_ID_MISMATCH')
  invariant(
    presetMatches(config, state),
    `Preset ${config.preset.id} 已变化；任务绑定 ${state.preset.version}/${state.preset.fingerprint}，当前为 ${config.preset.version}/${config.preset.fingerprint}。`,
    'PRESET_MISMATCH',
  )
}

export function assertEvidenceCurrent(config, state) {
  for (const artifact of state.artifacts) {
    const stage = stageConfig(config, artifact.stage)
    invariant(
      (stage.required_artifacts ?? []).includes(artifact.type),
      `${artifact.stage} 的历史产物 ${artifact.type} 不属于当前阶段契约。`,
      'EVIDENCE_CONTRACT_INVALID',
    )
    const definition = config.evidenceCatalog.artifacts[artifact.type]
    invariant(definition, `历史产物 ${artifact.type} 未在 Evidence Catalog 中定义。`, 'EVIDENCE_CONTRACT_INVALID')
    invariant(
      definition.allowed_kinds.includes(artifact.kind),
      `历史产物 ${artifact.type} 的类型 ${artifact.kind} 不符合当前 Evidence Catalog。`,
      'EVIDENCE_CONTRACT_INVALID',
    )
  }
  for (const check of state.checks) {
    const stage = stageConfig(config, check.stage)
    invariant(
      (stage.required_checks ?? []).includes(check.name),
      `${check.stage} 的历史检查 ${check.name} 不属于当前阶段契约。`,
      'EVIDENCE_CONTRACT_INVALID',
    )
    invariant(config.evidenceCatalog.checks[check.name], `历史检查 ${check.name} 未在 Evidence Catalog 中定义。`, 'EVIDENCE_CONTRACT_INVALID')
  }
  for (const name of Object.keys(state.approvals)) {
    invariant(config.evidenceCatalog.approvals[name], `历史审批 ${name} 未在 Evidence Catalog 中定义。`, 'EVIDENCE_CONTRACT_INVALID')
  }
}

function requiredApprovalsBefore(config, state, stageId) {
  const currentIndex = state.selected_stages.indexOf(stageId)
  const earlier = state.selected_stages.slice(0, currentIndex)
  return earlier
    .filter((id) => {
      const stage = stageConfig(config, id)
      return state.stages[id]?.status !== 'skipped' || stage.allow_user_skip !== true
    })
    .flatMap((id) => stageConfig(config, id).approvals_after ?? [])
}

export function assertCanStartStage(config, state, stageId) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能开始阶段。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `当前应执行 ${state.current_stage ?? '无'}，不能开始 ${stageId}。`, 'STAGE_OUT_OF_ORDER')
  const stage = state.stages[stageId]
  invariant(stage?.selected, `${stageId} 不属于当前任务画像。`, 'STAGE_NOT_SELECTED')
  invariant(stage.status === 'pending', `${stageId} 当前状态为 ${stage.status}，不能开始。`, 'STAGE_STATUS_INVALID')
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  const pending = pendingApprovals(state)
  invariant(pending.length === 0, `仍有待审批项：${pending.map(([name]) => name).join(', ')}`, 'APPROVAL_PENDING')
  for (const name of requiredApprovalsBefore(config, state, stageId)) {
    invariant(state.approvals[name]?.status === 'granted', `进入 ${stageId} 前必须获得 ${name} 审批。`, 'APPROVAL_REQUIRED')
  }
}

export function assertCanCompleteStage(config, state, stageId) {
  invariant(state.current_stage === stageId, `当前阶段不是 ${stageId}。`, 'STAGE_OUT_OF_ORDER')
  const stage = state.stages[stageId]
  invariant(stage?.status === 'in_progress', `${stageId} 必须先开始才能完成。`, 'STAGE_STATUS_INVALID')
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  const pending = pendingApprovals(state)
  invariant(pending.length === 0, `仍有待审批项：${pending.map(([name]) => name).join(', ')}`, 'APPROVAL_PENDING')

  const definition = stageConfig(config, stageId)
  for (const type of definition.required_artifacts ?? []) {
    invariant(hasArtifact(state, stageId, type), `${stageId} 缺少产物 ${type}。`, 'ARTIFACT_REQUIRED')
  }
  for (const name of definition.required_checks ?? []) {
    const check = latestCheck(state, stageId, name)
    invariant(check?.result === 'passed', `${stageId} 检查 ${name} 尚未通过。`, 'CHECK_REQUIRED')
  }
}

export function assertCanSkipStage(config, state, stageId, actor) {
  const stage = state.stages[stageId]
  invariant(stage, `未知阶段：${stageId}`, 'STAGE_UNKNOWN')
  if (!stage.selected) {
    invariant(stage.status === 'pending', `${stageId} 已经被处理。`, 'STAGE_STATUS_INVALID')
    return
  }

  const definition = stageConfig(config, stageId)
  invariant(definition.allow_user_skip === true, `${stageId} 未开放用户跳过。`, 'STAGE_SKIP_FORBIDDEN')
  invariant(actor === 'user', `${stageId} 只能在用户明确确认后使用 --actor user 跳过。`, 'STAGE_SKIP_ACTOR_REQUIRED')
  invariant(state.status === 'active', `任务状态 ${state.status} 不能跳过阶段。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `当前应执行 ${state.current_stage ?? '无'}，不能跳过 ${stageId}。`, 'STAGE_OUT_OF_ORDER')
  invariant(
    ['pending', 'in_progress'].includes(stage.status),
    `${stageId} 当前状态为 ${stage.status}，不能跳过。`,
    'STAGE_STATUS_INVALID',
  )
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  const pending = pendingApprovals(state)
  invariant(pending.length === 0, `仍有待审批项：${pending.map(([name]) => name).join(', ')}`, 'APPROVAL_PENDING')
}

export function assertCanBlockStage(state, stageId) {
  invariant(state.current_stage === stageId, `只能阻塞当前阶段 ${state.current_stage ?? '无'}。`, 'STAGE_OUT_OF_ORDER')
  const status = state.stages[stageId]?.status
  invariant(status === 'pending' || status === 'in_progress', `${stageId} 当前状态不能阻塞。`, 'STAGE_STATUS_INVALID')
}

export function assertCanUnblock(state, blockerId) {
  invariant(
    state.blockers.some((blocker) => blocker.id === blockerId && blocker.status === 'open'),
    `阻塞项 ${blockerId} 不存在或已解决。`,
    'BLOCKER_NOT_FOUND',
  )
}

export function assertCanRequireApproval(config, state, name, scope) {
  invariant(state.status === 'active', '只有进行中的任务可以登记审批。', 'TASK_NOT_ACTIVE')
  invariant(config.evidenceCatalog.approvals[name], `审批项 ${name} 未在 Evidence Catalog 中定义。`, 'APPROVAL_UNKNOWN')
  if (scope) stageConfig(config, scope)
  invariant(state.approvals[name]?.status !== 'pending', `审批项 ${name} 已在等待确认。`, 'APPROVAL_ALREADY_PENDING')
}

export function assertCanApprove(config, state, name) {
  invariant(config.evidenceCatalog.approvals[name], `审批项 ${name} 未在 Evidence Catalog 中定义。`, 'APPROVAL_UNKNOWN')
  const existing = state.approvals[name]
  if (existing?.status === 'pending') return
  const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
  invariant(owner, `审批项 ${name} 未登记且不属于固定门禁。`, 'APPROVAL_UNKNOWN')
  invariant(state.stages[owner.id]?.status === 'completed', `${owner.id} 完成后才能批准 ${name}。`, 'APPROVAL_TOO_EARLY')
  invariant(existing?.status !== 'granted', `审批项 ${name} 已确认。`, 'APPROVAL_ALREADY_GRANTED')
}

export function assertCanRecordEvidence(config, state, stageId) {
  stageConfig(config, stageId)
  const stage = state.stages[stageId]
  invariant(stage?.selected, `${stageId} 不属于当前任务画像。`, 'STAGE_NOT_SELECTED')
  invariant(['in_progress', 'blocked'].includes(stage.status), `${stageId} 未开始，不能登记证据。`, 'STAGE_STATUS_INVALID')
}

export function assertCanCompleteTask(state) {
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  invariant(pendingApprovals(state).length === 0, '任务仍有待审批项。', 'APPROVAL_PENDING')
  const incomplete = state.selected_stages.filter((id) => !['completed', 'skipped'].includes(state.stages[id].status))
  invariant(incomplete.length === 0, `仍有未完成阶段：${incomplete.join(', ')}`, 'STAGES_INCOMPLETE')
}
