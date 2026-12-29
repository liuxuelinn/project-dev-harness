import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { candidateContext } from '../src/hooks/context.js'

test('shelve / resume / cancel 生命周期事件、门禁与 SessionStart 候选过滤', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))

  const engine = await createEngineContext()
  const workspace = await loadWorkspaceConfig(root, engine.validators)

  await runCli(root, [
    'init', 'LIFE-1',
    '--name', 'Lifecycle test',
    '--product', 'web-app',
    '--profile', 'docs-only',
    '--actor', 'agent:test',
  ])

  // 1. shelve 搁置
  const shelved = JSON.parse((await runCli(root, [
    'shelve', 'LIFE-1', '--reason', '等待外部排期', '--actor', 'user', '--json',
  ])).stdout)
  assert.equal(shelved.status, 'shelved')
  assert.equal(shelved.task_status, 'shelved')
  assert.equal(shelved.current_stage, 'CHECK')
  assert.equal(shelved.status_reason, '等待外部排期')
  assert.equal((await runCli(root, ['validate', 'LIFE-1'])).code, 0)

  // 搁置期间禁止推进阶段
  const blockedStart = await runCli(root, ['start-stage', 'LIFE-1', 'CHECK'], { expectFailure: true })
  assert.match(blockedStart.stderr, /TASK_NOT_ACTIVE/)

  // SessionStart 候选列表不再包含已搁置任务
  const ctxShelved = await candidateContext(engine, workspace, 'sess-life-1', 'antigravity')
  assert.doesNotMatch(ctxShelved, /LIFE-1/)

  // 2. resume 恢复
  const resumed = JSON.parse((await runCli(root, [
    'resume', 'LIFE-1', '--note', '排期已确认', '--actor', 'user', '--json',
  ])).stdout)
  assert.equal(resumed.status, 'active')
  assert.equal(resumed.task_status, 'executing')
  assert.equal(resumed.current_stage, 'CHECK')
  assert.equal(resumed.status_reason, undefined)

  // 恢复后重新出现在 SessionStart 候选列表并可推进
  const ctxResumed = await candidateContext(engine, workspace, 'sess-life-1', 'antigravity')
  assert.match(ctxResumed, /LIFE-1/)
  assert.equal((await runCli(root, ['start-stage', 'LIFE-1', 'CHECK'])).code, 0)
  await runCli(root, ['record-check', 'LIFE-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])

  // 进行中阶段被 shelve 后，complete-stage / approve / block 均应被 TASK_NOT_ACTIVE 拦截
  await runCli(root, ['shelve', 'LIFE-1', '--reason', '二次搁置校验门禁', '--actor', 'user'])
  const blockedCompleteWhileShelved = await runCli(root, ['complete-stage', 'LIFE-1', 'CHECK'], { expectFailure: true })
  assert.match(blockedCompleteWhileShelved.stderr, /TASK_NOT_ACTIVE/)
  const blockedApproveWhileShelved = await runCli(root, ['approve', 'LIFE-1', 'review', '--actor', 'user'], { expectFailure: true })
  assert.match(blockedApproveWhileShelved.stderr, /TASK_NOT_ACTIVE/)
  const blockedBlockWhileShelved = await runCli(root, ['block', 'LIFE-1', 'CHECK', '--reason', 'test'], { expectFailure: true })
  assert.match(blockedBlockWhileShelved.stderr, /TASK_NOT_ACTIVE/)

  // 3. cancel 取消（从 shelved 状态直接取消重复/不开发任务）
  const cancelled = JSON.parse((await runCli(root, [
    'cancel', 'LIFE-1', '--reason', '重复需求，已关联主任务', '--actor', 'user', '--json',
  ])).stdout)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.task_status, 'cancelled')
  assert.equal(cancelled.current_stage, null)
  assert.equal(cancelled.status_reason, '重复需求，已关联主任务')
  assert.equal((await runCli(root, ['validate', 'LIFE-1'])).code, 0)

  // 取消后不可再推进且不再出现在 SessionStart 候选列表
  const blockedComplete = await runCli(root, ['complete-stage', 'LIFE-1', 'CHECK'], { expectFailure: true })
  assert.notEqual(blockedComplete.code, 0)

  const ctxCancelled = await candidateContext(engine, workspace, 'sess-life-1', 'antigravity')
  assert.doesNotMatch(ctxCancelled, /LIFE-1/)

  // 重复 cancel 报错；trace 可见原因；rebuild 一致
  const dupCancel = await runCli(root, ['cancel', 'LIFE-1', '--reason', 'again'], { expectFailure: true })
  assert.match(dupCancel.stderr, /TASK_STATUS_INVALID/)

  const traceOut = (await runCli(root, ['trace', 'LIFE-1'])).stdout
  assert.match(traceOut, /task\.shelved/)
  assert.match(traceOut, /等待外部排期/)
  assert.match(traceOut, /task\.resumed/)
  assert.match(traceOut, /task\.cancelled/)
  assert.match(traceOut, /重复需求，已关联主任务/)

  assert.equal((await runCli(root, ['rebuild', 'LIFE-1'])).code, 0)
  assert.equal((await runCli(root, ['validate', 'LIFE-1'])).code, 0)

  // 4. 从 cancelled 恢复：current_stage 恢复、取消字段清空
  const resumedFromCancel = JSON.parse((await runCli(root, [
    'resume', 'LIFE-1', '--note', '重新启用', '--actor', 'user', '--json',
  ])).stdout)
  assert.equal(resumedFromCancel.status, 'active')
  assert.equal(resumedFromCancel.current_stage, 'CHECK')
  assert.equal(resumedFromCancel.cancelled_at, undefined)
  assert.equal(resumedFromCancel.cancelled_by, undefined)
  assert.equal((await runCli(root, ['validate', 'LIFE-1'])).code, 0)
})
