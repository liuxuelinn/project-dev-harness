import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

test('senguo-4.0.3：plan_review 绑定方案文档 SHA-256，修改为 B 版后阻止批准并支持补登记新版评审', async (t) => {
  const preset403 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource: preset403 })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'BBS-99001',
    '--name', '方案版本绑定测试',
    '--product', 'web-app',
    '--profile', 'standard',
    '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['start-stage', 'BBS-99001', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, [
    'record-artifact', 'BBS-99001', 'branch', 'feat/test-plan-binding',
    '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity',
  ])

  const status = JSON.parse((await runCli(root, ['status', 'BBS-99001', '--json'])).stdout)
  const planRel = path.join(status.document_dir, '方案文档.md')
  const planAbs = path.join(root, planRel)
  await fs.mkdir(path.dirname(planAbs), { recursive: true })
  await fs.writeFile(planAbs, '# 方案 A 版\n\n初始设计内容\n', 'utf8')

  await runCli(root, [
    'record-artifact', 'BBS-99001', 'solution_plan', planRel,
    '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity',
  ])
  await runCli(root, [
    'record-check', 'BBS-99001', 'plan_review',
    '--stage', 'S1', '--result', 'passed', '--summary', 'A 版评审通过', '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['complete-stage', 'BBS-99001', 'S1', '--actor', 'agent:antigravity'])

  // 修改方案为 B 版：旧 A 版 plan_review 必须失效，禁止直接 approve plan
  await fs.writeFile(planAbs, '# 方案 B 版\n\n修改了关键设计\n', 'utf8')
  await assert.rejects(
    () => runCli(root, ['approve', 'BBS-99001', 'plan', '--actor', 'user', '--confirm-content']),
    (err) => /CHECK_CONTENT_STALE/.test(String(err.stderr || err.message)),
  )

  // S1 已完成但 plan 尚未批准，允许针对 B 版补登记新版 plan_review
  await runCli(root, [
    'record-check', 'BBS-99001', 'plan_review',
    '--stage', 'S1', '--result', 'passed', '--summary', 'B 版重新评审通过', '--actor', 'agent:antigravity',
  ])

  // 补登记后可以顺利批准并进入 S3，且 validate 通过
  await runCli(root, ['approve', 'BBS-99001', 'plan', '--actor', 'user', '--confirm-content'])
  await runCli(root, ['start-stage', 'BBS-99001', 'S3', '--actor', 'agent:antigravity'])
  const validated = JSON.parse((await runCli(root, ['validate', 'BBS-99001', '--json'])).stdout)
  assert.equal(validated.valid, true)
})

test('senguo-4.0.3：S1 启动前误申请 S2 prototype 审批被拦截，防止循环等待死锁', async (t) => {
  const preset403 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource: preset403 })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'BBS-99002',
    '--name', '审批防死锁测试',
    '--product', 'web-app',
    '--profile', 'full-ui',
    '--actor', 'agent:antigravity',
  ])

  // S1 仍为 pending 时，误申请 prototype（属 S2）审批并挂到 S1，必须被拒绝
  await assert.rejects(
    () => runCli(root, [
      'require-approval', 'BBS-99002', 'prototype',
      '--scope', 'S1', '--reason', '误操作提前申请原型审批', '--actor', 'agent:antigravity',
    ]),
    (err) => /APPROVAL_TOO_EARLY/.test(String(err.stderr || err.message)),
  )

  // S1 仍然可以正常启动
  await runCli(root, ['start-stage', 'BBS-99002', 'S1', '--actor', 'agent:antigravity'])
  const validated = JSON.parse((await runCli(root, ['validate', 'BBS-99002', '--json'])).stdout)
  assert.equal(validated.valid, true)
})

test('senguo-4.0.3：S2 prototype_review 完成后禁止随意补录，防止覆盖为失败仍可批准', async (t) => {
  const preset403 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource: preset403 })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'BBS-99003', '--name', 'S2隔离测试', '--product', 'web-app',
    '--profile', 'full-ui', '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['start-stage', 'BBS-99003', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99003', 'branch', 'feat/s2', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', 'BBS-99003', '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root, planRel)), { recursive: true })
  await fs.writeFile(path.join(root, planRel), '# 方案\n\n内容\n', 'utf8')
  await runCli(root, ['record-artifact', 'BBS-99003', 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99003', 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99003', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', 'BBS-99003', 'plan', '--actor', 'user', '--confirm-content'])

  await runCli(root, ['start-stage', 'BBS-99003', 'S2', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99003', 'prototype_source', 'https://example.com/proto', '--stage', 'S2', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99003', 'prototype_review', '--stage', 'S2', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99003', 'S2', '--actor', 'agent:antigravity'])

  // S2 的 prototype_review 未声明 content_artifacts，不允许在 S2 completed 后补录
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99003', 'prototype_review', '--stage', 'S2', '--result', 'failed', '--actor', 'agent:antigravity']),
    (err) => /STAGE_STATUS_INVALID/.test(String(err.stderr || err.message)),
  )
})

test('senguo-4.0.2 迁移至 4.0.3：已批准的存量 S1 历史 plan_review 可平滑通过 validate', async (t) => {
  const preset402 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.2')
  const preset403 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource: preset402 })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'BBS-99004', '--name', '迁移兼容测试', '--product', 'web-app',
    '--profile', 'standard', '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['start-stage', 'BBS-99004', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99004', 'branch', 'feat/mig', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', 'BBS-99004', '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root, planRel)), { recursive: true })
  await fs.writeFile(path.join(root, planRel), '# 4.0.2 方案\n\n已批准内容\n', 'utf8')
  await runCli(root, ['record-artifact', 'BBS-99004', 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99004', 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99004', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', 'BBS-99004', 'plan', '--actor', 'user', '--confirm-content'])

  // 替换 workspace preset 为 4.0.3 并显式迁移任务
  await fs.rm(path.join(root, '.harness', 'preset'), { recursive: true, force: true })
  await fs.cp(preset403, path.join(root, '.harness', 'preset'), { recursive: true })
  await runCli(root, ['migrate-preset', 'BBS-99004', '--actor', 'user', '--confirm-migration', '--note', '升级到4.0.3'])

  const validated = JSON.parse((await runCli(root, ['validate', 'BBS-99004', '--json'])).stdout)
  assert.equal(validated.valid, true)
})

