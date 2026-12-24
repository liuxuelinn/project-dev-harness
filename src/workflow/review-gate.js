import crypto from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { HarnessError, invariant } from '../errors.js'
import { countTaskWorktrees, detectPlanSchemaChangeLine } from './auto-gate.js'

const execFileAsync = promisify(execFile)

const DEFAULT_REVIEW_ENGINE_REL = path.join(
  '.agents',
  'skills',
  'iterative-code-review',
  'scripts',
  'multi_model_review',
  'cli.py',
)

async function fileExists(filePath) {
  try {
    await fs.access(filePath)
    return true
  } catch {
    return false
  }
}

export async function resolveReviewEngineCli(env = process.env) {
  const override = env.HARNESS_REVIEW_ENGINE_CLI
  if (override !== undefined) {
    const trimmed = String(override).trim()
    if (!trimmed || ['disabled', 'off', '0', 'false'].includes(trimmed.toLowerCase())) {
      return null
    }
    invariant(await fileExists(trimmed), `指定的审查引擎 CLI 不存在：${trimmed}`, 'REVIEW_ENGINE_NOT_FOUND')
    return trimmed
  }
  const defaultPath = path.join(os.homedir(), DEFAULT_REVIEW_ENGINE_REL)
  return (await fileExists(defaultPath)) ? defaultPath : null
}

