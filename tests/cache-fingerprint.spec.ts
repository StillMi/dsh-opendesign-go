import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  UPDATE_CHECK_FRESH_MS,
  catalogFactsFingerprint,
  diagnosticsFactsFingerprint,
  initialCatalogFingerprint,
  initialDiagnosticsFingerprint,
  initialReportFingerprint,
  initialUpdateFingerprint,
  initialUsageFingerprint,
  reportFactsFingerprint,
  updateFactsFingerprint,
  usageFactsFingerprint,
} from '../src/cache-fingerprint.ts'
import type { UsageSnapshot } from '../src/usage-contract.ts'
import type { UsageReport } from '../src/usage-ledger.ts'

/** Mock quota reader state for end-to-end write-suppression tests. */
const mockUsageState = { usedCredits: '218', remainingCredits: '49782', percentUsed: 0 }

vi.mock('../src/vela-locate.ts', () => ({
  locateVela: () => ({ path: '/fake/vela', via: 'test' }),
}))

vi.mock('../src/vela-billing.ts', () => ({
  readVelaUsage: async (): Promise<UsageSnapshot> => ({
    asOf: new Date().toISOString(),
    tier: 'go',
    eligible: true,
    windows: [{
      status: 'ok',
      durationSeconds: 18_000,
      usedCredits: mockUsageState.usedCredits,
      limitCredits: '50000',
      remainingCredits: mockUsageState.remainingCredits,
      percentUsed: mockUsageState.percentUsed,
      resetsAt: '2026-12-18T04:43:45.967Z',
    }],
    wallet: { balanceUsd: '1.0000', subscriptionPeriodEnd: '2027-11-03T19:23:38.000Z' },
    creditsPerUsd: 10_000,
  }),
}))

vi.mock('../src/update-check.ts', async () => {
  const { PLUGIN_VERSION: version } = await vi.importActual<typeof import('../src/config-contract.ts')>('../src/config-contract.ts')
  return {
    fetchLatestRelease: async () => ({ version: '0.1.25', homepage: undefined }),
    fetchLatestTag: async () => undefined,
    snapshotOf: (release: { version: string } | undefined, tag: string | undefined) => JSON.stringify({
      current: version,
      ...(release === undefined ? {} : { npm: release.version }),
      ...(tag === undefined ? {} : { github: tag }),
      checkedAt: new Date().toISOString(),
    }),
  }
})

vi.mock('../src/catalog-fetch.ts', () => ({
  fetchGatewayModels: async () => [{ id: 'deepseek-v4.1-flash', outputModalities: ['text'] }],
}))

import * as plugin from '../src/index.ts'
import { PLUGIN_VERSION, PROFILE_ENTRY_ID } from '../src/config-contract.ts'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

