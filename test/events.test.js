import test from 'node:test'
import assert from 'node:assert/strict'
import { createEvent } from '../src/events/event.js'
import { projectEvents } from '../src/projector/reducer.js'

function baseEvents(taskId = 'T-1') {
  return [
    createEvent({
      taskId,
      actor: 'agent:test',
      type: 'task.created',
      payload: {
        name: 'Example task',
        product: 'web-app',
        product_name: 'Web application',
        repositories: ['web', 'api'],
        document_dir: 'docs/T-1-example-task',
      },
    }),
    createEvent({
      taskId,
      actor: 'agent:test',
      type: 'preset.bound',
      payload: {
        id: 'basic',
        name: 'Basic project workflow',
        version: '1.0.0',
        fingerprint: 'sha256:original',
      },
    }),
    createEvent({
      taskId,
      actor: 'agent:test',
      type: 'profile.selected',
      payload: {
        profile: 'docs-only',
        profile_name: 'Documentation only',
        selected_stages: ['CHECK', 'PLAN'],
        all_stages: [
          { id: 'CHECK', name: 'Environment check' },
          { id: 'PLAN', name: 'Plan' },
          { id: 'BUILD', name: 'Build' },
        ],
      },
    }),
    createEvent({ taskId, type: 'stage.skipped', payload: { stage: 'BUILD', reason: 'Documentation only' } }),
  ]
}

test('通用事件可以投影为当前阶段和 Preset', () => {
  const events = baseEvents()
  const state = projectEvents(events, 'T-1')
  assert.equal(state.current_stage, 'CHECK')
  assert.equal(state.stages.BUILD.status, 'skipped')
  assert.equal(state.preset.id, 'basic')

  events.push(createEvent({ taskId: 'T-1', actor: 'agent:test', type: 'stage.started', payload: { stage: 'CHECK' } }))
  const started = projectEvents(events, 'T-1')
  assert.equal(started.stages.CHECK.status, 'in_progress')
})

test('Preset 迁移保留历史并更新绑定', () => {
  const events = baseEvents()
  events.push(createEvent({
    taskId: 'T-1',
    actor: 'user',
    type: 'preset.migrated',
    payload: {
      id: 'basic',
      name: 'Basic project workflow',
      version: '1.1.0',
      fingerprint: 'sha256:updated',
      note: 'Approved workflow update',
    },
  }))
  const state = projectEvents(events, 'T-1')
  assert.equal(state.preset.version, '1.1.0')
  assert.equal(state.preset_migrations.length, 1)
  assert.equal(state.event_count, events.length)
})

test('投影拒绝越级阶段事件', () => {
  const events = baseEvents()
  events.push(createEvent({ taskId: 'T-1', type: 'stage.started', payload: { stage: 'PLAN' } }))
  assert.throws(() => projectEvents(events, 'T-1'), /不是当前阶段/)
})

test('事件拒绝敏感字段和密钥形态', () => {
  assert.throws(
    () => createEvent({ taskId: 'T-1', type: 'check.recorded', payload: { api_key: 'hidden' } }),
    /敏感字段/,
  )
  assert.throws(
    () => createEvent({ taskId: 'T-1', type: 'check.recorded', payload: { summary: 'sk-secretvalue123' } }),
    /密钥或认证信息/,
  )
})
