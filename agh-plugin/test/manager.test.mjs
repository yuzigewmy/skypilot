import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { on, once } from 'node:events'
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { managedServiceCapabilities } from '../../../agnes-harness/packages/extension-api/src/profile-runtime.ts'
import WebSocket from '../../gateway/node_modules/ws/wrapper.mjs'
import pkg from '../package.json' with { type: 'json' }
import { bundle } from '../scripts/build.mjs'
import { createPlugin } from '../src/manager.mjs'

const [row] = pkg.agnes.plugins
const root = join(import.meta.dirname, '..')
const scope = { kind: 'profile', profileId: 'home', activationId: 'current' }
const factories = { liveFactory: () => {}, cuaFactory: () => {} }

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'skypilot-test-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

function register(plugin) {
  let definition, runtime
  const warnings = []
  const services = new Map()
  plugin.apply({
    self: { info: { profileName: 'home' }, log: { warn(...args) { warnings.push(args) } } },
    profileRuntime: {
      register(value) {
        definition = value
        return { get: async () => runtime }
      },
    },
    services: {
      register(service) {
        assert.ok(!services.has(service.name))
        services.set(service.name, service)
      },
    },
  })
  return {
    definition, services, warnings,
    async start(init) { runtime = await definition.start(init) },
    call(name, overrides = {}, input = {}) {
      const service = services.get('skypilot.' + name)
      return service.handler(input, {
        source: 'client-web', scope,
        signal: new AbortController().signal,
        ...(service.kind === 'effect' ? { admission: { operationId: 'admitted' } } : {}),
        ...overrides,
      })
    },
  }
}

async function fixture(t, options = {}, pluginFactory = createPlugin) {
  const stateDirectory = directory(t)
  const lifetime = new AbortController()
  const gateways = [], natives = []
  let shutdown, ready = false, current = true
  const host = register(pluginFactory({
    supported: true,
    models: { configured: async () => true, snapshot: () => factories },
    createGatewayServer(opts) {
      const handle = { opts, ready: Promise.resolve(64000), closed: 0, async close() { this.closed++ } }
      gateways.push(handle)
      return handle
    },
    async startNative(params) {
      const exit = Promise.withResolvers()
      const app = {
        params, exit: exit.resolve, exited: exit.promise, focused: 0, stopped: 0,
        async focus() { this.focused++ },
        async stop() { this.stopped++; exit.resolve('exit') },
      }
      natives.push(app)
      return app
    },
    ...options,
  }))
  await host.start({
    signal: lifetime.signal,
    companion: {
      stateDirectory,
      models: { catalog: () => [] },
      assertActive() { if (!current) throw new Error('revoked') },
    },
    assertCurrent() {
      lifetime.signal.throwIfAborted()
      if (!current) throw new Error('revoked')
    },
    onShutdown(handler) { shutdown = handler },
    ready() { ready = true },
  })
  assert.equal(ready, true)
  const disable = async () => {
    lifetime.abort()
    return shutdown('disable')
  }
  t.after(disable)
  return {
    ...host, stateDirectory, gateways, natives, disable,
    revoke() { current = false },
  }
}

test('the shipping single file registers exactly the approved row offline without CLI or environment startup', async t => {
  const cwd = directory(t)
  const options = { cwd, env: { HOME: cwd, PATH: '', PORT: 'invalid', ALIYUN_API_KEY: 'synthetic' }, timeout: 10000 }
  const run = (...args) => execFileSync(process.execPath, args, options).toString()
  run(join(root, 'scripts/build.mjs'))
  const file = join(cwd, 'index.mjs')
  copyFileSync(join(root, pkg.exports['.']), file)
  assert.equal(run(file), '')
  assert.equal(run('--input-type=module', '-e', `
    process.env = new Proxy(process.env, {
      get(env, key) {
        if (/^(ALIYUN|DASHSCOPE|GEMINI|GOOGLE|OPENAI|SKYPILOT)_/.test(key))
          throw new Error('Provider initialization during plugin import')
        return env[key]
      },
    })
    await import('./index.mjs')
  `), '')
  const backend = await import(file)
  assert.deepEqual(Object.keys(backend), [row.export])
  const plugin = backend[row.export]
  assert.deepEqual(plugin.inject, row.inject)
  const { definition, services, start, call } = register(plugin)
  const [managed] = row.capabilities.managedServices
  assert.equal(definition.id, managed.id)
  const expected = managedServiceCapabilities(definition.id, definition.configSchema, definition.checkSchema)
  assert.deepEqual([...services.keys()], row.services)
  assert.deepEqual([
    ...expected, ...Array.from(services.values(), ({ handler, ...service }) => service),
  ], row.capabilities.services)
  let shutdown
  const init = {
    signal: new AbortController().signal, assertCurrent() {}, ready() {},
    onShutdown(handler) { shutdown = handler },
  }
  await assert.rejects(start(init))
  await start({ ...init, companion: { stateDirectory: cwd, assertActive() {}, models: { catalog: () => [] } } })
  assert.match((await call('companion.attest')).digest, /^[a-f0-9]{64}$/)
  const status = await call('companion.status')
  assert.equal(status.running, false)
  assert.equal(status.configured, false)
  if (status.supported) assert.deepEqual(await call('launch'), { action: 'configure' })
  assert.deepEqual(await shutdown('disable'), { state: 'settled' })
  assert.deepEqual(readdirSync(cwd), ['index.mjs'])
})

