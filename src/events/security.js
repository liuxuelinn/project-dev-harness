import { HarnessError } from '../errors.js'

const SENSITIVE_KEY = /(?:api[_-]?key|password|passwd|secret|access[_-]?token|refresh[_-]?token|authorization|cookie|otp|verification[_-]?code|chain[_-]?of[_-]?thought|system[_-]?prompt|raw[_-]?(?:output|log))/i
const SENSITIVE_VALUE = /(?:\bBearer\s+[A-Za-z0-9._~+\/-]+=*|\bsk-[A-Za-z0-9_-]{8,})/i

export function assertSafePayload(value, path = 'payload') {
  if (value === null || value === undefined) return

  if (typeof value === 'string') {
    if (SENSITIVE_VALUE.test(value)) {
      throw new HarnessError(`${path} 疑似包含密钥或认证信息，拒绝写入事件。`, 'SENSITIVE_EVENT_DATA')
    }
    return
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => assertSafePayload(item, `${path}[${index}]`))
    return
  }

  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (SENSITIVE_KEY.test(key)) {
        throw new HarnessError(`${path}.${key} 是禁止写入事件的敏感字段。`, 'SENSITIVE_EVENT_FIELD')
      }
      assertSafePayload(child, `${path}.${key}`)
    }
  }
}
