/**
 * Builds the web client (with WASM) and the standalone Electron-free mobile backend
 * bundle (`dist/mobile-backend/server.cjs`) ready for Android Node runtime or browser simulation.
 *
 * Flags:
 *   --backend-only   Skip Vite client build
 *   --sync-android   Copy built `dist/client` and `dist/mobile-backend` into `android/app/src/main/assets/`
 *   --serve          Start the local simulation server after building
 */
import { build } from 'vite'
import { spawn } from 'node:child_process'
import { cp, mkdir, rm } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { buildNetworkRuntime } from './build-electron.mjs'
import { buildWasm } from './build-wasm.mjs'

const rootUrl = new URL('../', import.meta.url)
const root = fileURLToPath(rootUrl)
const noExternal = ['parse5', 'entities', 'undici']

export async function syncAndroidAssets() {
  const assetsRoot = new URL('android/app/src/main/assets/', rootUrl)
  const clientDest = fileURLToPath(new URL('client', assetsRoot))
  const backendDest = fileURLToPath(new URL('mobile-backend', assetsRoot))
  await rm(clientDest, { recursive: true, force: true })
  await rm(backendDest, { recursive: true, force: true })
  await mkdir(clientDest, { recursive: true })
  await mkdir(backendDest, { recursive: true })
  const assetFilter = src => !src.endsWith('.map')
  await cp(fileURLToPath(new URL('dist/client', rootUrl)), clientDest, { recursive: true, filter: assetFilter })
  await cp(fileURLToPath(new URL('dist/mobile-backend', rootUrl)), backendDest, { recursive: true, filter: assetFilter })
  console.log('[build-mobile] Synced assets to android/app/src/main/assets/')
}

export async function buildMobile({ skipClient = false, syncAndroid = false } = {}) {
  await buildWasm()
  if (!skipClient) {
    await build({ configFile: fileURLToPath(new URL('vite.config.ts', rootUrl)) })
  }
  await build({
    configFile: false,
    root,
    ssr: { noExternal },
    build: {
      ssr: fileURLToPath(new URL('mobile/backend/server.ts', rootUrl)),
      outDir: 'dist/mobile-backend',
      emptyOutDir: true,
      minify: false,
      sourcemap: true,
      target: 'node22',
      rollupOptions: {
        external: [/^node:/],
        output: { format: 'cjs', entryFileNames: 'server.cjs', codeSplitting: false },
      },
    },
  })
  await buildNetworkRuntime(true, 'dist/mobile-backend')
  const logoSrc = fileURLToPath(new URL('.packaging/team-logos', rootUrl))
  const logoDest = fileURLToPath(new URL('dist/mobile-backend/team-logos', rootUrl))
  await mkdir(logoDest, { recursive: true })
  await cp(logoSrc, logoDest, { recursive: true }).catch(() => {})
  if (syncAndroid) {
    await syncAndroidAssets()
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const serve = process.argv.includes('--serve')
  const skipClient = process.argv.includes('--backend-only')
  const syncAndroid = process.argv.includes('--sync-android')
  await buildMobile({ skipClient, syncAndroid })
  if (serve) {
    const serverPath = fileURLToPath(new URL('dist/mobile-backend/server.cjs', rootUrl))
    const child = spawn(process.execPath, [serverPath], { cwd: root, stdio: 'inherit' })
    child.once('exit', code => { process.exitCode = code ?? 0 })
  }
}
