import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'
import { createEngineContext, loadRuntimeConfig, loadWorkspaceConfig } from '../src/workflow/config.js'

test('通用 CLI 使用 Workspace 产品和自定义 Preset', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'DOC-1',
    '--name', 'Documentation update',
    '--product', 'web-app',
    '--profile', 'docs-only',
    '--actor', 'agent:test',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'DOC-1', '--json'])).stdout)
  assert.equal(status.current_stage, 'CHECK')
  assert.equal(status.task_status, 'executing')
  assert.equal(status.stages.BUILD.status, 'skipped')
  assert.equal(status.preset.id, 'basic')
  assert.equal(status.preset_valid, true)
})

test('旧任务投影缺少派生状态字段时仍可读取和校验', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, [
    'init', 'LEGACY-STATUS', '--name', 'Legacy status', '--product', 'web-app', '--profile', 'docs-only',
  ])
  const stateFile = path.join(root, '.harness', 'tasks', 'LEGACY-STATUS', 'task.yaml')
  const stored = YAML.parse(await fs.readFile(stateFile, 'utf8'))
  delete stored.task_status
  delete stored.recovery_attempts
  await fs.writeFile(stateFile, `# legacy projection\n${YAML.stringify(stored)}`)
  const status = JSON.parse((await runCli(root, ['status', 'LEGACY-STATUS', '--json'])).stdout)
  assert.equal(status.task_status, 'executing')
  assert.equal(status.projection_valid, true)
  assert.equal((await runCli(root, ['validate', 'LEGACY-STATUS'])).code, 0)
})

test('CLI 执行中性阶段门禁、审批与快照重建', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'FULL-1',
    '--name', 'Full workflow',
    '--product', 'web-app',
    '--profile', 'standard',
    '--actor', 'agent:test',
  ])

  await runCli(root, ['start-stage', 'FULL-1', 'CHECK', '--actor', 'agent:test'])
  const missingCheck = await runCli(root, ['complete-stage', 'FULL-1', 'CHECK'], { expectFailure: true })
  assert.match(missingCheck.stderr, /CHECK_REQUIRED/)
  await runCli(root, ['record-check', 'FULL-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'FULL-1', 'CHECK'])

  await runCli(root, ['start-stage', 'FULL-1', 'PLAN'])
  const documentDir = path.join(root, 'docs', 'FULL-1-Full-workflow')
  const planFile = path.join(documentDir, 'plan.md')
  await fs.writeFile(planFile, '# Plan\n')
  await runCli(root, [
    'record-artifact', 'FULL-1', 'plan',
    path.relative(root, planFile), '--stage', 'PLAN', '--kind', 'path',
  ])
  await runCli(root, ['complete-stage', 'FULL-1', 'PLAN'])
  const awaitingApproval = JSON.parse((await runCli(root, ['status', 'FULL-1', '--json'])).stdout)
  assert.equal(awaitingApproval.task_status, 'awaiting_user_confirmation')

  const noApproval = await runCli(root, ['start-stage', 'FULL-1', 'BUILD'], { expectFailure: true })
  assert.match(noApproval.stderr, /APPROVAL_PENDING/)
  await runCli(root, ['approve', 'FULL-1', 'review', '--actor', 'user', '--note', 'Approved'])
  await runCli(root, ['start-stage', 'FULL-1', 'BUILD', '--actor', 'agent:test'])

  const stateFile = path.join(root, '.harness', 'tasks', 'FULL-1', 'task.yaml')
  const before = await fs.readFile(stateFile, 'utf8')
  await fs.rm(stateFile)
  const invalid = await runCli(root, ['validate', 'FULL-1'], { expectFailure: true })
  assert.match(invalid.stderr, /PROJECTION_MISMATCH/)
  await runCli(root, ['rebuild', 'FULL-1'])
  assert.equal(await fs.readFile(stateFile, 'utf8'), before)
  assert.equal(JSON.parse((await runCli(root, ['validate', 'FULL-1', '--json'])).stdout).valid, true)
})