afterEach(() => {
  mockUsageState.usedCredits = '218'
  mockUsageState.remainingCredits = '49782'
  mockUsageState.percentUsed = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('cache fingerprints', () => {
  const baseUsage: UsageSnapshot = {
    asOf: '2026-12-18T03:09:48.751Z',
    attemptedAt: '2026-12-18T03:09:53.152Z',
    tier: 'go',
    eligible: true,
    windows: [{
      status: 'ok',
      durationSeconds: 18_000,
      usedCredits: '218',
      limitCredits: '50000',
      remainingCredits: '49782',
      percentUsed: 0,
      resetsAt: '2026-12-18T04:43:45.967Z',
    }],
    wallet: { balanceUsd: '1.0000', subscriptionPeriodEnd: '2027-11-03T19:23:38.000Z' },
    creditsPerUsd: 10_000,
  }

  it('ignores asOf and attemptedAt on usage snapshots while detecting real changes', () => {
    const movedClock: UsageSnapshot = {
      ...baseUsage,
      asOf: '2026-12-18T03:19:48.765Z',
      attemptedAt: '2026-12-18T03:19:50.672Z',
    }
    expect(usageFactsFingerprint(movedClock)).toBe(usageFactsFingerprint(baseUsage))
    expect(initialUsageFingerprint(JSON.stringify(baseUsage))).toBe(usageFactsFingerprint(movedClock))

    const spent: UsageSnapshot = {
      ...baseUsage,
      windows: [{ ...baseUsage.windows[0]!, usedCredits: '300', remainingCredits: '49700', percentUsed: 1 }],
    }
    expect(usageFactsFingerprint(spent)).not.toBe(usageFactsFingerprint(baseUsage))

    const errored: UsageSnapshot = { ...baseUsage, error: 'timeout' }
    expect(usageFactsFingerprint(errored)).not.toBe(usageFactsFingerprint(baseUsage))
    expect(initialUsageFingerprint('')).toBeUndefined()
    expect(initialUsageFingerprint('{bad')).toBeUndefined()
  })

  it('ignores rolling since/until bounds on usage reports while preserving recovered totals', () => {
    const report: UsageReport = {
      since: 1_794_971_385_375,
      until: 1_797_563_385_375,
      calls: 12,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 300,
      cacheWriteTokens: 0,
      costUsd: 0.25,
      unpricedCalls: 0,
      models: [{
        model: 'deepseek-v4.1-flash',
        calls: 12,
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadTokens: 300,
        cacheWriteTokens: 0,
        costUsd: 0.25,
        unpricedCalls: 0,
      }],
      pricedAs: 'base-tier',
      recovered: { calls: 2, costUsd: 0.1, unpricedCalls: 0, cacheReadTokens: 50 },
    }
    const laterWindow: UsageReport = { ...report, since: report.since + 60_000, until: report.until + 60_000 }
    expect(reportFactsFingerprint(laterWindow)).toBe(reportFactsFingerprint(report))
    expect(initialReportFingerprint(JSON.stringify(report))).toBe(reportFactsFingerprint(laterWindow))

    const moreCalls: UsageReport = { ...report, calls: 13 }
    expect(reportFactsFingerprint(moreCalls)).not.toBe(reportFactsFingerprint(report))
  })

  it('matches diagnostics and catalog fingerprints across startup reloads', () => {
    const diagJson = JSON.stringify({
      registered: true,
      enabled: true,
      credentialResolved: true,
      triedRef: 'OPENDESIGN_API_KEY',
      modelCount: 14,
      attachmentsMounted: true,
      asOf: '2026-12-18T03:09:48.292Z',
    })
    expect(initialDiagnosticsFingerprint(diagJson)).toBe(diagnosticsFactsFingerprint({
      registered: true,
      enabled: true,
      credentialResolved: true,
      triedRef: 'OPENDESIGN_API_KEY',
      modelCount: 14,
      attachmentsMounted: true,
    }))

    const catJson = JSON.stringify({
      asOf: '2026-12-18T03:09:51.462Z',
      source: 'gateway',
      ids: ['deepseek-v4.1-flash', 'gpt-image-2'],
      imageIds: ['gpt-image-2'],
    })
    expect(initialCatalogFingerprint(catJson)).toBe(catalogFactsFingerprint({
      source: 'gateway',
      ids: ['deepseek-v4.1-flash', 'gpt-image-2'],
      imageIds: ['gpt-image-2'],
    }))
  })

  it('seeds update fingerprint only for the same version within the freshness window', () => {
    const now = Date.parse('2026-12-18T12:00:00.000Z')
    const fresh = JSON.stringify({
      current: PLUGIN_VERSION,
      npm: '0.1.25',
      checkedAt: new Date(now - 60_000).toISOString(),
    })
    expect(initialUpdateFingerprint(fresh, PLUGIN_VERSION, now)).toBe(
      updateFactsFingerprint({ current: PLUGIN_VERSION, npm: '0.1.25', github: undefined }),
    )

    const stale = JSON.stringify({
      current: PLUGIN_VERSION,
      npm: '0.1.25',
      checkedAt: new Date(now - UPDATE_CHECK_FRESH_MS - 1_000).toISOString(),
    })
    expect(initialUpdateFingerprint(stale, PLUGIN_VERSION, now)).toBeUndefined()

    const otherBuild = JSON.stringify({
      current: '0.1.26',
      npm: '0.1.25',
      checkedAt: new Date(now - 60_000).toISOString(),
    })
    expect(initialUpdateFingerprint(otherBuild, PLUGIN_VERSION, now)).toBeUndefined()
  })
})

describe('steady-state profile write suppression', () => {
  it('skips settings.update when idle polls return unchanged quota, writes on real change or manual refresh', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-18T03:20:00.000Z'))

    const storedUsage = JSON.stringify({
      asOf: '2026-12-18T03:09:48.751Z',
      tier: 'go',
      eligible: true,
      windows: [{
        status: 'ok',
        durationSeconds: 18_000,
        usedCredits: '218',
        limitCredits: '50000',
        remainingCredits: '49782',
        percentUsed: 0,
        resetsAt: '2026-12-18T04:43:45.967Z',
      }],
      wallet: { balanceUsd: '1.0000', subscriptionPeriodEnd: '2027-11-03T19:23:38.000Z' },
      creditsPerUsd: 10_000,
      attemptedAt: '2026-12-18T03:09:53.152Z',
    })
    const storedUpdate = JSON.stringify({
      current: PLUGIN_VERSION,
      npm: '0.1.25',
      checkedAt: '2026-12-18T03:10:49.074Z',
    })
    const storedCatalog = JSON.stringify({
      asOf: '2026-12-18T03:09:51.462Z',
      source: 'gateway',
      ids: ['deepseek-v4.1-flash'],
    })
    const storedDiagnostics = JSON.stringify({
      registered: true,
      enabled: true,
      credentialResolved: true,
      triedRef: 'OPENDESIGN_API_KEY',
      modelCount: 14,
      attachmentsMounted: false,
      asOf: '2026-12-18T03:09:48.292Z',
    })
    const storedReport = JSON.stringify({
      since: 1_794_971_385_375,
      until: 1_797_563_385_375,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      unpricedCalls: 0,
      models: [],
      pricedAs: 'base-tier',
    })

    const updates: Record<string, unknown>[] = []
    const values: Record<string, string> = {
      usageJson: storedUsage,
      updateJson: storedUpdate,
      catalogJson: storedCatalog,
      diagnosticsJson: storedDiagnostics,
      reportJson: storedReport,
    }
    let revision = 1
    const settings = {
      writable: true,
      configure: () => () => {},
      describe: () => [{ ns: PROFILE_ENTRY_ID, revision, value: { ...values } }],
      update: async (_ns: string, patch: Record<string, unknown>) => {
        updates.push(patch)
        for (const [key, value] of Object.entries(patch)) {
          if (typeof value === 'string') values[key] = value
        }
        revision += 1
      },
    }

    const listeners = new Map<string, ((arg: unknown) => void)[]>()
    const disposers: (() => void)[] = []
    const fakeCtx = {
      logger: { info() {}, warn() {}, error() {} },
      get: (name: string) => (name === 'settings' ? settings : undefined),
      provide() {},
      set() {},
      effect(fn: () => unknown) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose as () => void)
        return () => {}
      },
      on(event: string, listener: (arg: unknown) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
      },
      emit() {},
      inject(names: string[], cb: (scope: unknown) => void) {
        if (names.includes('credentials')) {
          cb({
            credentials: {
              resolve: async (ref: unknown) => (ref === 'OPENDESIGN_API_KEY' ? { value: 'sk-amr-test-key' } : undefined),
            },
            on() {},
          })
        }
      },
      llm: {
        registerAdapter: () => () => {},
      },
    }

    const config = plugin.Config({
      enabled: true,
      useVelaCredential: true,
      apiKeyEnv: 'OPENDESIGN_API_KEY',
      usageJson: storedUsage,
      updateJson: storedUpdate,
      catalogJson: storedCatalog,
      diagnosticsJson: storedDiagnostics,
      reportJson: storedReport,
      refreshNonce: '1',
    } as never) as unknown as {
      refreshNonce: Record<symbol, (value: unknown) => void> & { get(): string }
    }

    try {
      plugin.apply(fakeCtx as never, config as never)
      // Advance across startup, the 60s version retry, and 15 minutes of idle quota polling.
      await vi.advanceTimersByTimeAsync(15 * 60_000)
      const usageAndUpdateWrites = updates.filter(
        (patch) => 'usageJson' in patch || 'updateJson' in patch || 'catalogJson' in patch || 'diagnosticsJson' in patch,
      )
      expect(usageAndUpdateWrites).toHaveLength(0)

      // 1) A real quota delta publishes immediately (leading edge after idle).
      mockUsageState.usedCredits = '500'
      mockUsageState.remainingCredits = '49500'
      mockUsageState.percentUsed = 1
      await vi.advanceTimersByTimeAsync(61_000)
      const afterChange = updates.filter((patch) => 'usageJson' in patch)
      expect(afterChange).toHaveLength(1)
      expect(String(afterChange[0]?.usageJson)).toContain('"usedCredits":"500"')

      // 2) Further idle polls with the same new value produce no additional writes.
      await vi.advanceTimersByTimeAsync(10 * 60_000)
      expect(updates.filter((patch) => 'usageJson' in patch)).toHaveLength(1)

      // 3) Explicit manual refresh (`refreshNonce`) always writes immediately even
      //    when numbers did not move, so `attemptedAt` clears the UI spinner.
      config.refreshNonce[VOLATILE_WRITE]!(String(Date.now()))
      for (const listener of listeners.get('loader/volatile-update') ?? []) listener([['refreshNonce']])
      await vi.advanceTimersByTimeAsync(100)
      const afterManual = updates.filter((patch) => 'usageJson' in patch)
      expect(afterManual).toHaveLength(2)
      expect(String(afterManual[1]?.usageJson)).toContain('"attemptedAt":"')
    } finally {
      for (const dispose of disposers) dispose()
    }
  })
})
