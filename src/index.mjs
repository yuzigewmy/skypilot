import { createPlugin } from './manager.mjs'
import { createNativeLauncher, desktopSupported } from './native.mjs'

export const main = createPlugin({
  supported: desktopSupported(),
  startNative: createNativeLauncher({
    async ensureApp() { throw new Error('No signed SkyPilot release is available') },
  }),
  models: { configured: () => false, snapshot: () => undefined },
})
