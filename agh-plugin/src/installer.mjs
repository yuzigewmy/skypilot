import { execFile } from 'node:child_process'
import { createHash, createPublicKey, verify } from 'node:crypto'
import {
  lstatSync, mkdirSync, mkdtempDisposableSync, readdirSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { gunzipSync } from 'node:zlib'
import pkg from '../package.json' with { type: 'json' }

const run = promisify(execFile)
const releaseUrl = `https://github.com/yuzigewmy/skypilot/releases/download/v${pkg.version}/SkyPilot-companion-${pkg.version}-darwin-arm64.tar.gz`
const directories = ['SkyPilot.app/', 'SkyPilot.app/Contents/', 'SkyPilot.app/Contents/MacOS/',
  'SkyPilot.app/Contents/Resources/', 'SkyPilot.app/Contents/_CodeSignature/']
const executable = 'SkyPilot.app/Contents/MacOS/SkyPilot'
const ticket = 'SkyPilot.app/Contents/CodeResources'
const files = [
  executable, 'SkyPilot.app/Contents/Info.plist', 'SkyPilot.app/Contents/PkgInfo',
  'SkyPilot.app/Contents/Resources/BlossomOrb.metal', 'SkyPilot.app/Contents/Resources/DockMotionBlur.metal',
  'SkyPilot.app/Contents/Resources/LICENSE', 'SkyPilot.app/Contents/Resources/SkyPilot.icns',
  'SkyPilot.app/Contents/_CodeSignature/CodeResources',
]

export function validateRelease(release) {
  if (!release) throw new Error('No signed SkyPilot release is available')
  const { version, platform, arch, url, size, sha256, teamId, hostTeamId } = release
  const team = value => typeof value === 'string' && /^[A-Z0-9]{10}$/.test(value)
  const owner = release.signing === 'adhoc-owner'
  const identity = release.signing === 'adhoc' || owner
    ? Object.keys(release).length === 9 && typeof release.cdHash === 'string' && /^[a-f0-9]{40}$/.test(release.cdHash) &&
      (owner ? release.hostPolicy === 'device-owner-v1'
        : typeof release.hostKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(release.hostKey))
    : Object.keys(release).length === 8 && team(teamId) && team(hostTeamId)
  if (!identity || version !== pkg.version || platform !== 'darwin' || arch !== 'arm64' ||
      url !== releaseUrl || !Number.isSafeInteger(size) || size <= 0 || size > 32 * 1024 * 1024 ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256))
    throw new Error('Invalid SkyPilot release metadata')
  return release
}

