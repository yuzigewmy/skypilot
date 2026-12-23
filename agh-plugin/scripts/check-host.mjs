import { execFileSync } from 'node:child_process'
import { mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const agh = resolve(import.meta.dirname, '../../../agnes-harness')
using home = mkdtempDisposableSync(join(tmpdir(), 'skypilot-host-'))
// Let AGH collect just this test without adding files to its checkout or to node --test.
const fixture = join(import.meta.dirname, 'check-host.fixture.ts')
writeFileSync(join(home.path, 'check-host.test.ts'), `import ${JSON.stringify(fixture)}\n`)
execFileSync('mise', [
  'exec', '--', 'node', 'tools/toolchain/run.mjs', 'exec', 'vitest', 'run',
  '--config', join(agh, 'vitest.config.ts'), '--root', home.path, 'check-host.test.ts', '--maxWorkers=1',
], { cwd: agh, stdio: 'inherit', env: { ...process.env, AGH_HOME: home.path } })
