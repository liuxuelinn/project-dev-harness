import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'
import { assertCanSkipStage, assertCanStartStage, assertCanUnskipStage } from '../src/workflow/gates.js'
import { createEvent } from '../src/events/event.js'
import { projectEvents } from '../src/projector/reducer.js'

test('用户明确确认后可跳过任意当前阶段并记录确认事实', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'SKIP-1', '--name', 'Runtime skip', '--product', 'web-app', '--profile', 'standard'])

  const buildContract = JSON.parse((await runCli(root, ['stage-contract', 'BUILD', '--json'])).stdout)
  const checkContract = JSON.parse((await runCli(root, ['stage-contract', 'CHECK', '--json'])).stdout)
  assert.equal(buildContract.stage.allow_user_skip, true)
  assert.equal(checkContract.stage.allow_user_skip, true)

  await runCli(root, [
    'skip-stage', 'SKIP-1', 'CHECK', '--actor', 'user', '--confirm-skip', '--reason', 'User confirmed skip',
  ])
  await runCli(root, ['start-stage', 'SKIP-1', 'PLAN'])
  const documentDir = path.join(root, 'docs', 'SKIP-1-Runtime-skip')
  const planFile = path.join(documentDir, 'plan.md')
  await fs.writeFile(planFile, '# Plan\n')
  await runCli(root, [
    'record-artifact', 'SKIP-1', 'plan', path.relative(root, planFile), '--stage', 'PLAN', '--kind', 'path',
  ])
  await runCli(root, ['complete-stage', 'SKIP-1', 'PLAN'])
  await runCli(root, ['approve', 'SKIP-1', 'review', '--actor', 'user'])
  await runCli(root, ['start-stage', 'SKIP-1', 'BUILD'])

  const wrongActor = await runCli(root, [
    'skip-stage', 'SKIP-1', 'BUILD', '--actor', 'agent:test', '--confirm-skip', '--reason', 'User requested skip',
  ], { expectFailure: true })
  assert.match(wrongActor.stderr, /STAGE_SKIP_ACTOR_REQUIRED/)

  await runCli(root, [
    'skip-stage', 'SKIP-1', 'BUILD', '--actor', 'user', '--confirm-skip', '--reason', 'User requested skip',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'SKIP-1', '--json'])).stdout)
  assert.equal(status.stages.BUILD.status, 'skipped')
  assert.equal(status.stages.BUILD.skip_reason, 'User requested skip')
  assert.equal(status.current_stage, 'DELIVER')

  const events = await fs.readFile(path.join(root, '.harness', 'tasks', 'SKIP-1', 'events.jsonl'), 'utf8')
  assert.match(events, /"user_confirmed":true/)
  assert.match(events, /"confirmation_source":"user"/)
})

test('S3 可按页面影响评估由负责人自动跳过，其他阶段不能使用该路径', () => {
  const config = { stages: [{ id: 'S3' }] }
  const state = {
    status: 'active',
    current_stage: 'S3',
    selected_stages: ['S3'],
    stages: { S3: { selected: true, status: 'pending' } },
    approvals: {},
    blockers: [],
  }
  assert.doesNotThrow(() => assertCanSkipStage(config, state, 'S3', 'agent:codex', { autoSkipPrototype: true }))
  assert.throws(
    () => assertCanSkipStage(config, state, 'S3', 'agent:codex'),
    (error) => error?.code === 'STAGE_SKIP_ACTOR_REQUIRED',
  )
  assert.throws(
    () => assertCanSkipStage(config, { ...state, current_stage: 'S4' }, 'S3', 'agent:codex', { autoSkipPrototype: true }),
    (error) => error?.code === 'STAGE_OUT_OF_ORDER',
  )
})

test('已跳过阶段不再要求该阶段的后置审批', () => {
  const config = {
    stages: [
      { id: 'S3', name: 'Prototype', approvals_after: ['prototype'], allow_user_skip: true },
      { id: 'S4', name: 'Implementation', approvals_after: [] },
    ],
  }
  const state = {
    status: 'active',
    current_stage: 'S4',
    selected_stages: ['S3', 'S4'],
    stages: {
      S3: { selected: true, status: 'skipped' },
      S4: { selected: true, status: 'pending' },
    },
    approvals: {},
    blockers: [],
  }

  assert.doesNotThrow(() => assertCanStartStage(config, state, 'S4'))
})