async function download({ url, size }, fetch, signal) {
  const options = { signal, redirect: 'manual', headers: { 'accept-encoding': 'identity' } }
  let response = await fetch(url, options)
  if ([301, 302, 303, 307, 308].includes(response.status)) {
    await response.body?.cancel()
    const target = new URL(response.headers.get('location'))
    if (target.protocol !== 'https:' || target.username || target.password || target.hash ||
        !['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.host))
      throw new Error('Unexpected SkyPilot download redirect')
    response = await fetch(target.href, options)
  }
  const length = response.headers.get('content-length')
  if (response.status !== 200 || response.redirected || (length !== null && length !== String(size))) {
    await response.body?.cancel()
    throw new Error('Unexpected SkyPilot download response')
  }
  const bytes = Buffer.alloc(size)
  let offset = 0
  for await (const chunk of response.body) {
    if (chunk.length > size - offset) throw new Error('SkyPilot download exceeds the declared size')
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== size) throw new Error('Incomplete SkyPilot download')
  return bytes
}

function octal(field) {
  const text = field.toString('latin1')
  if (!/^[0-7]+[ \0]*$/.test(text)) throw new Error('Invalid SkyPilot ustar field')
  return parseInt(text, 8)
}

// Read only the fixed ustar layout emitted by package-companion.sh. No archive path,
// link, permission or extended metadata is passed to a system extractor.
export function validateArchive(bytes, release) {
  const { size, sha256 } = validateRelease(release)
  if (bytes.length !== size || createHash('sha256').update(bytes).digest('hex') !== sha256)
    throw new Error('SkyPilot archive digest mismatch')
  const { buffer: tar, engine } = gunzipSync(bytes, { maxOutputLength: 128 * 1024 * 1024, info: true })
  if (engine.bytesWritten !== size) throw new Error('Trailing SkyPilot gzip contents')
  const remaining = new Set([...directories, ...files, ticket])
  const contents = new Map()
  let offset = 0
  while (tar[offset]) {
    const header = tar.subarray(offset, offset + 512)
    const name = header.toString('latin1', 0, 100).replace(/\0+$/, '')
    const directory = directories.includes(name)
    const length = octal(header.subarray(124, 136))
    const checksum = octal(header.subarray(148, 156))
    header.fill(32, 148, 156)
    if (!remaining.delete(name) || header.toString('latin1', 257, 265) !== 'ustar\x0000' ||
        header.subarray(345).some(Boolean) || header.subarray(157, 257).some(Boolean) ||
        header.toString('latin1', 156, 157) !== (directory ? '5' : '0') ||
        checksum !== header.reduce((sum, value) => sum + value, 0) || (directory ? length !== 0 : length === 0))
      throw new Error('Unexpected SkyPilot archive entry')
    offset += 512
    const end = offset + length
    if (!directory) contents.set(name, tar.subarray(offset, end))
    offset += Math.ceil(length / 512) * 512
    if (tar.subarray(end, offset).some(Boolean)) throw new Error('Invalid SkyPilot archive padding')
  }
  // Developer ID notarization is checked separately by syspolicy_check.
  remaining.delete(ticket)
  if (remaining.size || tar.length % 512 || tar.length - offset < 1024 || tar.subarray(offset).some(Boolean))
    throw new Error('Incomplete or trailing SkyPilot archive contents')
  return contents
}

export async function verifyApp(app, release, signal) {
  const { teamId, hostTeamId, version } = validateRelease(release)
  const binary = readFileSync(join(app, 'Contents/MacOS/SkyPilot'))
  // Mach-O 64-bit, CPU_TYPE_ARM64, CPU_SUBTYPE_ARM64_ALL, MH_EXECUTE.
  if (!binary.subarray(0, 16).equals(Buffer.from('cffaedfe0c0000010000000002000000', 'hex')))
    throw new Error('Expected a thin arm64 SkyPilot executable')
  const bundle = `identifier "com.agnesai.skypilot.companion"
    and info[CFBundleIdentifier] = "com.agnesai.skypilot.companion" and info[CFBundleExecutable] = "SkyPilot"
    and info[CFBundleShortVersionString] = "${version}" and ! (info[SkyPilotAGHHostCDHash] exists)`
  const options = { signal, env: {} }
  if (release.signing === 'adhoc' || release.signing === 'adhoc-owner') {
    const policy = release.signing === 'adhoc-owner'
      ? 'info[SkyPilotAGHHostPolicy] = "device-owner-v1" and ! (info[SkyPilotAGHApprovalKey] exists)'
      : `info[SkyPilotAGHApprovalKey] = "${release.hostKey}" and ! (info[SkyPilotAGHHostPolicy] exists)`
    const requirement = `${bundle} and cdhash H"${release.cdHash}"
      and ${policy} and ! (info[SkyPilotAGHHostTeamID] exists)`
    await run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '-R=' + requirement, app], options)
    const { stderr } = await run('/usr/bin/codesign', ['-dvvv', app], options)
    if (!/^Signature=adhoc$/m.test(stderr) || !/^CodeDirectory .*flags=.*[(,]runtime[,)]/m.test(stderr))
      throw new Error('Expected a hardened ad hoc companion')
    return
  }
  const requirement = `${bundle} and anchor apple generic
    and certificate 1[field.1.2.840.113635.100.6.2.6] exists
    and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${teamId}"
    and info[SkyPilotAGHHostTeamID] = "${hostTeamId}" and ! (info[SkyPilotAGHHostPolicy] exists) and notarized`
  await run('/usr/bin/codesign', ['--verify', '--strict', '-R=' + requirement, app], options)
  await run('/usr/bin/syspolicy_check', ['distribution', app], options)
}

function privateDirectory(path) {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077))
    throw new Error('SkyPilot requires a private profile directory')
}

function cachedFile(path, size) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size) throw new Error('Invalid SkyPilot cache file')
  return readFileSync(path)
}

function checkCache(root, release) {
  privateDirectory(root)
  // A signature alone could also match a different build signed by the same developer.
  const contents = validateArchive(cachedFile(join(root, 'archive.tar.gz'), release.size), release)
  for (const dir of directories) {
    const path = join(root, dir.slice(0, -1))
    privateDirectory(path)
    for (const name of readdirSync(path)) {
      if (!directories.includes(dir + name + '/') && !contents.has(dir + name))
        throw new Error('Unexpected SkyPilot cache entry')
    }
  }
  for (const [name, data] of contents) {
    if (!cachedFile(join(root, name), data.length).equals(data)) throw new Error('SkyPilot cache content mismatch')
  }
}

