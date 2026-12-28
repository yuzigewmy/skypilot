import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bundle } from '../scripts/build.mjs'

const wsUrl = 'wss://llm-test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'
const baseUrl = 'https://test.invalid/v1'
const defaults = {
  revision: 0, mode: 'reuse', profiles: { live: [], manual: [] },
  live: { wsUrl: '', model: 'qwen3.8-omni-flash-realtime', voice: 'Tina', vadMs: 600, hasKey: false },
  reuse: { route: '', model: '', thinking: '' },
  manual: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', reasoningEffort: 'low', hasKey: false },
}
const reuse = { route: 'demo', model: 'vision', thinking: 'high' }
const entry = { route: 'demo', id: 'vision', name: 'Vision', thinkingLevels: ['low', 'high'] }
const response = () => Response.json({ choices: [{ message: { content: 'OK' } }] })
const dir = mkdtempSync(join(tmpdir(), 'models-'))
const file = join(dir, 'models.mjs')
await bundle('src/models.mjs', file)
const { createModels } = await import(file)

const runnerFile = join(dir, 'runner.mjs')
const fenceFile = join(dir, 'fence.mjs')
await bundle('../gateway/src/cua-runner.ts', runnerFile)
await bundle('../gateway/src/frame-fence.ts', fenceFile)
const { CuaRunner } = await import(runnerFile)
const { CausalFrameFence } = await import(fenceFile)
test.after(() => rmSync(dir, { recursive: true, force: true }))

function fixture({ fetchImpl = response, webSocketFactory = () => { throw new Error('unexpected socket') },
  infer = async function* () { yield { type: 'text_delta', delta: 'OK' } } } = {}) {
  const stateDirectory = mkdtempSync(join(dir, 'profile-'))
  const lifetime = new AbortController()
  const entries = [entry]
  const init = {
    signal: lifetime.signal, assertCurrent() { lifetime.signal.throwIfAborted() },
    companion: { stateDirectory, models: { catalog: () => entries, infer }, assertActive() { lifetime.signal.throwIfAborted() } },
  }
  const open = () => createModels(init, { fetchImpl, webSocketFactory })
  mkdirSync(join(stateDirectory, 'credentials'))
  const path = (ref, extension = 'json') => join(stateDirectory, 'credentials', ref + '.' + extension)
  function key(purpose, target, apiKey = 'synthetic-' + purpose) {
    const ref = randomBytes(32).toString('hex')
    writeFileSync(path(ref, 'pending'), JSON.stringify({ purpose, target, apiKey }), { mode: 0o600 })
    return ref
  }
  const live = { wsUrl, model: defaults.live.model, voice: 'Test', vadMs: 900, keyRef: key('live', wsUrl) }
  const manual = {
    provider: 'openai', baseUrl, model: 'vision-2', reasoningEffort: 'medium',
    keyRef: key('manual', 'openai|' + baseUrl),
  }
  const input = { revision: 0, mode: 'reuse', live, reuse, manual }
  return { models: open(), open, input, entries, lifetime, key, path, stateDirectory }
}

test('stores only target-bound references, preserves both sets of settings and checks the revision', async () => {
  const { models, open, input, key, path, stateDirectory, entries } = fixture()
  assert.deepEqual(models.config(), defaults)
  assert.equal(models.configured(), false)
  assert.deepEqual(models.catalog(), [entry])
  assert.deepEqual(models.save(input), { action: 'saved' })
  const { keyRef: liveRef, ...live } = input.live
  const { keyRef: manualRef, ...manual } = input.manual
  assert.deepEqual(open().config(), {
    revision: 1, mode: 'reuse', reuse, profiles: defaults.profiles,
    live: { ...live, hasKey: true }, manual: { ...manual, hasKey: true },
  })
  assert.ok(!readFileSync(join(stateDirectory, 'models.json'), 'utf8').includes('synthetic-'))
  assert.equal(models.configured(), true)
  entries.pop()
  assert.equal(models.configured(), false)
  assert.deepEqual(await models.test('cua', new AbortController().signal), { action: 'unconfigured' })
  const next = { ...input, live, manual, mode: 'manual', revision: 1 }
  assert.deepEqual(open().save(next), { action: 'saved' })
  assert.deepEqual(models.save(next), { action: 'conflict' })
  assert.equal(models.configured(), true)
  const replacement = key('manual', 'openai|' + baseUrl, 'rotated')
  assert.deepEqual(models.save({ ...next, revision: 2,
    live: { ...live, keyRef: '' }, manual: { ...manual, keyRef: replacement } }), { action: 'saved' })
  assert.equal(existsSync(path(liveRef)), false)
  assert.equal(existsSync(path(manualRef)), false)
  assert.equal(existsSync(path(replacement)), true)
  assert.equal(models.configured(), false)
  assert.equal(models.config().live.hasKey, false)
  assert.deepEqual(models.config().reuse, reuse)
  assert.deepEqual(await models.test('cua', new AbortController().signal), { action: 'ok' })
})

