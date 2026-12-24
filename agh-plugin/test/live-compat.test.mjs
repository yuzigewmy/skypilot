import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }

const { tsImport } = createRequire(new URL('../../../agnes-harness/package.json', import.meta.url))('tsx/esm/api')
const host = path => tsImport('../../../agnes-harness/packages/' + path, import.meta.url)
const { prepareCompanionSave } = await host('cli/launch/companion-credentials.ts')
const { pluginStateDirectory } = await host('host-extensions/src/profile/plugin-state.ts')
const { isCompanionConfig, isCompanionSave, liveEndpoints } = await host('web/src/declarative-ui/companion-models.ts')
const { modelSettings } = await tsImport('../src/model-settings.mjs', import.meta.url)

test('AGH and SkyPilot round-trip legacy and provider-bound credentials across upgrades and rejected saves', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'skypilot-relay-'))
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))
  const profile = 'home'
  const directory = pluginStateDirectory(join(dataDir, 'companions'), profile, pkg.name)
  const store = modelSettings(directory)
  const defaults = store.read()
  const manual = { ...defaults.manual, model: 'vision' }
  const qwen = { ...defaults.live, wsUrl: 'wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime' }
  function save(live, revision, expected = 'saved') {
    const request = {
      ...defaults, mode: 'manual', revision, live,
      manual: revision ? manual : { ...manual, apiKey: 'fixture-secret-execution' },
    }
    assert.ok(isCompanionSave(request))
    const relay = prepareCompanionSave({ dataDir, profile }, 'fixture', randomUUID(), request)
    assert.doesNotMatch(JSON.stringify(relay.input), /fixture-secret|apiKey/)
    assert.equal(store.save(relay.input).action, expected)
    relay.discard()
    const config = store.config()
    assert.ok(isCompanionConfig(config))
    assert.doesNotMatch(JSON.stringify(config), /fixture-secret|apiKey|keyRef/)
    const saved = store.read()
    assert.deepEqual(readdirSync(join(directory, 'credentials')).sort(),
      [saved.live, saved.manual, ...(saved.profiles?.live ?? [])].map(entry => entry.keyRef + '.json').sort())
    assert.equal(store.credential('manual', saved.manual), 'fixture-secret-execution')
    return saved
  }

  const legacy = save({ ...qwen, apiKey: 'fixture-secret-qwen' }, 0)
  assert.equal(legacy.live.provider, undefined)
  const upgraded = save({ ...qwen, provider: 'aliyun', vadMs: 750 }, legacy.revision)
  assert.equal(upgraded.live.keyRef, legacy.live.keyRef)
  assert.equal(store.credential('live', upgraded.live), 'fixture-secret-qwen')

  const known = new Map([['aliyun', 'fixture-secret-qwen']])
  for (const [provider, model, voice] of [
    ['gemini', 'gemini-live-1', 'Puck'],
    ['volcengine', '1.3.0.0', 'zh_female_vv_jupiter_bigtts'],
    ['openai', 'gpt-realtime-mini', 'cedar'],
    ['aliyun', qwen.model, qwen.voice],
  ]) {
    const live = { provider, wsUrl: liveEndpoints[provider] ?? qwen.wsUrl, model, voice, vadMs: 600 }
    const before = store.read()
    const change = { ...live, apiKey: 'fixture-secret-' + provider }
    assert.deepEqual(save(change, before.revision - 1, 'conflict'), before)
    if (!known.has(provider)) assert.deepEqual(save(live, before.revision, 'invalid'), before)
    const saved = save(change, before.revision)
    assert.deepEqual(store.config().live, { ...live, hasKey: true })
    assert.equal(store.credential('live', saved.live), change.apiKey)
    assert.deepEqual(saved.manual, legacy.manual)
    known.set(provider, change.apiKey)
  }

  for (const provider of ['volcengine', 'gemini', 'openai', 'aliyun']) {
    const { hasKey, ...entry } = modelSettings(directory).config().profiles.live.find(p => p.provider === provider)
    assert.equal(hasKey, true)
    const saved = save(entry, store.config().revision)
    assert.equal(store.credential('live', saved.live), known.get(provider))
    assert.deepEqual(saved.manual, legacy.manual)
  }
})
