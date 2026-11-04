import path from 'node:path'

export const HOOK_VERSION = 3
const quote = (text) => `'${String(text).replaceAll("'", "'\\''")}'`

export function codexHookGroups(toolRoot, workspaceRoot = null) {
  const command = `${quote(process.execPath)} ${quote(path.join(toolRoot, 'bin', 'dev-harness.mjs'))} hooks dispatch --adapter codex${workspaceRoot ? ` --workspace ${quote(workspaceRoot)}` : ''}`
  return Object.fromEntries(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'Interrupt'].map((event) => [event, {
    hooks: [{ type: 'command', command, timeout: event === 'Interrupt' ? 2 : 10, statusMessage: 'Project Dev Harness' }],
  }]))
}

export function codexContext(event, text) {
  if (!text) return {}
  if (event === 'Stop') return { systemMessage: text }
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } }
}

export function codexDeny(reason) {
  return { hookSpecificOutput: {
    hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason,
  } }
}
