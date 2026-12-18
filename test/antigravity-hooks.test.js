import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { cleanupWorkspace, createWorkspace, runCli, TOOL_ROOT, CLI } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { hooksCommand, dispatchHook } from '../src/hooks/commands.js'
import { bindSession, sessionFile } from '../src/hooks/context.js'
import { manageHooks } from '../src/hooks/install.js'
import { readJson } from '../src/hooks/storage.js'

const exec = promisify(execFile)

async function fixture(t, { enable = false, limit = 20 } = {}) {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const engine = await createEngineContext()
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  await runCli(root, ['init', 'AGY-1', '--name', 'Antigravity task', '--product', 'web-app', '--profile', 'standard', '--actor', 'agent:antigravity'])
  const session = 'conv-agy-1'
  if (enable) {
    await bindSession(engine, workspace, 'antigravity', session, 'AGY-1')
    await hooksCommand(engine, ['continuation', 'enable'], {
      workspace: root,
      adapter: 'antigravity',
      session,
      'through-stage': 'BUILD',
      authorization: '测试授权完成 BUILD，来源 msg-1',
      'max-continuations': String(limit),
    })
  }
  return { root, engine, workspace, session, file: sessionFile(workspace, 'antigravity', session) }
}

const agyEvent = (name, extra = {}) => ({
  hookEventName: name,
  conversationId: 'conv-agy-1',
  lastUserInput: '继续推进 AGY-1',
  ...extra,
})

test('Antigravity SessionStart：未绑定返回候选任务 injectSteps，绑定后返回任务契约且与 Codex 隔离', async (t) => {
  const { workspace, engine, root, session } = await fixture(t)
  const unbound = await dispatchHook(engine, workspace, agyEvent('SessionStart', { cwd: root }), 'antigravity')
  assert.equal(unbound.injectSteps.length, 1)
  const unboundMsg = unbound.injectSteps[0].systemMessage.systemMessage
  assert.match(unboundMsg, /尚未绑定/)
  assert.match(unboundMsg, /AGY-1/)
  assert.match(unboundMsg, /--adapter antigravity/)

  // Bind only antigravity session; codex session with same id stays unbound.
  await bindSession(engine, workspace, 'antigravity', session, 'AGY-1')
  const bound = await dispatchHook(engine, workspace, agyEvent('SessionStart', { cwd: root }), 'antigravity')
  assert.match(bound.injectSteps[0].systemMessage.systemMessage, /阶段=CHECK/)
  assert.match(bound.injectSteps[0].systemMessage.systemMessage, /--adapter antigravity/)

  const codexView = await dispatchHook(engine, workspace, { hook_event_name: 'SessionStart', session_id: session }, 'codex')
  assert.match(codexView.hookSpecificOutput.additionalContext, /尚未绑定/)
})

test('Antigravity PreToolUse：保护 task.yaml 与 events.jsonl，正常文件与命令放行', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  const taskYaml = path.join(root, '.harness', 'tasks', 'AGY-1', 'task.yaml')
  const eventsJsonl = path.join(root, '.harness', 'tasks', 'AGY-1', 'events.jsonl')

  const denyWrite = await dispatchHook(engine, workspace, agyEvent('PreToolUse', {
    cwd: root,
    toolCall: { id: 't1', name: 'write_file', args: { Path: taskYaml, Content: 'hacked' } },
  }), 'antigravity')
  assert.equal(denyWrite.decision, 'deny')
  assert.match(denyWrite.reason, /禁止直接编辑/)

  const denyEdit = await dispatchHook(engine, workspace, agyEvent('PreToolUse', {
    cwd: root,
    toolCall: { id: 't2', name: 'edit_file', args: { Path: eventsJsonl, Target: 'a', Replacement: 'b' } },
  }), 'antigravity')
  assert.equal(denyEdit.decision, 'deny')

  const denyShell = await dispatchHook(engine, workspace, agyEvent('PreToolUse', {
    cwd: root,
    toolCall: { id: 't3', name: 'run_command', args: { CommandLine: `echo hacked > ${taskYaml}` } },
  }), 'antigravity')
  assert.equal(denyShell.decision, 'deny')

  const allowNormal = await dispatchHook(engine, workspace, agyEvent('PreToolUse', {
    cwd: root,
    toolCall: { id: 't4', name: 'write_file', args: { Path: path.join(root, 'web', 'index.js'), Content: 'ok' } },
  }), 'antigravity')
  assert.deepEqual(allowNormal, { decision: 'allow' })

  const allowCli = await dispatchHook(engine, workspace, agyEvent('PreToolUse', {
    cwd: root,
    toolCall: { id: 't5', name: 'run_command', args: { CommandLine: `node ${CLI} status AGY-1 --workspace ${root}` } },
  }), 'antigravity')
  assert.deepEqual(allowCli, { decision: 'allow' })
})

