import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

const task = 'DOC-GATE'
async function ready(t) {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets', 'senguo-3.3.0') })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Document gates', '--product', 'web-app', '--profile', 'docs-only'])
  await runCli(root, ['start-stage', task, 'P0'])
  await runCli(root, ['record-check', task, 'sg_cli', '--stage', 'P0', '--result', 'passed'])
  await runCli(root, ['complete-stage', task, 'P0'])
  await runCli(root, ['start-stage', task, 'S1'])
  await runCli(root, ['record-artifact', task, 'branch', 'fixture/documents', '--stage', 'S1', '--kind', 'text'])
  await runCli(root, ['complete-stage', task, 'S1'])
  await runCli(root, ['start-stage', task, 'S2'])
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  const directory = path.join(root, state.document_dir)
  const demand = path.join(directory, '需求说明.md')
  const plan = path.join(directory, '需求实现方案.md')
  await fs.writeFile(demand, '# 需求说明\n\n目标：独立文件门禁的CLI测试样例。\n')
  await fs.writeFile(plan, '# 需求实现方案\n\n实现：验证文档记录与实际文件。\n')
  return { root, directory, demand, plan }
}
const record = (root, type, file) => runCli(root, ['record-artifact', task, type, path.relative(root, file), '--stage', 'S2', '--kind', 'path'])
const finish = (root, fail = false) => runCli(root, ['complete-stage', task, 'S2'], { expectFailure: fail })
async function register(fixture) {
  await record(fixture.root, 'requirement_document', fixture.demand)
  await record(fixture.root, 'implementation_plan', fixture.plan)
  await record(fixture.root, 'acceptance_criteria', fixture.demand)
}

