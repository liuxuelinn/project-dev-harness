import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createWorkspace, cleanupWorkspace, runCli } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { bindSession, readBoundTask, sessionFile } from '../src/hooks/context.js'
import { dispatchHook, hooksCommand } from '../src/hooks/commands.js'
import { continuationDecision, progressDigest } from '../src/hooks/continuation.js'
import { readJson, withLock } from '../src/hooks/storage.js'

const exec = promisify(execFile)
const session = 'stop-session'
const stop = (turn, extra = {}) => ({ session_id: session, hook_event_name: 'Stop', turn_id: `turn-${turn}`, last_assistant_message: '正在继续验收。', ...extra })
async function fixture(t, { enable = true, limit = 20 } = {}) {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  await runCli(root, ['init', 'CONT-1', '--name', 'Continuation', '--product', 'web-app', '--profile', 'standard'])
  const engine = await createEngineContext()
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  await bindSession(engine, workspace, 'codex', session, 'CONT-1')
  const options = { workspace: root, session, 'through-stage': 'BUILD', authorization: '本测试用户授权完成 BUILD，来源 message-1', 'max-continuations': String(limit) }
  if (enable) await hooksCommand(engine, ['continuation', 'enable'], options)
  return { root, workspace, engine, options, file: sessionFile(workspace, 'codex', session) }
}

test('未绑定、未登记授权的普通回合不自动继续', async (t) => {
  const f = await fixture(t, { enable: false })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, undefined)
  assert.deepEqual(await dispatchHook(f.engine, f.workspace, stop(2, { session_id: 'unbound' })), {})
  await assert.rejects(hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, authorization: undefined }), { code: 'CLI_OPTION_REQUIRED' })
})

test('授权范围内正常 Stop 返回原生续跑决策，不修改任务事件', async (t) => {
  const f = await fixture(t)
  const events = path.join(f.root, '.harness', 'tasks', 'CONT-1', 'events.jsonl')
  const before = await fs.readFile(events, 'utf8')
  const result = await dispatchHook(f.engine, f.workspace, stop(1))
  assert.equal(result.decision, 'block')
  assert.match(result.reason, /原授权截至 BUILD/)
  assert.match(result.reason, /不构成新审批或新授权/)
  assert.equal(await fs.readFile(events, 'utf8'), before)
  const status = await hooksCommand(f.engine, ['continuation', 'status'], { workspace: f.root, session })
  assert.equal(status.continuation.continued, 1)
})

test('连续无进展时停止；stop_hook_active 不重置计数或跳过防循环', async (t) => {
  const f = await fixture(t)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  const stopped = await dispatchHook(f.engine, f.workspace, stop(2, { stop_hook_active: true }))
  assert.equal(stopped.decision, undefined)
  assert.match(stopped.systemMessage, /连续两轮/)
  assert.equal((await readJson(f.file)).continuation.mode, 'paused')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(3))).decision, undefined)
})

test('真实文档进展允许继续；恢复日志、Hook 辅助文件和同值证据登记不算进展', async (t) => {
  const f = await fixture(t)
  const loaded = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  const grant = (await readJson(f.file)).continuation
  const initial = await progressDigest(f.workspace, loaded.state, grant.repositories)
  const noise = structuredClone(loaded.state)
  noise.last_event_id = 'different'
  noise.event_count += 10
  noise.recovery_attempts.push({ summary: 'Retry', result: 'failed' })
  assert.equal(await progressDigest(f.workspace, noise, grant.repositories), initial)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  await fs.writeFile(path.join(f.root, loaded.state.document_dir, 'report.md'), '# Real evidence\n')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2, { stop_hook_active: true }))).decision, 'block')
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
})

test('即使持续有文件变化，总续跑预算也有限', async (t) => {
  const f = await fixture(t, { limit: 2 })
  const { state } = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  for (let i = 1; i <= 2; i += 1) {
    await fs.writeFile(path.join(f.root, state.document_dir, 'report.md'), `Evidence ${i}`)
    assert.equal((await dispatchHook(f.engine, f.workspace, stop(i))).decision, 'block')
  }
  const result = await dispatchHook(f.engine, f.workspace, stop(3))
  assert.equal(result.decision, undefined)
  assert.match(result.systemMessage, /2 轮自动续跑上限/)
})

