import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const read = name => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))

test('market proof binds the submitter to the package owner and repository', () => {
  const repository = 'https://github.com/yuzigewmy/skypilot'
  const pkg = read('package.json')
  assert.equal(pkg.name, '@yuzigewmy/skypilot')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  const release = read('native-release.json')
  assert.equal(pkg.version, release.version)
  assert.equal(release.signing, 'adhoc-owner')
  assert.equal(release.hostPolicy, 'device-owner-v1')
  assert.equal(pkg.repository.url, repository)
  assert.deepEqual(read('agh.market.json'), { repository, submitters: [96230222] })
})

test('the reviewed backend row declares a host-rendered sidebar entry', () => {
  const pkg = read('package.json')
  assert.deepEqual(pkg.engines, { node: '>=24.10', agh: '*' })
  assert.equal(pkg.exports['.'], './dist/index.mjs')
  assert.deepEqual(pkg.agnes.provides, ['service', 'ui'])
  assert.equal(pkg.agnes.clientDescriptors, undefined)
  assert.equal(pkg.agnes.plugins.length, 1)
  const [row] = pkg.agnes.plugins
  assert.equal(row.id, 'ext:yuzigewmy.skypilot/main')
  assert.equal(row.export, 'main')
  assert.equal(row.apiRange, '^5.33.0')
  assert.equal(row.runtime, 'in-process')
  assert.equal(row.default, false)
  assert.equal(row.uiEntries.length, 1)
  const [entry] = row.uiEntries
  assert.equal(entry.id, 'desktop-companion')
  assert.equal(entry.placement, 'sidebar')
  assert.deepEqual(entry.title, { en: 'Skypilot', 'zh-CN': 'Skypilot' })
  assert.equal(pkg.agnes.metadata.displayName, 'Skypilot')
  assert.equal(pkg.agnes.metadata.locales['zh-CN'].displayName, 'Skypilot')
  assert.match(entry.markdown.en, /update AGH Desktop/i)
  assert.match(entry.markdown['zh-CN'], /更新 AGH 桌面版/)
})

test('the profile manager declares all six AGH services separately from companion actions', () => {
  const [row] = read('package.json').agnes.plugins
  const { store, managedServices, services } = row.capabilities
  assert.equal(store, true)
  assert.equal(managedServices.length, 1)
  const [manager] = managedServices
  assert.equal(manager.id, 'skypilot')
  assert.equal(manager.scope, 'profile')
  assert.equal(manager.artifact.kind, 'in-process')
  assert.deepEqual(manager.listeners, [])
  const builtin = ['status', 'configuration', 'check', 'retry', 'reconcile', 'configure']
    .map(method => `skypilot.${method}`)
  assert.deepEqual(row.services, [
    'skypilot.companion.status', 'skypilot.companion.attest', 'skypilot.launch', 'skypilot.stop',
    'skypilot.models.catalog', 'skypilot.config.get', 'skypilot.config.save', 'skypilot.test.live', 'skypilot.test.cua',
  ])
  assert.deepEqual(services.map(service => service.name).sort(), [...builtin, ...row.services].sort())
  for (const service of services) {
    assert.equal(service.scope, 'profile')
    if (service.name !== 'skypilot.config.save')
      assert.deepEqual(service.inputSchema, { type: 'object', properties: {}, additionalProperties: false })
    assert.ok(service.timeoutMs > 0 && service.timeoutMs <= 30000)
    if (service.kind === 'effect') assert.equal(service.effectPolicy.replay, 'never')
  }
  const kinds = row.services.map(name => services.find(service => service.name === name).kind)
  assert.deepEqual(kinds, ['query', 'query', 'effect', 'effect', 'query', 'query', 'effect', 'effect', 'effect'])
  const save = services.find(service => service.name === 'skypilot.config.save').inputSchema
  const get = services.find(service => service.name === 'skypilot.config.get').outputSchema
  for (const schema of [save, get]) {
    assert.equal(schema.additionalProperties, false)
    assert.deepEqual(Object.keys(schema.properties.reuse.properties), ['route', 'model', 'thinking'])
    for (const field of ['live', 'reuse', 'manual']) assert.equal(schema.properties[field].additionalProperties, false)
    assert.ok(!JSON.stringify(schema).includes('apiKey'))
  }
  for (const field of ['live', 'manual']) {
    assert.ok(!save.properties[field].required.includes('keyRef'))
    assert.ok(save.properties[field].properties.keyRef.pattern)
    assert.ok(get.properties[field].required.includes('hasKey'))
  }
  assert.ok(!JSON.stringify(get).includes('keyRef'))
  const status = services.find(service => service.name === 'skypilot.companion.status').outputSchema
  assert.deepEqual(Object.keys(status.properties), ['supported', 'configured', 'running'])
  const attest = services.find(service => service.name === 'skypilot.companion.attest').outputSchema
  assert.deepEqual(attest.properties, { digest: { type: 'string', pattern: '^[a-f0-9]{64}$' } })
  assert.deepEqual(attest.required, ['digest'])
  assert.equal(attest.additionalProperties, false)
})

test('advertises manual off only in the reviewed configuration schemas', () => {
  const [row] = read('package.json').agnes.plugins
  const { services } = row.capabilities
  const get = services.find(service => service.name === 'skypilot.config.get').outputSchema
  const save = services.find(service => service.name === 'skypilot.config.save').inputSchema
  const efforts = ['low', 'medium', 'high', 'off']
  assert.deepEqual(get.properties.manual.properties.reasoningEffort.enum, efforts)
  assert.deepEqual(get.properties.profiles.properties.manual.items.properties.reasoningEffort.enum, efforts)
  assert.deepEqual(save.properties.manual.properties.reasoningEffort.enum, efforts)
  assert.deepEqual(get.properties.manualOffTargets, {
    type: 'array',
    items: {
      type: 'object',
      properties: {
        baseUrls: { type: 'array', items: { type: 'string', maxLength: 2048 } },
        models: { type: 'array', items: { type: 'string', maxLength: 256 } },
      },
      required: ['baseUrls', 'models'],
      additionalProperties: false,
    },
  })
  assert.deepEqual(get.required, ['revision', 'mode', 'live', 'reuse', 'manual'])
  assert.equal(save.properties.manualOffTargets, undefined)
  assert.equal(save.additionalProperties, false)
})
