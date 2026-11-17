import fs from 'node:fs/promises'
import path from 'node:path'
import YAML from 'yaml'
import { HarnessError, invariant } from '../errors.js'
import { optionValues, optionalOption } from '../cli/args.js'
import { resolveInside } from './paths.js'
import { ensureGlobalHooks } from '../hooks/install.js'

const IDENTIFIER = /^[a-z0-9][a-z0-9._-]*$/
const AGENTS_START = '<!-- project-dev-harness:start -->'
const AGENTS_END = '<!-- project-dev-harness:end -->'

const AGENTS_BLOCK = `${AGENTS_START}
## Project Dev Harness

完整研发任务使用 \`project-development-orchestrator\` Skill，并从 \`.harness/workspace.yaml\` 定位 Runtime、Preset、产品与仓库配置。

- 以 \`.harness/tasks/<任务编号>/events.jsonl\` 为事实来源。
- 将同目录的 \`task.yaml\` 视为可重建的只读快照。
- Preset 未绑定或指纹不一致时不得推进，迁移必须获得用户明确确认。
- 未通过 CLI 阶段门禁时不得越级推进。

### 任务流程文档维护默认授权

- 通过 \`setup\` / \`workspace-init\` 初始化本工作空间时，默认启用本授权：当前及后续由用户发起的任务，可以直接在 Workspace \`document_store\` 下创建任务目录，创建并持续更新需求、实现方案、原型说明、测试用例、审查报告、测试报告及相关截图/附件，无需逐工作空间、逐任务或逐文档再次询问维护或落盘许可。
- 恢复任务或新开会话时直接复用本节作为授权来源；授权持续有效，直至用户明确撤销或调整。用户另有明确限制时遵守其限制。
- 未确认内容可以保存为明确标注“草案/待确认/待审批”的文档，并如实维护确认状态。
- 本授权仅覆盖任务流程文档维护；需求与方案内容、数据库结构变更及其他实际阶段审批仍按任务契约处理，不得据此登记内容已获批准或跳过门禁。
${AGENTS_END}`

