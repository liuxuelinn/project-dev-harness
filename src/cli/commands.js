import { migrateProfileState, profileMigrationChanged } from '../projector/profile-migration.js'
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import YAML from 'yaml'
import { HarnessError, invariant } from '../errors.js'
import { createEvent } from '../events/event.js'
import { projectEvents } from '../projector/reducer.js'
import {
  assertApprovalsConsistent,
  assertCanApprove,
  assertCanBlockStage,
  assertCanCompleteStage,
  assertCanCompleteTask,
  assertCanRecordEvidence,
  assertCanRecordRecovery,
  assertCanRequireApproval,
  assertCanSkipStage,
  assertCanUnskipStage,
  assertCanStartStage,
  assertCanUnblock,
  assertDownstreamEvidenceFreshAfterReapproval,
  assertEvidenceCurrent,
  assertPresetCurrent,
  canAutoSkipLegacyPrototypeStage,
  presetMatches,
} from '../workflow/gates.js'
import {
  appendEvents,
  ensureArtifactValue,
  loadTask,
  mutateTask,
  rebuildTask,
  writeProjection,
} from '../workspace/store.js'
import { assertTaskId, resolveInside, safeDocumentDirectoryName, taskPaths } from '../workspace/paths.js'
import { verifyTestEnvironmentGate } from '../workflow/test-environment-gate.js'
import { actorOption, requireOption, requirePositional } from './args.js'
import { resolveReviewConfiguration } from '../workflow/review.js'
import {
  verifyJointReviewGate,
  verifyPlanReviewGate,
  verifyProductReportGate,
  verifyReviewCleanGate,
} from '../workflow/review-gate.js'
import { verifyUiDesignStandardGate, verifyVisualAcceptanceGate } from '../workflow/visual-acceptance-gate.js'
import { assertCanAutoApprove } from '../workflow/auto-gate.js'
import {
  assertArtifactFiles,
  assertCheckContentCurrent,
  assertCompletedArtifactFiles,
  assertCompletedCheckContentCurrent,
  assertGrantedApprovalContentCurrent,
  assertRequiredApprovalContentCurrent,
  approvalContentArtifacts,
  checkContentArtifacts,
  createApprovalContentConfirmation,
  createCheckContentBinding,
} from '../workflow/artifact-files.js'

async function mutateBoundTask(context, taskId, buildEvents) {
  return mutateTask(context.workspace, taskId, context.config.validators, (state, events) => {
    assertPresetCurrent(context.config, state)
    assertEvidenceCurrent(context.config, state)
    return buildEvents(state, events)
  })
}

function relativeToWorkspace(workspace, absolutePath) {
  return path.relative(workspace.root, absolutePath) || '.'
}

