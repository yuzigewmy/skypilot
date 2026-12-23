import { aborted } from 'node:util'
import { Gemini4HydrogenCuaAdapter } from '../../skypilot/gateway/src/cua-runner.ts'
import { Gpt62SolCuaAdapter, OPENAI_CUA_TOOLS } from '../../skypilot/gateway/src/openai-cua.ts'
import { DEFAULT_ALIYUN_TRANSCRIPTION_MODEL, QwenOmniLiveAdapter } from '../../skypilot/gateway/src/qwen-omni-live.ts'
import { modelSettings } from './model-settings.mjs'

// A solid white 64 × 64 JPEG. Probes never open the desktop, task store or microphone.
const probeImage = '/9j/4AAQSkZJRgABAQAASABIAAD/wAARCABAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIEAgIEBgQEBAYIBgYGBggKCAgICAgKDAoKCgoKCgwMDAwMDAwMDg4ODg4OEBAQEBASEhISEhISEhIS/9sAQwEDAwMFBAUIBAQIEw0LDRMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMT/90ABAAE/9oADAMBAAIRAxEAPwD9/KKKKACiiigAooooAKKKKAP/0P38ooooAKKKKACiiigAooooA//R/fyiiigAooooAKKKKACiiigD/9L9/KKKKACiiigAooooAKKKKAP/2Q=='

function hostMessage({ role, content, tool_call_id, tool_calls, isError }) {
  if (role === 'user' && Array.isArray(content)) {
    return { role, content: content.map(part => {
      if (part.type === 'text') return part
      const [mime, data] = part.image_url.url.split(';base64,')
      return { type: 'image', data, mimeType: mime.slice(5) }
    }) }
  }
  const text = content ? [{ type: 'text', text: content }] : []
  if (role === 'tool') return { role: 'tool_result', toolUseId: tool_call_id, content: text, isError: !!isError }
  if (!tool_calls) return { role, content: text }
  return {
    role, content: text,
    toolCalls: tool_calls.map(({ id, function: fn }, ordinal) => ({
      name: fn.name, args: JSON.parse(fn.arguments), toolUseId: id, ordinal,
    })),
  }
}

function reuseAdapter(models, reuse, available) {
  return new Gpt62SolCuaAdapter({
    modelName: reuse.model, requireCompleteResponse: true,
    async infer([system, ...history], { abortSignal, onStreamStart }) {
      if (!available(reuse)) throw new Error('SkyPilot model unavailable')
      const request = {
        ...reuse, system: system.content, messages: history.map(hostMessage),
        tools: OPENAI_CUA_TOOLS.map(tool => tool.function),
      }
      let content = ''
      const calls = []
      onStreamStart?.()
      abortSignal.throwIfAborted()
      for await (const event of models.infer(request, abortSignal)) {
        abortSignal.throwIfAborted()
        if (event.type === 'text_delta') content += event.delta
        if (event.type === 'toolcall_end') calls.push(event.call)
      }
      const tool_calls = calls.sort((a, b) => a.ordinal - b.ordinal).map(({ toolUseId, name, args }) => ({
        id: toolUseId, function: { name, arguments: JSON.stringify(args) },
      }))
      return { choices: [{ message: { content, tool_calls } }] }
    },
  })
}

function manualAdapter({ provider, model, baseUrl, reasoningEffort }, apiKey, fetchImpl) {
  if (provider === 'gemini') {
    // The standalone SDK reads ambient Google credentials and endpoint overrides.
    const interactions = {
      async create(body, { signal }) {
        const response = await fetchImpl(baseUrl + '/v1/interactions', {
          method: 'POST', redirect: 'error', signal,
          headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        if (response.status === 400 && /environment/i.test(await response.text()))
          throw new Error('Invalid Gemini environment')
        if (!response.ok) throw new Error('Gemini request failed')
        const interaction = await response.json()
        if (!interaction.id || interaction.error ||
            (interaction.status && !['completed', 'requires_action'].includes(interaction.status)) ||
            (interaction.status === 'requires_action' && !interaction.steps?.some(step => step.type === 'function_call')))
          throw new Error('Incomplete Gemini interaction')
        return interaction
      },
    }
    return new Gemini4HydrogenCuaAdapter({ modelName: model, client: { interactions } })
  }
  return new Gpt62SolCuaAdapter({
    modelName: model, apiKey, baseUrl, reasoningEffort, disableThinking: provider === 'aliyun',
    requireCompleteResponse: true,
    fetchImpl: (url, options) => fetchImpl(url, { ...options, redirect: 'error' }),
  })
}

export function createModels(init, { fetchImpl = fetch, webSocketFactory } = {}) {
  const { models, stateDirectory } = init.companion
  const { read, config, save, credential } = modelSettings(stateDirectory)
  const catalog = () => models.catalog()
  const available = ({ route, model, thinking }) => catalog().some(entry =>
    entry.route === route && entry.id === model && (!thinking || entry.thinkingLevels.includes(thinking)))

  function liveModel({ live }) {
    const apiKey = credential('live', live)
    if (!apiKey) return
    return () => new QwenOmniLiveAdapter({
      apiKey, wsUrl: live.wsUrl, modelName: live.model, defaultVoice: live.voice,
      transcriptionModel: DEFAULT_ALIYUN_TRANSCRIPTION_MODEL, vadSilenceDurationMs: live.vadMs, webSocketFactory,
    })
  }

  function executionModel({ mode, reuse, manual }, signal) {
    const apiKey = mode === 'manual' && credential('manual', manual)
    if (mode === 'manual' ? !apiKey : !available(reuse)) return
    return () => {
      const adapter = mode === 'manual'
        ? manualAdapter(manual, apiKey, fetchImpl)
        : reuseAdapter(models, reuse, available)
      return {
        modelName: adapter.modelName,
        async nextTurn(request) {
          const abortSignal = request.abortSignal ? AbortSignal.any([signal, request.abortSignal]) : signal
          try {
            abortSignal.throwIfAborted()
            init.assertCurrent()
            const turn = await adapter.nextTurn({ ...request, abortSignal })
            abortSignal.throwIfAborted()
            init.companion.assertActive()
            if (!turn.outputText?.trim() && !turn.calls.length) throw new Error('Empty model reply')
            return turn
          } catch {
            throw new Error('SkyPilot execution model request failed')
          }
        },
      }
    }
  }

  function snapshot(signal = init.signal) {
    const settings = read()
    const liveFactory = liveModel(settings)
    if (!liveFactory) return
    const cuaFactory = executionModel(settings, AbortSignal.any([init.signal, signal]))
    if (cuaFactory) return { liveFactory, cuaFactory }
  }

  async function test(kind, request) {
    const signal = AbortSignal.any([init.signal, request, AbortSignal.timeout(20000)])
    try {
      signal.throwIfAborted()
      const settings = read()
      const factory = kind === 'live' ? liveModel(settings) : executionModel(settings, signal)
      if (!factory) return { action: 'unconfigured' }
      const adapter = factory()
      if (kind === 'live') {
        try {
          await Promise.race([adapter.connect({ callbacks: {} }), aborted(signal, adapter)])
          signal.throwIfAborted()
          adapter.sendVideoFrame(probeImage)
        } finally {
          adapter.close()
        }
      } else {
        await adapter.nextTurn({
          goal: 'Connection test. Reply OK without calling tools.',
          screenshot: { dataBase64: probeImage, mimeType: 'image/jpeg' },
        })
      }
      init.assertCurrent()
      return { action: 'ok' }
    } catch {
      return { action: 'failed' }
    }
  }

  return { config, save, catalog, snapshot, configured: () => !!snapshot(), test }
}
