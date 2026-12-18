import { invariant } from '../errors.js'

const WRITE_LOOP_EXECUTED_RE = /\bwrite_loop\s*[:=]\s*executed\b/i
const WRITE_LOOP_NA_RE = /\bwrite_loop\s*[:=]\s*not_applicable\b/i
const ANTI_POLLUTION_EXCUSE_RE = /(避免污染|防止污染|不污染|不留脏数据|避免脏数据|防止产生脏数据|避免影响测试店铺数据|未执行真实写库|跳过写库|跳过写操作|未实际写入)/i
const UNEXECUTED_NEGATION_RE = /(未新建|未创建|未建单|未提交|未保存|未修改|未写入|未落库|未造数|未实际写|仅查看.{0,8}(?:表单|弹窗|页面|按钮)|仅打开)/i
const WRITE_ACTION_RE = /(新建|创建|建单|提交|保存|编辑|修改|改单|删除|作废|启停|切换|上传|分享|外链|状态流转|造数|写入|持久化|落库|(?<![A-Za-z])(?:create|created|update|updated|submit|submitted|save|saved|delete|deleted|void|voided|toggle|toggled)(?![A-Za-z]))/i
const WRITE_RESULT_OR_ID_RE = /(持久化|落库|回读|状态流转|列表可见|详情一致|数据库核对|db\s*核对|单号|(?:^|[^A-Za-z]|[a-z](?=Id))id\s*[:=#：]?\s*[A-Za-z0-9_-]*\d+[A-Za-z0-9_-]*|\bno\s*[:=#：]?\s*[A-Za-z0-9_-]*\d+[A-Za-z0-9_-]*)/i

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

  invariant(
    options.summary !== true && !Array.isArray(options.summary),
    `${stage}.test_environment 的 --summary 参数必须为单个非空字符串，不能悬空或重复传参。`,
    'CLI_OPTION_INVALID',
  )

  const summary = options.summary ? String(options.summary) : ''
  const isExecuted = WRITE_LOOP_EXECUTED_RE.test(summary)
  const isNotApplicable = WRITE_LOOP_NA_RE.test(summary)

  invariant(
    isExecuted || isNotApplicable,
    `${stage}.test_environment 通过时必须在 --summary 中显式声明 write_loop=executed（并附真实写库对象/单号/ID持久化证据）；本地与测试服默认允许直接建单、改单与造数，严禁以“避免污染测试数据”降级为只读验证。仅当本次需求确属纯展示/纯样式/纯只读查询无写接口变动时，才可标注 write_loop=not_applicable。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )

  invariant(
    !(isExecuted && isNotApplicable),
    `${stage}.test_environment 的 --summary 不能同时声明 write_loop=executed 与 write_loop=not_applicable。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_CONFLICT',
  )

  invariant(
    !ANTI_POLLUTION_EXCUSE_RE.test(summary),
    `${stage}.test_environment 禁止以“避免污染测试数据/跳过写库”为由逃避写库闭环；本地与测试服已默认放行真实建单、改单与状态流转，请执行完整写库闭环后以 write_loop=executed 登记。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )

  if (isNotApplicable) {
    return { mode: 'not_applicable' }
  }

  invariant(
    !UNEXECUTED_NEGATION_RE.test(summary),
    `${stage}.test_environment 声明 write_loop=executed 时不得包含“未提交/未保存/仅查看表单”等未执行写库表述，请完成真实写库与持久化核对后再登记。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )

  invariant(
    WRITE_RESULT_OR_ID_RE.test(summary) || (WRITE_ACTION_RE.test(summary) && /\d+/.test(summary)),
    `${stage}.test_environment 声明 write_loop=executed 时必须在 --summary 中附带具体写库对象/单号/ID 或持久化核对证据（如 order_id=108、持久化核对通过、回读一致），禁止仅填占位标记或孤立动词。`,
    'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )

  return { mode: 'executed' }
}