async function resolveDocumentDirectory(workspace, taskId, name, requested) {
  if (requested) {
    const absolute = resolveInside(workspace.root, requested, 'document_dir')
    const relativeToStore = path.relative(workspace.documentStore, absolute)
    invariant(!relativeToStore.startsWith('..') && !path.isAbsolute(relativeToStore), 'document_dir 必须位于 document_store 中。', 'DOCUMENT_PATH_INVALID')
    await fs.mkdir(absolute, { recursive: true })
    return absolute
  }

  await fs.mkdir(workspace.documentStore, { recursive: true })
  const matches = (await fs.readdir(workspace.documentStore, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && (entry.name === taskId || entry.name.startsWith(`${taskId}-`)))
  invariant(matches.length <= 1, `找到多个以 ${taskId} 开头的文档目录，请使用 --document-dir 指定。`, 'DOCUMENT_PATH_AMBIGUOUS')
  const directory = matches[0]
    ? path.join(workspace.documentStore, matches[0].name)
    : path.join(workspace.documentStore, safeDocumentDirectoryName(taskId, name))
  await fs.mkdir(directory, { recursive: true })
  return directory
}

export async function initCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const name = requireOption(options, 'name')
  const productId = requireOption(options, 'product')
  const profileId = requireOption(options, 'profile')
  const product = context.config.products[productId]
  const profile = context.config.profiles[profileId]
  invariant(product, `未知产品：${productId}`, 'PRODUCT_UNKNOWN')
  invariant(profile, `未知任务画像：${profileId}`, 'PROFILE_UNKNOWN')

  for (const repository of product.repositories) {
    invariant(context.workspace.repositories[repository], `工作空间缺少仓库映射：${repository}`, 'REPOSITORY_NOT_CONFIGURED')
    await fs.access(context.workspace.repositories[repository])
  }

  const documentDirectory = await resolveDocumentDirectory(
    context.workspace,
    taskId,
    name,
    options['document-dir'] ? String(options['document-dir']) : null,
  )
  const paths = taskPaths(context.workspace, taskId)
  const actor = actorOption(options)
  const allStages = context.config.stages.map(({ id, name: stageName }) => ({ id, name: stageName }))
  const events = [
    createEvent({
      taskId,
      actor,
      type: 'task.created',
      payload: {
        name,
        product: productId,
        product_name: product.name,
        repositories: product.repositories,
        document_dir: relativeToWorkspace(context.workspace, documentDirectory),
      },
    }),
    createEvent({
      taskId,
      actor,
      type: 'preset.bound',
      payload: {
        id: context.config.preset.id,
        name: context.config.preset.name,
        version: context.config.preset.version,
        fingerprint: context.config.preset.fingerprint,
        path: context.config.preset.path,
      },
    }),
    createEvent({
      taskId,
      actor,
      type: 'profile.selected',
      payload: {
        profile: profileId,
        profile_name: profile.name,
        selected_stages: profile.stages,
        all_stages: allStages,
      },
    }),
  ]

  for (const stage of allStages.filter(({ id }) => !profile.stages.includes(id))) {
    events.push(createEvent({
      taskId,
      actor,
      type: 'stage.skipped',
      payload: {
        stage: stage.id,
        reason: profile.skipped?.[stage.id] ?? '当前任务画像未选择该阶段。',
      },
    }))
  }

  await appendEvents(paths, events, context.config.validators, { exclusive: true })
  const state = projectEvents(events, taskId)
  await writeProjection(paths, state)
  return state
}

export async function statusCommand(context, positional) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const loaded = await loadTask(context.workspace, taskId, context.config.validators)
  return {
    ...loaded.state,
    projection_valid: loaded.projectionMatches,
    preset_valid: presetMatches(context.config, loaded.state),
  }
}

export async function startStageCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  return (await mutateBoundTask(context, taskId, async (state) => {
    assertCanStartStage(context.config, state, stage)
    await assertCompletedArtifactFiles(context.config, context.workspace, state)
    await assertCompletedCheckContentCurrent(context.config, context.workspace, state)
    await assertRequiredApprovalContentCurrent(context.config, context.workspace, state, stage)
    return [createEvent({ taskId, actor: actorOption(options), type: 'stage.started', payload: { stage } })]
  })).state
}

export async function completeStageCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  const state = (await mutateBoundTask(context, taskId, async (state, events) => {
    assertCanCompleteStage(context.config, state, stage)
    assertDownstreamEvidenceFreshAfterReapproval(context.config, state, stage)
    await assertArtifactFiles(context.config, context.workspace, state, [stage])
    await assertCheckContentCurrent(context.config, context.workspace, state, [stage])
    await assertRequiredApprovalContentCurrent(context.config, context.workspace, state, stage)
    const actor = actorOption(options)
    const completion = createEvent({ taskId, actor, type: 'stage.completed', payload: { stage } })
    const definition = context.config.stages.find((item) => item.id === stage)
    const approvalEvents = (definition.approvals_after ?? [])
      .filter((name) => state.approvals[name]?.status !== 'granted')
      .map((name) => createEvent({
        taskId,
        actor,
        type: 'approval.required',
        payload: {
          name,
          scope: stage,
          reason: `${stage} 完成后进入下一阶段前必须获得 ${name} 确认。`,
        },
      }))
    const additions = [completion, ...approvalEvents]
    const afterCompletion = projectEvents([...events, ...additions], taskId)
    if (afterCompletion.current_stage !== null) return additions
    assertCanCompleteTask(afterCompletion)
    return [
      ...additions,
      createEvent({ taskId, actor, type: 'task.completed', payload: {} }),
    ]
  })).state
  if (state.status === 'completed') {
    await syncAntigravityTitleBestEffort(taskId, 'verify')
  }
  return state
}

