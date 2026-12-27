import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { text } from 'node:stream/consumers'
import { expect, it, vi } from 'vitest'
import { profileServiceRelay } from '../../../agnes-harness/packages/cli/launch/profile-service-relay.js'
import { projectPluginUiEntries } from '../../../agnes-harness/packages/daemon-admin/src/packages/plugin-ui-entries.js'
import { LocalEndpoint } from '../../../agnes-harness/packages/daemon-foundation/src/local/endpoint.js'
import type { JsonRpcResponse } from '../../../agnes-harness/packages/daemon-foundation/src/rpc.js'
import { registerProfileServices } from '../../../agnes-harness/packages/daemon-rpc/src/local/methods/profile-services.js'
import { rebuildDesiredFromInventory } from '../../../agnes-harness/packages/daemon-foundation/src/composite-desired.js'
import { scratch } from '../../../agnes-harness/packages/host/test/assemble/plugin-extension-fixture.js'
import { createTestHost } from '../../../agnes-harness/packages/host/testkit/index.js'
import { createLoader } from '../../../agnes-harness/packages/host-extensions/src/ext-host/loader.js'
import { pluginRowSource } from '../../../agnes-harness/packages/host-extensions/src/ext-host/row-extension-host.js'
import { pluginStateDirectory } from '../../../agnes-harness/packages/host-extensions/src/profile/plugin-state.js'
import {
  type ApprovedCompanionRelease, type InstalledPackage, activeRuntimePinId, createPackageManager,
  emptyLock, hashDirectory, lockState, parseSource, readLock, writeLock,
} from '../../../agnes-harness/packages/package-manager/src/index.js'
import { decodeRuntimeTargetArtifact, type RuntimeTargetArtifact } from '../../../agnes-harness/packages/plugin-runtime/src/host/index.js'
import { resolvePluginMetadata } from '../../../agnes-harness/packages/protocol/src/configs.js'
import type { Client } from '../../../agnes-harness/packages/sdk/src/index.node.js'
import { companionClient } from '../../../agnes-harness/packages/web/src/declarative-ui/companion-client.js'
import { createWorkerServiceAuthority } from '../../../agnes-harness/packages/worker-runtime/src/service-authority.js'
import WebSocket from '../../gateway/node_modules/ws/wrapper.mjs'
import { bundle } from './build.mjs'
import { stagePackage } from './stage.mjs'

const pins = vi.hoisted(() => {
  vi.stubEnv('HOME', process.env.AGH_HOME)
  vi.stubEnv('CFFIXED_USER_HOME', process.env.AGH_HOME)
  vi.stubEnv('TMPDIR', process.env.AGH_HOME)
  return [] as ApprovedCompanionRelease[]
})
vi.mock('../../../agnes-harness/packages/package-manager/src/index.js', async original => {
  const pm = await original<typeof import('../../../agnes-harness/packages/package-manager/src/index.js')>()
  return {
    ...pm, APPROVED_COMPANION_RELEASES: pins,
    installedCompanionRelease: (pkg: InstalledPackage) => pm.installedCompanionRelease(pkg, pins),
  }
})

const profile = 'local-dev'
const agnesVersion = '0.1.0'
const repository = 'yuzigewmy/skypilot'
const commit = '1'.repeat(40)
let source = parseSource(`git:https://github.com/${repository}.git#${commit}`)
const artifact = join(scratch(), 'candidate')
vi.mock('../../../agnes-harness/packages/package-manager/src/git-source.js', () => ({
  async checkoutGitSource(ref: string, directory: string) {
    expect(ref).toBe(source.ref)
    cpSync(artifact, directory, { recursive: true })
    return source
  },
}))

function nativeFixture() {
  let proof: string
  const apps: { endpoint: string; token: string; exit(): void }[] = []
  const events: string[] = []
  vi.stubGlobal('startSkyPilotFixture', ({ endpoint, token, hostGrant }: Record<string, string>) => {
    expect(endpoint).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/v1\/session$/)
    expect(createHash('sha256').update(hostGrant).digest('hex')).toBe(proof)
    const { promise: exited, resolve } = Promise.withResolvers<string>()
    const app = { endpoint, token, exit: () => resolve('exit') }
    apps.push(app)
    events.push('launch')
    return {
      exited,
      focus() { events.push('focus') },
      stop() {
        events.push('stop')
        app.exit()
      },
    }
  })
  async function connect(token = apps.at(-1)!.token) {
    const socket = new WebSocket(apps.at(-1)!.endpoint, { headers: { Authorization: 'Bearer ' + token } })
    await once(socket, 'open')
    return socket
  }
  return { apps, events, connect, attest: async (digest: string) => { proof = digest } }
}

