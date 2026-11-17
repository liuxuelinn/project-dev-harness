import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

// Isolated CLI fixtures prove stage/evidence/approval enforcement, not report semantics.
const task = 'MAIN-FLOW'
async function fixture(t, profile = 'backend-only', version = 'senguo-3.4.0') {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets', version) })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Main flow gates', '--product', 'web-app', '--profile', profile])
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  const report = path.join(state.document_dir, 'fixture.md')
  await fs.writeFile(path.join(root, report), '# Isolated CLI fixture\n')
  return { root, report }
}
const start = (f, stage, expectFailure = false) => runCli(f.root, ['start-stage', task, stage], { expectFailure })
const complete = (f, stage, expectFailure = false) => runCli(f.root, ['complete-stage', task, stage], { expectFailure })
const artifact = (f, stage, name) => runCli(f.root, ['record-artifact', task, name, f.report, '--stage', stage, '--kind', 'path'])
const check = (f, stage, name, result = 'passed') => runCli(f.root, ['record-check', task, name, '--stage', stage, '--result', result, '--evidence', f.report, '--summary', 'Isolated CLI fixture'])

test('3.4 S6 requires selection review; main-flow evidence and user approval gate full testing', async t => {
  const f = await fixture(t)
  for (const stage of ['P0', 'S1', 'S2', 'S4', 'S5']) {
    await runCli(f.root, ['skip-stage', task, stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated fixture setup'])
  }
  await start(f, 'S6')
  await artifact(f, 'S6', 'test_cases')
  await artifact(f, 'S6', 'test_case_review_report')
  await check(f, 'S6', 'test_case_review')
  assert.match((await complete(f, 'S6', true)).stderr, /CHECK_REQUIRED.*main_flow_selection/s)
  await check(f, 'S6', 'main_flow_selection')
  await complete(f, 'S6')
  assert.notEqual((await start(f, 'S7', true)).code, 0)
  await start(f, 'S6M')
  assert.match((await complete(f, 'S6M', true)).stderr, /ARTIFACT_REQUIRED.*main_flow_test_report/s)
  await artifact(f, 'S6M', 'main_flow_test_report')
  await check(f, 'S6M', 'main_flow_test', 'failed')
  assert.match((await complete(f, 'S6M', true)).stderr, /CHECK_REQUIRED.*main_flow_test/s)
  await check(f, 'S6M', 'main_flow_test')
  await complete(f, 'S6M')
  const waiting = JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout)
  assert.equal(waiting.task_status, 'awaiting_user_confirmation')
  assert.equal(waiting.approvals.main_flow_test.status, 'pending')
  assert.match((await start(f, 'S7', true)).stderr, /APPROVAL_PENDING/)
  const fake = await runCli(f.root, ['approve', task, 'main_flow_test', '--actor', 'agent:codex'], { expectFailure: true })
  assert.notEqual(fake.code, 0)
  await runCli(f.root, ['approve', task, 'main_flow_test', '--actor', 'user', '--note', 'Fixture user confirms main-flow results and full testing'])
  await start(f, 'S7')
  await artifact(f, 'S7', 'test_report')
  await check(f, 'S7', 'test_environment')
  assert.match((await complete(f, 'S7', true)).stderr, /CHECK_REQUIRED.*visual_acceptance/s)
  await check(f, 'S7', 'visual_acceptance')
  await check(f, 'S7', 'product_consistency')
  await complete(f, 'S7')
  assert.equal(JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout).current_stage, 'S7A')
  await runCli(f.root, ['validate', task])
  await runCli(f.root, ['trace', task])
})

test('3.4 all testing profiles insert S6M before S7; docs-only skips it', async t => {
  const preset = path.join(TOOL_ROOT, 'presets/senguo-3.4.0')
  const { profiles } = YAML.parse(await fs.readFile(path.join(preset, 'task-profiles.yaml'), 'utf8'))
  for (const [name, profile] of Object.entries(profiles)) {
    if (name === 'docs-only') {
      assert.equal(profile.stages.includes('S6M'), false)
      assert.ok(profile.skipped.S6M)
    } else {
      assert.deepEqual(profile.stages.slice(profile.stages.indexOf('S6'), profile.stages.indexOf('S7') + 1), ['S6', 'S6M', 'S7'])
    }
  }
  const f = await fixture(t, 'docs-only')
  const state = JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout)
  assert.equal(state.stages.S6M.status, 'skipped')
  assert.equal(state.approvals.main_flow_test, undefined)
})

test('3.3 tasks retain their original testing contract after 3.4 is introduced', async t => {
  const f = await fixture(t, 'backend-only', 'senguo-3.3.0')
  const contract = JSON.parse((await runCli(f.root, ['stage-contract', 'S6', '--task', task, '--json'])).stdout)
  assert.equal(contract.outputs.checks.some(item => item.id === 'main_flow_selection'), false)
  const state = JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout)
  assert.equal(state.stages.S6M, undefined)
  assert.equal(state.preset_valid, true)
})
