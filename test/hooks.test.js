import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as sleep } from 'node:timers/promises'
import { Readable } from 'node:stream'
import YAML from 'yaml'
import { cleanupWorkspace, createWorkspace, runCli, TOOL_ROOT, CLI } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { hooksCommand, dispatchHook } from '../src/hooks/commands.js'
import { bindSession, sessionFile } from '../src/hooks/context.js'
import { guardStateFiles } from '../src/hooks/policy.js'
import { manageHooks } from '../src/hooks/install.js'
import { readJson, withLock, withSessionLock } from '../src/hooks/storage.js'
import { fingerprints, validateRepositoryPaths } from '../src/hooks/evidence.js'

const exec = promisify(execFile)
async function fixture(t) {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const engine = await createEngineContext()
  const workspace = await loadWorkspaceConfig(root, engine.validators)
  await runCli(root, ['init', 'HOOK-1', '--name', 'Hook task', '--product', 'web-app', '--profile', 'standard'])
  return { root, engine, workspace }
}
const event = (name, extra = {}) => ({ hook_event_name: name, session_id: 'session-a', ...extra })

test('Hook 安装幂等，保留第三方配置；更新和卸载仅操作自有条目', async (t) => {
  const { workspace, root } = await fixture(t)
  await fs.mkdir(path.join(root, '.codex'))
  const file = path.join(root, '.codex', 'hooks.json')
  const original = { description: 'mine', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo mine' }] }] } }
  await fs.writeFile(file, JSON.stringify(original))
  const context = { workspace, toolRoot: TOOL_ROOT }
  assert.equal((await manageHooks(context, 'install')).changed, true)
  const installed = await fs.readFile(file, 'utf8')
  assert.equal((await manageHooks(context, 'install')).changed, false)
  assert.equal((await manageHooks(context, 'update')).changed, false)
  assert.equal(await fs.readFile(file, 'utf8'), installed)
  assert.equal((await manageHooks(context, 'doctor')).current, true)
  const parsed = JSON.parse(installed)
  parsed.hooks.Stop.push({ hooks: [{ type: 'command', command: 'echo added-later' }] })
  await fs.writeFile(file, JSON.stringify(parsed))
  await manageHooks(context, 'uninstall')
  const after = await readJson(file)
  assert.equal(after.description, 'mine')
  assert.deepEqual(after.hooks.Stop, [...original.hooks.Stop, parsed.hooks.Stop.at(-1)])
  assert.equal((await manageHooks(context, 'doctor')).installed, false)
})

test('用户改动自有配置时更新与卸载拒绝覆盖；doctor 明示冲突', async (t) => {
  const { workspace, root } = await fixture(t)
  const context = { workspace, toolRoot: TOOL_ROOT }
  await manageHooks(context, 'install')
  const file = path.join(root, '.codex', 'hooks.json')
  const config = await readJson(file)
  config.hooks.Stop[0].hooks[0].command = 'echo customized'
  await fs.writeFile(file, JSON.stringify(config))
  const before = await fs.readFile(file, 'utf8')
  for (const action of ['update', 'uninstall']) await assert.rejects(manageHooks(context, action), { code: 'HOOK_INSTALL_CONFLICT' })
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.equal((await manageHooks(context, 'doctor')).intact, false)
})

test('非法 JSON、外部目标和符号链接不被覆盖', async (t) => {
  const { workspace, root } = await fixture(t)
  const context = { workspace, toolRoot: TOOL_ROOT }
  await fs.mkdir(path.join(root, '.codex'))
  const file = path.join(root, '.codex', 'hooks.json')
  await fs.writeFile(file, '{broken')
  await assert.rejects(manageHooks(context, 'install'))
  assert.equal(await fs.readFile(file, 'utf8'), '{broken')
  await assert.rejects(manageHooks(context, 'install', { target: '..' }), { code: 'HOOK_PATH_INVALID' })
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-outside-'))
  t.after(() => fs.rm(outside, { recursive: true, force: true }))
  await fs.rm(path.join(root, '.codex'), { recursive: true })
  await fs.symlink(outside, path.join(root, '.codex'))
  await assert.rejects(manageHooks(context, 'install'), { code: 'HOOK_PATH_INVALID' })
  assert.deepEqual(await fs.readdir(outside), [])
})

test('安装命令使用安全引号，支持空格和单引号路径以及子仓库安装', async (t) => {
  const { workspace, root } = await fixture(t)
  const result = await manageHooks({ workspace, toolRoot: TOOL_ROOT }, 'install', { target: 'web' })
  assert.equal(result.config_file, path.join(root, 'web', '.codex', 'hooks.json'))
  const unusual = path.join(root, "space ' dir")
  await fs.mkdir(unusual)
  // Exercise the generated command with a harmless stand-in CLI.
  const { codexHookGroups } = await import('../adapters/codex/hooks/config.js')
  const groups = codexHookGroups(unusual, unusual)
  assert.match(groups.Stop.hooks[0].command, /'\\''/)
  assert.equal(groups.Stop.hooks[0].timeout, 10)
  await fs.mkdir(path.join(unusual, 'bin'))
  await fs.writeFile(path.join(unusual, 'bin', 'dev-harness.mjs'), 'console.log(JSON.stringify(process.argv.slice(2)))')
  const executed = await exec('/bin/sh', ['-c', groups.Stop.hooks[0].command])
  assert.deepEqual(JSON.parse(executed.stdout), ['hooks', 'dispatch', '--adapter', 'codex', '--workspace', unusual])
})

test('未绑定会话只给候选、不自动选任务；绑定隔离且不写任务事件', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  const eventsFile = path.join(root, '.harness', 'tasks', 'HOOK-1', 'events.jsonl')
  const before = await fs.readFile(eventsFile, 'utf8')
  const unbound = await dispatchHook(engine, workspace, event('SessionStart'))
  assert.match(unbound.hookSpecificOutput.additionalContext, /尚未绑定/)
  assert.match(unbound.hookSpecificOutput.additionalContext, /HOOK-1/)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  const bound = await dispatchHook(engine, workspace, event('SessionStart'))
  assert.match(bound.hookSpecificOutput.additionalContext, /阶段=CHECK/)
  assert.match(bound.hookSpecificOutput.additionalContext, /environment/)
  assert.deepEqual(await dispatchHook(engine, workspace, event('Stop', { session_id: 'session-b' })), {})
  assert.equal(await fs.readFile(eventsFile, 'utf8'), before)
  await runCli(root, ['init', 'HOOK-2', '--name', 'Other', '--product', 'web-app', '--profile', 'standard'])
  await assert.rejects(bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-2'), { code: 'HOOK_BINDING_CONFLICT' })
})

test('会话恢复读取任务绑定 Preset，失配提示但不自动迁移', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  const map = path.join(root, '.harness', 'preset', 'skill-map.yaml')
  await fs.appendFile(map, '\n# comment does not alter semantic fingerprint\n')
  const old = await fs.readFile(map, 'utf8')
  await fs.writeFile(map, old.replace('Check the local environment.', 'Changed contract.'))
  const result = await dispatchHook(engine, workspace, event('SessionStart'))
  assert.match(result.hookSpecificOutput.additionalContext, /绑定匹配=false/)
  assert.match(result.hookSpecificOutput.additionalContext, /不要自动迁移/)
})

test('混合版本 Workspace 恢复任务固定绑定的 Preset，而非共享回退版本', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  const alternate = path.join(root, '.harness', 'other-preset')
  await fs.cp(workspace.presetPath, alternate, { recursive: true })
  const file = path.join(alternate, 'preset.yaml')
  const manifest = YAML.parse(await fs.readFile(file, 'utf8'))
  manifest.version = '9.9.9'
  await fs.writeFile(file, YAML.stringify(manifest))
  const result = await dispatchHook(engine, { ...workspace, presetPath: alternate }, event('SessionStart'))
  assert.match(result.hookSpecificOutput.additionalContext, /绑定匹配=true/)
  assert.ok(!result.hookSpecificOutput.additionalContext.includes('9.9.9'))
})

