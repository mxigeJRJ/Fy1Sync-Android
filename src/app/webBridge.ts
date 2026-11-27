/**
 * Non-Electron StreamSyncerBridge implementation over same-origin HTTP + WebSocket,
 * with optional delegation to Android's native JavaScript interface (`window.Fy1SyncAndroid`).
 */

import type { DanmakuEvent, DesktopMethod, DesktopMethods, StreamSyncerBridge, WindowState } from '../../electron/contracts'
import type { BufferState } from '../../electron/bufferManager'
import type { EmbeddedLoginState } from '../../electron/embeddedLoginContracts'
import type { FeatureEvent } from '../../electron/featureContracts'
import type { DouyuAccountsSnapshot, DouyuTasksSnapshot } from '../../server/douyu/types'
import type { ApiResult } from './apiClient'

export interface AndroidNativeBridge {
  enterSystemPip?: (playing: boolean) => boolean
  setScreenOrientation?: (mode: 'landscape' | 'portrait' | 'auto') => void
  setBrightness?: (level: number) => void
  getBrightness?: () => number
  showToast?: (message: string) => void
  isPipSupported?: () => boolean
}

declare global {
  interface Window {
    Fy1SyncAndroid?: AndroidNativeBridge
  }
}

type ChannelName = 'buffer' | 'window-state' | 'douyu-accounts' | 'douyu-tasks' | 'features' | 'embedded-login'

interface DanmakuSubscription {
  id: string
  room: string
  active: boolean
  listener: (event: DanmakuEvent) => void
}

type WsIncoming =
  | { type: 'danmaku'; subscriptionId: string; event: string; data: unknown }
  | { type: 'subscribe-ack'; subscriptionId: string; ok: boolean; code?: string; message?: string; room?: string }
  | { type: 'event'; channel: ChannelName; payload: unknown }
  | { type: 'pong' }

function detectPlatform(): StreamSyncerBridge['platform'] {
  if (typeof window === 'undefined') return 'unknown'
  if (window.Fy1SyncAndroid || /Android/i.test(navigator.userAgent)) return 'android'
  return 'web'
}

export function createWebBridge(baseOrigin = ''): StreamSyncerBridge {
  let nextSubscription = 0
  let socket: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let reconnectAttempt = 0
  const danmakuSubs = new Map<string, DanmakuSubscription>()
  const channelListeners: Record<ChannelName, Set<(payload: unknown) => void>> = {
    buffer: new Set(),
    'window-state': new Set(),
    'douyu-accounts': new Set(),
    'douyu-tasks': new Set(),
    features: new Set(),
    'embedded-login': new Set(),
  }

  const wsUrl = (): string => {
    if (baseOrigin) {
      const parsed = new URL(baseOrigin)
      parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
      parsed.pathname = '/ws'
      parsed.search = ''
      return parsed.toString()
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    return `${proto}//${window.location.host}/ws`
  }

  const sendWs = (payload: unknown): void => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload))
    }
  }

  const ensureSocket = (): void => {
    if (typeof WebSocket === 'undefined') return
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) return
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    try {
      const ws = new WebSocket(wsUrl())
      socket = ws
      ws.addEventListener('open', () => {
        if (socket !== ws) return
        reconnectAttempt = 0
        for (const sub of danmakuSubs.values()) {
          if (sub.active) sendWs({ type: 'subscribeDanmaku', subscriptionId: sub.id, room: sub.room })
        }
        if (pingTimer !== null) clearInterval(pingTimer)
        pingTimer = setInterval(() => sendWs({ type: 'ping' }), 20_000)
      })
      ws.addEventListener('message', (event) => {
        if (socket !== ws || typeof event.data !== 'string') return
        let msg: WsIncoming
        try { msg = JSON.parse(event.data) as WsIncoming } catch { return }
        if (msg.type === 'danmaku') {
          const sub = danmakuSubs.get(msg.subscriptionId)
          if (sub?.active) sub.listener({ event: msg.event, data: msg.data })
        } else if (msg.type === 'subscribe-ack') {
          const sub = danmakuSubs.get(msg.subscriptionId)
          if (sub?.active && !msg.ok) {
            sub.listener({ event: 'state', data: { room: sub.room, state: 'closed', detail: msg.message ?? '弹幕订阅失败' } })
          }
        } else if (msg.type === 'event') {
          const listeners = channelListeners[msg.channel]
          if (!listeners) return
          for (const listener of [...listeners]) {
            try { listener(msg.payload) } catch { /* isolate UI listeners */ }
          }
        }
      })
      const scheduleReconnect = () => {
        if (socket !== ws) return
        socket = null
        if (pingTimer !== null) {
          clearInterval(pingTimer)
          pingTimer = null
        }
        const delay = Math.min(5000, 400 * Math.pow(1.6, Math.min(reconnectAttempt++, 6)))
        reconnectTimer = setTimeout(ensureSocket, delay)
      }
      ws.addEventListener('close', scheduleReconnect)
      ws.addEventListener('error', () => {
        try { ws.close() } catch { /* ignore */ }
      })
    } catch {
      const delay = Math.min(5000, 500 * Math.pow(1.6, Math.min(reconnectAttempt++, 6)))
      reconnectTimer = setTimeout(ensureSocket, delay)
    }
  }

  const subscribeChannel = <T>(channel: ChannelName, listener: (payload: T) => void): (() => void) => {
    ensureSocket()
    const fn = listener as (payload: unknown) => void
    channelListeners[channel].add(fn)
    return () => { channelListeners[channel].delete(fn) }
  }

  return {
    platform: detectPlatform(),
    async invoke<K extends DesktopMethod>(method: K, args: DesktopMethods[K]['args']): Promise<ApiResult<DesktopMethods[K]['result']>> {
      const response = await fetch(`${baseOrigin}/api/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, args }),
      })
      if (!response.ok) {
        return { ok: false, code: 'http-error', message: `服务响应异常 (${response.status})` }
      }
      return await response.json() as ApiResult<DesktopMethods[K]['result']>
    },
    subscribeDanmaku(room, listener) {
      ensureSocket()
      const subscriptionId = String(++nextSubscription)
      const entry: DanmakuSubscription = { id: subscriptionId, room, active: true, listener }
      danmakuSubs.set(subscriptionId, entry)
      sendWs({ type: 'subscribeDanmaku', subscriptionId, room })
      return () => {
        if (!entry.active) return
        entry.active = false
        danmakuSubs.delete(subscriptionId)
        sendWs({ type: 'unsubscribeDanmaku', subscriptionId })
      }
    },
    subscribeBuffer: (listener) => subscribeChannel<BufferState>('buffer', listener),
    subscribeWindowState: (listener) => subscribeChannel<WindowState>('window-state', listener),
    subscribeDouyuAccounts: (listener) => subscribeChannel<DouyuAccountsSnapshot>('douyu-accounts', listener),
    subscribeDouyuTasks: (listener) => subscribeChannel<DouyuTasksSnapshot>('douyu-tasks', listener),
    subscribeFeatures: (listener) => subscribeChannel<FeatureEvent>('features', listener),
    subscribeEmbeddedLogin: (listener) => subscribeChannel<EmbeddedLoginState | null>('embedded-login', listener),
  }
}

export function installWebBridgeIfNeeded(): void {
  if (typeof window === 'undefined' || window.streamSyncer) return
  const isVitest = typeof import.meta !== 'undefined' && Boolean((import.meta as { env?: Record<string, unknown> }).env?.VITEST)
  if (isVitest || window.location.protocol === 'app:') return
  window.streamSyncer = createWebBridge()
}
