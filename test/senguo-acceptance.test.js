import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

// CLI fixtures test contract enforcement, not the semantic quality of a real report.
const task = 'ACCEPT-1'
async function fixture(t, profile = 'full-stack', version = 'senguo-3.2.0') {
  const root = await createWorkspace({
    presetSource: path.join(TOOL_ROOT, 'presets', version),
  })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Acceptance gates', '--product', 'web-app', '--profile', profile])
  await fs.writeFile(path.join(root, 'docs', 'evidence.md'), '# Isolated CLI test fixture\n')
  return root
}
const start = (root, stage) => runCli(root, ['start-stage', task, stage])
const complete = (root, stage, expectFailure = false) => runCli(root, ['complete-stage', task, stage], { expectFailure })
const check = (root, stage, name, result = 'passed', summary = 'CLI test fixture') => runCli(root, [
  'record-check', task, name, '--stage', stage, '--result', result,
  '--summary', summary, '--evidence', 'docs/evidence.md',
])
const artifact = (root, stage, name) => runCli(root, [
  'record-artifact', task, name, 'docs/evidence.md', '--stage', stage, '--kind', 'path',
])
const approve = (root, name) => runCli(root, ['approve', task, name, '--actor', 'user', '--note', 'Fixture approval'])

async function toS2(root) {
  await start(root, 'P0')
  await check(root, 'P0', 'sg_cli')
  await complete(root, 'P0')
  await start(root, 'S1')
  await runCli(root, ['record-artifact', task, 'branch', 'fixture/acceptance', '--stage', 'S1', '--kind', 'text'])
  await complete(root, 'S1')
  await start(root, 'S2')
  await artifact(root, 'S2', 'implementation_plan')
}

async function toS6(root, ui) {
  await toS2(root)
  await artifact(root, 'S2', 'acceptance_criteria')
  await complete(root, 'S2')
  await approve(root, 'plan')
  if (ui) {
    await start(root, 'S3')
    await artifact(root, 'S3', 'prototype_source')
    await artifact(root, 'S3', 'ui_reference_contract')
    await check(root, 'S3', 'prototype_review')
    await complete(root, 'S3')
    await approve(root, 'prototype')
  }
  await start(root, 'S4')
  await check(root, 'S4', 'implementation')
  await complete(root, 'S4')
  await start(root, 'S5')
  await artifact(root, 'S5', 'code_review_report')
  await check(root, 'S5', 'code_review')
  await complete(root, 'S5')
  await approve(root, 'code_review')
  await start(root, 'S6')
}

test('3.2 编码前要求关键验收标准和 UI 参照约定，仍保留原型审批', async t => {
  const root = await fixture(t)
  await toS2(root)
  assert.match((await complete(root, 'S2', true)).stderr, /ARTIFACT_REQUIRED.*acceptance_criteria/s)
  await artifact(root, 'S2', 'acceptance_criteria')
  await complete(root, 'S2')
  await approve(root, 'plan')
  await start(root, 'S3')
  await artifact(root, 'S3', 'prototype_source')
  await check(root, 'S3', 'prototype_review')
  assert.match((await complete(root, 'S3', true)).stderr, /ARTIFACT_REQUIRED.*ui_reference_contract/s)
  await artifact(root, 'S3', 'ui_reference_contract')
  await complete(root, 'S3')
  assert.match((await runCli(root, ['start-stage', task, 'S4'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
})

test('3.2 S6 不能用生成用例替代评审；S7 功能通过不替代两项 UI 门禁', async t => {
  const root = await fixture(t)
  await toS6(root, true)
  await artifact(root, 'S6', 'test_cases')
  assert.match((await complete(root, 'S6', true)).stderr, /ARTIFACT_REQUIRED.*test_case_review_report/s)
  await artifact(root, 'S6', 'test_case_review_report')
  assert.match((await complete(root, 'S6', true)).stderr, /CHECK_REQUIRED.*test_case_review/s)
  await check(root, 'S6', 'test_case_review', 'failed')
  assert.match((await complete(root, 'S6', true)).stderr, /CHECK_REQUIRED/)
  await check(root, 'S6', 'test_case_review')
  await complete(root, 'S6')
  await start(root, 'S7')
  await artifact(root, 'S7', 'test_report')
  await check(root, 'S7', 'test_environment')
  assert.match((await complete(root, 'S7', true)).stderr, /CHECK_REQUIRED.*visual_acceptance/s)
  await check(root, 'S7', 'visual_acceptance')
  assert.match((await complete(root, 'S7', true)).stderr, /CHECK_REQUIRED.*product_consistency/s)
  await check(root, 'S7', 'product_consistency', 'failed')
  assert.match((await complete(root, 'S7', true)).stderr, /CHECK_REQUIRED/)
  await check(root, 'S7', 'product_consistency')
  await complete(root, 'S7')
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  assert.equal(state.current_stage, 'S7A')
  assert.equal(state.approvals.prototype.status, 'granted')
})

test('3.2 后端任务允许有依据的不适用判定，保留报告语义且不要求原型', async t => {
  const root = await fixture(t, 'backend-only')
  await toS6(root, false)
  await artifact(root, 'S6', 'test_cases')
  await artifact(root, 'S6', 'test_case_review_report')
  await check(root, 'S6', 'test_case_review')
  await complete(root, 'S6')
  await start(root, 'S7')
  await artifact(root, 'S7', 'test_report')
  await check(root, 'S7', 'test_environment')
  const summary = 'applicability=not_applicable; query-only fixture with no UI or consumer contract change; no visual tests executed'
  await check(root, 'S7', 'visual_acceptance', 'passed', summary)
  await check(root, 'S7', 'product_consistency', 'passed', summary)
  await complete(root, 'S7')
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  assert.equal(state.stages.S3.status, 'skipped')
  for (const name of ['visual_acceptance', 'product_consistency']) {
    assert.equal(state.checks.find(item => item.name === name).summary, summary)
  }
})

test('3.1 原有契约保持有效，不将新门禁注入旧任务', async t => {
  const root = await fixture(t, 'backend-only', 'senguo')
  await toS2(root)
  await complete(root, 'S2') // Legacy contract does not require acceptance_criteria.
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  assert.equal(state.preset.version, '3.1.0')
  assert.equal(state.stages.S2.status, 'completed')
  const validation = await runCli(root, ['validate', task])
  assert.equal(validation.code, 0)
})
