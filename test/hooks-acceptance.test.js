import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { dispatchHook, hooksCommand } from '../src/hooks/commands.js'
import { bindSession, sessionFile } from '../src/hooks/context.js'
import { inAcceptance } from '../src/hooks/snapshot-notices.js'
import { atomicJson, readJson } from '../src/hooks/storage.js'

const exec = promisify(execFile)
const task = 'ACCEPT-1'
const session = 'acceptance'

async function fixture(t, adapter = 'codex') {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  // An acceptance stage without a Senguo-specific stage number.
  for (const name of ['stages', 'skill-map', 'evidence-catalog']) {
    const file = path.join(root, '.harness/preset', name + '.yaml')
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll('environment', 'test_environment'))
  }
  const engine = await createEngineContext()
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  for (const cwd of Object.values(workspace.repositories)) {
    await exec('git', ['init', '-q'], { cwd })
    await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial'], { cwd })
  }
  await runCli(root, ['init', task, '--name', 'Acceptance', '--product', 'web-app', '--profile', 'standard'])
  await runCli(root, ['start-stage', task, 'CHECK'])
  await runCli(root, ['record-check', task, 'test_environment', '--stage', 'CHECK', '--result', 'passed'])
  await bindSession(engine, workspace, adapter, session, task)
  const options = { adapter, workspace: root, session }
  const snapshot = label => hooksCommand(engine, ['snapshot', task], { ...options, label })
  await Promise.all([snapshot('review'), snapshot('test')])
  const file = sessionFile(workspace, adapter, session)
  assert.deepEqual(Object.keys((await readJson(file)).snapshots).sort(), ['review', 'test'])
  const dispatch = hook_event_name => dispatchHook(engine, workspace, { session_id: session, hook_event_name }, adapter)
  const context = async () => (await hooksCommand(engine, ['context'], options)).context
  const exit = () => runCli(root, ['complete-stage', task, 'CHECK'])
  const edit = name => fs.writeFile(path.join(root, name, 'changed.txt'), 'changed')
  return { root, file, snapshot, dispatch, context, edit, exit }
}

test('按阶段契约识别验收、方案文档及终审交付，不依赖阶段编号', () => {
  const matches = (checks, artifacts = []) => inAcceptance({
    config: { stages: [{ id: 'X', required_checks: checks, required_artifacts: artifacts }] },
    state: { current_stage: 'X', status: 'active' }, presetValid: true, projectionMatches: true,
  })
  assert.equal(matches(['main_flow_test']), true)
  assert.equal(matches(['test_environment', 'visual_acceptance']), true)
  assert.equal(matches([], ['solution_document']), true)
  assert.equal(matches(['final_code_review', 'test_environment']), false)
  assert.equal(matches(['delivery'], ['solution_document']), false)
  assert.equal(matches(['implementation']), false)
})

test('验收只提醒一次，汇总仓库变化，补测只清测试，转阶段通知剩余补审范围', async t => {
  const f = await fixture(t)
  const history = path.join(f.root, '.harness/tasks', task, 'events.jsonl')
  const original = await fs.readFile(history, 'utf8')
  const baseline = (await readJson(f.file)).snapshots.review.fingerprints
  await f.edit('web')
  const stops = await Promise.all([f.dispatch('Stop'), f.dispatch('Stop'), f.dispatch('PostToolUse')])
  assert.equal(stops.filter(r => r.systemMessage).length, 1)
  assert.match(stops.find(r => r.systemMessage).systemMessage, /已记录验收改动，涉及审查和测试（web）/)
  await f.edit('api')
  const beforeRead = await fs.readFile(f.file, 'utf8')
  assert.match(await f.context(), /审查和测试（web, api）/)
  assert.equal(await fs.readFile(f.file, 'utf8'), beforeRead)
  assert.deepEqual(await f.dispatch('Stop'), {})
  await f.snapshot('test')
  assert.deepEqual(await f.dispatch('Stop'), {})
  assert.deepEqual((await readJson(f.file)).snapshots.review.fingerprints, baseline)
  assert.equal(await fs.readFile(history, 'utf8'), original)
  await f.exit()
  const notice = (await f.dispatch('PostToolUse')).hookSpecificOutput.additionalContext
  assert.match(notice, /涉及审查（web, api）/)
  assert.doesNotMatch(notice, /测试/)
  assert.deepEqual(await f.dispatch('PostToolUse'), {})
  assert.doesNotMatch((await f.dispatch('Stop')).systemMessage ?? '', /代码摘要/)
  await f.snapshot('review')
  assert.doesNotMatch(await f.context(), /代码摘要有变化/)
})

test('同一回合完成修改并退出验收，无需等到 Stop 就能看到增量范围', async t => {
  const f = await fixture(t)
  await f.edit('api')
  await f.exit()
  const first = await f.dispatch('PostToolUse')
  assert.match(first.hookSpecificOutput.additionalContext, /涉及审查和测试（api）/)
  assert.doesNotMatch((await f.dispatch('Stop')).systemMessage ?? '', /代码摘要/)
})

test('升级前已提示的改动不重复弹出，验收结束仍汇总，基线和历史不改写', async t => {
  const f = await fixture(t)
  await f.edit('web')
  await f.snapshot('test')
  const saved = await readJson(f.file)
  delete saved.acceptance_notice
  saved.snapshots.review.drift_warning = 'previous-warning-digest'
  await atomicJson(f.file, saved)
  assert.deepEqual(await f.dispatch('Stop'), {})
  await f.edit('api')
  assert.deepEqual(await f.dispatch('Stop'), {})
  await f.exit()
  assert.match((await f.dispatch('Stop')).systemMessage, /审查（web, api）、测试（api）/)
  assert.deepEqual((await readJson(f.file)).snapshots.review.fingerprints, saved.snapshots.review.fingerprints)
})

test('验收中无法读取立即单独提醒，恢复或回退后不产生过期的交付提醒', async t => {
  const f = await fixture(t)
  await f.edit('web')
  await f.dispatch('Stop')
  const git = path.join(f.root, 'web/.git')
  await fs.rename(git, git + '.away')
  assert.match((await f.dispatch('Stop')).systemMessage, /无法核验审查和测试（web）/)
  assert.deepEqual(await f.dispatch('Stop'), {})
  await fs.rename(git + '.away', git)
  await fs.unlink(path.join(f.root, 'web/changed.txt'))
  await f.exit()
  assert.doesNotMatch((await f.dispatch('Stop')).systemMessage ?? '', /代码摘要|补审|无法核验/)
})

test('Antigravity 合并验收改动，退出时重新核验，通知只在下一次调用投递一次', async t => {
  const f = await fixture(t, 'antigravity')
  const prompt = async () => (await f.dispatch('PreInvocation')).injectSteps?.[0]?.systemMessage.systemMessage ?? ''
  await f.edit('web')
  assert.deepEqual(await f.dispatch('Stop'), {})
  assert.match(await prompt(), /已记录验收改动/)
  await f.edit('api')
  assert.deepEqual(await f.dispatch('Stop'), {})
  assert.doesNotMatch(await prompt(), /验收改动/)
  await f.exit()
  assert.deepEqual(await f.dispatch('Stop'), {})
  assert.match(await prompt(), /涉及审查和测试（web, api）/)
  assert.doesNotMatch(await prompt(), /代码摘要已变化/)
})