export async function skipStageCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  const reason = requireOption(options, 'reason')
  const actor = actorOption(options)
  const autoSkipPrototype = options['auto-skip'] === true
  const assessment = options.assessment ? String(options.assessment) : null
  if (autoSkipPrototype) {
    invariant(actor === 'agent:codex', '自动跳过原型阶段必须使用 --actor agent:codex。', 'STAGE_AUTO_SKIP_ACTOR_REQUIRED')
    invariant(['no-ui-change', 'simple-existing-layout'].includes(assessment),
      '自动跳过原型阶段必须使用 --assessment no-ui-change 或 simple-existing-layout。',
      'STAGE_AUTO_SKIP_ASSESSMENT_REQUIRED')
  } else {
    invariant(actor === 'user', '跳过阶段必须由用户明确确认，并传入 --actor user。', 'STAGE_SKIP_ACTOR_REQUIRED')
    invariant(options['confirm-skip'] === true, '跳过阶段必须显式传入 --confirm-skip。', 'STAGE_SKIP_CONFIRMATION_REQUIRED')
  }
  const state = (await mutateBoundTask(context, taskId, (state, events) => {
    if (autoSkipPrototype) {
      invariant(
        canAutoSkipLegacyPrototypeStage(state, stage, context.config),
        '自动跳过规则仅适用于旧版原型阶段 S3；4.x 请通过任务画像控制原型阶段，或由用户显式确认跳过。',
        'STAGE_AUTO_SKIP_STAGE_INVALID',
      )
    }
    assertCanSkipStage(context.config, state, stage, actor, { autoSkipPrototype })
    const additions = [createEvent({
      taskId,
      actor,
      type: 'stage.skipped',
      payload: {
        stage,
        reason,
        runtime_skip: Boolean(state.stages[stage]?.selected),
        ...(state.stages[stage]?.selected && autoSkipPrototype
          ? { auto_skip: true, assessment }
          : state.stages[stage]?.selected
            ? { user_confirmed: true, confirmation_source: 'user' }
            : {}),
      },
    })]
    const afterSkip = projectEvents([...events, ...additions], taskId)
    if (afterSkip.current_stage !== null) return additions
    assertCanCompleteTask(afterSkip)
    return [
      ...additions,
      createEvent({ taskId, actor, type: 'task.completed', payload: {} }),
    ]
  })).state
  if (state.status === 'completed') {
    await syncAntigravityTitleBestEffort(taskId, 'verify')
  }
  return state
}

export async function unskipStageCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  const reason = requireOption(options, 'reason')
  const actor = actorOption(options)
  invariant(actor === 'user', '撤销跳过必须由用户明确确认，并传入 --actor user。', 'STAGE_UNSKIP_ACTOR_REQUIRED')
  invariant(options['confirm-skip'] === true, '撤销跳过必须显式传入 --confirm-skip。', 'STAGE_UNSKIP_CONFIRMATION_REQUIRED')
  return (await mutateBoundTask(context, taskId, (state) => {
    const revokeCompletedStages = assertCanUnskipStage(context.config, state, stage, actor, {
      confirmRevokeCompleted: options['confirm-revoke-completed'] === true,
    })
    return [createEvent({
      taskId,
      actor,
      type: 'stage.unskipped',
      payload: {
        stage,
        reason,
        user_confirmed: true,
        confirmation_source: 'user',
        revoke_completed_stages: revokeCompletedStages,
      },
    })]
  })).state
}

export async function blockCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  const reason = requireOption(options, 'reason')
  const result = await mutateBoundTask(context, taskId, (state) => {
    const recovery = assertCanBlockStage(state, stage)
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'stage.blocked',
      payload: { stage, reason, recovery_attempt_id: recovery.id },
    })]
  })
  return result.state
}

