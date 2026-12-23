// Run from agnes-harness after building @agnes/web. Optional argument: screenshot directory.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { clientPlatformExternals } from '../../../agnes-harness/tools/web-client-externals.mjs'
import manifest from '../package.json' with { type: 'json' }
import { createPlugin } from '../src/manager.mjs'

const web = resolve('packages/web')
const require = createRequire(join(web, 'package.json'))
const { chromium, expect } = require('@playwright/test')
const { build } = require('esbuild')
const [plugin] = manifest.agnes.plugins
const entry = {
  ...plugin.uiEntries[0], packageId: manifest.name, rowId: plugin.id,
  integrity: 'sha256-' + 'a'.repeat(64), companion: 'skypilot',
}

// Use the release renderers and built import map with a synthetic local profile.
const bootstrap = `
import { mountAppShell } from './src/app-shell.js'
import { startClientModules } from './src/client-modules/boot.js'
import { bindPluginUiConnection } from './src/declarative-ui/connection.js'
import { applySettingsSectionRoute } from './src/settings-redirects.js'
import { mountReleasePresentations } from './test/release-presentations-fixture.js'
const { hosts } = mountAppShell()
function openSettings(section) {
  runtime.settings.route(applySettingsSectionRoute(section))
  hosts.settings.showModal()
}
const runtime = await startClientModules({
  agnes: {}, voice: false, sidebarContainer: hosts.sidebar, settingsPaneContainer: hosts.settings,
  topbarContainer: hosts.topbar, composerContainer: hosts.composer, conversationContainer: hosts.conversation,
  sidebar: { actions: { openSettings: () => openSettings('model') } },
  settings: { onClose: () => hosts.settings.close() },
})
document.addEventListener('agnes:open-settings', event => openSettings(event.detail.section))
await mountReleasePresentations(runtime)
const profile = 'desktop'
let entries = []
const connection = bindPluginUiConnection({
  config: { get: async () => ({ profile }) },
  call: async () => ({ entries }),
}, () => true)
await connection.readProfile()
window.project = ({ entry, enabled, reason }) => {
  entries = enabled ? [entry] : []
  connection.packagesChanged({ profile, packageId: entry.packageId, reason })
}
`
const bundle = await build({
  stdin: { contents: bootstrap, resolveDir: web }, bundle: true, write: false, format: 'esm',
  plugins: [clientPlatformExternals], define: { __AGNES_WEB_BUNDLE__: 'true' }, jsx: 'automatic',
})

const origin = 'http://127.0.0.1:47827'
const home = mkdtempSync(join(tmpdir(), 'skypilot-browser-'))
const screenshots = process.argv[2]
const native = []
let shutdown

// Run the plugin's manager. No model provider, gateway socket or native process is started.
function profile(supported) {
  const signal = new AbortController().signal
  const services = new Map()
  let config = {
    revision: 1, mode: 'reuse',
    live: {
      model: 'qwen3.8-omni-flash-realtime', voice: 'Tina', vadMs: 600, hasKey: true,
      wsUrl: 'wss://demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime',
    },
    reuse: { route: '', model: '', thinking: '' },
    manual: {
      provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: '', reasoningEffort: 'medium', hasKey: false,
    },
  }
  const configured = () => config.reuse.model === 'vision'
  createPlugin({
    supported,
    models: {
      configured, config: () => config, snapshot: () => configured() && config,
      catalog: () => [{ route: 'work', id: 'vision', name: 'Vision', thinkingLevels: ['low', 'high'] }],
      save(input) {
        config = {
          ...input, revision: input.revision + 1,
          live: { ...input.live, hasKey: true }, manual: { ...input.manual, hasKey: false },
        }
        return { action: 'saved' }
      },
    },
    createGatewayServer: () => ({ ready: 64000, close() {} }),
    startNative() {
      native.push('launch')
      const exit = Promise.withResolvers()
      return {
        exited: exit.promise,
        focus() { native.push('focus') },
        stop() {
          native.push('stop')
          exit.resolve('exit')
        },
      }
    },
  }).apply({
    self: { info: { profileName: 'desktop' } },
    profileRuntime: {
      register(definition) {
        const manager = definition.start({
          signal, companion: { stateDirectory: home }, assertCurrent() {}, ready() {},
          onShutdown(handler) { shutdown = handler },
        })
        return { get: () => manager }
      },
    },
    services: { register(service) { services.set(service.name, service) } },
  })
  assert.equal(services.get('skypilot.launch').effectPolicy.requiresApproval, 'never')
  return ({ service, profile, input, operationId }) => services.get(service).handler(input, {
    signal, scope: { kind: 'profile', profileId: profile }, source: 'client-web',
    admission: operationId && { operationId },
  })
}

