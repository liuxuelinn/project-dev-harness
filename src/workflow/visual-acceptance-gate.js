import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { HarnessError, invariant } from '../errors.js'

const execFileAsync = promisify(execFile)
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i
const UI_SOURCE_FILE_RE = /\.(vue|tsx|jsx|dart|wxml)$/i
const UI_TEST_FILE_RE = /(?:^|\/)(?:__tests__|tests?)\/|\.(?:test|spec)\.[a-z0-9]+$/i
const DESIGN_STANDARD_EVIDENCE_RE = /(?:design[-_ ]standard|projects\/[a-z0-9_.-]+\.md|UI\s*复用|标杆页)/i
const NOT_APPLICABLE_RE = /\bapplicability\s*=\s*not_applicable\b/i
const VISUAL_BLIND_REVIEW_RE = /\bvisual_blind_review\s*[:：=]\s*passed\b/i
const BENCHMARK_VALUE_RE = /(?:benchmark|标杆(?:页|页面|对照))\s*[:：=]\s*([^\s,，;；]+)/i
const BENCHMARK_INVALID_VALUE_RE = /^(?:none|null|na|n\/a|nil|无|没有|跳过|待补|-+|tbd)$/i
const STRIP_TOKEN_WRAPPER_RE = /^[`"'《<【(（\s]+|[`"'》>】)）。.!?！？\s]+$/g
const BLIND_ISSUES_VALUE_RE = /\bblind_review_issues\s*[:：=]\s*([^\s,，;；]+)/i
const BLIND_ISSUES_VALID_VALUE_RE = /^(?:0(?:_(?:issues?|fixed|resolved))?|[1-9]\d*_(?:fixed|resolved))$/i
const BLIND_ISSUES_CN_RE = /(?:(?:已)?(?:清零|修复)\s*\d+\s*[项个]|0\s*P0\s*[/／,，、\s]+\s*0\s*P1|无\s*P0\s*[/／,，、\s]+(?:0\s*)?P1|P0\s*[/／,，、\s]*P1\s*(?:已)?清零)/i
const BLIND_ISSUES_UNFIXED_RE = /(?:\b(?:[1-9]\d*[_ ]?(?:open|unfixed|unresolved|pending)|(?:open|unfixed|unresolved|pending)[_ ]?(?:issues?|p0|p1))\b|[1-9]\d*\s*[项个]?\s*(?:未修|待修)|(?:仍有|存在|遗留)\s*(?:未修|待修))/i
const FULL_UI_PROFILES = new Set(['full-ui', 'full-stack'])
const BLIND_REVIEW_UI_VIEW_THRESHOLD = 3
const BACKEND_NAME_RE = /(?:^|[-_])backend$/i
const FRONTEND_NAME_RE = /(?:^|[-_])(frontend|mobile|web|wxapp|tablet|micro-front|h5|ui)(?:$|[-_])/i

async function fileExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function git(directory, args) {
  const { stdout } = await execFileAsync(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=false', '-C', directory, ...args],
    { timeout: 2000, maxBuffer: 2 * 1024 * 1024, encoding: 'utf8' },
  )
  return stdout
}

async function isFrontendRepository(id, directory) {
  if (BACKEND_NAME_RE.test(id)) return false
  if (FRONTEND_NAME_RE.test(id)) return true
  if (await fileExists(path.join(directory, 'package.json'))) return true
  if (await fileExists(path.join(directory, 'pubspec.yaml'))) return true
  if (await fileExists(path.join(directory, 'project.config.json'))) return true
  return false
}

async function hasGitChanges(directory) {
  try {
    await git(directory, ['rev-parse', '--is-inside-work-tree'])
  } catch {
    return false
  }
  try {
    const porcelain = await git(directory, ['status', '--porcelain', '--', '.', ':(exclude).harness', ':(exclude).codex'])
    if (porcelain.trim().length > 0) return true
  } catch {
    // Ignore status errors and try branch diff fallback
  }
  for (const baseRef of ['origin/master', 'master', 'origin/main', 'main']) {
    try {
      await git(directory, ['rev-parse', '--verify', '--quiet', baseRef])
      const diffNames = await git(directory, ['diff', '--name-only', `${baseRef}...HEAD`])
      if (diffNames.trim().length > 0) return true
      return false
    } catch {
      // Try next candidate base ref
    }
  }
  return false
}

function resolveTaskRepoDirectories(workspace, state, repoId) {
  const dirs = []
  const taskId = state?.task_id
  if (workspace?.root && taskId) {
    const wtRoot = path.join(workspace.root, '.worktrees')
    if (fsSync.existsSync(wtRoot)) {
      try {
        for (const name of fsSync.readdirSync(wtRoot)) {
          if (name !== taskId && !name.startsWith(`${taskId}-`)) continue
          if (name.toLowerCase().endsWith('-develop')) continue
          const cand = path.join(wtRoot, name, repoId)
          if (fsSync.existsSync(path.join(cand, '.git'))) dirs.push(cand)
        }
      } catch {}
    }
  }
  if (dirs.length === 0 && workspace.repositories?.[repoId]) {
    dirs.push(workspace.repositories[repoId])
  }
  return dirs
}

async function detectModifiedFrontendRepos(workspace, state) {
  const repoIds = Array.isArray(state?.repositories) && state.repositories.length > 0
    ? state.repositories
    : Object.keys(workspace.repositories ?? {})
  const modified = []
  for (const id of repoIds) {
    const dirs = resolveTaskRepoDirectories(workspace, state, id)
    for (const directory of dirs) {
      if (!(await isFrontendRepository(id, directory))) continue
      if (await hasGitChanges(directory)) {
        modified.push(id)
        break
      }
    }
  }
  return modified
}

function unquoteGitPath(raw) {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, '$1')
  }
  return s
}

