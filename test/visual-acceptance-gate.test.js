import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { TOOL_ROOT, cleanupWorkspace, createWorkspace, runCli } from '../test-support/helpers.js'

const execFileAsync = promisify(execFile)

async function initGitRepo(dir, files) {
  await fs.mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-b', 'master'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir })
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    await fs.mkdir(path.dirname(abs), { recursive: true })
    await fs.writeFile(abs, content, 'utf8')
  }
  await execFileAsync('git', ['add', '.'], { cwd: dir })
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: dir })
}

async function advanceToS4(root, taskId) {
  await runCli(root, [
    'init', taskId,
    '--name', '视觉验收门禁测试',
    '--product', 'web-app',
    '--profile', 'standard',
    '--actor', 'agent:antigravity',
  ])
  await runCli(root, ['start-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'branch', 'feat/visual-gate', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', taskId, '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root, planRel)), { recursive: true })
  await fs.writeFile(path.join(root, planRel), '# 方案\n', 'utf8')
  await runCli(root, ['record-artifact', taskId, 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', taskId, 'plan', '--actor', 'user', '--confirm-content'])

  await runCli(root, ['start-stage', taskId, 'S3', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'code_review_report', 'https://example.com/cr', '--stage', 'S3', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'implementation', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'review_clean', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', taskId, 'S3', '--actor', 'agent:antigravity'])

  await runCli(root, ['start-stage', taskId, 'S4', '--actor', 'agent:antigravity'])
  return st.document_dir
}

test('senguo-4.0.4：visual_acceptance passed 强制要求真实截图，否则仅纯后端可标 applicability=not_applicable', async (t) => {
  const preset404 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.4')
  const root = await createWorkspace({ presetSource: preset404 })
  t.after(() => cleanupWorkspace(root))

  const docDir = await advanceToS4(root, 'BBS-99401')

  // 1. 不传 --evidence 且未标 applicability=not_applicable：必须拒收
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--summary', '口头通过', '--actor', 'agent:antigravity']),
    (err) => /VISUAL_ACCEPTANCE_EVIDENCE_REQUIRED/.test(String(err.stderr || err.message)),
  )

  // 2. 传非图片文件（如 .md）：必须拒收
  const mdRel = path.join(docDir, '验证记录.md')
  await fs.writeFile(path.join(root, mdRel), '# 验证记录\n', 'utf8')
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', mdRel, '--actor', 'agent:antigravity']),
    (err) => /VISUAL_ACCEPTANCE_EVIDENCE_INVALID/.test(String(err.stderr || err.message)),
  )

  // 3. 传不存在的截图路径：必须拒收
  const missingRel = path.join(docDir, 'screenshots', 'missing.png')
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', missingRel, '--actor', 'agent:antigravity']),
    (err) => /ARTIFACT_NOT_FOUND|VISUAL_ACCEPTANCE_EVIDENCE_INVALID/.test(String(err.stderr || err.message)),
  )

  // 4. result=failed 允许不传截图
  await runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'failed', '--summary', '页面白屏', '--actor', 'agent:antigravity'])

  // 5. 纯后端（无前端改动）标 applicability=not_applicable：放行
  await runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--summary', 'applicability=not_applicable 纯后端接口改动', '--actor', 'agent:antigravity'])

  // 6. 传入真实非空 PNG 截图：放行
  const pngRel = path.join(docDir, 'screenshots', '01-main.png')
  await fs.mkdir(path.dirname(path.join(root, pngRel)), { recursive: true })
  await fs.writeFile(path.join(root, pngRel), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  await runCli(root, ['record-check', 'BBS-99401', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngRel, '--summary', '实测通过', '--actor', 'agent:antigravity'])
})

test('senguo-4.0.4：前端仓库存在真实代码改动时，禁止用 applicability=not_applicable 绕过 visual_acceptance', async (t) => {
  const preset404 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.4')
  const root = await createWorkspace({ presetSource: preset404 })
  t.after(() => cleanupWorkspace(root))

  // createWorkspace 默认 web-app 使用 web 和 api 仓库
  const frontendDir = path.join(root, 'web')
  await initGitRepo(frontendDir, { 'package.json': '{"name":"web-app"}\n', 'src/index.ts': 'export const a = 1\n' })
  // 制造前端代码改动
  await fs.writeFile(path.join(frontendDir, 'src/index.ts'), 'export const a = 2\n', 'utf8')

  const docDir = await advanceToS4(root, 'BBS-99402')

  // 前端已改动却填 applicability=not_applicable：必须拒收
  await assert.rejects(
    () => runCli(root, ['record-check', 'BBS-99402', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--summary', 'applicability=not_applicable', '--actor', 'agent:antigravity']),
    (err) => /VISUAL_ACCEPTANCE_EVIDENCE_REQUIRED/.test(String(err.stderr || err.message)),
  )

  // 补齐真实截图后放行
  const pngRel = path.join(docDir, 'screenshots', '01-ui.png')
  await fs.mkdir(path.dirname(path.join(root, pngRel)), { recursive: true })
  await fs.writeFile(path.join(root, pngRel), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  await runCli(root, ['record-check', 'BBS-99402', 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngRel, '--summary', '浏览器实测通过', '--actor', 'agent:antigravity'])
})

test('前端仓库存在 .tsx/.vue UI 改动时，S3.implementation 强制校验 design-standard 规范核对证据', async (t) => {
  const preset404 = path.join(TOOL_ROOT, 'presets', 'senguo-4.0.4')
  const root = await createWorkspace({ presetSource: preset404 })
  t.after(() => cleanupWorkspace(root))

  const frontendDir = path.join(root, 'web')
  await initGitRepo(frontendDir, { 'package.json': '{"name":"web-app"}\n', 'src/Page.tsx': 'export const Page = () => null\n' })
  await fs.writeFile(path.join(frontendDir, 'src/Page.tsx'), 'export const Page = () => <div>ok</div>\n', 'utf8')

  const taskId = 'BBS-99403'
  await runCli(root, ['init', taskId, '--name', 'UI规范门禁测试', '--product', 'web-app', '--profile', 'standard', '--actor', 'agent:antigravity'])
  await runCli(root, ['start-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'branch', 'feat/ui-gate', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', taskId, '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root, planRel)), { recursive: true })
  await fs.writeFile(path.join(root, planRel), '# 方案（未写UI规范）\n', 'utf8')
  await runCli(root, ['record-artifact', taskId, 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', taskId, 'plan', '--actor', 'user', '--confirm-content'])

  await runCli(root, ['start-stage', taskId, 'S3', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'code_review_report', 'https://example.com/cr', '--stage', 'S3', '--kind', 'url', '--actor', 'agent:antigravity'])

  // 未声明 design-standard 时阻断
  await assert.rejects(
    () => runCli(root, ['record-check', taskId, 'implementation', '--stage', 'S3', '--result', 'passed', '--summary', '已完成前端开发', '--actor', 'agent:antigravity']),
    (err) => /UI_DESIGN_STANDARD_REQUIRED/.test(String(err.stderr || err.message)),
  )

  // 注明已核对 design-standard 后放行
  await runCli(root, ['record-check', taskId, 'implementation', '--stage', 'S3', '--result', 'passed', '--summary', '已完成开发；design-standard=projects/senguo-pf-easy-mobile.md', '--actor', 'agent:antigravity'])
})
