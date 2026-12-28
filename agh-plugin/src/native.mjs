import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { homedir, release, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'

export function desktopSupported({ platform, arch, execPath } = process, kernel = release()) {
  if (platform !== 'darwin' || arch !== 'arm64' || !(parseInt(kernel) >= 23) ||
      !execPath.endsWith('.app/Contents/Resources/node/node')) return false
  const plist = resolve(execPath, '../../../Info.plist')
  const result = spawnSync('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', plist],
    { encoding: 'utf8', env: {} })
  return result.status === 0 && result.stdout.trim() === 'com.agnesai.harness.desktop'
}

function executable(stateDirectory, app) {
  const path = join(app, 'Contents/MacOS/SkyPilot')
  if (basename(app) !== 'SkyPilot.app' || !path.startsWith(stateDirectory + '/') ||
      realpathSync(path) !== join(realpathSync(stateDirectory), relative(stateDirectory, path)))
    throw new Error('SkyPilot requires a verified app inside this profile')
  return path
}

export function createNativeLauncher({
  ensureApp, readyTimeoutMs = 20000, focusTimeoutMs = 5000, stopGraceMs = 1500,
}) {
  return async ({ endpoint, token, hostGrant, afterRestart, stateDirectory, signal, assertCurrent, launchDeadline = Infinity }) => {
    assertCurrent()
    const app = await ensureApp({ stateDirectory, signal, assertCurrent })
    assertCurrent()
    let child
    try {
      child = spawn(executable(stateDirectory, app), [], {
        cwd: stateDirectory,
        env: { HOME: homedir(), TMPDIR: tmpdir(), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
        stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      })
      await once(child, 'spawn')
    } catch (error) {
      throw Object.assign(error, { launchStage: 'app' })
    }

    const id = randomUUID()
    const pipe = child.stdio[3]
    const replies = createInterface({ input: pipe })
    let running = false, restart = false, stopping = false, pending, killTimer, unconfirmed = false
    const withinLaunch = ms => Math.max(0, Math.min(ms, launchDeadline - performance.now()))
    const send = (type, data) => pipe.write(JSON.stringify({ type, id, ...data }) + '\n')

    function expect(type, timeout) {
      const { promise, resolve, reject } = Promise.withResolvers()
      const timer = setTimeout(() => {
        const error = new Error(`SkyPilot ${type} timed out`)
        if (type === 'ready') error.launchStage = 'ready'
        reject(error)
        stop()
      }, timeout)
      pending = { type, promise, resolve, reject, timer }
      return promise
    }

    function disconnect() {
      running = false
      clearTimeout(pending?.timer)
      pending?.reject(new Error('SkyPilot control channel closed'))
      pending = undefined
      killTimer ??= setTimeout(() => {
        // LaunchServices may have inherited the pipe after our child exited.
        unconfirmed = !pipe.destroyed
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        pipe.destroy()
      }, withinLaunch(stopGraceMs))
    }

    function stop() {
      if (!stopping && pipe.writable) send('stop')
      stopping = true
      disconnect()
      return exited
    }

    const exited = new Promise(resolve => {
      child.once('close', code => {
        signal.removeEventListener('abort', stop)
        disconnect()
        clearTimeout(killTimer)
        resolve(unconfirmed ? 'unknown' : code === 0 && restart && !stopping ? 'restart' : 'exit')
      })
    })
    replies.on('error', disconnect)
    replies.on('close', disconnect)
    replies.on('line', line => {
      let reply
      try { reply = JSON.parse(line) } catch { return stop() }
      if (typeof reply?.id !== 'string' || reply.id.toLowerCase() !== id) return stop()
      if (running && reply.type === 'restart') {
        restart = true
        return disconnect()
      }
      if (!pending || reply.type !== pending.type) return stop()
      if (reply.type === 'ready') running = true
      clearTimeout(pending.timer)
      pending.resolve()
      pending = undefined
    })
    signal.addEventListener('abort', stop, { once: true })
    try {
      assertCurrent()
      const expiresAt = Date.now() + 30000
      send('launch', { endpoint, token, hostGrant, afterRestart, parentPid: process.pid, expiresAt })
      await expect('ready', withinLaunch(readyTimeoutMs))
      if (Date.now() >= expiresAt) throw new Error('SkyPilot launch ticket expired')
      assertCurrent()
      launchDeadline = Infinity
    } catch (error) {
      // The native side closes silently if it cannot verify the desktop before ready.
      const launchStage = error.launchStage ?? 'host'
      if (await stop() === 'unknown')
        throw Object.assign(new Error('SkyPilot shutdown unconfirmed', { cause: error }), { shutdown: 'unknown', launchStage })
      if (signal.aborted) throw error
      throw Object.assign(error, { launchStage })
    }

    return {
      pid: child.pid, exited, stop,
      async focus() {
        assertCurrent()
        if (!running) throw new Error('SkyPilot is exiting')
        if (pending) return pending.promise
        send('focus')
        return expect('focused', focusTimeoutMs)
      },
    }
  }
}
