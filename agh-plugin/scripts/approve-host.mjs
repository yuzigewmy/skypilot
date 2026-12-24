// Publisher only. The desktop must already contain the reviewed plugin pin.
// Keep the key offline. Only the detached signature goes on the plugin release.
import { execFileSync, spawnSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import release from '../native-release.json' with { type: 'json' }
import { validateRelease } from '../src/installer.mjs'

const [app, keyPath, output] = process.argv.slice(2)
if (!app || !keyPath || !output || validateRelease(release).signing !== 'adhoc')
  throw new Error('Usage: node scripts/approve-host.mjs REVIEWED_DESKTOP_APP PRIVATE_KEY OUTPUT_DIRECTORY')
const codesign = '/usr/bin/codesign'
const info = spawnSync(codesign, ['-dvvv', app], { encoding: 'utf8' })
const hash = info.stderr.match(/^CDHash=([a-f0-9]{40})$/m)?.[1]
if (!hash || info.status !== 0) throw new Error('Cannot identify the desktop build')
const requirement = `identifier "com.agnesai.harness.desktop" and cdhash H"${hash}"`
execFileSync(codesign, ['--verify', '--strict', '-R=' + requirement, app])
const key = createPrivateKey(readFileSync(keyPath))
const publicKey = createPublicKey(key).export({ format: 'jwk' })
if (key.asymmetricKeyType !== 'ed25519' || Buffer.from(publicKey.x, 'base64url').toString('base64') !== release.hostKey)
  throw new Error('Key does not match the released companion')
const message = Buffer.from(`skypilot-agh-host-v1:${release.version}:${hash}`)
const file = join(output, 'agh-' + hash + '.sig')
writeFileSync(file, sign(null, message, key), { flag: 'wx' })
console.log(file)
