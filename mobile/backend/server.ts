/**
 * Standalone Electron-free backend server for Android (embedded Node runtime) and
 * local mobile/tablet browser simulation.
 *
 * Exposes all Fy1Sync capabilities (`server/` + `electron/backendRuntime` + `BufferManager` +
 * `Acquisition` + `DanmakuRelay`) over same-origin HTTP + RFC 6455 WebSocket.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import appPackage from '../../package.json'
import frontendBuild from '../../packaging/frontend-build.json'
import onlineUpdateSource from '../../packaging/online-update-source.json'
import toolsLock from '../../packaging/tools-lock.json'
import { ActivityPreferencesStore, type ActivityPreferences } from '../../electron/activityPreferences'
import { Acquisition } from '../../electron/acquisition'
import { AcquisitionDiagnostics } from '../../electron/acquisitionDiagnostics'
import { type AppUpdateSource } from '../../electron/appUpdateService'
import { createBackendRuntime } from '../../electron/backendRuntime'
import { bilibiliEmoteResponse } from '../../electron/bilibiliEmoteRoute'
import { BufferManager } from '../../electron/bufferManager'
import { type BrowserCookie, type LoginPlatform } from '../../electron/cookies'
import { DanmakuFeatures, type DanmakuFeaturesStorage } from '../../electron/danmakuFeatures'
import { DecoderPreferences } from '../../electron/decoderPreferences'
import { DouyuAccountManager } from '../../electron/douyuAccounts'
import { DouyuTaskManager } from '../../electron/douyuTasks'
import { type DouyinSigningProtection } from '../../electron/douyinSigningStore'
import { DouyinSigningStore } from '../../electron/douyinSigningStore'
import { type EmbeddedLoginPlatform } from '../../electron/embeddedLoginContracts'
import { LoginManager } from '../../electron/login'
import { MediaGateway } from '../../electron/mediaGateway'
import { NetworkPreferences } from '../../electron/networkPreferences'
import { FrontendUpdates } from '../../electron/frontendUpdates'
import { parseOnlineUpdateSource } from '../../electron/onlineUpdateManifest'
import { OnlineUpdateService } from '../../electron/onlineUpdateService'
import { createOnlineUpdateHandlers } from '../../electron/onlineUpdateHandlers'
import { registerPlatformRoomFeatures } from '../../electron/platformRoomFeatures'
import { PrivateJsonStore } from '../../electron/privateJsonStore'
import { privateDirectory } from '../../electron/privateStorage'
import { teamLogoResponse } from '../../electron/teamLogoRoute'
import { locateTool, type ToolSettings } from '../../electron/toolLocator'
import { DesktopTools } from '../../electron/toolsService'
import { createOfficialToolTransport, ManagedYtdlp } from '../../electron/toolUpdater'
import { YtDlpRunner } from '../../electron/ytdlp'
import { createDesktopService, createResolverDeps } from '../../server/api'
import { resolveConfig } from '../../server/config'
import { createNetworkSocket } from '../../server/danmaku/networkSocket'
import { DanmakuRelay } from '../../server/danmaku/relay'
import { isReadOnlyDanmakuRoom } from '../../server/danmaku/types'
import { DouyinMessageSender } from '../../server/douyin/messageSender'
import { douyinBrowserUserAgent } from '../../server/douyin/httpContext'
import { type DouyinSigningSnapshot } from '../../server/douyin/signingMaterial'
import { DouyuActions } from '../../server/douyu/actions'
import { DouyuBackpackGateway } from '../../server/douyu/backpackGateway'
import { DouyuGatewayCoordinator } from '../../server/douyu/gatewayCoordinator'
import { DouyuMessageSender } from '../../server/douyu/messageSender'
import { DouyuRenewalService } from '../../server/douyu/renewalService'
import { type DouyuTaskStorage } from '../../server/douyu/types'
import { diagnosticDetails } from '../../server/errorDetails'
import { MediaRegistry } from '../../server/mediaProxy'
import { NetworkPolicy, installNetworkPolicy } from '../../server/networkPolicy'
import { resolveDouyinDanmakuRoom } from '../../server/platforms/douyinDanmaku'
import { createDouyuRoomResolver } from '../../server/platforms/douyuRoom'
import { resolveHuyaDanmakuRoom } from '../../server/platforms/huyaDanmaku'
import { readHuyaOnTvPanel } from '../../server/platforms/huyaOnTv'
import { parseDouyuRoom } from '../../server/platforms'
import { safeFetch } from '../../server/safeFetch'
import { missingClientResponse, serveStatic } from '../../server/static'
import { MobileLoginBridge } from './mobileLogin'
import { normalizeAppUrls } from './urlNormalize'
import { upgradeWebSocket, type WsConnection } from './wsServer'
import '../../electron/networkRuntime'

const currentDir = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(currentDir, '../..')

const MOBILE_CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self' ws: wss: blob:",
  "media-src 'self' blob: data:",
  "worker-src 'self' blob:",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  "object-src 'none'",
  "base-uri 'self'",
].join('; ')

function createLocalSigningProtection(userDataDir: string): DouyinSigningProtection {
  const keyDir = privateDirectory(userDataDir, join(userDataDir, 'cookies'))
  const keyFile = join(keyDir, '.mobile-signing-key')
  let key: Buffer
  if (existsSync(keyFile)) {
    const raw = readFileSync(keyFile)
    key = raw.length === 32 ? raw : createHash('sha256').update(raw).digest()
  } else {
    key = randomBytes(32)
    writeFileSync(keyFile, key, { mode: 0o600 })
  }
  return {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'mobile-aes-256-gcm',
    encryptString(value: string): Buffer {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      const tag = cipher.getAuthTag()
      return Buffer.concat([iv, tag, encrypted])
    },
    decryptString(payload: Buffer): string {
      if (payload.length < 28) throw new Error('Invalid encrypted payload')
      const iv = payload.subarray(0, 12)
      const tag = payload.subarray(12, 28)
      const encrypted = payload.subarray(28)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8')
    },
  }
}

function isValidPngBuffer(bytes: Buffer): boolean {
  return bytes.length >= 24
    && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    && bytes.subarray(12, 16).toString('ascii') === 'IHDR'
}

async function readJsonBody(req: IncomingMessage, maxBytes = 16 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) throw new Error('Request payload too large')
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

function toWebRequest(req: IncomingMessage, origin: string, signal: AbortSignal): Request {
  const url = new URL(req.url ?? '/', origin)
  const headers = new Headers()
  for (const [k, v] of Object.entries(req.headers)) {
    if (typeof v === 'string') headers.set(k, v)
    else if (Array.isArray(v)) headers.set(k, v.join(', '))
  }
  return new Request(url.toString(), { method: req.method ?? 'GET', headers, signal })
}

async function sendWebResponse(res: ServerResponse, webRes: Response, extraHeaders?: Record<string, string>): Promise<void> {
  res.statusCode = webRes.status
  webRes.headers.forEach((value, key) => {
    if (key.toLowerCase() === 'transfer-encoding') return
    res.setHeader(key, value)
  })
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v)
  }
  if (!webRes.body) {
    res.end()
    return
  }
  const nodeStream = Readable.fromWeb(webRes.body as unknown as import('node:stream/web').ReadableStream)
  nodeStream.on('error', () => { if (!res.destroyed) res.destroy() })
  res.on('close', () => { nodeStream.destroy() })
  nodeStream.pipe(res)
}

async function callNativeBridge(nativeUrl: string | undefined, endpoint: string, body: unknown, timeoutMs = 15_000): Promise<Response | null> {
  if (!nativeUrl) return null
  try {
    return await fetch(`${nativeUrl.replace(/\/+$/, '')}${endpoint}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    return null
  }
}

export interface MobileBackendOptions {
  host?: string
  port?: number
  userDataDir?: string
  clientDir?: string
  bundledLogoDir?: string
  nativeBridgeUrl?: string
  networkRuntimePath?: string
}

export async function startMobileBackend(options: MobileBackendOptions = {}) {
  const host = options.host ?? process.env.FY1SYNC_MOBILE_HOST ?? '127.0.0.1'
  const port = options.port ?? Number(process.env.FY1SYNC_MOBILE_PORT ?? 19480)
  const rawUserDataDir = resolve(options.userDataDir ?? process.env.FY1SYNC_DATA_DIR ?? join(repoRoot, '.runtime-cache', 'mobile-data'))
  mkdirSync(rawUserDataDir, { recursive: true })
  const userDataDir = safeRealpath(rawUserDataDir)
  const rawClientDir = resolve(options.clientDir ?? process.env.FY1SYNC_CLIENT_DIR ?? join(repoRoot, 'dist', 'client'))
  const clientDir = existsSync(rawClientDir) ? safeRealpath(rawClientDir) : rawClientDir
  const bundledLogoDir = options.bundledLogoDir ?? (existsSync(join(repoRoot, '.packaging', 'team-logos')) ? join(repoRoot, '.packaging', 'team-logos') : undefined)
  const nativeBridgeUrl = options.nativeBridgeUrl ?? process.env.FY1SYNC_NATIVE_BRIDGE_URL
  const networkRuntimePath = options.networkRuntimePath ?? (
    existsSync(join(currentDir, 'network-runtime.cjs'))
      ? join(currentDir, 'network-runtime.cjs')
      : join(repoRoot, 'dist', 'electron', 'network-runtime.cjs')
  )
  const config = resolveConfig(process.env, repoRoot)
  const proxy = { ...config.proxy, allowNonStandardPorts: false }
  const preferences = new NetworkPreferences(userDataDir)
  const network = new NetworkPolicy(
    async () => {
      const proxyEnv = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY
      return proxyEnv ? `PROXY ${proxyEnv.replace(/^https?:\/\//i, '')}` : 'DIRECT'
    },
    preferences.domesticRouting,
    Date.now,
    15_000,
    undefined,
    preferences.mediaOptions,
  )
  preferences.attach(network)
  installNetworkPolicy(network)

  const decoderPreferences = new DecoderPreferences(userDataDir, false)
  const media = new MediaRegistry({ config: proxy, publicOrigin: '' })
  const gateway = new MediaGateway(proxy)

  const danmakuStore = new PrivateJsonStore<DanmakuFeaturesStorage>(userDataDir, 'douyu/danmaku-features.json')
  const danmakuFeatures = new DanmakuFeatures({ load: () => danmakuStore.load(), save: value => danmakuStore.save(value) })
  const activityStore = new PrivateJsonStore<ActivityPreferences>(userDataDir, 'douyu/activity-preferences.json')
  const activityPreferences = new ActivityPreferencesStore(activityStore)

  const loginBridge = new MobileLoginBridge({
    onOpenNativeLogin: async payload => {
      const res = await callNativeBridge(nativeBridgeUrl, '/login/open', payload)
      return Boolean(res?.ok)
    },
    onCancelNativeLogin: async id => {
      await callNativeBridge(nativeBridgeUrl, '/login/cancel', { id })
    },
  })

  const douyinSigning = new DouyinSigningStore(userDataDir, { protection: createLocalSigningProtection(userDataDir) })
  const createLogin = (directory: string) => new LoginManager(directory, {
    ...(resolve(directory) === resolve(userDataDir) ? { douyinSigning } : {}),
    embeddedDriver: loginBridge,
    identify: async (platform, cookies, signal) => {
      const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
      if (!cookieHeader) return null
      if (platform === 'bilibili') {
        const res = await safeFetch('https://api.live.bilibili.com/xlive/web-ucenter/user/get_user_info', {
          ...proxy, hosts: ['api.live.bilibili.com'], maxRedirects: 0,
        }, { headers: { cookie: cookieHeader }, signal, network: network.context('bilibili') })
        const json = await res.response.json().catch(() => null) as { data?: { uname?: string; uid?: number } } | null
        return json?.data?.uname ? { username: json.data.uname, ...(json.data.uid ? { uid: String(json.data.uid) } : {}) } : null
      }
      return null
    },
  })

  const logins = createLogin(userDataDir)
  const userAgent = douyinBrowserUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36')
  const douyinMessages = new DouyinMessageSender({
    proxy,
    cookieHeader: url => logins.cookieHeader('douyin', url),
    userAgent,
    isLoginBusy: () => logins.loginInProgress('douyin'),
    signingMaterial: (header, signal, accountUid) => logins.douyinSigningMaterial(header, signal, accountUid),
    network: () => network.context('douyin'),
  })

  const toolSettings: ToolSettings = await readFile(join(userDataDir, 'tools.json'), 'utf8')
    .then(text => JSON.parse(text) as ToolSettings)
    .catch(() => ({}))
  const toolUpdateTransport = createOfficialToolTransport({ network: () => network.context() })
  const managedYtdlp = new ManagedYtdlp(userDataDir, {
    baselineVersion: toolsLock.ytdlpVersion,
    transport: (url, init) => toolUpdateTransport(url, init),
  })
  const toolContext = {
    managedYtdlp: () => managedYtdlp.activePath(),
    providerCacheHome: privateDirectory(userDataDir, join(userDataDir, 'provider-cache')),
  }
  const tools = new DesktopTools(toolSettings, toolContext, managedYtdlp, process.env, false)
  const diagnostics = new AcquisitionDiagnostics({
    app: {
      version: appPackage.version,
      electron: 'android-webview',
      node: process.versions.node,
      platform: process.platform === 'linux' ? 'linux' : 'unknown',
      arch: process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : 'unknown',
      packaged: true,
    },
    tools,
    loginStatus: () => playbackLogins.loginStatus(),
  })

  const ytdlp = new YtDlpRunner({
    electronPath: process.execPath,
    networkRuntimePath,
    cookies: logins,
    settings: toolSettings,
    toolContext,
  })

  const douyuAccounts = new DouyuAccountManager(userDataDir, { defaultLogin: logins, createLogin })
  const taskStore = new PrivateJsonStore<DouyuTaskStorage>(userDataDir, 'douyu/tasks.json')
  const douyuGatewayCoordinator = new DouyuGatewayCoordinator()
  const douyuMessageSender = new DouyuMessageSender({
    proxy,
    networkRuntimePath,
    gatewayCoordinator: douyuGatewayCoordinator,
    cookieHeader: (id, url) => douyuAccounts.cookieHeader(id, url),
    deliveryTracker: danmakuFeatures.deliveries,
  })
  const douyuActions = new DouyuActions({
    proxy,
    cookieHeader: (id, url) => douyuAccounts.cookieHeader(id, url),
    readFanEligibility: async (id, room, signal) => {
      const state = await douyuMessageSender.inspect(id, room, signal, 'fan')
      return { accountId: id, uid: state.uid, room, checkedAt: state.checkedAt, source: state.source, eligible: state.fanEligible }
    },
  })
  const douyuTasks = new DouyuTaskManager({
    load: () => taskStore.load(),
    save: value => taskStore.save(value),
    run: (task, signal) => douyuActions.run(task, signal, {
      fishing: activityPreferences.get().fishing,
      treasure: activityPreferences.get().treasure,
    }),
    sendMessage: (input, signal) => douyuMessageSender.send(input, signal),
  })
  douyuTasks.setActiveAccount(douyuAccounts.activeAccountId)
  const roomResolver = createDouyuRoomResolver(proxy, (input, init) => globalThis.fetch(input, init))
  const douyuRenewal = new DouyuRenewalService({
    tasks: douyuTasks,
    resolveRoom: roomResolver.resolve,
    accountReady: id => douyuAccounts.activeAccountId === id && !douyuAccounts.isBusy(id),
    gateway: new DouyuBackpackGateway({ proxy, cookieHeader: (id, url) => douyuAccounts.cookieHeader(id, url) }),
  })

  let platformRooms: ReturnType<typeof registerPlatformRoomFeatures> | undefined
  let bilibiliLoginGeneration = 0
  const refreshBilibili = () => {
    bilibiliLoginGeneration++
    platformRooms?.invalidateBilibili()
  }

  const buffer = new BufferManager({
    userDataDir,
    ffmpegPath: () => locateTool('ffmpeg', toolSettings, process.env, toolContext),
  })

  const playbackLogins = {
    async login(platform: LoginPlatform) {
      if (platform === 'douyu') return douyuAccounts.loginActive()
      if (platform === 'douyin') {
        douyinMessages.invalidate()
        try { return await logins.login(platform) }
        finally { douyinMessages.invalidate(); relay.refreshPlatform('douyin') }
      }
      if (platform === 'bilibili') {
        refreshBilibili()
        try { return await logins.login(platform) } finally { refreshBilibili() }
      }
      return logins.login(platform)
    },
    async logout(platform: LoginPlatform) {
      if (platform === 'douyu') return douyuAccounts.logoutActive()
      if (platform === 'douyin') {
        douyinMessages.invalidate()
        try { await logins.logout(platform) } finally { douyinMessages.invalidate(); relay.refreshPlatform('douyin') }
        return
      }
      if (platform === 'bilibili') {
        refreshBilibili()
        try { return await logins.logout(platform) } finally { refreshBilibili() }
      }
      return logins.logout(platform)
    },
    async loginStatus() {
      const status = await logins.loginStatus()
      return { ...status, douyu: await douyuAccounts.activeLoginStatus() }
    },
    cookieHeader: (platform: EmbeddedLoginPlatform, url?: string) => platform === 'douyu'
      ? douyuAccounts.activeCookieHeader(url)
      : logins.cookieHeader(platform, url),
    twitchAuthorization: (url?: string) => logins.twitchAuthorization(url),
  }

  const acquisition = new Acquisition({
    buffer,
    logins: playbackLogins,
    diagnostics,
    runYtDlp: async (url, adaptive, context, diagnostic) => {
      if (nativeBridgeUrl) {
        const res = await callNativeBridge(nativeBridgeUrl, '/youtube/resolve', { url, adaptive }, 35_000)
        if (!res) throw new Error('YouTube native resolver unavailable')
        const payload = await res.json().catch(() => null) as Record<string, unknown> | null
        if (res.ok && payload && Array.isArray(payload.formats)) {
          return payload
        }
        const msg = typeof payload?.message === 'string' && payload.message ? payload.message : `YouTube extractor error (${res.status})`
        throw new Error(msg)
      }
      return ytdlp.resolve(url, adaptive, context, diagnostic)
    },
    network: platform => network.mediaContext(platform),
    mediaInput: (url, headers, context, access) => gateway.register(url, headers, context, access),
    proxy,
    ensureTools: async platform => {
      await locateTool('ffmpeg', toolSettings, process.env, toolContext)
      if (!process.env.FY1SYNC_MOBILE_HOST && !process.env.FY1SYNC_NATIVE_BRIDGE_URL) {
        await locateTool('ffprobe', toolSettings, process.env, toolContext)
      }
      if (platform === 'youtube' && !nativeBridgeUrl) {
        await locateTool('yt-dlp', toolSettings, process.env, toolContext)
      }
    },
  })

  const resolveHuyaRoom = (room: string) => resolveHuyaDanmakuRoom(room, createResolverDeps(proxy, media.register).fetchText)
  const bilibiliCookieHeader = (url: string) => logins.loginInProgress('bilibili') ? Promise.resolve('') : playbackLogins.cookieHeader('bilibili', url)
  const relay = new DanmakuRelay({
    huya: {
      resolveRoom: resolveHuyaRoom,
      onTv: { onSnapshot() {}, readPanel: (room, signal) => readHuyaOnTvPanel(room, signal, network.context('huya')) },
    },
    bilibili: {
      cookieHeader: bilibiliCookieHeader,
      createSocket: url => createNetworkSocket(url, 'bilibili', { network: network.context('bilibili') }),
    },
    douyin: {
      resolveRoom: async webRoom => {
        const context = network.context('douyin')
        const deps = createResolverDeps(proxy, media.register, undefined, context)
        return resolveDouyinDanmakuRoom(webRoom, { ...deps, cookieHeader: requestUrl => logins.cookieHeader('douyin', requestUrl) })
      },
      createSocket: (url, headers) => createNetworkSocket(url, 'douyin', { headers, network: network.context('douyin') }),
    },
  })

  const captureOutputDir = join(userDataDir, 'captures')
  mkdirSync(captureOutputDir, { recursive: true })
  const updateSource: AppUpdateSource = { kind: 'github', owner: 'Fy1ng', repository: 'Fy1Sync' }

  const backend = createBackendRuntime({
    userDataDir,
    bundledLogoDir,
    proxy,
    acquisition,
    relay,
    danmaku: danmakuFeatures,
    accounts: douyuAccounts,
    tasks: douyuTasks,
    sender: douyuMessageSender,
    renewal: douyuRenewal,
    resolveRoom: roomResolver.resolve,
    activityPreferences,
    maxExtraStreams: preferences.extraStreamLimit,
    updateSource,
    gatewayCoordinator: douyuGatewayCoordinator,
    networkRuntimePath,
    watchEnabled: true,
    ffmpegPath: () => locateTool('ffmpeg', toolSettings, process.env, toolContext),
    validatePng: isValidPngBuffer,
    chooseCaptureDestination: async kind => join(captureOutputDir, `Fy1Sync-${Date.now()}.${kind}`),
    openExternal: async url => {
      await callNativeBridge(nativeBridgeUrl, '/open-external', { url })
    },
    notifyLive: event => {
      void callNativeBridge(nativeBridgeUrl, '/notify', { title: '斗鱼开播提醒', body: `关注的直播间 ${event.room} 已开播` })
    },
    createPipWindow: () => {
      const closedListeners = new Set<() => void>()
      return {
        id: 2,
        load: async () => {},
        show: () => { void callNativeBridge(nativeBridgeUrl, '/pip/open', {}) },
        close: () => {
          void callNativeBridge(nativeBridgeUrl, '/pip/close', {})
          for (const listener of [...closedListeners]) listener()
        },
        resize: () => {},
        onClosed: listener => {
          closedListeners.add(listener)
          return () => { closedListeners.delete(listener) }
        },
      }
    },
  })

  const releaseAccountEvents = douyuAccounts.subscribe(event => {
    if (event.type === 'invalidated') {
      douyuTasks.pauseAccount(event.accountId, '账号登录状态已变化，请重新启动任务')
      douyuRenewal.invalidate(event.accountId)
    }
    douyuTasks.setActiveAccount(douyuAccounts.activeAccountId)
  })
  preferences.onChanged = () => backend.streams.refreshLimits()

  const trustedOnlineUpdateSource = parseOnlineUpdateSource(onlineUpdateSource)
  const frontendUpdates = new FrontendUpdates({
    userDataDir,
    bundledClientDir: clientDir,
    source: trustedOnlineUpdateSource,
    currentAppVersion: appPackage.version,
    bridgeVersion: frontendBuild.bridgeVersion,
    bundledRevision: frontendBuild.revision,
  })
  frontendUpdates.beginBoot()
  const onlineUpdates = new OnlineUpdateService({
    userDataDir,
    source: trustedOnlineUpdateSource,
    frontend: frontendUpdates,
    currentAppVersion: appPackage.version,
    bridgeVersion: frontendBuild.bridgeVersion,
    installSupported: false,
  })
  backend.api.register(createOnlineUpdateHandlers({
    service: onlineUpdates,
    isPrimary: () => true,
    apply: async () => false,
    rollback: async () => false,
    healthy: () => true,
  }))

  platformRooms = registerPlatformRoomFeatures({
    api: backend.api,
    relay,
    proxy,
    source: role => acquisition.describe(role),
    enabled: true,
    network: platform => network.context(platform),
    openExternal: async url => { await callNativeBridge(nativeBridgeUrl, '/open-external', { url }) },
    bilibiliCookieHeader,
    bilibiliAccount: async () => {
      const { bilibili } = await logins.loginStatus()
      return bilibili.loggedIn ? `bilibili-${bilibiliLoginGeneration}` : null
    },
  })

  const service = createDesktopService({
    dataDir: userDataDir,
    proxy,
    relay,
    resolveDouyuRoom: roomResolver.resolve,
    resolveHuyaRoom,
    registerMedia: (url, access, headers) => media.register(url, headers, undefined, access),
    acquisition,
    decoderPreferences,
    networkPreferences: preferences,
    tools,
    diagnostics,
    douyuAccounts,
    douyuTasks,
    douyuRenewal,
    features: backend.api,
    douyinMessages,
  })

  const wsClients = new Set<WsConnection>()
  const broadcastEvent = (channel: string, payload: unknown) => {
    const normalized = normalizeAppUrls(payload)
    for (const client of wsClients) {
      client.sendJson({ type: 'event', channel, payload: normalized })
    }
  }

  const releaseSubs = [
    service.subscribeBuffer?.(state => broadcastEvent('buffer', state)),
    service.subscribeDouyuAccounts?.(state => broadcastEvent('douyu-accounts', state)),
    service.subscribeDouyuTasks?.(state => broadcastEvent('douyu-tasks', state)),
    service.subscribeFeatures?.(event => broadcastEvent('features', event)),
    loginBridge.subscribe(state => broadcastEvent('embedded-login', state)),
  ]

  const resolveBilibiliRoom = async (room: string): Promise<string> => {
    const target = room.trim()
    if (!/^[1-9]\d{0,11}$/.test(target)) throw new Error('哔哩哔哩房间号无效')
    const url = `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${target}`
    const { response } = await safeFetch(url, { ...proxy, hosts: ['api.live.bilibili.com'], maxRedirects: 0 }, {
      headers: { Referer: 'https://live.bilibili.com/' },
      network: network.context('bilibili'),
    })
    const payload = await response.json() as { code?: number; data?: { room_id?: number } }
    const formal = payload?.code === 0 ? payload.data?.room_id : undefined
    return typeof formal === 'number' && Number.isSafeInteger(formal) && formal > 0 ? String(formal) : target
  }

  const activeRooms = new Set<string>()

  const server = createServer(async (req, res) => {
    const controller = new AbortController()
    res.on('close', () => controller.abort())
    const baseOrigin = `http://${host}:${port || 80}`
    const reqUrl = new URL(req.url ?? '/', baseOrigin)
    try {
      if (req.method === 'POST' && reqUrl.pathname === '/api/invoke') {
        const body = await readJsonBody(req) as { method?: unknown; args?: unknown }
        const method = body?.method
        const args = body?.args
        let result: unknown
        if (method === 'getWindowState' || method === 'windowControl') {
          result = { ok: false, code: 'not-supported', message: '移动端使用系统全屏窗口' }
        } else if (method === 'listBrowserImportProfiles') {
          result = { ok: true, value: { supported: false, profiles: [] } }
        } else if (method === 'previewBrowserLogins' || method === 'importBrowserLogins' || method === 'closeImportBrowser' || method === 'cancelBrowserImport') {
          result = { ok: false, code: 'not-supported', message: '移动端请使用应用内账号登录' }
        } else if (method === 'getEmbeddedLogin') {
          result = { ok: true, value: loginBridge.getState() }
        } else if (method === 'cancelEmbeddedLogin') {
          const id = (args as { id?: string } | undefined)?.id
          loginBridge.cancel(id)
          result = { ok: true, value: { ok: true } }
        } else if (method === 'setEmbeddedLoginViewport' || method === 'retryEmbeddedLogin' || method === 'backEmbeddedLogin') {
          result = { ok: true, value: { ok: true } }
        } else if (method === 'reconnectDanmaku') {
          const room = (args as { room?: unknown } | undefined)?.room
          if (typeof room !== 'string' || !/^(?:douyin:[1-9]\d{0,19}|huya:[A-Za-z0-9_-]{1,64}|(?:bilibili:)?[1-9]\d{0,11})$/.test(room)) {
            result = { ok: false, code: 'invalid-arguments', message: '重连房间参数无效' }
          } else {
            result = service.relay.reconnectRoom(room)
              ? { ok: true, value: { room } }
              : { ok: false, code: 'room-not-subscribed', message: '该弹幕房间已经关闭' }
          }
        } else if (method === 'activateDouyuRoom') {
          const room = (args as { room?: unknown } | undefined)?.room
          if (typeof room !== 'string' || !/^[1-9][0-9]{0,11}$/.test(room)) {
            result = { ok: false, code: 'invalid-arguments', message: '房间参数无效' }
          } else {
            service.setDouyuRoom?.(room)
            platformRooms?.select(room)
            result = { ok: true, value: { room } }
          }
        } else if (method === 'sendDouyinMessage') {
          const room = (args as { room?: unknown } | undefined)?.room
          if (typeof room !== 'string' || !/^douyin:[1-9]\d{0,19}$/.test(room)) {
            result = { ok: false, code: 'invalid-arguments', message: '抖音发送房间无效' }
          } else {
            const isCurrent = () => activeRooms.has(room) && service.relay.stateOf(room) === 'connected'
            result = isCurrent()
              ? await service.invoke(method, args, Object.freeze({ senderId: 1, isCurrent }))
              : { ok: false, code: 'room-not-subscribed', message: '请先在当前窗口连接目标抖音房间' }
          }
        } else {
          result = await service.invoke(method, args, Object.freeze({ senderId: 1 }))
        }
        const normalized = normalizeAppUrls(result)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify(normalized))
        return
      }

      if (req.method === 'POST' && reqUrl.pathname === '/api/mobile/native-login-result') {
        const body = await readJsonBody(req) as {
          id?: string
          ok?: boolean
          cookies?: BrowserCookie[]
          douyinSigning?: DouyinSigningSnapshot
          error?: string
        }
        if (!body.id) {
          res.statusCode = 400
          res.end(JSON.stringify({ ok: false }))
          return
        }
        const handled = body.ok && Array.isArray(body.cookies)
          ? await loginBridge.completeFromNative(body.id, body.cookies, body.douyinSigning)
          : loginBridge.failFromNative(body.id, body.error ?? '登录失败')
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: handled }))
        return
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/mobile/health') {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: true, version: appPackage.version, danmakuRooms: relay.roomCount, clientDir }))
        return
      }

      // Wrap app://app origin internally so existing security/route validators remain untouched.
      const appReq = new Request(`app://app${reqUrl.pathname}${reqUrl.search}`, {
        method: req.method ?? 'GET',
        headers: toWebRequest(req, baseOrigin, controller.signal).headers,
        signal: controller.signal,
      })

      let response: Response | null = null
      if (reqUrl.pathname.startsWith('/buffer/')) {
        response = await buffer.handle(appReq)
      } else if (reqUrl.pathname.startsWith('/media/')) {
        response = await media.handle(appReq)
      } else if (reqUrl.pathname.startsWith('/team-logo/')) {
        response = teamLogoResponse(appReq, userDataDir, bundledLogoDir)
      } else if (reqUrl.pathname.startsWith('/room-image/')) {
        response = backend.roomImages.response(appReq)
      } else if (reqUrl.pathname === '/bilibili-emote') {
        response = await bilibiliEmoteResponse(appReq)
      } else if (reqUrl.pathname === '/pip' || reqUrl.pathname === '/pip/') {
        response = await serveStatic(new Request(`${baseOrigin}/index.html`, { method: req.method ?? 'GET', signal: controller.signal }), { root: clientDir })
      } else {
        response = await serveStatic(toWebRequest(req, baseOrigin, controller.signal), { root: clientDir, spaFallback: 'index.html' })
      }

      if (!response) {
        response = reqUrl.pathname === '/' ? missingClientResponse(clientDir) : new Response(null, { status: 404 })
      }
      await sendWebResponse(res, response, {
        'Content-Security-Policy': MOBILE_CSP,
        'X-Content-Type-Options': 'nosniff',
      })
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, code: 'internal-error', message: '服务处理失败', detail: diagnosticDetails(error) }))
      }
    }
  })

  server.on('upgrade', (req, socket, head) => {
    const reqUrl = new URL(req.url ?? '/', `http://${host}`)
    if (reqUrl.pathname !== '/ws') {
      socket.destroy()
      return
    }
    const ws = upgradeWebSocket(req, socket, head)
    if (!ws) return
    wsClients.add(ws)
    const subs = new Map<string, { room: string | null; release: () => void }>()

    const syncRoom = () => {
      activeRooms.clear()
      let latest: string | null = null
      for (const entry of subs.values()) {
        if (entry.room !== null) {
          latest = entry.room
          activeRooms.add(entry.room)
        }
      }
      platformRooms?.select(latest)
      if (isReadOnlyDanmakuRoom(latest)) latest = null
      service.setDouyuRoom?.(latest)
    }

    ws.onMessage(async raw => {
      let msg: { type?: string; subscriptionId?: string; room?: string }
      try { msg = JSON.parse(raw) as typeof msg } catch { return }
      if (msg.type === 'ping') {
        ws.sendJson({ type: 'pong' })
        return
      }
      if (msg.type === 'subscribeDanmaku' && typeof msg.subscriptionId === 'string' && typeof msg.room === 'string') {
        const subId = msg.subscriptionId
        const input = msg.room.trim()
        const douyin = input.startsWith('douyin:') ? input.slice(7) : null
        const bilibili = input.startsWith('bilibili:') ? input.slice(9) : null
        const huya = input.startsWith('huya:') ? input.slice(5) : null
        const parsed = douyin ? (/^[1-9]\d{0,19}$/.test(douyin) ? `douyin:${douyin}` : null)
          : bilibili ? (/^[1-9]\d{0,11}$/.test(bilibili) ? `bilibili:${bilibili}` : null)
            : huya ? (/^[A-Za-z0-9_-]{1,64}$/.test(huya) ? `huya:${huya}` : null)
              : parseDouyuRoom(input)
        if (!parsed) {
          ws.sendJson({ type: 'subscribe-ack', subscriptionId: subId, ok: false, code: 'bad-room', message: '房间号无效' })
          return
        }
        const entry = { room: null as string | null, release: () => {} }
        subs.set(subId, entry)
        try {
          let canonical: string
          if (douyin) canonical = `douyin:${douyin}`
          else if (bilibili) canonical = `bilibili:${await resolveBilibiliRoom(bilibili)}`
          else if (huya) canonical = `huya:${(await service.resolveHuyaRoom(huya)).room}`
          else {
            const res = await service.resolveDouyuRoom(input)
            if (!res.ok) throw new Error(res.failure.message)
            canonical = res.identity.room
          }
          if (subs.get(subId) !== entry) return
          entry.room = canonical
          ws.sendJson({ type: 'danmaku', subscriptionId: subId, event: 'state', data: { room: canonical, state: 'connecting' } })
          const release = relay.subscribe(canonical, {
            write: (event, data) => {
              if (subs.get(subId) === entry) ws.sendJson({ type: 'danmaku', subscriptionId: subId, event, data: normalizeAppUrls(data) })
            },
            close: () => {
              if (subs.get(subId) === entry) ws.sendJson({ type: 'danmaku', subscriptionId: subId, event: 'state', data: { room: canonical, state: 'closed' } })
            },
          })
          if (!release) {
            subs.delete(subId)
            ws.sendJson({ type: 'subscribe-ack', subscriptionId: subId, ok: false, code: 'room-limit', message: '订阅房间数量超限' })
            return
          }
          entry.release = release
          syncRoom()
          ws.sendJson({ type: 'subscribe-ack', subscriptionId: subId, ok: true, room: canonical })
        } catch (error) {
          subs.delete(subId)
          ws.sendJson({ type: 'subscribe-ack', subscriptionId: subId, ok: false, message: error instanceof Error ? error.message : '弹幕连接失败' })
        }
      } else if (msg.type === 'unsubscribeDanmaku' && typeof msg.subscriptionId === 'string') {
        const entry = subs.get(msg.subscriptionId)
        subs.delete(msg.subscriptionId)
        entry?.release()
        if (entry?.room) relay.closeIdleRoom(entry.room)
        syncRoom()
      }
    })

    ws.onClose(() => {
      wsClients.delete(ws)
      for (const entry of subs.values()) {
        entry.release()
        if (entry.room) relay.closeIdleRoom(entry.room)
      }
      subs.clear()
      syncRoom()
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(port, host, () => resolveListen())
  })

  const address = server.address()
  const actualPort = typeof address === 'object' && address ? address.port : port
  const listenUrl = `http://${host}:${actualPort}`

  const dispose = async () => {
    for (const off of releaseSubs) off?.()
    releaseAccountEvents()
    for (const ws of wsClients) ws.close(1001)
    wsClients.clear()
    await backend.dispose()
    relay.closeAll()
    await Promise.allSettled([
      acquisition.dispose(),
      buffer.dispose(),
      gateway.dispose(),
      media.dispose(),
      douyuMessageSender.dispose(),
      douyuTasks.dispose(),
      douyuAccounts.dispose(),
      logins.dispose(),
      douyinMessages.dispose(),
    ])
    service.dispose()
    await new Promise<void>(resolveClose => server.close(() => resolveClose()))
  }

  return { server, url: listenUrl, port: actualPort, host, userDataDir, clientDir, dispose }
}

function safeRealpath(target: string): string {
  try { return realpathSync(target) } catch { return resolve(target) }
}

const isCliEntrypoint = process.env.FY1SYNC_AUTOSTART === '1' || (
  typeof process.argv[1] === 'string'
  && process.argv[1].length > 0
  && safeRealpath(resolve(process.argv[1])) === safeRealpath(fileURLToPath(import.meta.url))
)

if (isCliEntrypoint) {
  void (async () => {
    const instance = await startMobileBackend()
    console.log(`[Fy1Sync Mobile Backend] listening at ${instance.url}`)
    console.log(`[Fy1Sync Mobile Backend] clientDir=${instance.clientDir}`)
    console.log(`[Fy1Sync Mobile Backend] dataDir=${instance.userDataDir}`)
    const shutdown = async () => {
      await instance.dispose()
      process.exit(0)
    }
    process.once('SIGINT', () => { void shutdown() })
    process.once('SIGTERM', () => { void shutdown() })
  })().catch(error => {
    console.error('[Fy1Sync Mobile Backend] fatal startup error:', error)
    process.exit(1)
  })
}