test('同一辅助状态并发写入被独占锁拒绝，处理结束释放锁', async (t) => {
  const { root } = await fixture(t)
  await withLock(root, 'same-session', async () => {
    await assert.rejects(withLock(root, 'same-session', async () => assert.fail('must not execute')), { code: 'EEXIST' })
  })
  assert.equal(await withLock(root, 'same-session', async () => 'released'), 'released')
})

test('短时会话冲突排队，回调只执行一次，回调自身的 EEXIST 不重试', async (t) => {
  const { root } = await fixture(t)
  let active = false
  const results = await Promise.all([1, 2, 3, 4].map(id => withSessionLock(root, 'same', async () => {
    assert.equal(active, false)
    active = true
    await sleep(20)
    active = false
    return id
  })))
  assert.deepEqual(results, [1, 2, 3, 4])
  let calls = 0
  await assert.rejects(withSessionLock(root, 'same', async () => {
    calls++
    throw Object.assign(new Error('work failed'), { code: 'EEXIST' })
  }), { code: 'EEXIST' })
  assert.equal(calls, 1)
  assert.deepEqual(await fs.readdir(path.join(root, '.harness/hooks/locks')), [])
})

test('会话等待超时不会删掉已有锁或阻塞其他会话', async (t) => {
  const { root } = await fixture(t)
  await withLock(root, 'occupied', async () => {
    const never = () => assert.fail('must not execute')
    await assert.rejects(withLock(root, 'occupied', never, { waitMs: 35 }), { code: 'HOOK_SESSION_BUSY' })
    await assert.rejects(withLock(root, 'occupied', never), { code: 'EEXIST' })
    assert.equal(await withSessionLock(root, 'other', () => 'ok'), 'ok')
  })
})