test('Preset 指纹变化阻止推进，显式迁移后恢复', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'MIG-1', '--name', 'Preset migration', '--product', 'api-service', '--profile', 'standard'])

  const skillMapFile = path.join(root, '.harness', 'preset', 'skill-map.yaml')
  const original = await fs.readFile(skillMapFile, 'utf8')
  await fs.writeFile(skillMapFile, original.replace('Check the local environment.', 'Check the local environment carefully.'))

  const presetStatus = JSON.parse((await runCli(root, ['preset-status', 'MIG-1', '--json'])).stdout)
  assert.equal(presetStatus.matches, false)
  const blocked = await runCli(root, ['start-stage', 'MIG-1', 'CHECK'], { expectFailure: true })
  assert.match(blocked.stderr, /PRESET_MISMATCH/)
  const wrongActor = await runCli(root, ['migrate-preset', 'MIG-1', '--note', 'Update'], { expectFailure: true })
  assert.match(wrongActor.stderr, /PRESET_ACTOR_REQUIRED/)
  await runCli(root, ['migrate-preset', 'MIG-1', '--actor', 'user', '--note', 'Approved preset update'])
  await runCli(root, ['start-stage', 'MIG-1', 'CHECK', '--actor', 'agent:test'])
  const status = JSON.parse((await runCli(root, ['status', 'MIG-1', '--json'])).stdout)
  assert.equal(status.preset_migrations.length, 1)
  assert.equal(status.preset_valid, true)
})

test('阻塞项阻止阶段推进，解除后恢复原状态', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'BLOCK-1', '--name', 'Blocked flow', '--product', 'api-service', '--profile', 'standard'])
  await runCli(root, ['start-stage', 'BLOCK-1', 'CHECK'])
  const withoutRecovery = await runCli(root, ['block', 'BLOCK-1', 'CHECK', '--reason', 'Waiting for environment'], { expectFailure: true })
  assert.match(withoutRecovery.stderr, /RECOVERY_ATTEMPT_REQUIRED/)
  await runCli(root, [
    'record-recovery', 'BLOCK-1', 'CHECK', '--result', 'passed',
    '--action', '检查环境', '--summary', '环境检查暂时通过但尚未完成阻塞处理',
  ])
  const afterPassedRecovery = await runCli(root, ['block', 'BLOCK-1', 'CHECK', '--reason', 'Waiting for environment'], { expectFailure: true })
  assert.match(afterPassedRecovery.stderr, /RECOVERY_ATTEMPT_REQUIRED/)
  await runCli(root, [
    'record-recovery', 'BLOCK-1', 'CHECK', '--result', 'failed',
    '--action', '准备测试环境', '--summary', '环境仍不可用',
  ])
  await runCli(root, ['block', 'BLOCK-1', 'CHECK', '--reason', 'Waiting for environment'])
  const status = JSON.parse((await runCli(root, ['status', 'BLOCK-1', '--json'])).stdout)
  const blocker = status.blockers.find((item) => item.status === 'open')
  assert.equal(status.stages.CHECK.status, 'blocked')
  assert.equal(status.task_status, 'awaiting_user_confirmation')
  await runCli(root, ['unblock', 'BLOCK-1', blocker.id, '--note', 'Environment restored'])
  const resumed = JSON.parse((await runCli(root, ['status', 'BLOCK-1', '--json'])).stdout)
  assert.equal(resumed.stages.CHECK.status, 'in_progress')
  assert.equal(resumed.task_status, 'executing')
  const reusedRecovery = await runCli(root, ['block', 'BLOCK-1', 'CHECK', '--reason', 'Waiting again'], { expectFailure: true })
  assert.match(reusedRecovery.stderr, /RECOVERY_ATTEMPT_REQUIRED/)
})