test('the plugin exposes only the current profile settings and admitted effects', async t => {
  const file = join(directory(t), 'manager.mjs')
  await bundle('src/manager.mjs', file)
  const { createPlugin } = await import(file)
  const { call, gateways } = await fixture(t, { models: undefined }, createPlugin)
  const config = await call('config.get')
  assert.equal(config.revision, 0)
  assert.equal(config.live.provider, 'aliyun')
  const { hasKey: liveKey, ...live } = config.live
  const { hasKey: manualKey, ...manual } = config.manual
  assert.equal(liveKey, false)
  assert.equal(manualKey, false)
  assert.deepEqual(config.profiles, { live: [], manual: [] })
  const input = { revision: config.revision, reuse: config.reuse, live, manual, mode: 'manual' }
  assert.deepEqual(await call('config.save', {}, { ...input, profiles: config.profiles }), { action: 'invalid' })
  for (const name of ['config.save', 'test.live', 'test.cua'])
    await assert.rejects(call(name, { admission: undefined }, input))
  await assert.rejects(call('config.get', { scope: { ...scope, profileId: 'other' } }))
  assert.deepEqual(await call('config.save', {}, input), { action: 'saved' })
  assert.deepEqual(await call('config.save', {}, input), { action: 'conflict' })
  assert.equal((await call('config.get')).revision, 1)
  assert.deepEqual(await call('test.live'), { action: 'unconfigured' })
  assert.deepEqual(await call('test.cua'), { action: 'unconfigured' })
  assert.deepEqual(gateways, [])
})

test('exposes supported manual targets only on config.get', async t => {
  const file = join(directory(t), 'manager.mjs')
  await bundle('src/manager.mjs', file)
  const { createPlugin } = await import(file)
  const { call, services } = await fixture(t, { models: undefined }, createPlugin)
  assert.deepEqual([...services.keys()], row.services)
  const config = await call('config.get')
  const [deepseek, openai, bailian] = config.manualOffTargets
  assert.deepEqual(bailian.baseUrls, [])
  assert.ok(bailian.models.includes('qwen4-max'))
  assert.ok(!bailian.models.includes('qwen3.8-2.4t-a95b'))
  assert.deepEqual([deepseek, openai], [
    {
      baseUrls: [
        'https://api.deepseek.com',
        'https://api.deepseek.com/v1',
        'https://api.deepseek.com/chat/completions',
        'https://api.deepseek.com/v1/chat/completions',
      ],
      models: ['deepseek-flash'],
    },
    {
      baseUrls: [
        'https://api.openai.com',
        'https://api.openai.com/v1',
        'https://api.openai.com/v1/chat/completions',
      ],
      models: ['gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5'],
    },
  ])
  assert.ok(!JSON.stringify(config).includes('"wire"'))
  assert.ok(!JSON.stringify(config).includes('keyRef'))
  assert.deepEqual(Object.keys(await call('companion.status')), ['supported', 'configured', 'running'])
  const { hasKey: _liveKey, ...live } = config.live
  const { hasKey: _manualKey, ...manual } = config.manual
  const input = { revision: config.revision, mode: config.mode, live, reuse: config.reuse, manual }
  assert.deepEqual(
    await call('config.save', {}, { ...input, manualOffTargets: config.manualOffTargets }),
    { action: 'invalid' },
  )
})