test('结构化编辑、patch 和明确 shell 写入被阻止，读操作与合法 CLI 不受影响', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  const relative = '.harness/tasks/HOOK-1/task.yaml'
  const absolute = path.join(root, relative)
  const blocked = [
    { tool_name: 'Edit', tool_input: { file_path: absolute } },
    { tool_name: 'apply_patch', tool_input: { command: `*** Begin Patch\n*** Update File: ${absolute}\n@@\n-old\n+new\n*** End Patch` } },
    { tool_name: 'Bash', tool_input: { command: `echo bad > '${relative}'` } },
    { tool_name: 'Bash', tool_input: { command: `rm '${relative}'` } },
    { tool_name: 'Bash', tool_input: { command: `cp /tmp/x '${relative}'` } },
    { tool_name: 'Bash', tool_input: { command: `sed -i '' 's/x/y/' '${relative}'` } },
    { tool_name: 'Bash', tool_input: { command: `node ${CLI} status HOOK-1; echo bad > '${relative}'` } },
  ]
  for (const input of blocked) {
    const result = await dispatchHook(engine, workspace, event('PreToolUse', { cwd: root, ...input }))
    assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny', JSON.stringify(input))
  }
  const allowed = [
    `cat '${relative}'`, `cat '${relative}' > /tmp/read-copy`,
    `cp '${relative}' /tmp/read-copy`, `rg task.yaml .harness`,
    `node '${CLI}' rebuild HOOK-1 --workspace '${root}'`,
    'echo x > web/task.yaml',
  ]
  for (const command of allowed) assert.equal(await guardStateFiles(workspace, { cwd: root, tool_name: 'Bash', tool_input: { command } }), null, command)
})

test('状态保护也识别状态文件符号链接与自定义 task_store', async (t) => {
  const { workspace, root } = await fixture(t)
  const alias = path.join(root, 'state-link')
  await fs.symlink(path.join(workspace.taskStore, 'HOOK-1', 'task.yaml'), alias)
  assert.ok(await guardStateFiles(workspace, { cwd: root, tool_name: 'Write', tool_input: { file_path: alias } }))
})

test('Stop 提示缺口但不强制继续，相同状态不反复提示', async (t) => {
  const { workspace, engine } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  const first = await dispatchHook(engine, workspace, event('Stop'))
  assert.match(first.systemMessage, /environment/)
  assert.equal(first.decision, undefined)
  assert.equal(first.continue, undefined)
  assert.deepEqual(await dispatchHook(engine, workspace, event('Stop')), {})
})

