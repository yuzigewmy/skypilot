import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { hashDirectory, parseSource } from '../../../agnes-harness/packages/package-manager/src/sources.ts'
import { inspectStaged } from '../../../agnes-harness/packages/package-manager/src/inspect.ts'
import { approvedCompanionRelease } from '../../../agnes-harness/packages/package-manager/src/companion-release.ts'
import { LICENSE_ALLOWLIST } from '../../../agnes-harness/packages/package-manager/src/trust-gate.ts'
import { API_VERSION, satisfiesApiRange } from '../../../agnes-harness/packages/extension-api/src/index.ts'

const [dir, output, commit] = process.argv.slice(2)
const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
const [row] = pkg.agnes.plugins
assert.ok(satisfiesApiRange(row.apiRange))
const licenseAllowed = LICENSE_ALLOWLIST.includes(pkg.license)
if (commit && !licenseAllowed) throw new Error('License is not eligible for AGH trust')
const source = parseSource(commit ? `git:${pkg.repository.url}.git#${commit}` : 'file:./candidate')
const integrity = hashDirectory(dir)
const { preview, treeIntegrity } = await inspectStaged({
  dir, source, fetched: { dir, version: pkg.version, integrity, license: pkg.license, dependencies: {} },
})
assert.deepEqual(preview.blockers, [])
const capabilityHash = preview.capabilityHash
const approval = commit && {
  packageId: pkg.name, repository: pkg.repository.url.slice('https://github.com/'.length),
  commit, version: pkg.version, integrity, treeIntegrity, capabilityHash, rowId: row.id,
  exportName: row.export, companion: 'skypilot' as const,
}
if (approval) {
  const candidate = { ...approval, directory: dir, source, contributions: preview.contributions }
  assert.equal(approvedCompanionRelease(candidate, [approval]), approval)
}
writeFileSync(output, JSON.stringify({ apiVersion: API_VERSION, licenseAllowed, integrity, treeIntegrity, capabilityHash, approval }))