export async function recordRecoveryCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const stage = requirePositional(positional, 1, 'stage')
  const result = requireOption(options, 'result')
  const action = requireOption(options, 'action')
  const summary = requireOption(options, 'summary')
  const stageDefinition = context.config.stages.find((item) => item.id === stage)
  invariant(stageDefinition, `未知阶段：${stage}`, 'STAGE_UNKNOWN')
  invariant(['passed', 'failed'].includes(result), '--result 只支持 passed 或 failed。', 'RECOVERY_RESULT_INVALID')
  return (await mutateBoundTask(context, taskId, (state) => {
    assertCanRecordRecovery(state, stage)
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'stage.recovery_attempted',
      payload: { stage, result, action, summary },
    })]
  })).state
}

export async function unblockCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const blockerId = requirePositional(positional, 1, 'blocker-id')
  return (await mutateBoundTask(context, taskId, (state) => {
    assertCanUnblock(state, blockerId)
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'stage.unblocked',
      payload: { blocker_id: blockerId, note: options.note ? String(options.note) : null },
    })]
  })).state
}

export async function requireApprovalCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const name = requirePositional(positional, 1, 'approval-name')
  const reason = requireOption(options, 'reason')
  const scope = options.scope ? String(options.scope) : null
  return (await mutateBoundTask(context, taskId, (state) => {
    assertCanRequireApproval(context.config, state, name, scope)
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'approval.required',
      payload: { name, scope, reason },
    })]
  })).state
}

export async function approveCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const name = requirePositional(positional, 1, 'approval-name')
  const actor = actorOption(options)
  const approval = context.config.evidenceCatalog.approvals[name]
  invariant(approval, `审批项 ${name} 未在 Evidence Catalog 中定义。`, 'APPROVAL_UNKNOWN')
  const isAutoGate = actor === 'policy:auto_gate'
  if (!isAutoGate) {
    invariant(actor === approval.actor, `审批 ${name} 必须显式使用 --actor ${approval.actor}。`, 'APPROVAL_ACTOR_REQUIRED')
  }
  const contentArtifacts = approvalContentArtifacts(context.config, name)
  if (!isAutoGate && contentArtifacts.length > 0) {
    invariant(options['confirm-content'] === true,
      `${name} 必须在展示并取得用户对绑定产物内容的明确确认后，显式传入 --confirm-content。`,
      'APPROVAL_CONTENT_CONFIRMATION_REQUIRED')
  }
  return (await mutateBoundTask(context, taskId, async (state) => {
    assertCanApprove(context.config, state, name)
    const owner = context.config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
    if (owner) {
      await assertCheckContentCurrent(context.config, context.workspace, state, [owner.id])
    }
    const autoGateAudit = isAutoGate
      ? await assertCanAutoApprove(context.config, context.workspace, state, name, options)
      : null
    return createApprovalEvent(context, taskId, state, name, actor, options, contentArtifacts, autoGateAudit)
  })).state
}

async function createApprovalEvent(context, taskId, state, name, actor, options, contentArtifacts, autoGateAudit = null) {
  const contentConfirmation = contentArtifacts.length > 0
    ? await createApprovalContentConfirmation(context.config, context.workspace, state, name)
    : null
  return [createEvent({
    taskId,
    actor,
    type: 'approval.granted',
    payload: {
      name,
      note: options.note ? String(options.note) : null,
      ...(contentConfirmation ? { content_confirmation: contentConfirmation } : {}),
      ...(autoGateAudit ? { auto_gate: autoGateAudit } : {}),
    },
  })]
}

