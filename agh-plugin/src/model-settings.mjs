import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from '../../gateway/node_modules/zod/index.js'
import {
  DEFAULT_ALIYUN_LIVE_MODEL, DEFAULT_ALIYUN_LIVE_VOICE, DEFAULT_ALIYUN_VAD_SILENCE_MS,
} from '../../gateway/src/qwen-omni-live.ts'
import { SEED_LIVE_MODEL, SEED_LIVE_URL } from '../../gateway/src/seed-realtime-live.ts'
import { OPENAI_LIVE_MODEL, OPENAI_LIVE_URL } from '../../gateway/src/openai-realtime-live.ts'

const defaults = {
  revision: 0, mode: 'reuse',
  live: {
    wsUrl: '', model: DEFAULT_ALIYUN_LIVE_MODEL, voice: DEFAULT_ALIYUN_LIVE_VOICE, vadMs: DEFAULT_ALIYUN_VAD_SILENCE_MS,
  },
  reuse: { route: '', model: '', thinking: '' },
  manual: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', reasoningEffort: 'low' },
}

const openAiVoices = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']

const manualOffCapabilities = [
  {
    wire: 'deepseek',
    baseUrls: [
      'https://api.deepseek.com',
      'https://api.deepseek.com/v1',
      'https://api.deepseek.com/chat/completions',
      'https://api.deepseek.com/v1/chat/completions',
    ],
    models: ['deepseek-flash'],
  },
  {
    wire: 'openai',
    baseUrls: [
      'https://api.openai.com',
      'https://api.openai.com/v1',
      'https://api.openai.com/v1/chat/completions',
    ],
    models: ['gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-nano', 'gpt-5.5'],
  },
]

// Bailian selects the wire format by provider, independent of the workspace URL.
// Only hybrid models with an enable_thinking switch belong here.
const bailianModels = [
  'qwen4-max', 'qwen4-35b-a3b',
  'qwen3.8-max', 'qwen3.8-max-0902', 'qwen3.8-flash', 'qwen3.8-27b',
  'qwen3.7-max', 'qwen3.7-max-2026-05-20', 'qwen3.7-max-2026-06-08',
  'qwen3.7-plus', 'qwen3.7-plus-2026-05-26', 'qwen3.7-flash', 'qwen3.7-flash-2026-07-15',
  'qwen3.6-plus', 'qwen3.6-plus-2026-04-02', 'qwen3.6-flash', 'qwen3.6-flash-2026-04-16', 'qwen3.6-35b-a3b',
  'qwen3.5-plus', 'qwen3.5-plus-2026-02-15', 'qwen3.5-flash', 'qwen3.5-flash-2026-02-23',
  'qwen3.5-397b-a17b', 'qwen3.5-122b-a10b', 'qwen3.5-27b', 'qwen3.5-35b-a3b',
]

export const manualOffTargets = [
  ...manualOffCapabilities.map(({ baseUrls, models }) => ({ baseUrls, models })),
  { baseUrls: [], models: bailianModels },
]

export function manualOffWire(manual) {
  if (manual?.provider !== 'openai' || typeof manual.baseUrl !== 'string' || typeof manual.model !== 'string') return
  const url = manual.baseUrl.replace(/\/+$/, '')
  const model = manual.model.trim()
  return manualOffCapabilities.find(item => item.baseUrls.includes(url) && item.models.includes(model))?.wire
}

function validLive({ provider, model, voice, wsUrl, keyRef }) {
  if (provider === 'gemini') return wsUrl === 'wss://generativelanguage.googleapis.com' && model === 'gemini-live-1'
  if (provider === 'volcengine') return wsUrl === SEED_LIVE_URL && model === SEED_LIVE_MODEL
  if (provider === 'openai') return wsUrl === OPENAI_LIVE_URL &&
    (model === OPENAI_LIVE_MODEL || model === 'gpt-realtime-mini') && openAiVoices.includes(voice)
  if (!/^qwen[a-z0-9.-]*-omni[a-z0-9.-]*-realtime(?:-[a-z0-9.-]+)?$/.test(model)) return false
  if (!wsUrl) return !keyRef
  const workspace = /^wss:\/\/[a-z0-9-]+\.(cn-beijing|ap-southeast-1)\.maas\.aliyuncs\.com\/api-ws\/v1\/realtime$/
  const legacy = /^wss:\/\/dashscope(-intl)?\.aliyuncs\.com\/api-ws\/v1\/realtime$/
  return workspace.test(wsUrl) || (!model.startsWith('qwen3.8') && legacy.test(wsUrl))
}

