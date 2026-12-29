import { HarnessError, invariant } from '../errors.js'

function parseMajorVersion(version) {
  const match = String(version ?? '').trim().match(/^(\d+)\./)
  return match ? Number(match[1]) : null
}

export function canAutoSkipLegacyPrototypeStage(state, stageId, config = null) {
  if (stageId !== 'S3') return false
  const preset = state?.preset ?? config?.preset ?? null
  if (preset) {
    const major = parseMajorVersion(preset.version)
    if (preset.id === 'senguo' && (major === null || major >= 4)) return false
  }
  if (config?.stages) {
    const def = config.stages.find((item) => item.id === stageId)
    if (!def) return false
    const hasContractMetadata = (def.approvals_after?.length ?? 0) > 0
      || (def.required_artifacts?.length ?? 0) > 0
      || (def.required_checks?.length ?? 0) > 0
    if (hasContractMetadata) {
      const isPrototypeStage = (def.approvals_after ?? []).includes('prototype')
        || (def.required_artifacts ?? []).includes('prototype_source')
      if (!isPrototypeStage) return false
    }
  }
  return true
}

function stageConfig(config, stageId) {
  const stage = config.stages.find((item) => item.id === stageId)
  if (!stage) throw new HarnessError(`未知阶段：${stageId}`, 'STAGE_UNKNOWN')
  return stage
}

function latestCheck(state, stageId, name) {
  return [...state.checks]
    .reverse()
    .find((check) => check.stage === stageId && check.name === name && check.invalidated !== true)
}

function hasArtifact(state, stageId, type) {
  return state.artifacts.some((artifact) => artifact.stage === stageId
    && artifact.type === type
    && artifact.invalidated !== true)
}

function openBlockers(state) {
  return (state.blockers ?? []).filter((blocker) => blocker.status === 'open')
}

function pendingApprovals(state) {
  return Object.entries(state.approvals).filter(([, approval]) => approval.status === 'pending')
}

function pendingApprovalsForStage(state, stageId) {
  const stageIndex = state.selected_stages.indexOf(stageId)
  return pendingApprovals(state).filter(([, approval]) => {
    if (!approval.scope) return true
    const approvalIndex = state.selected_stages.indexOf(approval.scope)
    return approvalIndex < 0 || approvalIndex <= stageIndex
  })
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
      // Runtime skips are explicit user decisions for any selected stage.
      // A skipped stage therefore cannot leave its post-stage approval pending.
      return state.stages[id]?.status !== 'skipped'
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
  const pending = pendingApprovalsForStage(state, stageId)
  invariant(pending.length === 0, `仍有待审批项：${pending.map(([name]) => name).join(', ')}`, 'APPROVAL_PENDING')
  for (const name of requiredApprovalsBefore(config, state, stageId)) {
    invariant(state.approvals[name]?.status === 'granted', `进入 ${stageId} 前必须获得 ${name} 审批。`, 'APPROVAL_REQUIRED')
  }
}

export function assertCanCompleteStage(config, state, stageId) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能完成阶段。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `当前阶段不是 ${stageId}。`, 'STAGE_OUT_OF_ORDER')
  const stage = state.stages[stageId]
  invariant(stage?.status === 'in_progress', `${stageId} 必须先开始才能完成。`, 'STAGE_STATUS_INVALID')
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  const pending = pendingApprovalsForStage(state, stageId)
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

export function assertCanSkipStage(config, state, stageId, actor, options = {}) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能跳过阶段。`, 'TASK_NOT_ACTIVE')
  const stage = state.stages[stageId]
  invariant(stage, `未知阶段：${stageId}`, 'STAGE_UNKNOWN')
  if (!stage.selected) {
    invariant(stage.status === 'pending', `${stageId} 已经被处理。`, 'STAGE_STATUS_INVALID')
    return
  }

  const autoSkipPrototype = options.autoSkipPrototype === true
    && actor === 'agent:codex'
    && canAutoSkipLegacyPrototypeStage(state, stageId, config)
  invariant(actor === 'user' || autoSkipPrototype,
    `${stageId} 只能由用户明确确认，或按旧版原型评估规则由 agent:codex 自动跳过。`,
    'STAGE_SKIP_ACTOR_REQUIRED')
  invariant(state.status === 'active', `任务状态 ${state.status} 不能跳过阶段。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `当前应执行 ${state.current_stage ?? '无'}，不能跳过 ${stageId}。`, 'STAGE_OUT_OF_ORDER')
  invariant(
    ['pending', 'in_progress'].includes(stage.status),
    `${stageId} 当前状态为 ${stage.status}，不能跳过。`,
    'STAGE_STATUS_INVALID',
  )
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  const pending = pendingApprovalsForStage(state, stageId)
  invariant(pending.length === 0, `仍有待审批项：${pending.map(([name]) => name).join(', ')}`, 'APPROVAL_PENDING')
}

