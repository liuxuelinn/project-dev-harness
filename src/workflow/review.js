import fs from 'node:fs/promises'
import YAML from 'yaml'
import { HarnessError, invariant } from '../errors.js'
import { resolveInside } from '../workspace/paths.js'

function parseSkillMetadata(source, file) {
  const lines = source.split(/\r?\n/)
  invariant(lines[0] === '---', `仓库审查 Skill 缺少 YAML frontmatter：${file}`, 'REVIEW_SKILL_INVALID')
  const end = lines.indexOf('---', 1)
  invariant(end > 1, `仓库审查 Skill frontmatter 未闭合：${file}`, 'REVIEW_SKILL_INVALID')
  let metadata
  try {
    metadata = YAML.parse(lines.slice(1, end).join('\n'))
  } catch (error) {
    throw new HarnessError(`仓库审查 Skill frontmatter 无效：${file}：${error.message}`, 'REVIEW_SKILL_INVALID')
  }
  invariant(typeof metadata?.name === 'string' && metadata.name.trim(), `仓库审查 Skill 缺少 name：${file}`, 'REVIEW_SKILL_INVALID')
  invariant(typeof metadata?.description === 'string' && metadata.description.trim(), `仓库审查 Skill 缺少 description：${file}`, 'REVIEW_SKILL_INVALID')
  return {
    name: metadata.name.trim(),
    description: metadata.description.trim(),
  }
}

async function findRepositorySkill(repositoryPath, candidates) {
  for (const candidate of candidates) {
    const file = resolveInside(repositoryPath, candidate, 'repository review skill')
    try {
      const source = await fs.readFile(file, 'utf8')
      return {
        ...parseSkillMetadata(source, file),
        source: 'repository',
        path: file,
        candidate,
      }
    } catch (error) {
      if (error.code === 'ENOENT') continue
      if (error instanceof HarnessError) throw error
      throw new HarnessError(`无法读取仓库审查 Skill：${file}：${error.message}`, 'REVIEW_SKILL_UNREADABLE')
    }
  }
  return null
}

export async function resolveReviewConfiguration(config, workspace, state, stageId) {
  const stage = state.stages[stageId]
  invariant(stage?.selected, `${stageId} 不属于当前任务画像。`, 'STAGE_NOT_SELECTED')
  const entry = config.preset.skillMap[stageId]
  invariant(entry?.review, `${stageId} 没有配置仓库代码审查策略。`, 'REVIEW_CONFIG_NOT_AVAILABLE')
  const review = entry.review
  const repositories = []

  for (const repository of state.repositories) {
    const repositoryPath = workspace.repositories[repository]
    invariant(repositoryPath, `Workspace 缺少任务仓库映射：${repository}`, 'REPOSITORY_NOT_CONFIGURED')
    const localSkill = await findRepositorySkill(repositoryPath, review.repository_skill_candidates)
    const configuredSkills = (workspace.repository_settings?.[repository]?.review_skills ?? []).map((name) => ({
      name,
      description: 'Workspace configured review standard',
      source: 'workspace',
      path: null,
      candidate: null,
    }))
    const reviewSkills = [...configuredSkills]
    if (localSkill && !reviewSkills.some((skill) => skill.name === localSkill.name)) reviewSkills.push(localSkill)
    if (reviewSkills.length === 0) {
      reviewSkills.push({
        name: review.default_review_skill,
        description: 'Preset default review standard',
        source: 'preset-default',
        path: null,
        candidate: null,
      })
    }
    repositories.push({
      repository,
      repository_path: repositoryPath,
      review_skills: reviewSkills,
    })
  }

  return {
    task_id: state.task_id,
    stage: stageId,
    controller_skill: review.controller_skill,
    default_review_skill: review.default_review_skill,
    max_fix_rounds: review.max_fix_rounds,
    require_preflight_confirmation: review.require_preflight_confirmation,
    repositories,
  }
}