test('queries, unsupported platforms, missing models and unauthorized requests cannot start a companion', async t => {
  const host = await fixture(t)
  assert.deepEqual(await host.call('companion.status'), { supported: true, configured: true, running: false })
  for (const overrides of [
    { source: 'client-cli' }, { scope: { ...scope, profileId: 'other' } }, { scope: undefined },
    { admission: undefined }, { signal: AbortSignal.abort() },
  ]) await assert.rejects(host.call('launch', overrides))
  host.revoke()
  await assert.rejects(host.call('launch'))
  assert.deepEqual(host.gateways, [])
  const unsupported = await fixture(t, { supported: false })
  assert.equal((await unsupported.call('companion.status')).supported, false)
  await assert.rejects(unsupported.call('launch'))
  assert.deepEqual(unsupported.gateways, [])
  const empty = await fixture(t, { models: { configured: () => false, snapshot: () => undefined } })
  assert.deepEqual(await empty.call('launch'), { action: 'configure' })
  assert.deepEqual(empty.gateways, [])
})

test('tracePrivacy preserves event order and only includes local diagnostic fields', async t => {
  const { call, gateways, stateDirectory } = await fixture(t)
  await call('launch')
  const { onOperation } = gateways[0].opts
  const events = [
    { stage: 'session', turn: 0 },
    { stage: 'tool', turn: 1, tool: 'run_desktop_automation', source: 'live' },
    { stage: 'document.write', turn: 1, requestId: 1, runId: 2, round: 3, target: 'destination', bodyFocused: false, step: 2 },
    { stage: 'model.tool', turn: 1, tool: 'work_step', action: 'read' },
    { stage: 'tool.skipped', turn: 1, reason: 'write_not_ready' },
    { stage: 'document.error', turn: 1, reason: 'model_invalid_json' },
    { stage: 'command.dispatch', turn: 1, taskId: 7, basisFrameId: 40, dispatchFrameId: 41 },
    { stage: 'effect', turn: 1, taskId: 7, evidence: 'goal', status: 'verified' },
    { stage: 'automation.result', turn: 1, activeMs: 2450, requests: 4, retries: 1 },
    { stage: 'result', turn: 1, step: 1, action: 'click', status: 'cancelled_by_user', reason: 'superseded' },
  ]
  const privateFields = { text: 'private', name: 'synthetic-person', windowTitle: 'private-title', apiKey: 'secret', jpegBase64: 'screen' }
  for (const event of events) onOperation({ ...event, ...privateFields, args: privateFields })
  await call('stop')
  const path = join(stateDirectory, 'operations.jsonl')
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const rows = readFileSync(path, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(Object.values(privateFields).filter(value => JSON.stringify(rows).includes(value)), [])
  assert.deepEqual(rows.map(({ at, sequence, ...event }, index) => {
    assert.equal(sequence, index + 1)
    assert.ok(Number.isFinite(Date.parse(at)))
    return event
  }), events)
})

test('operation logs rotate at a line boundary and retain only the last backup', async t => {
  const { call, gateways, stateDirectory } = await fixture(t)
  const path = join(stateDirectory, 'operations.jsonl')
  const previous = join(stateDirectory, 'operations.1.jsonl')
  const existing = '{}\n'.repeat(Math.floor(256 * 1024 / 3))
  writeFileSync(path, existing, { mode: 0o600 })
  writeFileSync(previous, 'older\n', { mode: 0o600 })
  await call('launch')
  gateways[0].opts.onOperation({ stage: 'session', turn: 0 })
  await call('stop')
  assert.equal(readFileSync(previous, 'utf8'), existing)
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).stage, 'session')
  assert.deepEqual(readdirSync(stateDirectory).sort(), ['operations.1.jsonl', 'operations.jsonl'])
})

test('operation logs never follow a symlink or block normal stop on a write error', async t => {
  const { call, gateways, stateDirectory } = await fixture(t)
  const target = join(stateDirectory, 'models.json')
  writeFileSync(target, '{}')
  symlinkSync(target, join(stateDirectory, 'operations.jsonl'))
  await call('launch')
  gateways[0].opts.onOperation({ stage: 'session', turn: 0 })
  assert.deepEqual(await call('stop'), { action: 'stopped' })
  assert.equal(readFileSync(target, 'utf8'), '{}')
})

