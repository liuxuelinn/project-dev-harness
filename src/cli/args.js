import { HarnessError } from '../errors.js'

export function parseArgs(argv) {
  const command = argv[0]
  const positional = []
  const options = {}

  for (let index = 1; index < argv.length; index += 1) {
    const token = argv[index]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }

    const key = token.slice(2)
    if (!key) throw new HarnessError('非法空选项。', 'CLI_ARGUMENT_INVALID')
    const next = argv[index + 1]
    const value = next !== undefined && !next.startsWith('--') ? next : true
    if (options[key] === undefined) {
      options[key] = value
    } else if (Array.isArray(options[key])) {
      options[key].push(value)
    } else {
      options[key] = [options[key], value]
    }
    if (value !== true) {
      index += 1
    }
  }

  return { command, positional, options }
}

export function requirePositional(positional, index, label) {
  const value = positional[index]
  if (!value) throw new HarnessError(`缺少参数：${label}`, 'CLI_ARGUMENT_REQUIRED')
  return value
}

export function requireOption(options, key) {
  const value = options[key]
  if (Array.isArray(value)) {
    throw new HarnessError(`选项不可重复：--${key}`, 'CLI_ARGUMENT_INVALID')
  }
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new HarnessError(`缺少选项：--${key}`, 'CLI_OPTION_REQUIRED')
  }
  return String(value)
}

export function optionValues(options, key) {
  const value = options[key]
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

export function optionalOption(options, key, fallback = null) {
  if (options[key] === undefined) return fallback
  return requireOption(options, key)
}

export function actorOption(options, fallback = 'cli') {
  const actor = options.actor ? String(options.actor) : fallback
  if (!/^(user|cli|(?:agent|policy):[a-z0-9][a-z0-9._-]*|[a-z][a-z0-9._-]*)$/.test(actor)) {
    throw new HarnessError(`非法 actor：${actor}`, 'CLI_ARGUMENT_INVALID')
  }
  return actor
}
