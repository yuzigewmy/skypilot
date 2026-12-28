import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gzipSync } from 'node:zlib'
import { createInstaller, createMarketInstaller, validateArchive, validateRelease, verifyApp, ensureHostProof } from '../src/installer.mjs'

import pkg from '../package.json' with { type: 'json' }

const url = `https://github.com/yuzigewmy/skypilot/releases/download/v${pkg.version}/SkyPilot-companion-${pkg.version}-darwin-arm64.tar.gz`
const app = 'SkyPilot.app'
const executable = 'Contents/MacOS/SkyPilot'
const entries = [
  '', 'Contents/', 'Contents/_CodeSignature/', 'Contents/Resources/', 'Contents/MacOS/',
  'Contents/Info.plist', 'Contents/PkgInfo', 'Contents/CodeResources', 'Contents/_CodeSignature/CodeResources',
  'Contents/Resources/BlossomOrb.metal', 'Contents/Resources/DockMotionBlur.metal', 'Contents/Resources/LICENSE',
  'Contents/Resources/SkyPilot.icns', executable,
]

function entry(path, data = 'synthetic', type = path.endsWith('/') ? '5' : '0') {
  const header = Buffer.alloc(512)
  const body = type === '5' ? Buffer.alloc(0) : Buffer.from(data)
  header.write(path)
  header.write(type === '5' || path.endsWith(executable) ? '000755 ' : '000644 ', 100)
  header.write('000000 \0' + '000000 \0', 108)
  header.write(body.length.toString(8).padStart(11, '0') + ' 00000000000 ', 124)
  header.write('        ' + type, 148)
  header.write('ustar\x0000', 257)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)])
}

function metadata(bytes) {
  return {
    url, version: pkg.version, platform: 'darwin', arch: 'arm64', teamId: 'ABCD123456', hostTeamId: 'XYZ0001234',
    size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

const files = entries.map(name => entry(app + '/' + name))
const archive = (...parts) => gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]))
const bytes = archive(...files)
const release = metadata(bytes)

function fixture(t) {
  const stateDirectory = mkdtempSync(join(tmpdir(), 'SkyPilot installation '))
  t.after(() => rmSync(stateDirectory, { recursive: true, force: true }))
  const controller = new AbortController()
  const context = { stateDirectory, signal: controller.signal, assertCurrent() { controller.signal.throwIfAborted() } }
  const releases = join(stateDirectory, 'releases')
  const destination = join(releases, release.sha256)
  const install = (overrides = {}, pin = release) => createInstaller(pin, {
    fetch: async () => new Response(bytes),
    verifyApp: async () => {},
    ...overrides,
  })(context)
  return { stateDirectory, context, releases, destination, controller, install }
}

test('the compiled pin binds the exact repository, release, identity and bounded download', async t => {
  assert.deepEqual(validateRelease(release), release)
  for (const change of [
    { url: url + '?download=1' }, { url: url.replace('github.com', 'github.com.example') },
    { url: url.replace('yuzigewmy', 'someone') }, { version: '0.2.0' }, { arch: 'x64' }, { platform: 'linux' },
    { size: 0 }, { size: 1.1 }, { size: 32 * 1024 * 1024 + 1 }, { sha256: '../' }, { sha256: 'g'.repeat(64) },
    { teamId: null }, { hostTeamId: 'abcd123456' }, { teamId: 1234567890 }, { localOnly: true },
  ]) assert.throws(() => validateRelease({ ...release, ...change }))
  const { context, stateDirectory } = fixture(t)
  const ensure = createInstaller(null)
  await assert.rejects(ensure({ ...context, release, verifyApp: async () => {} }), /No signed SkyPilot release/)
  assert.deepEqual(readdirSync(stateDirectory), [])
})

test('only the GitHub assets redirect may precede the exact verified bytes', async t => {
  for (const host of ['release-assets.githubusercontent.com', 'objects.githubusercontent.com']) {
    const { install } = fixture(t)
    const location = 'https://' + host + '/github-production-release-asset/1/2?token=test'
    const requests = []
    await install({
      async fetch(input, options) {
        assert.equal(options.redirect, 'manual')
        assert.ok(options.signal instanceof AbortSignal)
        requests.push(String(input))
        return requests.length === 1 ? Response.redirect(location) : new Response(bytes)
      },
    })
    assert.deepEqual(requests, [url, location])
  }
  for (const location of [
    'http://release-assets.githubusercontent.com/', 'https://release-assets.githubusercontent.com.example/',
    'https://untrusted@objects.githubusercontent.com/', 'https://objects.githubusercontent.com:9090/', 'https://github.com/',
    'blob:https://release-assets.githubusercontent.com/example',
  ]) {
    const { install } = fixture(t)
    const requests = []
    await assert.rejects(install({ async fetch(input) { requests.push(input); return Response.redirect(location) } }))
    assert.deepEqual(requests, [url])
  }
})