test('one launch per instance, later clicks focus, and repeated stop releases the listener once', async t => {
  const { call, gateways, natives, stateDirectory } = await fixture(t)
  const request = new AbortController()
  const results = await Promise.all([call('launch', { signal: request.signal }), call('launch')])
  assert.deepEqual(results, [{ action: 'launched' }, { action: 'launched' }])
  request.abort()
  assert.equal(gateways.length, 1)
  assert.equal(natives.length, 1)
  const { opts } = gateways[0]
  assert.equal(opts.host, '127.0.0.1')
  assert.equal(opts.port, 0)
  assert.equal(opts.liveFrameMinIntervalMs, 600)
  assert.equal(opts.cuaPostActionFrameWaitMs, 300)
  assert.equal(opts.dbPath, join(stateDirectory, 'tasks.sqlite'))
  assert.deepEqual(opts.managed.snapshot(), factories)
  const { params } = natives[0]
  assert.equal(params.endpoint, 'ws://127.0.0.1:64000/v1/session')
  assert.match(params.token, /^[A-Za-z0-9_-]{43}$/)
  assert.equal(params.token, opts.managed.token)
  assert.equal(params.afterRestart, false)
  assert.equal(params.stateDirectory, stateDirectory)
  assert.equal(params.signal.aborted, false)
  assert.deepEqual(await call('launch'), { action: 'focused' })
  assert.equal(natives[0].focused, 1)
  assert.equal((await call('companion.status')).running, true)
  assert.deepEqual(await Promise.all([call('stop'), call('stop')]), [{ action: 'stopped' }, { action: 'stopped' }])
  assert.equal(natives[0].stopped, 1)
  assert.equal(gateways[0].closed, 1)
  assert.throws(opts.managed.assertCurrent)
  assert.equal((await call('companion.status')).running, false)
})

test('launchStageFailure reports only a fixed stage and manual retry, releasing each gateway', async t => {
  const stages = { download: '下载', unpack: '解包', app: '应用校验', host: '宿主校验', ready: '就绪超时' }
  let launchStage
  const { call, gateways, warnings } = await fixture(t, {
    async startNative({ token }) {
      throw Object.assign(new Error('private-url?token=' + token), { launchStage })
    },
  })
  for (launchStage of Object.keys(stages)) {
    const index = warnings.length
    await assert.rejects(call('launch'), error => {
      assert.match(error.message, new RegExp(stages[launchStage] + '.*再次启动'))
      assert.doesNotMatch(error.message, /private-url|token/)
      assert.deepEqual(warnings[index], [error.message])
      return true
    })
    assert.equal(gateways.length, index + 1)
    assert.equal(gateways[index].closed, 1)
    assert.equal((await call('companion.status')).running, false)
  }
})

test('launchStageFailure keeps an unconfirmed stop distinct from a normal retry', async t => {
  const { call, disable, warnings } = await fixture(t, {
    async startNative() {
      throw Object.assign(new Error('private detail'), { launchStage: 'ready', shutdown: 'unknown' })
    },
  })
  await assert.rejects(call('launch'), /就绪超时.*退出未确认/)
  assert.doesNotMatch(warnings[0][0], /private|刷新状态后再次启动/)
  assert.deepEqual(await disable(), { state: 'unknown' })
})

test('a failed native handoff closes the gateway and a retry uses a fresh token', async t => {
  const { call, gateways } = await fixture(t, { startNative: async () => { throw new Error('failed') } })
  await assert.rejects(call('launch'))
  await assert.rejects(call('launch'))
  assert.equal(gateways[0].closed, 1)
  assert.equal(gateways[1].closed, 1)
  assert.notEqual(gateways[0].opts.managed.token, gateways[1].opts.managed.token)
})

