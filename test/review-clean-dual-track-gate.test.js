import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { TOOL_ROOT, createWorkspace, cleanupWorkspace, runCli } from '../test-support/helpers.js'

const execFileAsync = promisify(execFile)
const REVIEW_ENGINE_CLI = path.join(
  os.homedir(),
  '.agents',
  'skills',
  'iterative-code-review',
  'scripts',
  'multi_model_review',
  'cli.py',
)

async function seedReviewConfig(configDir, { withExternalProvider = true } = {}) {
  await fs.mkdir(configDir, { recursive: true })
  const config = {
    version: 1,
    providers: withExternalProvider
      ? {
          mockp: {
            name: 'MockProvider',
            enabled: true,
            transport: 'openai_http',
            api_key_env: 'MOCK_REVIEW_API_KEY',
            base_url: 'https://example.invalid/v1',
          },
        }
      : {},
    models: withExternalProvider
      ? {
          'mockp/test-model': {
            provider: 'mockp',
            enabled: true,
            supports_tools: false,
          },
        }
      : {},
  }
  await fs.writeFile(path.join(configDir, 'config.json'), JSON.stringify(config, null, 2))
  await fs.writeFile(
    path.join(configDir, 'secrets.env'),
    withExternalProvider ? 'MOCK_REVIEW_API_KEY=sk-test-123456\n' : '',
  )
}

async function seedReviewRun(configDir, { runId, taskId, externalStatuses = [], primaryRecorded = false }) {
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.dirname(path.dirname(REVIEW_ENGINE_CLI)))})
from multi_model_review.metrics import MetricsStore
store = MetricsStore(${JSON.stringify(configDir)})
rid = ${JSON.stringify(runId)}
with store._conn() as conn:
    conn.execute(
        "INSERT INTO review_runs (run_id, created_at, developer, workspace, repo, branch, base_sha, branch_sha, task_id, round_num, scene_tags, diff_lines, high_risk, selected_models, status, primary_review_recorded, task_type) "
        "VALUES (?, '2026-12-15T00:00:00Z', 'tester', 'ws', '/tmp/repo', 'feat/test', 'abc', 'def', ?, 1, '[]', 10, 0, '[]', 'completed', ?, 'code_review')",
        (rid, ${JSON.stringify(taskId)}, ${primaryRecorded ? 1 : 0}),
    )
    for idx, st in enumerate(${JSON.stringify(externalStatuses)}):
        conn.execute(
            "INSERT INTO model_executions (exec_id, run_id, created_at, developer, model_key, provider, model_id, role, mode, status, duration_ms, findings_count, scene_tags) VALUES (?, ?, '2026-12-15T00:00:00Z', 'tester', ?, 'mockp', ?, 'reviewer', 'diff_only', ?, 100, 0, '[]')",
            (f"{rid}-ext-{idx}", rid, f'mockp/m{idx}', f'm{idx}', st),
        )
    if ${primaryRecorded ? 'True' : 'False'}:
        conn.execute(
            "INSERT INTO model_executions (exec_id, run_id, created_at, developer, model_key, provider, model_id, role, mode, status, duration_ms, findings_count, scene_tags) VALUES (?, ?, '2026-12-15T00:00:00Z', 'tester', 'host/primary', 'host', 'primary', 'host_primary', 'subagent', 'ok', 100, 0, '[]')",
            (f"{rid}-primary", rid),
        )
