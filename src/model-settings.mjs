import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../../skypilot/gateway/node_modules/zod/index.js'
import {
  DEFAULT_ALIYUN_LIVE_MODEL, DEFAULT_ALIYUN_LIVE_VOICE, DEFAULT_ALIYUN_VAD_SILENCE_MS,
} from '../../skypilot/gateway/src/qwen-omni-live.ts'

const defaults = {
  revision: 0, mode: 'reuse',
  live: {
    wsUrl: '', model: DEFAULT_ALIYUN_LIVE_MODEL, voice: DEFAULT_ALIYUN_LIVE_VOICE, vadMs: DEFAULT_ALIYUN_VAD_SILENCE_MS,
  },
  reuse: { route: '', model: '', thinking: '' },
  manual: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', reasoningEffort: 'low' },
}

const keyRef = z.string().regex(/^(?:[a-f0-9]{64})?$/).optional()
const settings = z.object({
  revision: z.number().int().nonnegative().safe(),
  mode: z.enum(['reuse', 'manual']),
  live: z.object({
    wsUrl: z.string().max(2048),
    model: z.string().max(256).regex(/^qwen[a-z0-9.-]*-omni[a-z0-9.-]*-realtime(?:-[a-z0-9.-]+)?$/),
    voice: z.string().trim().min(1).max(128), vadMs: z.number().int().min(200).max(5000), keyRef,
  }).strict(),
  reuse: z.object({ route: z.string().max(128), model: z.string().max(256), thinking: z.string().max(64) }).strict(),
  manual: z.object({
    provider: z.enum(['openai', 'aliyun', 'gemini']), baseUrl: z.string().max(2048), model: z.string().trim().max(256),
    reasoningEffort: z.enum(['low', 'medium', 'high']), keyRef,
  }).strict(),
}).strict().refine(({ live, manual }) => {
  if (live.wsUrl) {
    const workspace = /^wss:\/\/[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com\/api-ws\/v1\/realtime$/
    const legacy = /^wss:\/\/dashscope(-intl)?\.aliyuncs\.com\/api-ws\/v1\/realtime$/
    if (!workspace.test(live.wsUrl) && (live.model.startsWith('qwen3.8') || !legacy.test(live.wsUrl))) return false
  } else if (live.keyRef) return false
  if (!manual.baseUrl) return !manual.keyRef
  if (!/^https:\/\/[^\s?#\\/@]+(?:\/[^\s?#\\]*)?$/.test(manual.baseUrl) || !URL.canParse(manual.baseUrl)) return false
  return (!manual.keyRef || !!manual.model) &&
    (manual.provider !== 'gemini' || manual.baseUrl === 'https://generativelanguage.googleapis.com')
})

const target = (purpose, entry) => purpose === 'live' ? entry.wsUrl : entry.provider + '|' + entry.baseUrl

export function modelSettings(directory) {
  const path = join(directory, 'models.json')
  const credentialPath = (ref, extension = 'json') => join(directory, 'credentials', ref + '.' + extension)

  function read() {
    if (!existsSync(path)) return defaults
    try {
      return settings.parse(JSON.parse(readFileSync(path, 'utf8')))
    } catch {
      throw new Error('SkyPilot settings unavailable')
    }
  }

  function credential(purpose, entry, extension) {
    if (!entry.keyRef) return
    try {
      const record = JSON.parse(readFileSync(credentialPath(entry.keyRef, extension), 'utf8'))
      if (record.purpose === purpose && record.target === target(purpose, entry) &&
          typeof record.apiKey === 'string' && record.apiKey.length <= 4096) return record.apiKey.trim()
    } catch {
      // A missing or unreadable credential must be re-entered.
    }
  }

  function removeCredentials(refs) {
    try {
      for (const ref of refs) rmSync(credentialPath(ref), { force: true })
    } catch {
      throw new Error('SkyPilot credential cleanup failed')
    }
  }

  function config() {
    const { live, manual, ...rest } = read()
    const { keyRef: liveRef, ...voice } = live
    const { keyRef: manualRef, ...execution } = manual
    return {
      ...rest,
      live: { ...voice, hasKey: !!credential('live', live) },
      manual: { ...execution, hasKey: !!credential('manual', manual) },
    }
  }

  // This profile's managed instance serializes the revision check and atomic replacement.
  function save(input) {
    const result = settings.safeParse(input)
    if (!result.success) return { action: 'invalid' }
    const next = result.data
    const previous = read()
    if (next.revision !== previous.revision) return { action: 'conflict' }
    const pending = [], replaced = []
    for (const purpose of ['live', 'manual']) {
      const entry = next[purpose]
      const old = previous[purpose]
      if (entry.keyRef === undefined && credential(purpose, old)) {
        if (!entry.model || target(purpose, entry) !== target(purpose, old)) return { action: 'invalid' }
        entry.keyRef = old.keyRef
      } else if (entry.keyRef) {
        const fresh = entry.keyRef !== old.keyRef
        if (fresh && existsSync(credentialPath(entry.keyRef))) return { action: 'invalid' }
        if (!credential(purpose, entry, fresh ? 'pending' : 'json')) return { action: 'invalid' }
        if (fresh) pending.push(entry.keyRef)
      }
      if (old.keyRef && old.keyRef !== entry.keyRef) replaced.push(old.keyRef)
    }
    next.revision++
    const claimed = []
    try {
      writeFileSync(path + '.tmp', JSON.stringify(next), { mode: 0o600 })
      for (const ref of pending) {
        renameSync(credentialPath(ref, 'pending'), credentialPath(ref))
        claimed.push(ref)
      }
      renameSync(path + '.tmp', path)
    } catch {
      removeCredentials(claimed)
      rmSync(path + '.tmp', { force: true })
      return { action: 'invalid' }
    }
    removeCredentials(replaced)
    return { action: 'saved' }
  }
  return { read, credential, config, save }
}
