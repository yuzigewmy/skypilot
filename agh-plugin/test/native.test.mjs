import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { createNativeLauncher, desktopSupported } from '../src/native.mjs'

function directory(t) {
  const root = mkdtempSync(join(tmpdir(), 'companion test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

test('only Apple silicon macOS 14+ and the embedded AGH desktop runtime are supported', t => {
  const root = directory(t)
  const runtime = { platform: 'darwin', arch: 'arm64', execPath: join(root, 'node') }
  assert.equal(desktopSupported(runtime, '23.0.0'), false)
  const contents = join(root, 'AGH.app/Contents')
  runtime.execPath = join(contents, 'Resources/node/node')
  mkdirSync(dirname(runtime.execPath), { recursive: true })
  writeFileSync(runtime.execPath, '')
  assert.equal(desktopSupported(runtime, '23.0.0'), false)
  const identify = id => writeFileSync(join(contents, 'Info.plist'),
    `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`)
  identify('org.other.app')
  assert.equal(desktopSupported(runtime, '23.0.0'), false)
  identify('com.agnesai.harness.desktop')
  assert.equal(desktopSupported(runtime, '22.6.0'), false)
  assert.equal(desktopSupported({ ...runtime, arch: 'x64' }, '23.0.0'), false)
  assert.equal(desktopSupported({ ...runtime, platform: 'linux' }, '23.0.0'), false)
  if (process.platform === 'darwin') assert.equal(desktopSupported(runtime, '23.0.0'), true)
})

function fixture(t, behavior = '') {
  const stateDirectory = directory(t)
  const app = join(stateDirectory, 'releases/1/SkyPilot.app')
  const binary = join(app, 'Contents/MacOS/SkyPilot')
  mkdirSync(dirname(binary), { recursive: true })
  const node = process.execPath.replaceAll("'", "'\\''")
  writeFileSync(binary, `#!/bin/sh\nexec '${node}' "$0.cjs" "$@"\n`, { mode: 0o700 })
  writeFileSync(binary + '.cjs', `
    const assert = require('node:assert/strict')
    const fs = require('node:fs')
    const pipe = new (require('node:net').Socket)({ fd: 3, readable: true, writable: true })
    let id
    function reply(type, instance = id) {
      pipe.write(JSON.stringify({ type, id: instance.toUpperCase() }) + '\\n')
    }
    require('node:readline').createInterface({ input: pipe }).on('line', line => {
      const message = JSON.parse(line)
      const { type } = message
      if (type === 'launch') {
        assert.equal(id, undefined)
        id = message.id
        assert.match(id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
        assert.equal(message.parentPid, process.ppid)
        assert.equal(message.endpoint, 'ws://127.0.0.1:50001/v1/session')
        assert.match(message.token, /^[A-Za-z0-9_-]{43}$/)
        assert.match(message.hostGrant, /^[a-f0-9]{64}$/)
        assert.equal(typeof message.afterRestart, 'boolean')
        assert.ok(message.expiresAt > Date.now() && message.expiresAt <= Date.now() + 30000)
        assert.equal(process.argv.length, 2)
        assert.ok(!JSON.stringify(process.env).includes(message.token))
        assert.ok(!JSON.stringify(process.env).includes(message.hostGrant))
        assert.equal(process.env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin')
        assert.ok(!Object.keys(process.env).some(key => /^(AGH|SKYPILOT|DYLD|DASHSCOPE|NODE_OPTIONS)/.test(key)))
      } else assert.deepEqual(message, { type, id })
      fs.appendFileSync('events', type + ' ' + process.pid + '\\n')
      ${behavior}
      if (type === 'launch') reply('ready')
      if (type === 'focus') reply('focused')
      if (type === 'stop') process.exit(0)
    })
  `)
  const controller = new AbortController()
  const { signal } = controller
  t.after(() => controller.abort())
  const params = {
    endpoint: 'ws://127.0.0.1:50001/v1/session', token: randomBytes(32).toString('base64url'),
    hostGrant: randomBytes(32).toString('hex'),
    afterRestart: false, stateDirectory, signal, assertCurrent() { signal.throwIfAborted() },
  }
  const start = (options = {}, launchDeadline) => createNativeLauncher({
    ensureApp: async context => {
      assert.deepEqual(context, { stateDirectory, signal, assertCurrent: params.assertCurrent })
      return app
    },
    ...options,
  })({ ...params, launchDeadline })
  return {
    start, app, binary, controller,
    events: () => readFileSync(join(stateDirectory, 'events'), 'utf8').trim().split('\n'),
  }
}

test('launch, focus and stop use only the owned process and its private duplex pipe', async t => {
  const { start, events } = fixture(t)
  const native = await start()
  await Promise.all([native.focus(), native.focus()])
  await Promise.all([native.stop(), native.stop()])
  assert.equal(await native.exited, 'exit')
  assert.deepEqual(events(), ['launch', 'focus', 'stop'].map(type => type + ' ' + native.pid))
  await assert.rejects(native.focus())
})

test('launch refuses other profiles, symlinks and revoked installs before spawning', async t => {
  const own = fixture(t)
  const other = fixture(t)
  await assert.rejects(own.start({ ensureApp: () => other.app }))
  rmSync(own.binary)
  symlinkSync(other.binary, own.binary)
  await assert.rejects(own.start())
  await assert.rejects(other.start({ ensureApp() { other.controller.abort(); return other.app } }))
  assert.throws(other.events, { code: 'ENOENT' })
})

test('failed spawn, invalid ready replies and early exit fail the handoff', async t => {
  const missing = fixture(t)
  writeFileSync(missing.binary, '#!/missing/interpreter\n')
  await assert.rejects(missing.start())
  writeFileSync(missing.binary, '#!/bin/sh\nexit 9\n')
  await assert.rejects(missing.start(), /channel closed/)
  for (const behavior of [
    "if (type === 'launch') return reply('ready', 'foreign')",
    "if (type === 'launch') return pipe.write('invalid\\n')",
    "if (type === 'launch') process.exit(1)",
    "if (type === 'launch') return reply('restart')",
  ]) await assert.rejects(fixture(t, behavior).start({ readyTimeoutMs: 1000 }))
})

test('launchStageFailure distinguishes a rejected host handshake from a ready timeout', async t => {
  const rejected = fixture(t, "if (type === 'launch') process.exit(1)")
  await assert.rejects(rejected.start(), { launchStage: 'host', message: /channel closed/ })
  const stalled = fixture(t, "if (type === 'launch') return")
  await assert.rejects(stalled.start({ readyTimeoutMs: 200 }), { launchStage: 'ready', message: /timed out/ })
  assert.deepEqual(stalled.events().map(line => line.split(' ')[0]), ['launch', 'stop'])
})

test('launchStageFailure fits the failed ready handshake and shutdown into the remaining launch budget', async t => {
  const hung = fixture(t, 'return')
  const began = performance.now()
  await assert.rejects(hung.start({ readyTimeoutMs: 200 }, began + 400), { launchStage: 'ready', shutdown: 'unknown' })
  const elapsed = performance.now() - began
  t.diagnostic('launchStageFailure shutdown elapsedMs=' + Math.round(elapsed))
  assert.ok(elapsed < 1000)
})

test('a hung handoff is bounded and a running child stops on revocation', async t => {
  const hung = fixture(t, 'return')
  await assert.rejects(hung.start({ readyTimeoutMs: 100, stopGraceMs: 100 }))
  const active = fixture(t)
  const native = await active.start()
  active.controller.abort()
  assert.equal(await native.exited, 'exit')
  assert.deepEqual(active.events(), ['launch ' + native.pid, 'stop ' + native.pid])
})

function handoff(t, mode) {
  const app = fixture(t, `
    if (type === 'launch') {
      require('node:child_process').spawn(process.execPath, [__filename + '.peer.cjs', id], {
        stdio: ['ignore', 'ignore', 'ignore', 3],
      })
      if ('${mode}' === 'overlap') {
        // Keep the launcher alive without letting its socket buffer commands meant for the peer.
        pipe.destroy()
        return setTimeout(() => process.exit(0), 900)
      }
      process.exit(0)
    }
  `)
  writeFileSync(app.binary + '.cjs.peer.cjs', `
    const id = process.argv[2]
    const pipe = new (require('node:net').Socket)({ fd: 3, readable: true, writable: true })
    const log = event => require('node:fs').appendFileSync('events', event + ' ' + process.pid + '\\n')
    const reply = type => pipe.write(JSON.stringify({ type, id }) + '\\n')
    pipe.on('end', () => { log('disconnected'); process.exit(0) })
    require('node:readline').createInterface({ input: pipe }).on('line', line => {
      const { type } = JSON.parse(line)
      log(type)
      if (type === 'focus') reply('focused')
      if (type === 'stop' && '${mode}' === 'normal') process.exit(0)
    })
    setTimeout(() => { log('expired'); process.exit(0) }, 705)
    reply('${mode}' === 'invalid' ? 'unexpected' : 'ready')
  `)
  return app
}

for (const mode of ['normal', 'stop', 'revoke', 'overlap']) {
  test('handoffStop bounds the private channel after launcher exit: ' + mode, async t => {
    const { start, events, controller } = handoff(t, mode)
    const native = await start({ stopGraceMs: 50 })
    await native.focus()
    const peer = events()[1].split(' ')[1]
    assert.notEqual(peer, String(native.pid))
    const began = performance.now()
    if (mode === 'revoke') controller.abort()
    const [stopped, again, exited] = await Promise.all([native.stop(), native.stop(), native.exited])
    const elapsed = performance.now() - began
    t.diagnostic('handoffStop ' + mode + ' elapsedMs=' + Math.round(elapsed) + ' result=' + exited)
    assert.ok(elapsed < 400)
    assert.equal(stopped, mode === 'normal' ? 'exit' : 'unknown')
    assert.equal(again, stopped)
    assert.equal(exited, stopped)
    await assert.rejects(native.focus())
    if (mode !== 'normal') {
      for (let i = 0; i < 50 && !events().includes('disconnected ' + peer); i++) await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.deepEqual(events(), ['launch ' + native.pid, 'focus ' + peer, 'stop ' + peer,
      ...(mode === 'normal' ? [] : ['disconnected ' + peer])])
  })
}

test('handoffStop preserves an unconfirmed shutdown when the handoff never became ready', async t => {
  const { start } = handoff(t, 'invalid')
  await assert.rejects(start({ stopGraceMs: 50 }), { shutdown: 'unknown' })
})

test('a late ready cannot revive an expired ticket after sleep', async t => {
  const { start } = fixture(t)
  const now = Date.now()
  t.mock.method(Date, 'now', () => now + 30000).mock.mockImplementationOnce(() => now)
  await assert.rejects(start(), /ticket expired/)
})

test('a failed focus retires the stale instance', { timeout: 15000 }, async t => {
  for (const behavior of [
    "if (type === 'focus') return",
    "if (type === 'focus') return reply('focused', 'foreign')",
    "if (type === 'focus') process.exit(1)",
  ]) {
    const { start } = fixture(t, behavior)
    const native = await start({ focusTimeoutMs: 150 })
    await assert.rejects(native.focus())
    assert.equal(await native.exited, 'exit')
    const next = await start()
    await next.stop()
  }
})

test('only an authenticated restart followed by clean process exit authorizes relaunch', async t => {
  for (const [behavior, expected] of [
    ["reply('restart'); pipe.end(() => process.exit(0))", 'restart'],
    ["reply('restart'); pipe.end(() => process.exit(1))", 'exit'],
    ["reply('restart', 'foreign'); pipe.end(() => process.exit(0))", 'exit'],
    ['process.exit(0)', 'exit'],
    ['process.exit(1)', 'exit'],
  ]) {
    const { start } = fixture(t, `if (type === 'launch') setImmediate(() => { ${behavior} })`)
    const native = await start()
    assert.equal(await native.exited, expected)
  }
})
