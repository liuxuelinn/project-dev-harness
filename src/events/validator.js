import fs from 'node:fs/promises'
import path from 'node:path'
import Ajv2020 from 'ajv/dist/2020.js'
import { HarnessError } from '../errors.js'

function isUuid(value) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function isDateTime(value) {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value))
}

export async function createValidators(toolRoot) {
  const ajv = new Ajv2020({
    allErrors: true,
    strict: false,
    formats: {
      uuid: { type: 'string', validate: isUuid },
      'date-time': { type: 'string', validate: isDateTime },
    },
  })

  async function loadSchema(name) {
    const source = await fs.readFile(path.join(toolRoot, 'schemas', name), 'utf8')
    return JSON.parse(source)
  }

  const event = ajv.compile(await loadSchema('event.schema.json'))
  const workflow = ajv.compile(await loadSchema('workflow.schema.json'))
  const workspace = ajv.compile(await loadSchema('workspace.schema.json'))
  const preset = ajv.compile(await loadSchema('preset.schema.json'))
  const products = ajv.compile(await loadSchema('products.schema.json'))
  const evidenceCatalog = ajv.compile(await loadSchema('evidence-catalog.schema.json'))
  const skillMap = ajv.compile(await loadSchema('skill-map.schema.json'))

  function assert(validate, value, label) {
    if (validate(value)) return
    const details = validate.errors
      ?.map((error) => `${error.instancePath || '/'} ${error.message}`)
      .join('; ')
    throw new HarnessError(`${label} 校验失败：${details}`, 'SCHEMA_VALIDATION_FAILED')
  }

  return {
    assertEvent: (value) => assert(event, value, '事件'),
    assertWorkflow: (value) => assert(workflow, value, '阶段配置'),
    assertWorkspace: (value) => assert(workspace, value, '工作空间配置'),
    assertPreset: (value) => assert(preset, value, 'Preset 配置'),
    assertProducts: (value) => assert(products, value, '产品配置'),
    assertEvidenceCatalog: (value) => assert(evidenceCatalog, value, '证据目录'),
    assertSkillMap: (value) => assert(skillMap, value, 'Skill Map'),
  }
}