export function extractReviewRunId(options = {}) {
  const explicit = options['review-run-id']
  if (explicit !== undefined && explicit !== true && String(explicit).trim() !== '') {
    return String(explicit).trim()
  }
  const summary = options.summary ? String(options.summary) : ''
  const match = summary.match(/(?:^|[\s,;，；(（])(?:review_)?run_id\s*[=:]\s*([A-Za-z0-9_.-]+)/i)
  return match ? match[1].trim() : null
}

async function runReviewEngineCli(cliPath, subArgs, env = process.env) {
  const configDir = env.HARNESS_REVIEW_CONFIG_DIR
    ? String(env.HARNESS_REVIEW_CONFIG_DIR).trim()
    : ''
  const args = [cliPath]
  if (configDir) args.push('--config-dir', configDir)
  args.push(...subArgs)

  try {
    const { stdout, stderr } = await execFileAsync('python3', args, {
      env,
      maxBuffer: 2 * 1024 * 1024,
      timeout: 30_000,
    })
    return { code: 0, stdout, stderr, json: parseJsonSafe(stdout) }
  } catch (error) {
    const stdout = error.stdout ?? ''
    const stderr = error.stderr ?? ''
    const parsed = parseJsonSafe(stdout)
    if (parsed) {
      return { code: error.code ?? 1, stdout, stderr, json: parsed }
    }
    throw new HarnessError(
      `多模型审查引擎执行失败（${subArgs[0]}）：${(stderr || error.message || '').trim()}`,
      'REVIEW_ENGINE_EXECUTION_FAILED',
    )
  }
}

function parseJsonSafe(text) {
  const trimmed = String(text ?? '').trim()
  if (!trimmed) return null
  try {
    return JSON.parse(trimmed)
  } catch {
    return null
  }
}

export async function verifyReviewCleanGate({
  workspace = null,
  state = null,
  taskId,
  stage,
  result,
  options = {},
  env = process.env,
}) {
  if (result !== 'passed') return null
  const cliPath = await resolveReviewEngineCli(env)
  if (!cliPath) return null

  const runId = extractReviewRunId(options)
  const degradeReason = options['degrade-reason'] && options['degrade-reason'] !== true
    ? String(options['degrade-reason']).trim()
    : ''
  const allowFallback = options['allow-review-fallback'] === true
  const userAuthorizedDegrade = options['user-authorized-degrade'] === true

  if (runId) {
    const args = ['verify-round', '--run-id', runId, '--task-id', taskId, '--require-clean']
    if (allowFallback || userAuthorizedDegrade) args.push('--allow-fallback')
    if (degradeReason) args.push('--degrade-reason', degradeReason)
    if (userAuthorizedDegrade) args.push('--user-authorized-degrade')

    const execRes = await runReviewEngineCli(cliPath, args, env)
    const gate = execRes.json
    invariant(gate && typeof gate === 'object', `verify-round 返回了无法解析的输出（run_id=${runId}）。`, 'REVIEW_ENGINE_EXECUTION_FAILED')

    if (execRes.code !== 0 || gate.ok !== true) {
      const missing = Array.isArray(gate.missing) && gate.missing.length > 0
        ? `缺失项：${gate.missing.join(', ')}`
        : ''
      const errDetail = gate.error ? `原因：${gate.error}` : ''
      const details = [errDetail, missing].filter(Boolean).join('；')
      throw new HarnessError(
        `${stage}.review_clean 双轨审查门禁未通过（run_id=${runId}${details ? `，${details}` : ''}）。请确保外部多模型审查与主模型干净子智能体均已登记并通过 verify-round。`,
        'REVIEW_DUAL_TRACK_REQUIRED',
      )
    }

    verifyReviewedRepoHeadFresh({ workspace, state, taskId, stage, checkName: 'review_clean', gate })

    return {
      mode: gate.degraded ? 'degraded' : 'dual_track',
      run_id: runId,
      external_ok_models: Array.isArray(gate.external_ok_models) ? gate.external_ok_models : [],
      primary_review_recorded: Boolean(gate.primary_review_recorded),
      degraded: Boolean(gate.degraded),
      degraded_reason: gate.degraded_reason || null,
      branch: gate.branch || null,
      branch_sha: gate.branch_sha || null,
    }
  }

  const doctorRes = await runReviewEngineCli(cliPath, ['doctor'], env)
  const doctor = doctorRes.json
  invariant(doctor && typeof doctor === 'object', '多模型审查引擎 doctor 返回了无法解析的输出。', 'REVIEW_ENGINE_EXECUTION_FAILED')
  const availableCount = Number(doctor.available_models_count ?? 0)

  if (availableCount > 0) {
    if (userAuthorizedDegrade && degradeReason) {
      return {
        mode: 'user_authorized_degraded',
        run_id: null,
        external_ok_models: [],
        primary_review_recorded: false,
        degraded: true,
        degraded_reason: degradeReason,
        available_external_models: availableCount,
      }
    }
    throw new HarnessError(
      `检测到 ${availableCount} 个可用外部审查模型，禁止静默降级或仅用内部子智能体通过 ${stage}.review_clean。请执行外部多模型 + 主模型双轨审查，并在 record-check 时传入 --review-run-id <run_id>（或在用户明确授权时同时传入 --user-authorized-degrade --degrade-reason "<原因>"）。`,
      'REVIEW_DUAL_TRACK_REQUIRED',
    )
  }

  invariant(
    degradeReason.length > 0,
    `当前无可用外部审查模型，降级通过 ${stage}.review_clean 必须显式传入 --degrade-reason "<原因>"，禁止静默降级。`,
    'REVIEW_DEGRADE_REASON_REQUIRED',
  )
  return {
    mode: 'no_external_models_degraded',
    run_id: null,
    external_ok_models: [],
    primary_review_recorded: false,
    degraded: true,
    degraded_reason: degradeReason,
    available_external_models: 0,
  }
}

const NOT_APPLICABLE_RE = /\bapplicability\s*=\s*not_applicable\b/i
const SINGLE_TRACK_PLAN_OK_RE = /\bapplicability\s*=\s*single_track_ok\b/i

export function isPlanReviewDualTrackGateEnabled(config) {
  if (config?.preset?.id !== 'senguo') return false
  const m = String(config?.preset?.version || '').trim().match(/^(\d+)\.(\d+)/)
  if (!m) return false
  const major = Number(m[1])
  const minor = Number(m[2])
  return major > 4 || (major === 4 && minor >= 3)
}

async function readBoundSolutionPlan(workspace, state) {
  if (!workspace?.root || !Array.isArray(state?.artifacts)) return null
  const match = [...state.artifacts]
    .reverse()
    .find((item) => item.type === 'solution_plan' && item.invalidated !== true && item.kind === 'path' && item.value)
  if (!match) return null
  const fullPath = path.isAbsolute(match.value)
    ? match.value
    : path.resolve(workspace.root, match.value)
  try {
    const content = await fs.readFile(fullPath, 'utf8')
    const sha16 = crypto.createHash('sha256').update(content.trim(), 'utf8').digest('hex').slice(0, 16)
    const rawSha16 = crypto.createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16)
    return { path: fullPath, content, sha16, rawSha16 }
  } catch {
    return null
  }
}