export function assertCanUnskipStage(config, state, stageId, actor, options = {}) {
  stageConfig(config, stageId)
  invariant(actor === 'user', `${stageId} 只能在用户明确确认后撤销跳过。`, 'STAGE_UNSKIP_ACTOR_REQUIRED')
  invariant(state.status === 'active', `任务状态 ${state.status} 不能撤销阶段跳过。`, 'TASK_NOT_ACTIVE')
  const stage = state.stages[stageId]
  invariant(stage?.selected, `${stageId} 不属于当前任务画像。`, 'STAGE_NOT_SELECTED')
  invariant(stage.status === 'skipped', `${stageId} 当前状态为 ${stage.status}，不能撤销跳过。`, 'STAGE_STATUS_INVALID')
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项，请先解阻再撤销阶段跳过。', 'TASK_BLOCKED')

  const stageIndex = state.selected_stages.indexOf(stageId)
  const completedAfter = state.selected_stages
    .slice(stageIndex + 1)
    .filter((id) => state.stages[id]?.status === 'completed')
  invariant(
    completedAfter.length === 0 || options.confirmRevokeCompleted === true,
    `${stageId} 之后已有已完成阶段，必须显式确认撤销这些阶段：${completedAfter.join(', ')}。`,
    'STAGE_COMPLETED_REVOCATION_REQUIRED',
  )
  return completedAfter
}

export function assertCanBlockStage(state, stageId) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能阻塞阶段。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `只能阻塞当前阶段 ${state.current_stage ?? '无'}。`, 'STAGE_OUT_OF_ORDER')
  const status = state.stages[stageId]?.status
  invariant(status === 'pending' || status === 'in_progress', `${stageId} 当前状态不能阻塞。`, 'STAGE_STATUS_INVALID')
  const latestRecovery = [...(state.recovery_attempts ?? [])]
    .reverse()
    .find((attempt) => attempt.stage === stageId)
  invariant(latestRecovery?.result === 'failed' && !latestRecovery.consumed_at,
    `${stageId} 阻塞前必须先记录一次尚未使用的失败恢复尝试。`,
    'RECOVERY_ATTEMPT_REQUIRED')
  return latestRecovery
}

export function assertCanRecordRecovery(state, stageId) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能记录恢复尝试。`, 'TASK_NOT_ACTIVE')
  invariant(state.current_stage === stageId, `只能为当前阶段 ${state.current_stage ?? '无'} 记录恢复尝试。`, 'STAGE_OUT_OF_ORDER')
  const status = state.stages[stageId]?.status
  invariant(status === 'pending' || status === 'in_progress', `${stageId} 当前状态不能记录恢复尝试。`, 'STAGE_STATUS_INVALID')
}

export function assertCanUnblock(state, blockerId) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能解除阻塞。`, 'TASK_NOT_ACTIVE')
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
  const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
  if (owner) {
    const ownerStage = state.stages[owner.id]
    invariant(ownerStage?.selected, `固定审批 ${name} 所属阶段 ${owner.id} 不属于当前任务画像，不能登记。`, 'APPROVAL_STAGE_NOT_SELECTED')
    const ownerIndex = state.selected_stages.indexOf(owner.id)
    const scopeIndex = scope ? state.selected_stages.indexOf(scope) : -1
    if (scope && scopeIndex !== -1 && ownerIndex !== -1 && scopeIndex < ownerIndex) {
      invariant(false, `固定审批 ${name} 属于 ${owner.id}，不能提前登记到前置阶段 ${scope}。`, 'APPROVAL_TOO_EARLY')
    }
    invariant(ownerStage.status === 'completed', `${owner.id} 完成后才能登记 ${name} 审批。`, 'APPROVAL_TOO_EARLY')
  }
  invariant(state.approvals[name]?.status !== 'pending', `审批项 ${name} 已在等待确认。`, 'APPROVAL_ALREADY_PENDING')
}

export function assertApprovalsConsistent(config, state) {
  for (const [name, approval] of Object.entries(state.approvals)) {
    if (approval.status !== 'pending') continue
    const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
    if (!owner) continue
    const ownerStage = state.stages[owner.id]
    invariant(ownerStage?.selected, `待审批项 ${name} 所属阶段 ${owner.id} 不属于当前任务画像。`, 'APPROVAL_STATE_INVALID')
    invariant(ownerStage.status === 'completed', `待审批项 ${name} 所属阶段 ${owner.id} 尚未完成，审批状态异常。`, 'APPROVAL_STATE_INVALID')
  }
}