test('attestation exposes only the manager digest and the grant survives a native restart', async t => {
  const { call, gateways, natives, stateDirectory, disable } = await fixture(t)
  const attest = overrides => call('companion.attest', overrides)
  const result = await attest()
  assert.match(result.digest, /^[a-f0-9]{64}$/)
  assert.deepEqual(gateways, [])
  await assert.rejects(attest({ source: 'client-cli' }))
  await assert.rejects(attest({ scope: { ...scope, profileId: 'other' } }))
  assert.deepEqual(await call('launch'), { action: 'launched' })
  const { hostGrant } = natives[0].params
  assert.match(hostGrant, /^[a-f0-9]{64}$/)
  assert.deepEqual(result, { digest: createHash('sha256').update(hostGrant, 'utf8').digest('hex') })
  assert.ok(!JSON.stringify(gateways[0].opts).includes(hostGrant))
  assert.deepEqual(await call('companion.status'), { supported: true, configured: true, running: true })
  natives[0].exit('restart')
  await setImmediate()
  assert.equal(natives[1].params.hostGrant, hostGrant)
  assert.deepEqual(await attest(), result)
  assert.deepEqual(readdirSync(stateDirectory), [])
  await disable()
  await assert.rejects(attest())
  const next = await fixture(t)
  assert.notEqual((await next.call('companion.attest')).digest, result.digest)
})

test('stop and disable cancel a pending launch and clean up even a late native handle', async t => {
  for (const via of ['stop', 'disable']) {
    const pending = Promise.withResolvers(), started = Promise.withResolvers()
    const { call, disable, gateways } = await fixture(t, {
      startNative(params) { started.resolve(params); return pending.promise },
    })
    const launch = assert.rejects(call('launch'))
    const { signal } = await started.promise
    const stopped = via === 'stop' ? call('stop') : disable()
    await setImmediate()
    assert.ok(signal.aborted)
    let closed = false
    pending.resolve({ async stop() { closed = true }, exited: Promise.resolve('restart') })
    await Promise.all([stopped, launch])
    assert.ok(closed)
    assert.equal(gateways.length, 1)
    assert.equal(gateways[0].closed, 1)
  }
})

test('only a native authorization restart relaunches with fresh credentials', async t => {
  const { call, gateways, natives, disable } = await fixture(t)
  await call('launch')
  natives[0].exit('restart')
  await setImmediate()
  assert.equal(natives.length, 2)
  assert.equal(natives[1].params.afterRestart, true)
  assert.notEqual(natives[0].params.token, natives[1].params.token)
  assert.equal(gateways[0].closed, 1)
  assert.throws(gateways[0].opts.managed.assertCurrent)
  natives[1].exit('exit')
  await setImmediate()
  assert.equal((await call('companion.status')).running, false)
  assert.equal(gateways[1].closed, 1)
  assert.equal(natives.length, 2)
  await call('launch')
  assert.deepEqual(await disable(), { state: 'settled' })
  assert.equal(natives[2].stopped, 1)
  assert.equal(gateways[2].closed, 1)
  await assert.rejects(call('launch'))
})

test('the bundled gateway accepts reconnects only for the live native instance and releases the port', async t => {
  const file = join(directory(t), 'gateway.mjs')
  await bundle('src/manager.mjs', file)
  const { createPlugin } = await import(file)
  const { call, natives, stateDirectory, revoke, disable } = await fixture(t, { createGatewayServer: undefined }, createPlugin)
  await call('launch')
  const { endpoint, token } = natives[0].params
  const connect = credential => {
    const socket = new WebSocket(endpoint, { headers: { Authorization: 'Bearer ' + credential } })
    return once(socket, 'open').then(() => socket)
  }
  await assert.rejects(connect('invalid'), /403/)
  const first = await connect(token)
  first.close()
  await once(first, 'close')
  const next = await connect(token)
  assert.equal(natives.length, 1)
  next.close()
  await once(next, 'close')
  revoke()
  await assert.rejects(connect(token), /403/)
  assert.deepEqual(await disable(), { state: 'settled' })
  await assert.rejects(connect(token), { code: 'ECONNREFUSED' })
  assert.deepEqual(readdirSync(stateDirectory), ['tasks.sqlite'])
})

