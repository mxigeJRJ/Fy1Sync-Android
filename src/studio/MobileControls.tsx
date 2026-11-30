/**
 * Mobile & tablet touch-first UI extensions:
 * - `TouchStageGestures`: double-tap play/pause, tap toggle chrome, left swipe brightness,
 *   right swipe active audio volume, plus anti-accidental-touch lock screen in landscape.
 * - `MobileBottomWorkspace`: phone/tablet portrait bottom tab panel (Danmaku / Controls /
 *   Schedule / Sources & Settings) so controls remain single-thumb reachable.
 */

import { useEffect, useRef, useState } from 'react'
import { useSession, useSessionSnapshot } from '../app/SessionContext'
import { SOURCE_ROLES } from '../core/types'
import { Icon } from './kit'
import { QualityMenu } from './QualityMenu'
import { ROLE_LABEL, sourceTitle } from './sources'
import { PlayButton, Timeline, Volumes, DanmakuSwitch } from './transport'
import { PipButton } from './PipButton'
import { CaptureControls } from './capture/Capture'
import { CameraButton } from './CameraButton'
import type { CameraControls } from '../app/useCamera'
import type { CameraUpscaleState } from '../ui/useCameraUpscale'

export type MobileTab = 'chat' | 'controls' | 'schedule' | 'rooms'