test('Antigravity PreInvocation + Stop：同回合不误暂停，授权内续跑返回 continue，新用户消息暂停旧续跑', async (t) => {
  const { workspace, engine, root, file } = await fixture(t, { enable: true })

  // Turn 1 first PreInvocation establishes turn baseline without pausing newly enabled continuation.
  const pre1 = await dispatchHook(engine, workspace, agyEvent('PreInvocation', {
    cwd: root,
    invocationNum: 1,
    initialNumSteps: 5,
    lastUserInput: '继续推进 AGY-1 到 BUILD',
  }), 'antigravity')
  assert.equal(pre1.injectSteps.length, 1)
  assert.equal((await readJson(file)).continuation.mode, 'enabled')

  // Same user turn second invocation (after a tool call) must NOT pause continuation.
  const pre2 = await dispatchHook(engine, workspace, agyEvent('PreInvocation', {
    cwd: root,
    invocationNum: 2,
    initialNumSteps: 5,
    lastUserInput: '继续推进 AGY-1 到 BUILD',
  }), 'antigravity')
  assert.deepEqual(pre2, {})
  assert.equal((await readJson(file)).continuation.mode, 'enabled')

  // Stop with NO_TOOL_CALL returns Antigravity continue decision.
  const stop1 = await dispatchHook(engine, workspace, agyEvent('Stop', {
    cwd: root,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    continuationActive: false,
    lastUserInput: '继续推进 AGY-1 到 BUILD',
  }), 'antigravity')
  assert.equal(stop1.decision, 'continue')
  assert.match(stop1.reason, /原授权截至 BUILD/)
  assert.match(stop1.reason, /--adapter antigravity/)

  // New user turn (initialNumSteps incremented) pauses old continuation and notifies agent.
  const preNext = await dispatchHook(engine, workspace, agyEvent('PreInvocation', {
    cwd: root,
    invocationNum: 1,
    initialNumSteps: 12,
    lastUserInput: '先停一下，看看当前状态',
  }), 'antigravity')
  assert.equal((await readJson(file)).continuation.mode, 'paused')
  assert.match(preNext.injectSteps[0].systemMessage.systemMessage, /已暂停旧的自动续跑/)
})

test('Antigravity Stop：USER_CANCELED 标记中断且不续跑；ERROR / fullyIdle=false / 等待用户输入均不续跑', async (t) => {
  const { workspace, engine, root, file } = await fixture(t, { enable: true })

  // Non-idle background task should not trigger continuation.
  assert.deepEqual(await dispatchHook(engine, workspace, agyEvent('Stop', {
    cwd: root,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: false,
  }), 'antigravity'), {})

  // Error termination should not trigger continuation.
  assert.deepEqual(await dispatchHook(engine, workspace, agyEvent('Stop', {
    cwd: root,
    executionNum: 0,
    terminationReason: 'ERROR',
    fullyIdle: true,
  }), 'antigravity'), {})

  // Transcript ending with a question to user should not auto-continue.
  const transcript = path.join(root, 'transcript.jsonl')
  await fs.writeFile(transcript, `${JSON.stringify({ role: 'assistant', text: '请您确认方案后再继续。' })}\n`)
  const askStop = await dispatchHook(engine, workspace, agyEvent('Stop', {
    cwd: root,
    executionNum: 0,
    terminationReason: 'NO_TOOL_CALL',
    fullyIdle: true,
    transcriptPath: transcript,
  }), 'antigravity')
  assert.deepEqual(askStop, {})
  const savedAfterAsk = await readJson(file)
  assert.equal(savedAfterAsk.continuation.last_outcome, 'unrecorded_wait')
  assert.match(savedAfterAsk.pending_notice, /等待用户输入/)

  // USER_CANCELED marks interrupt and pauses continuation.
  const canceled = await dispatchHook(engine, workspace, agyEvent('Stop', {
    cwd: root,
    executionNum: 1,
    terminationReason: 'USER_CANCELED',
    fullyIdle: true,
  }), 'antigravity')
  assert.deepEqual(canceled, {})
  assert.equal((await readJson(file)).continuation.mode, 'paused')
  assert.equal((await readJson(file)).continuation.last_outcome, 'interrupted')
})

