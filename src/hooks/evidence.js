import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { digest, inside } from './storage.js'
import { HarnessError, invariant } from '../errors.js'

const execute = promisify(execFile)
async function git(directory, args) {
  const { stdout } = await execute('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-C', directory, ...args], { timeout: 2000, maxBuffer: 8 * 1024 * 1024, encoding: 'buffer' })
  return stdout
}

export function repositoryPaths(workspace, state, overrides = []) {
  const taskId = state?.task_id
  let derivedDirs = []
  if (workspace?.root && taskId) {
    const wtRoot = path.join(workspace.root, '.worktrees')
    if (fsSync.existsSync(wtRoot)) {
      try {
        derivedDirs = fsSync.readdirSync(wtRoot)
          .filter((name) => name.startsWith(`${taskId}-`) && !name.endsWith('-develop'))
          .sort()
      } catch {
        derivedDirs = []
      }
    }
  }
  const result = Object.fromEntries(
    state.repositories.map((id) => {
      if (workspace?.root && taskId) {
        const wtPath = path.join(workspace.root, '.worktrees', taskId, id)
        if (fsSync.existsSync(path.join(wtPath, '.git'))) {
          return [id, wtPath]
        }
        for (const dName of derivedDirs) {
          const dPath = path.join(workspace.root, '.worktrees', dName, id)
          if (fsSync.existsSync(path.join(dPath, '.git'))) {
            return [id, dPath]
          }
        }
      }
      return [id, workspace.repositories[id]]
    }),
  )
  for (const spec of overrides) {
    const separator = spec.indexOf('=')
    const id = spec.slice(0, separator)
    invariant(separator > 0 && Object.hasOwn(result, id), '仓库覆盖应为任务仓库 id=path。', 'HOOK_REPOSITORY_INVALID')
    const directory = path.resolve(workspace.root, spec.slice(separator + 1))
    result[id] = directory
  }
  return result
}

async function repositoryRoot(workspace, id, directory) {
  invariant(Object.hasOwn(workspace.repositories, id), '仓库必须为 Workspace 配置的仓库。', 'HOOK_REPOSITORY_INVALID')
  const root = await fs.realpath(workspace.root)
  const real = await fs.realpath(directory)
  const top = (await git(real, ['rev-parse', '--show-toplevel'])).toString().trim()
  invariant(await fs.realpath(top) === real, `仓库 ${id} 必须指向 Git 根目录。`, 'HOOK_REPOSITORY_INVALID')
  if (inside(root, real)) return real

  // An external override must be an explicit real path, never an escaping alias.
  invariant(!inside(workspace.root, directory) && path.resolve(directory) === real,
    `仓库 ${id} 外部 worktree 必须使用真实路径，不能通过符号链接逃逸。`, 'HOOK_REPOSITORY_INVALID')
  const source = await fs.realpath(workspace.repositories[id])
  invariant(inside(root, source), '配置的源仓库必须位于工作空间内。', 'HOOK_REPOSITORY_INVALID')
  const sourceTop = (await git(source, ['rev-parse', '--show-toplevel'])).toString().trim()
  invariant(await fs.realpath(sourceTop) === source, '配置的源目录必须为 Git 根目录。', 'HOOK_REPOSITORY_INVALID')
  const commonDir = async (cwd) => fs.realpath(path.resolve(cwd,
    (await git(cwd, ['rev-parse', '--git-common-dir'])).toString().trim()))
  const common = await commonDir(source)
  invariant(await commonDir(real) === common, '外部 worktree 与配置仓库的 Git common-dir 不一致。', 'HOOK_REPOSITORY_INVALID')

  // Git 2.33 has no `worktree list --porcelain -z`. Validate its actual
  // worktrees/<id> registration and reverse pointer without parsing quoted paths.
  const adminRoot = await fs.realpath(path.join(common, 'worktrees'))
  const admin = await fs.realpath(path.resolve(real,
    (await git(real, ['rev-parse', '--git-dir'])).toString().trim()))
  invariant(path.dirname(admin) === adminRoot, '外部目录不是已登记的 linked worktree。', 'HOOK_REPOSITORY_INVALID')
  const dotGit = path.join(real, '.git')
  const reversePointer = path.join(admin, 'gitdir')
  invariant((await fs.lstat(dotGit)).isFile() && (await fs.lstat(reversePointer)).isFile(),
    'Worktree 登记指针必须为普通文件。', 'HOOK_REPOSITORY_INVALID')
  const reverse = (await fs.readFile(reversePointer, 'utf8')).trim()
  invariant(path.isAbsolute(reverse) && path.resolve(reverse) === dotGit,
    'Worktree gitdir 反向指针不匹配。', 'HOOK_REPOSITORY_INVALID')
  return real
}

export async function validateRepositoryPaths(workspace, repositories) {
  for (const [id, directory] of Object.entries(repositories)) {
    try {
      await repositoryRoot(workspace, id, directory)
    } catch (error) {
      if (error instanceof HarnessError) throw error
      throw new HarnessError(`仓库 ${id} 不是可读取的 Git 根目录：${directory}`, 'HOOK_REPOSITORY_INVALID')
    }
  }
}

export async function fingerprints(workspace, repositories, { excludeHarnessState = false } = {}) {
  const entries = Object.entries(repositories)
  async function read([id, directory]) {
    try {
      const real = await repositoryRoot(workspace, id, directory)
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
      return [id, { directory, complete: true, sha256: digest(JSON.stringify({ head, branch, staged: digest(staged), unstaged: digest(unstaged), untracked })) }]
    } catch {
      return [id, { directory, complete: false }]
    }
  }
  // Limit Git subprocesses while keeping the original repository order.
  const results = []
  for (let i = 0; i < entries.length; i += 3) {
    results.push(...await Promise.all(entries.slice(i, i + 3).map(read)))
  }
  return Object.fromEntries(results)
}

export function changedRepositories(before, current) {
  return Object.keys(before).filter((id) => !before[id].complete || !current[id]?.complete || before[id].sha256 !== current[id].sha256)
}