export async function verifyPlanReviewGate({
  config = null,
  workspace = null,
  state = null,
  taskId,
  stage,
  result,
  options = {},
  env = process.env,
}) {
  if (result !== 'passed') return null
  const runId = extractReviewRunId(options)
  if (!runId && !isPlanReviewDualTrackGateEnabled(config)) return null

  const cliPath = await resolveReviewEngineCli(env)
  if (!cliPath) return null

  const summary = options.summary ? String(options.summary) : ''
  const boundPlan = await readBoundSolutionPlan(workspace, state)
  const degradeReason = options['degrade-reason'] && options['degrade-reason'] !== true
    ? String(options['degrade-reason']).trim()
    : ''
  const allowFallback = options['allow-review-fallback'] === true
  const userAuthorizedDegrade = options['user-authorized-degrade'] === true

  if (runId) {
    const args = ['verify-round', '--run-id', runId, '--task-id', taskId, '--require-clean']
    if (allowFallback || userAuthorizedDegrade) args.push('--allow-fallback')
    if (degradeReason) args.push('--degrade-reason', degradeReason)
    if (userAuthorizedDegrade) args.push('--user-authorized-degrade')

    const execRes = await runReviewEngineCli(cliPath, args, env)
    const gate = execRes.json
    invariant(gate && typeof gate === 'object', `verify-round 返回了无法解析的输出（run_id=${runId}）。`, 'REVIEW_ENGINE_EXECUTION_FAILED')

    if (execRes.code !== 0 || gate.ok !== true || gate.task_type !== 'plan_review') {
      const typeMismatch = gate.task_type && gate.task_type !== 'plan_review'
        ? `task_type 应为 plan_review，实际为 ${gate.task_type}`
        : ''
      const missing = Array.isArray(gate.missing) && gate.missing.length > 0
        ? `缺失项：${gate.missing.join(', ')}`
        : ''
      const errDetail = gate.error ? `原因：${gate.error}` : ''
      const details = [typeMismatch, errDetail, missing].filter(Boolean).join('；')
      throw new HarnessError(
        `${stage}.plan_review 开发前方案双轨评审门禁未通过（run_id=${runId}${details ? `，${details}` : ''}）。请执行 cli.py plan-review（run_id 以 prv_ 开头）并派发全新无历史只读子代理完成 record-primary-review 与 verify-round（严禁主会话自己审自己）。`,
        'PLAN_REVIEW_DUAL_TRACK_REQUIRED',
      )
    }

    const recordedPlanSha = typeof gate.base_sha === 'string' ? gate.base_sha.trim().toLowerCase() : ''
    if (/^[0-9a-f]{16}$/.test(recordedPlanSha) && boundPlan) {
      if (recordedPlanSha !== boundPlan.rawSha16 && recordedPlanSha !== boundPlan.sha16) {
        throw new HarnessError(
          `${stage}.plan_review 绑定的评审记录（run_id=${runId}）针对旧版方案文档（sha=${recordedPlanSha}），当前 ${path.basename(boundPlan.path)} 已变更（sha=${boundPlan.rawSha16}）。请对最新版方案重新执行评审后再登记。`,
          'PLAN_REVIEW_STALE_PLAN_SHA',
        )
      }
    }

    return {
      mode: gate.degraded ? 'degraded' : 'dual_track',
      run_id: runId,
      task_type: gate.task_type,
      plan_sha256: recordedPlanSha || boundPlan?.rawSha16 || null,
      external_ok_models: Array.isArray(gate.external_ok_models) ? gate.external_ok_models : [],
      primary_review_recorded: Boolean(gate.primary_review_recorded),
      degraded: Boolean(gate.degraded),
      degraded_reason: gate.degraded_reason || null,
    }
  }

  if (SINGLE_TRACK_PLAN_OK_RE.test(summary)) {
    const worktreeRepos = countTaskWorktrees(workspace, state)
    if (worktreeRepos >= 2) {
      throw new HarnessError(
        `检测到任务已创建 ${worktreeRepos} 个仓库工作树，属跨仓方案，禁止用 applicability=single_track_ok 跳过 ${stage}.plan_review 多模型双轨评审。请执行 cli.py plan-review + 干净只读子代理并传入 --review-run-id <prv_...>。`,
        'PLAN_REVIEW_DUAL_TRACK_REQUIRED',
      )
    }
    const schemaHit = boundPlan ? detectPlanSchemaChangeLine(boundPlan.content) : null
    if (schemaHit) {
      throw new HarnessError(
        `检测到方案文档包含数据库表结构/索引变更（${schemaHit.line.trim().slice(0, 80)}），命中高风险强制双轨评审条件，禁止用 applicability=single_track_ok 跳过 ${stage}.plan_review 多模型双轨评审。`,
        'PLAN_REVIEW_DUAL_TRACK_REQUIRED',
      )
    }
    return {
      mode: 'single_track_exempt',
      applicability: 'single_track_ok',
      worktree_repos: worktreeRepos,
      run_id: null,
    }
  }

  const doctorRes = await runReviewEngineCli(cliPath, ['doctor'], env)
  const doctor = doctorRes.json
  invariant(doctor && typeof doctor === 'object', '多模型审查引擎 doctor 返回了无法解析的输出。', 'REVIEW_ENGINE_EXECUTION_FAILED')
  const availableCount = Number(doctor.available_models_count ?? 0)

  if (availableCount === 0) {
    invariant(
      degradeReason.length > 0,
      `当前无可用外部审查模型，降级通过 ${stage}.plan_review 必须显式传入 --degrade-reason "<原因>"。`,
      'REVIEW_DEGRADE_REASON_REQUIRED',
    )
    return {
      mode: 'no_external_models_degraded',
      run_id: null,
      degraded: true,
      degraded_reason: degradeReason,
      available_external_models: 0,
    }
  }

  if (userAuthorizedDegrade && degradeReason) {
    return {
      mode: 'user_authorized_degraded',
      run_id: null,
      degraded: true,
      degraded_reason: degradeReason,
      available_external_models: availableCount,
    }
  }

  throw new HarnessError(
    `${stage}.plan_review 门禁要求传入双轨方案评审 --review-run-id <prv_...>（外部多模型 plan-review + 全新无历史只读子代理 + verify-round）；若确属单仓、0 Schema 变更且路线唯一的低风险需求，请在 --summary 中显式标注 applicability=single_track_ok。`,
    'PLAN_REVIEW_DUAL_TRACK_REQUIRED',
  )
}

