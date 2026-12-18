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

test('write-loop gate rejects missing write_loop declaration in senguo-4.3.1+', () => {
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
})

test('write-loop gate rejects anti-pollution read-only excuses even with write_loop=not_applicable', () => {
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
})

test('write-loop gate rejects empty write_loop=executed without concrete write evidence', () => {
  assert.throws(
    () => verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; 测试通过' },
    }),
    err => err.code === 'TEST_ENVIRONMENT_WRITE_LOOP_EVIDENCE_REQUIRED',
  )
})

test('write-loop gate passes when write_loop=executed with evidence or valid read-only write_loop=not_applicable without false positives', () => {
  assert.deepEqual(
    verifyTestEnvironmentGate({
      config: config431,
      stage: 'S4',
      name: 'test_environment',
      result: 'passed',
      options: { summary: 'environment=local; write_loop=executed; 新建质检单ID=108→提交→分享→作废持久化核对通过' },
    }),
    { mode: 'executed' },
  )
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