async function listChangedFiles(directory) {
  const files = new Set()
  try {
    await git(directory, ['rev-parse', '--is-inside-work-tree'])
  } catch {
    return []
  }

  let usedMergeBase = false
  for (const baseRef of ['origin/master', 'master', 'origin/main', 'main']) {
    try {
      await git(directory, ['rev-parse', '--verify', '--quiet', baseRef])
      const mergeBase = (await git(directory, ['merge-base', baseRef, 'HEAD'])).trim()
      if (mergeBase) {
        const diffNames = await git(directory, ['diff', '--name-only', '--diff-filter=ACMR', mergeBase, '--', '.', ':(exclude).harness', ':(exclude).codex'])
        for (const line of diffNames.split(/\r?\n/)) {
          const file = unquoteGitPath(line)
          if (file) files.add(file)
        }
        usedMergeBase = true
      }
      break
    } catch {}
  }

  try {
    const porcelain = await git(directory, ['status', '--porcelain', '-uall', '--', '.', ':(exclude).harness', ':(exclude).codex'])
    for (const line of porcelain.split(/\r?\n/)) {
      if (!line) continue
      const statusCode = line.slice(0, 2)
      if (usedMergeBase && statusCode !== '??') continue
      if (statusCode.includes('D')) continue
      const rawPath = line.slice(3).trim().split(' -> ').pop() || ''
      const file = unquoteGitPath(rawPath)
      if (file) files.add(file)
    }
  } catch {}
  return [...files]
}

async function detectModifiedUiSourceFiles(workspace, state) {
  if (!workspace?.root) return []
  const repoIds = Array.isArray(state?.repositories) && state.repositories.length > 0
    ? state.repositories
    : Object.keys(workspace.repositories ?? {})
  const hits = []
  for (const id of repoIds) {
    const dirs = resolveTaskRepoDirectories(workspace, state, id)
    const repoUiFiles = new Set()
    for (const directory of dirs) {
      if (!(await isFrontendRepository(id, directory))) continue
      for (const f of await listChangedFiles(directory)) {
        if (UI_SOURCE_FILE_RE.test(f) && !UI_TEST_FILE_RE.test(f)) repoUiFiles.add(f)
      }
    }
    if (repoUiFiles.size > 0) {
      hits.push({ repo: id, files: [...repoUiFiles] })
    }
  }
  return hits
}