function resolveGitBaseRef(root) {
  const symRes = spawnSync('git', ['--no-optional-locks', '-C', root, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], {
    encoding: 'utf8',
    timeout: 3000,
  })
  if (symRes.status === 0 && String(symRes.stdout || '').trim()) {
    return String(symRes.stdout).trim().replace(/^refs\/remotes\//, '')
  }
  for (const cand of ['origin/master', 'origin/main', 'master', 'main']) {
    const revRes = spawnSync('git', ['--no-optional-locks', '-C', root, 'rev-parse', '--verify', '-q', cand], {
      encoding: 'utf8',
      timeout: 3000,
    })
    if (revRes.status === 0) return cand
  }
  return null
}

function collectCandidateTaskRepoMap(workspace, state, fallbackTaskId = '') {
  const byName = new Map()
  const taskId = state?.task_id || fallbackTaskId
  if (workspace?.root && taskId) {
    const wtContainer = path.join(workspace.root, '.worktrees')
    if (fsSync.existsSync(wtContainer)) {
      try {
        for (const wtName of fsSync.readdirSync(wtContainer).sort()) {
          const isMatch = wtName === taskId || (wtName.startsWith(`${taskId}-`) && !wtName.endsWith('-develop'))
          if (!isMatch) continue
          const wtBase = path.join(wtContainer, wtName)
          if (!fsSync.statSync(wtBase).isDirectory()) continue
          for (const entry of fsSync.readdirSync(wtBase).sort()) {
            const full = path.join(wtBase, entry)
            if (fsSync.existsSync(path.join(full, '.git')) && !byName.has(entry)) {
              byName.set(entry, full)
            }
          }
        }
      } catch {
        // ignore unreadable worktree dir
      }
    }
  }
  const reposObj = workspace?.repositories && typeof workspace.repositories === 'object'
    ? workspace.repositories
    : {}
  const taskRepoKeys = Array.isArray(state?.repositories) && state.repositories.length > 0
    ? state.repositories
    : Object.keys(reposObj)
  for (const key of taskRepoKeys) {
    if (byName.has(key)) continue
    const rpath = reposObj[key]
    if (typeof rpath === 'string' && rpath.trim()) {
      byName.set(key, path.resolve(rpath))
    }
  }
  return byName
}

function verifyReviewedRepoHeadFresh({ workspace, state, taskId, stage, checkName, gate }) {
  const branchSha = typeof gate?.branch_sha === 'string' ? gate.branch_sha.trim() : ''
  if (!/^[0-9a-f]{40}$/i.test(branchSha)) return
  const rawRepos = String(gate?.repo || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  if (rawRepos.length === 0) return

  const byName = collectCandidateTaskRepoMap(workspace, state, taskId)
  const firstSpec = rawRepos[0]
  let targetDir = null
  if (path.isAbsolute(firstSpec) && fsSync.existsSync(path.join(firstSpec, '.git'))) {
    targetDir = firstSpec
  } else {
    const base = path.basename(firstSpec)
    const mapped = byName.get(base)
    if (mapped && fsSync.existsSync(path.join(mapped, '.git'))) {
      targetDir = mapped
    }
  }
  if (!targetDir) return

  const headRes = spawnSync('git', ['--no-optional-locks', '-C', targetDir, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 3000,
  })
  const curHead = headRes.status === 0 ? String(headRes.stdout || '').trim() : ''
  if (curHead && curHead.toLowerCase() !== branchSha.toLowerCase()) {
    throw new HarnessError(
      `${stage}.${checkName} 绑定的审查记录（run_id=${gate.run_id}）针对旧提交 ${branchSha.slice(0, 10)}，但当前工作树 ${path.basename(targetDir)} HEAD 已变为 ${curHead.slice(0, 10)}。请对最新代码重新执行审查后再登记。`,
      'REVIEW_STALE_BRANCH_SHA',
    )
  }
  const statusRes = spawnSync('git', ['--no-optional-locks', '-C', targetDir, 'status', '--porcelain'], {
    encoding: 'utf8',
    timeout: 3000,
  })
  if (statusRes.status === 0 && String(statusRes.stdout || '').trim().length > 0) {
    throw new HarnessError(
      `${stage}.${checkName} 目标工作树 ${path.basename(targetDir)} 存在未提交改动，请先提交并完成最新快照审查后再登记。`,
      'REVIEW_DIRTY_WORKTREE',
    )
  }
}

function countModifiedTaskRepos(workspace, state) {
  const byName = collectCandidateTaskRepoMap(workspace, state, state?.task_id || '')
  const repoRoots = new Set(byName.values())
  const modified = []
  for (const root of repoRoots) {
    if (!fsSync.existsSync(path.join(root, '.git'))) continue
    const statusRes = spawnSync('git', ['--no-optional-locks', '-C', root, 'status', '--porcelain'], {
      encoding: 'utf8',
      timeout: 5000,
    })
    if (statusRes.status === 0 && String(statusRes.stdout || '').trim().length > 0) {
      modified.push(path.basename(root))
      continue
    }
    const baseRef = resolveGitBaseRef(root)
    if (baseRef) {
      const diffRes = spawnSync('git', ['--no-optional-locks', '-C', root, 'diff', '--name-only', `${baseRef}...HEAD`], {
        encoding: 'utf8',
        timeout: 5000,
      })
      if (diffRes.status === 0 && String(diffRes.stdout || '').trim().length > 0) {
        modified.push(path.basename(root))
      }
    }
  }
  return Array.from(new Set(modified))
}

export async function verifyJointReviewGate({
  workspace,
  state,
  taskId,
  stage,
  result,
  options = {},
  env = process.env,
}) {
  if (result !== 'passed') return null

  const summary = options.summary ? String(options.summary) : ''
  const runId = extractReviewRunId(options)
  if (!runId && NOT_APPLICABLE_RE.test(summary)) {
    const modifiedRepos = countModifiedTaskRepos(workspace, state)
    if (modifiedRepos.length >= 2) {
      throw new HarnessError(
        `检测到 ${modifiedRepos.length} 个仓库存在代码改动（${modifiedRepos.join(', ')}），命中跨仓 Tier 1/2 联审条件，禁止用 applicability=not_applicable 跳过 ${stage}.joint_review。请执行 iterative-code-review joint-review 并传入 --review-run-id <jrv_...>。`,
        'JOINT_REVIEW_REQUIRED',
      )
    }
    return {
      mode: 'tier0_exempt',
      applicability: 'not_applicable',
      modified_repos: modifiedRepos,
      run_id: null,
    }
  }

  const cliPath = await resolveReviewEngineCli(env)
  if (!cliPath) return null

  const degradeReason = options['degrade-reason'] && options['degrade-reason'] !== true
    ? String(options['degrade-reason']).trim()
    : ''
  const allowFallback = options['allow-review-fallback'] === true
  const userAuthorizedDegrade = options['user-authorized-degrade'] === true

  if (runId) {
    const args = ['verify-round', '--run-id', runId, '--task-id', taskId, '--require-clean']
    if (allowFallback || userAuthorizedDegrade) args.push('--allow-fallback')
    if (degradeReason) args.push('--degrade-reason', degradeReason)
    if (userAuthorizedDegrade) args.push('--user-authorized-degrade')

    const execRes = await runReviewEngineCli(cliPath, args, env)
    const gate = execRes.json
    invariant(gate && typeof gate === 'object', `verify-round 返回了无法解析的输出（run_id=${runId}）。`, 'REVIEW_ENGINE_EXECUTION_FAILED')

    if (execRes.code !== 0 || gate.ok !== true || gate.task_type !== 'joint_review') {
      const typeMismatch = gate.task_type && gate.task_type !== 'joint_review'
        ? `task_type 应为 joint_review，实际为 ${gate.task_type}`
        : ''
      const missing = Array.isArray(gate.missing) && gate.missing.length > 0
        ? `缺失项：${gate.missing.join(', ')}`
        : ''
      const errDetail = gate.error ? `原因：${gate.error}` : ''
      const details = [typeMismatch, errDetail, missing].filter(Boolean).join('；')
      throw new HarnessError(
        `${stage}.joint_review 跨端全链路联审门禁未通过（run_id=${runId}${details ? `，${details}` : ''}）。请执行 iterative-code-review joint-review（run_id 以 jrv_ 开头）并完成主模型独立复审与 verify-round。`,
        'JOINT_REVIEW_DUAL_TRACK_REQUIRED',
      )
    }

    verifyReviewedRepoHeadFresh({ workspace, state, taskId, stage, checkName: 'joint_review', gate })

    return {
      mode: gate.degraded ? 'degraded' : 'dual_track',
      run_id: runId,
      task_type: gate.task_type,
      external_ok_models: Array.isArray(gate.external_ok_models) ? gate.external_ok_models : [],
      reasoning_model_used: Boolean(gate.reasoning_model_used),
      warnings: Array.isArray(gate.warnings) ? gate.warnings : [],
      primary_review_recorded: Boolean(gate.primary_review_recorded),
      degraded: Boolean(gate.degraded),
      degraded_reason: gate.degraded_reason || null,
    }
  }

  const doctorRes = await runReviewEngineCli(cliPath, ['doctor'], env)
  const doctor = doctorRes.json
  invariant(doctor && typeof doctor === 'object', '多模型审查引擎 doctor 返回了无法解析的输出。', 'REVIEW_ENGINE_EXECUTION_FAILED')
  const availableCount = Number(doctor.available_models_count ?? 0)

  if (availableCount === 0) {
    invariant(
      degradeReason.length > 0,
      `当前无可用外部审查模型，降级通过 ${stage}.joint_review 必须显式传入 --degrade-reason "<原因>"。`,
      'REVIEW_DEGRADE_REASON_REQUIRED',
    )
    return {
      mode: 'no_external_models_degraded',
      run_id: null,
      degraded: true,
      degraded_reason: degradeReason,
      available_external_models: 0,
    }
  }

  if (userAuthorizedDegrade && degradeReason) {
    return {
      mode: 'user_authorized_degraded',
      run_id: null,
      degraded: true,
      degraded_reason: degradeReason,
      available_external_models: availableCount,
    }
  }

  throw new HarnessError(
    `${stage}.joint_review 门禁要求传入跨端联审 --review-run-id <jrv_...>（若确属 Tier 0 单仓纯文案/样式/局部小改且不涉公共接口/权限/口径，请在 --summary 中标注 applicability=not_applicable）。`,
    'JOINT_REVIEW_REQUIRED',
  )
}

const DEFAULT_CHECK_REPORT_REL = path.join('.agents', 'skills', 'product-report', 'scripts', 'check_report.py')

export async function verifyProductReportGate({
  workspace,
  state,
  stage,
  result,
  evidence = null,
  env = process.env,
}) {
  if (result !== 'passed' || !workspace?.root) return null
  const override = env.HARNESS_CHECK_REPORT_CLI
  if (override && ['disabled', 'off', '0', 'false'].includes(String(override).trim().toLowerCase())) {
    return null
  }
  const scriptPath = override ? String(override).trim() : path.join(os.homedir(), DEFAULT_CHECK_REPORT_REL)
  if (!(await fileExists(scriptPath))) return null

  let docDir = null
  if (state?.document_dir) {
    docDir = path.resolve(workspace.root, state.document_dir)
  } else if (evidence) {
    const absEv = path.resolve(workspace.root, evidence)
    docDir = absEv.endsWith('.json') || absEv.endsWith('.md') ? path.dirname(absEv) : absEv
  }
  if (!docDir || !fsSync.existsSync(path.join(docDir, 'report-coverage.json'))) {
    return null
  }

  const pyBin = env.HARNESS_REVIEW_PYTHON || 'python3'
  const res = spawnSync(pyBin, [scriptPath, '--task-dir', docDir, '--phase', 'final'], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  const parsed = parseJsonSafe(res.stdout)
  if (res.status !== 0 || !parsed || parsed.ready !== true) {
    const errs = Array.isArray(parsed?.errors) && parsed.errors.length > 0
      ? parsed.errors.join('；')
      : String(res.stderr || res.stdout || 'check_report.py 校验未通过').trim()
    throw new HarnessError(
      `${stage}.product_report_check 程序级校验未通过：${errs}`,
      'PRODUCT_REPORT_CHECK_FAILED',
    )
  }
  return {
    ready: true,
    changes: Number(parsed.changes ?? 0),
    scenarios: Number(parsed.scenarios ?? 0),
  }
}
