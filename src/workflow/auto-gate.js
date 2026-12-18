import fs from 'node:fs/promises'
import path from 'node:path'
import { invariant } from '../errors.js'
import { approvalContentArtifacts } from './artifact-files.js'

function latestCheck(state, stageId, checkName) {
  return [...(state.checks ?? [])].reverse().find((c) => c.stage === stageId && c.name === checkName) ?? null
}

const DDL_PATTERN = /\b(CREATE\s+TABLE|ALTER\s+TABLE|DROP\s+TABLE|ADD\s+COLUMN|DROP\s+COLUMN|MODIFY\s+COLUMN|CHANGE\s+COLUMN|ADD\s+(?:UNIQUE\s+)?INDEX)\b/i
const OPEN_QUESTION_LINE_PATTERNS = [
  /^\s*-\s*\[\s\]\s*\S+/,
  /\bTBD\b/i,
  /待确认(?:项|事项|问题)?\s*[:：]\s*(?!无\b|0\b|暂无|不需要|None\b)\S+/i,
]

function parseStrictNonNegativeInt(raw, flagName) {
  invariant(
    raw !== undefined && raw !== null && raw !== '' && raw !== true && raw !== false,
    `使用 --actor policy:auto_gate 时必须显式传入 --${flagName} <非负整数>。`,
    'AUTO_GATE_PARAM_REQUIRED',
  )
  const text = String(raw).trim()
  invariant(/^\d+$/.test(text), `--${flagName} 必须是非负整数，当前值：${text}`, 'AUTO_GATE_PARAM_INVALID')
  return Number.parseInt(text, 10)
}

function parseHighRiskDomains(raw) {
  invariant(
    raw !== undefined && raw !== null && raw !== '' && raw !== true && raw !== false,
    '使用 --actor policy:auto_gate 时必须显式传入 --high-risk-domains none（或逗号分隔的高危域列表）。',
    'AUTO_GATE_PARAM_REQUIRED',
  )
  const items = String(raw)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (items.length === 1 && ['none', '无', '0'].includes(items[0].toLowerCase())) {
    return []
  }
  return items
}

async function resolveBoundPlanFiles(config, workspace, state, approvalName) {
  const types = approvalContentArtifacts(config, approvalName)
  if (types.length === 0) return []
  const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(approvalName))
  const files = []
  for (const type of types) {
    const match = [...state.artifacts]
      .reverse()
      .find((item) => (!owner || item.stage === owner.id) && item.type === type && item.invalidated !== true && item.kind === 'path')
    if (match?.value) {
      const fullPath = path.isAbsolute(match.value)
        ? match.value
        : path.resolve(workspace.root, match.value)
      files.push({ type, path: fullPath })
    }
  }
  return files
}

export async function assertCanAutoApprove(config, workspace, state, name, options) {
  const approval = config.evidenceCatalog.approvals[name]
  const autoGate = approval?.auto_gate
  invariant(
    autoGate?.enabled === true && autoGate.actor === 'policy:auto_gate',
    `审批项 ${name} 未开启条件自动放行（auto_gate），必须使用 --actor ${approval?.actor ?? 'user'} 由人工明确确认。`,
    'AUTO_GATE_NOT_ENABLED',
  )

  const schemaChanges = parseStrictNonNegativeInt(options['schema-changes'], 'schema-changes')
  const repos = parseStrictNonNegativeInt(options.repos, 'repos')
  const openQuestions = parseStrictNonNegativeInt(options['open-questions'], 'open-questions')
  const highRiskDomains = parseHighRiskDomains(options['high-risk-domains'])

  if (autoGate.require_zero_schema_changes !== false) {
    invariant(
      schemaChanges === 0,
      `存在数据库 Schema 变更（schema_changes=${schemaChanges}），必须转人工确认（--actor user）。`,
      'AUTO_GATE_SCHEMA_CHANGE_FORBIDDEN',
    )
  }

  const maxRepos = autoGate.max_repos ?? 2
  invariant(
    repos >= 1 && repos <= maxRepos,
    `改动范围超出自动放行阈值（repos=${repos}，允许 1..${maxRepos}），必须转人工确认（--actor user）。`,
    'AUTO_GATE_SCOPE_TOO_WIDE',
  )

  if (autoGate.require_zero_open_questions !== false) {
    invariant(
      openQuestions === 0,
      `方案仍有未收敛的待确认项（open_questions=${openQuestions}），必须转人工确认（--actor user）。`,
      'AUTO_GATE_OPEN_QUESTIONS_REMAINING',
    )
  }

  if (autoGate.forbid_high_risk_domains !== false) {
    invariant(
      highRiskDomains.length === 0,
      `涉及高危业务域（${highRiskDomains.join(', ')}），必须转人工确认（--actor user）。`,
      'AUTO_GATE_HIGH_RISK_DOMAIN',
    )
  }

  const owner = config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
  for (const checkName of autoGate.require_passed_checks ?? []) {
    const check = owner ? latestCheck(state, owner.id, checkName) : null
    invariant(
      check?.result === 'passed',
      `自动放行要求前置检查 ${owner?.id ?? ''}.${checkName} 已通过，当前未满足。`,
      'AUTO_GATE_CHECK_REQUIRED',
    )
  }

  // Cross-check bound markdown documents to prevent accidental bypass when doc contains DDL or open items
  const boundFiles = await resolveBoundPlanFiles(config, workspace, state, name)
  for (const file of boundFiles) {
    const content = await fs.readFile(file.path, 'utf8')
    if (autoGate.require_zero_schema_changes !== false && DDL_PATTERN.test(content)) {
      invariant(
        false,
        `产物 ${path.basename(file.path)} 中检测到 SQL DDL 语句，与 --schema-changes 0 冲突，必须转人工确认（--actor user）。`,
        'AUTO_GATE_DOC_HAS_DDL',
      )
    }
    if (autoGate.require_zero_open_questions !== false) {
      const offendingLine = content.split(/\r?\n/).find((line) => OPEN_QUESTION_LINE_PATTERNS.some((re) => re.test(line)))
      invariant(
        !offendingLine,
        `产物 ${path.basename(file.path)} 中检测到未关闭的待确认项（${offendingLine?.trim().slice(0, 80)}），必须转人工确认（--actor user）。`,
        'AUTO_GATE_DOC_HAS_OPEN_QUESTIONS',
      )
    }
  }

  return {
    policy: 'conditional_auto_gate',
    schema_changes: schemaChanges,
    repos,
    max_repos: maxRepos,
    open_questions: openQuestions,
    high_risk_domains: highRiskDomains,
    verified_checks: autoGate.require_passed_checks ?? [],
  }
}
