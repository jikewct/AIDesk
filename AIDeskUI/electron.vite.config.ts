import { randomBytes } from 'node:crypto'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Allow Vite's inline React refresh preamble in development only.
const nonce = randomBytes(16).toString('base64')
export default defineConfig({
  main: { plugins: [externalizeDepsPlugin({ exclude: ['@aidesk/runtime-sdk'] })] },
  preload: { plugins: [externalizeDepsPlugin()] },
  renderer: {
    plugins: [
      react(),
      {
        name: 'dev-refresh-nonce',
        apply: 'serve',
        config: () => ({ html: { cspNonce: nonce } }),
        transformIndexHtml: (html) =>
          html.replace('default-src', `script-src 'self' 'nonce-${nonce}'; default-src`)
      }
    ]
  }
})
