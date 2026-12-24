import release from '../native-release.json' with { type: 'json' }
import { createMarketInstaller } from './installer.mjs'
import { createPlugin } from './manager.mjs'
import { createNativeLauncher, desktopSupported } from './native.mjs'

export const main = createPlugin({
  supported: desktopSupported(),
  startNative: createNativeLauncher({ ensureApp: createMarketInstaller(release) }),
})
