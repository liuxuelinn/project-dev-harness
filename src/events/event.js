import { randomUUID } from 'node:crypto'
import { assertSafePayload } from './security.js'

export function createEvent({ taskId, type, payload = {}, actor = 'cli', occurredAt = new Date() }) {
  assertSafePayload(payload)
  return {
    schema_version: 1,
    event_id: randomUUID(),
    task_id: taskId,
    occurred_at: occurredAt.toISOString(),
    actor,
    type,
    payload,
  }
}
