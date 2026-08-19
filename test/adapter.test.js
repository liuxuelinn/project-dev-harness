import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_ROOT } from '../test-support/helpers.js'

test('Codex Adapter 使用通用 Skill 名称和 agent:codex Actor', async () => {
  const skill = await fs.readFile(
    path.join(TOOL_ROOT, 'adapters', 'codex', 'skills', 'project-development-orchestrator', 'SKILL.md'),
    'utf8',
  )
  assert.match(skill, /^name: project-development-orchestrator$/m)
  assert.match(skill, /--actor agent:codex/)
  assert.match(skill, /review-config/)
  assert.match(skill, /review_skills/)
  assert.match(skill, /直接引用规范/)
  assert.doesNotMatch(skill, /森果|产地|sg-cli/)
})
