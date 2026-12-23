import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import YAML from 'yaml'
import { HarnessError, invariant } from '../errors.js'
import { assertSafePayload } from '../events/security.js'
import { projectEvents } from '../projector/reducer.js'
import { withLock } from '../hooks/storage.js'
import { taskPaths } from './paths.js'

export async function readEvents(workspace, taskId, validators) {
  const paths = taskPaths(workspace, taskId)
  let source
  try {
    source = await fs.readFile(paths.events, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') throw new HarnessError(`任务 ${taskId} 不存在。`, 'TASK_NOT_FOUND')
    throw error
  }

  const events = []
  for (const [index, line] of source.split('\n').entries()) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      throw new HarnessError(`events.jsonl 第 ${index + 1} 行不是合法 JSON：${error.message}`, 'EVENT_LOG_INVALID')
    }
    validators.assertEvent(event)
    assertSafePayload(event.payload)
    events.push(event)
  }
  invariant(events.length > 0, `任务 ${taskId} 的事件日志为空。`, 'EVENT_LOG_EMPTY')
  return { paths, events }
}

export async function appendEvents(paths, events, validators, { exclusive = false } = {}) {
  await fs.mkdir(paths.directory, { recursive: true })
  for (const event of events) {
    validators.assertEvent(event)
    assertSafePayload(event.payload)
  }
  const content = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  await fs.writeFile(paths.events, content, { flag: exclusive ? 'wx' : 'a', mode: 0o600 })
}

export async function writeProjection(paths, state) {
  const temporary = `${paths.state}.${process.pid}.tmp`
  const content = `# 由 dev-harness 根据 events.jsonl 生成，请勿手工编辑。\n${YAML.stringify(state)}`
  await fs.writeFile(temporary, content, { mode: 0o600 })
  await fs.rename(temporary, paths.state)
}

export async function rebuildTask(workspace, taskId, validators) {
  const { paths, events } = await readEvents(workspace, taskId, validators)
  const state = projectEvents(events, taskId)
  await writeProjection(paths, state)
  return { paths, events, state }
}

export async function loadTask(workspace, taskId, validators) {
  const { paths, events } = await readEvents(workspace, taskId, validators)
  const projected = projectEvents(events, taskId)
  let stored = null
  try {
    stored = YAML.parse(await fs.readFile(paths.state, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw new HarnessError(`无法读取 task.yaml：${error.message}`, 'STATE_INVALID')
  }
  const comparableStored = stored === null ? null : { ...stored }
  if (comparableStored !== null) {
    // Derived projection fields were added after the first event format. Keep
    // legacy task.yaml files readable until the next successful write/rebuild.
    for (const field of ['task_status', 'recovery_attempts']) {
      if (!Object.prototype.hasOwnProperty.call(comparableStored, field)) comparableStored[field] = projected[field]
    }
  }
  return {
    paths,
    events,
    state: projected,
    stored,
    projectionMatches: comparableStored !== null && isDeepStrictEqual(comparableStored, projected),
  }
}

export async function mutateTask(workspace, taskId, validators, buildEvents) {
  return withLock(workspace.root, `task:${taskId}`, async () => {
    const loaded = await loadTask(workspace, taskId, validators)
    const additions = await buildEvents(loaded.state, loaded.events)
    invariant(Array.isArray(additions) && additions.length > 0, '命令没有产生任何事件。', 'NO_EVENT_CREATED')
    await appendEvents(loaded.paths, additions, validators)
    return rebuildTask(workspace, taskId, validators)
  }, { waitMs: 15_000, staleMs: 60_000 })
}

export async function ensureArtifactValue(workspace, kind, value) {
  if (kind === 'url') {
    try {
      const url = new URL(value)
      invariant(['http:', 'https:'].includes(url.protocol), '证据 URL 只支持 http/https。', 'ARTIFACT_INVALID')
    } catch (error) {
      if (error instanceof HarnessError) throw error
      throw new HarnessError(`非法证据 URL：${value}`, 'ARTIFACT_INVALID')
    }
    return value
  }

  if (kind === 'path') {
    const absolute = path.resolve(workspace.root, value)
    const relative = path.relative(workspace.root, absolute)
    invariant(!relative.startsWith('..') && !path.isAbsolute(relative), '证据路径必须位于工作空间内。', 'ARTIFACT_INVALID')
    try {
      await fs.access(absolute)
    } catch {
      throw new HarnessError(`证据路径不存在：${value}`, 'ARTIFACT_NOT_FOUND')
    }
    return relative || '.'
  }

  invariant(kind === 'text', `不支持的证据类型：${kind}`, 'ARTIFACT_INVALID')
  invariant(String(value).trim().length > 0, '文本证据不能为空。', 'ARTIFACT_INVALID')
  return String(value).trim()
}