test('重复 Stop 不会重复产生续跑或消耗次数', async (t) => {
  const f = await fixture(t)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, undefined)
  assert.equal((await readJson(f.file)).continuation.continued, 1)
})

test('原生 Interrupt 不等待 Stop 锁；之后的 Stop 不重启，显式恢复后才能续跑', async (t) => {
  const f = await fixture(t)
  await withLock(f.root, f.file, async () => {
    assert.deepEqual(await dispatchHook(f.engine, f.workspace, { hook_event_name: 'Interrupt', session_id: session, turn_id: 'turn-1' }), {})
  })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, undefined)
  assert.equal((await readJson(f.file)).continuation.mode, 'paused')
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: '恢复这个任务，继续原范围' })
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, authorization: '用户明确恢复，来源 message-2' })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(3))).decision, 'block')
})

test('用户新输入包括暂停、取消、状态询问均暂停旧续跑；不靠关键词猜测授权', async (t) => {
  const f = await fixture(t)
  for (const prompt of ['先停一下', '取消这个任务', '现在什么阶段？', '不要停，继续']) {
    await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
    await dispatchHook(f.engine, f.workspace, { session_id: session, hook_event_name: 'UserPromptSubmit', prompt })
    assert.equal((await readJson(f.file)).continuation.mode, 'paused')
    assert.equal((await dispatchHook(f.engine, f.workspace, stop(prompt))).decision, undefined)
  }
})

test('Hook 生成的续跑提示可通过 UserPromptSubmit，不重置无进展计数', async (t) => {
  const f = await fixture(t)
  const first = await dispatchHook(f.engine, f.workspace, stop(1))
  await dispatchHook(f.engine, f.workspace, { session_id: session, hook_event_name: 'UserPromptSubmit', prompt: first.reason })
  const saved = await readJson(f.file)
  assert.equal(saved.continuation.mode, 'enabled')
  assert.equal(saved.continuation.no_progress, 1)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2, { stop_hook_active: true }))).decision, undefined)
  assert.ok(!(await fs.readFile(f.file, 'utf8')).includes(first.reason))
})

test('已完成、越过授权范围、待审批、阻塞、无效状态和计划模式均不续跑', async (t) => {
  const f = await fixture(t)
  const original = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  for (const [name, change, extra] of [
    ['completed', (x) => { x.state.status = 'completed'; x.state.current_stage = null }],
    ['scope', (x) => { x.state.current_stage = 'DELIVER' }],
    ['approval', (x) => { x.state.approvals.review = { status: 'pending' } }],
    ['blocker', (x) => { x.state.blockers.push({ status: 'open' }) }],
    ['projection', (x) => { x.projectionMatches = false }],
    ['preset', (x) => { x.presetValid = false }],
    ['authorization-stale', (x) => { x.state.preset.fingerprint = 'new-contract' }],
    ['validation', () => {}, { validation_error: 'BAD' }],
    ['plan', () => {}, {}],
  ]) {
    // Keep runtime config validators as functions; clone only the task projection.
    const loaded = { ...original, state: structuredClone(original.state) }
    change(loaded)
    const saved = await readJson(f.file)
    Object.assign(saved, extra)
    const result = await continuationDecision(f.workspace, loaded, saved, { ...stop(name), ...(name === 'plan' ? { permission_mode: 'plan' } : {}) })
    assert.equal(result.decision, undefined, name)
  }
})

