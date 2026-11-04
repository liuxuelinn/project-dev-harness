import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { cleanupWorkspace, runCli, TOOL_ROOT } from '../test-support/helpers.js'
import { manageHooks } from '../src/hooks/install.js'
import { digest, readJson } from '../src/hooks/storage.js'

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'workspace-global-hooks-'))
  t.after(() => cleanupWorkspace(root))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'codex-home')
  await fs.mkdir(path.join(workspace, '.git'), { recursive: true })
  return { root, workspace, home, env: { CODEX_HOME: home } }
}

test('setup 默认安装缺失的全局 Hook，保留第三方 Hook 且不产生项目级重复项', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await fs.mkdir(home)
  const thirdParty = { hooks: [{ type: 'command', command: 'echo existing' }] }
  await fs.writeFile(path.join(home, 'hooks.json'), JSON.stringify({ hooks: { Stop: [thirdParty] } }))
  const output = await runCli(workspace, ['setup', '--json'], { env })
  const result = JSON.parse(output.stdout)
  assert.equal(result.hooks.state, 'installed')
  assert.equal(result.hooks.scope, 'global')
  assert.equal(result.hooks.config_file, path.join(home, 'hooks.json'))
  assert.match(result.hooks.next, /审核信任/)
  const config = await readJson(result.hooks.config_file)
  assert.deepEqual(config.hooks.Stop[0], thirdParty)
  assert.ok(config.hooks.SessionStart)
  await assert.rejects(fs.access(path.join(workspace, '.codex', 'hooks.json')))
})

test('两个 Workspace 共用全局安装；复用不写配置和清单，不创建备份', async (t) => {
  const { root, workspace, home, env } = await fixture(t)
  await runCli(workspace, ['setup', '--json'], { env })
  const files = [path.join(home, 'hooks.json'), path.join(home, 'project-dev-harness', 'hooks', `install-${digest(home)}.json`)]
  const before = await Promise.all(files.map(async (file) => ({ text: await fs.readFile(file, 'utf8'), mtime: (await fs.stat(file)).mtimeMs })))
  const other = path.join(root, 'second-workspace')
  await fs.mkdir(path.join(other, '.git'), { recursive: true })
  const result = JSON.parse((await runCli(other, ['workspace-init', '--json'], { env })).stdout)
  assert.equal(result.hooks.state, 'reused')
  assert.equal(result.hooks.changed, false)
  assert.equal(result.hooks.warning, null)
  for (const [index, file] of files.entries()) {
    assert.equal(await fs.readFile(file, 'utf8'), before[index].text)
    assert.equal((await fs.stat(file)).mtimeMs, before[index].mtime)
  }
  await assert.rejects(fs.access(path.join(home, 'project-dev-harness', 'hooks', 'backups')))
})

test('修改过的自有 Hook 保留原文，返回冲突与 stderr 提示，Workspace 仍成功初始化', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await manageHooks({ toolRoot: TOOL_ROOT, codexHome: home }, 'install', { global: true })
  const file = path.join(home, 'hooks.json')
  const config = await readJson(file)
  config.hooks.Stop[0].hooks[0].command = 'echo customized'
  const before = `${JSON.stringify(config, null, 4)}\n`
  await fs.writeFile(file, before)
  const output = await runCli(workspace, ['setup', '--json'], { env })
  const result = JSON.parse(output.stdout)
  assert.equal(result.hooks.state, 'conflict')
  assert.equal(result.hooks.code, 'HOOK_INSTALL_CONFLICT')
  assert.match(output.stderr, /已保留原配置/)
  assert.equal(await fs.readFile(file, 'utf8'), before)
  await fs.access(result.workspace_config)
})

test('未登记的 Harness Hook 不会被自动认领或重复安装', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await fs.mkdir(home)
  const file = path.join(home, 'hooks.json')
  const before = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node /old/dev-harness.mjs hooks dispatch' }] }] } })
  await fs.writeFile(file, before)
  const output = await runCli(workspace, ['workspace-init', '--json'], { env })
  assert.equal(JSON.parse(output.stdout).hooks.state, 'conflict')
  assert.equal(await fs.readFile(file, 'utf8'), before)
  await assert.rejects(fs.access(path.join(home, 'project-dev-harness')))
})

test('Hook 配置结构错误时不覆盖，初始化结果保留明确缺口', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await fs.mkdir(home)
  const file = path.join(home, 'hooks.json')
  const before = '{"hooks": []}'
  await fs.writeFile(file, before)
  const output = await runCli(workspace, ['setup', '--json'], { env })
  assert.equal(JSON.parse(output.stdout).hooks.state, 'conflict')
  assert.equal(await fs.readFile(file, 'utf8'), before)
  assert.match(output.stderr, /hooks doctor --global/)
})

test('全局安装目录不可用时仍初始化 Workspace，提示后续安装，不误报已接入', async (t) => {
  const { root, workspace } = await fixture(t)
  const homeFile = path.join(root, 'not-a-directory')
  await fs.writeFile(homeFile, 'preserve')
  const output = await runCli(workspace, ['setup', '--json'], { env: { CODEX_HOME: path.join(homeFile, 'codex') } })
  const result = JSON.parse(output.stdout)
  assert.equal(result.hooks.state, 'unavailable')
  assert.equal(result.hooks.changed, false)
  assert.match(output.stderr, /自动接入未完成/)
  assert.equal(await fs.readFile(homeFile, 'utf8'), 'preserve')
  await fs.access(result.workspace_config)
})

test('非 Codex Adapter 跳过全局 Hook，不创建用户配置', async (t) => {
  const { workspace, home, env } = await fixture(t)
  const output = await runCli(workspace, ['setup', '--adapter', 'test-agent', '--json'], { env })
  assert.equal(JSON.parse(output.stdout).hooks.state, 'skipped')
  await assert.rejects(fs.access(home))
})

test('初始化前置检查失败时不安装全局 Hook', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await fs.rm(path.join(workspace, '.git'), { recursive: true })
  await runCli(workspace, ['setup', '--json'], { env, expectFailure: true })
  await assert.rejects(fs.access(home))
  await assert.rejects(fs.access(path.join(workspace, '.harness')))
})

test('已有安装版本不同或 Runtime 未登记时保留配置，提示人工处理而不自动更新', async (t) => {
  const { workspace, home, env } = await fixture(t)
  await manageHooks({ toolRoot: TOOL_ROOT, codexHome: home }, 'install', { global: true })
  const manifestFile = path.join(home, 'project-dev-harness', 'hooks', `install-${digest(home)}.json`)
  const manifest = await readJson(manifestFile)
  manifest.hook_version = 0
  await fs.writeFile(manifestFile, JSON.stringify(manifest))
  const originalConfig = await fs.readFile(path.join(home, 'hooks.json'), 'utf8')
  const output = await runCli(workspace, ['setup', '--json'], { env })
  assert.equal(JSON.parse(output.stdout).hooks.state, 'reused')
  assert.match(output.stderr, /不自动升级/)
  assert.equal((await readJson(manifestFile)).hook_version, 0)
  assert.equal(await fs.readFile(path.join(home, 'hooks.json'), 'utf8'), originalConfig)
})
