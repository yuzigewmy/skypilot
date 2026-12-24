// Run through the sibling AGH toolchain. Only the provider transport is synthetic.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compatiblePayload, geminiToolSignatures } from '../../../agnes-harness/packages/ai/src/adapters/pi/wire.ts'
import { companionModelHost } from '../../../agnes-harness/packages/host/src/runtime/assemble/companion-models.ts'
import { RequestBody } from '../../../agnes-harness/packages/protocol/gen/ts/model.ts'
import { modelImageInputError, validateAgainst } from '../../../agnes-harness/packages/protocol/src/validate.ts'
import { bundle } from './build.mjs'

using state = mkdtempDisposableSync(join(tmpdir(), 'agh-companion-models-'))
const file = join(state.path, 'models.mjs')
await bundle('src/models.mjs', file)
const { createModels } = await import(file)
const lifetime = new AbortController()
const host = companionModelHost()
const model = {
  route: 'demo', id: 'gemini-test', name: 'Vision', authType: 'key', input: ['text', 'image'], thinkingLevels: ['high'],
}
const api = 'openai-completions'
const tool = { toolUseId: '', ordinal: 0, name: 'type', args: { text: '上海 🌆', intent: 'Fill the search field' } }
const signature = 'synthetic-provider-marker'
const signatures = geminiToolSignatures(api, model.id)!
signatures.observe({ choices: [{ delta: { tool_calls: [{ id: tool.toolUseId, thought_signature: signature }] } }] })
const marker = signatures.encode({ content: [{ type: 'toolCall', id: tool.toolUseId, name: tool.name }] })
const requests = []
const runtime = {
  run: async fn => fn(),
  contractForModel: () => ({ contract_id: null }),
  provider: {
    async *infer(request) {
      requests.push(request)
      if (requests.length === 2) {
        yield { type: 'toolcall_end', call: tool }
        yield { type: 'done', reason: 'toolUse', thinkingSignature: marker }
      } else {
        yield { type: 'text_delta', delta: 'OK' }
        yield { type: 'done', reason: requests.length === 4 ? 'length' : 'stop' }
      }
    },
  },
}
const publish = () => host.publish(runtime, () => [model], [{ route: model.route }])
publish()
const grant = host.grant(lifetime.signal, () => lifetime.signal.throwIfAborted())
const models = createModels({
  signal: lifetime.signal, companion: { stateDirectory: state.path, models: grant, assertActive() {} }, assertCurrent() {},
}, { fetchImpl: assert.fail, webSocketFactory: assert.fail })
const { live: { hasKey: liveHasKey, ...live }, manual: { hasKey: manualHasKey, ...manual }, revision, mode } = models.config()
const wsUrl = 'wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'
const keyRef = randomBytes(32).toString('hex')
mkdirSync(join(state.path, 'credentials'), { mode: 0o700 })
writeFileSync(join(state.path, 'credentials', keyRef + '.pending'),
  JSON.stringify({ purpose: 'live', target: wsUrl, apiKey: 'synthetic' }), { mode: 0o600 })
const reuse = { route: model.route, model: model.id, thinking: 'high' }
assert.equal(models.save({ revision, mode, live: { ...live, wsUrl, keyRef }, manual, reuse }).action, 'saved')
assert.equal((await models.test('cua', lifetime.signal)).action, 'ok')
const screenshot = { mimeType: 'image/jpeg', dataBase64: requests[0].messages[0].content[1].data }
const adapter = models.snapshot().cuaFactory()
const first = await adapter.nextTurn({ goal: '输入城市', screenshot, abortSignal: lifetime.signal })
assert.equal(first.calls[0].args.text, '上海 🌆')
assert.ok(!JSON.stringify(first).includes(marker))
const callId = first.calls[0].id
assert.ok(callId)
const follow = { previousInteractionId: first.interactionId, functionResults: [
  { name: 'type', callId, result: { status: 'ok' }, screenshot,
    reticle: { caption: 'target', dataBase64: screenshot.dataBase64 } },
] }
assert.equal((await adapter.nextTurn(follow)).outputText, 'OK')
assert.deepEqual(requests[2].messages.map(m => m.role), ['user', 'assistant', 'tool_result', 'user'])
assert.equal(requests[2].messages[1].toolCalls[0].toolUseId, callId)
assert.equal(requests[2].messages[2].toolUseId, callId)
const payload = { messages: [{ role: 'assistant', tool_calls: [{ id: callId }] }] }
compatiblePayload(api, payload, requests[2], false)
assert.equal(payload.messages[0].tool_calls[0].thought_signature, signature, 'provider tool marker missing on follow-up')
await assert.rejects(adapter.nextTurn({ goal: 'truncated' }))
publish()
await adapter.nextTurn(follow)
assert.ok(!JSON.stringify(requests[4]).includes(marker), 'a new account inherited a previous account marker')
lifetime.abort()
await assert.rejects(adapter.nextTurn({ goal: 'cancelled' }))
assert.equal(requests.length, 5)
for (const request of requests) {
  assert.ok(validateAgainst(RequestBody, request).ok)
  assert.equal(modelImageInputError(model, request.messages), undefined)
  assert.ok(request.tools.some(t => t.name === 'inspect_active_window'))
  assert.equal(request.sampling.thinking, 'high')
}
console.log('Validated', requests[0].tools.length, 'tools, Unicode, multi-image follow-up, provider replay, truncation and revocation.')