test('真正待审批时 Stop 不绕过门禁，审批事件不被伪造', async (t) => {
  const f = await fixture(t)
  await runCli(f.root, ['start-stage', 'CONT-1', 'CHECK'])
  await runCli(f.root, ['record-check', 'CONT-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(f.root, ['complete-stage', 'CONT-1', 'CHECK'])
  await runCli(f.root, ['start-stage', 'CONT-1', 'PLAN'])
  await runCli(f.root, ['record-artifact', 'CONT-1', 'plan', 'https://example.com/plan', '--stage', 'PLAN', '--kind', 'url'])
  await runCli(f.root, ['complete-stage', 'CONT-1', 'PLAN'])
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, undefined)
  const status = JSON.parse((await runCli(f.root, ['status', 'CONT-1', '--json'])).stdout)
  assert.equal(status.approvals.review.status, 'pending')
})

test('未登记的等待提示和显式 wait/pause 允许正常结束', async (t) => {
  const f = await fixture(t)
  const result = await dispatchHook(f.engine, f.workspace, stop(1, { last_assistant_message: '请确认是否部署测试服。' }))
  assert.equal(result.decision, undefined)
  assert.match(result.systemMessage, /等待用户输入/)
  for (const action of ['wait', 'pause']) {
    await hooksCommand(f.engine, ['continuation', action], { workspace: f.root, session, reason: '用户需要决定范围，来源 message-1' })
    assert.equal((await dispatchHook(f.engine, f.workspace, stop(action))).decision, undefined)
  }
})

test('工作区本身为 Git 仓库时，Hook 写自己的 sidecar 不制造假进展', async (t) => {
  const f = await fixture(t, { enable: false })
  await exec('git', ['init', '-q', f.root])
  await fs.writeFile(path.join(f.root, 'file.txt'), 'initial')
  await exec('git', ['-C', f.root, 'add', 'file.txt'])
  await exec('git', ['-C', f.root, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${f.root}`] })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  const result = await dispatchHook(f.engine, f.workspace, stop(2))
  assert.equal(result.decision, undefined)
  assert.match(result.systemMessage, /连续两轮/)
})

test('独立 worktree 参数参与进展判断；未提交和暂存修改均有效', async (t) => {
  const f = await fixture(t, { enable: false })
  const directory = path.join(f.root, '.worktrees', 'task', 'web')
  await fs.mkdir(directory, { recursive: true })
  await exec('git', ['init', '-q', directory])
  await fs.writeFile(path.join(directory, 'file.txt'), 'initial')
  await exec('git', ['-C', directory, 'add', 'file.txt'])
  await exec('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${directory}`] })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  await fs.writeFile(path.join(directory, 'file.txt'), 'changed')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, 'block')
  await exec('git', ['-C', directory, 'add', 'file.txt'])
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(3))).decision, 'block')
})

test('授权字段和限额校验，不保存敏感内容，不跨越任务选定阶段', async (t) => {
  const f = await fixture(t, { enable: false })
  for (const options of [
    { 'through-stage': 'NOT-SELECTED' }, { 'max-continuations': '0' }, { 'max-continuations': '101' },
    { authorization: 'sk-notasecret12345678' },
  ]) await assert.rejects(hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, ...options }))
  assert.equal((await readJson(f.file)).continuation, undefined)
})


test('重复 enable 不清空限额；无进展暂停后必须有新的真实用户输入才能重置', async (t) => {
  const f = await fixture(t)
  await dispatchHook(f.engine, f.workspace, stop(1))
  const reused = await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
  assert.equal(reused.reused, true)
  assert.equal((await readJson(f.file)).continuation.no_progress, 1)
  await dispatchHook(f.engine, f.workspace, stop(2))
  await assert.rejects(hooksCommand(f.engine, ['continuation', 'enable'], f.options), { code: 'HOOK_CONTINUATION_RESET_REQUIRED' })
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: '已解决环境问题，继续原范围' })
  await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
  assert.equal((await readJson(f.file)).continuation.continued, 0)
})

test('只授权当前阶段时，阶段完成后允许正常结束，不继续后续未授权阶段', async (t) => {
  const f = await fixture(t, { enable: false })
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, 'through-stage': 'CHECK' })
  await runCli(f.root, ['start-stage', 'CONT-1', 'CHECK'])
  await runCli(f.root, ['record-check', 'CONT-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(f.root, ['complete-stage', 'CONT-1', 'CHECK'])
  const result = await dispatchHook(f.engine, f.workspace, stop(1))
  assert.equal(result.decision, undefined)
  assert.equal((await readJson(f.file)).continuation.last_outcome, 'scope_finished')
  const status = JSON.parse((await runCli(f.root, ['status', 'CONT-1', '--json'])).stdout)
  assert.equal(status.status, 'active')
  assert.equal(status.current_stage, 'PLAN')
})

