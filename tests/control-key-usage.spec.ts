import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeQuotaCredential, readControlKeyUsage } from '../src/control-key-usage.ts'

/** Build one console window row. */
function windowRow(durationSeconds: number, used: string, limit: string, remaining: string) {
  return {
    policyId: `policy-${durationSeconds}`,
    durationSeconds,
    usedCredits: used,
    limitCredits: limit,
    remainingCredits: remaining,
    resetsAt: '2026-12-15T11:43:45.967Z',
  }
}

/** Stub fetch with one response per URL substring. */
function stubFetch(routes: Record<string, { status?: number, body: unknown }>) {
  const mock = vi.fn(async (url: string) => {
    for (const [needle, reply] of Object.entries(routes)) {
      if (String(url).includes(needle)) {
        return new Response(JSON.stringify(reply.body), {
          status: reply.status ?? 200,
          headers: { 'content-type': 'application/json' },
        })
      }
    }
    return new Response('{"error":"not found"}', { status: 404 })
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('normalizeQuotaCredential', () => {
  it('accepts a browser Cookie header and a short cookie pair', () => {
    expect(normalizeQuotaCredential('Cookie: session=abc; other=def')).toEqual({
      kind: 'cookie',
      cookie: 'session=abc; other=def',
    })
    expect(normalizeQuotaCredential('session=abc')).toEqual({ kind: 'cookie', cookie: 'session=abc' })
  })

  it('accepts a control key with or without a Bearer prefix', () => {
    const key = `vela_ctrl_${'a'.repeat(24)}`
    expect(normalizeQuotaCredential(key)).toEqual({ kind: 'control-key', key })
    expect(normalizeQuotaCredential(`Bearer ${key}`)).toEqual({ kind: 'control-key', key })
  })

  it('refuses an inference API key as a quota credential', () => {
    // The console rejects sk-amr keys; sending one only produces a confusing 401.
    expect(normalizeQuotaCredential('sk-amr-abc')).toBeUndefined()
    expect(normalizeQuotaCredential('Bearer sk-amr-abc')).toBeUndefined()
    expect(normalizeQuotaCredential('')).toBeUndefined()
    expect(normalizeQuotaCredential(undefined)).toBeUndefined()
  })
})

describe('readControlKeyUsage — Cookie mode', () => {
  it('discovers the workspace, reads both windows and the wallet', async () => {
    const mock = stubFetch({
      '/workspaces/current': { body: { activeWorkspaceId: 'ws-1' } },
      'coding-plan-usage': {
        body: {
          workspaceId: 'ws-1',
          eligible: true,
          tier: 'go',
          windows: [
            windowRow(604800, '125744', '150000', '24256'),
            windowRow(18000, '5693', '50000', '44307'),
          ],
        },
      },
      'billing/summary': {
        body: { balanceUsd: '1.0000', creditsPerUsd: 10000, subscriptionCurrentPeriodEnd: '2027-01-03T19:23:38.000Z' },
      },
    })

    const snapshot = await readControlKeyUsage('session=abc', undefined, mock as unknown as typeof fetch)

    expect(snapshot.error).toBeUndefined()
    expect(snapshot.tier).toBe('go')
    expect(snapshot.eligible).toBe(true)
    expect(snapshot.windows.map((row) => row.durationSeconds)).toEqual([18000, 604800])
    expect(snapshot.windows[0]?.percentUsed).toBe(11)
    expect(snapshot.windows[1]?.percentUsed).toBe(84)
    expect(snapshot.wallet?.balanceUsd).toBe('1.0000')
    expect(snapshot.creditsPerUsd).toBe(10000)
    expect(snapshot.wallet?.subscriptionPeriodEnd).toBe('2027-01-03T19:23:38.000Z')
  })

  it('uses a configured workspace without asking for the current one', async () => {
    const mock = stubFetch({
      'coding-plan-usage': {
        body: { eligible: true, tier: 'go', windows: [windowRow(18000, '1', '2', '1')] },
      },
      'billing/summary': { body: {} },
    })

    await readControlKeyUsage('session=abc', 'ws-configured', mock as unknown as typeof fetch)

    const urls = mock.mock.calls.map((call) => String(call[0]))
    expect(urls.some((url) => url.includes('/workspaces/current'))).toBe(false)
    expect(urls.some((url) => url.includes('/workspaces/ws-configured/billing/coding-plan-usage'))).toBe(true)
  })

  it('degrades to an error snapshot on 401 and never throws', async () => {
    const mock = stubFetch({
      '/workspaces/current': { status: 401, body: { error: 'unauthenticated' } },
    })

    const snapshot = await readControlKeyUsage('session=expired', undefined, mock as unknown as typeof fetch)

    expect(snapshot.windows).toEqual([])
    expect(snapshot.error).toContain('OPENDESIGN_CONTROL_KEY')
  })
})

describe('readControlKeyUsage — Control Key mode', () => {
  it('reads preflight codingPlan windows and the wallet endpoint', async () => {
    const key = `vela_ctrl_${'b'.repeat(24)}`
    const mock = stubFetch({
      'billing/preflight': {
        body: {
          workspaceId: 'ws-1',
          codingPlan: {
            eligible: true,
            tier: 'go',
            windows: [windowRow(18000, '10', '100', '90')],
          },
        },
      },
      'wallet/balance': { body: { workspaceId: 'ws-1', balanceUsd: '2.5' } },
    })

    const snapshot = await readControlKeyUsage(key, 'ws-1', mock as unknown as typeof fetch)

    expect(snapshot.error).toBeUndefined()
    expect(snapshot.windows).toHaveLength(1)
    expect(snapshot.windows[0]?.percentUsed).toBe(10)
    expect(snapshot.wallet?.balanceUsd).toBe('2.5')
    const headers = mock.mock.calls[0]?.[1]?.headers as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${key}`)
    expect(headers['x-vela-workspace-id']).toBe('ws-1')
  })

  it('falls back to the preflight balance when the wallet endpoint fails', async () => {
    const key = `vela_ctrl_${'c'.repeat(24)}`
    stubFetch({
      '/workspaces/current': { body: { activeWorkspaceId: 'ws-1' } },
      'billing/preflight': {
        body: {
          balanceUsd: '0.75',
          codingPlan: { eligible: true, tier: 'go', windows: [windowRow(18000, '1', '4', '3')] },
        },
      },
      'wallet/balance': { status: 500, body: { error: 'boom' } },
    })

    const snapshot = await readControlKeyUsage(key, undefined)

    expect(snapshot.windows).toHaveLength(1)
    expect(snapshot.wallet?.balanceUsd).toBe('0.75')
  })
})
