import { parseArgs } from './args.js'
import {
  approveCommand,
  bindPresetCommand,
  blockCommand,
  completeStageCommand,
  initCommand,
  migratePresetCommand,
  printResult,
  presetStatusCommand,
  rebuildCommand,
  recordArtifactCommand,
  recordCheckCommand,
  reviewConfigCommand,
  requireApprovalCommand,
  skipStageCommand,
  startStageCommand,
  stageContractCommand,
  statusCommand,
  traceCommand,
  unblockCommand,
  validateCommand,
} from './commands.js'
import { workspaceInitCommand } from '../workspace/init.js'
import { createEngineContext, loadRuntimeConfig, loadWorkspaceConfig } from '../workflow/config.js'
import { findWorkspaceRoot } from '../workspace/paths.js'
import { HarnessError } from '../errors.js'

const HELP = `Project Dev Harness

用法：dev-harness <command> [arguments] [options]

命令：
  setup [--workspace <path>] [--preset <name|path>] [高级选项]
  workspace-init --workspace <path> --preset <name|path> [--name <name>]
                 [--adapter codex] [--repository <id=path> ...]
                 [--product <id>] [--product-name <name>] [--no-agents]
  init <task> --name <name> --product <product> --profile <profile>
  status <task>
  start-stage <task> <stage>
  complete-stage <task> <stage>
  skip-stage <task> <stage> --reason <reason>
  block <task> <stage> --reason <reason>
  unblock <task> <blocker-id> [--note <note>]
  require-approval <task> <name> --reason <reason> [--scope <stage>]
  approve <task> <name> --actor user [--note <note>]
  record-artifact <task> <type> <value> --stage <stage> --kind path|url|text
  record-check <task> <name> --stage <stage> --result passed|failed
  review-config <task> [--stage <stage>]
  validate <task>
  trace <task>
  rebuild <task>
  preset-status [<task>]
  stage-contract <stage>
  bind-preset <task> --actor user [--note <note>]
  migrate-preset <task> --actor user --note <note>

通用选项：
  --workspace <path>  指定包含 .harness/workspace.yaml 的工作空间
  --actor <actor>     user、cli、agent:<adapter> 或兼容的旧 Actor 标识
  --json              输出 JSON
  --help              显示帮助
`

const COMMANDS = {
  init: initCommand,
  status: statusCommand,
  'start-stage': startStageCommand,
  'complete-stage': completeStageCommand,
  'skip-stage': skipStageCommand,
  block: blockCommand,
  unblock: unblockCommand,
  'require-approval': requireApprovalCommand,
  approve: approveCommand,
  'record-artifact': recordArtifactCommand,
  'record-check': recordCheckCommand,
  'review-config': reviewConfigCommand,
  validate: validateCommand,
  trace: traceCommand,
  rebuild: rebuildCommand,
  'preset-status': presetStatusCommand,
  'stage-contract': stageContractCommand,
  'bind-preset': bindPresetCommand,
  'migrate-preset': migratePresetCommand,
}

export async function run(argv, environment = {}) {
  if (argv.length === 0 || argv.includes('--help')) {
    process.stdout.write(HELP)
    return 0
  }
  const parsed = parseArgs(argv)
  if (!parsed.command || parsed.command === 'help' || parsed.options.help) {
    process.stdout.write(HELP)
    return 0
  }

  const handler = COMMANDS[parsed.command]
  const engine = await createEngineContext()
  if (parsed.command === 'workspace-init' || parsed.command === 'setup') {
    const result = await workspaceInitCommand({
      toolRoot: engine.toolRoot,
      validators: engine.validators,
      cwd: environment.cwd ?? process.cwd(),
    }, parsed.positional, parsed.options)
    printResult(result, { json: Boolean(parsed.options.json) })
    return 0
  }
  if (!handler) throw new HarnessError(`未知命令：${parsed.command}\n\n${HELP}`, 'CLI_COMMAND_UNKNOWN')

  const workspaceRoot = await findWorkspaceRoot(
    environment.cwd ?? process.cwd(),
    parsed.options.workspace ? String(parsed.options.workspace) : null,
  )
  const workspace = await loadWorkspaceConfig(workspaceRoot, engine.validators)
  const config = await loadRuntimeConfig(engine, workspace)
  const result = await handler({ config, workspace }, parsed.positional, parsed.options)
  printResult(result, { json: Boolean(parsed.options.json) })
  return 0
}

export function handleCliError(error) {
  if (error instanceof HarnessError) {
    process.stderr.write(`[${error.code}] ${error.message}\n`)
    return 2
  }
  process.stderr.write(`${error.stack ?? error.message ?? String(error)}\n`)
  return 1
}
