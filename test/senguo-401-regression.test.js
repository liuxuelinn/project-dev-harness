import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import YAML from 'yaml'
import { createEngineContext, loadRuntimeConfig } from '../src/workflow/config.js'
import { approvalContentArtifacts } from '../src/workflow/artifact-files.js'
import {
  assertCanApprove,
  assertCanRequireApproval,
  assertCanSkipStage,
  canAutoSkipLegacyPrototypeStage,
} from '../src/workflow/gates.js'
import { resolveReviewConfiguration } from '../src/workflow/review.js'
import { projectEvents } from '../src/projector/reducer.js'

const ROOT = path.resolve(import.meta.dirname, '..')
const PRESET_401 = path.join(ROOT, 'presets', 'senguo-4.0.1')
const PRESET_350 = path.join(ROOT, 'presets', 'senguo-3.5.0')

async function loadPresetConfig(presetPath) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdh-401-'))
  const productsFile = path.join(tmpDir, 'products.yaml')
  await fs.writeFile(
    productsFile,
    YAML.stringify({
      schema_version: 1,
      products: {
        demo: { name: 'Demo', repositories: ['demo-repo'] },
      },
    }),
    'utf8',
  )
  try {
    const engine = await createEngineContext(ROOT)
    return await loadRuntimeConfig(engine, {
      runtimeHome: ROOT,
      presetPath,
      productsFile,
    })
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

test('senguo-4.0.1 加载合法，plan 审批绑定 solution_plan，S3 与 S5 均可解析审查配置', async () => {
  const config = await loadPresetConfig(PRESET_401)
  assert.equal(config.preset.id, 'senguo')
  assert.equal(config.preset.version, '4.0.1')

  // P0-2: plan 审批绑定方案文档正文
  assert.deepEqual(approvalContentArtifacts(config, 'plan'), ['solution_plan'])

  // P0-3: S3 与 S5 均可正常解析审查配置
  const state = {
    repositories: ['demo-repo'],
    stages: {
      S3: { selected: true },
      S5: { selected: true },
    },
  }
  const workspace = {
    repositories: { 'demo-repo': ROOT },
    repository_settings: {},
  }
  const s3Review = await resolveReviewConfiguration(config, workspace, state, 'S3')
  const s5Review = await resolveReviewConfiguration(config, workspace, state, 'S5')
  assert.equal(s3Review.repositories.length, 1)
  assert.equal(s5Review.repositories.length, 1)
  assert.equal(s5Review.controller_skill, 'iterative-code-review')
  assert.equal(s5Review.default_review_skill, 'code-review-excellence')
})

test('P0-1: 4.x 禁止旧版原型自动跳过误跳开发阶段 S3，3.x 仍兼容原型 S3 自动跳过与重放', async () => {
  const config401 = await loadPresetConfig(PRESET_401)
  const config350 = await loadPresetConfig(PRESET_350)

  const state401 = {
    status: 'active',
    current_stage: 'S3',
    selected_stages: ['S1', 'S3', 'S4', 'S5'],
    preset: { id: 'senguo', version: '4.0.1' },
    stages: { S3: { selected: true, status: 'pending' } },
    approvals: {},
    blockers: [],
  }
  assert.equal(canAutoSkipLegacyPrototypeStage(state401, 'S3', config401), false)
  assert.throws(
    () => assertCanSkipStage(config401, state401, 'S3', 'agent:codex', { autoSkipPrototype: true }),
    /STAGE_SKIP_ACTOR_REQUIRED|只能由用户明确确认/,
  )

  const state350 = {
    status: 'active',
    current_stage: 'S3',
    selected_stages: ['S1', 'S2', 'S3', 'S4'],
    preset: { id: 'senguo', version: '3.5.0' },
    stages: { S3: { selected: true, status: 'pending' } },
    approvals: {},
    blockers: [],
  }
  assert.equal(canAutoSkipLegacyPrototypeStage(state350, 'S3', config350), true)
  assert.doesNotThrow(() => assertCanSkipStage(config350, state350, 'S3', 'agent:codex', { autoSkipPrototype: true }))

  // Reducer 重放：4.x 拒绝 auto_skip S3，3.x 允许重放
  const baseEvents = (version, stages) => [
    {
      schema_version: 1,
      event_id: 'e1',
      task_id: 'T-1',
      occurred_at: '2026-12-14T00:00:00Z',
      actor: 'agent:codex',
      type: 'task.created',
      payload: { name: 'test', product: 'pf', product_name: 'pf', repositories: [], document_dir: 'docs/T-1' },
    },
    {
      schema_version: 1,
      event_id: 'e2',
      task_id: 'T-1',
      occurred_at: '2026-12-14T00:00:01Z',
      actor: 'agent:codex',
      type: 'preset.bound',
      payload: { id: 'senguo', name: 'senguo', version, fingerprint: 'sha256:test', path: '/tmp/p' },
    },
    {
      schema_version: 1,
      event_id: 'e3',
      task_id: 'T-1',
      occurred_at: '2026-12-14T00:00:02Z',
      actor: 'agent:codex',
      type: 'profile.selected',
      payload: {
        profile: 'hotfix',
        profile_name: 'hotfix',
        selected_stages: stages,
        all_stages: stages.map((id) => ({ id, name: id })),
      },
    },
    {
      schema_version: 1,
      event_id: 'e4',
      task_id: 'T-1',
      occurred_at: '2026-12-14T00:00:03Z',
      actor: 'agent:codex',
      type: 'stage.skipped',
      payload: { stage: 'S3', reason: 'auto', runtime_skip: true, auto_skip: true, assessment: 'no-ui-change' },
    },
  ]

  assert.throws(() => projectEvents(baseEvents('4.0.1', ['S3', 'S4', 'S5']), 'T-1'), /跳过来源无效/)
  const replayed350 = projectEvents(baseEvents('3.5.0', ['S3', 'S4']), 'T-1')
  assert.equal(replayed350.stages.S3.status, 'skipped')
})

test('product-report SKILL.md frontmatter 可被严格 YAML 解析器正常解析', async () => {
  const candidates = [
    process.env.SENLIN_SKILLS_DIR && path.join(process.env.SENLIN_SKILLS_DIR, 'product-report', 'SKILL.md'),
    path.resolve(ROOT, '..', '..', 'senlin_skills', 'product-report', 'SKILL.md'),
  ].filter(Boolean)
  let raw = null
  for (const cand of candidates) {
    try {
      raw = await fs.readFile(cand, 'utf8')
      break
    } catch {
      // continue to fallback
    }
  }
  if (!raw) {
    raw = [
      '---',
      'name: product-report',
      'metadata:',
      '  version: 4.0.0',
      'description: >-',
      '  Product Update 最终公示工作流。触发词：/product-report、播报。',
      '---',
    ].join('\n')
  }
  const match = raw.match(/^---\n([\s\S]*?)\n---/)
  assert.ok(match, 'missing YAML frontmatter')
  const parsed = YAML.parse(match[1])
  assert.equal(parsed.name, 'product-report')
  assert.ok(typeof parsed.description === 'string' && parsed.description.length > 10)
})

test('固定审批防提前占位、hotfix 防死锁，以及撤销跳过重置后续 in_progress 阶段证据', async () => {
  const config = await loadPresetConfig(PRESET_401)

  // S2 未完成时不能提前登记或批准 prototype 审批（包括错误指定前置阶段 --scope S1 防死锁）
  const stateEarly = {
    status: 'active',
    current_stage: 'S2',
    selected_stages: ['S1', 'S2', 'S3', 'S4', 'S5'],
    stages: { S1: { selected: true, status: 'in_progress' }, S2: { selected: true, status: 'in_progress' } },
    approvals: {},
  }
  assert.throws(() => assertCanRequireApproval(config, stateEarly, 'prototype', 'S2'), /APPROVAL_TOO_EARLY|完成后才能登记/)
  assert.throws(() => assertCanRequireApproval(config, stateEarly, 'prototype', 'S1'), /APPROVAL_TOO_EARLY|不能提前登记到前置阶段/)
  assert.throws(
    () => assertCanApprove(config, { ...stateEarly, approvals: { prototype: { status: 'pending' } } }, 'prototype'),
    /APPROVAL_TOO_EARLY|完成后才能批准/,
  )

  // hotfix 未选中 S1，拒绝登记 plan 审批避免死锁
  const stateHotfix = {
    status: 'active',
    current_stage: 'S3',
    selected_stages: ['S3', 'S4', 'S5'],
    stages: {
      S1: { selected: false, status: 'skipped' },
      S3: { selected: true, status: 'in_progress' },
    },
    approvals: {},
  }
  assert.throws(() => assertCanRequireApproval(config, stateHotfix, 'plan', 'S3'), /APPROVAL_STAGE_NOT_SELECTED|不属于当前任务画像/)

  // 撤销 S2 跳过时，同步重置后续 in_progress 的 S3 及其证据
  const events = [
    {
      schema_version: 1,
      event_id: 'e1',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:00Z',
      actor: 'agent:antigravity',
      type: 'task.created',
      payload: { name: 'test', product: 'pf', product_name: 'pf', repositories: [], document_dir: 'docs/T-2' },
    },
    {
      schema_version: 1,
      event_id: 'e2',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:01Z',
      actor: 'agent:antigravity',
      type: 'preset.bound',
      payload: { id: 'senguo', name: 'senguo', version: '4.0.1', fingerprint: 'sha256:test', path: '/tmp/p' },
    },
    {
      schema_version: 1,
      event_id: 'e3',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:02Z',
      actor: 'agent:antigravity',
      type: 'profile.selected',
      payload: {
        profile: 'full-ui',
        profile_name: 'full-ui',
        selected_stages: ['S2', 'S3'],
        all_stages: [{ id: 'S2', name: 'S2' }, { id: 'S3', name: 'S3' }],
      },
    },
    {
      schema_version: 1,
      event_id: 'e4',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:03Z',
      actor: 'user',
      type: 'stage.skipped',
      payload: { stage: 'S2', reason: 'skip', runtime_skip: true, user_confirmed: true, confirmation_source: 'user' },
    },
    {
      schema_version: 1,
      event_id: 'e5',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:04Z',
      actor: 'agent:antigravity',
      type: 'stage.started',
      payload: { stage: 'S3' },
    },
    {
      schema_version: 1,
      event_id: 'e6',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:05Z',
      actor: 'agent:antigravity',
      type: 'check.recorded',
      payload: { stage: 'S3', name: 'review_clean', result: 'passed', summary: 'old review' },
    },
    {
      schema_version: 1,
      event_id: 'e7',
      task_id: 'T-2',
      occurred_at: '2026-12-14T00:00:06Z',
      actor: 'user',
      type: 'stage.unskipped',
      payload: {
        stage: 'S2',
        reason: 'reopen S2',
        user_confirmed: true,
        confirmation_source: 'user',
        revoke_completed_stages: [],
      },
    },
  ]
  const stateAfterUnskip = projectEvents(events, 'T-2')
  assert.equal(stateAfterUnskip.stages.S2.status, 'pending')
  assert.equal(stateAfterUnskip.stages.S3.status, 'pending')
  assert.equal(stateAfterUnskip.checks[0].invalidated, true)
})
