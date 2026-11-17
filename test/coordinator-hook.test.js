import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createWorkspace, cleanupWorkspace } from '../test-support/helpers.js'
import { createEngineContext, loadWorkspaceConfig } from '../src/workflow/config.js'
import { dispatchHook, hooksCommand } from '../src/hooks/commands.js'
import { readJson } from '../src/hooks/storage.js'
import { sessionFile } from '../src/hooks/context.js'
const exec = promisify(execFile)
const checker = process.env.COORDINATION_CHECKER
const session = 'manager'
async function fixture(t) {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const engine = await createEngineContext(), workspace = await loadWorkspaceConfig(root, engine.validators)
  const batch = path.join(root, 'docs', 'batch.yaml')
  await fs.writeFile(batch, JSON.stringify({ batch_id: 'B1', workspace: root, coordinator: { thread_id: session, host_id: 'local' },
    scope: { tasks: [{ registration_id: 'R1', feedback_id: 'T1', state: 'active', scheduling_state: 'executing' }] },
    authorization: { current_chat_approval_requests: [] } }))
  const options = { workspace: root, session, batch, checker, authorization: 'user:authorized-batch-follow-up' }
  await hooksCommand(engine, ['batch', 'bind'], options)
  // execFile has no stdin option. Use a JSON file to retain real CLI validation.
  let counter = 0
  const coordinate = async (cmd, data) => {
    const input = path.join(root, `input-${++counter}.json`)
    await fs.writeFile(input, JSON.stringify(data))
    const { stdout } = await exec('ruby', [checker, cmd, '--batch', batch, '--actor', session, '--input', input])
    return JSON.parse(stdout)
  }
  return { root, engine, workspace, options, batch, coordinate, file: sessionFile(workspace, 'codex', session) }
}
const stop = (n, message = '解释完原因。') => ({ hook_event_name: 'Stop', session_id: session, turn_id: `turn-${n}`, last_assistant_message: message })

test('ASCII桌面环境中Ruby校验器仍能读取中文批次路径并保留真实门禁', async t => {
  const root = await createWorkspace()
  t.after(() => cleanupWorkspace(root))
  const directory = path.join(root, 'docs', '批次')
  await fs.mkdir(directory)
  const batch = path.join(directory, '批次配置.yaml')
  await fs.writeFile(batch, JSON.stringify({ batch_id: 'B1', workspace: root, coordinator: { thread_id: session } }))
  await fs.writeFile(path.join(directory, '中文路径.json'), JSON.stringify({ value: '已核验' }))
  const legacyChecker = path.join(root, 'legacy-checker.rb')
  // Deliberately omit the newer checker's encoding normalization: the Runtime
  // must also work with existing Ruby checkers under an ASCII desktop locale.
  await fs.writeFile(legacyChecker, `require 'json'
require 'optparse'
command = ARGV.shift
options = {}
OptionParser.new do |parser|
  parser.on('--batch PATH') { |v| options[:batch] = v }
  parser.on('--actor ID') { |v| options[:actor] = v }
  parser.on('--input PATH') { |v| options[:input] = v }
end.parse!
file = File.join(File.dirname(options.fetch(:batch)), '中文路径.json')
raise 'invalid contents' unless JSON.parse(File.read(file))['value'] == '已核验'
JSON.parse(STDIN.read)
puts JSON.generate(ok: true, allow_stop: false, findings: ['business_gate_still_closed'])
`)
  const script = `
    import { createEngineContext, loadWorkspaceConfig } from './src/workflow/config.js'
    import { hooksCommand, dispatchHook } from './src/hooks/commands.js'
    const [root, checker, batch] = process.argv.slice(1)
    const engine = await createEngineContext()
    const workspace = await loadWorkspaceConfig(root, engine.validators)
    await hooksCommand(engine, ['batch', 'bind'], { workspace: root, session: 'manager', batch, checker, authorization: 'test:authorized' })
    const reply = await dispatchHook(engine, workspace, { hook_event_name: 'UserPromptSubmit', session_id: 'manager', prompt: '继续核验' })
    const stop = await dispatchHook(engine, workspace, { hook_event_name: 'Stop', session_id: 'manager', turn_id: 'test-stop' })
    console.log(JSON.stringify({ reply, stop }))
  `
  for (const locale of ['C', '']) {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script, root, legacyChecker, batch], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, LANG: locale, LC_ALL: locale, LC_CTYPE: 'C' },
    })
    const result = JSON.parse(stdout)
    assert.doesNotMatch(JSON.stringify(result.reply), /批次协调检查失败/)
    assert.equal(result.stop.decision, 'block')
    assert.match(result.stop.reason, /business_gate_still_closed/)
    assert.doesNotMatch(result.stop.reason, /CHECK_FAILED|校验不可用/)
  }
})