async function pathExists(file) {
  try {
    await fs.lstat(file)
    return true
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
}

function identifier(value, label) {
  invariant(IDENTIFIER.test(value), `${label} 必须匹配 ${IDENTIFIER.source}：${value}`, 'WORKSPACE_INIT_INVALID')
  return value
}

function slug(value, fallback = 'workspace') {
  const normalized = String(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return normalized || fallback
}

function configPath(root, absolute) {
  const relative = path.relative(root, absolute)
  if (!relative) return '.'
  return `./${relative.split(path.sep).join('/')}`
}

async function resolvePreset(toolRoot, cwd, requested, validators) {
  const builtIn = path.join(toolRoot, 'presets', requested)
  const candidates = [builtIn, path.resolve(cwd, requested)]
  for (const candidate of candidates) {
    const manifestFile = path.join(candidate, 'preset.yaml')
    if (!(await pathExists(manifestFile))) continue
    const manifest = YAML.parse(await fs.readFile(manifestFile, 'utf8'))
    validators.assertPreset(manifest)
    return { path: candidate, manifest }
  }
  throw new HarnessError(`找不到 Preset：${requested}`, 'PRESET_NOT_FOUND')
}

async function parseExplicitRepositories(root, specs) {
  const repositories = {}
  for (const raw of specs) {
    invariant(raw !== true, '--repository 必须使用 id=path。', 'CLI_OPTION_REQUIRED')
    const separator = String(raw).indexOf('=')
    invariant(separator > 0 && separator < String(raw).length - 1, `非法仓库映射：${raw}，应为 id=path。`, 'WORKSPACE_INIT_INVALID')
    const id = identifier(String(raw).slice(0, separator), '仓库 ID')
    invariant(repositories[id] === undefined, `重复仓库 ID：${id}`, 'WORKSPACE_INIT_INVALID')
    const absolute = resolveInside(root, String(raw).slice(separator + 1), `repository.${id}`)
    const stat = await fs.stat(absolute).catch((error) => {
      if (error.code === 'ENOENT') throw new HarnessError(`仓库路径不存在：${absolute}`, 'REPOSITORY_NOT_FOUND')
      throw error
    })
    invariant(stat.isDirectory(), `仓库路径不是目录：${absolute}`, 'REPOSITORY_NOT_FOUND')
    repositories[id] = configPath(root, absolute)
  }
  return repositories
}

async function discoverRepositories(root, workspaceName) {
  if (await pathExists(path.join(root, '.git'))) {
    return { [slug(workspaceName)]: '.' }
  }

  const entries = await fs.readdir(root, { withFileTypes: true })
  const repositories = {}
  for (const entry of entries.filter((item) => item.isDirectory() && !item.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!(await pathExists(path.join(root, entry.name, '.git')))) continue
    const id = identifier(slug(entry.name), '自动发现的仓库 ID')
    invariant(repositories[id] === undefined, `自动发现的仓库 ID 冲突：${id}`, 'WORKSPACE_INIT_INVALID')
    repositories[id] = `./${entry.name}`
  }
  invariant(
    Object.keys(repositories).length > 0,
    '未发现 Git 仓库；请至少提供一个 --repository id=path。',
    'REPOSITORY_REQUIRED',
  )
  return repositories
}

async function inspectAgentsFile(root, skipAgents) {
  if (skipAgents) return { file: null, original: null, state: 'skipped' }
  const file = path.join(root, 'AGENTS.md')
  if (!(await pathExists(file))) return { file, original: null, state: 'created' }
  const original = await fs.readFile(file, 'utf8')
  const hasStart = original.includes(AGENTS_START)
  const hasEnd = original.includes(AGENTS_END)
  invariant(hasStart === hasEnd, 'AGENTS.md 中的 Project Dev Harness 标记不完整。', 'AGENTS_MARKER_INVALID')
  return { file, original, state: hasStart ? 'existing' : 'appended' }
}

async function inspectSkillLink(root, adapter, toolRoot) {
  if (adapter !== 'codex') return { link: null, target: null, state: 'skipped' }
  const target = path.join(toolRoot, 'adapters', 'codex', 'skills', 'project-development-orchestrator')
  await fs.access(path.join(target, 'SKILL.md'))
  const link = path.join(root, '.agents', 'skills', 'project-development-orchestrator')
  if (!(await pathExists(link))) return { link, target, state: 'created' }
  const stat = await fs.lstat(link)
  invariant(stat.isSymbolicLink(), `Skill 入口已存在且不是符号链接：${link}`, 'ADAPTER_LINK_CONFLICT')
  const current = await fs.readlink(link)
  const resolved = path.resolve(path.dirname(link), current)
  invariant(resolved === path.resolve(target), `Skill 入口指向其他位置：${resolved}`, 'ADAPTER_LINK_CONFLICT')
  return { link, target, state: 'existing' }
}

export async function workspaceInitCommand(context, _positional, options) {
  const root = path.resolve(optionalOption(options, 'workspace', context.cwd))
  const rootStat = await fs.stat(root).catch((error) => {
    if (error.code === 'ENOENT') throw new HarnessError(`工作空间不存在：${root}`, 'WORKSPACE_NOT_FOUND')
    throw error
  })
  invariant(rootStat.isDirectory(), `工作空间不是目录：${root}`, 'WORKSPACE_NOT_FOUND')

  const workspaceName = optionalOption(options, 'name', path.basename(root))
  invariant(workspaceName.trim(), '工作空间名称不能为空。', 'WORKSPACE_INIT_INVALID')
  const adapter = optionalOption(options, 'adapter', 'codex')
  identifier(adapter, 'Adapter ID')
  invariant(!options.hooks || adapter === 'codex', '--hooks 当前仅支持 codex。', 'HOOK_ADAPTER_UNSUPPORTED')
  const presetRequest = optionalOption(options, 'preset', 'senguo-3.4.0')
  const preset = await resolvePreset(context.toolRoot, context.cwd, presetRequest, context.validators)

  const repositorySpecs = optionValues(options, 'repository')
  const repositories = repositorySpecs.length > 0
    ? await parseExplicitRepositories(root, repositorySpecs)
    : await discoverRepositories(root, workspaceName)
  const repositoryIds = Object.keys(repositories)
  const productId = identifier(optionalOption(options, 'product', slug(workspaceName)), '产品 ID')
  const productName = optionalOption(options, 'product-name', workspaceName)
  invariant(productName.trim(), '产品名称不能为空。', 'WORKSPACE_INIT_INVALID')

  const harnessDirectory = path.join(root, '.harness')
  const workspaceFile = path.join(harnessDirectory, 'workspace.yaml')
  const productsFile = path.join(harnessDirectory, 'products.yaml')
  invariant(
    !(await pathExists(workspaceFile)) && !(await pathExists(productsFile)),
    `工作空间已经存在 Harness 配置：${harnessDirectory}`,
    'WORKSPACE_ALREADY_INITIALIZED',
  )

  const agents = await inspectAgentsFile(root, Boolean(options['no-agents']))
  const skill = await inspectSkillLink(root, adapter, context.toolRoot)
  const workspace = {
    schema_version: 2,
    workspace: workspaceName,
    runtime: { home: context.toolRoot },
    adapter: { type: adapter },
    preset: { path: preset.path },
    products_file: './.harness/products.yaml',
    task_store: './.harness/tasks',
    document_store: './docs',
    repositories,
  }
  const products = {
    schema_version: 1,
    products: {
      [productId]: { name: productName, repositories: repositoryIds },
    },
  }
  context.validators.assertWorkspace(workspace)
  context.validators.assertProducts(products)

  await fs.mkdir(path.join(harnessDirectory, 'tasks'), { recursive: true })
  await fs.mkdir(path.join(root, 'docs'), { recursive: true })
  await fs.writeFile(workspaceFile, YAML.stringify(workspace, { lineWidth: 0 }), { flag: 'wx' })
  await fs.writeFile(productsFile, YAML.stringify(products, { lineWidth: 0 }), { flag: 'wx' })

  if (skill.state === 'created') {
    await fs.mkdir(path.dirname(skill.link), { recursive: true })
    await fs.symlink(skill.target, skill.link, 'dir')
  }
  if (agents.state === 'created') {
    await fs.writeFile(agents.file, `${AGENTS_BLOCK}\n`, { flag: 'wx' })
  } else if (agents.state === 'appended') {
    const separator = agents.original.endsWith('\n') ? '\n' : '\n\n'
    await fs.appendFile(agents.file, `${separator}${AGENTS_BLOCK}\n`)
  }

  return {
    workspace: root,
    workspace_config: workspaceFile,
    products_config: productsFile,
    runtime_home: context.toolRoot,
    preset: { id: preset.manifest.id, version: preset.manifest.version, path: preset.path },
    adapter,
    repositories,
    product: { id: productId, name: productName, repositories: repositoryIds },
    skill_link: skill.link,
    skill_link_state: skill.state,
    agents_file: agents.file,
    agents_file_state: agents.state,
    hooks: adapter === 'codex'
      ? await ensureGlobalHooks({ toolRoot: context.toolRoot, codexHome: context.codexHome })
      : { scope: 'global', state: 'skipped', changed: false, reason: '当前 Adapter 不是 codex。' },
  }
}
