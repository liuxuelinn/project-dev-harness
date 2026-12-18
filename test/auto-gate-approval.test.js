import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '..')
const CLI = path.join(ROOT, 'bin', 'dev-harness.mjs')
const PRESET_410 = path.join(ROOT, 'presets', 'senguo-4.1.0')
const PRESET_404 = path.join(ROOT, 'presets', 'senguo-4.0.4')

function runCli(args, cwd) {
  return execFileSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function runCliExpectFail(args, cwd, expectedCode) {
  let failed = false
  try {
    runCli(args, cwd)
  } catch (err) {
    failed = true
    const stderr = String(err.stderr || '')
    assert.match(stderr, new RegExp(expectedCode), `Expected ${expectedCode} in stderr, got: ${stderr}`)
  }
  assert.equal(failed, true, `Expected CLI to fail with ${expectedCode}`)
}

async function setupWorkspace(presetPath) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdh-autogate-'))
  const repoDir = path.join(dir, 'demo-repo')
  await fs.mkdir(repoDir, { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: repoDir })
  runCli([
    'setup',
    '--workspace', dir,
    '--preset', presetPath,
    '--adapter', 'antigravity',
    '--name', 'auto-gate-ws',
    '--product', 'pf',
    '--product-name', '森果批发',
    '--repository', 'demo-repo=./demo-repo',
  ], dir)
  return dir
}

