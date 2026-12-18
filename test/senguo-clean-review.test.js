import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import fs from 'node:fs/promises'
import YAML from 'yaml'
import { TOOL_ROOT, createWorkspace, cleanupWorkspace, runCli } from '../test-support/helpers.js'

for (const version of ['3.3.2', '3.4.2']) {
  test(`${version}: clean final reviews advance without an approval; missing/failed clean evidence blocks`, async t => {
    const presetSource = path.join(TOOL_ROOT, 'presets', `senguo-${version}`)
    const root = await createWorkspace({ presetSource })
    t.after(() => cleanupWorkspace(root))
    await runCli(root, ['init', 'CLEAN', '--name', 'Clean review gate fixture', '--product', 'web-app', '--profile', 'full-stack'])
    const status = async () => JSON.parse((await runCli(root, ['status', 'CLEAN', '--json'])).stdout)
    for (const stage of (await status()).selected_stages) {
      if (!['S5', 'S7A'].includes(stage)) {
        if (stage === 'S8') break
        await runCli(root, ['skip-stage', 'CLEAN', stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated gate fixture'])
        continue
      }
      await runCli(root, ['start-stage', 'CLEAN', stage])
      const contract = JSON.parse((await runCli(root, ['stage-contract', stage, '--task', 'CLEAN', '--json'])).stdout)
      assert.deepEqual(contract.approvals, [])
      const report = path.join((await status()).document_dir, `${stage}-review.md`)
      await fs.writeFile(path.join(root, report), '# Fixture\nCurrent revision independently reviewed; no unresolved findings.\n')
      for (const { id: artifact } of contract.outputs.artifacts) {
        await runCli(root, ['record-artifact', 'CLEAN', artifact, report, '--stage', stage, '--kind', 'path'])
      }
      for (const { id: check } of contract.outputs.checks.filter(x => x.id !== 'review_clean')) {
        await runCli(root, ['record-check', 'CLEAN', check, '--stage', stage, '--result', 'passed', '--evidence', report])
      }
      assert.match((await runCli(root, ['complete-stage', 'CLEAN', stage], { expectFailure: true })).stderr, /CHECK_REQUIRED/)
      await runCli(root, ['record-check', 'CLEAN', 'review_clean', '--stage', stage, '--result', 'failed', '--evidence', report])
      assert.match((await runCli(root, ['complete-stage', 'CLEAN', stage], { expectFailure: true })).stderr, /CHECK_REQUIRED/)
      await runCli(root, ['record-check', 'CLEAN', 'review_clean', '--stage', stage, '--result', 'passed', '--evidence', report])
      await runCli(root, ['complete-stage', 'CLEAN', stage])
      assert.equal((await status()).approvals.code_review, undefined)
    }
    await runCli(root, ['start-stage', 'CLEAN', 'S8'])
    const oldRoot = path.join(TOOL_ROOT, 'presets', `senguo-${version.replace(/2$/, '1')}`)
    const read = async (dir, file) => YAML.parse(await fs.readFile(path.join(dir, file), 'utf8'))
    const oldStages = await read(oldRoot, 'stages.yaml')
    const newStages = await read(presetSource, 'stages.yaml')
    assert.deepEqual(newStages.stages.filter(s => !['S5', 'S7A'].includes(s.id)), oldStages.stages.filter(s => !['S5', 'S7A'].includes(s.id)))
    const oldMap = await read(oldRoot, 'skill-map.yaml')
    const newMap = await read(presetSource, 'skill-map.yaml')
    for (const id of Object.keys(oldMap.stages).filter(id => !['S5', 'S7A'].includes(id))) {
      assert.deepEqual(newMap.stages[id], oldMap.stages[id])
    }
  })
}

test('old S5 contract still requires user approval', async t => {
  const root = await createWorkspace({ presetSource: path.join(TOOL_ROOT, 'presets/senguo-3.4.0') })
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'OLD', '--name', 'Old gate fixture', '--product', 'web-app', '--profile', 'full-stack'])
  for (const stage of ['P0', 'S1', 'S2', 'S3', 'S4']) {
    await runCli(root, ['skip-stage', 'OLD', stage, '--actor', 'user', '--confirm-skip', '--reason', 'Isolated gate fixture'])
  }
  await runCli(root, ['start-stage', 'OLD', 'S5'])
  await runCli(root, ['record-artifact', 'OLD', 'code_review_report', 'https://example.test/report', '--stage', 'S5', '--kind', 'url'])
  await runCli(root, ['record-check', 'OLD', 'code_review', '--stage', 'S5', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'OLD', 'S5'])
  assert.match((await runCli(root, ['start-stage', 'OLD', 'S6'], { expectFailure: true })).stderr, /APPROVAL_PENDING/)
})