test('batch Hook与真实协调脚本：新回复使旧等待失效，呈现修订请求后才放行', { skip: !checker }, async t => {
  const f = await fixture(t)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: '为什么需要我配置？' })
  const saved = await readJson(f.file)
  assert.equal(saved.role, 'coordinator'); assert.ok(saved.reply_ref)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, 'block')
  const request = { request_id: 'Q2', version: 'v1', scope: '合法恢复路径', task_id: 'R1', status: 'awaiting_reply',
    reply_ref: saved.reply_ref, question: '推荐人工添加，是否采用？', options: ['人工添加', '暂缓'], recommendation: '人工添加',
    analysis: { cause: '工具路径限制', attempts: '已核对可用接口', gap: '无修改接口', evidence_ref: 'tool:denial' },
    path_check: { result: 'verified', evidence_ref: 'docs:project-settings' } }
  await f.coordinate('record-request', { request })
  await f.coordinate('present-request', { request_id: 'Q2', version: 'v1', delivery: { notification_surface: 'current_chat', notification_state: 'current_chat_question_presented', notification_tool: 'request_user_input_async', notification_tool_accepted: true, notification_presented_at: new Date().toISOString() } })
  await f.coordinate('handle-reply', { reply_ref: saved.reply_ref, disposition: 'reasked', request_id: 'Q2', evidence_ref: 'presented:Q2' })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(3))).decision, undefined)
  assert.equal((await fs.readdir(path.join(f.root, '.harness', 'tasks'))).length, 0)
  const projection = JSON.parse(await fs.readFile(path.join(f.root, 'docs', '协调投影.json')))
  assert.deepEqual(projection.decisions, {})
})

test('批次纠正有预算、重复Stop去重，自动提示不被误记为用户回复', { skip: !checker }, async t => {
  const f = await fixture(t)
  const first = await dispatchHook(f.engine, f.workspace, stop(1))
  assert.equal(first.decision, 'block')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, undefined)
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: first.reason })
  assert.equal((await readJson(f.file)).reply_ref, undefined)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, 'block')
  const last = await dispatchHook(f.engine, f.workspace, stop(3))
  assert.equal(last.decision, undefined); assert.match(last.systemMessage, /预算/)
  await hooksCommand(f.engine, ['batch', 'resume'], f.options)
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(4))).decision, undefined)
})

test('用户Interrupt优先、fork会话不继承批次，不能用绑定改变总控身份', { skip: !checker }, async t => {
  const f = await fixture(t)
  assert.deepEqual(await dispatchHook(f.engine, f.workspace, { ...stop(1), session_id: 'fork' }), {})
  await assert.rejects(hooksCommand(f.engine, ['batch', 'bind'], { ...f.options, session: 'fork' }), { code: 'HOOK_BATCH_INVALID' })
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'Interrupt', session_id: session })
  assert.deepEqual(await dispatchHook(f.engine, f.workspace, stop(2)), {})
})

test('校验器故障不会当作可停止，仍有有界纠正和明确告警', { skip: !checker }, async t => {
  const f = await fixture(t)
  const data = await readJson(f.file); data.checker = path.join(f.root, 'missing.rb')
  await fs.writeFile(f.file, JSON.stringify(data))
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, 'block')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, 'block')
  assert.match((await dispatchHook(f.engine, f.workspace, stop(3))).systemMessage, /校验不可用/)
})


test('新输入去重、用户明确暂停可结束；观察过期会被拒绝', { skip: !checker }, async t => {
  const f = await fixture(t)
  const prompt = { hook_event_name: 'UserPromptSubmit', session_id: session, turn_id: 'user-1', prompt: '暂停这批任务' }
  await dispatchHook(f.engine, f.workspace, prompt)
  const first = await readJson(f.file)
  await dispatchHook(f.engine, f.workspace, prompt)
  assert.equal((await readJson(f.file)).reply_ref, first.reply_ref)
  await f.coordinate('handle-reply', { reply_ref: first.reply_ref, disposition: 'paused', user_pause: true, evidence_ref: 'user:pause' })
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(2))).decision, undefined)
  const file = path.join(f.root, 'observations.json')
  await fs.writeFile(file, JSON.stringify({ observed_at: '2020-01-01T00:00:00Z', observations: { polls: [] } }))
  await assert.rejects(hooksCommand(f.engine, ['batch', 'observe'], { ...f.options, 'observations-file': file }), { code: 'HOOK_OBSERVATION_INVALID' })
})


test('显式暂停后新输入不自动恢复；context/status不改会话文件', { skip: !checker }, async t => {
  const f = await fixture(t)
  await hooksCommand(f.engine, ['batch', 'pause'], { ...f.options, reason: 'user:explicit-pause' })
  const before = await fs.readFile(f.file, 'utf8')
  await hooksCommand(f.engine, ['batch', 'status'], f.options)
  await hooksCommand(f.engine, ['batch', 'context'], f.options)
  assert.equal(await fs.readFile(f.file, 'utf8'), before)
  await dispatchHook(f.engine, f.workspace, { hook_event_name: 'UserPromptSubmit', session_id: session, prompt: '目前什么进展' })
  assert.equal((await readJson(f.file)).mode, 'paused')
  assert.equal((await dispatchHook(f.engine, f.workspace, stop(1))).decision, undefined)
})
