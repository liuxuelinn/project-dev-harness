import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEngineContext, loadRuntimeConfig } from '../src/workflow/config.js'
import { isTestEnvironmentWriteLoopGateEnabled, verifyTestEnvironmentGate } from '../src/workflow/test-environment-gate.js'

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PRESET_431 = path.join(TOOL_ROOT, 'presets', 'senguo-4.3.1')

test('senguo-4.3.1 preset loads cleanly and enables write-loop gate on S4.test_environment', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'harness-preset-431-'))
  try {
    const productsPath = path.join(tmpRoot, 'products.yaml')
    await fs.writeFile(
      productsPath,
      'schema_version: 1\nproducts:\n  pf:\n    name: 批发\n    repositories:\n      - pf-backend\n',
      'utf8',
    )
    const engine = await createEngineContext(TOOL_ROOT)
    const config = await loadRuntimeConfig(engine, {
      runtimeHome: TOOL_ROOT,
      presetPath: PRESET_431,
      productsFile: productsPath,
    })
    assert.equal(config.preset.id, 'senguo')
    assert.equal(config.preset.version, '4.3.1')
    assert.equal(isTestEnvironmentWriteLoopGateEnabled(config), true)
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true })
  }
})

const config431 = {
  evidenceCatalog: {
    checks: {
      test_environment: {
        description: '必须显式声明写库闭环状态：write_loop=executed 或 write_loop=not_applicable。',
      },
    },
  },
}

const config430 = {
  evidenceCatalog: {
    checks: {
      test_environment: {
        description: '主流程与核心边界/回归已完成闭环验证并留存证据；登记 summary 须标明验证环境（local 或 test-env）。',
      },
    },
  },
}

test('write-loop gate is enabled for senguo-4.3.1+ and disabled for legacy presets', () => {
  assert.equal(isTestEnvironmentWriteLoopGateEnabled(config431), true)
  assert.equal(isTestEnvironmentWriteLoopGateEnabled(config430), false)
  assert.equal(
    verifyTestEnvironmentGate({
      config: config430,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; 仅做基础回归' },
    }),
    null,
  )
})

test('write-loop gate rejects missing, dangling, duplicate, or conflicting write_loop flags', () => {
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; 页面只读检查通过' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: true },
    }),
    err => err.code === 'CLI_OPTION_INVALID',
  )
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: ['a', 'b'] },
    }),
    err => err.code === 'CLI_OPTION_INVALID',
  )
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; write_loop=not_applicable; id=1' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_CONFLICT',
  )
})

test('write-loop gate rejects anti-pollution excuses in BOTH executed and not_applicable modes', () => {
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=not_applicable; 为避免污染测试数据未执行真实写库' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; 为避免污染测试数据跳过写库，新建单号108未落库' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_REQUIRED',
  )
})

test('write-loop gate rejects pseudo write-loop claims and bare verbs without persistence/ID evidence', () => {
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; 仅查看新建表单与提交按钮展示，未实际保存' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; 本次修改仅涉及列表切换，查询通过' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )
})

test('write-loop gate passes valid write_loop=executed (including snake_case/camelCase/full-width IDs) and pure read-only not_applicable', () => {
  for (const summary of [
    'environment=local; write_loop=executed; 新建质检单ID=108→提交→分享→作废持久化核对通过',
    'environment=local; write_loop=executed; POST /api/order -> 200, order_id=108',
    'environment=local; write_loop=executed; recordId=99',
    'environment=local; write_loop=executed; 订单id：CG20261218001',
    'environment=local; write_loop=executed; 模板启停切换并回读一致',
  ]) {
    assert.deepEqual(
      verifyTestEnvironmentGate({
        config: config431,
        stage: 'S4',
        name: 'test_environment',
        result: 'passed',
        options: { summary },
      }),
      { mode: 'executed' },
    )
  }
  assert.deepEqual(
    verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=not_applicable; 本次仅做只读列表查询展示优化，无写接口变更' },
    }),
    { mode: 'not_applicable' },
  )
})
