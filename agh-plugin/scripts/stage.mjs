import { execFileSync } from 'node:child_process'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import pkg from '../package.json' with { type: 'json' }
import { bundle } from './build.mjs'

const root = resolve(import.meta.dirname, '..')
export const files = ['package.json', 'agh.market.json', 'README.md', 'native-release.json', 'dist/index.mjs',
  'THIRD-PARTY-NOTICES.txt', 'LICENSE']
export const signaturePath = 'dist/companion.sig'

function dependencyNotices(inputs) {
  const packages = new Map()
  for (const name of Object.keys(inputs)) {
    const dependency = name.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]
    if (!dependency || packages.has(dependency)) continue
    const directory = resolve(root, dependency)
    const { name: id, version, license } = JSON.parse(readFileSync(join(directory, 'package.json')))
    const notices = readdirSync(directory).filter(file => /^(?:licen[cs]e|notice|copying)(?:\..*)?$/i.test(file))
      .sort().map(file => readFileSync(join(directory, file), 'utf8').trim())
    if (id === 'data-uri-to-buffer' && !notices.length) {
      const text = readFileSync(join(directory, 'README.md'), 'utf8').split('(The MIT License)')[1]
      if (text) notices.push(text.split('[rfc]:')[0].trim())
    }
    if (!notices.length) throw new Error(`Missing dependency notice for ${id}`)
    packages.set(dependency, [`${id}@${version} (${license})`, ...notices].join('\n\n'))
  }
  return [...packages.values()].sort().join('\n\n--------------------\n\n') + '\n'
}

export function assertCandidate(directory, reference) {
  const actual = readdirSync(directory, {recursive:true}).sort()
  const expected = [...files,'dist', ...(actual.includes(signaturePath) ? [signaturePath] : [])].sort()
  if (actual.length !== expected.length || actual.some((file, i) => file !== expected[i] ||
    lstatSync(join(directory, file)).isSymbolicLink())) throw new Error('Unexpected release payload')
  for (const file of files) {
    if (!readFileSync(join(directory, file)).equals(readFileSync(join(reference, file))))
      throw new Error(`Release differs from the clean build at ${file}`)
  }
}

export async function stagePackage(directory) {
  mkdirSync(directory, {mode:0o700})
  try {
    const { scripts, files: sourceFiles, ...manifest } = pkg
    writeFileSync(join(directory,'package.json'), JSON.stringify(manifest, null, 2) + '\n')
    copyFileSync(join(root, '..', 'LICENSE'), join(directory, 'LICENSE'))
    for (const file of ['README.md','agh.market.json','native-release.json']) {
      copyFileSync(join(root, file), join(directory, file))
    }
    const entry = resolve(directory, 'dist/index.mjs')
    const { metafile } = await bundle('src/index.mjs', entry)
    const output = Object.values(metafile.outputs)
    if (output.length !== 1 || output[0].imports.some(({path}) => !isBuiltin(path)))
      throw new Error('The plugin must run offline with Node builtins alone')
    if (readFileSync(entry, 'utf8').includes(root)) throw new Error('Local build path in release')
    writeFileSync(join(directory, 'THIRD-PARTY-NOTICES.txt'), dependencyNotices(metafile.inputs))
    assertCandidate(directory, directory)
    const home = mkdtempSync(join(tmpdir(), 'skypilot-offline-'))
    try {
      execFileSync(process.execPath, ['--no-global-search-paths', '--input-type=module', '-e',
        'const {main} = await import(process.argv[1]); if(typeof main?.apply !== "function") process.exit(1)',
        pathToFileURL(entry).href], { cwd:home, timeout:15000, env:{ HOME:home, CFFIXED_USER_HOME:home } })
    } finally {
      rmSync(home,{recursive:true,force:true})
    }
  } catch (error) {
    rmSync(directory,{recursive:true,force:true})
    throw error
  }
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Usage: node scripts/stage.mjs NEW_DIRECTORY')
  const directory = resolve(process.argv[2])
  await stagePackage(directory)
  console.log(`Staged ${pkg.name} ${pkg.version} (${pkg.license}) in ${directory}`)
}
