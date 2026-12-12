import { normalizeHttpHeaders } from '../../behaviorModel'

export function formatHttpHeaderLines(headers?: Record<string, string>) {
  return Object.entries(headers ?? {})
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
}

export function parseHttpHeaderLines(raw: string): { headers: Record<string, string> | undefined; invalid: boolean } {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return { headers: undefined, invalid: false }
  const record: Record<string, string> = {}
  for (const line of lines) {
    const colon = line.indexOf(':')
    if (colon <= 0) return { headers: undefined, invalid: true }
    const key = line.slice(0, colon).trim()
    const value = line.slice(colon + 1).trim()
    const lower = key.toLowerCase()
    if (!key || Object.keys(record).some(existing => existing.toLowerCase() === lower)) {
      return { headers: undefined, invalid: true }
    }
    record[key] = value
  }
  const normalized = normalizeHttpHeaders(record)
  return normalized === null ? { headers: undefined, invalid: true } : { headers: normalized, invalid: false }
}
