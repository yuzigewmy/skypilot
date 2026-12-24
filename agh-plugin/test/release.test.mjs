import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { assertCandidate, stagePackage } from '../scripts/stage.mjs'
import { validateRelease } from '../src/installer.mjs'
import { readCandidate, inspectRelease, reviewRelease } from '../scripts/release.mjs'

test('stages only the audited package payload, offline entry point and dependency notices', async t => {
  const temp = mkdtempSync(join(tmpdir(), 'SkyPilot stage '))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  const dir = join(temp, 'candidate')
  await stagePackage(dir)
  assert.deepEqual(readdirSync(dir).sort(), [
    'LICENSE', 'README.md', 'THIRD-PARTY-NOTICES.txt', 'agh.market.json', 'dist', 'native-release.json', 'package.json',
  ])
  assert.deepEqual(readdirSync(join(dir, 'dist')), ['index.mjs'])
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json')))
  assert.equal(pkg.license, 'MIT')
  const license = readFileSync(join(dir, 'LICENSE'), 'utf8')
  assert.equal(license, readFileSync(new URL('../../LICENSE', import.meta.url), 'utf8'))
  assert.match(license, /^MIT License/)
  assert.equal(pkg.scripts, undefined)
  const notices = readFileSync(join(dir, 'THIRD-PARTY-NOTICES.txt'), 'utf8')
  for (const name of ['ws', 'zod', '@google/genai']) assert.ok(notices.includes(name + '@'), name)
  const release = validateRelease(JSON.parse(readFileSync(join(dir, 'native-release.json'))))
  assert.equal(release.version, pkg.version)
  assert.equal(release.localOnly, undefined)
  await assert.rejects(stagePackage(dir), /EEXIST/)
  assertCandidate(dir, dir)
  const inspection = inspectRelease(dir)
  assert.equal(inspection.licenseAllowed, true)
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
  const { approval } = inspectRelease(exported, commit)
  assert.equal(approval.commit, commit)
  assert.equal(approval.packageId, pkg.name)
  assert.equal(approval.repository, 'yuzigewmy/skypilot')
  assert.equal(approval.rowId, pkg.agnes.plugins[0].id)
  writeFileSync(join(exported, 'README.md'), 'changed')
  assert.throws(() => assertCandidate(exported, dir), /differs/)

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ ...pkg, license: 'UNLICENSED' }))
  const rejectedCommit = commitTree()
  const rejected = join(temp, 'unlicensed')
  readCandidate(dir, rejectedCommit, rejected)
  assert.throws(() => inspectRelease(rejected, rejectedCommit), /license/i)
  writeFileSync(join(dir, 'gateway.env'), 'UNEXPECTED=true')
  const unexpected = commitTree()
  assert.throws(() => readCandidate(dir, unexpected, join(temp, 'extra')), /payload/)
})

test('review refuses an untagged release before contacting the market', async t => {
  const plugin = mkdtempSync(join(tmpdir(), 'skypilot-untagged-'))
  t.after(() => rmSync(plugin, { recursive: true, force: true }))
  execFileSync('git', ['init', '-q', plugin])
  await assert.rejects(reviewRelease({ plugin }), /refs\/tags\/v0\.1\.0/)
})