export function createInstaller(release, { fetch = globalThis.fetch, verifyApp: verify = verifyApp } = {}) {
  return async ({ stateDirectory, signal, assertCurrent }) => {
    // Leave the native ready handshake its 20 seconds within the 30-second launch effect.
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(8000)])
    const root = join(stateDirectory, 'releases')
    function check() {
      deadline.throwIfAborted()
      assertCurrent()
      privateDirectory(stateDirectory)
      mkdirSync(root, { mode: 0o700, recursive: true })
      privateDirectory(root)
    }
    async function verifyInstallation(directory) {
      await verify(join(directory, 'SkyPilot.app'), release, deadline)
      check()
      checkCache(directory, release)
    }
    let launchStage = 'app'
    try {
      validateRelease(release)
      check()
      const destination = join(root, release.sha256)
      const app = join(destination, 'SkyPilot.app')
      if (lstatSync(destination, { throwIfNoEntry: false })) {
        checkCache(destination, release)
        await verifyInstallation(destination)
        return app
      }

      launchStage = 'download'
      const bytes = await download(release, fetch, deadline)
      check()
      launchStage = 'unpack'
      const contents = validateArchive(bytes, release)
      using stage = mkdtempDisposableSync(join(root, '.stage-'))
      writeFileSync(join(stage.path, 'archive.tar.gz'), bytes, { mode: 0o600, flag: 'wx' })
      for (const dir of directories) mkdirSync(join(stage.path, dir), { mode: 0o700 })
      for (const [name, data] of contents)
        writeFileSync(join(stage.path, name), data, { mode: name === executable ? 0o700 : 0o600, flag: 'wx' })
      launchStage = 'app'
      await verifyInstallation(stage.path)
      renameSync(stage.path, destination)
      return app
    } catch (error) {
      if (signal.aborted) throw error
      throw Object.assign(error, { launchStage })
    }
  }
}


// Desktop embeds the reviewed plugin digest. Its final CDHash is therefore known only
// after the plugin is frozen. The detached approval authorizes one Desktop build.
export async function ensureHostProof(directory, release, hash, { signal, assertCurrent, fetch = globalThis.fetch }) {
  if (!/^[a-f0-9]{40}$/.test(hash)) throw new Error('Unknown AGH host identity')
  const key = createPublicKey({ format: 'jwk', key: {
    kty: 'OKP', crv: 'Ed25519', x: Buffer.from(release.hostKey, 'base64').toString('base64url'),
  } })
  const message = Buffer.from(`skypilot-agh-host-v1:${release.version}:${hash}`)
  const valid = signature => verify(null, message, key, signature)
  const file = join(directory, 'agh-host.proof')
  privateDirectory(directory)
  if (lstatSync(file, { throwIfNoEntry: false })) {
    const proof = cachedFile(file, 104)
    if (proof.subarray(0, 40).toString() === hash && valid(proof.subarray(40))) return
  }
  const url = new URL('agh-' + hash + '.sig', release.url).href
  const signature = await download({ url, size: 64 }, fetch, signal)
  if (!valid(signature)) throw new Error('Invalid AGH host approval')
  signal.throwIfAborted()
  assertCurrent()
  privateDirectory(directory)
  using stage = mkdtempDisposableSync(join(directory, '.approval-'))
  const next = join(stage.path, 'proof')
  writeFileSync(next, Buffer.concat([Buffer.from(hash), signature]), { mode: 0o600, flag: 'wx' })
  renameSync(next, file)
}

export function createMarketInstaller(release) {
  const install = createInstaller(release)
  return async context => {
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(9500)])
    const app = await install({ ...context, signal })
    if (release.signing === 'adhoc') {
      try {
        const desktop = resolve(process.execPath, '../../../..')
        const { stderr } = await run('/usr/bin/codesign', ['-dvvv', desktop], { signal, env: {} })
        const hash = stderr.match(/^CDHash=([a-f0-9]{40})$/m)?.[1]
        await ensureHostProof(dirname(app), release, hash, { signal, assertCurrent: context.assertCurrent })
      } catch (error) {
        if (context.signal.aborted) throw error
        throw Object.assign(error, { launchStage: 'host' })
      }
    }
    return app
  }
}
