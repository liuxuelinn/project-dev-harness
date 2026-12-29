import { parseArgs } from './args.js'
import { hooksCommand } from '../hooks/commands.js'
import {
  approveCommand,
  bindPresetCommand,
  blockCommand,
  cancelCommand,
  completeStageCommand,
  initCommand,
  migratePresetCommand,
  printResult,
  presetStatusCommand,
  rebuildCommand,
  recordArtifactCommand,
  recordCheckCommand,
  recordRecoveryCommand,
  resumeCommand,
  reviewConfigCommand,
  requireApprovalCommand,
  shelveCommand,
  skipStageCommand,
  unskipStageCommand,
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
import path from 'node:path'
import { loadTask } from '../workspace/store.js'

const HELP = `Project Dev Harness

用法：dev-harness <command> [arguments] [options]

命令：
  setup [--workspace <path>] [--preset <name|path>] [高级选项]  # 自动检测全局 Hook
  workspace-init --workspace <path> --preset <name|path> [--name <name>]
                 [--adapter codex] [--repository <id=path> ...]
                 [--product <id>] [--product-name <name>] [--no-agents]
  hooks install|update|uninstall|doctor [--global] [--adapter codex|antigravity] [--target <repo-path>]
  hooks batch bind --session <session-id> --batch <config-path> --checker <coordination.rb-path> --authorization <source> [--adapter codex|antigravity]
  hooks batch context|status|observe|pause|resume --session <session-id> [--adapter codex|antigravity] [--reason <reason> | --authorization <source>]
  hooks bind <task> --session <session-id> [--adapter codex|antigravity]
  hooks unbind|context --session <session-id> [--adapter codex|antigravity]
  hooks snapshot <task> --session <session-id> --label review|test [--adapter codex|antigravity] [--repository id=path ...]
  hooks continuation enable --session <session-id> --through-stage <stage> --authorization <source> [--adapter codex|antigravity] [--max-continuations 20] [--repository id=path ...]
  hooks continuation pause|wait --session <session-id> --reason <reason> [--adapter codex|antigravity]
  hooks continuation status --session <session-id> [--adapter codex|antigravity]
  hooks dispatch --adapter codex|antigravity  # 读取 stdin 事件 JSON
  init <task> --name <name> --product <product> --profile <profile>
  status <task>
  start-stage <task> <stage>
  complete-stage <task> <stage>
  skip-stage <task> <stage> --reason <reason> --actor user --confirm-skip [--auto-skip --assessment no-ui-change|simple-existing-layout]
  unskip-stage <task> <stage> --reason <reason> --actor user --confirm-skip [--confirm-revoke-completed]
  block <task> <stage> --reason <reason>
  record-recovery <task> <stage> --result passed|failed --action <action> --summary <summary>
  unblock <task> <blocker-id> [--note <note>]
  shelve <task> --reason <reason> [--actor <actor>]
  cancel <task> --reason <reason> [--actor <actor>]
  resume <task> [--note <note>] [--actor <actor>]
  require-approval <task> <name> --reason <reason> [--scope <stage>]
  approve <task> <name> --actor user [--confirm-content] [--note <note>]
  approve <task> <name> --actor policy:auto_gate --schema-changes 0 --repos <n> --open-questions 0 --high-risk-domains none [--note <note>]
  record-artifact <task> <type> <value> --stage <stage> --kind path|url|text
  record-check <task> <name> --stage <stage> --result passed|failed [--review-run-id <run-id>] [--allow-review-fallback] [--degrade-reason <reason>] [--user-authorized-degrade]
  review-config <task> [--stage <stage>]
  validate <task>
  trace <task>
  rebuild <task>
  preset-status [<task>]
  stage-contract <stage> [--task <task>]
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
  'unskip-stage': unskipStageCommand,
  block: blockCommand,
  unblock: unblockCommand,
  shelve: shelveCommand,
  cancel: cancelCommand,
  resume: resumeCommand,
  'require-approval': requireApprovalCommand,
  approve: approveCommand,
  'record-artifact': recordArtifactCommand,
  'record-check': recordCheckCommand,
  'record-recovery': recordRecoveryCommand,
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
  if (parsed.command === 'hooks') {
    if (parsed.positional[0] === 'dispatch') {
      try {
        const result = await hooksCommand(engine, parsed.positional, parsed.options, environment)
        process.stdout.write(`${JSON.stringify(result)}\n`)
      } catch (error) {
        // Hook failures are advisory; never forge approvals or stop ordinary chat.
        if (parsed.options.adapter === 'antigravity') {
          process.stdout.write('{}\n')
        } else if (error.code === 'HOOK_SESSION_BUSY') {
          process.stdout.write(`${JSON.stringify({ systemMessage: 'Harness 等待会话锁超时，本次检查未完成。若持续出现，请检查是否有未结束的 Hook 进程。' })}\n`)
        } else {
          process.stdout.write(`${JSON.stringify({ systemMessage: `Project Dev Harness Hook 未完成：${error.code ?? 'HOOK_FAILED'}；运行 hooks doctor 排查。` })}\n`)
        }
      }
    } else {
      printResult(await hooksCommand(engine, parsed.positional, parsed.options, environment), { json: Boolean(parsed.options.json) })
    }
    return 0
  }
  if (parsed.command === 'workspace-init' || parsed.command === 'setup') {
    const result = await workspaceInitCommand({
      toolRoot: engine.toolRoot,
      validators: engine.validators,
      cwd: environment.cwd ?? process.cwd(),
      codexHome: environment.codexHome,
    }, parsed.positional, parsed.options)
    if (result.hooks?.warning) process.stderr.write(`Hook 提示：${result.hooks.warning}\n`)
    printResult(result, { json: Boolean(parsed.options.json) })
    return 0
  }
  if (!handler) throw new HarnessError(`未知命令：${parsed.command}\n\n${HELP}`, 'CLI_COMMAND_UNKNOWN')

  const workspaceRoot = await findWorkspaceRoot(
    environment.cwd ?? process.cwd(),
    parsed.options.workspace ? String(parsed.options.workspace) : null,
  )
  const workspace = await loadWorkspaceConfig(workspaceRoot, engine.validators)
  let presetPath = workspace.presetPath
  if (parsed.command === 'init' || (parsed.command === 'stage-contract' && !parsed.options.task)) {
    presetPath = parsed.options.preset
      ? path.resolve(workspaceRoot, String(parsed.options.preset))
      : workspace.newTaskPresetPath ?? presetPath
  } else if (['bind-preset', 'migrate-preset'].includes(parsed.command)) {
    if (parsed.options.preset) presetPath = path.resolve(workspaceRoot, String(parsed.options.preset))
  } else {
    const taskId = parsed.command === 'stage-contract' ? parsed.options.task : parsed.positional[0]
    if (taskId) {
      const loaded = await loadTask(workspace, String(taskId), engine.validators)
      if (loaded.state.preset?.path) presetPath = path.resolve(workspaceRoot, loaded.state.preset.path)
    }
  }
  const config = await loadRuntimeConfig(engine, { ...workspace, presetPath })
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
