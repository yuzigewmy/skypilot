import { join } from 'node:path'
import { build } from '../../skypilot/gateway/node_modules/esbuild/lib/main.js'

export function bundle(entry, outfile) {
  return build({
    absWorkingDir: join(import.meta.dirname, '..'),
    entryPoints: [entry],
    outfile,
    bundle: true,
    metafile: true,
    // debug otherwise tries to load a machine-local optional package at runtime.
    plugins: [{
      name: 'no-terminal-color',
      setup(build) {
        build.onResolve({ filter: /^supports-color$/ }, ({ path }) => ({ path, namespace: 'optional' }))
        build.onLoad({ filter: /.*/, namespace: 'optional' }, () => ({ contents: 'module.exports = false' }))
      },
    }],
    platform: 'node',
    format: 'esm',
    target: 'node24.10',
    define: {
      'import.meta.main': 'false',
      'process.env.WS_NO_BUFFER_UTIL': 'true',
      'process.env.WS_NO_UTF_8_VALIDATE': 'true',
    },
    banner: {
      js: "import { createRequire } from 'node:module'\nconst require = createRequire(import.meta.url)",
    },
  })
}

if (import.meta.main) await bundle('src/index.mjs', 'dist/index.mjs')