test('Antigravity PostToolUse 严格返回空对象 {}，并通过 CLI dispatch 支持真实 stdin/stdout 与非工作区静默放行', async (t) => {
  const { root } = await fixture(t, { enable: true })
  const runDispatch = (payload) => new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, 'hooks', 'dispatch', '--adapter', 'antigravity'], { cwd: root }, (error, stdout) => {
      if (error) reject(error)
      else resolve(JSON.parse(stdout))
    })
    child.stdin.end(JSON.stringify(payload))
  })

  const postResult = await runDispatch(agyEvent('PostToolUse', {
    cwd: root,
    toolCall: { id: 'p1', name: 'run_command', args: { CommandLine: 'ls' } },
    stepIdx: 3,
  }))
  assert.deepEqual(postResult, {})

  // Outside any harness workspace: PreToolUse must still return allow, others {}.
  const nonWorkspace = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-no-harness-'))
  t.after(() => fs.rm(nonWorkspace, { recursive: true, force: true }))
  assert.deepEqual(await runDispatch(agyEvent('PreToolUse', {
    cwd: nonWorkspace,
    toolCall: { id: 'p2', name: 'write_file', args: { Path: path.join(nonWorkspace, 'a.txt') } },
  })), { decision: 'allow' })
  assert.deepEqual(await runDispatch(agyEvent('SessionStart', { cwd: nonWorkspace })), {})
})

test('Antigravity 全局 Hook 插件安装、诊断与卸载幂等且保留其他条目', async (t) => {
  const fakeConfigHome = await fs.mkdtemp(path.join(os.tmpdir(), 'agy-config-'))
  t.after(() => fs.rm(fakeConfigHome, { recursive: true, force: true }))
  const ctx = { toolRoot: TOOL_ROOT, antigravityHome: fakeConfigHome }

  const beforeDoctor = await manageHooks(ctx, 'doctor', { global: true, adapter: 'antigravity' })
  assert.equal(beforeDoctor.installed, false)

  const installed = await manageHooks(ctx, 'install', { global: true, adapter: 'antigravity' })
  assert.equal(installed.changed, true)
  const hooksJson = await readJson(installed.config_file)
  assert.ok(hooksJson['project-dev-harness'].SessionStart)
  assert.ok(hooksJson['project-dev-harness'].PreInvocation)
  assert.equal(hooksJson['project-dev-harness'].PreToolUse[0].matcher, 'write_file|edit_file|run_command')
  assert.equal(hooksJson['project-dev-harness'].PostToolUse[0].matcher, 'run_command')
  assert.ok(hooksJson['project-dev-harness'].Stop)

  assert.equal((await manageHooks(ctx, 'install', { global: true, adapter: 'antigravity' })).changed, false)
  assert.equal((await manageHooks(ctx, 'doctor', { global: true, adapter: 'antigravity' })).current, true)

  // Preserve sibling hook entries on uninstall
  hooksJson['other-hook'] = { Stop: [{ type: 'command', command: 'echo ok' }] }
  await fs.writeFile(installed.config_file, JSON.stringify(hooksJson, null, 2))
  assert.equal((await manageHooks(ctx, 'uninstall', { global: true, adapter: 'antigravity' })).changed, true)
  const after = await readJson(installed.config_file)
  assert.deepEqual(Object.keys(after), ['other-hook'])
})