test('the bundled gateway rechecks an interrupted click after relaunch before continuing the list', { timeout: 10000 }, async t => {
  const file = join(directory(t), 'gateway.mjs')
  await bundle('src/manager.mjs', file)
  const { createPlugin } = await import(file)
  let live, turns = 0
  const models = { snapshot: () => ({
    liveFactory: () => ({
      async connect({ callbacks }) {
        live = callbacks
        live.onReady()
      },
      isOpen: () => true, sendVideoFrame() {}, sendToolResponse() {}, close() {},
    }),
    cuaFactory: () => ({
      async nextTurn() {
        const point = [{ x: 100, y: 200 }, { x: 400, y: 300 }][turns++]
        return { interactionId: String(turns), calls: [{ id: 'hit', name: 'click', args: { ...point, done: true } }] }
      },
    }),
  }) }
  const { call, natives } = await fixture(t, { createGatewayServer: undefined, models }, createPlugin)
  async function launch(x) {
    await call('launch')
    const { endpoint, token } = natives.at(-1).params
    const socket = new WebSocket(endpoint, { headers: { Authorization: 'Bearer ' + token } })
    const messages = on(socket, 'message', { close: ['close'], signal: t.signal })
    await once(socket, 'open')
    const send = message => socket.send(JSON.stringify(message))
    async function next(type, phase) {
      while (true) {
        const { value: [raw] } = await messages.next()
        const message = JSON.parse(raw)
        assert.notEqual(message.type, 'session.error')
        if (message.type === 'command.dispatch' && message.op !== 'ready') continue
        if (message.type === 'command.dispatch') assert.equal(type, message.type)
        if (message.type === type && (!phase || message.task?.phase === phase)) return message
      }
    }
    send({ type: 'session.start', sessionId: 'list', singleWindow: false,
      display: { id: 1, widthPoints: 1440, heightPoints: 900, scaleFactor: 2 } })
    const ready = await next('session.ready')
    assert.ok(ready.features?.includes('task-control'))
    const frame = frameId => send({ type: 'media.frame', frameId, captureNtpMs: 1000 + frameId * 100,
      displayGeneration: 1, widthPx: 1440, heightPx: 900, jpegBase64: 'list' + frameId, frontmostBundleId: 'test.list' })
    frame(1)
    socket.ping()
    await once(socket, 'pong')
    async function inspect(count, frameId) {
      const command = await next('command.dispatch')
      assert.equal(command.action.kind, 'inspect')
      const axSnapshot = 'TREE:\nAXWindow "list"\n' + ['one', 'two'].map((name, i) =>
        '  AXCheckBox "' + name + '" value="' + Number(i < count) + '" @(' + x + ',' + (200 + i * 100) + ')').join('\n')
      send({ type: 'command.result', commandId: command.commandId, status: 'ok', axSnapshot,
        axControls: { frameId, activeDisplayId: 1, displayGeneration: 1, bundleId: 'test.list', lineageId: 'window' + x, controls: [] } })
      return command.action
    }
    return { send, next, frame, inspect }
  }
  const first = await launch(100)
  const goal = '勾选前两项'
  live.onTranscript({ role: 'user', text: goal, final: true })
  live.onToolCall([{ id: 'do', name: 'run_desktop_automation', args: { goal } }])
  await first.inspect(0, 1)
  const hit = await first.next('command.dispatch')
  assert.equal(hit.action.kind, 'click')
  assert.deepEqual(hit.action.point, { x: 100, y: 200 })
  first.send({ type: 'input.nack', scope: 'click', revision: 1, latestValidFrameId: 2, observedAtNtpMs: 1150 })
  first.send({ type: 'command.result', commandId: hit.commandId, status: 'ok', actionCompletedAtNtpMs: 1140 })
  const interrupted = await first.next('session.status', 'paused')
  assert.equal(interrupted.task.reason, 'takeover')
  await call('stop')
  const second = await launch(400)
  const { task } = await second.next('session.status', 'paused')
  assert.equal(task.taskId, interrupted.task.taskId)
  assert.equal(task.reason, 'uncertain')
  assert.equal(task.verified, 0)
  assert.equal(turns, 1)
  second.send({ type: 'task.control', action: 'resume', taskId: task.taskId, runId: task.runId })
  assert.equal((await second.inspect(1, 1)).localOnly, true)
  assert.equal((await second.next('session.status', 'thinking')).task.verified, 1)
  const next = await second.next('command.dispatch')
  assert.equal(next.action.kind, 'click')
  assert.deepEqual(next.action.point, { x: 400, y: 300 })
  second.send({ type: 'command.result', commandId: next.commandId, status: 'ok', actionCompletedAtNtpMs: 1150 })
  second.frame(2)
  await second.inspect(2, 2)
  const done = await second.next('session.status', 'done')
  assert.equal(done.task.taskId, task.taskId)
  assert.equal(done.task.verified, 2)
  assert.equal(turns, 2)
})

