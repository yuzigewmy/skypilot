import { execFileSync } from 'node:child_process'
import { createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import pkg from '../package.json' with { type: 'json' }
import release from '../native-release.json' with { type: 'json' }
import { createInstaller, validateRelease } from '../src/installer.mjs'
import { prepareMarketPatch } from './market.mjs'
import { assertCandidate, files, signaturePath, stagePackage } from './stage.mjs'

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, maxBuffer: 16 * 1024 * 1024,
  env: { PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
})

// Read the tagged bytes directly, without checking out files or running Git filters.
export function readCandidate(repo, commit, directory) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Expected a full commit ID')
  const entries = git(repo, 'ls-tree', '-rz', commit).toString().split('\0').filter(Boolean)
  const expected = new Set([...files, signaturePath])
  mkdirSync(directory, { mode: 0o700 })
  mkdirSync(join(directory, 'dist'))
  for (const entry of entries) {
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(entry)
    if (!match || !expected.delete(match[2])) throw new Error('Unexpected Git release payload')
    writeFileSync(join(directory, match[2]), git(repo, 'cat-file', 'blob', match[1]))
  }
  expected.delete(signaturePath) // The original pinned 0.1.0 predates signed updates.
  if (expected.size) throw new Error('Incomplete Git release payload')
}

export function inspectRelease(directory, commit) {
  using temp = mkdtempDisposableSync(join(tmpdir(), 'skypilot-inspect-'))
  const result = join(temp.path, 'report.json')
  // AGH runs its own Node test-runner probe, independent of the outer test worker.
  const { NODE_TEST_CONTEXT, ...env } = process.env
  execFileSync('mise', ['exec', '--', 'node', 'tools/toolchain/run.mjs', 'exec', 'node', '--import', 'tsx',
    join(import.meta.dirname, 'inspect-release.mts'), resolve(directory), result, ...(commit ? [commit] : [])],
    { env, cwd: resolve(import.meta.dirname, '../../../agnes-harness'), stdio: 'pipe' })
  return JSON.parse(readFileSync(result, 'utf8'))
}

function checkMarketRelease(metadata) {
  if (validateRelease(metadata).signing === 'adhoc')
    throw new Error('This companion requires per-build host approval. Package the market companion with --owner.')
}

export function signCandidate(directory, privateKey, publisherKey) {
  if (privateKey.asymmetricKeyType !== 'ed25519' || createPublicKey(privateKey).export({ format: 'jwk' }).x !== publisherKey)
    throw new Error('Unexpected Skypilot publisher key')
  checkMarketRelease(JSON.parse(readFileSync(join(directory, 'native-release.json'))))
  const { version } = JSON.parse(readFileSync(join(directory, 'package.json')))
  const { capabilityHash, treeIntegrity } = inspectRelease(directory)
  const message = Buffer.from(`skypilot-agh-plugin-v1:${version}:${capabilityHash}:${treeIntegrity}`)
  writeFileSync(join(directory, signaturePath), sign(null, message, privateKey), { flag: 'wx' })
}

export async function reviewRelease({ market, plugin, output }) {
  if (pkg.license === 'UNLICENSED') throw new Error('UNLICENSED cannot be released to the AGH market')
  checkMarketRelease(release)
  const tag = 'v' + pkg.version
  const commit = git(plugin, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`).toString().trim()
  using temp = mkdtempDisposableSync(join(tmpdir(), 'skypilot-review-'))
  const reference = join(temp.path, 'reference')
  const tree = join(temp.path, 'tree')
  await stagePackage(reference)
  readCandidate(plugin, commit, tree)
  assertCandidate(tree, reference)
  const report = inspectRelease(tree, commit)
  if (!report.hostApproved) throw new Error('This AGH checkout does not accept the signed Skypilot release')
  await createInstaller(release)({ stateDirectory: temp.path, signal: AbortSignal.timeout(30000), assertCurrent() {} })
  const { patch, base } = await prepareMarketPatch({ market, plugin, tag, commit })
  mkdirSync(output, { mode: 0o700 })
  writeFileSync(join(output, 'agh-review.json'), JSON.stringify({ ...report, tag, marketBase: base, release }, null, 2) + '\n')
  writeFileSync(join(output, 'market.patch'), patch)
}

if (import.meta.main) {
  const [market, plugin, output] = process.argv.slice(2)
  if (market === '--stage' && plugin && output) {
    await stagePackage(output)
    signCandidate(output, createPrivateKey(readFileSync(plugin)), 'Hs-2rZxYUL4owaUV61Tx8hoqaaWE_Aqrh2zL2VlieUc')
  } else if (market === '--inspect' && plugin && !output) console.log(JSON.stringify(inspectRelease(plugin), null, 2))
  else if (market && plugin && output) await reviewRelease({ market, plugin, output })
  else throw new Error('Usage: node scripts/release.mjs --stage KEY_FILE NEW_DIR | --inspect STAGED_DIR | MARKET_GIT PLUGIN_GIT NEW_OUTPUT_DIR')
}
