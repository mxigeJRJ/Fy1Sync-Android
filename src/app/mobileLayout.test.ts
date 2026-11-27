import { afterEach, describe, expect, it } from 'vitest'
import { computeViewportProfile } from './deviceLayout'
import { normalizeAppUrls } from '../../mobile/backend/urlNormalize'

describe('mobile layout and URL adaptation', () => {
  const originalWidth = window.innerWidth
  const originalHeight = window.innerHeight
  const originalSearch = window.location.search

  afterEach(() => {
    Object.defineProperty(window, 'innerWidth', { value: originalWidth, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: originalHeight, configurable: true })
    window.history.replaceState(null, '', originalSearch || '/')
  })

  it('defaults to desktop under jsdom test runtime without overrides', () => {
    const profile = computeViewportProfile()
    expect(profile.layoutMode).toBe('desktop')
    expect(profile.isMobile).toBe(false)
  })

  it('classifies phone portrait and phone landscape correctly when overridden', () => {
    Object.defineProperty(window, 'innerWidth', { value: 390, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 844, configurable: true })
    window.history.replaceState(null, '', '/?device=phone')
    expect(computeViewportProfile().layoutMode).toBe('phone-portrait')

    Object.defineProperty(window, 'innerWidth', { value: 844, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 390, configurable: true })
    expect(computeViewportProfile().layoutMode).toBe('phone-landscape')
  })

  it('classifies tablet portrait and tablet landscape correctly when overridden', () => {
    Object.defineProperty(window, 'innerWidth', { value: 768, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 1024, configurable: true })
    window.history.replaceState(null, '', '/?device=tablet')
    expect(computeViewportProfile().layoutMode).toBe('tablet-portrait')

    Object.defineProperty(window, 'innerWidth', { value: 1180, configurable: true })
    Object.defineProperty(window, 'innerHeight', { value: 820, configurable: true })
    expect(computeViewportProfile().layoutMode).toBe('tablet-landscape')
  })

  it('normalizes app://app/ URLs recursively for HTTP/WebView transport', () => {
    const input = {
      ok: true,
      stream: { url: 'app://app/buffer/abc/official/gen1/index.m3u8' },
      teams: [{ logo: 'app://app/team-logo/xyz.png' }],
      unchanged: 'https://example.com/live.m3u8',
    }
    expect(normalizeAppUrls(input)).toEqual({
      ok: true,
      stream: { url: '/buffer/abc/official/gen1/index.m3u8' },
      teams: [{ logo: '/team-logo/xyz.png' }],
      unchanged: 'https://example.com/live.m3u8',
    })
  })
})