test('通知只在进入待确认或完成时产生，不自动批准', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  await runCli(root, ['start-stage', 'HOOK-1', 'CHECK'])
  await runCli(root, ['record-check', 'HOOK-1', 'environment', '--stage', 'CHECK', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'HOOK-1', 'CHECK'])
  await runCli(root, ['start-stage', 'HOOK-1', 'PLAN'])
  await runCli(root, ['record-artifact', 'HOOK-1', 'plan', 'https://example.com/plan', '--stage', 'PLAN', '--kind', 'url'])
  await runCli(root, ['complete-stage', 'HOOK-1', 'PLAN'])
  const first = await dispatchHook(engine, workspace, event('PostToolUse'))
  assert.match(first.hookSpecificOutput.additionalContext, /awaiting_user_confirmation/)
  assert.deepEqual(await dispatchHook(engine, workspace, event('PostToolUse')), {})
  const status = JSON.parse((await runCli(root, ['status', 'HOOK-1', '--json'])).stdout)
  assert.equal(status.approvals.review.status, 'pending')
})

test('摘要发现未提交、暂存及未跟踪内容变化，保留独立 review/test 基线', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  for (const id of ['web', 'api']) {
    const cwd = workspace.repositories[id]
    await exec('git', ['init', '-q', cwd])
    await fs.writeFile(path.join(cwd, 'file.txt'), 'before')
    await exec('git', ['-C', cwd, 'add', '.'])
    await exec('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  }
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  for (const label of ['review', 'test']) await hooksCommand(engine, ['snapshot', 'HOOK-1'], { workspace: root, session: 'session-a', label })
  const file = sessionFile(workspace, 'codex', 'session-a')
  assert.deepEqual(Object.keys((await readJson(file)).snapshots), ['review', 'test'])
  await fs.writeFile(path.join(root, 'web', 'file.txt'), 'unstaged-change')
  await fs.writeFile(path.join(root, 'api', 'new.txt'), 'untracked')
  const drift = await dispatchHook(engine, workspace, event('Stop'))
  assert.match(drift.systemMessage, /代码摘要已变化，涉及审查和测试（web, api）/)
  assert.equal(drift.systemMessage.match(/web, api/g).length, 1)
  assert.deepEqual(await dispatchHook(engine, workspace, event('Stop')), {})
  await exec('git', ['-C', path.join(root, 'web'), 'add', '.'])
  await hooksCommand(engine, ['snapshot', 'HOOK-1'], { workspace: root, session: 'session-a', label: 'review' })
  assert.notEqual((await readJson(file)).snapshots.review.fingerprints.web.sha256, (await readJson(file)).snapshots.test.fingerprints.web.sha256)
})

test('非仓库或未初始化 HEAD 不建立伪完整摘要', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  await assert.rejects(hooksCommand(engine, ['snapshot', 'HOOK-1'], { workspace: root, session: 'session-a', label: 'test' }), { code: 'HOOK_SNAPSHOT_INCOMPLETE' })
})

test('CLI 安装与诊断真实可调用，dispatch 输出纯 JSON，不泄漏输入', async (t) => {
  const { root, engine } = await fixture(t)
  assert.equal(JSON.parse((await runCli(root, ['hooks', 'install', '--json'])).stdout).changed, true)
  assert.equal(JSON.parse((await runCli(root, ['hooks', 'doctor', '--json'])).stdout).current, true)
  const secret = 'sensitive-test-prompt'
  const malformed = await hooksCommand(engine, ['dispatch'], { workspace: root }, { stdin: Readable.from(['{broken']) }).catch(() => null)
  assert.equal(malformed, null)
  const output = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, 'hooks', 'dispatch', '--workspace', root], { cwd: root }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.end(JSON.stringify(event('PreToolUse', { cwd: root, prompt: secret, tool_name: 'Bash', tool_input: { command: 'cat README.md' } })))
  })
  assert.deepEqual(JSON.parse(output), {})
  assert.ok(!output.includes(secret))
  const brokenOutput = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [CLI, 'hooks', 'dispatch', '--workspace', root], { cwd: root }, (error, stdout) => error ? reject(error) : resolve(stdout))
    child.stdin.end('{broken')
  })
  assert.match(JSON.parse(brokenOutput).systemMessage, /Hook 未完成/)
})

test('Stop 在事件不变但投影被外部改动时仍重新验证', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  await dispatchHook(engine, workspace, event('Stop'))
  await fs.writeFile(path.join(root, '.harness', 'tasks', 'HOOK-1', 'task.yaml'), 'task_id: wrong\n')
  const result = await dispatchHook(engine, workspace, event('Stop'))
  assert.match(result.systemMessage, /PROJECTION_MISMATCH/)
  assert.deepEqual(await dispatchHook(engine, workspace, event('Stop')), {})
})

