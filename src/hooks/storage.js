import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { HarnessError, invariant } from '../errors.js'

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

// Only session writers queue. Installation locks still fail immediately.
export function withSessionLock(root, key, work) {
  return withLock(root, key, work, { waitMs: 3000 })
}

const MAX_LIVE_LOCK_AGE_MS = 15 * 60 * 1000

async function isStaleLock(lock, staleMs) {
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(lock, 'utf8').catch(() => ''),
      fs.stat(lock),
    ])
    const ageMs = Date.now() - stat.mtimeMs
    const pid = Number.parseInt(String(raw || '').trim(), 10)
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0)
        return ageMs > Math.max(staleMs * 10, MAX_LIVE_LOCK_AGE_MS)
      } catch (err) {
        if (err && err.code === 'ESRCH') return true
      }
    }
    if (staleMs > 0 && ageMs > staleMs) return true
  } catch (err) {
    if (err && err.code === 'ENOENT') return false
  }
  return false
}

async function acquire(lock, waitMs, staleMs = 60_000) {
  const deadline = performance.now() + waitMs
  let delay = 15
  for (;;) {
    try {
      const handle = await fs.open(lock, 'wx', 0o600)
      await handle.writeFile(`${process.pid}\n`).catch(() => {})
      return handle
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (await isStaleLock(lock, staleMs)) {
        await fs.rm(lock, { force: true }).catch(() => {})
        continue
      }
      if (!waitMs) throw error
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw new HarnessError('同一会话仍在处理其他操作，等待会话锁超时。', 'HOOK_SESSION_BUSY')
      // Spread simultaneous tool completions across retries.
      await sleep(Math.min(remaining, delay * (1 + Math.random())))
      delay = Math.min(delay * 2, 80)
    }
  }
}

export async function withLock(root, key, work, options = {}) {
  const directory = options.directory ?? path.join(root, '.harness', 'hooks', 'locks')
  await safeDirectory(root, directory)
  const lock = path.join(directory, `${digest(key)}.lock`)
  const handle = await acquire(lock, options.waitMs ?? 0, options.staleMs ?? 60_000)
  try {
    return await work()
  } finally {
    try { await handle.close() } finally { await fs.rm(lock, { force: true }) }
  }
}
