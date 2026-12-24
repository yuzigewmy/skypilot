// Run with AGH Desktop's own Node after building the local companion.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { createHash, randomBytes } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { serveCompanionAttestations } from '../../../agnes-harness/packages/desktop/src/companion.mjs'
import { createNativeLauncher, desktopSupported } from '../src/native.mjs'

assert.ok(desktopSupported(), 'Use the macOS AGH Desktop Node runtime')
const mac = resolve(import.meta.dirname, '../../macos')
const stateDirectory = mkdtempSync(join(tmpdir(), 'agh-channel-'))
const app = join(stateDirectory, 'releases/probe/SkyPilot.app')
const contents = join(app, 'Contents')
const signal = AbortSignal.timeout(60000)
const start = createNativeLauncher({ ensureApp: async () => app })
const hostGrant = randomBytes(32).toString('hex')
const digest = createHash('sha256').update(hostGrant).digest('hex')
const ipc = Object.assign(new EventEmitter(), {
  connected: true,
  send(reply) { ipc.emit('reply', reply) },
})
serveCompanionAttestations(ipc)
const launch = (afterRestart, grant = hostGrant) => start({
  stateDirectory, signal, afterRestart, hostGrant: grant,
  endpoint: 'ws://127.0.0.1:51429/v1/session',
  token: randomBytes(32).toString('base64url'),
  assertCurrent() { signal.throwIfAborted() },
})
try {
  mkdirSync(join(contents, 'MacOS'), { recursive: true })
  copyFileSync(join(mac, 'build/companion/SkyPilot.app/Contents/Info.plist'), join(contents, 'Info.plist'))
  // Keep the probe's single-instance check independent of a running SkyPilot.
  execFileSync('/usr/bin/plutil', ['-replace', 'CFBundleIdentifier', '-string', 'com.agnesai.skypilot.channel-probe', join(contents, 'Info.plist')])
  const compile = (...flags) => {
    execFileSync('/usr/bin/swiftc', [...flags,
      '-swift-version', '6', '-parse-as-library', join(mac, 'Sources/SkyPilotApp/CompanionChannel.swift'),
      join(mac, 'Sources/SkyPilotApp/DeviceApproval.swift'),
      join(import.meta.dirname, 'ChannelProbe.swift'), '-o', join(contents, 'MacOS/SkyPilot'),
    ])
    execFileSync('/usr/bin/codesign', ['-f', '-s', '-', app])
  }
  const reply = once(ipc, 'reply')
  ipc.emit('message', { type: 'companion-attest', digest })
  assert.deepEqual(await reply, [{ type: 'companion-attested', digest, ok: true }])
  compile()
  // A script run by Desktop's genuine Node is still not the signed Desktop socket peer.
  await assert.rejects(launch(false))
  compile('-D', 'TEST_DESKTOP_PEER')
  await assert.rejects(launch(false, randomBytes(32).toString('hex')))
  const first = await launch(false)
  try {
    await first.focus()
    await assert.rejects(launch(false))
  } finally {
    await first.stop()
  }
  assert.equal(await first.exited, 'exit')
  const next = await launch(true)
  try {
    await next.focus()
    assert.equal(await next.exited, 'restart')
  } finally {
    await next.stop()
  }
  const last = await launch(false)
  try {
    ipc.connected = false
    ipc.emit('disconnect')
    assert.equal(await Promise.race([
      last.exited, new Promise(resolve => setTimeout(resolve, 3000, 'timeout').unref()),
    ]), 'exit')
  } finally {
    await last.stop()
  }
  console.log('Rejected a Node-only host. Passed simulated desktop peer, real FD3 handoff, focus, exclusion, stop and restart.')
} finally {
  ipc.emit('disconnect')
  rmSync(stateDirectory, { recursive: true, force: true })
}