export async function recordArtifactCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const type = requirePositional(positional, 1, 'artifact-type')
  const rawValue = requirePositional(positional, 2, 'artifact-value')
  const stage = requireOption(options, 'stage')
  const kind = requireOption(options, 'kind')
  const stageDefinition = context.config.stages.find((item) => item.id === stage)
  invariant(stageDefinition, `未知阶段：${stage}`, 'STAGE_UNKNOWN')
  invariant(
    (stageDefinition.required_artifacts ?? []).includes(type),
    `${stage} 未声明产物 ${type}。`,
    'ARTIFACT_UNDECLARED',
  )
  const artifact = context.config.evidenceCatalog.artifacts[type]
  invariant(artifact, `产物 ${type} 未在 Evidence Catalog 中定义。`, 'EVIDENCE_UNKNOWN')
  invariant(artifact.allowed_kinds.includes(kind), `产物 ${type} 不支持 ${kind}，允许：${artifact.allowed_kinds.join(', ')}。`, 'ARTIFACT_KIND_FORBIDDEN')
  const value = await ensureArtifactValue(context.workspace, kind, rawValue)
  return (await mutateBoundTask(context, taskId, async (state) => {
    assertCanRecordEvidence(context.config, state, stage)
    const prerequisites = artifact.requires_artifacts ?? []
    for (const prerequisite of prerequisites) {
      invariant(state.artifacts.some((item) => item.stage === stage
        && item.type === prerequisite
        && item.invalidated !== true), `登记 ${type} 前必须先生成并登记 ${prerequisite}。`, 'ARTIFACT_PREREQUISITE_REQUIRED')
    }
    if (prerequisites.length) await assertArtifactFiles(context.config, context.workspace, state, [stage], prerequisites)
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'artifact.recorded',
      payload: { stage, type, kind, value, summary: options.summary ? String(options.summary) : null },
    })]
  })).state
}

export async function recordCheckCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const name = requirePositional(positional, 1, 'check-name')
  const stage = requireOption(options, 'stage')
  const result = requireOption(options, 'result')
  const stageDefinition = context.config.stages.find((item) => item.id === stage)
  invariant(stageDefinition, `未知阶段：${stage}`, 'STAGE_UNKNOWN')
  invariant(
    (stageDefinition.required_checks ?? []).includes(name),
    `${stage} 未声明检查 ${name}。`,
    'CHECK_UNDECLARED',
  )
  invariant(context.config.evidenceCatalog.checks[name], `检查 ${name} 未在 Evidence Catalog 中定义。`, 'EVIDENCE_UNKNOWN')
  invariant(['passed', 'failed'].includes(result), '--result 只支持 passed 或 failed。', 'CHECK_RESULT_INVALID')
  let evidence = null
  if (options.evidence) evidence = await ensureArtifactValue(context.workspace, 'path', String(options.evidence))
  return (await mutateBoundTask(context, taskId, async (state) => {
    const hasContentBinding = checkContentArtifacts(context.config, name).length > 0
    assertCanRecordEvidence(context.config, state, stage, {
      allowPendingApprovalRefresh: hasContentBinding,
      allowReapprovalRefresh: true,
    })
    const contentBinding = result === 'passed'
      ? await createCheckContentBinding(context.config, context.workspace, state, stage, name)
      : null
    const planReviewGate = name === 'plan_review' && result === 'passed'
      ? await verifyPlanReviewGate({ config: context.config, workspace: context.workspace, state, taskId, stage, result, options })
      : null
    const reviewGate = name === 'review_clean' && result === 'passed'
      ? await verifyReviewCleanGate({ workspace: context.workspace, state, taskId, stage, result, options })
      : null
    const jointReviewGate = name === 'joint_review' && result === 'passed'
      ? await verifyJointReviewGate({ workspace: context.workspace, state, taskId, stage, result, options })
      : null
    const visualAcceptanceGate = name === 'visual_acceptance' && result === 'passed'
      ? await verifyVisualAcceptanceGate({
        config: context.config,
        workspace: context.workspace,
        state,
        stage,
        name,
        result,
        evidence,
        options,
      })
      : null
    const uiDesignGate = name === 'implementation' && result === 'passed'
      ? await verifyUiDesignStandardGate({
        workspace: context.workspace,
        state,
        stage,
        name,
        result,
        options,
      })
      : null
    const testEnvironmentGate = name === 'test_environment' && result === 'passed'
      ? verifyTestEnvironmentGate({
        config: context.config,
        stage,
        name,
        result,
        options,
      })
      : null
    const productReportGate = name === 'product_report_check' && result === 'passed'
      ? await verifyProductReportGate({
        workspace: context.workspace,
        state,
        stage,
        result,
        evidence,
      })
      : null
    return [createEvent({
      taskId,
      actor: actorOption(options),
      type: 'check.recorded',
      payload: {
        stage,
        name,
        result,
        evidence,
        summary: options.summary ? String(options.summary) : null,
        ...(contentBinding ? { content_binding: contentBinding } : {}),
        ...(planReviewGate ? { plan_review_gate: planReviewGate } : {}),
        ...(reviewGate ? { review_gate: reviewGate } : {}),
        ...(jointReviewGate ? { joint_review_gate: jointReviewGate } : {}),
        ...(visualAcceptanceGate ? { visual_acceptance_gate: visualAcceptanceGate } : {}),
        ...(uiDesignGate ? { ui_design_gate: uiDesignGate } : {}),
        ...(testEnvironmentGate ? { test_environment_gate: testEnvironmentGate } : {}),
        ...(productReportGate ? { product_report_gate: productReportGate } : {}),
      },
    })]
  })).state
}

