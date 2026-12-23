import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

const task = 'SCENARIO-GATE'
const preset = path.join(TOOL_ROOT, 'presets', 'senguo-3.5.0')

async function ready(t) {
  const root = await createWorkspace({ presetSource: preset })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Scenario gate', '--product', 'web-app', '--profile', 'backend-only'])
  // These fixture skips exercise the real public transition mechanism, not a
  // hand-written completed state or forged approval for the new gate.
  for (const stage of ['P0', 'S1', 'S2', 'S4', 'S5']) {
    await runCli(root, ['skip-stage', task, stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated gate fixture'])
  }
  const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  assert.equal(state.current_stage, 'S6P')
  const directory = path.join(root, state.document_dir)
  const scenario = path.join(directory, '测试场景.md')
  await fs.writeFile(scenario, '# 测试场景\n\nSC-01：变更正常行为；范围仅本次改动，排除无关历史治理。\n')
  await runCli(root, ['start-stage', task, 'S6P'])
  await runCli(root, ['record-artifact', task, 'test_scenarios', path.relative(root, scenario), '--stage', 'S6P', '--kind', 'path'])
  return { root, directory, scenario }
}

const approve = root => runCli(root, ['approve', task, 'test_scenarios', '--actor', 'user', '--confirm-content',
  '--note', 'Fixture user explicitly confirms SC-01 and its scope'])

test('场景门禁在用例设计开始前生效，并绑定独立场景文件和真实用户actor', async t => {
  const f = await ready(t)
  const earlyFile = path.join(f.directory, '测试用例.md')
  await fs.writeFile(earlyFile, '# Unapproved design fixture\n')
  const early = await runCli(f.root, ['record-artifact', task, 'test_cases', path.relative(f.root, earlyFile), '--stage', 'S6', '--kind', 'path'], { expectFailure: true })
  assert.match(early.stderr, /STAGE_STATUS_INVALID/)
  const before = await runCli(f.root, ['approve', task, 'test_scenarios', '--actor', 'user', '--confirm-content'], { expectFailure: true })
  assert.match(before.stderr, /APPROVAL_TOO_EARLY/)
  await runCli(f.root, ['complete-stage', task, 'S6P'])
  assert.match((await runCli(f.root, ['start-stage', task, 'S6'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
  assert.match((await runCli(f.root, ['approve', task, 'test_scenarios', '--actor', 'agent:codex', '--confirm-content'], { expectFailure: true })).stderr, /APPROVAL_ACTOR_REQUIRED/)
  assert.match((await runCli(f.root, ['approve', task, 'test_scenarios', '--actor', 'user'], { expectFailure: true })).stderr, /APPROVAL_CONTENT_CONFIRMATION_REQUIRED/)
  await approve(f.root)
  const state = JSON.parse((await runCli(f.root, ['status', task, '--json'])).stdout)
  assert.deepEqual(state.approvals.test_scenarios.content_confirmation.artifacts.map(a => a.type), ['test_scenarios'])
  assert.equal(state.approvals.test_scenarios.granted_by, 'user')
  await runCli(f.root, ['start-stage', task, 'S6'])
  assert.match((await runCli(f.root, ['validate', task])).stdout, /valid|true/i)
})

test('场景更新使确认失效；仅改用例不失效；增量重新确认后可继续', async t => {
  const f = await ready(t)
  await runCli(f.root, ['complete-stage', task, 'S6P'])
  await approve(f.root)
  await fs.writeFile(path.join(f.directory, '测试用例.md'), '# 用例\n\nSC-01参数化执行，未改变场景。\n')
  await runCli(f.root, ['start-stage', task, 'S6'])
  await runCli(f.root, ['record-artifact', task, 'test_cases', path.relative(f.root, path.join(f.directory, '测试用例.md')), '--stage', 'S6', '--kind', 'path'])
  await runCli(f.root, ['record-artifact', task, 'test_case_review_report', 'Fixture coverage and minimization reviewed', '--stage', 'S6', '--kind', 'text'], { expectFailure: true })
  await runCli(f.root, ['record-artifact', task, 'test_case_review_report', path.relative(f.root, path.join(f.directory, '测试用例.md')), '--stage', 'S6', '--kind', 'path'])
  for (const check of ['test_case_review', 'main_flow_selection']) {
    await runCli(f.root, ['record-check', task, check, '--stage', 'S6', '--result', 'passed'])
  }
  await fs.appendFile(f.scenario, '\nSC-02：新增的场景，必须单独取得范围确认。\n')
  assert.match((await runCli(f.root, ['complete-stage', task, 'S6'], { expectFailure: true })).stderr, /APPROVAL_CONTENT_STALE/)
  await runCli(f.root, ['require-approval', task, 'test_scenarios', '--scope', 'S6P', '--reason', 'User must confirm added SC-02'])
  await approve(f.root)
  assert.match((await runCli(f.root, ['complete-stage', task, 'S6'], { expectFailure: true })).stderr, /EVIDENCE_STALE_AFTER_REAPPROVAL/)
  for (const check of ['test_case_review', 'main_flow_selection']) {
    await runCli(f.root, ['record-check', task, check, '--stage', 'S6', '--result', 'passed'])
  }
  await runCli(f.root, ['complete-stage', task, 'S6'])
  await runCli(f.root, ['start-stage', task, 'S6M'])
})

test('场景文件必须存在、非空且在任务目录，不接受URL、缺文件或符号链接逃逸', async t => {
  const f = await ready(t)
  assert.match((await runCli(f.root, ['record-artifact', task, 'test_scenarios', 'https://example.invalid/scenarios', '--stage', 'S6P', '--kind', 'url'], { expectFailure: true })).stderr, /ARTIFACT_KIND_FORBIDDEN/)
  await fs.writeFile(f.scenario, ' \n')
  assert.match((await runCli(f.root, ['complete-stage', task, 'S6P'], { expectFailure: true })).stderr, /ARTIFACT_FILE_INVALID/)
  await fs.rm(f.scenario)
  assert.match((await runCli(f.root, ['complete-stage', task, 'S6P'], { expectFailure: true })).stderr, /ARTIFACT_FILE_INVALID/)
  const outside = path.join(f.root, 'web', '测试场景.md')
  await fs.writeFile(outside, '# Outside task\n')
  await fs.symlink(outside, f.scenario)
  assert.match((await runCli(f.root, ['complete-stage', task, 'S6P'], { expectFailure: true })).stderr, /ARTIFACT_FILE_INVALID/)
})

test('新画像只在有用例设计时选择S6P；声明内容确认必须绑定所属阶段的实际文件', async t => {
  const root = await createWorkspace({ presetSource: preset })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', task, '--name', 'Docs', '--product', 'web-app', '--profile', 'docs-only'])
  let state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  assert.equal(state.stages.S6P.status, 'skipped')
  const configFile = path.join(root, '.harness/workspace.yaml')
  const workspace = YAML.parse(await fs.readFile(configFile, 'utf8'))
  const catalog = path.join(root, workspace.preset.path, 'evidence-catalog.yaml')
  const data = YAML.parse(await fs.readFile(catalog, 'utf8'))
  data.approvals.test_scenarios.content_artifacts = ['test_cases']
  await fs.writeFile(catalog, YAML.stringify(data))
  assert.match((await runCli(root, ['stage-contract', 'S6P'], { expectFailure: true })).stderr, /CONFIG_INVALID/)
})
