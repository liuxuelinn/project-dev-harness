import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

const PRODUCTS = `schema_version: 1
products:
  suite:
    name: Product suite
    repositories: [mobile, admin, backend]
`

async function writeReviewSkill(root, repository, relativePath, name) {
  const file = path.join(root, repository, relativePath)
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, `---\nname: ${name}\ndescription: Repository review standard\n---\n\nReview the requested changes.\n`)
  return file
}

test('review-config 为每个仓库选择本地审查 Skill 或默认标准', async (t) => {
  const root = await createWorkspace({
    presetSource: path.join(TOOL_ROOT, 'presets', 'senguo'),
    products: PRODUCTS,
    repositories: ['mobile', 'admin', 'backend'],
    repositoryReviewSkills: {
      backend: ['backend-change-guard'],
    },
  })
  t.after(() => cleanupWorkspace(root))

  await writeReviewSkill(root, 'mobile', '.agents/skills/review/SKILL.md', 'mproducer 代码审查')
  await writeReviewSkill(root, 'mobile', '.claude/skills/review/SKILL.md', 'duplicate review')
  await writeReviewSkill(root, 'admin', '.codex/skills/review/SKILL.md', 'Producer Pc 代码审查')
  await runCli(root, ['init', 'REVIEW-1', '--name', 'Review config', '--product', 'suite', '--profile', 'full-stack'])

  const config = JSON.parse((await runCli(root, ['review-config', 'REVIEW-1', '--stage', 'S5', '--json'])).stdout)
  assert.equal(config.controller_skill, 'iterative-code-review')
  assert.equal(config.default_review_skill, 'code-review-excellence')
  assert.equal(config.max_fix_rounds, 5)
  assert.equal(config.require_preflight_confirmation, true)
  assert.equal(config.repositories[0].review_skills[0].name, 'mproducer 代码审查')
  assert.equal(config.repositories[0].review_skills[0].candidate, '.agents/skills/review/SKILL.md')
  assert.equal(config.repositories[1].review_skills[0].name, 'Producer Pc 代码审查')
  assert.equal(config.repositories[1].review_skills[0].candidate, '.codex/skills/review/SKILL.md')
  assert.equal(config.repositories[2].review_skills[0].name, 'backend-change-guard')
  assert.equal(config.repositories[2].review_skills[0].source, 'workspace')
  assert.equal(config.repositories[2].review_skills[0].path, null)

  const finalConfig = JSON.parse((await runCli(root, ['review-config', 'REVIEW-1', '--stage', 'S7A', '--json'])).stdout)
  assert.equal(finalConfig.controller_skill, 'iterative-code-review')
  assert.equal(finalConfig.repositories[0].review_skills[0].name, 'mproducer 代码审查')
  assert.equal(finalConfig.repositories[2].review_skills[0].name, 'backend-change-guard')
})

test('本地审查 Skill 存在但无效时拒绝静默回退', async (t) => {
  const root = await createWorkspace({
    presetSource: path.join(TOOL_ROOT, 'presets', 'senguo'),
    products: PRODUCTS,
    repositories: ['mobile', 'admin', 'backend'],
  })
  t.after(() => cleanupWorkspace(root))

  const invalid = path.join(root, 'mobile', '.agents', 'skills', 'review', 'SKILL.md')
  await fs.mkdir(path.dirname(invalid), { recursive: true })
  await fs.writeFile(invalid, 'No frontmatter')
  await runCli(root, ['init', 'REVIEW-2', '--name', 'Invalid review skill', '--product', 'suite', '--profile', 'full-stack'])
  const result = await runCli(root, ['review-config', 'REVIEW-2', '--stage', 'S5'], { expectFailure: true })
  assert.match(result.stderr, /REVIEW_SKILL_INVALID/)
})
