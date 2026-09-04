#!/usr/bin/env node

import { handleCliError, run } from '../src/cli/main.js'

try {
  process.exitCode = await run(process.argv.slice(2))
} catch (error) {
  process.exitCode = handleCliError(error)
}
