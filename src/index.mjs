import { release } from 'node:os'
import { createPlugin } from './manager.mjs'

export const main = createPlugin({
  supported: process.platform === 'darwin' && process.arch === 'arm64' && parseInt(release()) >= 23,
  models: { configured: () => false, snapshot: () => undefined },
})
