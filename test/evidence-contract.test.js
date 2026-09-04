import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

test('Preset 加载时拒绝 stages 与 Skill Map 证据契约不一致', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const file = path.join(root, '.harness', 'preset', 'skill-map.yaml')
  const skillMap = YAML.parse(await fs.readFile(file, 'utf8'))
  skillMap.stages.PLAN.outputs.artifacts = ['release']
  await fs.writeFile(file, YAML.stringify(skillMap))

  const result = await runCli(root, ['preset-status'], { expectFailure: true })
  assert.match(result.stderr, /EVIDENCE_CONTRACT_MISMATCH/)
})

test('Preset 加载时拒绝未在 Evidence Catalog 定义的引用', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const file = path.join(root, '.harness', 'preset', 'evidence-catalog.yaml')
  const catalog = YAML.parse(await fs.readFile(file, 'utf8'))
  delete catalog.checks.environment
  await fs.writeFile(file, YAML.stringify(catalog))

  const result = await runCli(root, ['preset-status'], { expectFailure: true })
  assert.match(result.stderr, /EVIDENCE_UNKNOWN/)
})

test('证据登记只接受当前阶段声明的名称和 Catalog 允许的类型', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'EVIDENCE-1', '--name', 'Evidence contract', '--product', 'web-app', '--profile', 'standard'])
  await runCli(root, ['start-stage', 'EVIDENCE-1', 'CHECK'])

  const undeclaredCheck = await runCli(root, [
    'record-check', 'EVIDENCE-1', 'implementation', '--stage', 'CHECK', '--result', 'passed',
  ], { expectFailure: true })
  assert.match(undeclaredCheck.stderr, /CHECK_UNDECLARED/)

  await runCli(root, ['record-check', 'EVIDENCE-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'EVIDENCE-1', 'CHECK'])
  await runCli(root, ['start-stage', 'EVIDENCE-1', 'PLAN'])
  const plan = path.join(root, 'docs', 'EVIDENCE-1-Evidence-contract', 'plan.md')
  await fs.writeFile(plan, '# Plan\n')

  const undeclaredArtifact = await runCli(root, [
    'record-artifact', 'EVIDENCE-1', 'release', 'release-1', '--stage', 'PLAN', '--kind', 'text',
  ], { expectFailure: true })
  assert.match(undeclaredArtifact.stderr, /ARTIFACT_UNDECLARED/)

  const forbiddenKind = await runCli(root, [
    'record-artifact', 'EVIDENCE-1', 'plan', 'inline plan', '--stage', 'PLAN', '--kind', 'text',
  ], { expectFailure: true })
  assert.match(forbiddenKind.stderr, /ARTIFACT_KIND_FORBIDDEN/)

  await runCli(root, [
    'record-artifact', 'EVIDENCE-1', 'plan', path.relative(root, plan), '--stage', 'PLAN', '--kind', 'path',
  ])
  await runCli(root, ['complete-stage', 'EVIDENCE-1', 'PLAN'])
  const status = JSON.parse((await runCli(root, ['status', 'EVIDENCE-1', '--json'])).stdout)
  assert.equal(status.approvals.review.status, 'pending')
})

test('审批名称必须来自 Evidence Catalog', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'APPROVAL-1', '--name', 'Approval catalog', '--product', 'web-app', '--profile', 'standard'])
  const result = await runCli(root, [
    'require-approval', 'APPROVAL-1', 'unknown_approval', '--reason', 'Should fail',
  ], { expectFailure: true })
  assert.match(result.stderr, /APPROVAL_UNKNOWN/)
})