let browser
try {
  browser = await chromium.launch({
    channel: 'chrome', headless: true, env: { HOME: home },
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'],
  })
  const page = await browser.newPage({
    locale: 'zh-CN', viewport: { width: 1440, height: 920 }, serviceWorkers: 'block',
  })
  page.setDefaultTimeout(5000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('dialog', dialog => {
    errors.push(dialog.type())
    return dialog.dismiss()
  })
  let invoke = profile(true)
  const effects = []
  const admin = {
    '/admin/plugins/api/context': {
      profile: 'desktop', clientId: 'web-test', permissions: ['packages.read'], readOnly: true, authScope: 'auth.test-scope',
    },
    '/admin/api/model-slots': { revision: 1, slots: {}, canSave: false },
    '/admin/api/loops': { revision: 1, loops: [], defaults: {} },
    '/admin/api/model-adapters': { modelAdapters: [] },
    '/admin/api/composition': {},
  }
  await page.context().routeWebSocket('**', socket => socket.close())
  await page.context().route('**/*', async route => {
    const request = route.request()
    const { origin: host, pathname } = new URL(request.url())
    if (host !== origin) return route.abort()
    if (pathname === '/api/skypilot/companion') {
      const body = request.postDataJSON()
      const output = await invoke(body)
      if (!body.operationId) return route.fulfill({ json: { output } })
      effects.push({ ...body, action: output.action })
      return route.fulfill({ json: { state: 'completed', operationId: body.operationId, output } })
    }
    if (pathname === '/app.js')
      return route.fulfill({ contentType: 'text/javascript', body: bundle.outputFiles[0].text })
    if (admin[pathname]) return route.fulfill({ json: admin[pathname] })
    return route.fulfill({ path: join(web, 'dist/web', pathname === '/' ? 'index.html' : pathname) })
  })

  const capture = name => screenshots &&
    page.screenshot({ path: join(screenshots, name + '.png'), animations: 'disabled' })
  const project = (enabled, reason) => page.evaluate(change => window.project(change), { entry, enabled, reason })
  const settings = page.locator('.sidebar-footer #settings')
  const button = page.locator('.sidebar-footer .sidebar-companion button')
  const drill = page.getByTestId('specialized-drill-skypilot')
  const field = id => page.locator('#skypilot-' + id)
  await page.goto(origin)
  await expect(settings).toBeVisible()
  await expect(button).toHaveCount(0)
  await expect(drill).toHaveCount(0)
  await capture('before')
  await project(true, 'activation')
  await expect(button).toHaveAccessibleName(/配置 SkyPilot/)
  assert.deepEqual(effects, [])
  const left = await settings.boundingBox()
  const right = await button.boundingBox()
  assert.ok(right.x >= left.x + left.width && Math.abs(right.y + right.height / 2 - left.y - left.height / 2) < 2)
  await capture('installed')

  await button.click()
  await expect(field('live-url')).toBeVisible()
  await expect(field('live-key')).toHaveValue('')
  assert.equal(new URL(page.url()).searchParams.get('settings'), 'model/skypilot-models')
  await field('voice').fill('Serena')
  await field('reuse').selectOption('["work","vision"]')
  await field('thinking').selectOption('high')
  await capture('models')
  await field('mode').selectOption('manual')
  await field('manual-model').fill('manual-vision')
  await field('save').scrollIntoViewIfNeeded()
  await capture('manual')
  await field('mode').selectOption('reuse')
  await expect(field('thinking')).toHaveValue('high')
  await field('save').click()
  await expect(button).toHaveAccessibleName(/启动 SkyPilot/)
  assert.deepEqual(effects.map(item => item.action), ['saved'])
  assert.deepEqual(effects[0].input.reuse, { route: 'work', model: 'vision', thinking: 'high' })
  assert.equal(effects[0].input.manual.model, 'manual-vision')
  assert.ok(!('apiKey' in effects[0].input.live) && !('apiKey' in effects[0].input.manual))
  await page.locator('#config-close').click()

  await button.click()
  await expect(button).toHaveAccessibleName(/显示 SkyPilot.*运行中/)
  assert.deepEqual(effects.map(item => item.action), ['saved', 'launched'])
  assert.deepEqual(native, ['launch'])
  await expect(page.locator('dialog[open], [role=dialog]:visible, input[type=password]:visible')).toHaveCount(0)
  await capture('running')
  await button.click()
  await expect.poll(() => effects.map(item => item.action)).toEqual(['saved', 'launched', 'focused'])
  await expect(button).toBeEnabled()
  assert.notEqual(effects[1].operationId, effects[2].operationId)
  assert.deepEqual(native, ['launch', 'focus'])

  await settings.click()
  await expect(drill).toBeVisible()
  await expect(drill).toContainText('运行中')
  await capture('specialized')
  await drill.click()
  await expect(field('voice')).toHaveValue('Serena')
  await project(false, 'trust')
  await shutdown('disable')
  assert.deepEqual(native, ['launch', 'focus', 'stop'])
  await expect(button).toHaveCount(0)
  await expect(drill).toHaveCount(0)
  await expect(field('live-url')).toHaveCount(0)
  assert.equal(new URL(page.url()).searchParams.get('settings'), 'model')
  await capture('revoked')
  invoke = profile(false)
  await project(true, 'trust')
  await expect(button).toHaveAccessibleName(/仅支持 macOS/)
  await expect(button).toBeDisabled()
  await drill.click()
  await expect(page.getByTestId('settings-subpage-skypilot-models')).toContainText('仅支持 macOS')
  await expect(field('live-url')).toHaveCount(0)
  await capture('unsupported')
  await project(false, 'activation')
  await expect(button).toHaveCount(0)
  await expect(drill).toHaveCount(0)
  assert.deepEqual(effects.map(item => item.service), ['skypilot.config.save', 'skypilot.launch', 'skypilot.launch'])
  assert.deepEqual(errors, [])
  console.log('Passed Chrome sidebar, models, launch, focus, revocation, unsupported OS and disable.')
} finally {
  await browser?.close()
  await shutdown?.('disable')
  rmSync(home, { recursive: true, force: true })
}
