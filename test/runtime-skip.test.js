import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'
import { assertCanStartStage } from '../src/workflow/gates.js'

test('仅允许用户跳过 Preset 明确开放的当前阶段', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'SKIP-1', '--name', 'Runtime skip', '--product', 'web-app', '--profile', 'standard'])

  const buildContract = JSON.parse((await runCli(root, ['stage-contract', 'BUILD', '--json'])).stdout)
  const checkContract = JSON.parse((await runCli(root, ['stage-contract', 'CHECK', '--json'])).stdout)
  assert.equal(buildContract.stage.allow_user_skip, true)
  assert.equal(checkContract.stage.allow_user_skip, false)

  const forbidden = await runCli(root, [
    'skip-stage', 'SKIP-1', 'CHECK', '--actor', 'user', '--reason', 'Skip check',
  ], { expectFailure: true })
  assert.match(forbidden.stderr, /STAGE_SKIP_FORBIDDEN/)

  await runCli(root, ['start-stage', 'SKIP-1', 'CHECK'])
  await runCli(root, ['record-check', 'SKIP-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'SKIP-1', 'CHECK'])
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
    'skip-stage', 'SKIP-1', 'BUILD', '--actor', 'agent:test', '--reason', 'User requested skip',
  ], { expectFailure: true })
  assert.match(wrongActor.stderr, /STAGE_SKIP_ACTOR_REQUIRED/)

  await runCli(root, [
    'skip-stage', 'SKIP-1', 'BUILD', '--actor', 'user', '--reason', 'User requested skip',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'SKIP-1', '--json'])).stdout)
  assert.equal(status.stages.BUILD.status, 'skipped')
  assert.equal(status.stages.BUILD.skip_reason, 'User requested skip')
  assert.equal(status.current_stage, 'DELIVER')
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
