import assert from 'node:assert/strict'
import childProcess, { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { prepareMarketPatch } from '../scripts/market.mjs'

const sibling = resolve(import.meta.dirname, '../../../agh-plugin-market')
const market = existsSync(sibling) ? sibling : resolve(import.meta.dirname, '../../../work/agh-audit/market')
const source = 'https://github.com/yuzigewmy/skypilot'
const epoch = 1795086102
const env = {
  PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Fixture', GIT_COMMITTER_NAME: 'Fixture',
  GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_EMAIL: 'fixture@example.test',
  GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: `${epoch} +0530`,
}
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
const read = (cwd, path) => readFileSync(join(cwd, path), 'utf8')

function fixture(t, { manifest, file = true, submitters = [96230222], extra, version = '1.2.3' } = {}) {
  const plugin = mkdtempSync(join(tmpdir(), 'SkyPilot market test '))
  t.after(() => rmSync(plugin, { recursive: true, force: true }))
  git(plugin, 'init', '--quiet')
  const pkg = JSON.parse(read(import.meta.dirname, '../package.json'))
  pkg.license = 'LicenseRef-Fixture'
  pkg.version = version
  pkg.engines.agh = '>=0.2.0   <0.3.0'
  pkg.agnes.provides = ['ui', 'service']
  Object.assign(pkg, manifest)
  const tag = 'v' + version
  writeFileSync(join(plugin, 'package.json'), JSON.stringify(pkg, null, 3) + '\n')
  writeFileSync(join(plugin, 'agh.market.json'), JSON.stringify({ repository: source, submitters }))
  if (file) writeFileSync(join(plugin, 'LICENSE'), 'Local test fixture only.\n')
  if (extra) {
    mkdirSync(join(plugin, extra), { recursive: true })
    writeFileSync(join(plugin, extra, 'test.js'), '')
  }
  git(plugin, 'add', '.')
  git(plugin, 'commit', '-qm', 'Isolated market test fixture')
  const commit = git(plugin, 'rev-parse', 'HEAD')
  git(plugin, 'tag', '-a', tag, '-m', 'Fixture')
  return { market, plugin, tag, commit }
}

// Feed GitHub responses from the real fixture Git objects to unmodified market tools.
function github(t, { plugin, commit, tag }) {
  const sha = suffix => git(plugin, 'rev-parse', commit + suffix)
  const tree = sha('^{tree}')
  const blob = sha(':package.json')
  const bytes = execFileSync('git', ['cat-file', 'blob', blob], { cwd: plugin, env })
  const annotated = git(plugin, 'rev-parse', 'refs/tags/' + tag)
  const routes = {
    topics: { names: ['agh-plugin'] },
    [`git/ref/tags/${tag}`]: { ref: 'refs/tags/' + tag, object: { type: 'tag', sha: annotated } },
    [`git/tags/${annotated}`]: { sha: annotated, object: { type: 'commit', sha: commit } },
    [`git/commits/${commit}`]: { sha: commit, tree: { sha: tree }, committer: { date: new Date(epoch * 1000).toISOString().replace('.000Z', 'Z') } },
    [`git/trees/${tree}`]: { sha: tree, truncated: false, tree: [{ mode: '100644', type: 'blob', path: 'package.json', sha: blob, size: bytes.length }] },
    [`git/blobs/${blob}`]: { sha: blob, size: bytes.length, encoding: 'base64', content: bytes.toString('base64') },
  }
  const commands = []
  t.mock.method(childProcess, 'execFileSync', (program, args, options) => {
    if (program === 'git') return execFileSync(program, args, options)
    assert.equal(program, process.execPath)
    commands.push(args)
    const preload = join(plugin, 'github.mjs')
    writeFileSync(preload, `
      const routes = ${JSON.stringify(routes)}
      const prefix = 'https://api.github.com/repos/yuzigewmy/skypilot/'
      globalThis.fetch = async (url, options) => {
        if (!url.startsWith(prefix) || new Headers(options.headers).has('authorization')) throw Error('Unexpected request')
        return Response.json(routes[url.slice(prefix.length)])
      }
    `)
    return execFileSync(program, ['--import', preload, ...args], options)
  })
  return { routes, commands }
}

test('rejects unlicensed, unauthorized or excluded tagged content before consulting GitHub', async t => {
  t.mock.method(childProcess, 'execFileSync', (program, args, options) => {
    assert.equal(program, 'git')
    return execFileSync(program, args, options)
  })
  for (const [options, reason] of [
    [{ manifest: { license: 'UNLICENSED' } }, /UNLICENSED/],
    [{ manifest: { version: '1.2.4' } }, /package\.json/],
    [{ manifest: { repository: { url: source + '.git' } } }, /package\.json/],
    [{ manifest: { engines: {} } }, /engines\.agh/],
    [{ manifest: { agnes: { provides: ['ui', 'ui'] } } }, /provides/],
    [{ file: false }, /LICENSE/],
    [{ submitters: [1] }, /agh\.market\.json/],
    [{ submitters: [96230222, 96230222] }, /agh\.market\.json/],
    [{ extra: 'dist/node_modules' }, /node_modules/],
    [{ version: '1.2.3-beta' }, /stable/],
  ]) {
    const input = fixture(t, options)
    writeFileSync(join(input.plugin, 'agh.market.json'), read(import.meta.dirname, '../agh.market.json'))
    await assert.rejects(prepareMarketPatch(input), reason)
  }
  const input = fixture(t)
  await assert.rejects(prepareMarketPatch({ ...input, commit: git(input.plugin, 'rev-parse', input.tag) }), /commit/)
})

test('projects the tag, checks the public Topic and pin, and returns only the four catalog changes', async t => {
  const files = ['README.md', 'README.zh-CN.md', 'docs/index.json', 'plugins.txt']
  const snapshot = () => files.map(path => read(market, path))
  const original = snapshot()
  const input = fixture(t)
  const { plugin, tag, commit } = input
  const { routes, commands } = github(t, input)
  writeFileSync(join(plugin, 'package.json'), 'invalid working tree manifest')
  git(plugin, 'commit', '-qam', 'Unrelated change after test tag')
  const { patch, base } = await prepareMarketPatch(input)
  assert.equal(base, git(market, 'rev-parse', 'HEAD'))
  assert.deepEqual(commands, [
    ['tools/project-provides.mjs', '--write', '@yuzigewmy/skypilot@1.2.3'],
    ['tools/sync-readmes.mjs'],
    ['tools/validate-index.mjs', base],
  ])
  const copy = join(plugin, 'catalog')
  git(plugin, 'clone', '-q', '--no-local', '--depth=1', market, copy)
  const apply = patch => execFileSync('git', ['apply', '-'], { cwd: copy, env, input: patch })
  const index = () => JSON.parse(read(copy, 'docs/index.json'))
  const before = index()
  const sources = read(copy, 'plugins.txt')
  apply(patch)
  assert.deepEqual(git(copy, 'diff', '--name-only').split('\n'), files)
  const after = index()
  const entry = after.plugins.pop()
  assert.deepEqual(after, before)
  assert.equal(read(copy, 'plugins.txt'), sources + source + '\n')
  assert.deepEqual(entry.title, { en: 'Skypilot', 'zh-cn': 'Skypilot' })
  assert.ok(entry.description['zh-cn'])
  assert.deepEqual(entry.versions, [{
    version: '1.2.3', publishTimestamp: epoch, source: { type: 'git', url: source, commit },
    engines: { agh: '>=0.2.0   <0.3.0' }, provides: ['ui', 'service'],
  }])
  for (const name of ['README.md', 'README.zh-CN.md']) {
    assert.ok(read(copy, name).includes('[Skypilot](' + source + ') | `@yuzigewmy/skypilot`'))
  }
  routes.topics.names = []
  await assert.rejects(prepareMarketPatch(input), /required GitHub Topic agh-plugin/)
  routes.topics.names = ['agh-plugin']
  routes[`git/commits/${commit}`].committer.date = '2023-11-14T22:13:20Z'
  await assert.rejects(prepareMarketPatch(input), /committer time/)
  routes[`git/tags/${git(plugin, 'rev-parse', tag)}`].object.sha = git(plugin, 'rev-parse', 'HEAD')
  await assert.rejects(prepareMarketPatch(input), /does not resolve to the pinned commit/)
  assert.deepEqual(snapshot(), original)
})

test('a newer release keeps prior records and adds exactly one matching pin', async t => {
  const first = fixture(t)
  const copy = join(first.plugin, 'catalog')
  git(first.plugin, 'clone', '-q', '--no-local', '--depth=1', market, copy)
  const apply = patch => execFileSync('git', ['apply', '-'], { cwd: copy, env, input: patch })
  github(t, first)
  apply((await prepareMarketPatch(first)).patch)
  git(copy, 'commit', '-qam', 'Isolated initial listing')
  await assert.rejects(prepareMarketPatch({ ...first, market: copy }), /newer/)
  const before = read(copy, 'plugins.txt')
  const { engines } = JSON.parse(read(import.meta.dirname, '../package.json'))
  const current = fixture(t, { version: '1.2.4', manifest: { engines } })
  t.mock.restoreAll()
  github(t, current)
  apply((await prepareMarketPatch({ ...current, market: copy })).patch)
  assert.equal(read(copy, 'plugins.txt'), before + `# pin: ${source} 1.2.4 ${current.commit}\n`)
  const { versions } = JSON.parse(read(copy, 'docs/index.json')).plugins.at(-1)
  assert.equal(versions[0].engines.agh, '*')
  assert.deepEqual(versions.map(item => item.source.commit), [current.commit, first.commit])
})
