/**
 * Normalizes desktop `app://app/...` URLs into same-origin relative `/...` URLs
 * when serving through the mobile HTTP/Android WebView container.
 */
export function normalizeAppUrls<T>(value: T): T {
  if (typeof value === 'string') {
    return (value.startsWith('app://app/') ? value.slice('app://app'.length) : value) as unknown as T
  }
  if (Array.isArray(value)) {
    return value.map(item => normalizeAppUrls(item)) as unknown as T
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = normalizeAppUrls(v)
    }
    return out as T
  }
  return value
}