export async function validateCommand(context, positional) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const loaded = await loadTask(context.workspace, taskId, context.config.validators)
  invariant(loaded.projectionMatches, 'task.yaml 与 events.jsonl 不一致，请执行 rebuild。', 'PROJECTION_MISMATCH')
  assertPresetCurrent(context.config, loaded.state)
  assertEvidenceCurrent(context.config, loaded.state)
  assertApprovalsConsistent(context.config, loaded.state)
  await assertCompletedArtifactFiles(context.config, context.workspace, loaded.state)
  await assertCompletedCheckContentCurrent(context.config, context.workspace, loaded.state)
  await assertGrantedApprovalContentCurrent(context.config, context.workspace, loaded.state)
  return {
    task_id: taskId,
    valid: true,
    event_count: loaded.events.length,
    last_event_id: loaded.state.last_event_id,
  }
}

export async function presetStatusCommand(context, positional) {
  const taskId = positional[0] ? assertTaskId(positional[0]) : null
  const current = {
    id: context.config.preset.id,
    name: context.config.preset.name,
    version: context.config.preset.version,
    fingerprint: context.config.preset.fingerprint,
    path: context.config.preset.path,
  }
  const newTaskPresetPath = context.workspace?.newTaskPresetPath ?? null
  if (!taskId) {
    return {
      current,
      ...(newTaskPresetPath && newTaskPresetPath !== current.path
        ? { new_task_preset_path: newTaskPresetPath }
        : {}),
    }
  }
  const loaded = await loadTask(context.workspace, taskId, context.config.validators)
  return {
    task_id: taskId,
    current,
    bound: loaded.state.preset,
    matches: presetMatches(context.config, loaded.state),
  }
}

export async function stageContractCommand(context, positional) {
  const stageId = requirePositional(positional, 0, 'stage')
  const stage = context.config.stages.find((item) => item.id === stageId)
  invariant(stage, `未知阶段：${stageId}`, 'STAGE_UNKNOWN')
  const mapping = context.config.preset.skillMap[stageId]
  invariant(mapping, `Skill Map 缺少阶段 ${stageId}。`, 'CONFIG_INVALID')
  return {
    preset: {
      id: context.config.preset.id,
      version: context.config.preset.version,
      fingerprint: context.config.preset.fingerprint,
    },
    stage: {
      id: stage.id,
      name: stage.name,
      // Every selected stage may be skipped after an explicit --actor user
      // confirmation. The field remains in the contract for compatibility.
      allow_user_skip: true,
    },
    instructions: mapping.instructions,
    skills: mapping.skills,
    outputs: {
      artifacts: mapping.outputs.artifacts.map((id) => ({ id, ...context.config.evidenceCatalog.artifacts[id] })),
      checks: mapping.outputs.checks.map((id) => ({ id, ...context.config.evidenceCatalog.checks[id] })),
    },
    approvals: mapping.approvals.map((id) => ({
      id,
      ...context.config.evidenceCatalog.approvals[id],
      ...(approvalContentArtifacts(context.config, id).length > 0
        ? { requires_full_content_confirmation: true }
        : {}),
    })),
    review: mapping.review ?? null,
  }
}