export function isVisualAcceptanceGateEnabled(config) {
  const description = config?.evidenceCatalog?.checks?.visual_acceptance?.description
  return typeof description === 'string'
    && /--evidence/i.test(description)
    && NOT_APPLICABLE_RE.test(description)
}

export async function verifyVisualAcceptanceGate({
  config,
  workspace,
  state,
  stage,
  name,
  result,
  evidence,
  options = {},
}) {
  if (name !== 'visual_acceptance' || result !== 'passed') return null
  if (!isVisualAcceptanceGateEnabled(config)) return null

  const summary = options.summary ? String(options.summary) : ''
  if (NOT_APPLICABLE_RE.test(summary)) {
    const modifiedFrontendRepos = await detectModifiedFrontendRepos(workspace, state)
    invariant(
      modifiedFrontendRepos.length === 0,
      `检测到前端仓库（${modifiedFrontendRepos.join(', ')}）存在代码改动，禁止使用 applicability=not_applicable 跳过 ${stage}.visual_acceptance；请启动页面并在真实浏览器完成验收后传入 --evidence <截图路径>。`,
      'VISUAL_ACCEPTANCE_EVIDENCE_REQUIRED',
    )
    return { mode: 'not_applicable', modified_frontend_repos: [] }
  }

  invariant(
    Boolean(evidence),
    `${stage}.visual_acceptance 通过时必须传入 --evidence <真实截图路径>（非前端纯后端任务请在 --summary 中明确标注 applicability=not_applicable）。`,
    'VISUAL_ACCEPTANCE_EVIDENCE_REQUIRED',
  )
  invariant(
    IMAGE_EXT_RE.test(evidence),
    `${stage}.visual_acceptance 的 --evidence 必须是图片截图文件（.png/.jpg/.jpeg/.webp/.gif）：${evidence}`,
    'VISUAL_ACCEPTANCE_EVIDENCE_INVALID',
  )

  const absolute = path.resolve(workspace.root, evidence)
  let stat
  try {
    stat = await fs.stat(absolute)
  } catch {
    throw new HarnessError(
      `${stage}.visual_acceptance 的截图文件不存在或不可读取：${evidence}`,
      'VISUAL_ACCEPTANCE_EVIDENCE_INVALID',
    )
  }
  invariant(
    stat.isFile() && stat.size > 0,
    `${stage}.visual_acceptance 的截图文件必须是非空普通文件：${evidence}`,
    'VISUAL_ACCEPTANCE_EVIDENCE_INVALID',
  )

  const uiViewHits = await detectModifiedUiSourceFiles(workspace, state)
  const uiViewCount = uiViewHits.reduce((sum, item) => sum + item.files.length, 0)
  const isFullUiProfile = FULL_UI_PROFILES.has(state?.profile)
  const requiresBlindReview = isFullUiProfile || uiViewCount >= BLIND_REVIEW_UI_VIEW_THRESHOLD

  if (requiresBlindReview) {
    const missing = []
    if (!VISUAL_BLIND_REVIEW_RE.test(summary)) missing.push('visual_blind_review=passed')
    const benchmarkMatch = BENCHMARK_VALUE_RE.exec(summary)
    const benchmarkVal = benchmarkMatch ? benchmarkMatch[1].replace(STRIP_TOKEN_WRAPPER_RE, '') : ''
    if (!benchmarkVal || BENCHMARK_INVALID_VALUE_RE.test(benchmarkVal)) {
      missing.push('benchmark=<同产品标杆页>')
    }
    const summaryWithoutBenchmark = benchmarkMatch ? summary.replace(benchmarkMatch[0], '') : summary
    const issuesMatch = BLIND_ISSUES_VALUE_RE.exec(summaryWithoutBenchmark)
    const issuesVal = issuesMatch ? issuesMatch[1].replace(STRIP_TOKEN_WRAPPER_RE, '') : ''
    const hasValidIssues = !BLIND_ISSUES_UNFIXED_RE.test(summaryWithoutBenchmark) && (
      (issuesVal && BLIND_ISSUES_VALID_VALUE_RE.test(issuesVal))
      || BLIND_ISSUES_CN_RE.test(summaryWithoutBenchmark)
    )
    if (!hasValidIssues) {
      missing.push('blind_review_issues=<已清零/修复数，如 2_fixed 或 0_issues>')
    }
    if (missing.length > 0) {
      const triggerReason = isFullUiProfile
        ? `profile=${state.profile}`
        : `前端改动 ${uiViewCount} 个 UI 视图/组件文件（≥${BLIND_REVIEW_UI_VIEW_THRESHOLD}）`
      throw new HarnessError(
        `触发重型 UI 视觉门禁（${triggerReason}），${stage}.visual_acceptance 的 --summary 缺少有效独立视觉盲审证据 [${missing.join(', ')}]；请采集全视图长图与同产品标杆页截图，由干净上下文独立子代理（Model="flash"）并排视觉找茬并清零 P0/P1 后，在 --summary 中附带例如：visual_blind_review=passed, benchmark=<标杆页路径或名称>, blind_review_issues=2_fixed。`,
        'VISUAL_BLIND_REVIEW_REQUIRED',
      )
    }
    return { mode: 'screenshot', evidence, bytes: stat.size, blind_review_required: true, ui_view_count: uiViewCount }
  }

  return { mode: 'screenshot', evidence, bytes: stat.size, blind_review_required: false, ui_view_count: uiViewCount }
}

