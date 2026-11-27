/**
 * Mobile / Android embedded login broker without Electron BrowserWindow or node:sqlite.
 * Delegates interactive login to Android native WebView activity when available, or exposes
 * state and callback hooks for manual/simulator login completion.
 */

import { randomUUID } from 'node:crypto'
import type { BrowserCookie } from '../../electron/cookies'
import type {
  EmbeddedLoginDriver,
  EmbeddedLoginPlatform,
  EmbeddedLoginRequest,
  EmbeddedLoginState,
} from '../../electron/embeddedLoginContracts'
import type { DouyinSigningSnapshot } from '../../server/douyin/signingMaterial'

interface PendingAttempt {
  state: EmbeddedLoginState
  resolve: (cookies: BrowserCookie[]) => void
  reject: (reason?: unknown) => void
  captureDouyinSigning?: (snapshot: DouyinSigningSnapshot) => Promise<void>
  cleanup: () => void
}

export interface MobileLoginBridgeOptions {
  onOpenNativeLogin?: (payload: { id: string; platform: EmbeddedLoginPlatform; purpose: 'login' | 'website'; destination?: string; accountLabel?: string }) => Promise<boolean>
  onCancelNativeLogin?: (id: string) => Promise<void>
}

export class MobileLoginBridge implements EmbeddedLoginDriver {
  private current: PendingAttempt | null = null
  private readonly listeners = new Set<(state: EmbeddedLoginState | null) => void>()

  constructor(private readonly options: MobileLoginBridgeOptions = {}) {}

  getState(): EmbeddedLoginState | null {
    return this.current ? { ...this.current.state } : null
  }

  subscribe(listener: (state: EmbeddedLoginState | null) => void): () => void {
    this.listeners.add(listener)
    listener(this.getState())
    return () => { this.listeners.delete(listener) }
  }

  private emit(): void {
    const snapshot = this.getState()
    for (const listener of [...this.listeners]) {
      try { listener(snapshot) } catch { /* ignore */ }
    }
  }

  login(request: EmbeddedLoginRequest): Promise<BrowserCookie[]> {
    if (request.signal.aborted) return Promise.reject(new Error('登录已取消'))
    if (this.current) {
      this.current.reject(new Error('已有登录正在进行'))
      this.current.cleanup()
      this.current = null
    }
    const id = randomUUID()
    const state: EmbeddedLoginState = {
      id,
      platform: request.platform,
      purpose: request.destination ? 'website' : 'login',
      phase: 'loading',
      ...(request.accountLabel ? { accountLabel: request.accountLabel } : {}),
      presentation: 'official',
      message: '正在打开移动端平台登录页，请在弹出的登录窗口完成验证',
    }
    return new Promise<BrowserCookie[]>((resolve, reject) => {
      const onAbort = () => {
        if (this.current?.state.id !== id) return
        void this.options.onCancelNativeLogin?.(id).catch(() => {})
        this.current = null
        this.emit()
        reject(new Error('登录已取消'))
      }
      request.signal.addEventListener('abort', onAbort, { once: true })
      this.current = {
        state,
        resolve,
        reject,
        captureDouyinSigning: request.captureDouyinSigning,
        cleanup: () => request.signal.removeEventListener('abort', onAbort),
      }
      this.emit()
      void (async () => {
        const opened = await this.options.onOpenNativeLogin?.({
          id,
          platform: request.platform,
          purpose: state.purpose,
          ...(request.destination ? { destination: request.destination } : {}),
          ...(request.accountLabel ? { accountLabel: request.accountLabel } : {}),
        }).catch(() => false)
        if (this.current?.state.id !== id) return
        if (opened) {
          this.current.state = { ...this.current.state, phase: 'ready', message: '请在原生登录页面完成账号登录' }
        } else {
          this.current.state = {
            ...this.current.state,
            phase: 'challenge',
            presentation: 'verification',
            message: '当前为网页仿真调试模式，请在 Android 真机容器中使用原生登录窗口，或通过调试接口注入 Cookie',
          }
        }
        this.emit()
      })()
    })
  }

  async completeFromNative(id: string, cookies: BrowserCookie[], douyinSigning?: DouyinSigningSnapshot): Promise<boolean> {
    if (!this.current || this.current.state.id !== id) return false
    const attempt = this.current
    if (douyinSigning && attempt.captureDouyinSigning) {
      await attempt.captureDouyinSigning(douyinSigning)
    }
    attempt.cleanup()
    this.current = null
    this.emit()
    attempt.resolve(cookies)
    return true
  }

  cancel(id?: string): boolean {
    if (!this.current || (id && this.current.state.id !== id)) return false
    const attempt = this.current
    void this.options.onCancelNativeLogin?.(attempt.state.id).catch(() => {})
    attempt.cleanup()
    this.current = null
    this.emit()
    attempt.reject(new Error('登录已取消'))
    return true
  }

  failFromNative(id: string, message: string): boolean {
    if (!this.current || this.current.state.id !== id) return false
    const attempt = this.current
    attempt.cleanup()
    this.current = null
    this.emit()
    attempt.reject(new Error(message || '平台登录失败'))
    return true
  }
}
