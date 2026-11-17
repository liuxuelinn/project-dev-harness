import { migrateProfileState } from '../src/projector/profile-migration.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createEvent } from '../src/events/event.js'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

const task = 'MIGRATE-STAGES'
const status = async root => JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
async function fixture(t, profile = 'backend-only') {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets/senguo-3.3.0') })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Migration fixture', '--product', 'web-app', '--profile', profile])
  const target = path.join(root, '.harness/next-preset')
  await fs.cp(path.join(TOOL_ROOT, 'presets/senguo-3.4.0'), target, { recursive: true })
  return { root, target, events: path.join(root, '.harness/tasks', task, 'events.jsonl') }
}
async function reachReviewApproval(root) {
  for (const stage of ['P0', 'S1', 'S2', 'S4']) {
    await runCli(root, ['skip-stage', task, stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated fixture setup'])
  }
  const state = await status(root)
  const report = path.join(state.document_dir, 'review.md')
  await fs.writeFile(path.join(root, report), '# Review fixture\n')
  await runCli(root, ['start-stage', task, 'S5'])
  await runCli(root, ['record-artifact', task, 'code_review_report', report, '--stage', 'S5', '--kind', 'path'])
  await runCli(root, ['record-check', task, 'code_review', '--stage', 'S5', '--result', 'passed'])
  await runCli(root, ['complete-stage', task, 'S5'])
  return report
}
const migrate = (f, expectFailure = false) => runCli(f.root, ['migrate-preset', task, '--preset', f.target, '--actor', 'user', '--note', 'Fixture user approves stage migration'], { expectFailure })

test('explicit migration inserts S6M and preserves stages, evidence, approvals and append-only history', async t => {
  const f = await fixture(t)
  const report = await reachReviewApproval(f.root)
  const before = await status(f.root)
  const history = await fs.readFile(f.events, 'utf8')
  await migrate(f)
  const after = await status(f.root)
  assert.equal(after.preset.version, '3.4.0')
  assert.deepEqual(after.selected_stages.slice(after.selected_stages.indexOf('S6'), after.selected_stages.indexOf('S7') + 1), ['S6', 'S6M', 'S7'])
  assert.equal(after.stages.S6M.status, 'pending')
  assert.equal(after.stages.S6M.started_at, null)
  assert.equal(after.current_stage, 'S6')
  assert.deepEqual(after.approvals, before.approvals)
  assert.deepEqual(after.artifacts, before.artifacts)
  assert.deepEqual(after.checks, before.checks)
  for (const id of before.stage_order) assert.deepEqual(after.stages[id], { ...before.stages[id], name: after.stages[id].name })
  assert.ok((await fs.readFile(f.events, 'utf8')).startsWith(history))
  assert.match((await runCli(f.root, ['start-stage', task, 'S6'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
  await runCli(f.root, ['approve', task, 'code_review', '--actor', 'user'])
  await runCli(f.root, ['start-stage', task, 'S6'])
  for (const name of ['test_cases', 'test_case_review_report']) await runCli(f.root, ['record-artifact', task, name, report, '--stage', 'S6', '--kind', 'path'])
  for (const name of ['test_case_review', 'main_flow_selection']) await runCli(f.root, ['record-check', task, name, '--stage', 'S6', '--result', 'passed'])
  await runCli(f.root, ['complete-stage', task, 'S6'])
  assert.equal((await status(f.root)).current_stage, 'S6M')
  assert.match((await runCli(f.root, ['start-stage', task, 'S7'], { expectFailure: true })).stderr, /STAGE_OUT_OF_ORDER/)
  await runCli(f.root, ['start-stage', task, 'S6M'])
  await runCli(f.root, ['record-artifact', task, 'main_flow_test_report', report, '--stage', 'S6M', '--kind', 'path'])
  await runCli(f.root, ['record-check', task, 'main_flow_test', '--stage', 'S6M', '--result', 'passed'])
  await runCli(f.root, ['complete-stage', task, 'S6M'])
  assert.equal((await status(f.root)).approvals.main_flow_test.status, 'pending')
  assert.match((await runCli(f.root, ['start-stage', task, 'S7'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
  await runCli(f.root, ['rebuild', task])
  await runCli(f.root, ['validate', task])
})

test('same-version migration repairs old version-only migration without rewriting it, then rejects a no-op', async t => {
  const f = await fixture(t)
  const before = await status(f.root)
  const target = { ...JSON.parse((await runCli(f.root, ['stage-contract', 'S6', '--preset', f.target, '--json'])).stdout).preset, name: before.preset.name, path: f.target }
  // Simulate the old tool's append-only version migration, not an edited history.
  const oldEvent = createEvent({ taskId: task, actor: 'user', type: 'preset.migrated', payload: { ...target, note: 'Old tool fixture migration' } })
  await fs.appendFile(f.events, JSON.stringify(oldEvent) + '\n')
  await runCli(f.root, ['rebuild', task])
  assert.equal((await status(f.root)).stages.S6M, undefined)
  const prefix = await fs.readFile(f.events, 'utf8')
  await migrate(f)
  const after = await status(f.root)
  assert.equal(after.stages.S6M.status, 'pending')
  assert.equal(after.preset_migrations.length, 1)
  assert.equal(after.preset.bound_at, oldEvent.occurred_at)
  assert.deepEqual(after.approvals, before.approvals)
  const repaired = await fs.readFile(f.events, 'utf8')
  assert.ok(repaired.startsWith(prefix))
  assert.match((await migrate(f, true)).stderr, /PRESET_ALREADY_CURRENT/)
  assert.equal(await fs.readFile(f.events, 'utf8'), repaired)
})

test('migration adds profile-excluded stages as skipped, not selected or approved', async t => {
  const f = await fixture(t, 'docs-only')
  await migrate(f)
  const after = await status(f.root)
  assert.equal(after.selected_stages.includes('S6M'), false)
  assert.equal(after.stages.S6M.status, 'skipped')
  assert.equal(after.approvals.main_flow_test, undefined)
  await runCli(f.root, ['validate', task])
})


test('migration refuses insertion before an active downstream stage without appending any event', async t => {
  const f = await fixture(t)
  for (const stage of ['P0', 'S1', 'S2', 'S4', 'S5', 'S6']) {
    await runCli(f.root, ['skip-stage', task, stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated fixture setup'])
  }
  await runCli(f.root, ['start-stage', task, 'S7'])
  const before = await fs.readFile(f.events, 'utf8')
  assert.match((await migrate(f, true)).stderr, /PROFILE_MIGRATION_UNSAFE/)
  assert.equal(await fs.readFile(f.events, 'utf8'), before)
  assert.equal((await status(f.root)).preset.version, '3.3.0')
})

test('new evidence on a completed stage is not silently considered satisfied', async t => {
  const f = await fixture(t)
  const report = await reachReviewApproval(f.root)
  await runCli(f.root, ['approve', task, 'code_review', '--actor', 'user'])
  await runCli(f.root, ['start-stage', task, 'S6'])
  for (const name of ['test_cases', 'test_case_review_report']) await runCli(f.root, ['record-artifact', task, name, report, '--stage', 'S6', '--kind', 'path'])
  await runCli(f.root, ['record-check', task, 'test_case_review', '--stage', 'S6', '--result', 'passed'])
  await runCli(f.root, ['complete-stage', task, 'S6'])
  const before = await fs.readFile(f.events, 'utf8')
  assert.match((await migrate(f, true)).stderr, /MIGRATION_EVIDENCE_REQUIRED.*main_flow_selection/s)
  assert.equal(await fs.readFile(f.events, 'utf8'), before)
})

function graphFixture() {
  const makeStage = (name, status) => ({ name, selected: true, status, started_at: 'before', completed_at: status === 'completed' ? 'before' : null, skipped_at: null, skip_reason: null })
  const state = { profile: 'p', profile_name: 'Profile', status: 'active', stage_order: ['A', 'B'], selected_stages: ['A', 'B'], stages: { A: makeStage('A', 'completed'), B: makeStage('B', 'pending') } }
  const payload = { profile: 'p', profile_name: 'Profile', all_stages: [{ id: 'A', name: 'A' }, { id: 'NEW', name: 'New' }, { id: 'B', name: 'B' }], selected_stages: ['A', 'NEW', 'B'] }
  return { state, payload }
}

test('graph synchronization preserves runtime skip facts and rejects unsafe structural changes', () => {
  const { state, payload } = graphFixture()
  state.stages.B = { ...state.stages.B, status: 'skipped', skipped_at: 'user-time', skip_reason: 'User explicitly skipped' }
  const migrated = migrateProfileState(state, payload)
  assert.deepEqual(migrated.stages.B, state.stages.B)
  assert.equal(migrated.stages.NEW.status, 'pending')
  for (const alter of [
    p => { p.all_stages.reverse(); p.selected_stages.reverse() },
    p => { p.all_stages.pop(); p.selected_stages.pop() },
    p => { p.selected_stages = ['A', 'NEW'] },
    p => { p.all_stages.push(p.all_stages[0]) },
    p => { p.selected_stages.push('UNKNOWN') },
  ]) {
    const changed = structuredClone(payload)
    alter(changed)
    assert.throws(() => migrateProfileState(state, changed), { code: 'PROFILE_MIGRATION_INVALID' })
  }
  const completed = structuredClone(state)
  completed.status = 'completed'
  assert.throws(() => migrateProfileState(completed, payload), { code: 'PROFILE_MIGRATION_UNSAFE' })
})
