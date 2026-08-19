export class HarnessError extends Error {
  constructor(message, code = 'HARNESS_ERROR') {
    super(message)
    this.name = 'HarnessError'
    this.code = code
  }
}

export function invariant(condition, message, code) {
  if (!condition) throw new HarnessError(message, code)
}
