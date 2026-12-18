import fs from 'node:fs/promises'
import path from 'node:path'
import { inside } from './storage.js'

async function protectedFile(workspace, cwd, candidate) {
  if (typeof candidate !== 'string') return false
  const lexical = path.resolve(cwd, candidate)
  const resolved = await fs.realpath(lexical).catch(() => lexical)
  const store = await fs.realpath(workspace.taskStore).catch(() => workspace.taskStore)
  return [lexical, resolved].some((file) => inside(store, file) && ['task.yaml', 'events.jsonl'].includes(path.basename(file)))
}

export async function guardStateFiles(workspace, input) {
  const args = input.tool_input ?? {}
  const tool = input.tool_name ?? ''
  const cwd = args.workdir ?? input.cwd ?? workspace.root
  const editing = /(?:write|edit|patch|delete|remove|move|rename)/i.test(tool)
  if (editing) {
    for (const field of ['file_path', 'path', 'Path', 'target', 'TargetFile', 'filePath', 'targetFile', 'destination', 'source']) {
      if (await protectedFile(workspace, cwd, args[field])) return '禁止直接编辑 Harness task.yaml/events.jsonl；请使用 dev-harness CLI 登记事实或恢复投影。'
    }
  }
  const command = typeof args === 'string' ? args : args.CommandLine ?? args.command ?? args.cmd ?? args.input ?? ''
  if (typeof command !== 'string') return null
  if (/patch/i.test(tool) || command.includes('*** Begin Patch')) {
    for (const match of command.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
      if (await protectedFile(workspace, cwd, match[1] ?? match[2])) return '禁止用 patch 直接修改 Harness 状态文件；请使用 dev-harness CLI。'
    }
  }
  // Best-effort detection of explicit shell writes. This is not a shell sandbox.
  if (['Bash', 'exec_command', 'run_command'].includes(tool)) {
    const tokens = command.match(/"(?:\\.|[^"\\])*"|'[^']*'|>>?|[^\s<>;|]+/g) ?? []
    const clean = (token) => token?.replace(/^(['"])(.*)\1$/, '$2')
    for (let i = 0; i < tokens.length; i += 1) {
      if (['>', '>>'].includes(tokens[i]) && await protectedFile(workspace, cwd, clean(tokens[i + 1]))) return '禁止重定向写入 Harness 状态文件；请使用 dev-harness CLI。'
    }
    const mutation = /(?:^|[;|&]\s*|\n)(?:\s*)(?:rm|mv|tee|touch|truncate)\s|(?:^|[;|&]\s*|\n)\s*sed\s+[^\n]*-[^\s]*i/m.test(command)
    const scriptingWrite = /\b(?:writeFile|appendFile|write_text|write_bytes|unlink|rmtree)\b|\bopen\([^\n]*['"][wax]['"]/m.test(command)
    const copy = /^\s*(?:cp|install)\s/.test(command)
    const candidates = copy ? [clean(tokens.at(-1))] : tokens.map(clean)
    if (mutation || scriptingWrite || copy) {
      for (const token of candidates) {
        const names = [token, ...(token?.match(/[^\s'"(),]+(?:task\.yaml|events\.jsonl)/g) ?? [])]
        for (const name of names) if (await protectedFile(workspace, cwd, name)) return '检测到对 Harness 状态文件的直接写入；请改用 dev-harness CLI。'
      }
    }
    const isSgPrCreate = /(?:^|[;|&]\s*|\n|\s)sg\s+pr\s+create(?:\s|$)/m.test(command)
    if (isSgPrCreate) {
      const isHelp = /(?:^|\s)(?:--help|-h)(?:\s|$)/.test(command)
      const hasWip = /(?:^|\s)--wip(?:\s|$)/.test(command)
      const allowReady = /\bSG_PR_ALLOW_READY=1\b/.test(command)
      if (!isHelp && !hasWip && !allowReady) {
        return '禁止执行不带 --wip 的 sg pr create：请先读取 create-pr/SKILL.md，通过 scripts/pr-content.mjs 生成标题与正文，并传 --wip 创建开发中 MR（仅当用户明确要求可合并/ready 时可前置 SG_PR_ALLOW_READY=1 放行）。'
      }
    }
  }
  return null
}
