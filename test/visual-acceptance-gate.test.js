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
  await runCli(root, ['record-check', taskId, 'implementation', '--stage', 'S3', '--result', 'passed', '--summary', 'design-standard=projects/web.md', '--actor', 'agent:antigravity'])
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

test('前端改动 >=3 个 UI 视图文件时，S4.visual_acceptance 强制校验独立视觉盲审与标杆对照证据；<3 个视图自动豁免', async (t) => {
  const preset433 = path.join(TOOL_ROOT, 'presets', 'senguo-4.3.3')
  const root = await createWorkspace({ presetSource: preset433 })
  t.after(() => cleanupWorkspace(root))

  const frontendDir = path.join(root, 'web')
  await initGitRepo(frontendDir, {
    'package.json': '{"name":"web-app"}\n',
    'src/views/List.tsx': 'export const List = () => null\n',
    'src/views/Detail.tsx': 'export const Detail = () => null\n',
    'src/views/Form.tsx': 'export const Form = () => null\n',
  })
  // 改动 3 个 UI 视图文件
  await fs.writeFile(path.join(frontendDir, 'src/views/List.tsx'), 'export const List = () => <div>list</div>\n', 'utf8')
  await fs.writeFile(path.join(frontendDir, 'src/views/Detail.tsx'), 'export const Detail = () => <div>detail</div>\n', 'utf8')
  await fs.writeFile(path.join(frontendDir, 'src/views/Form.tsx'), 'export const Form = () => <div>form</div>\n', 'utf8')

  const taskId = 'BBS-99404'
  await runCli(root, ['init', taskId, '--name', '多视图视觉盲审门禁测试', '--product', 'web-app', '--profile', 'standard', '--actor', 'agent:antigravity'])
  await runCli(root, ['start-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'branch', 'feat/visual-blind', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const st = JSON.parse((await runCli(root, ['status', taskId, '--json'])).stdout)
  const planRel = path.join(st.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root, planRel)), { recursive: true })
  await fs.writeFile(path.join(root, planRel), '# 方案\ndesign-standard=projects/senguo-pf-easy-mobile.md\n', 'utf8')
  await runCli(root, ['record-artifact', taskId, 'solution_plan', planRel, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', taskId, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root, ['approve', taskId, 'plan', '--actor', 'user', '--confirm-content'])

  await runCli(root, ['start-stage', taskId, 'S3', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-artifact', taskId, 'code_review_report', 'https://example.com/cr', '--stage', 'S3', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'implementation', '--stage', 'S3', '--result', 'passed', '--summary', 'design-standard=projects/senguo-pf-easy-mobile.md', '--actor', 'agent:antigravity'])
  await runCli(root, ['record-check', taskId, 'review_clean', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root, ['complete-stage', taskId, 'S3', '--actor', 'agent:antigravity'])

  await runCli(root, ['start-stage', taskId, 'S4', '--actor', 'agent:antigravity'])
  const pngRel = path.join(st.document_dir, 'screenshots', '01-full.png')
  await fs.mkdir(path.dirname(path.join(root, pngRel)), { recursive: true })
  await fs.writeFile(path.join(root, pngRel), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

  // 1. 仅传截图、缺独立视觉盲审证据：必须拒收
  await assert.rejects(
    () => runCli(root, ['record-check', taskId, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngRel, '--summary', '截图核对通过', '--actor', 'agent:antigravity']),
    (err) => /VISUAL_BLIND_REVIEW_REQUIRED/.test(String(err.stderr || err.message)),
  )

  // 2. 仅填孤立占位符、无效标杆值（含尾标点）或未修复状态：必须拒收
  for (const badSummary of [
    'visual_blind_review=passed',
    'visual_blind_review=passed, benchmark=none, blind_review_issues=0_issues',
    'visual_blind_review=passed, benchmark=none., blind_review_issues=0_issues',
    'visual_blind_review=passed, benchmark=（none）, blind_review_issues=0_issues',
    'visual_blind_review=passed, 对照方案通过, blind_review_issues=0_issues',
    'visual_blind_review=passed, benchmark=views/order/list, blind_review_issues=2_open',
  ]) {
    await assert.rejects(
      () => runCli(root, ['record-check', taskId, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngRel, '--summary', badSummary, '--actor', 'agent:antigravity']),
      (err) => /VISUAL_BLIND_REVIEW_REQUIRED/.test(String(err.stderr || err.message)),
    )
  }

  // 3. 补齐完整独立视觉盲审 + 含 open/pending 业务词的合法标杆页 + 中英文清零写法：均应放行
  for (const goodSummary of [
    'visual_blind_review=passed, benchmark=views/open-order/list, blind_review_issues=0_issues',
    'visual_blind_review：passed, benchmark=views/pending-audit/list, 无P0/P1',
    'visual_blind_review=passed, 标杆页：入库单列表/详情, P0/P1已清零',
    'visual_blind_review=passed, benchmark=views/order/list, blind_review_issues=2_fixed。',
  ]) {
    await runCli(root, [
      'record-check', taskId, 'visual_acceptance',
      '--stage', 'S4',
      '--result', 'passed',
      '--evidence', pngRel,
      '--summary', goodSummary,
      '--actor', 'agent:antigravity',
    ])
  }
})

test('S4.visual_acceptance 分级边界：2 视图+测试文件自动豁免；新建未追踪子目录与 full-stack 别名强制触发', async (t) => {
  const preset433 = path.join(TOOL_ROOT, 'presets', 'senguo-4.3.3')
  const root = await createWorkspace({ presetSource: preset433 })
  t.after(() => cleanupWorkspace(root))

  const frontendDir = path.join(root, 'web')
  await initGitRepo(frontendDir, {
    'package.json': '{"name":"web-app"}\n',
    'src/views/A.tsx': 'export const A = () => null\n',
    'src/views/B.tsx': 'export const B = () => null\n',
  })
  // 场景 A：改动 2 个 UI 视图 + 2 个测试文件 => 应豁免盲审（<3）
  await fs.writeFile(path.join(frontendDir, 'src/views/A.tsx'), 'export const A = () => <div>a</div>\n', 'utf8')
  await fs.writeFile(path.join(frontendDir, 'src/views/B.tsx'), 'export const B = () => <div>b</div>\n', 'utf8')
  await fs.mkdir(path.join(frontendDir, 'src/__tests__'), { recursive: true })
  await fs.writeFile(path.join(frontendDir, 'src/__tests__/A.test.tsx'), 'export const t1 = 1\n', 'utf8')
  await fs.writeFile(path.join(frontendDir, 'src/views/B.spec.tsx'), 'export const t2 = 2\n', 'utf8')

  const taskA = 'BBS-99405'
  const docA = await advanceToS4(root, taskA)
  const pngA = path.join(docA, 'screenshots', '01-small.png')
  await fs.mkdir(path.dirname(path.join(root, pngA)), { recursive: true })
  await fs.writeFile(path.join(root, pngA), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  await runCli(root, ['record-check', taskA, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngA, '--summary', '小改动截图自验通过', '--actor', 'agent:antigravity'])

  // 场景 B：在新建未追踪子目录（含空格路径）增加第 3 个 .tsx => 必须被 -uall 捕获并拦截
  await fs.mkdir(path.join(frontendDir, 'src/views/new feature'), { recursive: true })
  await fs.writeFile(path.join(frontendDir, 'src/views/new feature/C 页面.tsx'), 'export const C = () => <div>c</div>\n', 'utf8')
  await assert.rejects(
    () => runCli(root, ['record-check', taskA, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngA, '--summary', '小改动截图自验通过', '--actor', 'agent:antigravity']),
    (err) => /VISUAL_BLIND_REVIEW_REQUIRED/.test(String(err.stderr || err.message)),
  )

  // 场景 C：profile=full-stack（兼容别名）即使仅改 1 个视图也必须触发视觉盲审
  const root2 = await createWorkspace({ presetSource: preset433 })
  t.after(() => cleanupWorkspace(root2))
  const fe2 = path.join(root2, 'web')
  await initGitRepo(fe2, { 'package.json': '{"name":"web-app"}\n', 'src/views/Only.tsx': 'export const O = () => null\n' })
  await fs.writeFile(path.join(fe2, 'src/views/Only.tsx'), 'export const O = () => <div>1</div>\n', 'utf8')

  const taskB = 'BBS-99406'
  await runCli(root2, ['init', taskB, '--name', 'full-stack门禁测试', '--product', 'web-app', '--profile', 'full-stack', '--actor', 'agent:antigravity'])
  await runCli(root2, ['start-stage', taskB, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-artifact', taskB, 'branch', 'feat/fs-gate', '--stage', 'S1', '--kind', 'text', '--actor', 'agent:antigravity'])
  const stB = JSON.parse((await runCli(root2, ['status', taskB, '--json'])).stdout)
  const planB = path.join(stB.document_dir, '方案文档.md')
  await fs.mkdir(path.dirname(path.join(root2, planB)), { recursive: true })
  await fs.writeFile(path.join(root2, planB), '# 方案\ndesign-standard=projects/web.md\n', 'utf8')
  await runCli(root2, ['record-artifact', taskB, 'solution_plan', planB, '--stage', 'S1', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-check', taskB, 'plan_review', '--stage', 'S1', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root2, ['complete-stage', taskB, 'S1', '--actor', 'agent:antigravity'])
  await runCli(root2, ['approve', taskB, 'plan', '--actor', 'user', '--confirm-content'])

  await runCli(root2, ['start-stage', taskB, 'S2', '--actor', 'agent:antigravity'])
  const protoB = path.join(stB.document_dir, 'prototype.md')
  await fs.writeFile(path.join(root2, protoB), '# 原型\n', 'utf8')
  await runCli(root2, ['record-artifact', taskB, 'prototype_source', protoB, '--stage', 'S2', '--kind', 'path', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-check', taskB, 'prototype_review', '--stage', 'S2', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root2, ['complete-stage', taskB, 'S2', '--actor', 'agent:antigravity'])
  await runCli(root2, ['approve', taskB, 'prototype', '--actor', 'user', '--confirm-content'])

  await runCli(root2, ['start-stage', taskB, 'S3', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-artifact', taskB, 'code_review_report', 'https://example.com/cr', '--stage', 'S3', '--kind', 'url', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-check', taskB, 'implementation', '--stage', 'S3', '--result', 'passed', '--summary', 'design-standard=projects/web.md', '--actor', 'agent:antigravity'])
  await runCli(root2, ['record-check', taskB, 'review_clean', '--stage', 'S3', '--result', 'passed', '--actor', 'agent:antigravity'])
  await runCli(root2, ['complete-stage', taskB, 'S3', '--actor', 'agent:antigravity'])

  await runCli(root2, ['start-stage', taskB, 'S4', '--actor', 'agent:antigravity'])
  const pngB = path.join(stB.document_dir, 'screenshots', '01-fs.png')
  await fs.mkdir(path.dirname(path.join(root2, pngB)), { recursive: true })
  await fs.writeFile(path.join(root2, pngB), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))

  await assert.rejects(
    () => runCli(root2, ['record-check', taskB, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngB, '--summary', '单页截图通过', '--actor', 'agent:antigravity']),
    (err) => /VISUAL_BLIND_REVIEW_REQUIRED/.test(String(err.stderr || err.message)),
  )
  await runCli(root2, ['record-check', taskB, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngB, '--summary', 'visual_blind_review=passed, benchmark=views/home, blind_review_issues=0_issues', '--actor', 'agent:antigravity'])

  // 场景 D：分支已提交修改 2 个视图后在工作区 git mv 重命名其中一个，不得双计为 3 个视图
  const root3 = await createWorkspace({ presetSource: preset433 })
  t.after(() => cleanupWorkspace(root3))
  const fe3 = path.join(root3, 'web')
  await initGitRepo(fe3, {
    'package.json': '{"name":"web-app"}\n',
    'src/views/A.tsx': 'export const A = () => null\n',
    'src/views/B.tsx': 'export const B = () => null\n',
  })
  await execFileAsync('git', ['checkout', '-b', 'feat/mv-test'], { cwd: fe3 })
  await fs.writeFile(path.join(fe3, 'src/views/A.tsx'), 'export const A = () => <div>1</div>\n', 'utf8')
  await fs.writeFile(path.join(fe3, 'src/views/B.tsx'), 'export const B = () => <div>2</div>\n', 'utf8')
  await execFileAsync('git', ['add', '.'], { cwd: fe3 })
  await execFileAsync('git', ['commit', '-m', 'edit 2 views'], { cwd: fe3 })
  await execFileAsync('git', ['mv', 'src/views/A.tsx', 'src/views/A2.tsx'], { cwd: fe3 })

  const taskD = 'BBS-99407'
  const docD = await advanceToS4(root3, taskD)
  const pngD = path.join(docD, 'screenshots', '01-mv.png')
  await fs.mkdir(path.dirname(path.join(root3, pngD)), { recursive: true })
  await fs.writeFile(path.join(root3, pngD), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  await runCli(root3, ['record-check', taskD, 'visual_acceptance', '--stage', 'S4', '--result', 'passed', '--evidence', pngD, '--summary', '重命名不双计豁免通过', '--actor', 'agent:antigravity'])
})