test('failed, oversized, short or tampered responses never reach verification', async t => {
  const { install, releases } = fixture(t)
  let verified = false
  for (const response of [
    new Response(bytes, { status: 404 }), new Response(bytes, { headers: { 'content-length': bytes.length + 1 } }),
    new Response(bytes.subarray(1)), new Response(Buffer.concat([bytes, bytes])), new Response(Buffer.alloc(bytes.length)),
  ]) await assert.rejects(install({ fetch: async () => response, verifyApp() { verified = true } }))
  assert.equal(verified, false)
  assert.deepEqual(readdirSync(releases), [])
})

test('only complete, checksummed ustar contents with canonical paths and types are accepted', () => {
  validateArchive(bytes, release)
  const binary = app + '/' + executable
  const badChecksum = Buffer.from(files.at(-1))
  badChecksum[100]++
  for (const malformed of [
    Buffer.concat(files), gzipSync(Buffer.concat(files)), archive(...files.slice(1)),
    archive(...files.filter((_, i) => entries[i] !== 'Contents/Resources/LICENSE')),
    Buffer.concat([bytes, Buffer.from('\0hidden')]),
    archive(...files, files[0]), archive(...files, entry(app + '/Contents/other')), archive(...files, entry('../outside')),
    archive(...files, entry('/tmp/outside')), archive(...files, entry('pax', 'path=elsewhere', 'x')),
    archive(...files, Buffer.alloc(1024), entry('hidden')),
    ...[badChecksum, entry(binary, '', '1'), entry(binary, '', '2'), entry(binary, '', '5'), entry(binary + '\0x')]
      .map(last => archive(...files.slice(0, -1), last)),
  ]) assert.throws(() => validateArchive(malformed, metadata(malformed)))
})

test('launchStageFailure distinguishes download, unpack and verification including a cached app', async t => {
  const { install, releases } = fixture(t)
  await assert.rejects(install({ fetch: async () => new Response('', { status: 503 }) }), { launchStage: 'download' })
  const broken = archive(...files.slice(1))
  await assert.rejects(install({ fetch: async () => new Response(broken) }, metadata(broken)), { launchStage: 'unpack' })
  const verifyApp = () => { throw new Error('revoked signature') }
  await assert.rejects(install({ verifyApp }), { launchStage: 'app' })
  assert.deepEqual(readdirSync(releases), [])
  const app = await install()
  await assert.rejects(install({ fetch: assert.fail, verifyApp }), { launchStage: 'app', message: 'revoked signature' })
  assert.equal(await install({ fetch: assert.fail }), app)
})

test('launchStageFailure keeps both market preparation deadlines and never retries a timed-out download', async t => {
  const { context } = fixture(t)
  const budget = new Map()
  t.mock.method(AbortSignal, 'timeout', ms => {
    const timeout = new AbortController()
    budget.set(ms, timeout)
    return timeout.signal
  })
  const fetch = t.mock.method(globalThis, 'fetch', async (_, { signal }) => {
    budget.get(8000).abort(new DOMException('slow download', 'TimeoutError'))
    signal.throwIfAborted()
  })
  await assert.rejects(createMarketInstaller(release)(context), { launchStage: 'download', name: 'TimeoutError' })
  assert.deepEqual([...budget.keys()], [9500, 8000])
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(context.signal.aborted, false)
})

test('private staging, cache verification and an interrupted upgrade leave the verified version intact', async t => {
  const { install, releases, destination, controller } = fixture(t)
  const verified = []
  const verify = async (path, metadata) => {
    assert.deepEqual(metadata, release)
    assert.equal(readFileSync(join(path, executable), 'utf8'), 'synthetic')
    assert.equal(existsSync(destination), verified.length !== 0)
    verified.push(path)
  }
  const installed = await install({ verifyApp: verify })
  assert.equal(installed, join(destination, app))
  assert.equal(statSync(join(installed, executable)).mode & 0o777, 0o700)
  for (const dir of [releases, destination, installed]) assert.equal(statSync(dir).mode & 0o077, 0)
  assert.equal(await install({ fetch: assert.fail, verifyApp: verify }), installed)
  assert.equal(verified.length, 2)
  await assert.rejects(install({ fetch: assert.fail, verifyApp() { throw new Error('revoked signature') } }), /revoked signature/)
  const next = archive(...files.slice(0, -1), entry(app + '/' + executable, 'next'))
  for (const verifyApp of [() => { throw new Error('rejected') }, () => controller.abort()]) {
    await assert.rejects(install({ fetch: async () => new Response(next), verifyApp }, metadata(next)))
    assert.deepEqual(readdirSync(releases), [release.sha256])
    assert.equal(readFileSync(join(installed, executable), 'utf8'), 'synthetic')
  }
})

test('cache reuse rejects changed contents, extra files, hard links and symbolic links', async t => {
  for (const corrupt of [
    path => writeFileSync(path, 'different'), path => writeFileSync(path + '.extra', ''),
    (path, other) => linkSync(path, other),
    (path, other) => { rmSync(path); writeFileSync(other, 'synthetic'); symlinkSync(other, path) },
  ]) {
    const { install, stateDirectory } = fixture(t)
    const path = await install()
    corrupt(join(path, executable), join(stateDirectory, 'other'))
    await assert.rejects(install())
  }
})