it('installs, activates, launches, reconnects, focuses, stops, disables and removes SkyPilot', async () => {
  await stagePackage(artifact)
  await bundle('scripts/check-host-entry.mjs', join(artifact, 'dist/index.mjs'))
  const native = nativeFixture()
  const manifest = join(artifact, 'package.json')
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'))
  expect(pkg.license).toBe('MIT')
  const [row] = pkg.agnes.plugins
  const id = pkg.name
  const owner = pluginRowSource(row.id)
  const dataDir = scratch()
  vi.stubEnv('AGH_HOME', dataDir)
  const profileDir = join(dataDir, 'profiles', profile)
  mkdirSync(profileDir, { recursive: true })
  const lock = emptyLock(profile, agnesVersion)
  lock.resolvedProfileHash = 'sha256-' + '0'.repeat(64)
  lock.seams = Object.fromEntries(['approval', 'checkpoint', 'billing', 'verifier', 'repair', 'artifacts', 'principals']
    .map(name => [name, { provider: 'local' }]))
  lock.policySnapshot.capabilityCeiling = ['store', 'services', 'managedServices', 'ui']
  writeLock(profileDir, lock)
  const pm = createPackageManager({ dataDir, cwd: dataDir, agnesVersion, references: async () => [] })
  const project = async () => projectPluginUiEntries(profile, await pm.inventory(profileDir, { settled: true }))
  const { blockers, capabilityHash, integrity: initial } = await pm.inspect(profileDir, source)
  expect(blockers).toEqual([])
  await pm.install(profileDir, source, { expectedIntegrity: initial })
  const [item] = (await pm.inventory(profileDir)).packages
  for (const locale of ['en', 'zh-CN'] as const) {
    expect(resolvePluginMetadata(item.entry.metadata, locale)?.displayName).toBe('Skypilot')
  }
  expect((await project()).entries).toEqual([])
  await pm.trust(profileDir, id, { integrity: initial, capabilityHash })
  await pm.enable(profileDir, id, true)
  expect((await project()).entries[0]).not.toHaveProperty('companion')
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  pins.push({
    packageId: id, repository, commit, version: pkg.version, integrity: initial, treeIntegrity: initial, capabilityHash,
    publisherKey: publicKey.export({ format: 'jwk' }).x!,
    rowId: row.id, exportName: row.export, companion: 'skypilot',
  })
  expect((await project()).entries).toMatchObject([{
    companion: 'skypilot', rowId: row.id, title: { en: 'Skypilot', 'zh-CN': 'Skypilot' },
  }])

  async function update(version: string, revision: string, previous: string) {
    source = parseSource(`git:https://github.com/${repository}.git#${revision}`)
    writeFileSync(manifest, JSON.stringify({ ...pkg, version }))
    const payload = hashDirectory(artifact, { exclude: ['dist/companion.sig'] })
    const message = Buffer.from(`skypilot-agh-plugin-v1:${version}:${capabilityHash}:${payload}`)
    writeFileSync(join(artifact, 'dist/companion.sig'), sign(null, message, privateKey))
    const preview = await pm.inspect(profileDir, source)
    expect(preview.blockers).toEqual([])
    expect(preview.capabilityHash).toBe(capabilityHash)
    const integrity = preview.integrity
    await pm.update(profileDir, id, source, {
      expectedIntegrity: integrity, activation: { expectedInstalledIntegrity: previous, trust: { integrity, capabilityHash } },
    })
    expect((await project()).entries[0]).toMatchObject({ companion: 'skypilot', integrity })
    return integrity
  }
  const integrity = await update('0.2.1', '2'.repeat(40), initial)
  const next = await update('1.1.0', '3'.repeat(40), integrity)
  await pm.rollback(profileDir, id, {
    expectedTargetIntegrity: integrity, activation: { expectedInstalledIntegrity: next, trust: { integrity, capabilityHash } },
  })
  expect((await project()).entries[0]).toMatchObject({ companion: 'skypilot', integrity })
  const pinId = activeRuntimePinId({ packageId: id, integrity })
  const { snapshot } = await pm.pinRuntimeSnapshot(profileDir, {
    pinId, operationId: 'test', packageId: id, purpose: 'active',
    selector: { kind: 'installed', expectedIntegrity: integrity, expectedTreeIntegrity: integrity },
  })
  let desired: RuntimeTargetArtifact | undefined
  async function target(operation: 'enable' | 'disable') {
    desired = rebuildDesiredFromInventory({
      previous: desired, inventory: await pm.inventory(profileDir), packageId: id, operation,
    })
    return decodeRuntimeTargetArtifact(desired)
  }
  const builtins = Object.fromEntries(['@agnes/ai', '@agnes/base', '@agnes/code'].map(name => [name, {
    version: agnesVersion, source: { type: 'builtin', ref: 'builtin' }, integrity: 'builtin:' + agnesVersion,
    trust: 'builtin' as const, enabled: true,
  }]))
  const installed = lockState(readLock(profileDir, { profile, agnesVersion }), { profileDir }).lock
  const { host } = await createTestHost({
    dataDir, env: {},
    lock: { packages: { ...builtins, ...installed.packages } },
    runtimePluginSources: () => pm.runtimePluginSnapshots(profileDir),
    extensionLoader: createLoader({ cacheDir: join(dataDir, 'cache'), hostRoot: snapshot.directory, agnesVersion }),
    serviceAuthority: createWorkerServiceAuthority(),
  })
  const server = createServer()
  const ep = new LocalEndpoint({ clock: Date.now, principalId: 'local', profile })
  try {
    await host.applyRuntimeTarget(await target('enable'))
    Object.assign(ep.conn, { initialized: true, authKind: 'local', credentialKind: 'local', localListener: 'web' })
    ep.register('_agnes/v1/clientModules.uiEntries', project)
    registerProfileServices(ep, host.profileServices!)
    const records: unknown[] = []
    async function call(method: string, params: unknown) {
      records.push(params)
      const reply = await ep.handle({ jsonrpc: '2.0', id: randomUUID(), method, params }) as JsonRpcResponse
      if (reply.error) throw reply.error
      return reply.result
    }
    const status = () => call('_agnes/v1/extension.callScoped', {
      extension: owner, service: 'skypilot.companion.status', input: {},
    })
    await expect(status()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    ep.conn.localListener = 'unix'
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
    server.on('request', profileServiceRelay({
      dataDir, origin, profile, initialize: async () => ({}),
      attest: native.attest, client: { call } as Client,
      body: async request => JSON.parse(await text(request)),
      reply(response, code, result) {
        records.push(result)
        response.writeHead(code).end(JSON.stringify(result))
      },
    }))
    const send = fetch
    let firstSave: Request
    vi.stubGlobal('location', new URL(origin))
    vi.stubGlobal('document', { body: { dataset: {} } })
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      expect(url).toBe('/api/skypilot/companion')
      const request = new Request(new URL(url, origin), { ...init, headers: { ...init.headers, origin } })
      if (!firstSave && JSON.parse(String(init.body)).service === 'skypilot.config.save') firstSave = request.clone()
      return send(request)
    })
    const approval = vi.fn()
    const client = companionClient({ profile, integrity }, undefined, approval)
    expect(await client.status()).toEqual({ supported: true, configured: false, running: false })
    await expect(companionClient({ profile: 'other', integrity }).launch()).rejects.toThrow('refused')
    expect(await client.launch()).toEqual({ action: 'configure' })
    const state = pluginStateDirectory(join(dataDir, 'companions'), profile, id)
    expect(existsSync(join(state, 'tasks.sqlite'))).toBe(false)

    const { profiles, manualOffTargets, ...empty } = await client.config()
    expect(profiles).toEqual({ live: [], manual: [] })
    expect(manualOffTargets).toEqual([
      {
        baseUrls: expect.arrayContaining(['https://api.deepseek.com', 'https://api.deepseek.com/v1']),
        models: ['deepseek-flash'],
      },
      {
        baseUrls: expect.arrayContaining(['https://api.openai.com', 'https://api.openai.com/v1']),
        models: expect.arrayContaining(['gpt-5.4', 'gpt-5.4-mini']),
      },
      { baseUrls: [], models: expect.arrayContaining(['qwen4-max']) },
    ])
    expect(empty).toMatchObject({ revision: 0, live: { hasKey: false }, manual: { hasKey: false } })
    expect(Array.isArray(await client.catalog())).toBe(true)
    const { hasKey: liveKey, ...live } = empty.live
    const { hasKey: manualKey, ...manual } = empty.manual
    const keys = [randomUUID(), randomUUID()]
    const config = {
      ...empty, mode: 'manual' as const,
      live: { ...live, wsUrl: 'wss://sample.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime', apiKey: keys[0] },
      manual: { ...manual, baseUrl: 'https://api.example.invalid/v1', model: 'vision', apiKey: keys[1] },
    }
    expect(await client.save(config)).toEqual({ action: 'saved' })
    expect(await client.save(config)).toEqual({ action: 'conflict' })
    expect(await client.config()).toMatchObject({ revision: 1, live: { hasKey: true }, manual: { hasKey: true } })
    expect(await client.status()).toMatchObject({ configured: true, running: false })
    const credentials = join(state, 'credentials')
    expect(readdirSync(credentials)).toEqual([expect.stringMatching(/\.json$/), expect.stringMatching(/\.json$/)])

    expect(native.events).toEqual([])
    expect(await client.launch()).toEqual({ action: 'launched' })
    // Authenticate and reconnect without opening a model session or sending frames.
    await expect(native.connect('invalid')).rejects.toThrow(/403/)
    const first = await native.connect()
    first.close()
    await once(first, 'close')
    const connected = await native.connect()
    await expect(native.connect()).rejects.toThrow(/409/)
    expect(await client.launch()).toEqual({ action: 'focused' })
    expect(native.events).toEqual(['launch', 'focus'])
    expect(await client.status()).toMatchObject({ running: true })
    const closed = once(connected, 'close')
    expect(await client.stop()).toEqual({ action: 'stopped' })
    await closed
    await expect(native.connect()).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(await client.status()).toMatchObject({ running: false })

    expect(await client.launch()).toEqual({ action: 'launched' })
    await expect(native.connect(native.apps[0].token)).rejects.toThrow(/403/)
    native.apps[1].exit()
    await vi.waitFor(async () => expect(await client.status()).toMatchObject({ running: false }))
    await expect(native.connect()).rejects.toMatchObject({ code: 'ECONNREFUSED' })

    expect(await client.save({
      ...config, revision: 1, live: { ...config.live, apiKey: '' }, manual: { ...config.manual, apiKey: '' },
    })).toEqual({ action: 'saved' })
    expect(readdirSync(credentials)).toEqual([])
    expect(await (await send(firstSave!)).json()).toMatchObject({ state: 'completed', output: { action: 'saved' } })
    expect(await client.config()).toMatchObject({ revision: 2, live: { hasKey: false }, manual: { hasKey: false } })
    expect(readdirSync(credentials)).toEqual([])
    expect(await client.status()).toMatchObject({ configured: false, running: false })

    const bailian = {
      ...config.manual, provider: 'aliyun' as const, model: 'qwen4-max', reasoningEffort: 'high' as const,
      baseUrl: 'https://sample.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    }
    expect(await client.save({ ...config, revision: 2, manual: bailian })).toEqual({ action: 'saved' })
    expect((await client.config()).manual).toMatchObject({ provider: 'aliyun', reasoningEffort: 'high', hasKey: true })
    expect(await client.launch()).toEqual({ action: 'launched' })
    const disabled = once(await native.connect(), 'close')
    expect(approval).not.toHaveBeenCalled()
    for (const key of keys) expect(JSON.stringify(records)).not.toContain(key)

    await pm.enable(profileDir, id, false)
    expect((await project()).entries).toEqual([])
    await expect(client.launch()).rejects.toThrow('refused')
    await host.applyRuntimeTarget(await target('disable'))
    await disabled
    await expect(native.connect()).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(native.events).toEqual(['launch', 'focus', 'stop', 'launch', 'launch', 'stop'])
    await expect(status()).rejects.toMatchObject({ data: { code: 'CAPABILITY_DENIED' } })
    await pm.releaseRuntimePin(profileDir, { pinId, expectedSnapshotId: snapshot.snapshotId })
    await pm.remove(profileDir, id)
    expect((await pm.inventory(profileDir)).packages).toEqual([])
  } finally {
    await server[Symbol.asyncDispose]()
    await ep.close()
    await host.close()
  }
}, 30000)
