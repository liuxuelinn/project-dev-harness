import { isDeepStrictEqual } from 'node:util'
import { invariant } from '../errors.js'

/** Replayable target graph; never infer stages from today's preset on a read. */
export function migrateProfileState(state, payload) {
  invariant(typeof payload.profile_name === 'string' && payload.profile_name.length > 0,
    '迁移画像名称无效。', 'PROFILE_MIGRATION_INVALID')
  invariant(payload.profile === state.profile, '迁移不能更换任务画像。', 'PROFILE_MIGRATION_INVALID')
  invariant(Array.isArray(payload.all_stages) && payload.all_stages.length > 0,
    '迁移缺少阶段定义。', 'PROFILE_MIGRATION_INVALID')
  invariant(payload.all_stages.every(stage => stage && typeof stage.id === 'string'
    && stage.id.length > 0 && typeof stage.name === 'string' && stage.name.length > 0),
  '迁移阶段定义无效。', 'PROFILE_MIGRATION_INVALID')
  const order = payload.all_stages.map(stage => stage.id)
  const selected = payload.selected_stages
  invariant(new Set(order).size === order.length && Array.isArray(selected)
    && new Set(selected).size === selected.length && selected.every(id => order.includes(id)),
  '迁移阶段包含重复或未知ID。', 'PROFILE_MIGRATION_INVALID')
  invariant(isDeepStrictEqual(order.filter(id => selected.includes(id)), selected),
    '迁移画像阶段顺序与Preset不一致。', 'PROFILE_MIGRATION_INVALID')
  invariant(isDeepStrictEqual(order.filter(id => state.stage_order.includes(id)), state.stage_order),
    '迁移不能删除或重排已有阶段；请先明确处理历史阶段。', 'PROFILE_MIGRATION_INVALID')
  invariant(state.stage_order.every(id => state.stages[id].selected === selected.includes(id)),
    '迁移不能自动改变已有阶段的选择或跳过决定。', 'PROFILE_MIGRATION_INVALID')
  const added = selected.filter(id => !state.stages[id])
  invariant(state.status !== 'completed' || added.length === 0,
    '已完成任务不能自动插入待执行阶段。', 'PROFILE_MIGRATION_UNSAFE')
  for (const id of added) {
    const later = order.slice(order.indexOf(id) + 1)
    invariant(!later.some(existing => ['in_progress', 'completed'].includes(state.stages[existing]?.status)),
      `新增阶段 ${id} 位于已开始或已完成阶段之前，不能自动迁移。`, 'PROFILE_MIGRATION_UNSAFE')
  }
  const stages = Object.fromEntries(payload.all_stages.map(stage => [stage.id,
    state.stages[stage.id]
      ? { ...state.stages[stage.id], name: stage.name }
      : { name: stage.name, selected: selected.includes(stage.id), status: 'pending',
        started_at: null, completed_at: null, skipped_at: null, skip_reason: null },
  ]))
  return { profile_name: payload.profile_name, stage_order: order, selected_stages: [...selected], stages }
}

export function profileMigrationChanged(state, migrated) {
  return Object.entries(migrated).some(([key, value]) => !isDeepStrictEqual(state[key], value))
}