test('manual providers recover their own model and key on reopen without changing Live or AGH reuse', async () => {
  const calls = []
  const { open, models, input, key, path } = fixture({ fetchImpl(url, { headers }) {
    calls.push([url, headers.Authorization ?? headers['x-goog-api-key']])
    return headers.Authorization ? response() : Response.json({ id: 'test', output_text: 'OK' })
  } })
  const { keyRef: original, ...manual } = input.manual
  assert.equal(models.save({ ...input, mode: 'manual' }).action, 'saved')
  const gemini = { provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-test', reasoningEffort: 'high' }
  const ref = key('manual', 'gemini|' + gemini.baseUrl, 'gemini-execution')
  const save = entry => open().save({ ...input, revision: open().config().revision, mode: 'manual', manual: entry }).action
  assert.equal(save({ ...gemini, keyRef: ref }), 'saved')
  const config = open().config()
  assert.deepEqual(config.profiles.manual, [{ ...manual, hasKey: true }])
  assert.deepEqual(config.reuse, reuse)
  assert.deepEqual(config.profiles.live, [])
  assert.equal(config.live.hasKey, true)
  assert.equal(save({ ...manual, baseUrl: manual.baseUrl + '/other' }), 'invalid')
  assert.equal(save(manual), 'saved')
  assert.equal((await open().test('cua', new AbortController().signal)).action, 'ok')
  assert.equal(save(gemini), 'saved')
  assert.equal((await open().test('cua', new AbortController().signal)).action, 'ok')
  assert.deepEqual(calls, [[manual.baseUrl + '/chat/completions', 'Bearer synthetic-manual'],
    [gemini.baseUrl + '/v1/interactions', 'gemini-execution']])
  assert.equal(save({ ...gemini, keyRef: '' }), 'saved')
  assert.equal(existsSync(path(ref)), false)
  assert.equal(existsSync(path(original)), true)
  assert.equal(save(manual), 'saved')
  assert.equal(open().configured(), true)
})

test('accepts manual off only for verified official endpoints and models while preserving credentials and legacy profiles', () => {
  const { open, input, key, path, stateDirectory } = fixture()
  assert.equal(open().save(input).action, 'saved')
  const { keyRef: initialManualRef } = input.manual
  const { keyRef: _liveRef, ...live } = input.live
  const settingsFile = join(stateDirectory, 'models.json')

  const verified = [
    ['https://api.deepseek.com', 'deepseek-flash'],
    ['https://api.deepseek.com/v1/', '  deepseek-flash  '],
    ['https://api.deepseek.com/chat/completions', 'deepseek-flash'],
    ['https://api.deepseek.com/v1/chat/completions', 'deepseek-flash'],
    ['https://api.openai.com', 'gpt-5.1'],
    ['https://api.openai.com/v1/', 'gpt-5.2'],
    ['https://api.openai.com/v1/chat/completions', 'gpt-5.4'],
    ['https://api.openai.com/v1', 'gpt-5.4-mini'],
    ['https://api.openai.com/v1', 'gpt-5.4-nano'],
    ['https://api.openai.com/v1', 'gpt-5.5'],
  ]
  for (const [endpoint, model] of verified) {
    const ref = key('manual', 'openai|' + endpoint, 'verified-off-key')
    const revision = open().config().revision
    assert.deepEqual(open().save({
      revision, mode: 'manual', live, reuse,
      manual: { provider: 'openai', baseUrl: endpoint, model, reasoningEffort: 'off', keyRef: ref },
    }), { action: 'saved' }, `${endpoint} ${model}`)
    const reopened = open().config()
    assert.deepEqual(Object.keys(reopened).sort(), ['live', 'manual', 'mode', 'profiles', 'reuse', 'revision'])
    assert.deepEqual(reopened.manual, {
      provider: 'openai', baseUrl: endpoint, model: model.trim(), reasoningEffort: 'off', hasKey: true,
    })
  }
  assert.equal(existsSync(path(initialManualRef)), false)

  // Changing reasoningEffort only keeps the existing keyRef on disk without rotating credentials.
  const activeBeforeEffortEdit = JSON.parse(readFileSync(settingsFile, 'utf8'))
  const keptRef = activeBeforeEffortEdit.manual.keyRef
  assert.ok(existsSync(path(keptRef)))
  const { hasKey: _hasKey, ...activeManual } = open().config().manual
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { ...activeManual, reasoningEffort: 'low' },
  }), { action: 'saved' })
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { ...activeManual, reasoningEffort: 'off' },
  }), { action: 'saved' })
  assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).manual.keyRef, keptRef)

  // Changing baseUrl (even trailing slash) without a new keyRef is rejected.
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { ...activeManual, baseUrl: activeManual.baseUrl + '/' },
  }), { action: 'invalid' })

  // Invalid off combinations must reject without claiming pending files, changing revision, or corrupting disk.
  const snapshotBeforeInvalid = readFileSync(settingsFile, 'utf8')
  const revisionBeforeInvalid = open().config().revision
  const rejected = [
    ['openai', 'https://api.openai.com/v1', 'deepseek-flash'],
    ['openai', 'https://api.deepseek.com/v1', 'gpt-5.4'],
    ['openai', 'https://api.deepseek.com.example.org/v1', 'deepseek-flash'],
    ['openai', 'https://proxy.example.org/deepseek', 'deepseek-flash'],
    ['openai', 'https://api.openai.com:8443/v1', 'gpt-5.4'],
    ['openai', 'https://api.openai.com/v2', 'gpt-5.4'],
    ['openai', 'https://api.openai.com/v1', 'gpt-5.4-turbo'],
    ['openai', 'https://api.openai.com/v1', 'gpt-5.4-2026-12-01'],
    ['openai', 'https://api.openai.com/v1', 'GPT-5.4'],
    ['openai', 'https://api.deepseek.com/v1', 'deepseek-v4-pro'],
    ['openai', 'https://api.deepseek.com/v1', '   '],
    ['aliyun', 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'qwen-vl-max'],
    ['gemini', 'https://generativelanguage.googleapis.com', 'gemini-2.5-flash'],
  ]
  for (const [provider, endpoint, model] of rejected) {
    const pendingRef = key('manual', provider + '|' + endpoint, 'should-stay-pending')
    assert.deepEqual(open().save({
      revision: revisionBeforeInvalid, mode: 'manual', live, reuse,
      manual: { provider, baseUrl: endpoint, model, reasoningEffort: 'off', keyRef: pendingRef },
    }), { action: 'invalid' }, `${provider} ${endpoint} ${model}`)
    assert.equal(existsSync(path(pendingRef, 'pending')), true)
    assert.equal(existsSync(path(pendingRef)), false)
  }
  const conflictRef = key('manual', 'openai|https://api.deepseek.com', 'conflict-key')
  assert.deepEqual(open().save({
    revision: revisionBeforeInvalid + 1, mode: 'manual', live, reuse,
    manual: { provider: 'openai', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', reasoningEffort: 'off', keyRef: conflictRef },
  }), { action: 'conflict' })
  assert.equal(existsSync(path(conflictRef, 'pending')), true)
  assert.equal(readFileSync(settingsFile, 'utf8'), snapshotBeforeInvalid)
  assert.ok(existsSync(path(keptRef)))

  // Switching providers and back preserves manual off in profiles.manual; clearing key removes credential.
  const geminiUrl = 'https://generativelanguage.googleapis.com'
  const geminiRef = key('manual', 'gemini|' + geminiUrl, 'gemini-key')
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { provider: 'gemini', baseUrl: geminiUrl, model: 'gemini-2.5-flash', reasoningEffort: 'high', keyRef: geminiRef },
  }), { action: 'saved' })
  assert.deepEqual(open().config().profiles.manual, [{ ...activeManual, hasKey: true }])
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse, manual: activeManual,
  }), { action: 'saved' })
  assert.equal(open().config().manual.reasoningEffort, 'off')
  assert.equal(open().config().manual.hasKey, true)
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { ...activeManual, baseUrl: '', model: '', reasoningEffort: 'low', keyRef: '' },
  }), { action: 'saved' })
  assert.equal(existsSync(path(keptRef)), false)
  assert.equal(open().config().manual.hasKey, false)

  // Legacy Qwen omitted live.provider + previously saved inactive manual off target removed from current allowlist.
  const legacyLiveRef = key('live', wsUrl, 'legacy-qwen-live')
  const legacyManualUrl = 'https://removed-target.example.com/v1'
  const legacyManualRef = key('manual', 'openai|' + legacyManualUrl, 'legacy-off-key')
  fs.renameSync(path(legacyLiveRef, 'pending'), path(legacyLiveRef))
  fs.renameSync(path(legacyManualRef, 'pending'), path(legacyManualRef))
  const legacyLive = { wsUrl, model: defaults.live.model, voice: 'Test', vadMs: 900 }
  writeFileSync(settingsFile, JSON.stringify({
    revision: 20, mode: 'manual',
    live: { ...legacyLive, keyRef: legacyLiveRef },
    reuse,
    manual: { provider: 'openai', baseUrl: legacyManualUrl, model: 'retired-vision', reasoningEffort: 'off', keyRef: legacyManualRef },
  }))
  const legacyLoaded = open().config()
  assert.equal(legacyLoaded.manual.reasoningEffort, 'off')
  assert.equal(legacyLoaded.manual.hasKey, true)
  const { hasKey: _legacyManualHasKey, ...inactiveLegacyManual } = legacyLoaded.manual
  // Active manual save on retired off target is rejected, and editing or clearing key while keeping retired off in reuse is rejected.
  assert.deepEqual(open().save({
    revision: 20, mode: 'manual', live: legacyLive, reuse, manual: inactiveLegacyManual,
  }), { action: 'invalid' })
  assert.deepEqual(open().save({
    revision: 20, mode: 'reuse', live: legacyLive, reuse,
    manual: { ...inactiveLegacyManual, model: 'other-model' },
  }), { action: 'invalid' })
  assert.deepEqual(open().save({
    revision: 20, mode: 'reuse', live: legacyLive, reuse,
    manual: { ...inactiveLegacyManual, keyRef: '' },
  }), { action: 'invalid' })
  // Preserving unchanged retired manual off while saving in reuse mode succeeds and retains legacy Qwen omitted provider.
  assert.deepEqual(open().save({
    revision: 20, mode: 'reuse', live: legacyLive, reuse: { ...reuse, thinking: 'low' }, manual: inactiveLegacyManual,
  }), { action: 'saved' })
  const persistedLegacy = JSON.parse(readFileSync(settingsFile, 'utf8'))
  assert.deepEqual(persistedLegacy.live, { ...legacyLive, keyRef: legacyLiveRef })
  assert.equal(persistedLegacy.manual.keyRef, legacyManualRef)
  assert.equal(persistedLegacy.manual.reasoningEffort, 'off')
})

