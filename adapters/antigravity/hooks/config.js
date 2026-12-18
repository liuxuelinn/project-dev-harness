import fs from 'node:fs/promises'
import path from 'node:path'

export const ANTIGRAVITY_HOOK_VERSION = 1
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`

export function antigravityHookCommand(toolRoot, workspaceRoot = null) {
  return `${quote(process.execPath)} ${quote(path.join(toolRoot, 'bin', 'dev-harness.mjs'))} hooks dispatch --adapter antigravity${workspaceRoot ? ` --workspace ${quote(workspaceRoot)}` : ''}`
}

export function antigravityHookConfig(toolRoot, workspaceRoot = null) {
  const command = antigravityHookCommand(toolRoot, workspaceRoot)
  const handler = { type: 'command', command, timeout: 10 }
  return {
    'project-dev-harness': {
      SessionStart: [handler],
      PreInvocation: [handler],
      PreToolUse: [
        {
          matcher: 'write_file|edit_file|run_command',
          hooks: [handler],
        },
      ],
      PostToolUse: [
        {
          matcher: 'run_command',
          hooks: [handler],
        },
      ],
      Stop: [handler],
    },
  }
}

export function normalizeAntigravityInput(raw) {
  const cwd = typeof raw.cwd === 'string' && raw.cwd
    ? raw.cwd
    : (Array.isArray(raw.workspacePaths) && typeof raw.workspacePaths[0] === 'string' ? raw.workspacePaths[0] : undefined)
  const toolCall = raw.toolCall && typeof raw.toolCall === 'object' ? raw.toolCall : null
  return {
    ...raw,
    hook_event_name: raw.hookEventName ?? raw.hook_event_name,
    session_id: raw.conversationId ?? raw.session_id,
    cwd,
    tool_name: toolCall?.name ?? raw.tool_name,
    tool_input: toolCall?.args ?? raw.tool_input ?? {},
    last_user_input: typeof raw.lastUserInput === 'string' ? raw.lastUserInput : raw.prompt,
    invocation_num: typeof raw.invocationNum === 'number' ? raw.invocationNum : undefined,
    initial_num_steps: typeof raw.initialNumSteps === 'number' ? raw.initialNumSteps : undefined,
    execution_num: typeof raw.executionNum === 'number' ? raw.executionNum : undefined,
    termination_reason: typeof raw.terminationReason === 'string' ? raw.terminationReason : undefined,
    fully_idle: typeof raw.fullyIdle === 'boolean' ? raw.fullyIdle : true,
    continuation_active: Boolean(raw.continuationActive),
    transcript_path: typeof raw.transcriptPath === 'string' ? raw.transcriptPath : undefined,
  }
}

export function antigravityInject(text) {
  if (!text) return {}
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  }
}

export function antigravityPreToolResult(denial) {
  if (denial) return { decision: 'deny', reason: denial }
  return { decision: 'allow' }
}

export function antigravityStopResult(decision, warnings = '') {
  if (decision?.decision === 'block' && decision.reason) {
    const reason = [warnings, decision.reason].filter(Boolean).join('\n\n')
    return { decision: 'continue', reason }
  }
  return {}
}

function extractTextFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return ''
  const role = entry.role ?? entry.author ?? entry.type ?? ''
  const isAssistant = typeof role === 'string' && /assistant|model|planner/i.test(role)
  if (typeof entry.text === 'string' && isAssistant) return entry.text
  if (typeof entry.content === 'string' && isAssistant) return entry.content
  if (typeof entry.response === 'string') return entry.response
  if (entry.plannerResponse && typeof entry.plannerResponse.response === 'string') return entry.plannerResponse.response
  if (entry.plannerResponse && typeof entry.plannerResponse.modifiedResponse === 'string') return entry.plannerResponse.modifiedResponse
  if (Array.isArray(entry.content) && isAssistant) {
    return entry.content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).filter(Boolean).join('\n')
  }
  if (entry.message && typeof entry.message === 'object') return extractTextFromEntry(entry.message)
  return ''
}

export async function extractLastAssistantText(transcriptPath) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return ''
  try {
    const handle = await fs.open(transcriptPath, 'r')
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size === 0) return ''
      const maxBytes = 64 * 1024
      const length = Math.min(stat.size, maxBytes)
      const offset = stat.size - length
      const buffer = Buffer.alloc(length)
      await handle.read(buffer, 0, length, offset)
      const lines = buffer.toString('utf8').split('\n').reverse()
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const text = extractTextFromEntry(parsed)
          if (text) return text.slice(-4000)
        } catch {
          // Ignore partial leading line or non-JSON lines.
        }
      }
      return ''
    } finally {
      await handle.close()
    }
  } catch {
    return ''
  }
}
