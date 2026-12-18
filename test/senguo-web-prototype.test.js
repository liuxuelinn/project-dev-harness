import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

for (const [previous, current] of [['3.3.0', '3.3.1'], ['3.4.0', '3.4.1']]) {
  test(`${current} preserves stage and gate model while changing prototype tool`, async t => {
    const before = path.join(TOOL_ROOT, 'presets', `senguo-${previous}`)
    const after = path.join(TOOL_ROOT, 'presets', `senguo-${current}`)
    for (const file of ['stages.yaml', 'task-profiles.yaml']) {
      assert.equal(await fs.readFile(path.join(after, file), 'utf8'), await fs.readFile(path.join(before, file), 'utf8'))
    }
    const oldMap = YAML.parse(await fs.readFile(path.join(before, 'skill-map.yaml'), 'utf8'))
    const newMap = YAML.parse(await fs.readFile(path.join(after, 'skill-map.yaml'), 'utf8'))
    for (const id of Object.keys(oldMap.stages)) {
      assert.deepEqual(newMap.stages[id].outputs, oldMap.stages[id].outputs)
      assert.deepEqual(newMap.stages[id].approvals, oldMap.stages[id].approvals)
      if (!['S3', 'S4'].includes(id)) assert.deepEqual(newMap.stages[id], oldMap.stages[id])
    }
    const oldEvidence = YAML.parse(await fs.readFile(path.join(before, 'evidence-catalog.yaml'), 'utf8'))
    const newEvidence = YAML.parse(await fs.readFile(path.join(after, 'evidence-catalog.yaml'), 'utf8'))
    for (const group of ['artifacts', 'checks', 'approvals']) {
      assert.deepEqual(Object.keys(newEvidence[group]), Object.keys(oldEvidence[group]))
      for (const id of Object.keys(oldEvidence[group])) {
        const { description: oldDescription, ...oldSpec } = oldEvidence[group][id]
        const { description: newDescription, ...newSpec } = newEvidence[group][id]
        assert.deepEqual(newSpec, oldSpec)
      }
    }
    const root = await createWorkspace({ presetSource: after })
    t.after(() => cleanupWorkspace(root))
    const task = 'PROTOTYPE'
    await runCli(root, ['init', task, '--name', 'Isolated prototype fixture', '--product', 'web-app', '--profile', 'ui-only'])
    const contract = JSON.parse((await runCli(root, ['stage-contract', 'S3', '--task', task, '--json'])).stdout)
    assert.ok(contract.skills.includes('web-prototype-design'))
    assert.equal(contract.skills.includes('pen-prototype-design'), false)
    for (const id of ['P0', 'S1', 'S2']) {
      await runCli(root, ['skip-stage', task, id, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated test fixture only'])
    }
    await runCli(root, ['start-stage', task, 'S3'])
    const state = JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
    const source = path.join(state.document_dir, 'prototype-source.md')
    const review = path.join(state.document_dir, 'prototype-review.md')
    await fs.writeFile(path.join(root, source), '# Isolated source manifest fixture\n')
    await fs.writeFile(path.join(root, review), '# Isolated review fixture\n')
    await runCli(root, ['record-artifact', task, 'prototype_source', source, '--stage', 'S3', '--kind', 'path'])
    await runCli(root, ['record-artifact', task, 'ui_reference_contract', review, '--stage', 'S3', '--kind', 'path'])
    await runCli(root, ['record-check', task, 'prototype_review', '--stage', 'S3', '--result', 'failed', '--evidence', review])
    assert.match((await runCli(root, ['complete-stage', task, 'S3'], { expectFailure: true })).stderr, /CHECK_REQUIRED/)
    await runCli(root, ['record-check', task, 'prototype_review', '--stage', 'S3', '--result', 'passed', '--evidence', review])
    await runCli(root, ['complete-stage', task, 'S3'])
    assert.match((await runCli(root, ['start-stage', task, 'S4'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
    assert.notEqual((await runCli(root, ['approve', task, 'prototype', '--actor', 'agent:codex'], { expectFailure: true })).code, 0)
    await runCli(root, ['approve', task, 'prototype', '--actor', 'user', '--note', 'Isolated fixture approval, not a real user decision'])
    await runCli(root, ['start-stage', task, 'S4'])
  })
}

test('new-task prototype default leaves existing task binding and state unchanged', async t => {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets/senguo-3.3.0') })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'OLD', '--name', 'Old task', '--product', 'web-app', '--profile', 'ui-only'])
  const status = async task => JSON.parse((await runCli(root, ['status', task, '--json'])).stdout)
  const oldState = await status('OLD')
  const config = path.join(root, '.harness/workspace.yaml')
  const workspace = YAML.parse(await fs.readFile(config, 'utf8'))
  const oldFallback = workspace.preset.path
  workspace.new_task_preset = { path: path.join(TOOL_ROOT, 'presets/senguo-3.3.1') }
  await fs.writeFile(config, YAML.stringify(workspace))
  await runCli(root, ['init', 'NEW', '--name', 'New task', '--product', 'web-app', '--profile', 'ui-only'])
  const oldContract = JSON.parse((await runCli(root, ['stage-contract', 'S3', '--task', 'OLD', '--json'])).stdout)
  const newContract = JSON.parse((await runCli(root, ['stage-contract', 'S3', '--task', 'NEW', '--json'])).stdout)
  assert.ok(oldContract.skills.includes('pen-prototype-design'))
  assert.ok(newContract.skills.includes('web-prototype-design'))
  const newState = await status('NEW')
  assert.equal(newState.preset.version, '3.3.1')
  assert.equal(newState.stages.S6M, undefined)
  assert.equal(YAML.parse(await fs.readFile(config, 'utf8')).preset.path, oldFallback)
  assert.deepEqual(await status('OLD'), oldState)
})
