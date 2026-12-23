import { join } from 'node:path'
import { build } from '../../skypilot/gateway/node_modules/esbuild/lib/main.js'

export function bundle(entry, outfile) {
  return build({
    absWorkingDir: join(import.meta.dirname, '..'),
    entryPoints: [entry],
    outfile,
    bundle: true,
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
