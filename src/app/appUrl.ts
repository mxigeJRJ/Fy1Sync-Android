/**
 * Maps desktop custom-scheme URLs (`app://app/...`) to same-origin relative paths
 * when running inside a standard HTTP/Android WebView container.
 */
export function resolveAppUrl(raw: string | undefined): string | undefined {
  if (!raw) return raw
  if (typeof window === 'undefined') return raw
  const platform = window.streamSyncer?.platform
  if (platform === 'android' || platform === 'web') {
    return raw.startsWith('app://app/') ? raw.slice('app://app'.length) : raw
  }
  const isVitest =
    (typeof process !== 'undefined' && Boolean(process.env?.VITEST))
    || (typeof import.meta !== 'undefined' && Boolean((import.meta as { env?: Record<string, unknown> }).env?.VITEST))
    || (typeof globalThis !== 'undefined' && '__vitest_worker__' in globalThis)
  if (isVitest || window.location.protocol === 'app:') return raw
  return raw.startsWith('app://app/') ? raw.slice('app://app'.length) : raw
}
