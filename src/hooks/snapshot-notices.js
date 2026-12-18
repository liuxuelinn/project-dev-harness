import { isDeepStrictEqual } from 'node:util'
import { changedRepositories, fingerprints } from './evidence.js'

// Use the bound stage contract. Stage numbers differ across workflow versions.
export function inAcceptance({ state, config, presetValid, projectionMatches }) {
  if (!presetValid || !projectionMatches || state.status !== 'active') return false
  const stage = config.stages.find(({ id }) => id === state.current_stage)
  const checks = stage?.required_checks ?? []
  const artifacts = stage?.required_artifacts ?? []
  if (checks.includes('delivery') || checks.includes('final_code_review') || artifacts.includes('master_mr')) return false
  return checks.some(name => ['main_flow_test', 'test_environment', 'visual_acceptance'].includes(name))
    || artifacts.includes('solution_document')
}

// Keep review and test baselines independent, even when both use the same checkout.
// Only share observations for identical repository IDs and paths in this call.
async function observe(workspace, snapshots) {
  const cache = new Map()
  const drift = {}
  for (const snapshot of Object.values(snapshots ?? {})) {
    const paths = JSON.stringify(snapshot.repositories)
    if (!cache.has(paths)) cache.set(paths, await fingerprints(workspace, snapshot.repositories))
    const current = cache.get(paths)
    const changed = []
    const unavailable = []
    for (const id of changedRepositories(snapshot.fingerprints, current)) {
      if (snapshot.fingerprints[id].complete && current[id]?.complete) changed.push(id)
      else unavailable.push(id)
    }
    drift[snapshot.label] = { changed, unavailable }
  }
  return drift
}

function scopes(drift, field) {
  const review = drift.review?.[field]?.join(', ')
  const test = drift.test?.[field]?.join(', ')
  if (review && review === test) return `审查和测试（${review}）`
  return [review && `审查（${review}）`, test && `测试（${test}）`].filter(Boolean).join('、')
}

// Explicit context queries always compare live code, without consuming notifications.
export async function snapshotContext(workspace, saved) {
  const drift = await observe(workspace, saved.snapshots)
  const changed = scopes(drift, 'changed')
  const unavailable = scopes(drift, 'unavailable')
  return [
    unavailable && `代码摘要无法核验，请先排查${unavailable}的仓库和工作树。`,
    changed && `代码摘要有变化，涉及${changed}。验收结束后、交付前按上述范围集中补审或复验，登记真实证据后再更新对应摘要。`,
  ].filter(Boolean).join('\n')
}

export async function snapshotNotices(workspace, loaded, saved, event) {
  if (!saved.snapshots) return []
  const acceptance = inAcceptance(loaded)
  if (acceptance) saved.acceptance_notice ??= 'watching'
  // A tool can move straight from editing to final review before the first Stop.
  const leaving = !acceptance && Boolean(saved.acceptance_notice)
  if (event !== 'Stop' && !leaving) return []
  const drift = await observe(workspace, saved.snapshots)
  const messages = []
  const scope = scopes(drift, 'changed')
  let scopeChanged = false
  let unreadableChanged = false
  for (const snapshot of Object.values(saved.snapshots ?? {})) {
    const { label } = snapshot
    const { changed, unavailable } = drift[label]
    // An existing session may already have displayed the pre-upgrade warning.
    if (acceptance && changed.length && snapshot.drift_warning) saved.acceptance_notice = 'notified'
    delete snapshot.drift_warning
    if (unavailable.length && !isDeepStrictEqual(unavailable, snapshot.drift?.unavailable)) unreadableChanged = true
    if (changed.length && !isDeepStrictEqual(changed, snapshot.drift?.changed)) scopeChanged = true
    snapshot.drift = drift[label]
  }
  if (unreadableChanged) messages.push(`Harness 无法核验${scopes(drift, 'unavailable')}的代码摘要，请检查仓库和工作树。`)
  if (acceptance) {
    if (scope && saved.acceptance_notice !== 'notified') {
      messages.push(`Harness 已记录验收改动，涉及${scope}。后续变更合并提醒，验收结束后集中补审或复验。`)
      saved.acceptance_notice = 'notified'
    }
  } else {
    if (scope && (leaving || scopeChanged)) {
      messages.push(`Harness 代码摘要已变化，涉及${scope}。请按变更范围补审或复验，历史记录保留。`)
    }
    delete saved.acceptance_notice
  }
  return messages
}