export function TouchStageGestures({
  locked,
  showLock = true,
  onToggleLock,
  onToggleChrome,
  brightness,
  onBrightnessChange,
  children,
}: {
  locked: boolean
  showLock?: boolean
  onToggleLock: () => void
  onToggleChrome: () => void
  brightness: number
  onBrightnessChange: (next: number) => void
  children?: React.ReactNode
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const [hud, setHud] = useState<{ kind: 'brightness' | 'volume' | 'playback'; value?: number; text?: string } | null>(null)
  const hudTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const tapTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastTap = useRef(0)

  const swipe = useRef<{
    pointerId: number
    startX: number
    startY: number
    side: 'left' | 'right'
    originValue: number
    active: boolean
    moved: boolean
  } | null>(null)

  useEffect(() => () => {
    if (hudTimer.current !== null) clearTimeout(hudTimer.current)
    if (tapTimer.current !== null) clearTimeout(tapTimer.current)
  }, [])

  const showHud = (next: { kind: 'brightness' | 'volume' | 'playback'; value?: number; text?: string }) => {
    setHud(next)
    if (hudTimer.current !== null) clearTimeout(hudTimer.current)
    hudTimer.current = setTimeout(() => setHud(null), 900)
  }

  const activeAudioRole = () => {
    const commentary = session.snapshot.media.commentary
    if (commentary.status !== 'empty' && !commentary.muted) return 'commentary' as const
    return session.snapshot.mainRole
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch' && event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('.pip, .camera-pip, .topbar, .dock, .drawer, .pop, button, input, dialog')) return
    if (locked) return
    const rect = event.currentTarget.getBoundingClientRect()
    const side = event.clientX - rect.left < rect.width / 2 ? 'left' : 'right'
    const role = activeAudioRole()
    const originVol = session.snapshot.media[role].muted ? 0 : session.snapshot.media[role].volume
    swipe.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      side,
      originValue: side === 'left' ? brightness : originVol,
      active: false,
      moved: false,
    }
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const state = swipe.current
    if (!state || state.pointerId !== event.pointerId || locked) return
    const dx = event.clientX - state.startX
    const dy = event.clientY - state.startY
    if (!state.active) {
      if (Math.hypot(dx, dy) < 16) return
      if (Math.abs(dx) > Math.abs(dy)) {
        // Horizontal drag should not hijack PIP or scroll gestures.
        swipe.current = null
        return
      }
      state.active = true
      state.moved = true
    }
    const rect = event.currentTarget.getBoundingClientRect()
    const delta = -dy / Math.max(160, rect.height * 0.65)
    if (state.side === 'left') {
      const next = Math.max(0.25, Math.min(1, state.originValue + delta))
      onBrightnessChange(next)
      try { window.Fy1SyncAndroid?.setBrightness?.(next) } catch { /* ignore */ }
      showHud({ kind: 'brightness', value: Math.round(next * 100) })
    } else {
      const next = Math.max(0, Math.min(1, state.originValue + delta))
      const role = activeAudioRole()
      if (next <= 0.01) session.setMuted(role, true)
      else session.setVolume(role, Math.round(next * 100) / 100)
      showHud({ kind: 'volume', value: Math.round(next * 100) })
    }
  }

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType !== 'touch' && event.button !== 0) return
    const target = event.target as HTMLElement | null
    if (target?.closest('.pip, .camera-pip, .topbar, .dock, .drawer, .pop, button, input, dialog')) return
    const state = swipe.current
    swipe.current = null
    if (locked) {
      onToggleChrome()
      return
    }
    if (state?.moved) return
    const now = Date.now()
    if (now - lastTap.current < 230) {
      lastTap.current = 0
      if (tapTimer.current !== null) {
        clearTimeout(tapTimer.current)
        tapTimer.current = null
      }
      if (snapshot.media[snapshot.mainRole].status !== 'empty') {
        const willPlay = !snapshot.playing
        void session.togglePlaying()
        showHud({ kind: 'playback', text: willPlay ? '继续播放' : '已暂停' })
      }
      return
    }
    lastTap.current = now
    tapTimer.current = setTimeout(() => {
      tapTimer.current = null
      onToggleChrome()
    }, 230)
  }

  return (
    <div
      className="touch-gesture-layer"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={() => { swipe.current = null }}
    >
      {brightness < 0.99 && (
        <div
          className="touch-brightness-dimmer"
          style={{ opacity: Math.max(0, Math.min(0.75, 1 - brightness)) }}
          aria-hidden="true"
        />
      )}
      {children}
      {hud && (
        <div className="touch-hud" role="status" aria-live="polite">
          <Icon
            name={
              hud.kind === 'brightness'
                ? 'sun'
                : hud.kind === 'playback'
                  ? (hud.text === '已暂停' ? 'pause' : 'play')
                  : ((hud.value ?? 0) === 0 ? 'mute' : 'volume')
            }
          />
          <span>
            {hud.kind === 'brightness'
              ? `亮度 ${hud.value ?? 100}%`
              : hud.kind === 'playback'
                ? hud.text
                : `音量 ${hud.value ?? 0}%`}
          </span>
        </div>
      )}
      {showLock && (
        <button
          type="button"
          className={`touch-lock-btn ${locked ? 'is-locked' : ''}`}
          onClick={(e) => { e.stopPropagation(); onToggleLock() }}
          aria-label={locked ? '解锁屏幕' : '锁定屏幕防误触'}
          title={locked ? '解锁屏幕' : '锁屏'}
        >
          <Icon name={locked ? 'lock' : 'unlock'} />
        </button>
      )}
    </div>
  )
}

