import { totalTokens } from './usage.js'

const iso = date => date.toISOString().slice(0, 10)

// Use calendar arithmetic so DST and a short February never shift a preset.
export function preset(value, now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth()
  const day = (offset, d) => iso(new Date(Date.UTC(y, m + offset, d)))
  return value === 'last'
    ? { start: day(-1, 1), end: day(0, 0) }
    : { start: day(1 - Number(value), 1), end: day(0, now.getDate()) }
}

export function calendar({ start, end }, unit) {
  const date = new Date(start)
  if (unit === 'month') date.setUTCDate(1)
  if (unit === 'week') date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7)
  const keys = []
  while (date <= new Date(end)) {
    keys.push(iso(date))
    if (unit === 'month') date.setUTCMonth(date.getUTCMonth() + 1)
    else date.setUTCDate(date.getUTCDate() + (unit === 'week' ? 7 : 1))
  }
  return keys
}

const sums = ['inputTokens', 'outputTokens', 'cacheCreationTokens', 'cacheReadTokens',
  'turns', 'apiCostUsd', 'cpuSeconds', 'rxBytes', 'txBytes']

export function aggregate(rows) {
  const result = Object.fromEntries(sums.map(key => [key, 0]))
  const api = new Set(), sub = new Set()
  let apiTokens = 0, subscriptionTokens = 0, subscriptionTurns = 0
  for (const row of rows) {
    for (const key of sums) result[key] += row[key] || 0
    if (row.billing === 'api') {
      api.add(row.sessionId)
      apiTokens += totalTokens(row)
    } else if (row.billing === 'subscription') {
      sub.add(row.sessionId)
      subscriptionTokens += totalTokens(row)
      subscriptionTurns += row.turns
    }
    result.peakMemoryBytes = Math.max(result.peakMemoryBytes || 0, row.peakMemoryBytes || 0)
    result.costReported ||= !!row.costReported
  }
  return { ...result, apiTokens, subscriptionTokens, subscriptionTurns,
    apiSessionCount: api.size, subscriptionSessionCount: sub.size,
    otherTokens: totalTokens(result) - apiTokens - subscriptionTokens }
}

export function grouped(rows, key, order) {
  const groups = new Map()
  for (const row of rows) {
    const id = key(row)
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(row)
  }
  return Array.from(order || groups.keys(), id => {
    const items = groups.get(id) || []
    return { ...items[0], ...aggregate(items), id }
  })
}
