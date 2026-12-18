/// <reference types="vitest" />
import path from 'path'

import { fileURLToPath } from 'url'

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import svgr from 'vite-plugin-svgr'
import { nodePolyfills } from 'vite-plugin-node-polyfills'
import macrosPlugin from 'vite-plugin-babel-macros'
import { VitePWA } from 'vite-plugin-pwa'

import { manifest } from './manifest'
import { contentSecurityPolicyPlugin } from './scripts/vite/contentSecurityPolicy'
import { RouterType } from './src/models/router'

const srcPaths = [
  'components',
  'core',
  'adapters',
  'hooks',
  'config',
  'contexts',
  'lib',
  'models',
  'pages',
  'services',
  'img',
  'utils',
  'test-utils',
]

const srcPathAliases = srcPaths.reduce((acc, dir) => {
  acc[dir] = path.resolve(__dirname, `./src/${dir}`)
  return acc
}, {})

const config = () => {
  return defineConfig({
    // NOTE: Uncomment this if you are hosting Chitchatter on GitHub Pages
    // without a custom domain. If you renamed the repo to something other than
    // "chitchatter", then use that instead of "chitchatter" here.
    // base: '/chitchatter/',
    server: {
      proxy: {
        '/api': {
          target:
            process.env.IS_E2E_TEST || process.env.VITE_IS_E2E_TEST
              ? 'http://localhost:3003'
              : 'http://localhost:3001',
          changeOrigin: true,
          secure: false,
        },
      },
    },
    build: {
      // NOTE: This isn't really working. At the very least, it's still useful
      // for exposing source code to users.
      // See: https://github.com/vitejs/vite/issues/15012#issuecomment-1956429165
      sourcemap: true,
    },
    plugins: [
      svgr({
        include: '**/*.svg?react',
      }),
      react(),
      macrosPlugin(),
      nodePolyfills({
        globals: {
          Buffer: true,
          global: true,
          process: true,
        },
        protocolImports: true,
      }),
      VitePWA({
        registerType: 'prompt',
        devOptions: {
          enabled: false,
        },
        injectRegister: 'auto',
        filename: 'service-worker.js',
        manifest,
        selfDestroying: true,
      }),
      contentSecurityPolicyPlugin(),
    ],
    resolve: {
      alias: {
        webtorrent: fileURLToPath(
          new URL(
            './node_modules/webtorrent/webtorrent.min.js',
            import.meta.url
          )
        ),
        ...srcPathAliases,
      },
    },
    test: {
      watch: false,
      globals: true,
      exclude: ['**/e2e/**', '**/node_modules/**'],
      coverage: {
        reporter: ['text', 'html'],
        exclude: ['node_modules/', 'src/setupTests.ts'],
      },
      env: {
        VITE_ROUTER_TYPE: RouterType.BROWSER,
      },
      projects: [
        {
          // The web app: jsdom, plus the global Trystero/secure-file-transfer
          // mocks that component tests rely on.
          extends: true,
          test: {
            name: 'web',
            globals: true,
            environment: 'jsdom',
            setupFiles: './src/setupTests.ts',
            include: ['src/**/*.test.{ts,tsx}', 'sdk/**/*.test.ts'],
            exclude: ['src/core/**', '**/e2e/**', '**/node_modules/**'],
            server: {
              deps: {
                // Run StreamSaver through Vite's module graph instead of
                // Node's require cache, so vi.resetModules() gives each
                // streamSaver.test.ts case a fresh copy of its module state.
                inline: ['streamsaver'],
              },
            },
            env: {
              VITE_ROUTER_TYPE: RouterType.BROWSER,
            },
          },
        },
        {
          // src/core must run with no DOM and no global mocks. That this
          // project passes is the proof that the core is headless; keep it
          // free of jsdom and of setupTests.ts.
          extends: true,
          test: {
            name: 'core',
            globals: true,
            environment: 'node',
            include: ['src/core/**/*.test.ts'],
            exclude: ['**/node_modules/**'],
          },
        },
        {
          // Build tooling (such as Vite plugins) runs in Node. Not extending
          // the root config keeps the app's Node polyfills, which replace
          // node:fs and node:crypto with browser stand-ins, out of it.
          extends: false,
          test: {
            name: 'scripts',
            globals: true,
            environment: 'node',
            include: ['scripts/**/*.test.ts'],
            exclude: ['**/node_modules/**'],
          },
        },
        {
          // The serverless API functions run in Node on Vercel. Like the
          // scripts project, this stays clear of the app's browser polyfills.
          extends: false,
          test: {
            name: 'api',
            globals: true,
            environment: 'node',
            include: ['api/**/*.test.ts'],
            exclude: ['**/node_modules/**'],
          },
        },
      ],
    },
  })
}

export default config