export function MobileBottomWorkspace({
  activeTab,
  onTabChange,
  splitCompare,
  onToggleSplitCompare,
  onOpenIntake,
  onOpenSchedule,
  onOpenFavorites,
  onOpenSettings,
  onOpenTuning,
  onOpenFraming,
  camera,
  cameraUpscale,
  stageRef,
  chatContent,
}: {
  activeTab: MobileTab
  onTabChange: (tab: MobileTab) => void
  splitCompare: boolean
  onToggleSplitCompare: () => void
  onOpenIntake: () => void
  onOpenSchedule: () => void
  onOpenFavorites: () => void
  onOpenSettings: () => void
  onOpenTuning: () => void
  onOpenFraming: () => void
  camera: CameraControls
  cameraUpscale: CameraUpscaleState
  stageRef: React.RefObject<HTMLDivElement | null>
  chatContent: React.ReactNode
}): React.ReactNode {
  const session = useSession()
  const snapshot = useSessionSnapshot()
  const bothLoaded = snapshot.media.official.status !== 'empty' && snapshot.media.commentary.status !== 'empty'

  return (
    <section className="mobile-workspace" aria-label="移动端控制与弹幕区">
      <nav className="mobile-tabs" role="tablist" aria-label="功能切换">
        {([
          { id: 'chat', label: '弹幕' },
          { id: 'controls', label: '播控与对比' },
          { id: 'rooms', label: '直播源' },
          { id: 'schedule', label: '赛程与设置' },
        ] as const).map(item => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={activeTab === item.id}
            className={`mobile-tab ${activeTab === item.id ? 'is-active' : ''}`}
            onClick={() => onTabChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </nav>

      <div className="mobile-tab-panel">
        {activeTab === 'chat' && (
          <div className="mobile-chat-host">{chatContent}</div>
        )}

        {activeTab === 'controls' && (
          <div className="mobile-controls-sheet">
            <div className="mobile-control-row">
              <PlayButton />
              <div className="mobile-timeline-wrap">
                <Timeline />
              </div>
            </div>
            <div className="mobile-volumes-card">
              <Volumes />
            </div>
            <div className="mobile-actions-grid">
              {bothLoaded && (
                <button
                  type="button"
                  className={`mobile-action-pill ${splitCompare ? 'is-on' : ''}`}
                  onClick={onToggleSplitCompare}
                >
                  <Icon name="columns" />
                  <span>{splitCompare ? '退出上下对比' : '上下分屏对比'}</span>
                </button>
              )}
              {bothLoaded && (
                <button
                  type="button"
                  className="mobile-action-pill"
                  onClick={() => session.swapRoles()}
                >
                  <Icon name="swap" />
                  <span>交换主副画面</span>
                </button>
              )}
              <div className="mobile-action-slot"><QualityMenu /></div>
              <div className="mobile-action-slot"><DanmakuSwitch onTune={onOpenTuning} /></div>
              <div className="mobile-action-slot">
                <CameraButton camera={camera} onFrame={onOpenFraming} upscale={cameraUpscale} stageRef={stageRef} />
              </div>
              <div className="mobile-action-slot">
                <CaptureControls source={() => session.engine.element(session.snapshot.mainRole)} />
              </div>
              <div className="mobile-action-slot"><PipButton /></div>
            </div>
          </div>
        )}

        {activeTab === 'rooms' && (
          <div className="mobile-rooms-sheet">
            <div className="mobile-rooms-list">
              {SOURCE_ROLES.map(role => {
                const state = snapshot.media[role]
                return (
                  <div key={role} className="mobile-room-card">
                    <div className="mobile-room-meta">
                      <span className="mobile-room-badge">{ROLE_LABEL[role]}</span>
                      <strong>{state.descriptor ? sourceTitle(state.descriptor) : '未添加直播间'}</strong>
                    </div>
                    <div className="mobile-room-actions">
                      <button type="button" className="btn-glass small" onClick={onOpenIntake}>
                        {state.descriptor ? '更换' : '添加'}
                      </button>
                      {state.status !== 'empty' && (
                        <button type="button" className="btn-glass small" onClick={() => session.unloadSource(role)}>
                          关闭
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
            <div className="mobile-quick-links">
              <button type="button" className="btn-solid" onClick={onOpenIntake}>添加 / 粘贴直播间</button>
              <button type="button" className="btn-glass" onClick={onOpenFavorites}>收藏夹</button>
            </div>
          </div>
        )}

        {activeTab === 'schedule' && (
          <div className="mobile-rooms-sheet">
            <div className="mobile-quick-links">
              <button type="button" className="btn-solid" onClick={onOpenSchedule}>打开 CS2 赛程</button>
              <button type="button" className="btn-glass" onClick={onOpenFavorites}>我的收藏直播间</button>
              <button type="button" className="btn-glass" onClick={onOpenSettings}>应用设置 · 账号 · 画面匹配</button>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
