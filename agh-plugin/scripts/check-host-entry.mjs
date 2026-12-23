import { createPlugin } from '../src/manager.mjs'

export const main = createPlugin({ supported: true, startNative: globalThis.startSkyPilotFixture })