test('setup --hooks 兼容开关使用全局接入，不再安装项目级 Hook', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-setup-'))
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, '.git'))
  const result = JSON.parse((await runCli(root, ['setup', '--hooks', '--json'])).stdout)
  assert.equal(result.hooks.changed, true)
  assert.equal(result.hooks.scope, 'global')
  const config = await readJson(result.hooks.config_file)
  await assert.rejects(fs.access(path.join(root, '.codex', 'hooks.json')))
  assert.ok(config.hooks.SessionStart)
  assert.ok(config.hooks.Stop)
})

test('setup --hooks 在全局配置损坏时保留配置并完成 Workspace 初始化', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hook-setup-invalid-'))
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, '.git'))
  const home = path.join(root, '.test-codex-home')
  await fs.mkdir(home)
  await fs.writeFile(path.join(home, 'hooks.json'), '{broken')
  const output = await runCli(root, ['setup', '--hooks', '--json'])
  assert.equal(JSON.parse(output.stdout).hooks.state, 'conflict')
  assert.match(output.stderr, /已保留原配置/)
  await fs.access(path.join(root, '.harness', 'workspace.yaml'))
  assert.equal(await fs.readFile(path.join(home, 'hooks.json'), 'utf8'), '{broken')
})

test('实际 worktree 覆盖路径被保存并用于后续摘要检查', async (t) => {
  const { workspace, engine, root } = await fixture(t)
  for (const id of ['web', 'api']) {
    const directory = path.join(root, '.worktrees', 'task', id)
    await fs.mkdir(directory, { recursive: true })
    await exec('git', ['init', '-q', directory])
    await fs.writeFile(path.join(directory, 'file.txt'), 'before')
    await exec('git', ['-C', directory, 'add', '.'])
    await exec('git', ['-C', directory, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  }
  await bindSession(engine, workspace, 'codex', 'session-a', 'HOOK-1')
  const overrides = ['web', 'api'].map((id) => `${id}=.worktrees/task/${id}`)
  await hooksCommand(engine, ['snapshot', 'HOOK-1'], { workspace: root, session: 'session-a', label: 'test', repository: overrides })
  const saved = await readJson(sessionFile(workspace, 'codex', 'session-a'))
  assert.equal(saved.snapshots.test.repositories.web, path.join(root, '.worktrees', 'task', 'web'))
  await fs.writeFile(path.join(root, '.worktrees', 'task', 'web', 'file.txt'), 'changed')
  assert.match((await dispatchHook(engine, workspace, event('Stop'))).systemMessage, /web/)
  await assert.rejects(hooksCommand(engine, ['snapshot', 'HOOK-1'], { workspace: root, session: 'session-a', label: 'test', repository: ['web=../outside'] }), { code: 'HOOK_REPOSITORY_INVALID' })
})

async function externalWorktree(t) {
  const f = await fixture(t)
  for (const id of ['web', 'api']) {
    const source = f.workspace.repositories[id]
    await exec('git', ['init', '-q', source])
    await fs.writeFile(path.join(source, 'file.txt'), 'initial')
    await exec('git', ['-C', source, 'add', '.'])
    await exec('git', ['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial'])
  }
  const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'harness-external-')))
  t.after(() => fs.rm(outside, { recursive: true, force: true }))
  const directory = path.join(outside, '中文 worktree')
  const source = f.workspace.repositories.web
  await exec('git', ['-C', source, 'worktree', 'add', '--detach', directory, 'HEAD'])
  await bindSession(f.engine, f.workspace, 'codex', 'session-a', 'HOOK-1')
  const options = { workspace: f.root, session: 'session-a', label: 'review', repository: [`web=${directory}`] }
  return { ...f, outside, directory, source, options, file: sessionFile(f.workspace, 'codex', 'session-a') }
}

