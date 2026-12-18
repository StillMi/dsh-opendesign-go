/**
 * Timestamp-free fingerprints for profile-cached JSON fields.
 *
 * Every `settings.update` locks the profile directory, rewrites `cordis.patch.yml`,
 * and triggers HMR profile reconciliation. Background polls and startup checks
 * carry moving timestamps (`asOf`, `attemptedAt`, `since`, `until`, `checkedAt`)
 * even when every user-visible fact is unchanged. Deduplicating on facts alone
 * keeps idle sessions quiet while still writing immediately on real changes or
 * explicit user refreshes.
 *
 * @module dsh-opendesign-go/cache-fingerprint
 */
import { parseCatalog } from './catalog.ts'
import type { CatalogSnapshot } from './catalog.ts'
import { parseRouteDiagnostics } from './diagnostics.ts'
import type { RouteDiagnostics } from './diagnostics.ts'
import { parseReport, parseUsage } from './usage-contract.ts'
import type { UsageSnapshot } from './usage-contract.ts'
import type { UsageReport } from './usage-ledger.ts'

/** Maximum age before an unchanged `updateJson` timestamp is refreshed (half the UI's 24h stale mark). */
export const UPDATE_CHECK_FRESH_MS = 12 * 60 * 60 * 1000

/** Stable identity of a quota snapshot, excluding `asOf` and `attemptedAt`. */
export function usageFactsFingerprint(snapshot: UsageSnapshot): string {
  return JSON.stringify({
    tier: snapshot.tier,
    eligible: snapshot.eligible,
    windows: snapshot.windows,
    wallet: snapshot.wallet ?? null,
    creditsPerUsd: snapshot.creditsPerUsd ?? null,
    error: snapshot.error ?? null,
  })
}

/** Seed fingerprint from the `usageJson` already stored in the profile, if valid. */
export function initialUsageFingerprint(raw: string | undefined): string | undefined {
  const parsed = parseUsage(raw)
  return parsed === undefined ? undefined : usageFactsFingerprint(parsed)
}

/** Read the optional `recovered` block preserved beside a cached usage report. */
function parseRecoveredFromRaw(raw: string | undefined): UsageReport['recovered'] {
  if (raw === undefined || raw.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object') return undefined
  const rec = (parsed as Record<string, unknown>).recovered
  if (rec === null || typeof rec !== 'object') return undefined
  const row = rec as Record<string, unknown>
  if (typeof row.calls !== 'number' || typeof row.costUsd !== 'number'
    || typeof row.unpricedCalls !== 'number' || typeof row.cacheReadTokens !== 'number') {
    return undefined
  }
  return {
    calls: row.calls,
    costUsd: row.costUsd,
    unpricedCalls: row.unpricedCalls,
    cacheReadTokens: row.cacheReadTokens,
  }
}

/** Stable identity of a local usage report, excluding rolling `since` / `until` bounds. */
export function reportFactsFingerprint(report: UsageReport): string {
  return JSON.stringify({
    calls: report.calls,
    inputTokens: report.inputTokens,
    outputTokens: report.outputTokens,
    cacheReadTokens: report.cacheReadTokens,
    cacheWriteTokens: report.cacheWriteTokens,
    costUsd: report.costUsd,
    unpricedCalls: report.unpricedCalls,
    models: report.models,
    pricedAs: report.pricedAs,
    recovered: report.recovered ?? null,
  })
}

/** Seed fingerprint from the `reportJson` already stored in the profile, if valid. */
export function initialReportFingerprint(raw: string | undefined): string | undefined {
  const parsed = parseReport(raw)
  if (parsed === undefined) return undefined
  const recovered = parseRecoveredFromRaw(raw)
  return reportFactsFingerprint(recovered === undefined ? parsed : { ...parsed, recovered })
}

/** Stable identity of route diagnostics, excluding `asOf`. */
export function diagnosticsFactsFingerprint(diagnostics: Omit<RouteDiagnostics, 'asOf'>): string {
  return JSON.stringify({
    registered: diagnostics.registered,
    enabled: diagnostics.enabled,
    credentialResolved: diagnostics.credentialResolved,
    triedRef: diagnostics.triedRef,
    lastError: diagnostics.lastError ?? null,
    modelCount: diagnostics.modelCount,
    attachmentsMounted: diagnostics.attachmentsMounted ?? null,
  })
}

/** Seed fingerprint from the `diagnosticsJson` already stored in the profile, if valid. */
export function initialDiagnosticsFingerprint(raw: string | undefined): string | undefined {
  const parsed = parseRouteDiagnostics(raw)
  return parsed === undefined ? undefined : diagnosticsFactsFingerprint(parsed)
}

/** Stable identity of a model catalog snapshot, excluding `asOf`. */
export function catalogFactsFingerprint(
  catalog: Pick<CatalogSnapshot, 'source' | 'ids' | 'imageIds'>,
): string {
  return JSON.stringify({
    source: catalog.source,
    ids: catalog.ids,
    imageIds: catalog.source === 'gateway' ? catalog.imageIds : [],
  })
}

/** Seed fingerprint from the `catalogJson` already stored in the profile, if valid. */
export function initialCatalogFingerprint(raw: string | undefined): string | undefined {
  const parsed = parseCatalog(raw)
  return parsed === undefined ? undefined : catalogFactsFingerprint(parsed)
}

/** Stable identity of a version check snapshot, excluding `checkedAt`. */
export function updateFactsFingerprint(facts: {
  readonly current: string
  readonly npm?: string | undefined
  readonly github?: string | undefined
}): string {
  return JSON.stringify({
    current: facts.current,
    npm: facts.npm ?? null,
    github: facts.github ?? null,
  })
}

/**
 * Seed fingerprint from a stored `updateJson` when it belongs to this build and
 * its `checkedAt` timestamp is still fresh.
 *
 * Keeps the settings page's 24-hour staleness check green without rewriting the
 * profile document on every restart or 60-second startup retry.
 */
export function initialUpdateFingerprint(
  raw: string | undefined,
  currentVersion: string,
  nowMs: number = Date.now(),
  freshWindowMs: number = UPDATE_CHECK_FRESH_MS,
): string | undefined {
  if (raw === undefined || raw.length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const row = parsed as Record<string, unknown>
  if (row.current !== currentVersion) return undefined
  if (typeof row.checkedAt !== 'string' || row.checkedAt.length === 0) return undefined
  const checkedAtMs = Date.parse(row.checkedAt)
  if (!Number.isFinite(checkedAtMs) || nowMs - checkedAtMs >= freshWindowMs || checkedAtMs > nowMs + 60_000) {
    return undefined
  }
  const npm = typeof row.npm === 'string' && row.npm.length > 0
    ? row.npm
    : (typeof row.latest === 'string' && row.latest.length > 0 ? row.latest : undefined)
  const github = typeof row.github === 'string' && row.github.length > 0
    ? row.github
    : (typeof row.githubLatest === 'string' && row.githubLatest.length > 0 ? row.githubLatest : undefined)
  return updateFactsFingerprint({ current: currentVersion, npm, github })
}