`
  await execFileAsync('python3', ['-c', script])
}

async function prepareS3Task(t) {
  const presetSource = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource })
  const configDir = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-review-cfg-'))
  t.after(async () => {
    await cleanupWorkspace(root)
    await fs.rm(configDir, { recursive: true, force: true })
  })
  await runCli(root, ['init', 'GATE-1', '--name', 'Dual track gate test', '--product', 'web-app', '--profile', 'backend-only'])
  await runCli(root, ['skip-stage', 'GATE-1', 'S1', '--actor', 'user', '--confirm-skip', '--reason', 'test fixture'])
  await runCli(root, ['start-stage', 'GATE-1', 'S3'])
  const reportRel = path.join('docs', 'GATE-1-Dual track gate test', '代码审查报告.md')
  await fs.mkdir(path.dirname(path.join(root, reportRel)), { recursive: true })
  await fs.writeFile(path.join(root, reportRel), '# Review\nOK\n')
  return { root, configDir, reportRel }
}

test('review_clean 门禁：有可用外部模型时拦截静默降级与假降级，双轨通过后放行并记录审计元数据', async (t) => {
  const { root, configDir, reportRel } = await prepareS3Task(t)
  await seedReviewConfig(configDir, { withExternalProvider: true })
  const gateEnv = {
    HARNESS_REVIEW_ENGINE_CLI: REVIEW_ENGINE_CLI,
    HARNESS_REVIEW_CONFIG_DIR: configDir,
  }

  // 1. 不传 review-run-id 直接通过 -> 拦截
  const noRun = await runCli(
    root,
    ['record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed', '--evidence', reportRel],
    { expectFailure: true, env: gateEnv },
  )
  assert.match(noRun.stderr, /REVIEW_DUAL_TRACK_REQUIRED/)

  // 2. 仅跑主模型（external requested=0），试图走 --allow-review-fallback 假降级 -> 被反查 doctor 拦截
  await seedReviewRun(configDir, { runId: 'run-primary-only', taskId: 'GATE-1', externalStatuses: [], primaryRecorded: true })
  const fakeDegrade = await runCli(
    root,
    [
      'record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed',
      '--evidence', reportRel,
      '--review-run-id', 'run-primary-only',
      '--allow-review-fallback',
      '--degrade-reason', '编造的降级原因',
    ],
    { expectFailure: true, env: gateEnv },
  )
  assert.match(fakeDegrade.stderr, /REVIEW_DUAL_TRACK_REQUIRED/)
  assert.match(fakeDegrade.stderr, /external_models_available_no_silent_degrade/)

  // 3. 拿其他任务的 run_id 顶包 -> 拦截
  await seedReviewRun(configDir, { runId: 'run-other-task', taskId: 'OTHER-999', externalStatuses: ['ok'], primaryRecorded: true })
  const mismatch = await runCli(
    root,
    ['record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed', '--evidence', reportRel, '--review-run-id', 'run-other-task'],
    { expectFailure: true, env: gateEnv },
  )
  assert.match(mismatch.stderr, /task_id_mismatch/)

  // 4. 外部模型全部失败/超时 + 主模型成功，允许带原因降级放行
  await seedReviewRun(configDir, { runId: 'run-ext-timeout', taskId: 'GATE-1', externalStatuses: ['timeout', 'error'], primaryRecorded: true })
  await runCli(
    root,
    [
      'record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed',
      '--evidence', reportRel,
      '--review-run-id', 'run-ext-timeout',
      '--allow-review-fallback',
      '--degrade-reason', '外部模型全部超时',
    ],
    { env: gateEnv },
  )

  // 5. 完整双轨通过（支持从 summary 提取 run_id）-> 放行并记录 dual_track 审计信息
  await seedReviewRun(configDir, { runId: 'run-dual-ok', taskId: 'GATE-1', externalStatuses: ['ok'], primaryRecorded: true })
  const passed = await runCli(
    root,
    [
      'record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed',
      '--evidence', reportRel,
      '--summary', '双轨复审收敛 run_id=run-dual-ok',
      '--json',
    ],
    { env: gateEnv },
  )
  assert.equal(passed.code, 0)
  const eventsRaw = await fs.readFile(path.join(root, '.harness', 'tasks', 'GATE-1', 'events.jsonl'), 'utf8')
  const lastEvent = JSON.parse(eventsRaw.trim().split('\n').at(-1))
  assert.equal(lastEvent.payload.review_gate.mode, 'dual_track')
  assert.equal(lastEvent.payload.review_gate.run_id, 'run-dual-ok')
  assert.deepEqual(lastEvent.payload.review_gate.external_ok_models, ['mockp/m0'])
})

test('review_clean 门禁：无可用外部模型或用户授权降级时，禁止静默降级，记录原因后放行', async (t) => {
  const { root, configDir, reportRel } = await prepareS3Task(t)
  await seedReviewConfig(configDir, { withExternalProvider: false })
  const gateEnv = {
    HARNESS_REVIEW_ENGINE_CLI: REVIEW_ENGINE_CLI,
    HARNESS_REVIEW_CONFIG_DIR: configDir,
  }

  // 无外部模型但不说明降级原因 -> 拦截
  const silent = await runCli(
    root,
    ['record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed', '--evidence', reportRel],
    { expectFailure: true, env: gateEnv },
  )
  assert.match(silent.stderr, /REVIEW_DEGRADE_REASON_REQUIRED/)

  // 显式记录降级原因 -> 放行
  await runCli(
    root,
    [
      'record-check', 'GATE-1', 'review_clean', '--stage', 'S3', '--result', 'passed',
      '--evidence', reportRel,
      '--degrade-reason', '当前环境未配置外部模型密钥',
    ],
    { env: gateEnv },
  )
  const eventsRaw = await fs.readFile(path.join(root, '.harness', 'tasks', 'GATE-1', 'events.jsonl'), 'utf8')
  const lastEvent = JSON.parse(eventsRaw.trim().split('\n').at(-1))
  assert.equal(lastEvent.payload.review_gate.mode, 'no_external_models_degraded')
  assert.equal(lastEvent.payload.review_gate.degraded, true)
  assert.equal(lastEvent.payload.review_gate.degraded_reason, '当前环境未配置外部模型密钥')
})