test('a redirected private directory or revoked grant cannot receive an installation', async t => {
  const { stateDirectory: outside } = fixture(t)
  for (const path of ['releases', 'destination']) {
    const f = fixture(t)
    if (path === 'destination') mkdirSync(f.releases, { mode: 0o700 })
    symlinkSync(outside, f[path])
    await assert.rejects(f.install())
    assert.deepEqual(readdirSync(outside), [])
  }
  const { context, install, destination } = fixture(t)
  let revoked = false
  context.assertCurrent = () => { if (revoked) throw new Error('revoked') }
  await assert.rejects(install({ verifyApp() { revoked = true } }), /revoked/)
  assert.equal(existsSync(destination), false)
})

test('changing the release directory during download cannot redirect the stage outside the profile', async t => {
  const { stateDirectory: outside } = fixture(t)
  const { install, releases } = fixture(t)
  await assert.rejects(install({ async fetch() {
    rmdirSync(releases)
    symlinkSync(outside, releases)
    return new Response(bytes)
  } }))
  assert.deepEqual(readdirSync(outside), [])
})

test('a file replaced during verification cannot be activated or returned from cache', async t => {
  const { install, releases } = fixture(t)
  const changed = { verifyApp(path) { writeFileSync(join(path, executable), 'different') } }
  await assert.rejects(install(changed))
  assert.deepEqual(readdirSync(releases), [])
  await install()
  await assert.rejects(install(changed))
})

test('macOS rejects a real ad hoc signature matching the expected companion identifier', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async t => {
  const { stateDirectory } = fixture(t)
  const path = join(stateDirectory, app)
  mkdirSync(join(path, 'Contents/MacOS'), { recursive: true })
  const options = { env: { HOME: stateDirectory, TMPDIR: stateDirectory }, stdio: 'pipe' }
  execFileSync('/usr/bin/clang', ['-arch', 'arm64', '-x', 'c', '-', '-o', join(path, executable)],
    { ...options, input: 'int main(void) { return 0; }' })
  writeFileSync(join(path, 'Contents/Info.plist'), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>com.agnesai.skypilot.companion</string>
    <key>CFBundleExecutable</key><string>SkyPilot</string>
    <key>CFBundleVersion</key><string>1</string>
    <key>CFBundleShortVersionString</key><string>${pkg.version}</string>
    <key>SkyPilotAGHHostTeamID</key><string>${release.hostTeamId}</string>
  </dict></plist>`)
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', '--options', 'runtime', path], options)
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', path], options)
  await assert.rejects(verifyApp(path, release), /codesign/)
})

test('device enrollment is an explicit distribution policy and cannot mix with legacy approvals', () => {
  const { teamId, hostTeamId, ...base } = release
  const owner = { ...base, signing: 'adhoc-owner', cdHash: 'b'.repeat(40), hostPolicy: 'device-owner-v1' }
  assert.equal(validateRelease(owner), owner)
  for (const change of [{ hostKey: 'x' }, { teamId }, { hostTeamId }, { signing: 'adhoc' },
    { hostPolicy: 'unknown' }, { cdHash: 'too-short' }])
    assert.throws(() => validateRelease({ ...owner, ...change }), /Invalid/)
})

test('a market ad hoc release binds the exact binary and caches only signed approvals for this desktop', async t => {
  const { stateDirectory: dir, signal, assertCurrent } = fixture(t).context
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const hostKey = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('base64')
  const { teamId, hostTeamId, ...base } = release
  const adhoc = { ...base, signing: 'adhoc', cdHash: 'a'.repeat(40), hostKey }
  assert.equal(validateRelease(adhoc), adhoc)
  for (const fields of [{ signing: 'local' }, { localOnly: true }, { teamId }, { hostTeamId },
    { cdHash: 'a'.repeat(39) }, { hostKey: 'x' }, { hostKey: hostKey + '!' }]) {
    assert.throws(() => validateRelease({ ...adhoc, ...fields }), /Invalid/)
  }
  const host = 'b'.repeat(40), next = 'c'.repeat(40)
  const proof = (hash, version = adhoc.version) =>
    sign(null, Buffer.from('skypilot-agh-host-v1:' + version + ':' + hash), privateKey)
  const ensure = (hash, fetch) => ensureHostProof(dir, adhoc, hash, { signal, assertCurrent, fetch })
  const asset = bytes => async () => new Response(bytes)
  await assert.rejects(ensure(host, asset(proof(next))), /approval/)
  await assert.rejects(ensure(host, asset(proof(host, '0.0.1'))), /approval/)
  assert.deepEqual(readdirSync(dir), [])
  await ensure(host, async url => {
    assert.equal(url, adhoc.url.slice(0, adhoc.url.lastIndexOf('/') + 1) + 'agh-' + host + '.sig')
    return new Response(proof(host))
  })
  await ensure(host, assert.fail)
  await assert.rejects(ensure(next, asset(proof(host))), /approval/)
  await ensure(host, assert.fail)
  await ensure(next, asset(proof(next)))
  await ensure(next, assert.fail)
  assert.deepEqual(readFileSync(join(dir, 'agh-host.proof')), Buffer.concat([Buffer.from(next), proof(next)]))
})