test('已完成阶段仍要求其后置审批', () => {
  const config = {
    stages: [
      { id: 'S3', name: 'Prototype', approvals_after: ['prototype'], allow_user_skip: true },
      { id: 'S4', name: 'Implementation', approvals_after: [] },
    ],
  }
  const state = {
    status: 'active',
    current_stage: 'S4',
    selected_stages: ['S3', 'S4'],
    stages: {
      S3: { selected: true, status: 'completed' },
      S4: { selected: true, status: 'pending' },
    },
    approvals: {},
    blockers: [],
  }

  assert.throws(
    () => assertCanStartStage(config, state, 'S4'),
    (error) => error?.code === 'APPROVAL_REQUIRED',
  )
})

test('用户明确确认后可撤销已登记的阶段跳过', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'UNSKIP-1', '--name', 'Runtime unskip', '--product', 'web-app', '--profile', 'standard'])
  await runCli(root, ['skip-stage', 'UNSKIP-1', 'CHECK', '--actor', 'user', '--confirm-skip', '--reason', '暂不需要检查'])

  const wrongActor = await runCli(root, [
    'unskip-stage', 'UNSKIP-1', 'CHECK', '--actor', 'agent:test', '--confirm-skip', '--reason', '恢复检查阶段',
  ], { expectFailure: true })
  assert.match(wrongActor.stderr, /STAGE_UNSKIP_ACTOR_REQUIRED/)

  await runCli(root, [
    'unskip-stage', 'UNSKIP-1', 'CHECK', '--actor', 'user', '--confirm-skip', '--reason', '用户要求恢复检查阶段',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'UNSKIP-1', '--json'])).stdout)
  assert.equal(status.stages.CHECK.status, 'pending')
  assert.equal(status.current_stage, 'CHECK')
  const events = await fs.readFile(path.join(root, '.harness', 'tasks', 'UNSKIP-1', 'events.jsonl'), 'utf8')
  assert.match(events, /"type":"stage.unskipped"/)
  assert.match(events, /"confirmation_source":"user"/)
})

test('撤销前置阶段跳过前必须确认撤销后续已完成阶段', () => {
  const config = { stages: [{ id: 'S1' }, { id: 'S2' }] }
  const state = {
    status: 'active',
    selected_stages: ['S1', 'S2'],
    stages: { S1: { selected: true, status: 'skipped' }, S2: { selected: true, status: 'completed' } },
  }
  assert.throws(
    () => assertCanUnskipStage(config, state, 'S1', 'user'),
    (error) => error?.code === 'STAGE_COMPLETED_REVOCATION_REQUIRED',
  )
  assert.deepEqual(
    assertCanUnskipStage(config, state, 'S1', 'user', { confirmRevokeCompleted: true }),
    ['S2'],
  )
})

