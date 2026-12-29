import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'

const execFileAsync = promisify(execFile)
export const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const CLI = path.join(TOOL_ROOT, 'bin', 'dev-harness.mjs')
export const BASIC_PRESET = path.join(TOOL_ROOT, 'test', 'fixtures', 'basic-preset')

const BASIC_PRODUCTS = `schema_version: 1
products:
  web-app:
    name: Web application
    repositories: [web, api]
  api-service:
    name: API service
    repositories: [api]
`

export async function createWorkspace({
  presetSource = BASIC_PRESET,
  products = BASIC_PRODUCTS,
  repositories = ['web', 'api'],
  repositoryReviewSkills = {},
} = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'project-harness-test-'))
  const harnessDirectory = path.join(root, '.harness')
  const presetDirectory = path.join(harnessDirectory, 'preset')
  await fs.mkdir(path.join(harnessDirectory, 'tasks'), { recursive: true })
  await fs.mkdir(path.join(root, 'docs'), { recursive: true })
  await Promise.all(repositories.map((name) => fs.mkdir(path.join(root, name), { recursive: true })))
  await fs.cp(presetSource, presetDirectory, { recursive: true })
  await fs.writeFile(path.join(harnessDirectory, 'products.yaml'), products)

  const repositoryYaml = repositories.map((name) => `  ${name}: ./${name}`).join('\n')
  const settingsEntries = Object.entries(repositoryReviewSkills)
  const repositorySettingsYaml = settingsEntries.length === 0
    ? ''
    : `repository_settings:\n${settingsEntries.map(([name, skills]) => `  ${name}:\n    review_skills:\n${skills.map((skill) => `      - ${skill}`).join('\n')}`).join('\n')}\n`
  await fs.writeFile(path.join(harnessDirectory, 'workspace.yaml'), `schema_version: 2
workspace: test-workspace
runtime:
  home: ${JSON.stringify(TOOL_ROOT)}
adapter:
  type: test-agent
preset:
  path: ./.harness/preset
products_file: ./.harness/products.yaml
task_store: ./.harness/tasks
document_store: ./docs
repositories:
${repositoryYaml}
${repositorySettingsYaml}
`)
  return root
}

export async function runCli(root, args, { expectFailure = false, env = {} } = {}) {
  try {
    const result = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd: root,
      env: {
        ...process.env,
        CODEX_HOME: path.join(root, '.test-codex-home'),
        HARNESS_REVIEW_ENGINE_CLI: 'disabled',
        HARNESS_TITLE_SYNC: 'disabled',
        ...env,
      },
      maxBuffer: 1024 * 1024,
    })
    if (expectFailure) throw new Error(`命令本应失败但成功：${args.join(' ')}`)
    return { ...result, code: 0 }
  } catch (error) {
    if (!expectFailure) throw error
    return {
      stdout: error.stdout ?? '',
      stderr: error.stderr ?? '',
      code: error.code,
    }
  }
}

export async function cleanupWorkspace(root) {
  await fs.rm(root, { recursive: true, force: true })
}
