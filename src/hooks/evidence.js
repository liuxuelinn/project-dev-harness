import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { digest, inside } from './storage.js'
import { HarnessError, invariant } from '../errors.js'

const execute = promisify(execFile)
async function git(directory, args) {
  const { stdout } = await execute('git', ['-C', directory, ...args], { timeout: 2000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' })
  return stdout
}

export function repositoryPaths(workspace, state, overrides = []) {
  const result = Object.fromEntries(state.repositories.map((id) => [id, workspace.repositories[id]]))
  for (const spec of overrides) {
    const separator = spec.indexOf('=')
    const id = spec.slice(0, separator)
    invariant(separator > 0 && Object.hasOwn(result, id), '仓库覆盖应为任务仓库 id=path。', 'HOOK_REPOSITORY_INVALID')
    const directory = path.resolve(workspace.root, spec.slice(separator + 1))
    invariant(inside(workspace.root, directory), '仓库覆盖必须位于当前工作空间。', 'HOOK_REPOSITORY_INVALID')
    result[id] = directory
  }
  return result
}

export async function validateRepositoryPaths(workspace, repositories) {
  const root = await fs.realpath(workspace.root)
  for (const [id, directory] of Object.entries(repositories)) {
    try {
      const real = await fs.realpath(directory)
      invariant(inside(root, real), `仓库 ${id} 符号链接超出工作空间。`, 'HOOK_REPOSITORY_INVALID')
      const top = (await git(real, ['rev-parse', '--show-toplevel'])).toString().trim()
      invariant(await fs.realpath(top) === real, `仓库 ${id} 必须指向 Git 根目录。`, 'HOOK_REPOSITORY_INVALID')
    } catch (error) {
      if (error instanceof HarnessError) throw error
      throw new HarnessError(`仓库 ${id} 不是可读取的 Git 根目录：${directory}`, 'HOOK_REPOSITORY_INVALID')
    }
  }
}

export async function fingerprints(workspace, repositories, { excludeHarnessState = false } = {}) {
  const results = {}
  for (const [id, directory] of Object.entries(repositories)) {
    try {
      const real = await fs.realpath(directory)
      invariant(inside(await fs.realpath(workspace.root), real), '仓库符号链接超出工作空间。', 'HOOK_REPOSITORY_INVALID')
      const root = (await git(real, ['rev-parse', '--show-toplevel'])).toString().trim()
      invariant(await fs.realpath(root) === real, '配置目录不是仓库根目录。', 'HOOK_REPOSITORY_INVALID')
      const head = (await git(real, ['rev-parse', 'HEAD'])).toString().trim()
      const branch = (await git(real, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => Buffer.from('DETACHED'))).toString().trim()
      const paths = excludeHarnessState ? ['--', '.', ':(exclude).harness', ':(exclude).codex'] : []
      const staged = await git(real, ['diff', '--cached', '--binary', '--no-ext-diff', '--no-textconv', ...paths])
      const unstaged = await git(real, ['diff', '--binary', '--no-ext-diff', '--no-textconv', ...paths])
      const names = (await git(real, ['ls-files', '--others', '--exclude-standard', '-z'])).toString().split('\0').filter((name) => name && (!excludeHarnessState || !/^(?:\.harness|\.codex)(?:\/|$)/.test(name))).sort()
      invariant(names.length <= 200, '未跟踪文件过多，无法完整建立摘要。', 'HOOK_SNAPSHOT_LIMIT')
      let bytes = 0
      const untracked = []
      for (const name of names) {
        const file = path.join(real, name)
        const stat = await fs.lstat(file)
        bytes += stat.size
        invariant(bytes <= 8 * 1024 * 1024 && (stat.isFile() || stat.isSymbolicLink()), '未跟踪文件过大或类型不支持。', 'HOOK_SNAPSHOT_LIMIT')
        untracked.push([name, digest(stat.isSymbolicLink() ? await fs.readlink(file) : await fs.readFile(file))])
      }
      results[id] = { directory, complete: true, sha256: digest(JSON.stringify({ head, branch, staged: digest(staged), unstaged: digest(unstaged), untracked })) }
    } catch {
      results[id] = { directory, complete: false }
    }
  }
  return results
}

export function changedRepositories(before, current) {
  return Object.keys(before).filter((id) => !before[id].complete || !current[id]?.complete || before[id].sha256 !== current[id].sha256)
}
