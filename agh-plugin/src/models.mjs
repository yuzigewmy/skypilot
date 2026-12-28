import { aborted } from 'node:util'
import { Gemini4HydrogenCuaAdapter } from '../../gateway/src/cua-runner.ts'
import { Gemini4LiveAdapter } from '../../gateway/src/live-session.ts'
import { OpenAIRealtimeLiveAdapter } from '../../gateway/src/openai-realtime-live.ts'
import { SeedRealtimeLiveAdapter } from '../../gateway/src/seed-realtime-live.ts'
import { Gpt62SolCuaAdapter } from '../../gateway/src/openai-cua.ts'
import { DEFAULT_ALIYUN_TRANSCRIPTION_MODEL, QwenOmniLiveAdapter } from '../../gateway/src/qwen-omni-live.ts'
import { manualOffWire, modelSettings } from './model-settings.mjs'

// A solid white 64 × 64 JPEG. Probes never open the desktop, task store or microphone.
const probeImage = '/9j/4AAQSkZJRgABAQAASABIAAD/wAARCABAAEADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIEAgIEBgQEBAYIBgYGBggKCAgICAgKDAoKCgoKCgwMDAwMDAwMDg4ODg4OEBAQEBASEhISEhISEhIS/9sAQwEDAwMFBAUIBAQIEw0LDRMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMTExMT/90ABAAE/9oADAMBAAIRAxEAPwD9/KKKKACiiigAooooAKKKKAP/0P38ooooAKKKKACiiigAooooA//R/fyiiigAooooAKKKKACiiigD/9L9/KKKKACiiigAooooAKKKKAP/2Q=='

function hostMessage({ role, content, tool_call_id, hostCalls, isError }) {
  if (role === 'user' && Array.isArray(content)) {
    return { role, content: content.map(part => {
      if (part.type === 'text') return part
      const [mime, data] = part.image_url.url.split(';base64,')
      return { type: 'image', data, mimeType: mime.slice(5) }
    }) }
  }
  const text = content ? [{ type: 'text', text: content }] : []
  if (role === 'tool') return { role: 'tool_result', toolUseId: tool_call_id, content: text, isError: !!isError }
  return { role, content: text, ...(hostCalls?.length ? { toolCalls: hostCalls } : {}) }
}

function reuseAdapter(models, reuse, available) {
  return new Gpt62SolCuaAdapter({
    modelName: reuse.model, requireCompleteResponse: true,
    async infer([system, ...history], { abortSignal, onStreamStart, onTiming }, tools) {
      if (!available(reuse)) throw new Error('SkyPilot model unavailable')
      const request = {
        ...reuse, system: system.content, messages: history.map(hostMessage),
        tools: tools.map(tool => tool.function),
      }
      let content = ''
      const calls = []
      onStreamStart?.()
      abortSignal.throwIfAborted()
      for await (const event of models.infer(request, abortSignal)) {
        abortSignal.throwIfAborted()
        if (event.type === 'text_delta') {
          if (!content && event.delta) onTiming?.('firstDelta')
          content += event.delta
        }
        if (event.type === 'toolcall_end') {
          calls.push(event.call)
          if (event.call.ordinal === 0) onTiming?.('candidate', 0)
        }
      }
      if (!abortSignal.aborted) onTiming?.('streamEnd')
      const tool_calls = calls.sort((a, b) => a.ordinal - b.ordinal).map(({ toolUseId, name, args }) => ({
        id: toolUseId, function: { name, arguments: JSON.stringify(args) },
      }))
      return { choices: [{ message: { content, tool_calls, hostCalls: calls } }] }
    },
  })
}

function manualAdapter({ provider, model, baseUrl, reasoningEffort }, apiKey, fetchImpl, thinkingOff) {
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
    modelName: model, apiKey, baseUrl,
    ...(thinkingOff ? { thinkingOff } : { reasoningEffort }),
    ...(provider === 'aliyun' ? { bailianThinking: reasoningEffort === 'high' } : { disableThinking: false }),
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
    const options = { apiKey, modelName: live.model, defaultVoice: live.voice,
      vadSilenceDurationMs: live.vadMs, webSocketFactory }
    switch (live.provider ?? 'aliyun') {
      case 'aliyun':
        return () => new QwenOmniLiveAdapter({
          ...options, wsUrl: live.wsUrl, transcriptionModel: DEFAULT_ALIYUN_TRANSCRIPTION_MODEL,
          deferToolCancelOnSpeechStart: true,
        })
      case 'gemini':
        return () => new Gemini4LiveAdapter({ ...options, managed: true })
      case 'volcengine':
        return () => new SeedRealtimeLiveAdapter({ apiKey, defaultVoice: live.voice, webSocketFactory })
      case 'openai':
        return () => new OpenAIRealtimeLiveAdapter(options)
    }
  }

  function executionModel({ mode, reuse, manual }, signal) {
    const apiKey = mode === 'manual' && credential('manual', manual)
    const thinkingOff = mode === 'manual' && manual.reasoningEffort === 'off' ? manualOffWire(manual) : undefined
    if (mode === 'manual' ? !apiKey || (manual.reasoningEffort === 'off' && !thinkingOff) : !available(reuse)) return
    return () => {
      const adapter = mode === 'manual'
        ? manualAdapter(manual, apiKey, fetchImpl, thinkingOff)
        : reuseAdapter(models, reuse, available)
      return {
        modelName: adapter.modelName,
        routeKind: mode === 'reuse' ? 'reuse' : manual.provider === 'gemini' ? 'gemini' : 'manual',
        async nextTurn(request) {
          const abortSignal = request.abortSignal ? AbortSignal.any([signal, request.abortSignal]) : signal
          try {
            abortSignal.throwIfAborted()
            init.assertCurrent()
            const turn = await adapter.nextTurn({ ...request, abortSignal })
            abortSignal.throwIfAborted()
            init.companion.assertActive()
            if (!turn.outputText?.trim() && !turn.calls.length && !request.acceptEmptyTurn?.())
              throw new Error('Empty model reply')
            return turn
          } catch (error) {
            const message = error?.message
            const code = error instanceof SyntaxError ? 'model_invalid_json'
              : message === 'Empty model reply' ? 'model_empty'
              : ['Incomplete CUA response', 'Incomplete CUA stream', 'Interrupted CUA stream', 'Incomplete Gemini interaction'].includes(message) ? 'model_incomplete'
              : ['Invalid CUA tool call', 'Invalid CUA arguments', 'Invalid typing text'].includes(message) ? 'model_invalid_tool'
              : 'model_request'
            throw Object.assign(new Error('SkyPilot execution model request failed'), { code })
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
          // Only check connectivity. Event-driven adapters cache this frame without creating a response.
          await adapter.sendVideoFrame(probeImage, 'image/jpeg', { frameId: 1, displayGeneration: 1, captureNtpMs: 0 })
          signal.throwIfAborted()
          if (!adapter.isOpen()) return { action: 'failed' }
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