export async function verifyUiDesignStandardGate({
  workspace,
  state,
  stage,
  name,
  result,
  options = {},
}) {
  if (name !== 'implementation' || result !== 'passed') return null
  if (!workspace?.root) return null

  const uiHits = (await detectModifiedUiSourceFiles(workspace, state)).map((h) => ({
    repo: h.repo,
    files: h.files.slice(0, 5),
  }))

  if (uiHits.length === 0) return null

  const summary = options.summary ? String(options.summary) : ''
  if (DESIGN_STANDARD_EVIDENCE_RE.test(summary)) {
    return { mode: 'summary', ui_repos: uiHits.map((h) => h.repo) }
  }

  for (const art of [...(state?.artifacts ?? [])].reverse()) {
    if (art.invalidated === true || art.kind !== 'path' || !['solution_plan', 'prototype_source'].includes(art.type)) continue
    const fullPath = path.isAbsolute(art.value) ? art.value : path.resolve(workspace.root, art.value)
    try {
      const text = await fs.readFile(fullPath, 'utf8')
      if (DESIGN_STANDARD_EVIDENCE_RE.test(text)) {
        return { mode: 'artifact', artifact: art.type, ui_repos: uiHits.map((h) => h.repo) }
      }
    } catch {}
  }

  const hitDesc = uiHits.map((h) => `${h.repo}(${h.files.join(', ')})`).join('; ')
  throw new HarnessError(
    `检测到前端 UI 文件改动 [${hitDesc}]，但未检测到 design-standard 规范核对证据；请先读取 ~/.agents/skills/design-standard/SKILL.md 及对应 projects/<repo>.md 核对组件复用与设计底线，并在 ${stage}.implementation 的 --summary 中注明 design-standard=<规范文件名>（或在方案文档记录 UI 复用表）后重新登记。`,
    'UI_DESIGN_STANDARD_REQUIRED',
  )
}