async function prepareS1CompletedTask(wsDir, taskId, planMarkdown, profile = 'standard') {
  runCli(['init', taskId, '--product', 'pf', '--name', 'AutoGate测试', '--profile', profile, '--workspace', wsDir], wsDir)
  const statusOut = JSON.parse(runCli(['status', taskId, '--json', '--workspace', wsDir], wsDir))
  runCli(['start-stage', taskId, 'S1', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
  const docDir = path.resolve(wsDir, statusOut.document_dir)
  await fs.mkdir(docDir, { recursive: true })
  const planPath = path.join(docDir, '方案文档.md')
  await fs.writeFile(planPath, planMarkdown, 'utf8')
  runCli(['record-artifact', taskId, 'branch', 'feat/demo', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
  runCli(['record-artifact', taskId, 'solution_plan', planPath, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
  runCli(['record-check', taskId, 'plan_review', '--stage', 'S1', '--result', 'passed', '--summary', 'P0=0 P1=0 收敛', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
  runCli(['complete-stage', taskId, 'S1', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
  return planPath
}

test('senguo-4.1.0：满足 6 条低风险硬条件时允许 policy:auto_gate 自动放行 S1 并直接进入 S3', async () => {
  const wsDir = await setupWorkspace(PRESET_410)
  try {
    await prepareS1CompletedTask(wsDir, 'AG-PASS-1', '# 方案文档\n\n## Schema 变更\n无\n\n## 待确认项\n无\n')
    const out = runCli([
      'approve', 'AG-PASS-1', 'plan',
      '--actor', 'policy:auto_gate',
      '--schema-changes', '0',
      '--repos', '2',
      '--open-questions', '0',
      '--high-risk-domains', 'none',
      '--note', '低风险清晰需求自动放行',
      '--workspace', wsDir,
    ], wsDir)
    assert.match(out, /granted/)

    // Verify S3 can be started immediately without manual approval
    runCli(['start-stage', 'AG-PASS-1', 'S3', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)

    // Verify audit event records actor=policy:auto_gate and auto_gate payload
    const eventsRaw = await fs.readFile(path.join(wsDir, '.harness', 'tasks', 'AG-PASS-1', 'events.jsonl'), 'utf8')
    const approvalEvent = eventsRaw.trim().split('\n').map((l) => JSON.parse(l)).find((e) => e.type === 'approval.granted')
    assert.equal(approvalEvent.actor, 'policy:auto_gate')
    assert.equal(approvalEvent.payload.auto_gate.schema_changes, 0)
    assert.equal(approvalEvent.payload.auto_gate.repos, 2)
    assert.ok(approvalEvent.payload.content_confirmation)
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true })
  }
})

test('senguo-4.1.0：任一硬条件不满足或文档含 DDL/待确认项时强制拦截转人工审批', async () => {
  const wsDir = await setupWorkspace(PRESET_410)
  try {
    const planPath = await prepareS1CompletedTask(wsDir, 'AG-BLOCK-1', '# 方案文档\n\n## Schema 变更\n无\n\n## 待确认项\n无\n')

    // 1. Schema change > 0
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '1', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_SCHEMA_CHANGE_FORBIDDEN')

    // 2. Scope > max_repos (2)
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '3', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_SCOPE_TOO_WIDE')

    // 3. Open questions > 0
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '1', '--high-risk-domains', 'none',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_OPEN_QUESTIONS_REMAINING')

    // 4. High risk domain
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', '资金账务',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_HIGH_RISK_DOMAIN')

    // 5. Document cross-check catches DDL even when CLI claims --schema-changes 0
    await fs.writeFile(planPath, '# 方案文档\n\n```sql\nALTER TABLE shop ADD COLUMN foo INT;\n```\n', 'utf8')
    runCli(['record-check', 'AG-BLOCK-1', 'plan_review', '--stage', 'S1', '--result', 'passed', '--summary', 'refresh', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_DOC_HAS_DDL')

    // 6. Document cross-check catches unchecked open question even when CLI claims --open-questions 0
    await fs.writeFile(planPath, '# 方案文档\n\n## 待确认项\n- [ ] 确认退款是否退回手续费\n', 'utf8')
    runCli(['record-check', 'AG-BLOCK-1', 'plan_review', '--stage', 'S1', '--result', 'passed', '--summary', 'refresh2', '--actor', 'agent:antigravity', '--workspace', wsDir], wsDir)
    runCliExpectFail([
      'approve', 'AG-BLOCK-1', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', wsDir,
    ], wsDir, 'AUTO_GATE_DOC_HAS_OPEN_QUESTIONS')
  } finally {
    await fs.rm(wsDir, { recursive: true, force: true })
  }
})

test('senguo-4.1.0 的 S2 prototype 与旧版 senguo-4.0.4 的 plan 均禁止使用 policy:auto_gate', async () => {
  const ws404 = await setupWorkspace(PRESET_404)
  const ws410 = await setupWorkspace(PRESET_410)
  try {
    await prepareS1CompletedTask(ws404, 'OLD-404', '# 方案文档\n无变更\n')
    runCliExpectFail([
      'approve', 'OLD-404', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', ws404,
    ], ws404, 'AUTO_GATE_NOT_ENABLED')

    // full-ui task in 4.1.0: plan auto-approves, S2 prototype must reject auto_gate
    const uiPlanPath = await prepareS1CompletedTask(ws410, 'UI-410', '# 方案文档\n无Schema变更\n', 'full-ui')
    runCli([
      'approve', 'UI-410', 'plan', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', ws410,
    ], ws410)
    runCli(['start-stage', 'UI-410', 'S2', '--actor', 'agent:antigravity', '--workspace', ws410], ws410)
    const protoFile = path.join(path.dirname(uiPlanPath), 'proto.html')
    await fs.writeFile(protoFile, '<h1>proto</h1>', 'utf8')
    runCli(['record-artifact', 'UI-410', 'prototype_source', protoFile, '--stage', 'S2', '--kind', 'path', '--actor', 'agent:antigravity', '--workspace', ws410], ws410)
    runCli(['record-check', 'UI-410', 'prototype_review', '--stage', 'S2', '--result', 'passed', '--summary', 'ok', '--actor', 'agent:antigravity', '--workspace', ws410], ws410)
    runCli(['complete-stage', 'UI-410', 'S2', '--actor', 'agent:antigravity', '--workspace', ws410], ws410)

    runCliExpectFail([
      'approve', 'UI-410', 'prototype', '--actor', 'policy:auto_gate',
      '--schema-changes', '0', '--repos', '1', '--open-questions', '0', '--high-risk-domains', 'none',
      '--workspace', ws410,
    ], ws410, 'AUTO_GATE_NOT_ENABLED')
  } finally {
    await fs.rm(ws404, { recursive: true, force: true })
    await fs.rm(ws410, { recursive: true, force: true })
  }
})