export async function reviewConfigCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const loaded = await loadTask(context.workspace, taskId, context.config.validators)
  assertPresetCurrent(context.config, loaded.state)
  const stage = options.stage ? String(options.stage) : loaded.state.current_stage
  invariant(stage, '任务当前没有可审查阶段，请使用 --stage 指定。', 'STAGE_REQUIRED')
  return resolveReviewConfiguration(context.config, context.workspace, loaded.state, stage)
}

export async function bindPresetCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const actor = actorOption(options)
  invariant(actor === 'user', 'Preset 绑定必须显式使用 --actor user。', 'PRESET_ACTOR_REQUIRED')
  return (await mutateTask(context.workspace, taskId, context.config.validators, (state) => {
    invariant(state.preset === null, '任务已经绑定 Preset；如需更新请使用 migrate-preset。', 'PRESET_ALREADY_BOUND')
    return [createEvent({
      taskId,
      actor,
      type: 'preset.bound',
      payload: {
        id: context.config.preset.id,
        name: context.config.preset.name,
        version: context.config.preset.version,
        fingerprint: context.config.preset.fingerprint,
        path: context.config.preset.path,
        note: options.note ? String(options.note) : null,
      },
    })]
  })).state
}

export async function migratePresetCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const actor = actorOption(options)
  const note = requireOption(options, 'note')
  invariant(actor === 'user', 'Preset 迁移必须显式使用 --actor user。', 'PRESET_ACTOR_REQUIRED')
  return (await mutateTask(context.workspace, taskId, context.config.validators, async (state, events) => {
    invariant(state.preset !== null, '任务尚未绑定 Preset，请先使用 bind-preset。', 'PRESET_NOT_BOUND')
    const profile = context.config.profiles[state.profile]
    invariant(profile, `目标Preset缺少画像 ${state.profile}。`, 'PROFILE_UNKNOWN')
    const graph = {
      profile: state.profile,
      profile_name: profile.name,
      all_stages: context.config.stages.map(({ id, name }) => ({ id, name })),
      selected_stages: [...profile.stages],
      note,
    }
    const migrated = migrateProfileState(state, graph)
    const graphChanged = profileMigrationChanged(state, migrated)
    const presetChanged = !presetMatches(context.config, state)
    invariant(presetChanged || graphChanged, '任务已经使用当前 Preset及阶段，无需迁移。', 'PRESET_ALREADY_CURRENT')
    assertEvidenceCurrent(context.config, state)
    await assertCompletedArtifactFiles(context.config, context.workspace, state)
    // A new requirement must not be silently backfilled into completed history.
    for (const stage of context.config.stages.filter(stage => state.stages[stage.id]?.status === 'completed')) {
      for (const name of stage.required_artifacts ?? []) {
        invariant(state.artifacts.some(item => item.stage === stage.id && item.type === name && !item.invalidated),
          `${stage.id} 的已完成记录缺少新要求产物 ${name}。`, 'MIGRATION_EVIDENCE_REQUIRED')
      }
      for (const name of stage.required_checks ?? []) {
        const latest = [...state.checks].reverse().find(item => item.stage === stage.id && item.name === name && !item.invalidated)
        invariant(latest?.result === 'passed', `${stage.id} 的已完成记录缺少通过检查 ${name}。`, 'MIGRATION_EVIDENCE_REQUIRED')
      }
    }
    const additions = []
    if (presetChanged) additions.push(createEvent({
      taskId, actor, type: 'preset.migrated',
      payload: {
        id: context.config.preset.id, name: context.config.preset.name,
        version: context.config.preset.version, fingerprint: context.config.preset.fingerprint,
        path: context.config.preset.path, note,
      },
    }))
    if (graphChanged) {
      additions.push(createEvent({ taskId, actor, type: 'profile.migrated', payload: graph }))
      for (const stage of graph.all_stages.filter(stage => !state.stages[stage.id] && !profile.stages.includes(stage.id))) {
        additions.push(createEvent({ taskId, actor, type: 'stage.skipped', payload: {
          stage: stage.id, reason: profile.skipped?.[stage.id] ?? '当前任务画像未选择该阶段。',
        } }))
      }
    }
    // Validate replay before appending; an invalid migration must not poison the log.
    projectEvents([...events, ...additions], taskId)
    return additions
  })).state
}