test('投影被外部损坏时，不会把执行中误判为可以继续', async (t) => {
  const f = await fixture(t)
  await fs.writeFile(path.join(f.root, '.harness', 'tasks', 'CONT-1', 'task.yaml'), 'task_id: other\n')
  const result = await dispatchHook(f.engine, f.workspace, stop(1))
  assert.equal(result.decision, undefined)
  assert.match(result.systemMessage, /PROJECTION_MISMATCH/)
})

test('真实 CLI stdin/stdout 链路返回原生 JSON 决策，并处理 Interrupt', async (t) => {
  const f = await fixture(t)
  const { CLI } = await import('../test-support/helpers.js')
  const call = (input) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, 'hooks', 'dispatch', '--workspace', f.root], { cwd: f.root }, (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)))
    child.stdin.end(JSON.stringify(input))
  })
  assert.equal((await call(stop(1))).decision, 'block')
  assert.deepEqual(await call({ hook_event_name: 'Interrupt', session_id: session, turn_id: 'turn-1' }), {})
  assert.equal((await call(stop(2))).decision, undefined)
})

test('重复 enable 应更新实际 worktree，保持预算和无进展计数，并停止观测原仓库', async (t) => {
  const f = await fixture(t)
  const worktree = path.join(f.root, '.worktrees', 'task', 'web')
  for (const directory of [f.workspace.repositories.web, worktree]) {
    await fs.mkdir(directory, { recursive: true })
    await exec('git', ['init', '-q', directory])
    await fs.writeFile(path.join(directory, 'file.txt'), 'initial')
    await exec('git', ['-C', directory, 'add', 'file.txt'])
    await exec('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  }
  await dispatchHook(f.engine, f.workspace, stop('before-reattach'))
  const before = (await readJson(f.file)).continuation
  const result = await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${worktree}`] })
  const after = (await readJson(f.file)).continuation
  assert.equal(result.reused, true)
  assert.equal(after.repositories.web, worktree)
  assert.equal(after.continued, before.continued)
  assert.equal(after.no_progress, before.no_progress)
  assert.equal(after.limit, before.limit)
  assert.equal(after.source, before.source)
  assert.equal(after.interrupt_version, before.interrupt_version)
  // Omitted overrides must keep the previously selected worktree.
  await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
  assert.equal((await readJson(f.file)).continuation.repositories.web, worktree)
  // Only the worktree's real content change should clear the stall counter.
  await fs.writeFile(path.join(worktree, 'file.txt'), 'worktree progress')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop('worktree-change'))).decision, 'block')
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
  await fs.writeFile(path.join(f.workspace.repositories.web, 'file.txt'), 'unrelated original checkout')
  await dispatchHook(f.engine, f.workspace, stop('original-change'))
  assert.equal((await readJson(f.file)).continuation.no_progress, 1)
})

async function externalContinuation(t) {
  const f = await fixture(t)
  await gitRepository(f.workspace.repositories.web)
  const outside = await fs.realpath(await fs.mkdtemp(path.join(path.dirname(f.root), 'external-continuation-')))
  t.after(() => fs.rm(outside, { recursive: true, force: true }))
  const directory = path.join(outside, '中文 worktree')
  await exec('git', ['-C', f.workspace.repositories.web, 'worktree', 'add', '--detach', directory, 'HEAD'])
  return { ...f, outside, directory }
}

test('外部同源工作树续跑保留预算，观测真实内容且不回退共享checkout', async (t) => {
  const f = await externalContinuation(t)
  await dispatchHook(f.engine, f.workspace, stop('before-external'))
  const previous = (await readJson(f.file)).continuation
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${f.directory}`] })
  const after = (await readJson(f.file)).continuation
  assert.equal(after.repositories.web, f.directory)
  assert.equal(after.continued, previous.continued)
  assert.equal(after.no_progress, previous.no_progress)
  assert.equal(after.limit, previous.limit)
  await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
  assert.equal((await readJson(f.file)).continuation.repositories.web, f.directory)
  await fs.writeFile(path.join(f.directory, 'file.txt'), 'unstaged update')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop('external-unstaged'))).decision, 'block')
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
  await fs.writeFile(path.join(f.workspace.repositories.web, 'file.txt'), 'original checkout only')
  await dispatchHook(f.engine, f.workspace, stop('original-only'))
  assert.equal((await readJson(f.file)).continuation.no_progress, 1)
  await exec('git', ['-C', f.directory, 'add', 'file.txt'])
  await dispatchHook(f.engine, f.workspace, stop('external-staged'))
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
  await exec('git', ['-C', f.directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'worktree commit'])
  await dispatchHook(f.engine, f.workspace, stop('external-head'))
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
  await fs.writeFile(path.join(f.directory, 'new.txt'), 'untracked update')
  await dispatchHook(f.engine, f.workspace, stop('external-untracked'))
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
})

