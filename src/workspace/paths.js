import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HarnessError, invariant } from '../errors.js'

export const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

export function assertTaskId(taskId) {
  invariant(/^[A-Za-z0-9._-]+$/.test(taskId ?? ''), `非法任务编号：${taskId ?? ''}`, 'INVALID_TASK_ID')
  return taskId
}

export async function findWorkspaceRoot(startDirectory, explicitRoot) {
  if (explicitRoot) {
    const root = path.resolve(explicitRoot)
    await assertWorkspaceMarker(root)
    return root
  }

  let current = path.resolve(startDirectory)
  while (true) {
    try {
      await fs.access(path.join(current, '.harness', 'workspace.yaml'))
      return current
    } catch {
      const parent = path.dirname(current)
      if (parent === current) break
      current = parent
    }
  }

  throw new HarnessError('未找到 .harness/workspace.yaml；请使用 --workspace 指定工作空间。', 'WORKSPACE_NOT_FOUND')
}

async function assertWorkspaceMarker(root) {
  try {
    await fs.access(path.join(root, '.harness', 'workspace.yaml'))
  } catch {
    throw new HarnessError(`${root} 不是已接入的 Harness 工作空间。`, 'WORKSPACE_NOT_FOUND')
  }
}

export function resolveInside(root, candidate, label) {
  const resolved = path.resolve(root, candidate)
  const relative = path.relative(root, resolved)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new HarnessError(`${label} 必须位于工作空间内：${candidate}`, 'PATH_OUTSIDE_WORKSPACE')
  }
  return resolved
}

export function taskPaths(workspace, taskId) {
  assertTaskId(taskId)
  const directory = path.join(workspace.taskStore, taskId)
  return {
    directory,
    events: path.join(directory, 'events.jsonl'),
    state: path.join(directory, 'task.yaml'),
  }
}

export function safeDocumentDirectoryName(taskId, name) {
  const clean = String(name)
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\u0000-\u001F]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  invariant(clean.length > 0, '任务名称无法生成安全的文档目录。', 'INVALID_TASK_NAME')
  return `${taskId}-${clean}`
}