test('森果 Preset 作为独立发行配置加载', async (t) => {
  const products = `schema_version: 1
products:
  producer-backend:
    name: 产地后端
    repositories: [producer-backend]
`
  const root = await createWorkspace({
    presetSource: path.join(TOOL_ROOT, 'presets', 'senguo'),
    products,
    repositories: ['producer-backend'],
  })
  t.after(() => cleanupWorkspace(root))

  const engine = await createEngineContext(TOOL_ROOT)
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  const runtime = await loadRuntimeConfig(engine, workspace)
  const prototypeStage = runtime.stages.find((stage) => stage.id === 'S3')
  const implementationStage = runtime.stages.find((stage) => stage.id === 'S4')
  const reviewStage = runtime.stages.find((stage) => stage.id === 'S5')
  const finalReviewStage = runtime.stages.find((stage) => stage.id === 'S7A')
  assert.equal(runtime.preset.version, '3.1.0')
  assert.deepEqual(prototypeStage.required_artifacts, ['prototype_source'])
  assert.deepEqual(prototypeStage.required_checks, ['prototype_review'])
  assert.deepEqual(prototypeStage.approvals_after, ['prototype'])
  assert.equal(prototypeStage.allow_user_skip, true)
  assert.equal(implementationStage.name, '前后端代码开发')
  assert.deepEqual(implementationStage.required_checks, ['implementation'])
  assert.deepEqual(reviewStage.required_artifacts, ['code_review_report'])
  assert.deepEqual(reviewStage.required_checks, ['code_review'])
  assert.deepEqual(reviewStage.approvals_after, ['code_review'])
  assert.equal(runtime.preset.skillMap.S5.review.controller_skill, 'iterative-code-review')
  assert.equal(runtime.preset.skillMap.S5.review.default_review_skill, 'code-review-excellence')
  assert.equal(runtime.preset.skillMap.S5.review.max_fix_rounds, 5)
  assert.deepEqual(runtime.preset.skillMap.S5.outputs.artifacts, ['code_review_report'])
  assert.deepEqual(runtime.preset.skillMap.S5.outputs.checks, ['code_review'])
  assert.deepEqual(runtime.preset.skillMap.S5.approvals, ['code_review'])
  assert.deepEqual(runtime.evidenceCatalog.artifacts.code_review_report.allowed_kinds, ['path', 'url'])
  const contract = JSON.parse((await runCli(root, ['stage-contract', 'S5', '--json'])).stdout)
  assert.equal(contract.stage.id, 'S5')
  assert.deepEqual(contract.outputs.artifacts[0], {
    id: 'code_review_report',
    name: '代码审查报告',
    description: '记录审查发现、修复结果、验证结果和干净复审结论的报告。',
    allowed_kinds: ['path', 'url'],
  })
  assert.equal(contract.outputs.checks[0].id, 'code_review')
  assert.equal(contract.approvals[0].actor, 'user')
  assert.deepEqual(finalReviewStage.required_artifacts, ['final_code_review_report'])
  assert.deepEqual(finalReviewStage.required_checks, ['final_code_review', 'post_review_verification'])
  assert.equal(runtime.preset.skillMap.S7A.review.controller_skill, 'iterative-code-review')
  assert.deepEqual(runtime.preset.skillMap.S3.skills, ['design-standard', 'pen-prototype-design'])
  assert.deepEqual(
    runtime.profiles['full-stack'].stages.slice(2, 6),
    ['S2', 'S3', 'S4', 'S5'],
  )
  assert.deepEqual(runtime.profiles['full-stack'].stages.slice(6, 10), ['S6', 'S7', 'S7A', 'S8'])

  const current = JSON.parse((await runCli(root, ['preset-status', '--json'])).stdout)
  assert.equal(current.current.id, 'senguo')
  await runCli(root, [
    'init', 'SG-1', '--name', '产地后端任务', '--product', 'producer-backend', '--profile', 'backend-only',
  ])
  const status = JSON.parse((await runCli(root, ['status', 'SG-1', '--json'])).stdout)
  assert.equal(status.current_stage, 'P0')
  assert.equal(status.stages.S3.status, 'skipped')
})