test('uses the saved off setting for probe and task snapshots', async () => {
  const requests = []
  const { open, input, key, path, stateDirectory } = fixture({
    async fetchImpl(url, opts) {
      const body = JSON.parse(opts.body)
      requests.push({ url, auth: opts.headers.Authorization, body })
      if (body.messages.at(-1)?.role === 'user' && String(body.messages.at(-1)?.content?.[0]?.text ?? '').includes('Task turn 1')) {
        return Response.json({
          id: 'turn_1',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              tool_calls: [{ id: 't_off_1', type: 'function', function: { name: 'click', arguments: '{"x":200,"y":200,"intent":"Open"}' } }],
            },
          }],
        })
      }
      return Response.json({
        id: 'turn_ok',
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'OK' } }],
      })
    },
  })

  const { keyRef: _liveRef, ...live } = input.live
  assert.equal(open().save(input).action, 'saved')

  // 1. DeepSeek manual off: probe + 2-turn snapshot session
  const dsUrl = 'https://api.deepseek.com/v1'
  const dsRef = key('manual', 'openai|' + dsUrl, 'ds-secret')
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { provider: 'openai', baseUrl: dsUrl, model: 'deepseek-flash', reasoningEffort: 'off', keyRef: dsRef },
  }), { action: 'saved' })
  assert.deepEqual(await open().test('cua', new AbortController().signal), { action: 'ok' })
  const dsSnapshot = open().snapshot()
  const dsAdapter = dsSnapshot.cuaFactory()
  const dsFirst = await dsAdapter.nextTurn({
    goal: 'Task turn 1',
    screenshot: { dataBase64: 'FRAME1', mimeType: 'image/jpeg' },
  })
  await dsAdapter.nextTurn({
    previousInteractionId: dsFirst.interactionId,
    functionResults: [{ callId: 't_off_1', name: 'click', result: { status: 'ok' }, screenshot: { dataBase64: 'FRAME2', mimeType: 'image/jpeg' } }],
  })
  assert.equal(requests.length, 3)
  for (const req of requests) {
    assert.equal(req.url, dsUrl + '/chat/completions')
    assert.equal(req.body.model, 'deepseek-flash')
    assert.deepEqual(req.body.thinking, { type: 'disabled' })
    assert.equal(Object.hasOwn(req.body, 'reasoning_effort'), false)
    assert.equal(Object.hasOwn(req.body, 'enable_thinking'), false)
  }

  // 2. Save OpenAI manual off: old snapshot stays on DeepSeek, new snapshot & probe send reasoning_effort:"none"
  const oaUrl = 'https://api.openai.com/v1'
  const oaRef = key('manual', 'openai|' + oaUrl, 'oa-secret')
  assert.deepEqual(open().save({
    revision: open().config().revision, mode: 'manual', live, reuse,
    manual: { provider: 'openai', baseUrl: oaUrl, model: 'gpt-5.4-mini', reasoningEffort: 'off', keyRef: oaRef },
  }), { action: 'saved' })
  await dsSnapshot.cuaFactory().nextTurn({ goal: 'Prior snapshot check', screenshot: { dataBase64: 'F0', mimeType: 'image/jpeg' } })
  assert.deepEqual(requests[3].body.thinking, { type: 'disabled' })
  assert.equal(Object.hasOwn(requests[3].body, 'reasoning_effort'), false)

  assert.deepEqual(await open().test('cua', new AbortController().signal), { action: 'ok' })
  const oaAdapter = open().snapshot().cuaFactory()
  const oaFirst = await oaAdapter.nextTurn({
    goal: 'Task turn 1',
    screenshot: { dataBase64: 'OA1', mimeType: 'image/jpeg' },
  })
  await oaAdapter.nextTurn({
    previousInteractionId: oaFirst.interactionId,
    functionResults: [{ callId: 't_off_1', name: 'click', result: { status: 'ok' }, screenshot: { dataBase64: 'OA2', mimeType: 'image/jpeg' } }],
  })
  assert.equal(requests.length, 7)
  for (const req of requests.slice(4)) {
    assert.equal(req.url, oaUrl + '/chat/completions')
    assert.equal(req.body.model, 'gpt-5.4-mini')
    assert.equal(req.body.reasoning_effort, 'none')
    assert.equal(Object.hasOwn(req.body, 'thinking'), false)
    assert.equal(Object.hasOwn(req.body, 'enable_thinking'), false)
  }

  // 3. Retired/unverified manual off target on disk makes zero upstream calls and reports unconfigured
  const retiredUrl = 'https://retired.example.com/v1'
  const retiredRef = key('manual', 'openai|' + retiredUrl, 'retired-secret')
  fs.renameSync(path(retiredRef, 'pending'), path(retiredRef))
  const liveOnDisk = JSON.parse(readFileSync(join(stateDirectory, 'models.json'), 'utf8')).live
  writeFileSync(join(stateDirectory, 'models.json'), JSON.stringify({
    revision: 30, mode: 'manual', live: liveOnDisk, reuse,
    manual: { provider: 'openai', baseUrl: retiredUrl, model: 'retired-model', reasoningEffort: 'off', keyRef: retiredRef },
  }))
  const countBeforeRetired = requests.length
  assert.equal(open().configured(), false)
  assert.equal(open().snapshot(), undefined)
  assert.deepEqual(await open().test('cua', new AbortController().signal), { action: 'unconfigured' })
  assert.equal(requests.length, countBeforeRetired)
})

test('validates retained keys after a model edit and lets unrelated changes through if a key was lost', () => {
  const { models, input, path } = fixture()
  assert.equal(models.save(input).action, 'saved')
  const { keyRef, ...manual } = input.manual
  const edited = { ...input, manual: { ...manual, model: '' }, revision: 1 }
  assert.equal(models.save(edited).action, 'invalid')
  assert.equal(models.config().revision, 1)
  rmSync(path(keyRef))
  assert.equal(models.config().manual.hasKey, false)
  assert.equal(models.save(edited).action, 'saved')
  assert.equal(models.config().revision, 2)
  assert.equal(models.config().manual.hasKey, false)
})

test('only a validated save claims pending credentials and queries ignore pending files', () => {
  const { models, input, path } = fixture()
  const ref = input.live.keyRef
  const pending = path(ref, 'pending')
  assert.equal(models.save({ ...input, revision: 1 }).action, 'conflict')
  assert.equal(models.save({ ...input, manual: { ...input.manual, keyRef: ref } }).action, 'invalid')
  assert.equal(existsSync(pending), true)
  assert.equal(existsSync(path(ref)), false)
  writeFileSync(path(ref), 'existing')
  assert.equal(models.save(input).action, 'invalid')
  assert.equal(readFileSync(path(ref), 'utf8'), 'existing')
  rmSync(path(ref))
  assert.equal(models.save(input).action, 'saved')
  assert.equal(existsSync(pending), false)
  fs.renameSync(path(ref), pending)
  assert.equal(models.config().live.hasKey, false)
  assert.equal(models.snapshot(), undefined)
})

