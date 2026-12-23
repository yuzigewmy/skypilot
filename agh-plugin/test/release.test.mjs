import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertCandidate, stagePackage } from '../scripts/stage.mjs'
import { readCandidate, inspectRelease, reviewRelease } from '../scripts/release.mjs'

test('stages only the audited package payload, offline entry point and dependency notices', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'SkyPilot stage '))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const dir = join(temp, 'candidate')
  await stagePackage(dir)
  assert.deepEqual(readdirSync(dir).sort(), [
    'README.md', 'THIRD-PARTY-NOTICES.txt', 'agh.market.json', 'dist', 'native-release.json', 'package.json',
  ])
  assert.deepEqual(readdirSync(join(dir, 'dist')), ['index.mjs'])
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json')))
  assert.equal(pkg.license, 'UNLICENSED')
  assert.equal(pkg.scripts, undefined)
  const notices = readFileSync(join(dir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')
  for (const name of ['ws', 'zod', '@google/genai']) assert.ok(notices.includes(name + '@'), name)
  assert.equal(JSON.parse(readFileSync(join(dir, 'native-release.json'))), null)
  await assert.rejects(stagePackage(dir), /EEXIST/)
  assertCandidate(dir, dir)
  const inspection = inspectRelease(dir)
  assert.equal(inspection.licenseAllowed, false)
  assert.equal(inspection.approval, undefined)
  assert.equal(inspection.apiVersion, '5.33.0')
  assert.match(inspection.capabilityHash, /^[a-f0-9]{64}$/)
  const git = (...args) => execFileSync('git', args, {
    cwd: dir, encoding: 'utf8',
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  }).trim()
  function commitTree() {
    git('add', '.')
    git('-c', 'user.name=Isolated build', '-c', 'user.email=test@example.invalid',
      'commit', '-qm', 'Stage isolated test payload')
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  const commit = commitTree()
  const exported = join(temp, 'tree')
  readCandidate(dir, commit, exported)
  assertCandidate(exported, dir)
  assert.throws(() => inspectRelease(exported, commit), /license/i)
  writeFileSync(join(exported, 'README.md'), 'changed')
  assert.throws(() => assertCandidate(exported, dir), /differs/)

  // Exercise host identity verification with synthetic metadata only in this disposable Git tree.
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, license: 'MIT' }))
  const fixtureCommit = commitTree()
  const fixture = join(temp, 'fixture')
  readCandidate(dir, fixtureCommit, fixture)
  const { approval } = inspectRelease(fixture, fixtureCommit)
  assert.equal(approval.commit, fixtureCommit)
  assert.equal(approval.packageId, pkg.name)
  assert.equal(approval.rowId, pkg.agnes.plugins[0].id)
  writeFileSync(join(dir, 'gateway.env'), 'UNEXPECTED=true')
  const unexpected = commitTree()
  assert.throws(() => readCandidate(dir, unexpected, join(temp, 'extra')), /payload/)
})

test('the local version cannot reach the network, generate a production pin or submit to the market', async () => {
  await assert.rejects(reviewRelease({}), /UNLICENSED/)
})
