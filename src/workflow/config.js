import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import YAML from 'yaml'
import { HarnessError, invariant } from '../errors.js'
import { createValidators } from '../events/validator.js'
import { resolveInside, TOOL_ROOT } from '../workspace/paths.js'

async function readYaml(file) {
  try {
    return YAML.parse(await fs.readFile(file, 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') throw new HarnessError(`缺少配置文件：${file}`, 'CONFIG_NOT_FOUND')
    throw new HarnessError(`无法读取配置 ${file}：${error.message}`, 'CONFIG_INVALID')
  }
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalize(value[key])]),
    )
  }
  return value
}

function fingerprintPreset(manifest, stages, profiles, skillMap, evidenceCatalog) {
  const source = JSON.stringify(canonicalize({
    id: manifest.id,
    version: manifest.version,
    stages,
    profiles,
    skill_map: skillMap,
    evidence_catalog: evidenceCatalog,
  }))
  return `sha256:${createHash('sha256').update(source).digest('hex')}`
}

function validateProfiles(profiles, stageIds) {
  invariant(profiles?.schema_version === 1 && profiles.profiles, '任务画像配置无效。', 'CONFIG_INVALID')
  for (const [profileName, profile] of Object.entries(profiles.profiles)) {
    invariant(Array.isArray(profile.stages) && profile.stages.length > 0, `画像 ${profileName} 缺少阶段。`, 'CONFIG_INVALID')
    invariant(new Set(profile.stages).size === profile.stages.length, `画像 ${profileName} 包含重复阶段。`, 'CONFIG_INVALID')
    for (const id of profile.stages) invariant(stageIds.includes(id), `画像 ${profileName} 引用了未知阶段 ${id}。`, 'CONFIG_INVALID')
    for (const id of Object.keys(profile.skipped ?? {})) {
      invariant(stageIds.includes(id), `画像 ${profileName} 的跳过阶段 ${id} 不存在。`, 'CONFIG_INVALID')
      invariant(!profile.stages.includes(id), `画像 ${profileName} 同时选择并跳过了 ${id}。`, 'CONFIG_INVALID')
    }
  }
}

function sameIdentifiers(left, right) {
  const sortedLeft = [...left].sort()
  const sortedRight = [...right].sort()
  return sortedLeft.length === sortedRight.length
    && sortedLeft.every((value, index) => value === sortedRight[index])
}

function validateSkillMap(skillMap, stages, evidenceCatalog) {
  const stageIds = stages.map((stage) => stage.id)
  invariant(Object.keys(skillMap.stages).length === stageIds.length, 'Skill Map 必须为每个阶段提供且只提供一个映射。', 'CONFIG_INVALID')
  for (const [name, approval] of Object.entries(evidenceCatalog.approvals)) {
    if (!approval.content_artifacts) continue
    const owners = stages.filter(stage => (stage.approvals_after ?? []).includes(name))
    invariant(owners.length === 1, `${name} 的内容确认必须属于唯一阶段。`, 'CONFIG_INVALID')
    for (const type of approval.content_artifacts) {
      invariant((owners[0].required_artifacts ?? []).includes(type)
        && evidenceCatalog.artifacts[type]?.file_validation,
      `${name} 的内容确认产物 ${type} 必须是所属阶段的文件校验产物。`, 'CONFIG_INVALID')
    }
  }
  for (const [stageId, entry] of Object.entries(skillMap.stages)) {
    invariant(stageIds.includes(stageId), `Skill Map 引用了未知阶段 ${stageId}。`, 'CONFIG_INVALID')
    const stage = stages.find((item) => item.id === stageId)
    const requiredArtifacts = stage.required_artifacts ?? []
    const requiredChecks = stage.required_checks ?? []
    const requiredApprovals = stage.approvals_after ?? []
    invariant(
      sameIdentifiers(entry.outputs.artifacts, requiredArtifacts),
      `${stageId} outputs.artifacts 与 required_artifacts 不一致。`,
      'EVIDENCE_CONTRACT_MISMATCH',
    )
    invariant(
      sameIdentifiers(entry.outputs.checks, requiredChecks),
      `${stageId} outputs.checks 与 required_checks 不一致。`,
      'EVIDENCE_CONTRACT_MISMATCH',
    )
    invariant(
      sameIdentifiers(entry.approvals, requiredApprovals),
      `${stageId} approvals 与 approvals_after 不一致。`,
      'EVIDENCE_CONTRACT_MISMATCH',
    )
    for (const id of requiredArtifacts) {
      invariant(evidenceCatalog.artifacts[id], `${stageId} 引用了未定义产物 ${id}。`, 'EVIDENCE_UNKNOWN')
      for (const prerequisite of evidenceCatalog.artifacts[id].requires_artifacts ?? []) {
        invariant(prerequisite !== id && requiredArtifacts.includes(prerequisite), `${id} 的前置产物 ${prerequisite} 不属于同一阶段。`, 'CONFIG_INVALID')
      }
    }
    for (const id of requiredChecks) {
      invariant(evidenceCatalog.checks[id], `${stageId} 引用了未定义检查 ${id}。`, 'EVIDENCE_UNKNOWN')
    }
    for (const id of requiredApprovals) {
      invariant(evidenceCatalog.approvals[id], `${stageId} 引用了未定义审批 ${id}。`, 'EVIDENCE_UNKNOWN')
    }
    if (entry.review) {
      const review = entry.review
      invariant(typeof review.controller_skill === 'string' && review.controller_skill, `${stageId} 缺少 review.controller_skill。`, 'CONFIG_INVALID')
      invariant(typeof review.default_review_skill === 'string' && review.default_review_skill, `${stageId} 缺少 review.default_review_skill。`, 'CONFIG_INVALID')
      invariant(entry.skills.includes(review.controller_skill), `${stageId} 的 skills 未包含 review.controller_skill。`, 'CONFIG_INVALID')
      invariant(entry.skills.includes(review.default_review_skill), `${stageId} 的 skills 未包含 review.default_review_skill。`, 'CONFIG_INVALID')
      invariant(
        Array.isArray(review.repository_skill_candidates) && review.repository_skill_candidates.length > 0,
        `${stageId} 缺少 review.repository_skill_candidates。`,
        'CONFIG_INVALID',
      )
      for (const candidate of review.repository_skill_candidates) {
        invariant(typeof candidate === 'string' && candidate, `${stageId} 包含空的仓库 Skill 路径。`, 'CONFIG_INVALID')
        const normalized = path.normalize(candidate)
        invariant(
          !path.isAbsolute(candidate)
          && normalized !== '..'
          && !normalized.startsWith(`..${path.sep}`),
          `${stageId} 包含不安全的仓库 Skill 路径：${candidate}`,
          'CONFIG_INVALID',
        )
      }
      invariant(Number.isInteger(review.max_fix_rounds) && review.max_fix_rounds >= 1, `${stageId} 的 max_fix_rounds 必须为正整数。`, 'CONFIG_INVALID')
      invariant(review.require_preflight_confirmation === true, `${stageId} 必须启用审查预检确认。`, 'CONFIG_INVALID')
    }
  }
}