test('外部续跑登记失效后拒绝显式及保留路径重启，后续观测不伪造进展', async (t) => {
  const f = await externalContinuation(t)
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${f.directory}`] })
  const admin = path.resolve(f.directory, (await exec('git', ['-C', f.directory, 'rev-parse', '--git-dir'])).stdout.trim())
  const pointer = path.join(admin, 'gitdir')
  const before = await fs.readFile(pointer)
  const saved = await fs.readFile(f.file, 'utf8')
  const reliable = (await readJson(f.file)).continuation.last_progress_snapshot.repositories.web
  try {
    await fs.writeFile(pointer, `${path.join(f.outside, 'forged', '.git')}\n`)
    for (const options of [f.options, { ...f.options, repository: [`web=${f.directory}`] }]) {
      await assert.rejects(hooksCommand(f.engine, ['continuation', 'enable'], options), { code: 'HOOK_REPOSITORY_INVALID' })
      assert.equal(await fs.readFile(f.file, 'utf8'), saved)
    }
    await fs.writeFile(path.join(f.workspace.repositories.web, 'file.txt'), 'must not count original changes')
    await dispatchHook(f.engine, f.workspace, stop('invalid-external'))
    const after = (await readJson(f.file)).continuation
    assert.equal(after.no_progress, 1)
    assert.deepEqual(after.last_progress_snapshot.repositories.web, reliable)
  } finally { await fs.writeFile(pointer, before) }
})

test('文档读取失败和原内容恢复不算新进展，不刷新无进展预算', async (t) => {
  const f = await fixture(t)
  const { state } = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  const directory = path.join(f.root, state.document_dir)
  const backup = `${directory}.temporarily-hidden`
  await fs.rename(directory, backup)
  try {
    const first = await dispatchHook(f.engine, f.workspace, stop('unreadable'))
    assert.equal(first.decision, 'block')
    assert.equal((await readJson(f.file)).continuation.no_progress, 1)
  } finally { await fs.rename(backup, directory) }
  const recovered = await dispatchHook(f.engine, f.workspace, stop('recovered-unchanged'))
  assert.equal(recovered.decision, undefined)
  assert.equal((await readJson(f.file)).continuation.no_progress, 2)
  assert.match(recovered.systemMessage, /连续两轮/)
})

async function gitRepository(directory) {
  await fs.mkdir(directory, { recursive: true })
  await exec('git', ['init', '-q', directory])
  await fs.writeFile(path.join(directory, 'file.txt'), 'initial')
  await exec('git', ['-C', directory, 'add', 'file.txt'])
  await exec('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
}

test('补充部分仓库覆盖时保留其他 worktree；无效路径报错且不改既有授权和预算', async (t) => {
  const f = await fixture(t)
  const web = path.join(f.root, '.worktrees', 'web')
  const api = path.join(f.root, '.worktrees', 'api')
  await gitRepository(web)
  await gitRepository(api)
  await dispatchHook(f.engine, f.workspace, stop('initial'))
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${web}`] })
  const before = (await readJson(f.file)).continuation
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`api=${api}`] })
  const after = (await readJson(f.file)).continuation
  assert.equal(after.repositories.web, web)
  assert.equal(after.repositories.api, api)
  assert.equal(after.continued, before.continued)
  assert.equal(after.no_progress, before.no_progress)
  const raw = await fs.readFile(f.file, 'utf8')
  await fs.mkdir(path.join(web, 'src'))
  for (const spec of [`web=${web}/src`, 'web=missing-repository', 'web=../outside', 'toString=.']) {
    await assert.rejects(hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [spec] }), { code: 'HOOK_REPOSITORY_INVALID' })
    assert.equal(await fs.readFile(f.file, 'utf8'), raw)
  }
})

