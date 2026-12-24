import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import pkg from '../package.json' with { type: 'json' }
import { bundle } from '../scripts/build.mjs'

const dir = mkdtempSync(join(tmpdir(), 'skypilot-live-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))
const file = join(dir, 'model-settings.mjs')
await bundle('src/model-settings.mjs', file)
const { modelSettings } = await import(file)

const profiles = [
  ['aliyun', 'wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime', 'qwen3.8-omni-flash-realtime', 'Tina'],
  ['gemini', 'wss://generativelanguage.googleapis.com', 'gemini-live-1', 'Puck'],
  ['volcengine', 'wss://openspeech.bytedance.com/api/v3/realtime', '1.3.0.0', 'zh_female_vv_jupiter_bigtts'],
  ['openai', 'wss://api.openai.com/v1/realtime', 'gpt-realtime', 'marin'],
].map(([provider, wsUrl, model, voice]) => ({ provider, wsUrl, model, voice, vadMs: 600 }))

function fixture() {
  const directory = mkdtempSync(join(dir, 'settings-'))
  mkdirSync(join(directory, 'credentials'))
  const settings = modelSettings(directory)
  const path = (ref, extension = 'json') => join(directory, 'credentials', ref + '.' + extension)
  function key(target) {
    const ref = randomBytes(32).toString('hex')
    writeFileSync(path(ref, 'pending'), JSON.stringify({ purpose: 'live', target, apiKey: 'fixture' }))
    return ref
  }
  function save(live) {
    const { revision, mode, reuse, manual } = settings.read()
    return settings.save({ revision, mode, reuse, live, manual }).action
  }
  return { ...settings, save, key, path }
}

test('both Live service contracts recognize the same provider names and accept a legacy save', () => {
  const services = pkg.agnes.plugins[0].capabilities.services
  const save = services.find(s => s.name === 'skypilot.config.save').inputSchema.properties.live
  const get = services.find(s => s.name === 'skypilot.config.get').outputSchema.properties.live
  assert.ok(!save.required.includes('provider'))
  for (const schema of [save, get]) {
    assert.deepEqual(new Set(schema.properties.provider.enum), new Set(profiles.map(p => p.provider)))
  }
})

test('legacy URL credentials survive a host upgrade until the user replaces the Qwen key', () => {
  const { key, read, path, save, config } = fixture()
  const { provider, ...legacy } = profiles[0]
  const keyRef = key(legacy.wsUrl)
  assert.equal(save({ ...legacy, keyRef }), 'saved')
  const edit = { ...profiles[0], vadMs: 850 }
  assert.equal(save(edit), 'saved')
  assert.deepEqual(read().live, { ...legacy, vadMs: 850, keyRef })
  assert.equal(config().live.hasKey, true)
  assert.equal(save({ ...edit, keyRef: key(edit.wsUrl) }), 'invalid')
  assert.equal(save({ ...edit, wsUrl: edit.wsUrl.replace('test.', 'other.') }), 'invalid')
  const gemini = profiles[1]
  const geminiRef = key(gemini.provider + '|' + gemini.wsUrl)
  assert.equal(save({ ...gemini, keyRef: geminiRef }), 'saved')
  assert.deepEqual(config().profiles.live, [{ ...edit, hasKey: true }])
  assert.equal(save({ ...edit, wsUrl: edit.wsUrl.replace('test.', 'other.') }), 'invalid')
  assert.equal(save(edit), 'saved')
  assert.deepEqual(read().live, { ...legacy, vadMs: 850, keyRef })
  const rotated = key(provider + '|' + edit.wsUrl)
  assert.equal(save({ ...edit, keyRef: rotated }), 'saved')
  assert.equal(existsSync(path(keyRef)), false)
  assert.deepEqual(read().live, { ...edit, keyRef: rotated })
  assert.equal(save(legacy), 'invalid')
  assert.equal(config().live.hasKey, true)
})

test('pins Live settings and keys to the declared provider, leaving execution credentials independent', () => {
  const { key, path, save, config } = fixture()
  const original = config().manual
  for (const live of profiles) {
    const { provider, wsUrl } = live
    const revision = config().revision
    if (revision) assert.equal(save(live), 'invalid')
    for (const change of [
      { provider: 'unknown' }, { model: 'unknown' }, { wsUrl: wsUrl + '?key=x' },
      { wsUrl: 'wss://relay.invalid' }, { voice: ' ' }, { keyRef: key(wsUrl) },
      { keyRef: key('wrong|' + wsUrl) },
    ]) assert.equal(save({ ...live, ...change }), 'invalid')
    assert.equal(config().revision, revision)
    const keyRef = key(provider + '|' + wsUrl)
    assert.equal(save({ ...live, keyRef }), 'saved')
    assert.deepEqual(config().live, { ...live, hasKey: true })
    assert.equal(existsSync(path(keyRef)), true)
    assert.deepEqual(config().manual, original)
  }
  const openai = profiles[3]
  assert.equal(save({ ...openai, voice: 'Tina' }), 'invalid')
  assert.equal(save({ ...openai, model: 'gpt-realtime-mini', voice: 'cedar' }), 'saved')
  assert.equal(config().live.hasKey, true)
  assert.equal(save({ ...openai, keyRef: '' }), 'saved')
  assert.equal(config().live.hasKey, false)
  assert.deepEqual(config().profiles.live, profiles.slice(0, 3).map(live => ({ ...live, hasKey: true })))
  for (const live of profiles.slice(0, 3)) {
    assert.equal(save(live), 'saved')
    assert.equal(config().live.hasKey, true)
  }
  assert.equal(save(openai), 'saved')
  assert.equal(config().live.hasKey, false)
})
