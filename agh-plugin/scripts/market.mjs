import childProcess from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const name = '@yuzigewmy/skypilot'
const url = 'https://github.com/yuzigewmy/skypilot'
const submitter = 96230222
const stable = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const catalog = ['README.md', 'README.zh-CN.md', 'docs/index.json', 'plugins.txt']
const env = {
  PATH: process.env.PATH, GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
}
const run = (cwd, program, ...args) => childProcess.execFileSync(program, args, {
  cwd, env, encoding: 'utf8', stdio: 'pipe', maxBuffer: 4 * 1024 * 1024,
})
const git = (cwd, ...args) => run(cwd, 'git', ...args)

function taggedRelease(plugin, tag, commit) {
  if (!stable.test(tag) || tag.length > 129) throw new Error('Expected a stable tag vX.Y.Z')
  if (git(plugin, 'rev-parse', '--verify', `refs/tags/${tag}^{commit}`).trim() !== commit)
    throw new Error('The release tag does not resolve to the reviewed commit')
  const blob = path => git(plugin, 'cat-file', 'blob', `${commit}:${path}`)
  const pkg = JSON.parse(blob('package.json'))
  const version = tag.slice(1)
  if (pkg.name !== name || pkg.repository?.url !== url || pkg.version !== version)
    throw new Error('Tagged package.json does not match the SkyPilot repository, package and tag')
  if (typeof pkg.license !== 'string' || !pkg.license.trim() || pkg.license.trim().toUpperCase() === 'UNLICENSED')
    throw new Error('UNLICENSED releases cannot be listed')
  const files = git(plugin, 'ls-tree', '-rz', commit).split('\0').filter(Boolean)
  if (files.some(file => !/^100(?:644|755) blob /.test(file) || /(?:\t|\/)(?:node_modules|fixtures\/out)(?:\/|$)/.test(file)))
    throw new Error('The tagged release contains a link, submodule, node_modules or fixtures/out')
  if (!files.some(file => file.endsWith('\tLICENSE')) || !blob('LICENSE').trim())
    throw new Error('The tagged release requires a nonempty LICENSE')
  const proof = JSON.parse(blob('agh.market.json'))
  const publishTimestamp = Number(git(plugin, 'show', '-s', '--format=%ct', commit))
  const release = {
    version, publishTimestamp, source: { type: 'git', url, commit },
    engines: { agh: pkg.engines?.agh }, provides: pkg.agnes?.provides,
  }
  return { proof, release }
}

// Keep previously published rows byte-for-byte, including inline provides arrays.
function addRelease(text, release, update) {
  const indent = (value, spaces) => JSON.stringify(value, null, 2).replace(/^/gm, ' '.repeat(spaces))
  if (update) {
    const versions = text.indexOf('"versions"', text.indexOf(JSON.stringify(name)))
    const start = text.indexOf('[', versions) + 1
    return text.slice(0, start) + '\n' + indent(release, 8) + ',' + text.slice(start)
  }
  const row = {
    name,
    title: { en: 'Skypilot', 'zh-cn': 'Skypilot' },
    description: {
      en: 'Use voice to ask about your screen and control desktop apps on Apple silicon Macs running macOS 14 or later.',
      'zh-cn': '通过语音询问屏幕内容或操作桌面应用。需要 Apple 芯片 Mac 和 macOS 14 或更高版本。',
    },
    repository: { url }, versions: [release],
  }
  const end = text.lastIndexOf(']')
  const before = text.slice(0, end).trimEnd()
  return before + (before.endsWith('[') ? '' : ',') + '\n' + indent(row, 4) + '\n  ' + text.slice(end)
}

export async function prepareMarketPatch({ market, plugin, tag, commit }) {
  const { proof, release } = taggedRelease(plugin, tag, commit)
  const copy = mkdtempSync(join(tmpdir(), 'skypilot-market-'))
  try {
    git(copy, 'clone', '--quiet', '--no-local', '--depth=1', '--', resolve(market), '.')
    const base = git(copy, 'rev-parse', 'HEAD').trim()
    const tool = file => import(pathToFileURL(join(copy, 'tools', file)))
    const { authorizedSubmitter } = await tool('public-submission.mjs')
    if (!authorizedSubmitter(proof, url, submitter)) throw new Error('Tagged agh.market.json must authorize ' + submitter)
    const paths = git(copy, 'ls-tree', base, '--', ...catalog).trimEnd().split('\n')
    if (paths.length !== catalog.length || paths.some(file => !file.startsWith('100644 blob ')))
      throw new Error('The four market catalog files must be regular non-executable files')
    const index = join(copy, 'docs/index.json')
    const text = readFileSync(index, 'utf8')
    const previous = JSON.parse(text)
    const update = previous.plugins.some(row => row.name === name)
    const next = addRelease(text, release, update)
    const { catalogChange } = await tool('publish-release.mjs')
    const kind = catalogChange(previous, JSON.parse(next), { sameRepository: false, sourcesChanged: true })
    if (kind !== (update ? 'release-update' : 'new-listing'))
      throw new Error('Expected a newer stable version with valid engines.agh, provides and repository')
    writeFileSync(index, next)
    appendFileSync(join(copy, 'plugins.txt'), (update ? `# pin: ${url} ${release.version} ${commit}` : url) + '\n')
    run(copy, process.execPath, 'tools/project-provides.mjs', '--write', `${name}@${release.version}`)
    run(copy, process.execPath, 'tools/sync-readmes.mjs')
    run(copy, process.execPath, 'tools/validate-index.mjs', base)
    const patch = git(copy, 'diff', '--no-ext-diff', '--no-color', base, '--', ...catalog)
    return { patch, base }
  } finally {
    rmSync(copy, { recursive: true, force: true })
  }
}
