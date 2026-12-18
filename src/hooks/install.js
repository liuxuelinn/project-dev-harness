import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'
import { invariant } from '../errors.js'
import { atomicJson, digest, inside, readJson, readText, safeDirectory, withLock } from './storage.js'
import { codexHookGroups, HOOK_VERSION } from '../../adapters/codex/hooks/config.js'
import { antigravityHookConfig, ANTIGRAVITY_HOOK_VERSION } from '../../adapters/antigravity/hooks/config.js'

export function codexHomePath(value) {
  return path.resolve(value || process.env.CODEX_HOME || path.join(os.homedir(), '.codex'))
}

export function antigravityConfigPath(value) {
  return path.resolve(value || process.env.ANTIGRAVITY_CONFIG_HOME || path.join(os.homedir(), '.gemini', 'config'))
}

export async function installedRuntime(codexHome, runtimeHome) {
  const home = codexHomePath(codexHome)
  const manifest = await readJson(path.join(home, 'project-dev-harness', 'hooks', `install-${digest(home)}.json`))
  const runtime = await fs.realpath(runtimeHome)
  return Array.isArray(manifest?.runtime_homes) && manifest.runtime_homes.includes(runtime)
}

async function manageAntigravityHooks({ workspace, toolRoot, antigravityHome }, action, options = {}) {
  const global = Boolean(options.global)
  invariant(!global || options.target === undefined, '--global 与 --target 不能同时使用。', 'HOOK_SCOPE_INVALID')
  const configRoot = antigravityConfigPath(antigravityHome)
  const root = global ? configRoot : workspace.root
  const target = global ? path.join(configRoot, 'plugins', 'project-dev-harness') : path.resolve(root, options.target ?? '.')
  invariant(inside(root, target), 'Hook 安装目标必须位于配置目录或工作空间内。', 'HOOK_PATH_INVALID')
  const directory = global ? target : path.join(target, '.agents')
  const file = path.join(directory, 'hooks.json')
  const expected = antigravityHookConfig(toolRoot, global ? null : root)
  const entryKey = 'project-dev-harness'

  const inspect = async () => {
    const stat = await fs.lstat(directory).catch((e) => { if (e.code === 'ENOENT') return null; throw e })
    invariant(!stat?.isSymbolicLink(), 'Antigravity Hook 目录不能是符号链接。', 'HOOK_PATH_INVALID')
    const original = await readText(file)
    const config = original === null ? {} : JSON.parse(original)
    invariant(config && typeof config === 'object' && !Array.isArray(config), 'hooks.json 必须是对象。', 'HOOK_CONFIG_INVALID')
    return { original, config }
  }

  if (action === 'doctor') {
    const { config } = await inspect()
    const installed = Object.hasOwn(config, entryKey)
    const current = installed && isDeepStrictEqual(config[entryKey], expected[entryKey])
    return {
      adapter: 'antigravity',
      scope: global ? 'global' : 'project',
      installed,
      intact: current,
      current,
      hook_version: ANTIGRAVITY_HOOK_VERSION,
      config_file: file,
      discovery: global
        ? '通过 Antigravity 全局插件 ~/.gemini/config/plugins/project-dev-harness/hooks.json 自动生效；从事件 cwd 向上识别 Workspace。'
        : '项目级 .agents/hooks.json 配置。',
    }
  }

  invariant(['install', 'update', 'uninstall'].includes(action), '未知 Hook 安装动作。', 'HOOK_ACTION_INVALID')
  const lockRoot = global ? configRoot : root
  const lockDir = global ? path.join(configRoot, 'plugins', 'project-dev-harness', '.locks') : path.join(root, '.harness', 'hooks', 'locks')
  await fs.mkdir(lockRoot, { recursive: true })
  return withLock(lockRoot, `antigravity-install:${target}`, async () => {
    await safeDirectory(lockRoot, directory)
    const { original, config } = await inspect()
    if (action === 'uninstall') {
      if (!Object.hasOwn(config, entryKey)) return { adapter: 'antigravity', scope: global ? 'global' : 'project', changed: false, config_file: file }
      delete config[entryKey]
      if (Object.keys(config).length === 0) await fs.rm(file, { force: true })
      else await atomicJson(file, config)
      return { adapter: 'antigravity', scope: global ? 'global' : 'project', changed: true, config_file: file }
    }
    if (Object.hasOwn(config, entryKey) && isDeepStrictEqual(config[entryKey], expected[entryKey])) {
      return { adapter: 'antigravity', scope: global ? 'global' : 'project', changed: false, config_file: file, hook_version: ANTIGRAVITY_HOOK_VERSION }
    }
    invariant(await readText(file) === original, '安装期间配置已变化，请重试。', 'HOOK_INSTALL_CONFLICT')
    config[entryKey] = expected[entryKey]
    await atomicJson(file, config)
    return {
      adapter: 'antigravity',
      scope: global ? 'global' : 'project',
      changed: true,
      config_file: file,
      hook_version: ANTIGRAVITY_HOOK_VERSION,
      next: 'Antigravity 将从下一轮对话自动加载插件 hooks.json。',
    }
  }, { directory: lockDir })
}