test('failed second claim or settings commit rolls back new files without touching saved credentials', t => {
  const original = fs.renameSync
  for (const failAt of ['second', 'commit']) {
    const { models, input, path, key } = fixture()
    assert.equal(models.save(input).action, 'saved')
    const liveRef = key('live', wsUrl, 'new-live')
    const manualRef = key('manual', 'openai|' + baseUrl, 'new-manual')
    const rename = t.mock.method(fs, 'renameSync', (source, destination) => {
      if (failAt === 'second' ? destination === path(manualRef) : destination.endsWith('/models.json'))
        throw new Error('synthetic write failure')
      return original(source, destination)
    })
    syncBuiltinESMExports()
    try {
      assert.equal(models.save({ ...input, revision: 1,
        live: { ...input.live, keyRef: liveRef }, manual: { ...input.manual, keyRef: manualRef } }).action, 'invalid')
    } finally {
      rename.mock.restore()
      syncBuiltinESMExports()
    }
    assert.equal(models.config().revision, 1)
    assert.equal(models.config().live.hasKey, true)
    assert.equal(models.config().manual.hasKey, true)
    assert.equal(existsSync(path(liveRef)), false)
    assert.equal(existsSync(path(manualRef)), false)
    assert.equal(existsSync(path(liveRef, 'pending')), false)
    assert.equal(existsSync(path(manualRef, 'pending')), failAt === 'second')
  }
})