test('revocation during model lookup prevents gateway creation', async t => {
  const pending = Promise.withResolvers()
  const host = await fixture(t, { models: { snapshot: () => pending.promise } })
  const launch = assert.rejects(host.call('launch'))
  await setImmediate()
  host.revoke()
  pending.resolve(factories)
  await launch
  assert.deepEqual(host.gateways, [])
})

test('a refused gateway bind closes its resources without handing off a token', async t => {
  let closed = false
  const host = await fixture(t, {
    createGatewayServer: () => ({
      ready: Promise.reject(new Error('bind failed')),
      async close() { closed = true },
    }),
  })
  await assert.rejects(host.call('launch'))
  assert.ok(closed)
  assert.deepEqual(host.natives, [])
})

test('stop during authorization restart wins over a pending gateway close', async t => {
  const { call, gateways, natives } = await fixture(t)
  await call('launch')
  const closing = Promise.withResolvers()
  gateways[0].close = () => closing.promise
  natives[0].exit('restart')
  await setImmediate()
  const stopped = call('stop')
  await setImmediate()
  closing.resolve()
  await stopped
  assert.equal(natives.length, 1)
  assert.equal((await call('companion.status')).running, false)
})

test('revocation fences both active frames and a reconnect without waiting for shutdown', async t => {
  const { call, gateways, revoke } = await fixture(t)
  await call('launch')
  const { managed } = gateways[0].opts
  revoke()
  assert.throws(managed.assertCurrent, /revoked/)
  assert.throws(managed.assertActive, /revoked/)
  await assert.rejects(call('launch'), /revoked/)
})

test('an unconfirmed native stop still closes the gateway and reports unknown to AGH', async t => {
  const { call, gateways, natives, disable } = await fixture(t)
  await call('launch')
  natives[0].stop = async () => { throw new Error('native stop failed') }
  assert.deepEqual(await disable(), { state: 'unknown' })
  assert.equal(gateways[0].closed, 1)
  assert.throws(gateways[0].opts.managed.assertActive)
})

test('handoffStop invalidates the session and reports an unconfirmed handoff to AGH', async t => {
  const { call, gateways, natives, disable } = await fixture(t)
  await call('launch')
  natives[0].stop = async () => 'unknown'
  await assert.rejects(call('stop'), /shutdown unconfirmed/)
  assert.equal(gateways[0].closed, 1)
  assert.throws(gateways[0].opts.managed.assertCurrent)
  assert.equal((await call('companion.status')).running, false)
  assert.deepEqual(await disable(), { state: 'unknown' })
})

test('handoffStop does not acknowledge disable while the failed start reports an unconfirmed exit', async t => {
  const started = Promise.withResolvers()
  const { call, disable, gateways } = await fixture(t, {
    async startNative({ signal }) {
      started.resolve()
      await once(signal, 'abort')
      throw Object.assign(new Error('SkyPilot shutdown unconfirmed'), { shutdown: 'unknown' })
    },
  })
  const launch = assert.rejects(call('launch'))
  await started.promise
  assert.deepEqual(await disable(), { state: 'unknown' })
  await launch
  assert.equal(gateways[0].closed, 1)
})

test('handoffStop keeps an unconfirmed exit through later shutdown, including a failed start', async t => {
  for (const pending of [true, false]) {
    const { call, natives, disable, gateways } = await fixture(t, pending ? {
      async startNative() { throw Object.assign(new Error('SkyPilot shutdown unconfirmed'), { shutdown: 'unknown' }) },
    } : {})
    if (pending) await assert.rejects(call('launch'), /shutdown unconfirmed/)
    else {
      await call('launch')
      natives[0].exit('unknown')
      await setImmediate()
    }
    assert.equal(gateways[0].closed, 1)
    await assert.rejects(call('stop'), /shutdown unconfirmed/)
    assert.deepEqual(await disable(), { state: 'unknown' })
  }
})

test('handoffStop permits an explicit fresh launch after an unconfirmed stop', async t => {
  const { call, gateways, natives, disable } = await fixture(t)
  await call('launch')
  natives[0].stop = async () => 'unknown'
  await assert.rejects(call('stop'), /shutdown unconfirmed/)
  assert.deepEqual(await call('launch'), { action: 'launched' })
  assert.notEqual(gateways[0].opts.managed.token, gateways[1].opts.managed.token)
  assert.deepEqual(await disable(), { state: 'settled' })
})