export function assertCanApprove(config, state, name) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能批准审批项。`, 'TASK_NOT_ACTIVE')
  invariant(config.evidenceCatalog.approvals[name], `审批项 ${name} 未在 Evidence Catalog 中定义。`, 'APPROVAL_UNKNOWN')
  const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
  const existing = state.approvals[name]
  if (owner) {
    const ownerStage = state.stages[owner.id]
    invariant(ownerStage?.selected, `固定审批 ${name} 所属阶段 ${owner.id} 不属于当前任务画像。`, 'APPROVAL_STAGE_NOT_SELECTED')
    invariant(ownerStage.status === 'completed', `${owner.id} 完成后才能批准 ${name}。`, 'APPROVAL_TOO_EARLY')
    for (const checkName of owner.required_checks ?? []) {
      const check = latestCheck(state, owner.id, checkName)
      invariant(check?.result === 'passed', `${owner.id} 检查 ${checkName} 最新结果未通过，不能批准 ${name}。`, 'CHECK_REQUIRED')
    }
  }
  if (existing?.status === 'pending') return
  invariant(owner, `审批项 ${name} 未登记且不属于固定门禁。`, 'APPROVAL_UNKNOWN')
  invariant(existing?.status !== 'granted', `审批项 ${name} 已确认。`, 'APPROVAL_ALREADY_GRANTED')
}

function hasReapprovedContentGateAfterStage(config, state, stageId) {
  const stage = state.stages[stageId]
  if (stage?.status !== 'completed' || !stage.completed_at) return false
  const stageIndex = state.selected_stages.indexOf(stageId)
  if (stageIndex <= 0) return false
  for (const earlierId of state.selected_stages.slice(0, stageIndex)) {
    const earlierDef = config.stages.find((item) => item.id === earlierId)
    for (const approvalName of earlierDef?.approvals_after ?? []) {
      const approval = state.approvals[approvalName]
      const hasContent = (config.evidenceCatalog.approvals[approvalName]?.content_artifacts?.length ?? 0) > 0
      if (hasContent && approval?.status === 'granted' && approval.granted_at && approval.granted_at > stage.completed_at) {
        return true
      }
    }
  }
  return false
}

export function assertDownstreamEvidenceFreshAfterReapproval(config, state, stageId) {
  const currentIndex = state.selected_stages.indexOf(stageId)
  if (currentIndex <= 1) return
  for (let i = 0; i < currentIndex; i += 1) {
    const ownerId = state.selected_stages[i]
    if (state.stages[ownerId]?.status === 'skipped') continue
    const ownerDef = config.stages.find((item) => item.id === ownerId)
    for (const approvalName of ownerDef?.approvals_after ?? []) {
      const approval = state.approvals[approvalName]
      const hasContent = (config.evidenceCatalog.approvals[approvalName]?.content_artifacts?.length ?? 0) > 0
      if (!hasContent || approval?.status !== 'granted' || !approval.granted_at) continue
      for (let j = i + 1; j <= currentIndex; j += 1) {
        const midId = state.selected_stages[j]
        const midStage = state.stages[midId]
        const isCurrent = j === currentIndex
        if (!isCurrent) {
          if (midStage?.status !== 'completed' || !midStage.completed_at) continue
          if (approval.granted_at <= midStage.completed_at) continue
        }
        const midDef = config.stages.find((item) => item.id === midId)
        for (const checkName of midDef?.required_checks ?? []) {
          const check = latestCheck(state, midId, checkName)
          invariant(
            check?.result === 'passed' && check.recorded_at && check.recorded_at >= approval.granted_at,
            `${approvalName} 在 ${midId} 检查之后重新确认了新版文档，必须基于新版文档重新验证并补录 ${midId}.${checkName}。`,
            'EVIDENCE_STALE_AFTER_REAPPROVAL',
          )
        }
      }
    }
  }
}

export function assertCanRecordEvidence(config, state, stageId, options = {}) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能登记证据。`, 'TASK_NOT_ACTIVE')
  const def = stageConfig(config, stageId)
  const stage = state.stages[stageId]
  invariant(stage?.selected, `${stageId} 不属于当前任务画像。`, 'STAGE_NOT_SELECTED')
  if (['in_progress', 'blocked'].includes(stage.status)) return
  if (options.allowPendingApprovalRefresh === true && stage.status === 'completed') {
    const hasUnapprovedGate = (def.approvals_after ?? []).some((name) => state.approvals[name]?.status !== 'granted')
    if (hasUnapprovedGate) return
  }
  if (options.allowReapprovalRefresh === true && hasReapprovedContentGateAfterStage(config, state, stageId)) {
    return
  }
  invariant(false, `${stageId} 未开始，不能登记证据。`, 'STAGE_STATUS_INVALID')
}

export function assertCanCompleteTask(state) {
  invariant(state.status === 'active', `任务状态 ${state.status} 不能完成任务。`, 'TASK_NOT_ACTIVE')
  invariant(openBlockers(state).length === 0, '任务仍有未解决阻塞项。', 'TASK_BLOCKED')
  invariant(pendingApprovals(state).length === 0, '任务仍有待审批项。', 'APPROVAL_PENDING')
  const incomplete = state.selected_stages.filter((id) => !['completed', 'skipped'].includes(state.stages[id].status))
  invariant(incomplete.length === 0, `仍有未完成阶段：${incomplete.join(', ')}`, 'STAGES_INCOMPLETE')
}