test('rejects cross-profile, forged, wrong-purpose and retargeted references before making requests', async () => {
  const { models, input, key, path } = fixture()
  const { keyRef: original, ...live } = input.live
  const { keyRef, ...manual } = input.manual
  for (const change of [
    { live: { ...live, keyRef: '../bad' } },
    { live: { ...live, keyRef: fixture().input.live.keyRef } },
    { live: { ...live, keyRef: key('manual', wsUrl) } },
    { live: { ...live, keyRef: key('live', wsUrl + '/') } },
    { live: { ...live, keyRef: key('live', wsUrl, ' ') } },
    { live: { ...live, apiKey: 'forged' } },
    { manual: { ...manual, apiKey: 'forged' } },
    { reuse: { ...reuse, baseUrl } },
    { live: { ...live, model: 'other', keyRef: original } },
    { live: { ...live, vadMs: 199 } },
    { manual: { ...manual, provider: 'gemini' } },
    ...['ws://dashscope.aliyuncs.com/api-ws/v1/realtime', 'wss://test.invalid/api-ws/v1/realtime',
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime', wsUrl + '?secret', wsUrl + '#', wsUrl + '/other']
      .map(url => ({ live: { ...live, wsUrl: url } })),
    ...['http://test.invalid', 'https://user@host.test/v1', 'https://@host.test/v1', baseUrl + '?', baseUrl + '#hash', baseUrl + '\\v1']
      .map(url => ({ manual: { ...manual, baseUrl: url } })),
  ]) assert.deepEqual(models.save({ ...input, ...change }), { action: 'invalid' }, JSON.stringify(change))
  assert.deepEqual(models.save(input), { action: 'saved' })
  for (const change of [
    { manual: { ...manual, provider: 'aliyun' } },
    { manual: { ...manual, baseUrl: baseUrl + '/' } },
    { live: { ...live, wsUrl: wsUrl.replace('cn-beijing', 'ap-southeast-1') } },
  ]) assert.deepEqual(models.save({ ...input, live, manual, revision: 1, ...change }), { action: 'invalid' })
  assert.ok(existsSync(path(keyRef)))
  writeFileSync(path(original), JSON.stringify({ purpose: 'live', target: 'elsewhere', apiKey: 'secret' }))
  assert.equal(models.config().live.hasKey, false)
  assert.equal(models.snapshot(), undefined)
  writeFileSync(path(original), '{"apiKey": "secret" broken')
  assert.deepEqual(await models.test('live', new AbortController().signal), { action: 'unconfigured' })
})

test('host inference carries only AGH messages, images, tools and selected model across streamed turns', async () => {
  const requests = []
  const call = { name: 'type', args: { text: '广州🌏' }, toolUseId: 't1', ordinal: 0 }
  const { models, input, entries } = fixture({
    async *infer(request, signal) {
      requests.push({ request, signal })
      yield { type: 'text_delta', delta: '地' }
      yield { type: 'text_delta', delta: '图' }
      if (requests.length === 1) yield { type: 'toolcall_end', call }
    },
  })
  assert.equal(models.save(input).action, 'saved')
  const run = new AbortController()
  const adapter = models.snapshot(run.signal).cuaFactory()
  const turn = new AbortController()
  let started = false
  const result = await adapter.nextTurn({ goal: 'input', promptMetadata: 'map', abortSignal: turn.signal,
    screenshot: { mimeType: 'image/png', dataBase64: 'AAAA' }, onStreamStart() { started = true } })
  assert.ok(started)
  assert.equal(result.outputText, '地图')
  assert.deepEqual(result.calls, [{ name: 'type', args: { text: '广州🌏' }, id: 't1' }])
  const { system, messages, tools, ...selected } = requests[0].request
  assert.deepEqual(selected, reuse)
  assert.ok(system.includes('macOS'))
  assert.ok(Buffer.byteLength(system, 'utf8') <= 2100)
  assert.equal(tools.length, 25)
  assert.ok(Buffer.byteLength(JSON.stringify(tools), 'utf8') <= 20400)
  assert.deepEqual(messages, [{ role: 'user', content: [
    { type: 'text', text: 'input\n\nmap' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' },
  ] }])
  assert.ok(tools.some(tool => tool.name === 'type' && tool.parameters.type === 'object'))
  assert.ok(!JSON.stringify(requests[0].request).includes('synthetic-'))
  await adapter.nextTurn({ previousInteractionId: result.interactionId, functionResults: [
    { name: 'type', callId: 't1', result: { status: 'error' }, isError: true,
      screenshot: { mimeType: 'image/jpeg', dataBase64: 'BBBB' }, reticle: { caption: 'here', dataBase64: 'CCCC' } },
  ] })
  const next = requests[1].request.messages
  assert.equal(next[1].toolCalls[0], call)
  assert.deepEqual(next[1], {
    role: 'assistant', content: [{ type: 'text', text: '地图' }],
    toolCalls: [{ name: 'type', args: { text: '广州🌏' }, toolUseId: 't1', ordinal: 0 }],
  })
  assert.deepEqual(next[2], { role: 'tool_result', toolUseId: 't1', isError: true,
    content: [{ type: 'text', text: '{"status":"error"}' }] })
  assert.deepEqual(next[3].content.filter(p => p.type === 'image').map(p => p.data), ['BBBB', 'CCCC'])
  entries.pop()
  await assert.rejects(adapter.nextTurn({ goal: 'revoked' }))
  assert.equal(requests.length, 2)
})

test('the shipped plugin excludes isolated action protocols and desktop simulations', async () => {
  const { metafile } = await bundle('src/index.mjs', join(dir, 'plugin.mjs'))
  assert.deepEqual(Object.keys(metafile.inputs).filter(path =>
    /\/(action-lines|action-line-adapter|desktop-replay|duplex-cua)\.ts$/.test(path)), [])
})

test('normalTextNeverReachesDecoder on manual and AGH execution routes', async () => {
  const text = 'SKY1\nclick 250 120 allow "打开条目"\nEND'
  for (const mode of ['manual', 'reuse']) {
    const { models, input } = fixture({
      async *infer() {
        yield { type: 'text_delta', delta: text }
      },
      async fetchImpl() {
        const packet = { choices: [{ index: 0, delta: { content: text }, finish_reason: 'stop' }] }
        return new Response('data: ' + JSON.stringify(packet) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    assert.equal(models.save({ ...input, mode }).action, 'saved')
    const turn = await models.snapshot().cuaFactory().nextTurn({
      goal: 'Quote this example', onFirstCandidate: assert.fail, onToolPreview: assert.fail,
    })
    assert.equal(turn.outputText, text)
    assert.deepEqual(turn.calls, [])
  }
})

test('a stopped instance, disabled profile or cancelled request stops inference before action dispatch', async () => {
  for (const reason of ['stop', 'disable', 'request']) {
    const entered = Promise.withResolvers()
    const { models, input, lifetime } = fixture({
      async *infer(_request, signal) {
        entered.resolve(signal)
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
        yield { type: 'toolcall_end', call: { name: 'click', args: {}, ordinal: 0, toolUseId: 't1' } }
      },
    })
    models.save(input)
    const run = new AbortController(), request = new AbortController()
    const adapter = models.snapshot(run.signal).cuaFactory()
    const pending = assert.rejects(adapter.nextTurn({ goal: 'cancel', abortSignal: request.signal }))
    const signal = await entered.promise
    ;({ stop: run, disable: lifetime, request })[reason].abort()
    assert.equal(signal.aborted, true)
    await pending
  }
})

function socketPair() {
  const sent = []
  const socket = Object.assign(new EventEmitter(), {
    readyState: 1,
    send(data) { sent.push(JSON.parse(data)) },
    close() { this.readyState = 3 },
  })
  return { socket, sent }
}

test('a legacy Qwen profile keeps its URL-bound key and handshake after an execution model edit', async () => {
  const { socket, sent } = socketPair()
  const live = { wsUrl, model: 'qwen3.8-omni-flash-realtime', voice: 'Test', vadMs: 900 }
  const { open, input, key, path, stateDirectory } = fixture({
    webSocketFactory(url, options) {
      assert.equal(url, wsUrl + '?model=' + live.model)
      assert.equal(options.headers.Authorization, 'Bearer legacy-live')
      queueMicrotask(() => {
        socket.emit('message', '{"type":"session.created"}')
        socket.emit('message', '{"type":"session.updated"}')
      })
      return socket
    },
  })
  const keyRef = key('live', wsUrl, 'legacy-live')
  const { keyRef: manualRef, ...manual } = input.manual
  fs.renameSync(path(keyRef, 'pending'), path(keyRef))
  fs.renameSync(path(manualRef, 'pending'), path(manualRef))
  const file = join(stateDirectory, 'models.json')
  writeFileSync(file, JSON.stringify({ ...input, live: { ...live, keyRef }, revision: 4 }))
  const { hasKey, ...saved } = open().config().live
  assert.equal(hasKey, true)
  assert.deepEqual(saved, live)
  assert.equal(open().save({ revision: 4, mode: 'reuse', live: saved, manual,
    reuse: { ...reuse, thinking: 'low' } }).action, 'saved')
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).live, { ...live, keyRef })
  const adapter = open().snapshot().liveFactory()
  await adapter.connect({ callbacks: {} })
  adapter.close()
  assert.equal(sent[0].session.voice, live.voice)
  assert.equal(sent[0].session.turn_detection.silence_duration_ms, live.vadMs)
})

test('Live probes use only explicit workspace settings, synthetic media and close on cancellation', async () => {
  const sockets = []
  const { models, input, lifetime } = fixture({
    webSocketFactory(url, options) {
      const { socket, sent } = socketPair()
      sockets.push({ url, options, socket, sent })
      if (sockets.length === 1) queueMicrotask(() => {
        socket.emit('message', '{"type":"session.created"}')
        socket.emit('message', '{"type":"session.updated"}')
      })
      return socket
    },
  })
  assert.equal(models.save({ ...input, reuse: defaults.reuse }).action, 'saved')
  assert.equal(models.configured(), false)
  assert.deepEqual(await models.test('live', new AbortController().signal), { action: 'ok' })
  const { url, options, socket, sent } = sockets[0]
  assert.equal(url, wsUrl + '?model=' + input.live.model)
  assert.equal(options.headers.Authorization, 'Bearer synthetic-live')
  assert.equal(sent[0].session.voice, 'Test')
  assert.equal(sent[0].session.turn_detection.silence_duration_ms, 900)
  assert.equal(sent[0].session.input_audio_transcription.model, 'qwen3-asr-flash-realtime')
  assert.equal(sent[1].type, 'input_audio_buffer.append')
  assert.equal(Buffer.from(sent[1].audio, 'base64').some(Boolean), false)
  assert.equal(sent[2].type, 'input_image_buffer.append')
  assert.match(sent[2].image, /^\/9j\//)
  assert.equal(socket.readyState, 3)
  const pending = models.test('live', new AbortController().signal)
  lifetime.abort()
  assert.deepEqual(await pending, { action: 'failed' })
  assert.equal(sockets[1].socket.readyState, 3)
})

for (const [provider, endpoint, model, voice] of [
  ['gemini', 'wss://generativelanguage.googleapis.com', 'gemini-live-1', 'Aoede'],
  ['volcengine', 'wss://openspeech.bytedance.com/api/v3/realtime', '1.3.0.0', 'zh_female_vv_jupiter_bigtts'],
  ['openai', 'wss://api.openai.com/v1/realtime', 'gpt-realtime-mini', 'coral'],
]) test(`managed ${provider} isolates credentials, handshake probes and snapshots across changes`, async () => {
  const sockets = []
  const { models, input, key } = fixture({
    webSocketFactory(url, { headers }) {
      const { socket, sent } = socketPair()
      sockets.push({ url, headers, socket, sent })
      if (sockets.length <= 2) queueMicrotask(() => {
        socket.emit('open')
        if (provider === 'gemini') socket.emit('message', '{"setupComplete":{}}')
        else {
          socket.emit('message', '{"type":"session.created"}')
          if (provider === 'openai') socket.emit('message', '{"type":"session.updated"}')
        }
        if (sockets.length === 2) socket.emit('close', 1008, Buffer.from('setup rejected'))
      })
      return socket
    },
  })
  assert.equal(models.save(input).action, 'saved')
  const prior = models.snapshot()
  const live = { provider, model, wsUrl: endpoint, voice, vadMs: 850, keyRef: key('live', provider + '|' + endpoint, 'new-key') }
  assert.equal(models.save({ ...input, live, revision: 1 }).action, 'saved')
  const original = process.env
  process.env = new Proxy(original, { get(env, key) {
    if (/^(ALIYUN|DASHSCOPE|GEMINI|GOOGLE|OPENAI|VOLCENGINE|SKYPILOT)_/.test(key)) throw new Error('ambient provider')
    return env[key]
  } })
  try {
    assert.equal(prior.liveFactory().modelName, input.live.model)
    assert.equal(models.snapshot().liveFactory().modelName, model)
    assert.deepEqual(await models.test('live', new AbortController().signal), { action: 'ok' })
    const { socket, sent, url, headers } = sockets[0]
    assert.equal(socket.readyState, 3)
    if (provider === 'gemini') {
      assert.equal(url, endpoint + '/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=new-key')
      const { setup } = sent[0]
      assert.equal(setup.model, 'models/' + model)
      assert.equal(setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, voice)
      assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs, 850)
      assert.match(sent[1].realtimeInput.video.data, /^\/9j\//)
    } else if (provider === 'volcengine') {
      assert.equal(url, endpoint)
      assert.deepEqual(headers, { 'X-Api-Key': 'new-key' })
      assert.equal(sent[0].session.audio.output.voice, voice)
      assert.match(sent.at(-1).image, /^\/9j\//)
    } else {
      assert.equal(url, endpoint + '?model=' + model)
      assert.deepEqual(headers, { Authorization: 'Bearer new-key' })
      assert.equal(sent[0].session.audio.output.voice, voice)
      assert.equal(sent[0].session.audio.input.turn_detection.silence_duration_ms, 850)
      assert.deepEqual(sent.map(event => event.type), ['session.update'])
    }
    assert.deepEqual(await models.test('live', new AbortController().signal), { action: 'failed' })
    const request = new AbortController()
    const pending = models.test('live', request.signal)
    request.abort()
    assert.deepEqual(await pending, { action: 'failed' })
    assert.equal(sockets[2].socket.readyState, 3)
  } finally {
    process.env = original
  }
})

test('Bailian preserves legacy thinking off and sends the selected mode on probes and real turns', async () => {
  const calls = []
  const { open, input, key, stateDirectory } = fixture({ fetchImpl(url, options) {
    calls.push(JSON.parse(options.body))
    return response()
  } })
  const target = 'https://space.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
  const manual = { provider: 'aliyun', baseUrl: target, model: 'qwen4-max', reasoningEffort: 'low' }
  const save = entry => open().save({ ...input, mode: 'manual', revision: open().config().revision, manual: entry })
  assert.equal(save({ ...manual, keyRef: key('manual', 'aliyun|' + target) }).action, 'saved')
  const path = join(stateDirectory, 'models.json')
  const stored = JSON.parse(readFileSync(path, 'utf8'))
  assert.ok(!Object.hasOwn(stored, 'bailianThinking'))
  const { live, manual: saved } = stored
  for (const reasoningEffort of ['low', 'medium', 'high']) {
    const legacy = { ...input, mode: 'manual', revision: 1, live, manual: { ...saved, reasoningEffort } }
    writeFileSync(path, JSON.stringify(legacy))
    assert.equal(open().config().manual.reasoningEffort, 'low')
    assert.equal((await open().test('cua', new AbortController().signal)).action, 'ok')
    assert.equal(calls.at(-1).enable_thinking, false)
    assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), legacy)
  }
  for (const reasoningEffort of ['high', 'low']) {
    assert.equal(save({ ...manual, reasoningEffort }).action, 'saved')
    assert.equal(open().config().manual.reasoningEffort, reasoningEffort)
    assert.equal((await open().test('cua', new AbortController().signal)).action, 'ok')
    await open().snapshot().cuaFactory().nextTurn({ goal: 'test' })
    for (const body of calls.slice(-2)) {
      assert.equal(body.enable_thinking, reasoningEffort === 'high')
      assert.ok(!Object.hasOwn(body, 'reasoning_effort'))
    }
    if (reasoningEffort === 'high') {
      assert.equal(save(input.manual).action, 'saved')
      assert.deepEqual(open().config().profiles.manual, [{ ...manual, reasoningEffort, hasKey: true }])
      assert.equal(save({ ...manual, reasoningEffort }).action, 'saved')
      await open().snapshot().cuaFactory().nextTurn({ goal: 'test' })
      assert.equal(calls.at(-1).enable_thinking, true)
    }
  }
  assert.ok(!Object.hasOwn(JSON.parse(readFileSync(path, 'utf8')), 'bailianThinking'))
  assert.equal(save({ ...manual, model: 'qwen3.8-2.4t-a95b', reasoningEffort: 'high' }).action, 'saved')
  assert.equal(open().config().manual.reasoningEffort, 'low')
  await open().snapshot().cuaFactory().nextTurn({ goal: 'test' })
  assert.equal(calls.at(-1).enable_thinking, false)
})

test('manual transports pin credentials, reject redirects and send only synthetic screenshots for tests', async () => {
  for (const provider of ['openai', 'aliyun', 'gemini']) {
    const requests = []
    const { models, input, key } = fixture({
      async fetchImpl(url, opts) {
        requests.push({ url, opts })
        if (requests.length > 1) return Response.json({ error: { message: 'synthetic-manual' } }, { status: 403 })
        return provider === 'gemini' ? Response.json({ id: 'example', output_text: 'OK' }) : response()
      },
    })
    const target = { openai: baseUrl, aliyun: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      gemini: 'https://generativelanguage.googleapis.com' }[provider]
    const manual = { ...input.manual, baseUrl: target, provider, keyRef: key('manual', provider + '|' + target) }
    assert.equal(models.save({ ...input, mode: 'manual', manual }).action, 'saved')
    assert.deepEqual(await models.test('cua', new AbortController().signal), { action: 'ok' })
    const { url, opts } = requests[0]
    assert.equal(opts.redirect, 'error')
    assert.equal(opts.method, 'POST')
    assert.ok(opts.signal instanceof AbortSignal)
    assert.ok(!opts.body.includes('synthetic-'))
    const body = JSON.parse(opts.body)
    assert.equal(body.model, manual.model)
    if (provider === 'gemini') {
      assert.equal(url, target + '/v1/interactions')
      assert.equal(opts.headers['x-goog-api-key'], 'synthetic-manual')
      assert.match(body.input[1].data, /^\/9j\//)
      assert.equal(body.tools[0].type, 'computer_use')
    } else {
      assert.equal(url, target + '/chat/completions')
      assert.equal(opts.headers.Authorization, 'Bearer synthetic-manual')
      assert.match(body.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,\/9j\//)
      if (provider === 'openai') assert.equal(body.reasoning_effort, 'medium')
      else assert.equal(body.enable_thinking, false)
    }
    assert.deepEqual(await models.test('cua', new AbortController().signal), { action: 'failed' })
    const adapter = models.snapshot().cuaFactory()
    await assert.rejects(adapter.nextTurn({ goal: 'error' }), error => !String(error).includes('synthetic-'))
  }
})

test('emptyExecutionTurn corrects only a complete empty first decision through the managed model', async () => {
  const stream = choices => new Response((choices ? 'data: ' + JSON.stringify({ choices }) + '\n\n' : '') + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
  const malformed = {
    done: () => stream(),
    skipped: () => stream([{ index: 1, delta: { content: ' ' } }]),
    missing: () => Response.json({ choices: [] }),
    incomplete: () => Response.json({ choices: [{ message: {} }] }),
    content: () => Response.json({ choices: [{ message: { content: 123 } }] }),
    tools: () => Response.json({ choices: [{ message: { content: '', tool_calls: 'bad' } }] }),
  }
  for (const mode of ['reuse', 'manual', 'stream', 'twice', 'after', 'interrupted', 'switched', ...Object.keys(malformed)]) {
    let requests = 0
    const writes = []
    const fence = new CausalFrameFence()
    const frame = { frameId: 1, captureNtpMs: 100, displayGeneration: 1, frontmostBundleId: 'test.app',
      widthPx: 800, heightPx: 600, jpegBase64: 'FRAME' }
    fence.recordFrame(frame)
    const args = { x: 310, y: 300, done: mode !== 'after' }
    const { models, input } = fixture({
      async *infer() {
        requests++
        if (mode === 'interrupted') throw new Error('interrupted')
        if (mode === 'switched') fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 200, frontmostBundleId: 'other.app' })
        if (mode === 'after' ? requests === 1 : mode !== 'twice' && requests === 2)
          yield { type: 'toolcall_end', call: { ordinal: 0, toolUseId: 'export', name: 'click', args } }
        else yield { type: 'text_delta', delta: ' ' }
      },
      fetchImpl() {
        requests++
        if (malformed[mode]) return malformed[mode]()
        if (mode === 'stream' && requests === 1) return stream([{ index: 0, delta: { content: ' ' }, finish_reason: 'stop' }])
        const message = requests === 1 ? { content: '' } : {
          tool_calls: [{ id: 'export', function: { name: 'click', arguments: JSON.stringify(args) } }],
        }
        return Response.json({ choices: [{ message, finish_reason: requests === 1 ? 'stop' : 'tool_calls' }] })
      },
    })
    if (mode === 'manual' || mode === 'stream' || malformed[mode]) input.mode = 'manual'
    assert.equal(models.save(input).action, 'saved')
    const runner = new CuaRunner({
      adapter: models.snapshot().cuaFactory(), fence, autoInspectOnStart: true,
      callbacks: {
        async dispatchAndAwaitResult({ action }) {
          const result = { type: 'command.result', commandId: 'test', status: 'ok' }
          if (action.kind === 'inspect') return { ...result, axSnapshot: 'TREE:\nAXButton "导出" @(310,300)' }
          writes.push(action.point.x)
          fence.recordFrame({ ...frame, frameId: 2, captureNtpMs: 200, jpegBase64: 'NEXT' })
          return { ...result, actionCompletedAtNtpMs: 180 }
        },
      },
    })
    const goal = '点击导出按钮'
    const progress = { goal }
    const outcome = await runner.run({ goal, progress, maxSteps: 4 })
    const retry = ['reuse', 'manual', 'stream', 'twice'].includes(mode)
    assert.equal(requests, retry || mode === 'after' ? 2 : 1, mode)
    assert.equal(progress.retries ?? 0, retry ? 1 : 0, mode)
    assert.deepEqual(writes, ['reuse', 'manual', 'stream', 'after'].includes(mode) ? [310] : [], mode)
    if (mode === 'twice') {
      assert.equal(outcome.executed, false)
      assert.match(outcome.summary, /未执行/)
    }
    if (!retry) assert.equal(outcome.status, 'error', mode)
  }
})

test('execution model errors expose a fixed diagnostic category without upstream details', async () => {
  for (const [message, code] of [
    [{ content: '' }, 'model_empty'],
    [{ tool_calls: [{ function: { name: 'type', arguments: 'private' } }] }, 'model_invalid_json'],
    [{ tool_calls: [{ function: { name: 'type', arguments: '{}' } }] }, 'model_invalid_tool'],
    [null, 'model_incomplete'],
    [undefined, 'model_request'],
  ]) {
    const { models, input } = fixture({ fetchImpl() {
      if (message === undefined) throw new Error('private upstream failure')
      return Response.json({ choices: [{ message, finish_reason: message ? 'stop' : 'length' }] })
    } })
    input.mode = 'manual'
    assert.equal(models.save(input).action, 'saved')
    await assert.rejects(models.snapshot().cuaFactory().nextTurn({ goal: 'private' }),
      { message: 'SkyPilot execution model request failed', code })
  }
})

test('real turns and probes reject empty, interrupted and truncated model replies before returning calls', async () => {
  const cases = [
    ['reuse', { async *infer() { yield { type: 'text_delta', delta: ' ' } } }],
    ['reuse', { async *infer() {
      yield { type: 'toolcall_end', call: { name: 'click', args: {}, toolUseId: 'interrupted', ordinal: 0 } }
      throw new Error('interrupted')
    } }],
    ['openai', { fetchImpl: () => Response.json({ choices: [] }) }],
    ['openai', { fetchImpl: () => Response.json({
      choices: [{ finish_reason: 'length', message: { content: 'Partial' } }],
    }) }],
    ['openai', { fetchImpl: () => Response.json({
      choices: [{ finish_reason: 'tool_calls', message: { content: 'Starting' } }],
    }) }],
    ['openai', { fetchImpl: () => Response.json({
      choices: [{ message: { tool_calls: [{ function: { name: 'click', arguments: '{"x":' } }] } }],
    }) }],
    ['openai', { fetchImpl: () => new Response('data: {"choices":[{"delta":{"content":"Partial"}}]}\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }) }],
    ...['length', 'tool_calls'].map(finish_reason => ['openai', { fetchImpl: () => new Response(
      'data: ' + JSON.stringify({ choices: [{ finish_reason, delta: { content: 'Partial' } }] }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } }) }]),
    ...['failed', 'incomplete', 'requires_continuation'].map(status => ['gemini', { fetchImpl: () => Response.json({
      id: 'fake', status, output_text: 'Partial',
      steps: [{ type: 'function_call', id: 't1', name: 'click', arguments: { x: 0, y: 0 } }],
    }) }]),
  ]
  for (const [provider, transport] of cases) {
    const { models, input, key } = fixture(transport)
    if (provider !== 'reuse') input.mode = 'manual'
    if (provider === 'gemini') {
      const baseUrl = 'https://generativelanguage.googleapis.com'
      input.manual = { ...input.manual, provider, baseUrl, keyRef: key('manual', provider + '|' + baseUrl) }
    }
    assert.equal(models.save(input).action, 'saved')
    await assert.rejects(models.snapshot().cuaFactory().nextTurn({ goal: 'test' }), /execution model request failed/)
    assert.deepEqual(await models.test('cua', new AbortController().signal), { action: 'failed' })
  }
})

test('new snapshots see rotations, existing sessions keep both original providers without reading environment keys', async () => {
  const headers = []
  const { models, input, key } = fixture({
    async fetchImpl(_url, opts) { headers.push(opts.headers.Authorization); return response() },
    webSocketFactory(_url, opts) {
      headers.push(opts.headers.Authorization)
      const { socket } = socketPair()
      queueMicrotask(() => socket.emit('message', '{"type":"session.updated"}'))
      return socket
    },
  })
  models.save({ ...input, mode: 'manual' })
  const prior = models.snapshot()
  models.save({ ...input, revision: 1, mode: 'manual',
    live: { ...input.live, keyRef: key('live', wsUrl, 'new-live') },
    manual: { ...input.manual, keyRef: key('manual', 'openai|' + baseUrl, 'new-manual') },
  })
  const original = process.env
  process.env = new Proxy(original, { get(env, key) {
    if (/^(ALIYUN|DASHSCOPE|GEMINI|GOOGLE|OPENAI|SKYPILOT)_/.test(key)) throw new Error('forbidden env access')
    return env[key]
  } })
  try {
    for (const snapshot of [prior, models.snapshot()]) {
      const live = snapshot.liveFactory()
      await live.connect({ callbacks: {} })
      live.close()
      await snapshot.cuaFactory().nextTurn({ goal: 'hello' })
    }
  } finally {
    process.env = original
  }
  assert.deepEqual(headers, ['Bearer synthetic-live', 'Bearer synthetic-manual', 'Bearer new-live', 'Bearer new-manual'])
})

test('hostEndThenThrowCannotDispatch', async () => {
  for (const end of ['throw', 'revoke', 'cancel', 'complete']) {
    const events = [], sent = []
    const call = ordinal => ({ name: 'click', args: { x: 100 * ordinal, y: 100, done: ordinal === 1 },
      toolUseId: 'PRIVATE_CALL_' + ordinal, ordinal })
    const run = new AbortController()
    const { models, input, lifetime } = fixture({ async *infer() {
      yield { type: 'text_delta', delta: '' }
      yield { type: 'text_delta', delta: 'PRIVATE_TEXT' }
      yield { type: 'toolcall_end', call: call(1) }
      yield { type: 'toolcall_end', call: call(0) }
      assert.deepEqual(sent, [])
      if (end === 'throw') throw new Error('PRIVATE_TRUNCATED')
      if (end === 'revoke') lifetime.abort()
      if (end === 'cancel') run.abort()
    } })
    models.save(input)
    const fence = new CausalFrameFence()
    fence.recordFrame({ frameId: 1, captureNtpMs: 100, displayGeneration: 1,
      widthPx: 800, heightPx: 600, jpegBase64: 'PRIVATE_FRAME' })
    const runner = new CuaRunner({
      adapter: models.snapshot().cuaFactory(), fence, execution: { timing: sample => events.push(sample) },
      callbacks: {
        async dispatchAndAwaitResult({ action }) {
          sent.push(action.point.x)
          return { type: 'command.result', commandId: 'PRIVATE_COMMAND', status: 'ok' }
        },
      },
    })
    const outcome = await runner.run({ goal: 'PRIVATE_GOAL', signal: run.signal })
    assert.deepEqual(sent, end === 'complete' ? [0, 100] : [])
    assert.equal(outcome.status, end === 'complete' ? 'ok' : end === 'cancel' ? 'cancelled_by_user' : 'error')
    assert.deepEqual(events.filter(e => e.stage === 'candidate').map(e => e.ordinal), [0])
    assert.equal(events.filter(e => e.stage === 'firstDelta').length, 1)
    assert.equal(events.some(e => e.stage === 'turnAccepted'), end === 'complete')
    assert.equal(events.some(e => e.stage === 'streamEnd'), end === 'complete')
    assert.ok(events.every(e => e.routeKind === 'reuse'))
    assert.ok(!JSON.stringify(events).includes('PRIVATE_'))
  }
})

for (const mode of ['aliyun', 'openai', 'revoked', 'same catalog']) {
  test('pointer retry respects the model and profile boundary with ' + mode, async () => {
    const started = Promise.withResolvers()
    const requests = []
    const writes = []
    const { models, input, lifetime, entries, key } = fixture({
      async *infer(_request, signal) {
        requests.push('host')
        yield { type: 'toolcall_end', call: { ordinal: 0, toolUseId: 'row', name: 'click', args: { x: 200, y: 300 } } }
        started.resolve(signal)
        if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      },
      fetchImpl(_, { body, signal }) {
        requests.push(body)
        const headers = { 'content-type': 'text/event-stream' }
        if (requests.length === 1) return new Response(new ReadableStream({
          pull() { started.resolve(signal) },
        }), { headers })
        const tool = { index: 0, id: 'row', function: { name: 'click',
          arguments: JSON.stringify({ x: 800, y: 300, intent: 'Select row', done: true }) } }
        const packet = { choices: [{ delta: { tool_calls: [tool] }, finish_reason: 'tool_calls' }] }
        return new Response('data: ' + JSON.stringify(packet) + '\n\n', { headers })
      },
    })
    const endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    const manual = mode === 'aliyun' ? { ...input.manual, provider: 'aliyun', baseUrl: endpoint,
      keyRef: key('manual', 'aliyun|' + endpoint) } : input.manual
    models.save({ ...input, manual, mode: mode === 'same catalog' ? 'reuse' : 'manual' })
    const fence = new CausalFrameFence()
    const frame = { frameId: 10, displayGeneration: 1, captureNtpMs: 100, sentAtNtpMs: 105,
      frontmostBundleId: 'test.app', widthPx: 800, heightPx: 600, jpegBase64: 'OLD_FRAME' }
    fence.recordFrame(frame)
    const runner = new CuaRunner({
      adapter: models.snapshot().cuaFactory(), fence, autoInspectOnStart: true,
      execution: { recoverPointer: true }, freshFrameTimeoutMs: 2000,
      callbacks: {
        isActive: () => !lifetime.signal.aborted,
        async dispatchAndAwaitResult({ basisFrame, action }) {
          const result = { type: 'command.result', commandId: 'fixture', status: 'ok' }
          if (action.kind === 'inspect') return { ...result, axControls: {
            frameId: basisFrame.frameId, displayGeneration: 1, activeDisplayId: 1,
            bundleId: 'test.app', lineageId: 'PRIVATE_LINEAGE', controls: [],
          } }
          writes.push(action.point.x)
          return result
        },
      },
    })
    const task = runner.run({ goal: 'Select row', allowPointerRecovery: true, maxSteps: 2 })
    const first = await started.promise
    await new Promise(resolve => setImmediate(resolve))
    if (mode === 'same catalog') entries[0] = { ...entry }
    const nack = { type: 'input.nack', revision: 1, scope: 'pointer', latestValidFrameId: 11, observedAtNtpMs: 120 }
    fence.recordNack(nack)
    runner.notifyNack(nack)
    if (mode === 'revoked') lifetime.abort()
    const next = { ...frame, frameId: 11, captureNtpMs: 140, sentAtNtpMs: 150, jpegBase64: 'NEW_FRAME' }
    fence.recordFrame(next)
    runner.notifyFrameRecorded(next)
    const outcome = await task
    const retry = mode === 'aliyun' || mode === 'openai'
    assert.equal(first.aborted, true)
    assert.equal(outcome.status === 'ok', retry)
    assert.equal(requests.length, retry ? 2 : 1)
    assert.deepEqual(writes, retry ? [800] : [])
    if (retry) {
      assert.match(requests[1], /NEW_FRAME/)
      assert.doesNotMatch(requests[1], /OLD_FRAME|PRIVATE_LINEAGE/)
      if (mode === 'aliyun') assert.equal(JSON.parse(requests[1]).enable_thinking, false)
    }
  })
}

test('reuse offers work_step only with the current document context', async () => {
  const requests = []
  const { models, input } = fixture({ async *infer(request) {
    requests.push(request)
    yield { type: 'text_delta', delta: 'ok' }
  } })
  assert.equal(models.save(input).action, 'saved')
  const adapter = models.snapshot().cuaFactory()
  await adapter.nextTurn({ goal: 'Create a briefing', workContext: 'current item from section 2' })
  await adapter.nextTurn({ goal: 'Click' })
  assert.ok(requests[0].tools.some(t => t.name === 'work_step' && t.parameters.properties.endEvidence))
  assert.ok(!requests[0].tools.some(t => ['manage_task', 'vfs_memory'].includes(t.name)))
  assert.match(JSON.stringify(requests[0].messages), /current item from section 2/)
  assert.doesNotMatch(JSON.stringify(requests[1]), /work_step|current item from section 2/)
  assert.deepEqual(requests[1].tools.map(t => t.name).filter(n => n === 'manage_task'), ['manage_task'])
})