export async function createEngineContext(toolRoot = TOOL_ROOT) {
  return {
    toolRoot: path.resolve(toolRoot),
    validators: await createValidators(toolRoot),
  }
}

export async function loadWorkspaceConfig(root, validators) {
  const file = path.join(root, '.harness', 'workspace.yaml')
  const config = await readYaml(file)
  validators.assertWorkspace(config)

  const runtimeHome = path.resolve(root, config.runtime.home)
  const presetPath = path.resolve(root, config.preset.path)
  const newTaskPresetPath = config.new_task_preset ? path.resolve(root, config.new_task_preset.path) : null
  const productsFile = resolveInside(root, config.products_file, 'products_file')
  const taskStore = resolveInside(root, config.task_store, 'task_store')
  const documentStore = resolveInside(root, config.document_store, 'document_store')
  const repositories = {}

  for (const [name, repositoryPath] of Object.entries(config.repositories)) {
    repositories[name] = resolveInside(root, repositoryPath, `repositories.${name}`)
  }
  for (const name of Object.keys(config.repository_settings ?? {})) {
    invariant(repositories[name], `repository_settings 引用了未知仓库 ${name}。`, 'CONFIG_INVALID')
  }

  await Promise.all([
    fs.access(runtimeHome),
    fs.access(productsFile),
    ...Object.values(repositories).map((repository) => fs.access(repository)),
  ])

  return {
    ...config,
    root,
    file,
    runtimeHome,
    presetPath,
    newTaskPresetPath,
    productsFile,
    taskStore,
    documentStore,
    repositories,
  }
}

export async function loadRuntimeConfig(engine, workspace) {
  invariant(
    path.resolve(workspace.runtimeHome) === path.resolve(engine.toolRoot),
    `Workspace runtime.home 指向 ${workspace.runtimeHome}，当前 CLI 来自 ${engine.toolRoot}。`,
    'RUNTIME_MISMATCH',
  )

  const manifest = await readYaml(path.join(workspace.presetPath, 'preset.yaml'))
  engine.validators.assertPreset(manifest)

  const stages = await readYaml(resolveInside(workspace.presetPath, manifest.stages_file, 'preset.stages_file'))
  const profiles = await readYaml(resolveInside(workspace.presetPath, manifest.profiles_file, 'preset.profiles_file'))
  const skillMap = await readYaml(resolveInside(workspace.presetPath, manifest.skill_map_file, 'preset.skill_map_file'))
  const evidenceCatalog = await readYaml(resolveInside(workspace.presetPath, manifest.evidence_catalog_file, 'preset.evidence_catalog_file'))
  const products = await readYaml(workspace.productsFile)
  engine.validators.assertWorkflow(stages)
  engine.validators.assertSkillMap(skillMap)
  engine.validators.assertEvidenceCatalog(evidenceCatalog)
  engine.validators.assertProducts(products)

  const stageIds = stages.stages.map((stage) => stage.id)
  invariant(new Set(stageIds).size === stageIds.length, '阶段 ID 必须唯一。', 'CONFIG_INVALID')
  validateProfiles(profiles, stageIds)
  validateSkillMap(skillMap, stages.stages, evidenceCatalog)

  return {
    stages: stages.stages,
    stageSource: stages.source,
    profiles: profiles.profiles,
    products: products.products,
    validators: engine.validators,
    evidenceCatalog,
    toolRoot: engine.toolRoot,
    preset: {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      fingerprint: fingerprintPreset(manifest, stages, profiles, skillMap, evidenceCatalog),
      path: workspace.presetPath,
      skillMap: skillMap.stages,
      evidenceCatalog,
    },
  }
}
