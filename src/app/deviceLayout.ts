/**
 * Responsive device/form-factor classification for phone portrait, phone landscape,
 * tablet portrait, tablet landscape, and desktop.
 *
 * Keeps desktop & Vitest/jsdom defaults strictly as `'desktop'` unless touch/mobile
 * dimensions or an explicit `?device=` preview override are active.
 */

import { useEffect, useState } from 'react'

export type DeviceLayoutMode =
  | 'desktop'
  | 'phone-portrait'
  | 'phone-landscape'
  | 'tablet-portrait'
  | 'tablet-landscape'

export interface ViewportProfile {
  layoutMode: DeviceLayoutMode
  isMobile: boolean
  isPhone: boolean
  isTablet: boolean
  isPortrait: boolean
  isTouch: boolean
  width: number
  height: number
}

function readDeviceOverride(): 'phone' | 'tablet' | 'desktop' | null {
  if (typeof window === 'undefined') return null
  try {
    const param = new URLSearchParams(window.location.search).get('device')
    if (param === 'phone' || param === 'tablet' || param === 'desktop') return param
    const stored = window.localStorage?.getItem('fy1sync:device-override')
    if (stored === 'phone' || stored === 'tablet' || stored === 'desktop') return stored
  } catch { /* ignore */ }
  return null
}

function detectTouch(): boolean {
  if (typeof window === 'undefined') return false
  const isVitest = typeof import.meta !== 'undefined' && Boolean((import.meta as { env?: Record<string, unknown> }).env?.VITEST)
  if (isVitest) return false
  if (window.streamSyncer?.platform === 'android') return true
  try {
    if (window.matchMedia?.('(pointer: coarse)').matches) return true
  } catch { /* ignore */ }
  return (navigator.maxTouchPoints ?? 0) > 0 && Math.min(window.innerWidth, window.innerHeight) < 1100
}

export function computeViewportProfile(): ViewportProfile {
  if (typeof window === 'undefined') {
    return { layoutMode: 'desktop', isMobile: false, isPhone: false, isTablet: false, isPortrait: false, isTouch: false, width: 1280, height: 800 }
  }
  const width = window.innerWidth || 1280
  const height = window.innerHeight || 800
  const isPortrait = height >= width
  const isTouch = detectTouch()
  const override = readDeviceOverride()

  const isVitest = typeof import.meta !== 'undefined' && Boolean((import.meta as { env?: Record<string, unknown> }).env?.VITEST)
  if (isVitest && !override) {
    return { layoutMode: 'desktop', isMobile: false, isPhone: false, isTablet: false, isPortrait: false, isTouch: false, width, height }
  }

  let layoutMode: DeviceLayoutMode = 'desktop'
  if (override === 'desktop') {
    layoutMode = 'desktop'
  } else if (override === 'phone') {
    layoutMode = isPortrait ? 'phone-portrait' : 'phone-landscape'
  } else if (override === 'tablet') {
    layoutMode = isPortrait ? 'tablet-portrait' : 'tablet-landscape'
  } else if (isTouch || window.streamSyncer?.platform === 'android' || width < 768) {
    const minSide = Math.min(width, height)
    if (minSide < 600) {
      layoutMode = isPortrait ? 'phone-portrait' : 'phone-landscape'
    } else if (isTouch || window.streamSyncer?.platform === 'android') {
      layoutMode = isPortrait ? 'tablet-portrait' : 'tablet-landscape'
    }
  }

  const isPhone = layoutMode === 'phone-portrait' || layoutMode === 'phone-landscape'
  const isTablet = layoutMode === 'tablet-portrait' || layoutMode === 'tablet-landscape'
  return {
    layoutMode,
    isMobile: isPhone || isTablet,
    isPhone,
    isTablet,
    isPortrait,
    isTouch: isTouch || isPhone || isTablet,
    width,
    height,
  }
}

export function useViewportProfile(): ViewportProfile {
  const [profile, setProfile] = useState<ViewportProfile>(() => computeViewportProfile())

  useEffect(() => {
    const update = () => setProfile(computeViewportProfile())
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    const mq = window.matchMedia?.('(pointer: coarse)')
    mq?.addEventListener?.('change', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      mq?.removeEventListener?.('change', update)
    }
  }, [])

  return profile
}
