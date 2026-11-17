import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import YAML from 'yaml'
import { BASIC_PRESET, TOOL_ROOT, cleanupWorkspace, runCli } from '../test-support/helpers.js'

async function emptyWorkspace() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'project-harness-init-'))
}

test('workspace-init 创建配置、产品、Codex Skill 和 AGENTS 接入段', async (t) => {
  const root = await emptyWorkspace()
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, 'web'))
  await fs.mkdir(path.join(root, 'api'))

  const result = JSON.parse((await runCli(root, [
    'workspace-init',
    '--workspace', root,
    '--name', 'demo-workspace',
    '--preset', BASIC_PRESET,
    '--adapter', 'codex',
    '--repository', 'web=./web',
    '--repository', 'api=./api',
    '--product', 'demo-suite',
    '--product-name', 'Demo suite',
    '--json',
  ])).stdout)

  const workspace = YAML.parse(await fs.readFile(path.join(root, '.harness', 'workspace.yaml'), 'utf8'))
  const products = YAML.parse(await fs.readFile(path.join(root, '.harness', 'products.yaml'), 'utf8'))
  assert.equal(workspace.runtime.home, TOOL_ROOT)
  assert.equal(workspace.preset.path, BASIC_PRESET)
  assert.deepEqual(workspace.repositories, { web: './web', api: './api' })
  assert.deepEqual(products.products['demo-suite'].repositories, ['web', 'api'])
  assert.equal(result.skill_link_state, 'created')
  assert.equal(path.resolve(path.dirname(result.skill_link), await fs.readlink(result.skill_link)), path.join(TOOL_ROOT, 'adapters', 'codex', 'skills', 'project-development-orchestrator'))
  const agents = await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8')
  assert.match(agents, /project-dev-harness:start/)
  assert.match(agents, /任务流程文档维护默认授权/)
  assert.match(agents, /当前及后续由用户发起的任务/)
  assert.match(agents, /无需逐工作空间、逐任务或逐文档再次询问/)
  assert.match(agents, /草案\/待确认\/待审批/)
  assert.match(agents, /不得据此登记内容已获批准或跳过门禁/)
  assert.equal(JSON.parse((await runCli(root, ['preset-status', '--json'])).stdout).current.id, 'basic')
})

test('setup 在当前目录使用内置默认值完成零参数初始化', async (t) => {
  const root = await emptyWorkspace()
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, '.git'))

  const result = JSON.parse((await runCli(root, ['setup', '--json'])).stdout)
  const workspace = YAML.parse(await fs.readFile(path.join(root, '.harness', 'workspace.yaml'), 'utf8'))
  const packageJson = JSON.parse(await fs.readFile(path.join(TOOL_ROOT, 'package.json'), 'utf8'))
  assert.equal(await fs.realpath(result.workspace), await fs.realpath(root))
  assert.equal(result.adapter, 'codex')
  assert.equal(result.preset.id, 'senguo')
  assert.equal(result.preset.version, '3.4.0')
  assert.equal(workspace.preset.path, path.join(TOOL_ROOT, 'presets', 'senguo-3.4.0'))
  assert.equal(packageJson.bin.pdh, 'bin/dev-harness.mjs')
  assert.match(await fs.readFile(path.join(root, 'AGENTS.md'), 'utf8'), /任务流程文档维护默认授权/)
})

test('workspace-init 自动发现一级子 Git 仓库并生成默认产品', async (t) => {
  const root = await emptyWorkspace()
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, 'frontend', '.git'), { recursive: true })
  await fs.mkdir(path.join(root, 'backend', '.git'), { recursive: true })

  await runCli(root, [
    'workspace-init', '--workspace', root, '--name', 'example-suite', '--preset', BASIC_PRESET,
  ])
  const workspace = YAML.parse(await fs.readFile(path.join(root, '.harness', 'workspace.yaml'), 'utf8'))
  const products = YAML.parse(await fs.readFile(path.join(root, '.harness', 'products.yaml'), 'utf8'))
  assert.deepEqual(workspace.repositories, { backend: './backend', frontend: './frontend' })
  assert.deepEqual(products.products['example-suite'].repositories, ['backend', 'frontend'])
})

test('workspace-init 拒绝覆盖已有配置', async (t) => {
  const root = await emptyWorkspace()
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, '.git'))
  const args = ['workspace-init', '--workspace', root, '--name', 'existing', '--preset', BASIC_PRESET]
  await runCli(root, args)
  const before = await fs.readFile(path.join(root, '.harness', 'workspace.yaml'), 'utf8')
  const duplicate = await runCli(root, args, { expectFailure: true })
  assert.match(duplicate.stderr, /WORKSPACE_ALREADY_INITIALIZED/)
  assert.equal(await fs.readFile(path.join(root, '.harness', 'workspace.yaml'), 'utf8'), before)
})

test('workspace-init 在 Skill 入口冲突时不写入 Harness 配置', async (t) => {
  const root = await emptyWorkspace()
  t.after(() => cleanupWorkspace(root))
  await fs.mkdir(path.join(root, 'repo'))
  const link = path.join(root, '.agents', 'skills', 'project-development-orchestrator')
  await fs.mkdir(path.dirname(link), { recursive: true })
  await fs.writeFile(link, 'conflict')
  const result = await runCli(root, [
    'workspace-init', '--workspace', root, '--preset', BASIC_PRESET, '--repository', 'repo=./repo',
  ], { expectFailure: true })
  assert.match(result.stderr, /ADAPTER_LINK_CONFLICT/)
  await assert.rejects(fs.access(path.join(root, '.harness', 'workspace.yaml')))
})