test('senguo-4.0.3：S3/S4 完成后重批 B 版方案，阻止沿用旧审查/测试结果直接完成 S5，补录后放行', async (t) => {
  const preset403 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.3')
  const root = await createWorkspace({ presetSource: preset403 })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, [
    'init', 'BBS-99005', '--name', '重批方案防沿用旧测试', '--product', 'web-app',
    '--profile', 'standard', '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['start-stage', 'BBS-99005', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99005', 'branch', 'feat/reapprove', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', 'BBS-99005', '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  const planAbs = path.join(root, planRel)
  const verRel = path.join(st.document_dir, '验证记录.md')
  await fs.mkdir(path.dirname(planAbs), { recursive: true })
  await fs.writeFile(planAbs, '# A 版方案\n', 'utf8')
  await fs.writeFile(path.join(root, verRel), '# A 版验证\n', 'utf8')
  await runCli(root, ['record-artifact', 'BBS-99005', 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99005', 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', 'BBS-99005', 'plan', '--actor', 'user', '--confirm-content'])

  // 完成 S3 和 S4
  await runCli(root, ['start-stage', 'BBS-99005', 'S3', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99005', 'code_review_report', 'https://example.com/cr', '--stage', 'S3', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'implementation', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'review_clean', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99005', 'S3', '--actor', 'agent:antigravity'])

  await runCli(root, ['start-stage', 'BBS-99005', 'S4', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99005', 'verification_record', verRel, '--stage', 'S4', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'test_environment', '--stage', 'S4', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99005', 'S4', '--actor', 'agent:antigravity'])

  // 启动 S5 并先登记 S5 检查，再中途修改方案为 B 版并重新评审 + 重批 plan
  await runCli(root, ['start-stage', 'BBS-99005', 'S5', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', 'BBS-99005', 'master_mr', 'https://example.com/mr/1', '--stage', 'S5', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'product_report_check', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'mr_wip_format_check', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'delivery', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])

  await fs.writeFile(planAbs, '# B 版方案\n新增权限规则\n', 'utf8')
  await runCli(root, ['require-approval', 'BBS-99005', 'plan', '--scope', 'S1', '--reason', 'B版新增权限规则', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'plan_review', '--stage', 'S1', '--result', 'passed', '--summary', 'B版复审通过', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', 'BBS-99005', 'plan', '--actor', 'user', '--confirm-content'])

  // 不刷新 S3/S4/S5 旧检查，直接完成 S5 必须被阻断
  await assert.rejects(
    () => runCli(root, ['complete-stage', 'BBS-99005', 'S5', '--actor', 'agent:antigravity']),
    (err) => /EVIDENCE_STALE_AFTER_REAPPROVAL/.test(String(err.stderr || err.message)),
  )

  // 仅刷新 S3/S4 但不刷新 S5 中途登记的旧检查，仍必须被阻断
  await runCli(root, ['record-check', 'BBS-99005', 'implementation', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'review_clean', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'test_environment', '--stage', 'S4', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--actor', 'agent:antigravity'])
  await assert.rejects(
    () => runCli(root, ['complete-stage', 'BBS-99005', 'S5', '--actor', 'agent:antigravity']),
    (err) => /EVIDENCE_STALE_AFTER_REAPPROVAL/.test(String(err.stderr || err.message)),
  )

  // 刷新 S5 检查后顺利完成，且任务完成后禁止再追加任何 check
  await runCli(root, ['record-check', 'BBS-99005', 'product_report_check', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'mr_wip_format_check', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', 'BBS-99005', 'delivery', '--stage', 'S5', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', 'BBS-99005', 'S5', '--actor', 'agent:antigravity'])
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99005', 'delivery', '--stage', 'S5', '--result', 'failed', '--actor', 'agent:antigravity']),
    (err) => /TASK_NOT_ACTIVE/.test(String(err.stderr || err.message)),
  )
  const validated = JSON.parse((await runCli(root, ['validate', 'BBS-99005', '--json'])).stdout)
  assert.equal(validated.valid, true)
})