test('显式确认后撤销跳过会重开后续已完成阶段并使其审批重新等待', async t => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'UNSKIP-2', '--name', 'Runtime unskip completed', '--product', 'web-app', '--profile', 'standard'])
  await runCli(root, [
    'skip-stage', 'UNSKIP-2', 'CHECK', '--actor', 'user', '--confirm-skip', '--reason', '暂不需要检查',
  ])
  await runCli(root, ['start-stage', 'UNSKIP-2', 'PLAN'])
  const documentDir = path.join(root, 'docs', 'UNSKIP-2-Runtime-unskip-completed')
  const planFile = path.join(documentDir, 'plan.md')
  await fs.writeFile(planFile, '# Plan\n')
  await runCli(root, [
    'record-artifact', 'UNSKIP-2', 'plan', path.relative(root, planFile), '--stage', 'PLAN', '--kind', 'path',
  ])
  await runCli(root, ['complete-stage', 'UNSKIP-2', 'PLAN'])
  await runCli(root, ['approve', 'UNSKIP-2', 'review', '--actor', 'user'])
  await runCli(root, ['start-stage', 'UNSKIP-2', 'BUILD'])
  await runCli(root, ['record-check', 'UNSKIP-2', 'implementation', '--stage', 'BUILD', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'UNSKIP-2', 'BUILD'])

  const rejected = await runCli(root, [
    'unskip-stage', 'UNSKIP-2', 'CHECK', '--actor', 'user', '--confirm-skip', '--reason', '恢复检查阶段',
  ], { expectFailure: true })
  assert.match(rejected.stderr, /STAGE_COMPLETED_REVOCATION_REQUIRED/)

  await runCli(root, [
    'unskip-stage', 'UNSKIP-2', 'CHECK', '--actor', 'user', '--confirm-skip',
    '--confirm-revoke-completed', '--reason', '用户确认恢复检查并撤销后续已完成阶段',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'UNSKIP-2', '--json'])).stdout)
  assert.equal(status.current_stage, 'CHECK')
  assert.equal(status.stages.CHECK.status, 'pending')
  assert.equal(status.stages.PLAN.status, 'pending')
  assert.equal(status.stages.PLAN.started_at, null)
  assert.equal(status.stages.BUILD.status, 'pending')
  assert.equal(status.approvals.review.status, 'revoked')
  assert.equal(status.artifacts.find((item) => item.stage === 'PLAN').invalidated, true)
  assert.equal(status.checks.find((item) => item.stage === 'BUILD').invalidated, true)

  await runCli(root, ['start-stage', 'UNSKIP-2', 'CHECK'])
  await runCli(root, ['record-check', 'UNSKIP-2', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'UNSKIP-2', 'CHECK'])
  await runCli(root, ['start-stage', 'UNSKIP-2', 'PLAN'])
  const stalePlan = await runCli(root, ['complete-stage', 'UNSKIP-2', 'PLAN'], { expectFailure: true })
  assert.match(stalePlan.stderr, /ARTIFACT_REQUIRED/)
  await runCli(root, [
    'record-artifact', 'UNSKIP-2', 'plan', path.relative(root, planFile), '--stage', 'PLAN', '--kind', 'path',
  ])
  await runCli(root, ['complete-stage', 'UNSKIP-2', 'PLAN'])
  await runCli(root, ['approve', 'UNSKIP-2', 'review', '--actor', 'user'])
  await runCli(root, ['start-stage', 'UNSKIP-2', 'BUILD'])
  const staleBuild = await runCli(root, ['complete-stage', 'UNSKIP-2', 'BUILD'], { expectFailure: true })
  assert.match(staleBuild.stderr, /CHECK_REQUIRED/)
})

test('事件投影拒绝重复的已完成阶段撤销列表', () => {
  const taskId = 'UNSKIP-INVALID-EVENT'
  const events = []
  const add = (type, payload, actor = 'agent:test') => events.push(createEvent({ taskId, type, payload, actor }))
  add('task.created', { name: 'Invalid unskip event', product: 'web-app', product_name: 'Web app', repositories: [], document_dir: 'docs/invalid' })
  add('preset.bound', { id: 'basic', name: 'Basic', version: '1.0.0', fingerprint: 'fingerprint' })
  add('profile.selected', {
    profile: 'standard',
    profile_name: 'Standard',
    selected_stages: ['A', 'B', 'C'],
    all_stages: [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }, { id: 'C', name: 'C' }],
  })
  add('stage.skipped', { stage: 'A', reason: 'skip', runtime_skip: true, user_confirmed: true, confirmation_source: 'user' }, 'user')
  add('stage.started', { stage: 'B' })
  add('stage.completed', { stage: 'B' })
  add('stage.started', { stage: 'C' })
  add('stage.completed', { stage: 'C' })
  add('stage.unskipped', {
    stage: 'A',
    reason: 'invalid',
    user_confirmed: true,
    confirmation_source: 'user',
    revoke_completed_stages: ['B', 'B'],
  }, 'user')
  assert.throws(() => projectEvents(events, taskId), /必须同时明确处理所有后续已完成阶段/)
})
