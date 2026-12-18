import { invariant } from '../errors.js'

const WRITE_LOOP_EXECUTED_RE = /\bwrite_loop\s*[:=]\s*executed\b/i
const WRITE_LOOP_NA_RE = /\bwrite_loop\s*[:=]\s*not_applicable\b/i
const ANTI_POLLUTION_EXCUSE_RE = /(避免污染|防止污染|不污染|不留脏数据|避免脏数据|未执行真实写库)/i
const WRITE_LOOP_EVIDENCE_RE = /(新建|创建|建单|提交|保存|编辑|修改|改单|删除|作废|启停|切换|上传|分享|外链|状态流转|造数|写入|持久化|落库|单号|\bid\s*[:=#]?\s*\d+|\b(?:create|created|update|updated|submit|submitted|save|saved|delete|deleted|void|voided|toggle|toggled)\b)/i

export function isTestEnvironmentWriteLoopGateEnabled(config) {
  const description = config?.evidenceCatalog?.checks?.test_environment?.description
  return typeof description === 'string'
    && WRITE_LOOP_EXECUTED_RE.test(description)
    && WRITE_LOOP_NA_RE.test(description)
}

export function verifyTestEnvironmentGate({
  config,
  stage,
  name,
  result,
  options = {},
}) {
  if (name !== 'test_environment' || result !== 'passed') return null
  if (!isTestEnvironmentWriteLoopGateEnabled(config)) return null

  const summary = options.summary ? String(options.summary) : ''
  const isExecuted = WRITE_LOOP_EXECUTED_RE.test(summary)
  const isNotApplicable = WRITE_LOOP_NA_RE.test(summary)

  invariant(
    isExecuted || isNotApplicable,
    `${stage}.test_environment 通过时必须在 --summary 中显式声明 write_loop=executed（并附真实写库对象/单号/ID持久化证据）；本地与测试服默认允许直接建单、改单与造数，严禁以“避免污染测试数据”降级为只读验证。仅当本次需求确属纯展示/纯样式/纯只读查询无写接口变动时，才可标注 write_loop=not_applicable。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )

  if (isNotApplicable && !isExecuted) {
    invariant(
      !ANTI_POLLUTION_EXCUSE_RE.test(summary),
      `${stage}.test_environment 禁止以“避免污染测试数据”为由将写库闭环标为 write_loop=not_applicable；本地与测试服已默认放行真实建单、改单与状态流转，请执行完整写库闭环后以 write_loop=executed 登记。`,
      'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
    )
    return { mode: 'not_applicable' }
  }

  invariant(
    WRITE_LOOP_EVIDENCE_RE.test(summary),
    `${stage}.test_environment 声明 write_loop=executed 时必须在 --summary 中附带具体写库动作与持久化证据（如新建/提交/修改/启停/作废及对应单号或 ID），禁止仅填占位标记。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )

  return { mode: 'executed' }
}
