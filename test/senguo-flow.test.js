import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

test('森果全栈流程强制确认方案、原型和代码审查', async (t) => {
  const products = `schema_version: 1
products:
  app:
    name: Example app
    repositories: [frontend, backend]
`
  const root = await createWorkspace({
    presetSource: path.join(TOOL_ROOT, 'presets', 'senguo'),
    products,
    repositories: ['frontend', 'backend'],
  })
  t.after(() => cleanupWorkspace(root))

  await runCli(root, ['init', 'PROTO-1', '--name', 'Prototype gate', '--product', 'app', '--profile', 'full-stack'])
  await runCli(root, ['start-stage', 'PROTO-1', 'P0'])
  await runCli(root, ['record-check', 'PROTO-1', 'sg_cli', '--stage', 'P0', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'P0'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S1'])
  await runCli(root, ['record-artifact', 'PROTO-1', 'branch', 'feature/prototype-gate', '--stage', 'S1', '--kind', 'text'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S1'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S2'])
  const documentDir = path.join(root, 'docs', 'PROTO-1-Prototype-gate')
  const plan = path.join(documentDir, 'plan.md')
  await fs.writeFile(plan, '# Plan\n')
  await runCli(root, ['record-artifact', 'PROTO-1', 'implementation_plan', path.relative(root, plan), '--stage', 'S2', '--kind', 'path'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S2'])
  const beforePlanApproval = await runCli(root, ['start-stage', 'PROTO-1', 'S3'], { expectFailure: true })
  assert.match(beforePlanApproval.stderr, /APPROVAL_PENDING/)
  await runCli(root, ['approve', 'PROTO-1', 'plan', '--actor', 'user', '--note', 'Plan approved'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S3'])
  const prototype = path.join(documentDir, 'prototype-source-reference.txt')
  await fs.writeFile(prototype, 'Test fixture for a recorded prototype source path.')
  await runCli(root, ['record-artifact', 'PROTO-1', 'prototype_source', path.relative(root, prototype), '--stage', 'S3', '--kind', 'path'])
  await runCli(root, ['record-check', 'PROTO-1', 'prototype_review', '--stage', 'S3', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S3'])

  const beforeApproval = await runCli(root, ['start-stage', 'PROTO-1', 'S4'], { expectFailure: true })
  assert.match(beforeApproval.stderr, /APPROVAL_PENDING/)
  await runCli(root, ['approve', 'PROTO-1', 'prototype', '--actor', 'user', '--note', 'Prototype approved'])
  await runCli(root, ['start-stage', 'PROTO-1', 'S4'])
  await runCli(root, ['record-check', 'PROTO-1', 'implementation', '--stage', 'S4', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S4'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S5'])
  const reviewReport = path.join(documentDir, 'code-review.md')
  await fs.writeFile(reviewReport, '# Code review\n')
  await runCli(root, ['record-artifact', 'PROTO-1', 'code_review_report', path.relative(root, reviewReport), '--stage', 'S5', '--kind', 'path'])
  await runCli(root, ['record-check', 'PROTO-1', 'code_review', '--stage', 'S5', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S5'])

  const beforeReviewApproval = await runCli(root, ['start-stage', 'PROTO-1', 'S6'], { expectFailure: true })
  assert.match(beforeReviewApproval.stderr, /APPROVAL_PENDING/)
  await runCli(root, ['approve', 'PROTO-1', 'code_review', '--actor', 'user', '--note', 'Code review approved'])
  await runCli(root, ['start-stage', 'PROTO-1', 'S6'])
  const testCases = path.join(documentDir, 'test-cases.md')
  await fs.writeFile(testCases, '# Test cases\n')
  await runCli(root, ['record-artifact', 'PROTO-1', 'test_cases', path.relative(root, testCases), '--stage', 'S6', '--kind', 'path'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S6'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S7'])
  const testReport = path.join(documentDir, 'test-report.md')
  await fs.writeFile(testReport, '# Test report\n')
  await runCli(root, ['record-artifact', 'PROTO-1', 'test_report', path.relative(root, testReport), '--stage', 'S7', '--kind', 'path'])
  await runCli(root, ['record-check', 'PROTO-1', 'test_environment', '--stage', 'S7', '--result', 'passed'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S7'])

  await runCli(root, ['start-stage', 'PROTO-1', 'S7A'])
  const finalReviewReport = path.join(documentDir, 'final-code-review.md')
  await fs.writeFile(finalReviewReport, '# Final code review\n')
  await runCli(root, ['record-artifact', 'PROTO-1', 'final_code_review_report', path.relative(root, finalReviewReport), '--stage', 'S7A', '--kind', 'path'])
  await runCli(root, ['record-check', 'PROTO-1', 'final_code_review', '--stage', 'S7A', '--result', 'passed'])
  const missingReverification = await runCli(root, ['complete-stage', 'PROTO-1', 'S7A'], { expectFailure: true })
  assert.match(missingReverification.stderr, /CHECK_REQUIRED/)
  await runCli(root, ['record-check', 'PROTO-1', 'post_review_verification', '--stage', 'S7A', '--result', 'passed', '--summary', 'No code changes after final review'])
  await runCli(root, ['complete-stage', 'PROTO-1', 'S7A'])

  const status = JSON.parse((await runCli(root, ['status', 'PROTO-1', '--json'])).stdout)
  assert.equal(status.current_stage, 'S8')
  assert.equal(status.stages.S7A.status, 'completed')
  assert.equal(status.approvals.prototype.status, 'granted')
  assert.equal(status.approvals.code_review.status, 'granted')
})
