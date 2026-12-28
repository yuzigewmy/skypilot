import { createHash, randomBytes } from 'node:crypto'
import { appendFile, constants, lstat, rename } from 'node:fs/promises'
import { join } from 'node:path'
import pkg from '../package.json' with { type: 'json' }

const [row] = pkg.agnes.plugins
const [managed] = row.capabilities.managedServices
const services = row.capabilities.services.filter(service => row.services.includes(service.name))
const launchTimeoutMs = services.find(service => service.name === 'skypilot.launch').timeoutMs
const configSchema = row.capabilities.services.find(service => service.name === 'skypilot.configure').inputSchema
const launchFailures = {
  download: '下载失败，请检查网络',
  unpack: '解包失败，请检查可用空间',
  app: '应用校验或启动失败，请检查插件版本',
  host: 'AGH 宿主校验或启动握手中断，请检查宿主授权',
  ready: '等待就绪超时，请检查是否还有待处理的授权',
}

async function openGateway(options) {
  const { createGatewayServer } = await import('../../gateway/src/server.ts')
  return createGatewayServer(options)
}

async function manager(init, { createGatewayServer = openGateway, startNative, models, supported }, log) {
  let instance, lastShutdown
  let operationWrites = Promise.resolve()

  async function cleanup(run, reason) {
    run.controller.abort()
    const results = await Promise.allSettled([run.gateway?.close(), run.native?.stop()])
    await operationWrites
    if (results.some(result => result.status === 'rejected')) throw new Error('SkyPilot shutdown unconfirmed')
    lastShutdown = results[1].value ?? reason ?? lastShutdown
    instance = undefined
    if (reason === 'restart' && !run.stopped && !init.signal.aborted) {
      init.assertCurrent()
      await launch(undefined, true)
    }
  }

  function release(run, reason) {
    return run.closing ??= cleanup(run, reason)
  }

  function exited(run, reason) {
    if (run.signal.aborted) return
    run.native = undefined
    return release(run, reason)
  }

  async function start(run, request, afterRestart) {
    const cancel = () => run.controller.abort()
    request?.addEventListener('abort', cancel, { once: true })
    const { signal } = run
    const assertCurrent = () => {
      signal.throwIfAborted()
      init.assertCurrent()
    }
    try {
      const snapshot = await models.snapshot(signal)
      assertCurrent()
      if (!snapshot) {
        await release(run)
        return { action: 'configure' }
      }
      const { stateDirectory } = init.companion
      const token = randomBytes(32).toString('base64url')
      const path = join(stateDirectory, 'operations.jsonl')
      let size, sequence = 0
      run.gateway = await createGatewayServer({
        port: 0, host: '127.0.0.1', dbPath: join(stateDirectory, 'tasks.sqlite'),
        onOperation({ stage, turn, requestId, runId, round, taskId, basisFrameId, dispatchFrameId, evidence, activeMs, requests, retries, tool, action, status, reason, source, step, target, bodyFocused }) {
          const at = new Date().toISOString()
          const line = JSON.stringify({ at, sequence: ++sequence, stage, turn, requestId, runId, round, taskId, basisFrameId, dispatchFrameId, evidence, activeMs, requests, retries, tool, action, status, reason, source, step, target, bodyFocused }) + '\n'
          operationWrites = operationWrites.then(async () => {
            size ??= await lstat(path).then(stat => stat.size, () => 0)
            const bytes = Buffer.byteLength(line)
            if (size + bytes > 256 * 1024) {
              await rename(path, join(stateDirectory, 'operations.1.jsonl'))
              size = 0
            }
            await appendFile(path, line, {
              flag: constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
              mode: 0o600,
            })
            size += bytes
          }).catch(() => {}) // Diagnostics must not interrupt desktop commands.
        },
        managed: {
          token,
          assertCurrent,
          snapshot: () => models.snapshot(signal),
          assertActive() {
            signal.throwIfAborted()
            init.companion.assertActive()
          },
        },
        liveFrameMinIntervalMs: 600,
        cuaPostActionFrameWaitMs: 300,
      })
      const port = await run.gateway.ready
      assertCurrent()
      run.native = await startNative({
        endpoint: `ws://127.0.0.1:${port}/v1/session`,
        token, hostGrant, afterRestart, stateDirectory, signal, assertCurrent, launchDeadline: run.launchDeadline,
      })
      lastShutdown = undefined
      assertCurrent()
      run.native.exited
        .then(reason => exited(run, reason))
        .catch(() => log.warn('SkyPilot failed to close or restart'))
      return { action: 'launched' }
    } catch (error) {
      const failure = !signal.aborted && launchFailures[error?.launchStage]
      await release(run, error?.shutdown === 'unknown' ? 'unknown' : undefined)
      if (failure) {
        const hint = error.shutdown === 'unknown' ? '退出未确认，请确认已退出后再启动' : '刷新状态后再次启动'
        const message = `SkyPilot ${failure}。${hint}。`
        log.warn(message)
        throw new Error(message)
      }
      throw error
    } finally {
      request?.removeEventListener('abort', cancel)
    }
  }

  async function launch(request, afterRestart = false, startedAt = performance.now()) {
    if (!supported) throw new Error('SkyPilot requires AGH Desktop on macOS 14 or later on Apple silicon')
    if (instance) {
      instance.signal.throwIfAborted()
      if (!instance.native) return instance.start
      await instance.native.focus()
      return { action: 'focused' }
    }
    const controller = new AbortController()
    // Leave the last half-second after preparation and ready for gateway cleanup and the host reply.
    const launchDeadline = startedAt + launchTimeoutMs - 500
    const run = { controller, signal: AbortSignal.any([controller.signal, init.signal]), launchDeadline }
    instance = run
    run.start = start(run, request, afterRestart)
    return run.start
  }

  async function stop() {
    const run = instance
    if (run) {
      run.stopped = true
      run.controller.abort()
      await run.start.catch(() => {})
      await release(run)
    }
    if (lastShutdown === 'unknown') throw new Error('SkyPilot shutdown unconfirmed')
  }

  init.onShutdown(() => stop().then(
    () => ({ state: 'settled' }),
    () => ({ state: 'unknown' }),
  ))
  init.assertCurrent()
  if (!init.companion) throw new Error('SkyPilot companion grant required')
  models ??= (await import('./models.mjs')).createModels(init)
  init.assertCurrent()
  const hostGrant = randomBytes(32).toString('hex')
  init.ready()
  return async (name, signal, input, startedAt) => {
    init.assertCurrent()
    switch (name) {
      case 'skypilot.companion.status':
        return { supported, configured: await models.configured(), running: !!instance?.native && !instance.signal.aborted }
      case 'skypilot.companion.attest':
        return { digest: createHash('sha256').update(hostGrant, 'utf8').digest('hex') }
      case 'skypilot.launch':
        return launch(signal, false, startedAt)
      case 'skypilot.stop':
        await stop()
        return { action: 'stopped' }
      case 'skypilot.models.catalog':
        return { models: models.catalog() }
      case 'skypilot.config.get': {
        // Presence of provider advertises the new contract without rewriting a legacy profile.
        const { manualOffTargets } = await import('./model-settings.mjs')
        const config = models.config()
        return { ...config, manualOffTargets, live: { provider: 'aliyun', ...config.live } }
      }
      case 'skypilot.config.save':
        return models.save(input)
      case 'skypilot.test.live':
        return models.test('live', signal)
      case 'skypilot.test.cua':
        return models.test('cua', signal)
    }
  }
}

export function createPlugin(adapters) {
  return {
    inject: row.inject,
    apply(ctx) {
      const profile = ctx.self.info.profileName
      const resource = ctx.profileRuntime.register({
        id: managed.id,
        configSchema,
        defaultConfig: {},
        async start(init) { return manager(init, adapters, ctx.self.log) },
      })
      for (const service of services) ctx.services.register({
        ...service,
        async handler(input, context) {
          if (context.source !== 'client-web' || context.scope?.kind !== 'profile' ||
              context.scope.profileId !== profile || (service.kind === 'effect' && !context.admission))
            throw new Error('SkyPilot requires a local AGH profile request')
          const startedAt = performance.now()
          const invoke = await resource.get()
          context.signal.throwIfAborted()
          return invoke(service.name, context.signal, input, startedAt)
        },
      })
    },
  }
}
