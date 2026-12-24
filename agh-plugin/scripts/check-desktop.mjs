// Run with an official arm64 Node distribution on macOS. No installed app is started.
import assert from 'node:assert/strict'
import { execFileSync, fork, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, sign as signProof } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, mkdtempDisposableSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { serveCompanionAttestations } from '../../../agnes-harness/packages/desktop/src/companion.mjs'
import { createNativeLauncher, desktopSupported } from '../src/native.mjs'

async function checkChannel(regular) {
  assert.ok(desktopSupported())
  const stateDirectory = process.cwd()
  const signal = AbortSignal.timeout(15000)
  const hostGrant = randomBytes(32).toString('hex')
  const digest = createHash('sha256').update(hostGrant).digest('hex')
  const reply = once(process, 'message', { signal })
  process.send({ type: 'companion-attest', digest })
  const [message] = await reply
  assert.deepEqual(message, { type: 'companion-attested', digest, ok: true })
  const launch = createNativeLauncher({ ensureApp: async () => join(stateDirectory, 'SkyPilot.app') })
  const started = launch({
    stateDirectory, signal, hostGrant, afterRestart: false,
    endpoint: 'ws://127.0.0.1:51429/v1/session', token: randomBytes(32).toString('base64url'),
    assertCurrent() { signal.throwIfAborted() },
  })
  if (!regular || process.argv[4] === 'owner') {
    await assert.rejects(started, /control channel closed/)
    assert.equal(existsSync(join(stateDirectory, 'pending-owner')), regular)
    return
  }
  const companion = await started
  try {
    assert.ok(existsSync(join(stateDirectory, 'Library/Caches/com.agnesai.skypilot.companion.lock')))
    await companion.focus()
    process.disconnect()
    assert.equal(await Promise.race([companion.exited, delay(3000, 'timeout', { ref: false })]), 'exit')
    assert.ok(!existsSync(`/tmp/agh-sp-${digest}.sock`))
  } finally {
    await companion.stop()
  }
}

async function runDesktop() {
  // Keep the same signed process and pin for both cases. Only AppKit registration changes.
  for (const policy of ['unregistered', 'regular']) {
    if (policy === 'regular') createRequire(import.meta.url)(resolve(process.execPath, '../../Resources/appkit.node'))
    const child = fork(import.meta.filename, ['cli', policy, process.argv[3]], {
      execPath: resolve(process.execPath, '../../Resources/node/node'),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    })
    serveCompanionAttestations(child)
    assert.deepEqual(await once(child, 'exit'), [0, null])
  }
}

function runFixture() {
  using home = mkdtempDisposableSync(join(tmpdir(), 'agh-desktop-'))
  const env = { HOME: home.path, CFFIXED_USER_HOME: home.path, TMPDIR: home.path, PATH: '/usr/bin:/bin' }
  const run = (command, args, options) => execFileSync('/usr/bin/' + command, args, { env, ...options })
  function bundle(name, identifier, extra) {
    const contents = join(home.path, name + '.app/Contents')
    mkdirSync(join(contents, 'MacOS'), { recursive: true })
    run('plutil', ['-convert', 'xml1', '-o', join(contents, 'Info.plist'), '-'], {
      input: JSON.stringify({ CFBundleIdentifier: identifier, CFBundleExecutable: name,
        CFBundlePackageType: 'APPL', ...extra }),
    })
    return contents
  }
  function sign(contents) {
    const app = resolve(contents, '..')
    run('codesign', ['--force', '--sign', '-', app])
    run('codesign', ['--verify', '--strict', app])
  }
  const host = bundle('DesktopProbe', 'com.agnesai.harness.desktop')
  const desktop = join(host, 'MacOS/DesktopProbe')
  const node = join(host, 'Resources/node/node')
  mkdirSync(join(host, 'Resources/node'), { recursive: true })
  copyFileSync(process.execPath, node)
  copyFileSync(process.execPath, desktop)
  run('clang', ['-bundle', '-undefined', 'dynamic_lookup', '-framework', 'AppKit',
    '-I', resolve(process.execPath, '../../include/node'), join(import.meta.dirname, 'check-desktop.m'),
    '-o', join(host, 'Resources/appkit.node')])
  sign(host)
  run('codesign', ['--verify', '--strict',
    '-R=identifier "node" and anchor apple generic and certificate leaf[subject.OU] = "HX7739G8FX"', node])
  const details = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', desktop], { env, encoding: 'utf8' })
  const [, hash] = details.stderr.match(/^CDHash=([a-f0-9]{40})$/m)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const key = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  const probe = bundle('SkyPilot', 'com.agnesai.skypilot.companion', {
    SkyPilotAGHApprovalKey: key, CFBundleShortVersionString: '0.1.0',
  })
  run('swiftc', ['-swift-version', '6', '-parse-as-library',
    resolve(import.meta.dirname, '../../macos/Sources/SkyPilotApp/CompanionChannel.swift'),
    resolve(import.meta.dirname, '../../macos/Sources/SkyPilotApp/DeviceApproval.swift'),
    join(import.meta.dirname, 'ChannelProbe.swift'), '-o', join(probe, 'MacOS/SkyPilot')])
  sign(probe)
  const approval = signProof(null, Buffer.from('skypilot-agh-host-v1:0.1.0:' + hash), privateKey)
  writeFileSync(join(home.path, 'agh-host.proof'), Buffer.concat([Buffer.from(hash), approval]))
  const check = mode => execFileSync(desktop, [import.meta.filename, 'desktop', mode], {
    env, cwd: home.path, stdio: ['ignore', 'inherit', 'inherit'], timeout: 30000,
  })
  check('legacy')
  rmSync(join(home.path, 'agh-host.proof'))
  run('plutil', ['-remove', 'SkyPilotAGHApprovalKey', join(probe, 'Info.plist')])
  run('plutil', ['-insert', 'SkyPilotAGHHostPolicy', '-string', 'device-owner-v1', join(probe, 'Info.plist')])
  sign(probe)
  check('owner')
  console.log('Passed signed desktop and Node checks, private IPC, FD3 focus, revocation and pending owner consent.')
}

if (process.argv[2] === 'cli') await checkChannel(process.argv[3] === 'regular')
else if (process.argv[2] === 'desktop') await runDesktop()
else runFixture()
