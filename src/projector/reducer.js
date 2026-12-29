import { migrateProfileState, profileMigrationChanged } from './profile-migration.js'
import { HarnessError, invariant } from '../errors.js'
import { canAutoSkipLegacyPrototypeStage } from '../workflow/gates.js'

function initialState(taskId) {
  return {
    schema_version: 1,
    task_id: taskId,
    name: null,
    product: null,
    product_name: null,
    repositories: [],
    preset: null,
    preset_migrations: [],
    profile: null,
    profile_name: null,
    status: 'new',
    task_status: 'executing',
    current_stage: null,
    stage_order: [],
    selected_stages: [],
    stages: {},
    approvals: {},
    artifacts: [],
    checks: [],
    blockers: [],
    recovery_attempts: [],
    document_dir: null,
    created_at: null,
    updated_at: null,
    last_event_id: null,
    event_count: 0,
  }
}

function getStage(state, id) {
  const stage = state.stages[id]
  if (!stage) throw new HarnessError(`事件引用了未知阶段 ${id}。`, 'EVENT_DOMAIN_INVALID')
  return stage
}

function updateCurrentStage(state) {
  if (state.status === 'completed' || state.status === 'cancelled') {
    state.current_stage = null
    return
  }
  state.current_stage = state.selected_stages.find((id) => {
    const status = state.stages[id]?.status
    return status !== 'completed' && status !== 'skipped'
  }) ?? null
}

function updateTaskStatus(state) {
  if (state.status === 'completed') {
    state.task_status = 'completed'
    return
  }
  if (state.status === 'cancelled') {
    state.task_status = 'cancelled'
    return
  }
  if (state.status === 'shelved') {
    state.task_status = 'shelved'
    return
  }
  const awaitingUser = Object.values(state.approvals).some((approval) => approval.status === 'pending')
    || state.blockers.some((blocker) => blocker.status === 'open')
  state.task_status = awaitingUser ? 'awaiting_user_confirmation' : 'executing'
}