test('仅切换观测目标不是进展，不能清空已有无进展计数', async (t) => {
  const f = await fixture(t)
  const worktree = path.join(f.root, '.worktrees', 'web')
  await gitRepository(worktree)
  await dispatchHook(f.engine, f.workspace, stop('before-path-change'))
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${worktree}`] })
  const result = await dispatchHook(f.engine, f.workspace, stop('after-path-change'))
  assert.equal(result.decision, undefined)
  assert.equal((await readJson(f.file)).continuation.no_progress, 2)
})

test('恢复后确有文档内容变化时，与最后可靠摘要比较并允许继续', async (t) => {
  const f = await fixture(t)
  const { state } = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  const directory = path.join(f.root, state.document_dir)
  const original = (await readJson(f.file)).continuation.last_progress_snapshot.documents
  await fs.rename(directory, `${directory}.hidden`)
  try {
    await dispatchHook(f.engine, f.workspace, stop('unknown'))
    assert.deepEqual((await readJson(f.file)).continuation.last_progress_snapshot.documents, original)
  } finally { await fs.rename(`${directory}.hidden`, directory) }
  await fs.writeFile(path.join(directory, 'report.md'), '# Real new result\n')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop('known-changed'))).decision, 'block')
  assert.equal((await readJson(f.file)).continuation.no_progress, 0)
})

test('从未取得可靠文档摘要时，首次可读只建立基线，不认作新进展', async (t) => {
  const f = await fixture(t, { enable: false })
  const { state } = await readBoundTask(f.engine, f.workspace, 'CONT-1')
  const directory = path.join(f.root, state.document_dir)
  await fs.rename(directory, `${directory}.hidden`)
  try {
    await hooksCommand(f.engine, ['continuation', 'enable'], f.options)
    await dispatchHook(f.engine, f.workspace, stop('unknown-first'))
    assert.equal((await readJson(f.file)).continuation.no_progress, 1)
  } finally { await fs.rename(`${directory}.hidden`, directory) }
  assert.equal((await dispatchHook(f.engine, f.workspace, stop('first-known'))).decision, undefined)
  assert.equal((await readJson(f.file)).continuation.no_progress, 2)
})

test('Git 读取失败及同版本恢复不会制造进展', async (t) => {
  const f = await fixture(t, { enable: false })
  const repo = path.join(f.root, '.worktrees', 'web')
  await gitRepository(repo)
  await hooksCommand(f.engine, ['continuation', 'enable'], { ...f.options, repository: [`web=${repo}`] })
  const reliable = (await readJson(f.file)).continuation.last_progress_snapshot.repositories.web
  await fs.rename(path.join(repo, '.git'), path.join(repo, '.git-hidden'))
  try {
    await dispatchHook(f.engine, f.workspace, stop('git-unknown'))
    assert.equal((await readJson(f.file)).continuation.no_progress, 1)
    assert.deepEqual((await readJson(f.file)).continuation.last_progress_snapshot.repositories.web, reliable)
  } finally { await fs.rename(path.join(repo, '.git-hidden'), path.join(repo, '.git')) }
  assert.equal((await dispatchHook(f.engine, f.workspace, stop('git-recovered'))).decision, undefined)
  assert.equal((await readJson(f.file)).continuation.no_progress, 2)
})

test('旧摘要缓存平滑迁移，只建立可靠基线而不刷新已消耗预算', async (t) => {
  const f = await fixture(t)
  const saved = await readJson(f.file)
  delete saved.continuation.last_progress_snapshot
  saved.continuation.last_progress = 'legacy-string-hash'
  saved.continuation.no_progress = 1
  saved.continuation.continued = 3
  await fs.writeFile(f.file, JSON.stringify(saved))
  const result = await dispatchHook(f.engine, f.workspace, stop('legacy'))
  const current = (await readJson(f.file)).continuation
  assert.equal(result.decision, undefined)
  assert.equal(current.no_progress, 2)
  assert.equal(current.continued, 3)
  assert.equal(current.last_progress_snapshot.schema_version, 1)
  assert.equal(current.last_progress, undefined)
})