const execFileAsync = promisify(execFile)

async function syncAntigravityTitleBestEffort(taskId, status) {
  if (process.env.HARNESS_TITLE_SYNC === 'disabled') return
  if (!process.env.ANTIGRAVITY_LS_ADDRESS || !process.env.ANTIGRAVITY_CSRF_TOKEN) return
  const helperPath = path.join(os.homedir(), '.config', 'agent-prefs', 'collab_helper.py')
  const match = String(taskId || '').trim().match(/^BBS[-_]?(\d{4,7})$/i)
  if (!match) return
  try {
    await execFileAsync('python3', [helperPath, 'set-status', status, '--bbs-id', match[1]], {
      timeout: 5000,
    })
  } catch { /* Best-effort UI title sync; never block CLI state transitions. */ }
}

export async function cancelCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const reason = requireOption(options, 'reason')
  const actor = actorOption(options)
  const state = (await mutateTask(context.workspace, taskId, context.config.validators, (current) => {
    invariant(
      ['active', 'shelved'].includes(current.status),
      `任务 ${taskId} 当前状态为 ${current.status}，不能取消。`,
      'TASK_STATUS_INVALID',
    )
    return [createEvent({ taskId, actor, type: 'task.cancelled', payload: { reason } })]
  })).state
  await syncAntigravityTitleBestEffort(taskId, 'cancelled')
  return state
}

export async function shelveCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const reason = requireOption(options, 'reason')
  const actor = actorOption(options)
  const state = (await mutateTask(context.workspace, taskId, context.config.validators, (current) => {
    invariant(
      current.status === 'active',
      `任务 ${taskId} 当前状态为 ${current.status}，只有进行中的任务可以搁置。`,
      'TASK_STATUS_INVALID',
    )
    return [createEvent({ taskId, actor, type: 'task.shelved', payload: { reason } })]
  })).state
  await syncAntigravityTitleBestEffort(taskId, 'shelved')
  return state
}

export async function resumeCommand(context, positional, options) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const note = options.note ? String(options.note) : null
  const actor = actorOption(options)
  const state = (await mutateTask(context.workspace, taskId, context.config.validators, (current) => {
    invariant(
      ['shelved', 'cancelled'].includes(current.status),
      `任务 ${taskId} 当前状态为 ${current.status}，不需要恢复。`,
      'TASK_STATUS_INVALID',
    )
    return [createEvent({
      taskId,
      actor,
      type: 'task.resumed',
      payload: note ? { note } : {},
    })]
  })).state
  await syncAntigravityTitleBestEffort(taskId, 'working')
  return state
}

export async function rebuildCommand(context, positional) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  return (await rebuildTask(context.workspace, taskId, context.config.validators)).state
}

export async function traceCommand(context, positional) {
  const taskId = assertTaskId(requirePositional(positional, 0, 'task-id'))
  const loaded = await loadTask(context.workspace, taskId, context.config.validators)
  return loaded.events.map((event, index) => ({
    seq: index + 1,
    occurred_at: event.occurred_at,
    actor: event.actor,
    type: event.type,
    summary: summarizeEvent(event),
    event_id: event.event_id,
  }))
}

function summarizeEvent(event) {
  const payload = event.payload
  if (payload.stage) return `${payload.stage}${payload.reason ? `：${payload.reason}` : payload.summary ? `：${payload.summary}` : ''}`
  if (event.type === 'profile.migrated') return `${payload.profile}：同步阶段列表`
  if (event.type.startsWith('preset.')) return `${payload.id}@${payload.version}`
  if (payload.name) return payload.name
  if (payload.type) return `${payload.type}=${payload.value}`
  if (payload.reason) return payload.reason
  if (payload.note) return payload.note
  return ''
}

export function printResult(result, options = {}) {
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }
  if (Array.isArray(result)) {
    for (const row of result) {
      process.stdout.write(`${String(row.seq).padStart(3, '0')} ${row.occurred_at} ${row.actor.padEnd(5)} ${row.type.padEnd(20)} ${row.summary}\n`)
    }
    return
  }
  process.stdout.write(YAML.stringify(result))
}
