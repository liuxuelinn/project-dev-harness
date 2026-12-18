import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { HarnessError, invariant } from '../errors.js'

function inside(root, target) {
  const relative = path.relative(root, target)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

// Opt-in file gates are declared by a Preset; legacy evidence is unchanged.
export async function assertArtifactFiles(config, workspace, state, stageIds, artifactTypes = null) {
  for (const stageId of stageIds) {
    const stage = config.stages.find((item) => item.id === stageId)
    const identities = new Set()
    for (const type of stage?.required_artifacts ?? []) {
      if (artifactTypes && !artifactTypes.includes(type)) continue
      const rule = config.evidenceCatalog.artifacts[type]?.file_validation
      if (!rule) continue
      const artifact = [...state.artifacts].reverse().find((item) => item.stage === stageId
        && item.type === type
        && item.invalidated !== true)
      invariant(artifact, `${stageId} 缺少产物 ${type}。`, 'ARTIFACT_REQUIRED')
      const artifactIndex = state.artifacts.lastIndexOf(artifact)
      for (const prerequisite of config.evidenceCatalog.artifacts[type].requires_artifacts ?? []) {
        const previousIndex = state.artifacts.findLastIndex((item) => item.stage === stageId && item.type === prerequisite)
        invariant(previousIndex >= 0 && previousIndex < artifactIndex, `${type} 必须在最新 ${prerequisite} 登记后重新生成并登记。`, 'ARTIFACT_ORDER_INVALID')
      }
      invariant(artifact.kind === 'path', `${type} 必须使用本地文档路径。`, 'ARTIFACT_FILE_INVALID')
      invariant(typeof state.document_dir === 'string' && state.document_dir, '任务缺少文档目录。', 'ARTIFACT_FILE_INVALID')
      const absolute = path.resolve(workspace.root, artifact.value)
      const documentDirectory = path.resolve(workspace.root, state.document_dir)
      invariant(inside(workspace.documentStore, documentDirectory) && inside(documentDirectory, absolute), `${type} 必须位于任务文档目录。`, 'ARTIFACT_FILE_INVALID')
      invariant(path.basename(absolute) === rule.filename, `${type} 文件名必须为 ${rule.filename}。`, 'ARTIFACT_FILE_INVALID')
      try {
        const [realRoot, realStore, realDirectory, realFile] = await Promise.all([
          fs.realpath(workspace.root), fs.realpath(workspace.documentStore),
          fs.realpath(documentDirectory), fs.realpath(absolute),
        ])
        invariant(inside(realRoot, realStore) && inside(realStore, realDirectory) && inside(realDirectory, realFile), `${type} 文档链接超出任务文档目录。`, 'ARTIFACT_FILE_INVALID')
        const file = await fs.stat(realFile)
        invariant(file.isFile(), `${type} 必须是实际文档文件。`, 'ARTIFACT_FILE_INVALID')
        const content = await fs.readFile(realFile, 'utf8')
        invariant(content.trim().length > 0, `${type} 文档内容不能为空。`, 'ARTIFACT_FILE_INVALID')
        const identity = `${file.dev}:${file.ino}`
        invariant(!identities.has(identity), `${stageId} 的文档产物必须是独立文件，不能重复引用同一文件。`, 'ARTIFACT_FILE_INVALID')
        identities.add(identity)
      } catch (error) {
        if (error instanceof HarnessError) throw error
        throw new HarnessError(`${type} 文档不存在或不可读取。`, 'ARTIFACT_FILE_INVALID')
      }
    }
  }
}

export async function assertCompletedArtifactFiles(config, workspace, state) {
  return assertArtifactFiles(config, workspace, state,
    state.selected_stages.filter((id) => state.stages[id]?.status === 'completed'))
}

function approvalOwner(config, name) {
  return config.stages.find((stage) => (stage.approvals_after ?? []).includes(name))
}

// Explicit content bindings are opt-in. Keep the legacy S2 document-pair
// inference so existing presets retain their original approval behavior.
export function approvalContentArtifacts(config, name) {
  const owner = approvalOwner(config, name)
  if (!owner) return []
  const declared = config.evidenceCatalog.approvals[name]?.content_artifacts
  if (declared) return declared
  const required = new Set(owner.required_artifacts ?? [])
  const documents = ['requirement_document', 'implementation_plan']
    .filter((type) => required.has(type) && config.evidenceCatalog.artifacts[type]?.file_validation)
  return documents.length === 2 ? documents : []
}

function latestArtifact(state, stageId, type) {
  return [...state.artifacts].reverse().find((item) => item.stage === stageId
    && item.type === type
    && item.invalidated !== true)
}

async function artifactSnapshots(config, workspace, state, stageId, types) {
  await assertArtifactFiles(config, workspace, state, [stageId], types)
  const documentDirectory = path.resolve(workspace.root, state.document_dir)
  return Promise.all(types.map(async (type) => {
    const artifact = latestArtifact(state, stageId, type)
    invariant(artifact, `${stageId} 缺少产物 ${type}。`, 'ARTIFACT_REQUIRED')
    const absolute = path.resolve(workspace.root, artifact.value)
    const realFile = await fs.realpath(absolute)
    const content = await fs.readFile(realFile)
    return {
      type,
      path: artifact.value,
      sha256: createHash('sha256').update(content).digest('hex'),
      bytes: content.byteLength,
      document_dir: path.relative(workspace.root, documentDirectory),
    }
  }))
}

export async function createApprovalContentConfirmation(config, workspace, state, name) {
  const types = approvalContentArtifacts(config, name)
  if (types.length === 0) return null
  const owner = approvalOwner(config, name)
  const snapshots = await artifactSnapshots(config, workspace, state, owner.id, types)
  return {
    mode: 'full_artifact_content',
    artifacts: snapshots,
  }
}

export async function assertRequiredApprovalContentCurrent(config, workspace, state, stageId) {
  const currentIndex = state.selected_stages.indexOf(stageId)
  if (currentIndex < 0) return
  const earlier = state.selected_stages.slice(0, currentIndex)
  for (const earlierStageId of earlier) {
    if (state.stages[earlierStageId]?.status === 'skipped') continue
    for (const name of config.stages.find((stage) => stage.id === earlierStageId)?.approvals_after ?? []) {
      const approval = state.approvals[name]
      const types = approvalContentArtifacts(config, name)
      if (!approval || approval.status !== 'granted' || types.length === 0) continue
      invariant(approval.content_confirmation?.mode === 'full_artifact_content',
        `${name} 必须记录用户对其绑定产物内容的明确确认。`, 'APPROVAL_CONTENT_CONFIRMATION_REQUIRED')
      const owner = approvalOwner(config, name)
      const current = await artifactSnapshots(config, workspace, state, owner.id, types)
      const confirmed = approval.content_confirmation.artifacts
      invariant(Array.isArray(confirmed)
        && confirmed.length === current.length
        && confirmed.every((item, index) => item.type === current[index].type
          && item.path === current[index].path
          && item.sha256 === current[index].sha256),
      config.evidenceCatalog.approvals[name]?.content_artifacts
        ? `${name} 确认后文档内容已变化，必须展示当前内容及变更差异并重新取得用户确认。`
        : `${name} 确认后文档内容已变化，必须重新展示完整文档并重新确认。`, 'APPROVAL_CONTENT_STALE')
    }
  }
}

export async function assertGrantedApprovalContentCurrent(config, workspace, state) {
  for (const [name, approval] of Object.entries(state.approvals)) {
    if (approval.status !== 'granted' || approvalContentArtifacts(config, name).length === 0) continue
    const owner = approvalOwner(config, name)
    if (state.stages[owner.id]?.status === 'skipped') continue
    const types = approvalContentArtifacts(config, name)
    invariant(approval.content_confirmation?.mode === 'full_artifact_content',
      `${name} 缺少完整文档确认记录。`, 'APPROVAL_CONTENT_CONFIRMATION_REQUIRED')
    const current = await artifactSnapshots(config, workspace, state, owner.id, types)
    const confirmed = approval.content_confirmation.artifacts
    invariant(Array.isArray(confirmed)
      && confirmed.length === current.length
      && confirmed.every((item, index) => item.type === current[index].type
        && item.path === current[index].path
        && item.sha256 === current[index].sha256),
    `${name} 确认后文档内容已变化，必须重新确认。`, 'APPROVAL_CONTENT_STALE')
  }
}

export function checkContentArtifacts(config, checkName) {
  return config.evidenceCatalog.checks[checkName]?.content_artifacts ?? []
}

export async function createCheckContentBinding(config, workspace, state, stageId, checkName) {
  const types = checkContentArtifacts(config, checkName)
  if (types.length === 0) return null
  const snapshots = await artifactSnapshots(config, workspace, state, stageId, types)
  return {
    mode: 'full_artifact_content',
    artifacts: snapshots,
  }
}

export async function assertCheckContentCurrent(config, workspace, state, stageIds) {
  for (const stageId of stageIds) {
    if (state.stages[stageId]?.status === 'skipped') continue
    const stageDef = config.stages.find((item) => item.id === stageId)
    for (const checkName of stageDef?.required_checks ?? []) {
      const types = checkContentArtifacts(config, checkName)
      if (types.length === 0) continue
      const latest = [...state.checks]
        .reverse()
        .find((item) => item.stage === stageId && item.name === checkName && item.invalidated !== true)
      invariant(latest?.result === 'passed', `${stageId} 检查 ${checkName} 尚未通过。`, 'CHECK_REQUIRED')
      const bound = latest.content_binding?.artifacts
      if (!latest.content_binding) {
        const allApprovalsGranted = (stageDef?.approvals_after ?? []).length > 0
          && (stageDef.approvals_after ?? []).every((name) => state.approvals[name]?.status === 'granted')
        if (state.stages[stageId]?.status === 'completed' && allApprovalsGranted) {
          continue
        }
      }
      invariant(
        latest.content_binding?.mode === 'full_artifact_content' && Array.isArray(bound),
        `${checkName} 缺少绑定文档版本指纹，请重新登记 ${checkName}。`,
        'CHECK_CONTENT_BINDING_REQUIRED',
      )
      const current = await artifactSnapshots(config, workspace, state, stageId, types)
      invariant(
        bound.length === current.length
        && bound.every((item, index) => item.type === current[index].type
          && item.path === current[index].path
          && item.sha256 === current[index].sha256),
        `${checkName} 登记后绑定文档内容已变化，必须针对最新版文档重新完成评审并登记 ${checkName}。`,
        'CHECK_CONTENT_STALE',
      )
    }
  }
}

export async function assertCompletedCheckContentCurrent(config, workspace, state) {
  const completedStages = state.selected_stages.filter((id) => state.stages[id]?.status === 'completed')
  return assertCheckContentCurrent(config, workspace, state, completedStages)
}