test('S2 requires both documents, directly binds their skills, and retains plan approval', async t => {
  const f = await ready(t)
  const contract = JSON.parse((await runCli(f.root, ['stage-contract', 'S2', '--task', task, '--json'])).stdout)
  assert.deepEqual(contract.skills, ['demand-analysis-investigator', 'requirement-implementation-plan', 'test-case-design'])
  assert.equal(contract.approvals.find((item) => item.id === 'plan').requires_full_content_confirmation, true)
  const early = await runCli(f.root, ['record-artifact', task, 'implementation_plan', path.relative(f.root, f.plan), '--stage', 'S2', '--kind', 'path'], { expectFailure: true })
  assert.match(early.stderr, /ARTIFACT_PREREQUISITE_REQUIRED/)
  await record(f.root, 'acceptance_criteria', f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_REQUIRED.*requirement_document/s)
  await record(f.root, 'requirement_document', f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_REQUIRED.*implementation_plan/s)
  await record(f.root, 'implementation_plan', f.plan)
  await record(f.root, 'requirement_document', f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_ORDER_INVALID/)
  await record(f.root, 'implementation_plan', f.plan)
  await finish(f.root)
  assert.match((await runCli(f.root, ['start-stage', task, 'S8'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
  const withoutContentConfirmation = await runCli(f.root, [
    'approve', task, 'plan', '--actor', 'user', '--note', '仅确认数据库字段',
  ], { expectFailure: true })
  assert.match(withoutContentConfirmation.stderr, /APPROVAL_CONTENT_CONFIRMATION_REQUIRED/)
  await runCli(f.root, [
    'approve', task, 'plan', '--actor', 'user', '--confirm-content',
    '--note', '已完整阅读并确认需求说明和实现方案全文无误',
  ])
  const approved = JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout)
  assert.equal(approved.approvals.plan.content_confirmation.mode, 'full_artifact_content')
  assert.deepEqual(
    approved.approvals.plan.content_confirmation.artifacts.map((item) => item.type),
    ['requirement_document', 'implementation_plan'],
  )
  await runCli(f.root, ['start-stage', task, 'S8'])
})

test('S2完整文档确认后内容变化必须重新确认', async t => {
  const f = await ready(t)
  await register(f)
  await finish(f.root)
  await runCli(f.root, [
    'approve', task, 'plan', '--actor', 'user', '--confirm-content',
    '--note', '已完整确认两份文档全文',
  ])
  await fs.appendFile(f.plan, '\n追加了未经确认的内容。\n')
  const stale = await runCli(f.root, ['start-stage', task, 'S8'], { expectFailure: true })
  assert.match(stale.stderr, /APPROVAL_CONTENT_STALE/)
})

test('S2 rechecks empty/deleted/incorrectly located files without recording completion', async t => {
  const f = await ready(t)
  await register(f)
  const events = path.join(f.root, '.harness/tasks', task, 'events.jsonl')
  const before = await fs.readFile(events, 'utf8')
  await fs.writeFile(f.demand, ' \n\t')
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.rm(f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.mkdir(f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.rmdir(f.demand)
  await fs.writeFile(f.demand, '# Restored demand\n')
  const outsideTask = path.join(f.root, 'docs', '需求说明.md')
  await fs.writeFile(outsideTask, '# Wrong task directory\n')
  await record(f.root, 'requirement_document', outsideTask)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  assert.equal((await fs.readFile(events, 'utf8')).includes('"type":"stage.completed","payload":{"stage":"S2"}'), false)
  // Failures appended no completion; only the explicit later record adds an event.
  assert.equal((await fs.readFile(events, 'utf8')).split('\n').filter(Boolean).length, before.split('\n').filter(Boolean).length + 1)
})

test('S2 rejects URL substitutions, wrong filenames, symlink escapes and one inode reused as two documents', async t => {
  const f = await ready(t)
  await register(f)
  const url = await runCli(f.root, ['record-artifact', task, 'requirement_document', 'https://example.invalid/demand', '--stage', 'S2', '--kind', 'url'], { expectFailure: true })
  assert.match(url.stderr, /ARTIFACT_KIND_FORBIDDEN/)
  await record(f.root, 'requirement_document', f.plan)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await record(f.root, 'requirement_document', f.demand)
  const external = path.join(f.root, 'web', '需求说明.md')
  await fs.writeFile(external, '# Outside document directory\n')
  await fs.rm(f.demand)
  await fs.symlink(external, f.demand)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.rm(f.demand)
  await fs.link(f.plan, f.demand)
  await record(f.root, 'implementation_plan', f.plan)
  assert.match((await finish(f.root, true)).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.rm(f.demand)
  await fs.writeFile(f.demand, '# Separate demand\n')
  await record(f.root, 'implementation_plan', f.plan)
  await finish(f.root)
})

test('new-task default is pinned while existing task state/events and legacy contract stay unchanged', async t => {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets', 'senguo') })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'OLD', '--name', 'Old binding', '--product', 'web-app', '--profile', 'docs-only'])
  const files = ['events.jsonl', 'task.yaml'].map(name => path.join(root, '.harness/tasks/OLD', name))
  const before = await Promise.all(files.map(file => fs.readFile(file, 'utf8')))
  const workspaceFile = path.join(root, '.harness/workspace.yaml')
  const workspace = YAML.parse(await fs.readFile(workspaceFile, 'utf8'))
  workspace.new_task_preset = { path: path.join(TOOL_ROOT, 'presets', 'senguo-3.3.0') }
  await fs.writeFile(workspaceFile, YAML.stringify(workspace))
  await runCli(root, ['init', 'NEW', '--name', 'New binding', '--product', 'web-app', '--profile', 'docs-only'])
  const oldState = JSON.parse((await runCli(root, ['status', 'OLD', '--json'])).stdout)
  const newState = JSON.parse((await runCli(root, ['status', 'NEW', '--json'])).stdout)
  assert.equal(oldState.preset.version, '3.1.0')
  assert.equal(newState.preset.version, '3.3.0')
  assert.equal(oldState.preset_valid, true)
  assert.equal(newState.preset_valid, true)
  const oldContract = JSON.parse((await runCli(root, ['stage-contract', 'S2', '--task', 'OLD', '--json'])).stdout)
  assert.equal(oldContract.outputs.artifacts.some(item => item.id === 'requirement_document'), false)
  assert.deepEqual(await Promise.all(files.map(file => fs.readFile(file, 'utf8'))), before)
  workspace.new_task_preset = { path: path.join(root, 'missing-future-preset') }
  await fs.writeFile(workspaceFile, YAML.stringify(workspace))
  assert.equal(JSON.parse((await runCli(root, ['status', 'OLD', '--json'])).stdout).preset_valid, true)
})
