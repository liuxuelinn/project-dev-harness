import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createEngineContext, loadRuntimeConfig } from '../src/workflow/config.js'
import { verifyJointReviewGate } from '../src/workflow/review-gate.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const TOOL_ROOT = path.resolve(TEST_DIR, '..')
const PRESET_430 = path.join(TOOL_ROOT, 'presets', 'senguo-4.3.0')

function initTempGitRepo(dir, dirty = false) {
  execFileSync('git', ['init', '-b', 'master'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' })
  execFileSync('sh', ['-c', 'echo a > file.txt'], { cwd: dir })
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
  if (dirty) {
    execFileSync('sh', ['-c', 'echo b >> file.txt'], { cwd: dir })
  }
}

test('senguo-4.3.0 preset loads cleanly with S4.joint_review check', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-preset-430-'))
  try {
    const productsPath = path.join(tmpRoot, 'products.yaml')
    await fs.writeFile(
      productsPath,
      'schema_version: 1\nproducts:\n  pf:\n    name: 批发\n    repositories:\n      - pf-backend\n',
      'utf8',
    )
    const engine = await createEngineContext(TOOL_ROOT)
    const cfg = await loadRuntimeConfig(engine, {
      runtimeHome: TOOL_ROOT,
      presetPath: PRESET_430,
      productsFile: productsPath,
    })
    assert.equal(cfg.preset.version, '4.3.0')
    const s4 = cfg.stages.find((s) => s.id === 'S4')
    assert.ok(s4)
    assert.ok(s4.required_checks.includes('joint_review'))
    assert.ok(cfg.evidenceCatalog.checks.joint_review)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('joint_review gate allows Tier 0 applicability=not_applicable for <=1 modified repo and blocks >=2 modified repos', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-joint-gate-'))
  try {
    const repoA = path.join(tmpRoot, 'repo-a')
    const repoB = path.join(tmpRoot, 'repo-b')
    await fs.mkdir(repoA)
    await fs.mkdir(repoB)
    initTempGitRepo(repoA, true)
    initTempGitRepo(repoB, false)

    const wsSingle = { root: tmpRoot, repositories: { 'repo-a': repoA, 'repo-b': repoB } }
    const resExempt = await verifyJointReviewGate({
      workspace: wsSingle,
      state: { task_id: 'BBS-1' },
      taskId: 'BBS-1',
      stage: 'S4',
      result: 'passed',
      options: { summary: 'Tier 0 single-repo copy tweak; applicability=not_applicable' },
    })
    assert.equal(resExempt.mode, 'tier0_exempt')
    assert.deepEqual(resExempt.modified_repos, ['repo-a'])

    // Now dirty repo-b too -> 2 modified repos -> must reject applicability=not_applicable
    execFileSync('sh', ['-c', 'echo c >> file.txt'], { cwd: repoB })
    await assert.rejects(
      () => verifyJointReviewGate({
        workspace: wsSingle,
        state: { task_id: 'BBS-1' },
        taskId: 'BBS-1',
        stage: 'S4',
        result: 'passed',
        options: { summary: 'applicability=not_applicable' },
      }),
      (err) => err.code === 'JOINT_REVIEW_REQUIRED',
    )
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('joint_review gate validates verify-round task_type=joint_review and rejects single-repo rev_ run_id', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-joint-cli-'))
  try {
    const fakeCli = path.join(tmpRoot, 'fake_cli.py')
    await fs.writeFile(
      fakeCli,
      [
        'import json, sys',
        'run_id = sys.argv[sys.argv.index("--run-id") + 1]',
        'if run_id.startswith("jrv_"):',
        '    print(json.dumps({"ok": True, "run_id": run_id, "task_type": "joint_review", "external_ok_models": ["codex-cli/gpt-6.3-astra"], "primary_review_recorded": True, "degraded": False}))',
        'else:',
        '    print(json.dumps({"ok": True, "run_id": run_id, "task_type": "code_review", "external_ok_models": ["deepseek/deepseek-flash"], "primary_review_recorded": True, "degraded": False}))',
      ].join('\n'),
      'utf8',
    )
    const env = { ...process.env, HARNESS_REVIEW_ENGINE_CLI: fakeCli }

    // Single-repo rev_ run_id must be rejected for joint_review
    await assert.rejects(
      () => verifyJointReviewGate({
        workspace: { root: tmpRoot, repositories: {} },
        state: { task_id: 'BBS-2' },
        taskId: 'BBS-2',
        stage: 'S4',
        result: 'passed',
        options: { 'review-run-id': 'rev_123456' },
        env,
      }),
      (err) => err.code === 'JOINT_REVIEW_DUAL_TRACK_REQUIRED',
    )

    // Valid jrv_ run_id with task_type=joint_review passes
    const okRes = await verifyJointReviewGate({
      workspace: { root: tmpRoot, repositories: {} },
      state: { task_id: 'BBS-2' },
      taskId: 'BBS-2',
      stage: 'S4',
      result: 'passed',
      options: { 'review-run-id': 'jrv_abcdef' },
      env,
    })
    assert.equal(okRes.mode, 'dual_track')
    assert.equal(okRes.task_type, 'joint_review')
    assert.equal(okRes.run_id, 'jrv_abcdef')
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

test('joint_review gate counts derived .worktrees/<taskId>-* repos and blocks stale 40-char branch_sha', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-joint-derived-'))
  try {
    const wtPrimary = path.join(tmpRoot, '.worktrees', 'BBS-3', 'repo-a')
    const wtDerived = path.join(tmpRoot, '.worktrees', 'BBS-3-ui', 'repo-b')
    await fs.mkdir(wtPrimary, { recursive: true })
    await fs.mkdir(wtDerived, { recursive: true })
    initTempGitRepo(wtPrimary, true)
    initTempGitRepo(wtDerived, true)

    await assert.rejects(
      () => verifyJointReviewGate({
        workspace: { root: tmpRoot, repositories: {} },
        state: { task_id: 'BBS-3' },
        taskId: 'BBS-3',
        stage: 'S4',
        result: 'passed',
        options: { summary: 'applicability=not_applicable' },
      }),
      (err) => err.code === 'JOINT_REVIEW_REQUIRED',
    )

    // Stale 40-char branch_sha must be rejected with REVIEW_STALE_BRANCH_SHA
    const fakeCli = path.join(tmpRoot, 'fake_stale_cli.py')
    const staleSha = '0123456789abcdef0123456789abcdef01234567'
    await fs.writeFile(
      fakeCli,
      [
        'import json',
        `print(json.dumps({"ok": True, "run_id": "jrv_stale", "task_type": "joint_review", "repo": "repo-a", "branch_sha": "${staleSha}", "external_ok_models": ["m1"], "primary_review_recorded": True, "degraded": False}))`,
      ].join('\n'),
      'utf8',
    )
    await assert.rejects(
      () => verifyJointReviewGate({
        workspace: { root: tmpRoot, repositories: {} },
        state: { task_id: 'BBS-3' },
        taskId: 'BBS-3',
        stage: 'S4',
        result: 'passed',
        options: { 'review-run-id': 'jrv_stale' },
        env: { ...process.env, HARNESS_REVIEW_ENGINE_CLI: fakeCli },
      }),
      (err) => err.code === 'REVIEW_STALE_BRANCH_SHA',
    )
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})