function applyEvent(state, event) {
  const payload = event.payload
  switch (event.type) {
    case 'task.created': {
      invariant(state.status === 'new', 'task.created 只能出现一次。', 'EVENT_DOMAIN_INVALID')
      state.name = payload.name
      state.product = payload.product
      state.product_name = payload.product_name
      state.repositories = [...payload.repositories]
      state.document_dir = payload.document_dir
      state.created_at = event.occurred_at
      state.status = 'active'
      break
    }
    case 'preset.bound': {
      invariant(state.status !== 'new', '必须先创建任务再绑定 Preset。', 'EVENT_DOMAIN_INVALID')
      invariant(state.preset === null, '任务已经绑定 Preset。', 'EVENT_DOMAIN_INVALID')
      state.preset = {
        id: payload.id,
        name: payload.name,
        version: payload.version,
        fingerprint: payload.fingerprint,
        ...(payload.path ? { path: payload.path } : {}),
        bound_at: event.occurred_at,
      }
      break
    }
    case 'preset.migrated': {
      invariant(state.preset !== null, '任务尚未绑定 Preset。', 'EVENT_DOMAIN_INVALID')
      invariant(state.preset.fingerprint !== payload.fingerprint, 'Preset 指纹没有变化。', 'EVENT_DOMAIN_INVALID')
      state.preset_migrations.push({
        from: { ...state.preset },
        to: {
          id: payload.id,
          name: payload.name,
          version: payload.version,
          fingerprint: payload.fingerprint,
          ...(payload.path ? { path: payload.path } : {}),
        },
        note: payload.note,
        migrated_at: event.occurred_at,
        migrated_by: event.actor,
      })
      state.preset = {
        id: payload.id,
        name: payload.name,
        version: payload.version,
        fingerprint: payload.fingerprint,
        ...(payload.path ? { path: payload.path } : {}),
        bound_at: event.occurred_at,
      }
      break
    }
    case 'profile.migrated': {
      invariant(event.actor === 'user', '阶段迁移必须由用户明确授权。', 'EVENT_DOMAIN_INVALID')
      const migrated = migrateProfileState(state, payload)
      invariant(profileMigrationChanged(state, migrated), '任务阶段没有变化。', 'EVENT_DOMAIN_INVALID')
      Object.assign(state, migrated)
      break
    }
    case 'profile.selected': {
      invariant(state.status !== 'new', '必须先创建任务再选择画像。', 'EVENT_DOMAIN_INVALID')
      invariant(state.profile === null, '任务画像只能选择一次。', 'EVENT_DOMAIN_INVALID')
      state.profile = payload.profile
      state.profile_name = payload.profile_name
      state.stage_order = payload.all_stages.map((stage) => stage.id)
      state.selected_stages = [...payload.selected_stages]
      invariant(new Set(state.stage_order).size === state.stage_order.length, '画像事件包含重复阶段。', 'EVENT_DOMAIN_INVALID')
      invariant(new Set(state.selected_stages).size === state.selected_stages.length, '画像事件包含重复选中阶段。', 'EVENT_DOMAIN_INVALID')
      for (const id of state.selected_stages) {
        invariant(state.stage_order.includes(id), `画像事件选择了未知阶段 ${id}。`, 'EVENT_DOMAIN_INVALID')
      }
      for (const stage of payload.all_stages) {
        state.stages[stage.id] = {
          name: stage.name,
          selected: state.selected_stages.includes(stage.id),
          status: 'pending',
          started_at: null,
          completed_at: null,
          skipped_at: null,
          skip_reason: null,
        }
      }
      break
    }
    case 'stage.started': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能推进阶段。`, 'EVENT_DOMAIN_INVALID')
      const stage = getStage(state, payload.stage)
      invariant(stage.selected, `${payload.stage} 未被任务画像选中。`, 'EVENT_DOMAIN_INVALID')
      invariant(state.current_stage === payload.stage, `${payload.stage} 不是当前阶段。`, 'EVENT_DOMAIN_INVALID')
      invariant(stage.status === 'pending', `${payload.stage} 不能从 ${stage.status} 开始。`, 'EVENT_DOMAIN_INVALID')
      stage.status = 'in_progress'
      stage.started_at = event.occurred_at
      break
    }
    case 'stage.completed': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能完成阶段。`, 'EVENT_DOMAIN_INVALID')
      const stage = getStage(state, payload.stage)
      invariant(state.current_stage === payload.stage, `${payload.stage} 不是当前阶段。`, 'EVENT_DOMAIN_INVALID')
      invariant(stage.status === 'in_progress', `${payload.stage} 不能从 ${stage.status} 完成。`, 'EVENT_DOMAIN_INVALID')
      stage.status = 'completed'
      stage.completed_at = event.occurred_at
      break
    }
    case 'stage.skipped': {
      const stage = getStage(state, payload.stage)
      if (stage.selected) {
        invariant(state.status === 'active', `任务状态 ${state.status} 不能跳过阶段。`, 'EVENT_DOMAIN_INVALID')
        invariant(payload.runtime_skip === true, `${payload.stage} 缺少运行时跳过标记。`, 'EVENT_DOMAIN_INVALID')
        const autoSkipPrototype = event.actor === 'agent:codex'
          && payload.auto_skip === true
          && canAutoSkipLegacyPrototypeStage(state, payload.stage)
          && ['no-ui-change', 'simple-existing-layout'].includes(payload.assessment)
        invariant(event.actor === 'user' || autoSkipPrototype, `${payload.stage} 的跳过来源无效。`, 'EVENT_DOMAIN_INVALID')
        // New runtime skip events explicitly preserve the user's confirmation fact.
        // Older task histories predate this field and remain valid through actor=user.
        if (event.actor === 'user' && payload.user_confirmed !== undefined) {
          invariant(payload.user_confirmed === true, `${payload.stage} 缺少用户确认跳过事实。`, 'EVENT_DOMAIN_INVALID')
          invariant(payload.confirmation_source === 'user', `${payload.stage} 的跳过确认来源必须是用户。`, 'EVENT_DOMAIN_INVALID')
        }
        invariant(state.current_stage === payload.stage, `${payload.stage} 不是当前阶段。`, 'EVENT_DOMAIN_INVALID')
        invariant(
          ['pending', 'in_progress'].includes(stage.status),
          `${payload.stage} 不能从 ${stage.status} 跳过。`,
          'EVENT_DOMAIN_INVALID',
        )
      } else {
        invariant(state.status !== 'new', `任务状态 ${state.status} 不能跳过阶段。`, 'EVENT_DOMAIN_INVALID')
        invariant(stage.status === 'pending', `${payload.stage} 不能从 ${stage.status} 跳过。`, 'EVENT_DOMAIN_INVALID')
      }
      stage.status = 'skipped'
      stage.skipped_at = event.occurred_at
      stage.skip_reason = payload.reason
      break
    }
    case 'stage.unskipped': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能撤销跳过。`, 'EVENT_DOMAIN_INVALID')
      const stage = getStage(state, payload.stage)
      invariant(stage.selected, `${payload.stage} 未被任务画像选中。`, 'EVENT_DOMAIN_INVALID')
      invariant(event.actor === 'user', `${payload.stage} 只能由用户撤销跳过。`, 'EVENT_DOMAIN_INVALID')
      invariant(payload.user_confirmed === true, `${payload.stage} 缺少用户确认撤销跳过事实。`, 'EVENT_DOMAIN_INVALID')
      invariant(payload.confirmation_source === 'user', `${payload.stage} 的撤销确认来源必须是用户。`, 'EVENT_DOMAIN_INVALID')
      invariant(stage.status === 'skipped', `${payload.stage} 不能从 ${stage.status} 撤销跳过。`, 'EVENT_DOMAIN_INVALID')
      const stageIndex = state.selected_stages.indexOf(payload.stage)
      const completedAfter = state.selected_stages
        .slice(stageIndex + 1)
        .filter((id) => state.stages[id]?.status === 'completed')
      // Legacy histories predate the explicit completed-stage revocation flag.
      // New events always carry the list, so only new unskip operations enforce
      // the linear-history gate while old facts remain replayable.
      const hasRevocationList = Object.prototype.hasOwnProperty.call(payload, 'revoke_completed_stages')
      const revoked = payload.revoke_completed_stages ?? []
      if (hasRevocationList) {
        invariant(Array.isArray(revoked), `${payload.stage} 的已完成阶段撤销列表无效。`, 'EVENT_DOMAIN_INVALID')
        const revokedSet = new Set(revoked)
        invariant(
          revokedSet.size === revoked.length
            && revokedSet.size === completedAfter.length
            && completedAfter.every((id) => revokedSet.has(id)),
          `${payload.stage} 撤销跳过时必须同时明确处理所有后续已完成阶段。`,
          'EVENT_DOMAIN_INVALID',
        )
      }
      stage.status = 'pending'
      stage.skipped_at = null
      stage.skip_reason = null
      const inProgressAfter = state.selected_stages
        .slice(stageIndex + 1)
        .filter((id) => state.stages[id]?.status === 'in_progress')
      const stagesToReset = [...new Set([payload.stage, ...revoked, ...inProgressAfter])]
      for (const revokedStageId of stagesToReset) {
        const revokedStage = getStage(state, revokedStageId)
        revokedStage.status = 'pending'
        revokedStage.started_at = null
        revokedStage.completed_at = null
        state.artifacts = state.artifacts.map((artifact) => artifact.stage === revokedStageId
          ? { ...artifact, invalidated: true, invalidated_at: event.occurred_at, invalidation_reason: 'stage_reopened' }
          : artifact)
        state.checks = state.checks.map((check) => check.stage === revokedStageId
          ? { ...check, invalidated: true, invalidated_at: event.occurred_at, invalidation_reason: 'stage_reopened' }
          : check)
        for (const [name, approval] of Object.entries(state.approvals)) {
          if (approval.scope !== revokedStageId) continue
          state.approvals[name] = {
            ...approval,
            status: 'revoked',
            granted_at: null,
            granted_by: null,
            note: null,
            required_at: event.occurred_at,
            revoked_at: event.occurred_at,
            ...(Object.prototype.hasOwnProperty.call(approval, 'content_confirmation')
              ? { content_confirmation: undefined }
              : {}),
          }
          delete state.approvals[name].content_confirmation
        }
      }
      break
    }
    case 'stage.recovery_attempted': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能记录恢复尝试。`, 'EVENT_DOMAIN_INVALID')
      const stage = getStage(state, payload.stage)
      invariant(state.current_stage === payload.stage, `${payload.stage} 不是当前阶段。`, 'EVENT_DOMAIN_INVALID')
      invariant(['pending', 'in_progress'].includes(stage.status), `${payload.stage} 当前状态不能记录恢复尝试。`, 'EVENT_DOMAIN_INVALID')
      invariant(['passed', 'failed'].includes(payload.result), `${payload.stage} 的恢复结果无效。`, 'EVENT_DOMAIN_INVALID')
      state.recovery_attempts.push({
        id: event.event_id,
        stage: payload.stage,
        result: payload.result,
        action: payload.action,
        summary: payload.summary ?? null,
        attempted_at: event.occurred_at,
      })
      break
    }
    case 'stage.blocked': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能阻塞阶段。`, 'EVENT_DOMAIN_INVALID')
      const stage = getStage(state, payload.stage)
      invariant(state.current_stage === payload.stage, `${payload.stage} 不是当前阶段。`, 'EVENT_DOMAIN_INVALID')
      invariant(['pending', 'in_progress'].includes(stage.status), `${payload.stage} 不能从 ${stage.status} 阻塞。`, 'EVENT_DOMAIN_INVALID')
      if (payload.recovery_attempt_id) {
        const latestRecovery = [...state.recovery_attempts]
          .reverse()
          .find((attempt) => attempt.stage === payload.stage)
        invariant(latestRecovery?.id === payload.recovery_attempt_id
          && latestRecovery.result === 'failed'
          && !latestRecovery.consumed_at,
        `${payload.stage} 阻塞前必须有尚未使用的失败恢复尝试。`,
        'EVENT_DOMAIN_INVALID')
        latestRecovery.consumed_at = event.occurred_at
      }
      const blocker = {
        id: event.event_id,
        stage: payload.stage,
        reason: payload.reason,
        status: 'open',
        created_at: event.occurred_at,
        resolved_at: null,
        resolution: null,
      }
      state.blockers.push(blocker)
      stage.previous_status = stage.status
      stage.status = 'blocked'
      break
    }
    case 'stage.unblocked': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能解除阻塞。`, 'EVENT_DOMAIN_INVALID')
      const blocker = state.blockers.find((item) => item.id === payload.blocker_id)
      invariant(blocker && blocker.status === 'open', `阻塞项 ${payload.blocker_id} 不存在或已解决。`, 'EVENT_DOMAIN_INVALID')
      blocker.status = 'resolved'
      blocker.resolved_at = event.occurred_at
      blocker.resolution = payload.note ?? null
      const stage = getStage(state, blocker.stage)
      const stillBlocked = state.blockers.some((item) => item.stage === blocker.stage && item.status === 'open')
      if (!stillBlocked) {
        stage.status = stage.previous_status === 'pending' ? 'pending' : 'in_progress'
        delete stage.previous_status
      }
      break
    }
    case 'approval.required': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能发起审批。`, 'EVENT_DOMAIN_INVALID')
      invariant(state.approvals[payload.name]?.status !== 'pending', `审批 ${payload.name} 已在等待。`, 'EVENT_DOMAIN_INVALID')
      state.approvals[payload.name] = {
        status: 'pending',
        scope: payload.scope ?? null,
        reason: payload.reason,
        required_at: event.occurred_at,
        granted_at: null,
        granted_by: null,
        note: null,
      }
      break
    }
    case 'approval.granted': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能批准审批。`, 'EVENT_DOMAIN_INVALID')
      const existing = state.approvals[payload.name] ?? {
        status: 'pending',
        scope: payload.scope ?? null,
        reason: null,
        required_at: null,
      }
      state.approvals[payload.name] = {
        ...existing,
        status: 'granted',
        granted_at: event.occurred_at,
        granted_by: event.actor,
        note: payload.note ?? null,
        ...(payload.content_confirmation
          ? { content_confirmation: payload.content_confirmation }
          : {}),
      }
      break
    }
    case 'artifact.recorded': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能登记产物。`, 'EVENT_DOMAIN_INVALID')
      state.artifacts.push({
        id: event.event_id,
        stage: payload.stage,
        type: payload.type,
        kind: payload.kind,
        value: payload.value,
        summary: payload.summary ?? null,
        recorded_at: event.occurred_at,
      })
      break
    }
    case 'check.recorded': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能登记检查。`, 'EVENT_DOMAIN_INVALID')
      state.checks.push({
        id: event.event_id,
        stage: payload.stage,
        name: payload.name,
        result: payload.result,
        evidence: payload.evidence ?? null,
        summary: payload.summary ?? null,
        ...(payload.content_binding ? { content_binding: payload.content_binding } : {}),
        recorded_at: event.occurred_at,
      })
      break
    }
    case 'task.completed': {
      invariant(state.status === 'active', `任务状态 ${state.status} 不能完成任务。`, 'EVENT_DOMAIN_INVALID')
      invariant(state.blockers.every((blocker) => blocker.status !== 'open'), '仍有阻塞项，不能完成任务。', 'EVENT_DOMAIN_INVALID')
      invariant(Object.values(state.approvals).every((approval) => approval.status !== 'pending'), '仍有待审批项，不能完成任务。', 'EVENT_DOMAIN_INVALID')
      invariant(
        state.selected_stages.every((id) => ['completed', 'skipped'].includes(state.stages[id].status)),
        '仍有未完成阶段。',
        'EVENT_DOMAIN_INVALID',
      )
      state.status = 'completed'
      break
    }
    case 'task.cancelled': {
      invariant(
        ['active', 'shelved'].includes(state.status),
        `任务状态 ${state.status} 不能取消。`,
        'EVENT_DOMAIN_INVALID',
      )
      state.status = 'cancelled'
      state.status_reason = payload.reason ?? null
      state.cancelled_at = event.occurred_at
      state.cancelled_by = event.actor
      delete state.shelved_at
      delete state.shelved_by
      break
    }
    case 'task.shelved': {
      invariant(
        state.status === 'active',
        `任务状态 ${state.status} 不能搁置。`,
        'EVENT_DOMAIN_INVALID',
      )
      state.status = 'shelved'
      state.status_reason = payload.reason ?? null
      state.shelved_at = event.occurred_at
      state.shelved_by = event.actor
      break
    }
    case 'task.resumed': {
      invariant(
        ['shelved', 'cancelled'].includes(state.status),
        `任务状态 ${state.status} 不需要恢复。`,
        'EVENT_DOMAIN_INVALID',
      )
      state.status = 'active'
      delete state.status_reason
      delete state.shelved_at
      delete state.shelved_by
      delete state.cancelled_at
      delete state.cancelled_by
      break
    }
    default:
      throw new HarnessError(`不支持的事件类型：${event.type}`, 'EVENT_TYPE_UNSUPPORTED')
  }

  state.updated_at = event.occurred_at
  state.last_event_id = event.event_id
  state.event_count += 1
  updateCurrentStage(state)
  updateTaskStatus(state)
}

export function projectEvents(events, expectedTaskId) {
  invariant(events.length > 0, '任务事件为空。', 'EVENT_LOG_EMPTY')
  const taskId = expectedTaskId ?? events[0].task_id
  const state = initialState(taskId)
  const eventIds = new Set()

  for (const event of events) {
    invariant(event.task_id === taskId, `事件 ${event.event_id} 的任务编号不一致。`, 'EVENT_TASK_MISMATCH')
    invariant(!eventIds.has(event.event_id), `事件 ID 重复：${event.event_id}`, 'EVENT_ID_DUPLICATE')
    eventIds.add(event.event_id)
    applyEvent(state, event)
  }
  return state
}
