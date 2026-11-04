import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { invariant } from '../errors.js'

export const digest = (value) => createHash('sha256').update(value).digest('hex')
export const inside = (root, target) => {
  const relative = path.relative(root, target)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

export async function safeDirectory(root, directory) {
  invariant(inside(root, directory), 'Hook 路径超出工作空间。', 'HOOK_PATH_INVALID')
  let current = root
  for (const part of path.relative(root, directory).split(path.sep).filter(Boolean)) {
    current = path.join(current, part)
    await fs.mkdir(current).catch((error) => { if (error.code !== 'EEXIST') throw error })
    const stat = await fs.lstat(current)
    invariant(stat.isDirectory() && !stat.isSymbolicLink(), `Hook 目录不能是符号链接：${current}`, 'HOOK_PATH_INVALID')
  }
}

export async function readText(file) {
  try {
    invariant(!(await fs.lstat(file)).isSymbolicLink(), `Hook 文件不能是符号链接：${file}`, 'HOOK_PATH_INVALID')
    return await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export async function readJson(file) {
  const text = await readText(file)
  return text === null ? null : JSON.parse(text)
}

export async function atomicJson(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
    await fs.rename(temporary, file)
  } finally {
    await fs.rm(temporary, { force: true })
  }
}

export async function withLock(root, key, work, options = {}) {
  const directory = options.directory ?? path.join(root, '.harness', 'hooks', 'locks')
  await safeDirectory(root, directory)
  const lock = path.join(directory, `${digest(key)}.lock`)
  let handle
  try {
    handle = await fs.open(lock, 'wx', 0o600)
    return await work()
  } finally {
    if (handle) { await handle.close(); await fs.rm(lock, { force: true }) }
  }
}