test('外部同源已登记 linked worktree 的真实路径可建立摘要，后续变化重新观测', async (t) => {
  const f = await externalWorktree(t)
  await hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options)
  const saved = await readJson(f.file)
  assert.equal(saved.snapshots.review.repositories.web, f.directory)
  assert.equal(saved.snapshots.review.fingerprints.web.complete, true)
  const before = saved.snapshots.review.fingerprints.web.sha256
  await fs.writeFile(path.join(f.source, 'file.txt'), 'unrelated original checkout')
  assert.ok(!(await dispatchHook(f.engine, f.workspace, event('Stop'))).systemMessage?.includes('代码摘要已变化'))
  await fs.writeFile(path.join(f.directory, 'file.txt'), 'actual worktree update')
  assert.match((await dispatchHook(f.engine, f.workspace, event('Stop'))).systemMessage, /代码摘要已变化，涉及审查（web）/)
  await hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options)
  assert.notEqual((await readJson(f.file)).snapshots.review.fingerprints.web.sha256, before)
  await fs.writeFile(path.join(f.directory, 'untracked.txt'), 'untracked')
  await exec('git', ['-C', f.directory, 'add', 'file.txt'])
  assert.match((await dispatchHook(f.engine, f.workspace, event('Stop'))).systemMessage, /代码摘要已变化，涉及审查（web）/)
})

test('外部独立clone、其他源仓库、子目录、伪造登记和符号链接被拒绝且不改快照', async (t) => {
  const f = await externalWorktree(t)
  await hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options)
  const original = await fs.readFile(f.file, 'utf8')
  const clone = path.join(f.outside, 'independent-clone')
  await exec('git', ['clone', '-q', f.source, clone])
  // Same remote URL is deliberately insufficient: it is still an independent clone.
  await exec('git', ['-C', f.source, 'remote', 'add', 'origin', 'https://example.invalid/repo.git'])
  await exec('git', ['-C', clone, 'remote', 'set-url', 'origin', 'https://example.invalid/repo.git'])
  const other = path.join(f.outside, 'other-repository')
  await exec('git', ['-C', f.workspace.repositories.api, 'worktree', 'add', '--detach', other, 'HEAD'])
  const forged = path.join(f.outside, 'forged')
  await fs.mkdir(forged)
  await fs.copyFile(path.join(f.directory, '.git'), path.join(forged, '.git'))
  await fs.mkdir(path.join(f.directory, 'subdir'))
  const insideAlias = path.join(f.root, 'escaping-alias')
  const outsideAlias = path.join(f.outside, 'alias')
  await fs.symlink(f.directory, insideAlias)
  await fs.symlink(f.directory, outsideAlias)
  for (const directory of [clone, other, forged, path.join(f.directory, 'subdir'), insideAlias, outsideAlias]) {
    await assert.rejects(hooksCommand(f.engine, ['snapshot', 'HOOK-1'], {
      ...f.options, repository: [`web=${directory}`],
    }), { code: 'HOOK_REPOSITORY_INVALID' })
    assert.equal(await fs.readFile(f.file, 'utf8'), original)
  }
  await assert.rejects(validateRepositoryPaths(f.workspace, { unknown: f.directory }), { code: 'HOOK_REPOSITORY_INVALID' })
})

test('登记反向指针被篡改或失效后，旧快照与每次指纹均不再信任', async (t) => {
  const f = await externalWorktree(t)
  await hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options)
  const gitdir = path.resolve(f.directory, (await exec('git', ['-C', f.directory, 'rev-parse', '--git-dir'])).stdout.trim())
  const pointer = path.join(gitdir, 'gitdir')
  const original = await fs.readFile(pointer)
  try {
    await fs.writeFile(pointer, `${path.join(f.outside, 'forged', '.git')}\n`)
    await assert.rejects(validateRepositoryPaths(f.workspace, { web: f.directory }), { code: 'HOOK_REPOSITORY_INVALID' })
    assert.equal((await fingerprints(f.workspace, { web: f.directory })).web.complete, false)
    assert.match((await dispatchHook(f.engine, f.workspace, event('Stop'))).systemMessage, /无法核验审查（web）的代码摘要/)
    await assert.rejects(hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options), { code: 'HOOK_REPOSITORY_INVALID' })
    await fs.writeFile(pointer, original)
    assert.equal((await fingerprints(f.workspace, { web: f.directory })).web.complete, true)
    await fs.rename(gitdir, `${gitdir}.missing`)
    try {
      assert.equal((await fingerprints(f.workspace, { web: f.directory })).web.complete, false)
      await assert.rejects(hooksCommand(f.engine, ['snapshot', 'HOOK-1'], f.options), { code: 'HOOK_REPOSITORY_INVALID' })
    } finally { await fs.rename(`${gitdir}.missing`, gitdir) }
  } finally { await fs.writeFile(pointer, original) }
})
