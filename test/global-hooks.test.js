import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Readable } from 'node:stream'
import YAML from 'yaml'
import { createWorkspace, cleanupWorkspace, runCli, TOOL_ROOT } from '../test-support/helpers.js'
import { createEngineContext } from '../src/workflow/config.js'
import { hooksCommand } from '../src/hooks/commands.js'
import { manageHooks } from '../src/hooks/install.js'
import { readJson } from '../src/hooks/storage.js'

async function temp(t, prefix) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  return root
}
async function dispatch(engine, input, environment = {}) {
  return hooksCommand(engine, ['dispatch'], {}, { ...environment, stdin: Readable.from([JSON.stringify(input)]) })
}

test('全局安装无需 Workspace，保留第三方配置并支持更新、卸载', async (t) => {
  const outside = await temp(t, 'global-hook-outside-')
  const codexHome = path.join(outside, '.codex')
  await fs.mkdir(codexHome)
  const original = { hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo third-party' }] }] } }
  await fs.writeFile(path.join(codexHome, 'hooks.json'), JSON.stringify(original))
  const engine = await createEngineContext()
  const environment = { cwd: outside, codexHome }
  const installed = await hooksCommand(engine, ['install'], { global: true }, environment)
  assert.equal(installed.scope, 'global')
  assert.equal(installed.config_file, path.join(codexHome, 'hooks.json'))
  const config = await readJson(installed.config_file)
  for (const groups of Object.values(config.hooks)) for (const group of groups) for (const handler of group.hooks) {
    if (handler.statusMessage === 'Project Dev Harness') assert.ok(!handler.command.includes('--workspace'))
  }
  assert.equal((await hooksCommand(engine, ['install'], { global: true }, environment)).changed, false)
  assert.equal((await hooksCommand(engine, ['update'], { global: true }, environment)).changed, false)
  assert.equal((await hooksCommand(engine, ['doctor'], { global: true }, environment)).current, true)
  await assert.rejects(fs.access(path.join(outside, '.harness')))
  await hooksCommand(engine, ['uninstall'], { global: true }, environment)
  assert.deepEqual(await readJson(installed.config_file), original)
})

test('全局安装遵循 CODEX_HOME，并拒绝与 --target 混用', async (t) => {
  const directory = await temp(t, 'global-hook-custom-home-')
  const old = process.env.CODEX_HOME
  process.env.CODEX_HOME = path.join(directory, 'custom-codex')
  t.after(() => { if (old === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = old })
  const context = { toolRoot: TOOL_ROOT }
  const result = await manageHooks(context, 'install', { global: true })
  assert.equal(result.config_file, path.join(process.env.CODEX_HOME, 'hooks.json'))
  await assert.rejects(manageHooks(context, 'install', { global: true, target: '.' }), { code: 'HOOK_SCOPE_INVALID' })
})

test('未接入 Harness 的目录静默返回，不回退到启动进程 cwd，不创建状态', async (t) => {
  const outside = await temp(t, 'global-hook-no-harness-')
  const workspace = await createWorkspace()
  t.after(() => cleanupWorkspace(workspace))
  const engine = await createEngineContext()
  for (const input of [
    { cwd: outside, hook_event_name: 'SessionStart', session_id: 'ordinary' },
    { hook_event_name: 'SessionStart', session_id: 'missing-cwd' },
    { cwd: '.', hook_event_name: 'SessionStart', session_id: 'relative-cwd' },
  ]) assert.deepEqual(await dispatch(engine, input, { cwd: workspace }), {})
  assert.deepEqual(await fs.readdir(outside), [])
  await assert.rejects(fs.access(path.join(workspace, '.harness', 'hooks')))
})

test('全局入口按事件 cwd 识别多个 Workspace、子仓库和 worktree，并隔离同名会话', async (t) => {
  const engine = await createEngineContext()
  const roots = [await createWorkspace(), await createWorkspace()]
  t.after(() => Promise.all(roots.map(cleanupWorkspace)))
  for (const [index, root] of roots.entries()) {
    const task = `GLOBAL-${index}`
    await runCli(root, ['init', task, '--name', `Task ${index}`, '--product', 'web-app', '--profile', 'standard'])
    await runCli(root, ['hooks', 'bind', task, '--session', 'same-session'])
    const nested = path.join(root, '.worktrees', 'task', 'web', 'src')
    await fs.mkdir(nested, { recursive: true })
    for (const cwd of [path.join(root, 'web'), nested]) {
      const result = await dispatch(engine, { cwd, hook_event_name: 'SessionStart', session_id: 'same-session' }, { cwd: roots[1 - index] })
      assert.match(result.hookSpecificOutput.additionalContext, new RegExp(task))
      assert.ok(!result.hookSpecificOutput.additionalContext.includes(`GLOBAL-${1 - index}`))
    }
  }
})

test('全局入口转交 Workspace 指定的另一 Runtime，原样传递事件', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const runtime = path.join(root, 'other-runtime')
  await fs.mkdir(path.join(runtime, 'bin'), { recursive: true })
  await fs.writeFile(path.join(runtime, 'bin', 'dev-harness.mjs'), `let s='';for await(const c of process.stdin)s+=c;const input=JSON.parse(s);console.log(JSON.stringify({delegated:true,cwd:input.cwd,event:input.hook_event_name,args:process.argv.slice(2)}));`)
  const file = path.join(root, '.harness', 'workspace.yaml')
  const config = YAML.parse(await fs.readFile(file, 'utf8'))
  config.runtime.home = runtime
  await fs.writeFile(file, YAML.stringify(config))
  const codexHome = path.join(await temp(t, 'global-hook-delegation-'), '.codex')
  const event = { cwd: path.join(root, 'web'), hook_event_name: 'SessionStart', session_id: 'delegate' }
  await assert.rejects(dispatch(await createEngineContext(), event, { codexHome }), { code: 'HOOK_RUNTIME_UNREGISTERED' })
  await manageHooks({ toolRoot: runtime, codexHome }, 'install', { global: true })
  const result = await dispatch(await createEngineContext(), event, { codexHome })
  assert.equal(result.delegated, true)
  assert.equal(result.cwd, path.join(root, 'web'))
  assert.equal(result.event, 'SessionStart')
  assert.deepEqual(result.args.slice(-2), ['--workspace', root])
})

test('迁移全局后卸载项目级，仅移除旧自有条目', async (t) => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const directory = await temp(t, 'global-hook-migration-')
  const engine = await createEngineContext()
  await hooksCommand(engine, ['install'], { workspace: root })
  const file = path.join(root, '.codex', 'hooks.json')
  const local = await readJson(file)
  const thirdParty = { hooks: [{ type: 'command', command: 'echo local-extra' }] }
  local.hooks.Stop.push(thirdParty)
  await fs.writeFile(file, JSON.stringify(local))
  await hooksCommand(engine, ['install'], { global: true }, { codexHome: path.join(directory, '.codex') })
  await hooksCommand(engine, ['uninstall'], { workspace: root })
  assert.deepEqual(await readJson(file), { hooks: { Stop: [thirdParty] } })
  assert.equal((await hooksCommand(engine, ['doctor'], { workspace: root })).installed, false)
})