const keyRef = z.string().regex(/^(?:[a-f0-9]{64})?$/).optional()
const settings = z.object({
  revision: z.number().int().nonnegative().safe(),
  mode: z.enum(['reuse', 'manual']),
  live: z.object({
    provider: z.enum(['aliyun', 'gemini', 'volcengine', 'openai']).optional(),
    wsUrl: z.string().max(2048), model: z.string().max(256),
    voice: z.string().trim().min(1).max(128), vadMs: z.number().int().min(200).max(5000), keyRef,
  }).strict().refine(validLive),
  reuse: z.object({ route: z.string().max(128), model: z.string().max(256), thinking: z.string().max(64) }).strict(),
  manual: z.object({
    provider: z.enum(['openai', 'aliyun', 'gemini']), baseUrl: z.string().max(2048), model: z.string().trim().max(256),
    reasoningEffort: z.enum(['low', 'medium', 'high', 'off']), keyRef,
  }).strict().refine(manual => {
    if (manual.reasoningEffort === 'off' && manual.provider !== 'openai') return false
    if (!manual.baseUrl) return !manual.keyRef
    if (!/^https:\/\/[^\s?#\\/@]+(?:\/[^\s?#\\]*)?$/.test(manual.baseUrl) || !URL.canParse(manual.baseUrl)) return false
    return (!manual.keyRef || !!manual.model) &&
      (manual.provider !== 'gemini' || manual.baseUrl === 'https://generativelanguage.googleapis.com')
  }),
}).strict()

// Only the store writes inactive profiles. Save requests contain the two selected entries.
const storedSettings = settings.extend({
  bailianThinking: z.boolean().optional(),
  profiles: z.object({
    live: z.array(settings.shape.live).max(3),
    manual: z.array(settings.shape.manual).max(2),
  }).strict().optional(),
})

const provider = entry => entry.provider ?? 'aliyun'

function target(purpose, entry) {
  if (purpose === 'manual') return entry.provider + '|' + entry.baseUrl
  return entry.provider ? entry.provider + '|' + entry.wsUrl : entry.wsUrl
}

export function modelSettings(directory) {
  const path = join(directory, 'models.json')
  const credentialPath = (ref, extension = 'json') => join(directory, 'credentials', ref + '.' + extension)

  function read() {
    if (!existsSync(path)) return defaults
    try {
      const { bailianThinking, ...saved } = storedSettings.parse(JSON.parse(readFileSync(path, 'utf8')))
      // Old profiles sent false at every effort. Only an explicit opt-in enables thinking.
      // The existing AGH contract accepts low/high but not off for the Bailian provider.
      for (const entry of [saved.manual, ...(saved.profiles?.manual ?? [])]) {
        if (entry.provider === 'aliyun')
          entry.reasoningEffort = bailianThinking && bailianModels.includes(entry.model) ? 'high' : 'low'
      }
      return saved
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

  function redacted(purpose, entry) {
    const { keyRef, ...fields } = entry
    return { ...fields, hasKey: !!credential(purpose, entry) }
  }

  function config() {
    const { live, manual, profiles, ...rest } = read()
    return {
      ...rest,
      live: redacted('live', live),
      manual: redacted('manual', manual),
      profiles: {
        live: (profiles?.live ?? []).map(entry => ({ provider: provider(entry), ...redacted('live', entry) })),
        manual: (profiles?.manual ?? []).map(entry => redacted('manual', entry)),
      },
    }
  }

  // This profile's managed instance serializes the revision check and atomic replacement.
  function save(input) {
    const result = settings.safeParse(input)
    if (!result.success) return { action: 'invalid' }
    const next = result.data
    const previous = read()
    if (next.revision !== previous.revision) return { action: 'conflict' }
    if (next.manual.reasoningEffort === 'off' && !manualOffWire(next.manual)) {
      const unchangedInactiveOff = next.mode === 'reuse' && previous.revision > 0 &&
        next.manual.keyRef === undefined &&
        previous.manual.provider === next.manual.provider &&
        previous.manual.baseUrl === next.manual.baseUrl &&
        previous.manual.model === next.manual.model &&
        previous.manual.reasoningEffort === 'off'
      if (!unchangedInactiveOff) return { action: 'invalid' }
    }
    const pending = [], replaced = []
    const profiles = { live: [], manual: [] }
    for (const purpose of ['live', 'manual']) {
      const entry = next[purpose]
      const current = previous[purpose]
      const saved = [...(previous.profiles?.[purpose] ?? []), current]
      const old = saved.find(item => provider(item) === provider(entry))
      if (previous.revision) profiles[purpose] = saved.filter(item => item !== old)
      if (!old && entry.keyRef === undefined && credential(purpose, current)) return { action: 'invalid' }
      // A legacy Qwen key remains URL-bound, even after switching away and back.
      if (purpose === 'live' && entry.provider === 'aliyun' && old?.keyRef && !old.provider &&
          (entry.keyRef === undefined || entry.keyRef === old.keyRef)) delete entry.provider
      if (entry.keyRef === undefined && old && credential(purpose, old)) {
        if (!entry.model || target(purpose, entry) !== target(purpose, old)) return { action: 'invalid' }
        entry.keyRef = old.keyRef
      } else if (entry.keyRef) {
        const fresh = entry.keyRef !== old?.keyRef
        if (fresh && existsSync(credentialPath(entry.keyRef))) return { action: 'invalid' }
        if (!credential(purpose, entry, fresh ? 'pending' : 'json')) return { action: 'invalid' }
        if (fresh) pending.push(entry.keyRef)
      }
      if (old?.keyRef && old.keyRef !== entry.keyRef) replaced.push(old.keyRef)
    }
    if (profiles.live.length || profiles.manual.length) next.profiles = profiles
    const bailian = [next.manual, ...profiles.manual].find(entry => entry.provider === 'aliyun')
    if (bailian?.reasoningEffort === 'high' && bailianModels.includes(bailian.model)) next.bailianThinking = true
    else if (bailian) bailian.reasoningEffort = 'low'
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