export async function manageHooks({ workspace, toolRoot, codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), antigravityHome }, action, options = {}) {
  const adapter = options.adapter ?? 'codex'
  if (adapter === 'antigravity') return manageAntigravityHooks({ workspace, toolRoot, antigravityHome }, action, options)
  invariant(adapter === 'codex', 'Hook 仅支持 codex/antigravity。', 'HOOK_ADAPTER_UNSUPPORTED')
  const global = Boolean(options.global)
  invariant(!global || options.target === undefined, '--global 与 --target 不能同时使用。', 'HOOK_SCOPE_INVALID')
  const home = codexHomePath(codexHome)
  const root = global ? path.dirname(home) : workspace.root
  const target = global ? home : path.resolve(root, options.target ?? '.')
  invariant(inside(root, target), 'Hook 安装目标必须位于工作空间内。', 'HOOK_PATH_INVALID')
  const directory = global ? home : path.join(target, '.codex')
  const file = path.join(directory, 'hooks.json')
  const metadata = global ? path.join(directory, 'project-dev-harness', 'hooks') : path.join(root, '.harness', 'hooks')
  const manifestFile = path.join(metadata, `install-${digest(target)}.json`)
  const expected = codexHookGroups(toolRoot, global ? null : root)
  const inspect = async () => {
    // Do not follow a .codex symlink, even for diagnostics.
    const stat = await fs.lstat(directory).catch((e) => { if (e.code === 'ENOENT') return null; throw e })
    invariant(!stat?.isSymbolicLink(), '.codex 目录不能是符号链接。', 'HOOK_PATH_INVALID')
    const original = await readText(file)
    const config = original === null ? {} : JSON.parse(original)
    invariant(config && typeof config === 'object' && !Array.isArray(config), 'hooks.json 必须是对象。', 'HOOK_CONFIG_INVALID')
    invariant(config.hooks === undefined || (config.hooks && typeof config.hooks === 'object' && !Array.isArray(config.hooks)), 'hooks 必须是对象。', 'HOOK_CONFIG_INVALID')
    for (const groups of Object.values(config.hooks ?? {})) invariant(Array.isArray(groups), 'Hook 事件配置必须为数组。', 'HOOK_CONFIG_INVALID')
    const manifest = await readJson(manifestFile)
    if (manifest) invariant(manifest.config_file === file && manifest.schema_version === 1, 'Hook 安装清单无效。', 'HOOK_MANIFEST_INVALID')
    return { original, config, manifest }
  }
  if (action === 'doctor') {
    const { config, manifest } = await inspect()
    const intact = Boolean(manifest) && Object.entries(manifest.groups).every(([event, group]) =>
      (config.hooks?.[event] ?? []).filter((item) => isDeepStrictEqual(item, group)).length === 1)
    const current = intact && isDeepStrictEqual(manifest.groups, expected) && manifest.hook_version === HOOK_VERSION
      && (!global || manifest.runtime_homes?.includes(await fs.realpath(toolRoot)))
    return { scope: global ? 'global' : 'project', installed: Boolean(manifest), intact, current, hook_version: HOOK_VERSION, config_file: file,
      trust: 'unknown: 请在 Codex /hooks 或 Settings > Hooks 中审核',
      discovery: global ? '从事件 cwd 向上识别 Workspace；未接入 Harness 的目录静默跳过。无需为子仓库重复安装。' : '项目级配置；全局安装后应卸载重复的项目级 Harness 条目。' }
  }
  const assertOwned = (config, manifest) => {
    for (const [event, group] of Object.entries(manifest.groups)) {
      const groups = config.hooks?.[event] ?? []
      invariant(groups.filter((item) => isDeepStrictEqual(item, group)).length === 1,
        `${event} 的 Harness 配置已被修改或删除，拒绝覆盖。`, 'HOOK_INSTALL_CONFLICT')
    }
  }
  const assertNoUnmanagedHarness = (config) => {
    const found = Object.values(config.hooks ?? {}).some((groups) => groups.some((group) =>
      (group.hooks ?? []).some((handler) => handler.statusMessage === 'Project Dev Harness'
        || (typeof handler.command === 'string' && /dev-harness/.test(handler.command) && /\bhooks\s+dispatch\b/.test(handler.command)))))
    invariant(!found, '发现未登记的 Harness Hook，保留配置，请先核对其来源。', 'HOOK_INSTALL_CONFLICT')
  }
  const reused = async (config, manifest) => {
    assertOwned(config, manifest)
    const registered = manifest.runtime_homes?.includes(await fs.realpath(toolRoot))
    return { scope: 'global', state: 'reused', changed: false, config_file: file,
      hook_version: manifest.hook_version,
      warning: !registered
        ? '已有全局 Hook 已保留，但尚未登记当前 Runtime；请核对后从当前 Runtime 执行 hooks install --global。'
        : manifest.hook_version !== HOOK_VERSION
          ? '已有全局 Hook 已复用，版本不同；请核对后按需执行 hooks update --global，不自动升级。' : null }
  }
  invariant(['install', 'update', 'uninstall', 'ensure'].includes(action), '未知 Hook 安装动作。', 'HOOK_ACTION_INVALID')
  invariant(action !== 'ensure' || global, 'ensure 只用于全局 Hook 初始化。', 'HOOK_SCOPE_INVALID')
  if (action === 'ensure') {
    const { config, manifest } = await inspect()
    // Reusing a valid installation needs no write access and preserves native trust.
    if (manifest) return reused(config, manifest)
    assertNoUnmanagedHarness(config)
  }
  return withLock(root, `install:${target}`, async () => {
    await safeDirectory(root, metadata)
    await safeDirectory(root, directory)
    const { original, config, manifest } = await inspect()
    if (action === 'uninstall' && !manifest) return { scope: global ? 'global' : 'project', changed: false, config_file: file }
    if (manifest) assertOwned(config, manifest)
    // Another initializer may have installed while we were waiting for the lock.
    if (action === 'ensure') {
      if (manifest) return reused(config, manifest)
      assertNoUnmanagedHarness(config)
    }
    if (action !== 'uninstall' && manifest && manifest.hook_version === HOOK_VERSION && isDeepStrictEqual(manifest.groups, expected)
      && (!global || manifest.runtime_homes?.includes(await fs.realpath(toolRoot)))) {
      return { scope: global ? 'global' : 'project', changed: false, config_file: file, hook_version: HOOK_VERSION }
    }
    config.hooks ??= {}
    for (const [event, group] of Object.entries(manifest?.groups ?? {})) {
      config.hooks[event] = config.hooks[event].filter((item) => !isDeepStrictEqual(item, group))
      if (!config.hooks[event].length) delete config.hooks[event]
    }
    if (action !== 'uninstall') for (const [event, group] of Object.entries(expected)) {
      // An unmanaged copy is not silently adopted; ownership must remain explicit.
      invariant(!(config.hooks[event] ?? []).some((item) => isDeepStrictEqual(item, group)),
        '发现未登记的 Harness Hook，请核对现有配置。', 'HOOK_INSTALL_CONFLICT')
      config.hooks[event] = [...config.hooks[event] ?? [], group]
    }
    if (!Object.keys(config.hooks).length) delete config.hooks
    invariant(await readText(file) === original, '安装期间配置已变化，请重试。', 'HOOK_INSTALL_CONFLICT')
    let backup = null
    if (original !== null) {
      const backups = path.join(metadata, 'backups')
      await safeDirectory(root, backups)
      backup = path.join(backups, `${randomUUID()}.json`)
      await fs.writeFile(backup, original, { flag: 'wx', mode: 0o600 })
    }
    await atomicJson(file, config)
    try {
      if (action === 'uninstall') await fs.rm(manifestFile)
      else await atomicJson(manifestFile, { schema_version: 1, hook_version: HOOK_VERSION, config_file: file, groups: expected,
        ...(global ? { runtime_homes: [...new Set([...(manifest?.runtime_homes ?? []), await fs.realpath(toolRoot)])] } : {}) })
    } catch (error) {
      if (original === null) await fs.rm(file)
      else await fs.writeFile(file, original, { mode: 0o600 })
      throw error
    }
    return { scope: global ? 'global' : 'project', ...(action === 'ensure' ? { state: 'installed' } : {}), changed: true, config_file: file, backup, hook_version: HOOK_VERSION,
      next: action === 'uninstall' ? null : '在 Codex /hooks 或 Settings > Hooks 中审核信任，然后验证实际触发。' }
  }, { directory: path.join(metadata, 'locks') })
}


export async function ensureGlobalHooks({ toolRoot, codexHome }) {
  const file = path.join(codexHomePath(codexHome), 'hooks.json')
  try {
    return await manageHooks({ toolRoot, codexHome }, 'ensure', { global: true })
  } catch (error) {
    const conflict = error instanceof SyntaxError
      || ['HOOK_INSTALL_CONFLICT', 'HOOK_CONFIG_INVALID', 'HOOK_MANIFEST_INVALID', 'HOOK_PATH_INVALID'].includes(error.code)
    return { scope: 'global', state: conflict ? 'conflict' : 'unavailable', changed: false, config_file: file,
      code: error.code ?? (error instanceof SyntaxError ? 'HOOK_CONFIG_INVALID' : 'HOOK_SETUP_FAILED'),
      warning: conflict
        ? '全局 Hook 配置存在冲突，已保留原配置；Workspace 初始化继续。请运行 hooks doctor --global 核对并手动处理。'
        : '全局 Hook 自动接入未完成，Workspace 初始化继续；请检查目录权限或安装状态，再运行 hooks install --global。' }
  }
}
