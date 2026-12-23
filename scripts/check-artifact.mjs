// Validate a real local tarball offline, without starting any UI or accessing user preferences.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempDisposableSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { createInstaller, validateRelease } from '../src/installer.mjs'

const origin = resolve(import.meta.dirname, '../../skypilot/macos/build/companion-local')
const local = JSON.parse(readFileSync(join(origin, 'companion.json'), 'utf8'))
assert.equal(local.localOnly, true)
assert.throws(() => validateRelease(local), /Invalid SkyPilot release/)
const { localOnly, ...metadata } = local
const release = validateRelease({ ...metadata, teamId: 'LOCALTEST1', hostTeamId: 'LOCALTEST2' })
const bytes = readFileSync(join(origin, basename(release.url)))
using state = mkdtempDisposableSync(join(tmpdir(), 'agh-local-archive-'))
const options = { stateDirectory: state.path, signal: AbortSignal.timeout(20000), assertCurrent() {} }
const fetch = async () => new Response(bytes)
await assert.rejects(createInstaller(release, { fetch })(options), error => error.cmd?.includes('/usr/bin/codesign'))
assert.deepEqual(readdirSync(join(state.path, 'releases')), [])

const env = { HOME: state.path, CFFIXED_USER_HOME: state.path, PATH: '/usr/bin:/bin' }
const run = (file, ...args) => execFileSync(file, args, { cwd: state.path, env, encoding: 'utf8' })
let checks = 0
function verifyApp(app) {
  run('/usr/bin/codesign', '--verify', '--strict', '--deep', '-R=identifier "com.agnesai.skypilot.companion"', app)
  checks++
}
const app = await createInstaller(release, { fetch, verifyApp })(options)
assert.equal(await createInstaller(release, { fetch: assert.fail, verifyApp })(options), app)
assert.equal(checks, 2)
assert.match(run(join(app, 'Contents/MacOS/SkyPilot'), '--self-check'), /bundle=com\.agnesai\.skypilot\.companion/)
console.log('Verified local signed archive, private installation, offline cache and production rejection.')
