/**
 * Quota through the OpenDesign control credential.
 *
 * The account-side console accepts two credential shapes, both held in the DSH
 * credential reference `OPENDESIGN_CONTROL_KEY`:
 *
 * - a browser request Cookie, used with `billing/coding-plan-usage`; or
 * - a control key (`vela_ctrl_…`), used with `billing/preflight` and the
 *   `x-vela-workspace-id` header.
 *
 * An inference API key (`sk-amr-…`) cannot read quota and is rejected here
 * rather than sent upstream. Workspace discovery uses `workspaces/current`, so
 * a credential alone is enough to show the composer pill.
 *
 * Everything is read-only. Failures become an `error` snapshot, never a throw.
 *
 * @module dsh-opendesign-go/control-key-usage
 */
import { CONSOLE_BASE_URL } from './usage.ts'
import { percentUsedOf } from './usage-contract.ts'
import type { QuotaWindow, UsageSnapshot, WalletSnapshot } from './usage-contract.ts'

/** DSH credential reference holding the console Cookie or control key. */
export const CONTROL_KEY_REF = 'OPENDESIGN_CONTROL_KEY'

/** Normalized quota credential: a browser Cookie or a control key. */
export type QuotaCredential =
  | { readonly kind: 'cookie', readonly cookie: string }
  | { readonly kind: 'control-key', readonly key: string }

/** Workspace ids the console actually issues (slug-like, bounded length). */
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/

/**
 * Turn a stored credential into the shape the console expects.
 *
 * Accepts a full `Cookie:` header, a bare cookie pair string, a control key
 * with or without a `Bearer ` prefix. An inference key is refused: it is a
 * different credential class and the console answers 401 for it.
 * @param raw - credential value from the DSH credential store or environment.
 * @returns the normalized credential, or undefined when unusable.
 */
export function normalizeQuotaCredential(raw: string | undefined): QuotaCredential | undefined {
  if (typeof raw !== 'string') return undefined
  const value = raw.trim()
  if (value.length === 0 || value.length > 16_384 || /[\r\n\x00-\x1f\x7f]/.test(value)) return undefined
  const bearer = /^bearer\s+(.+)$/iu.exec(value)
  const token = bearer === null ? value : bearer[1]!.trim()
  if (/^sk-amr-/iu.test(token)) return undefined
  if (token.startsWith('vela_ctrl_')) {
    return token.length >= 16 && !/\s/u.test(token) ? { kind: 'control-key', key: token } : undefined
  }
  const cookie = value.replace(/^cookie:\s*/iu, '').trim()
  return cookie.includes('=') ? { kind: 'cookie', cookie } : undefined
}

/** Read a string or finite number as a decimal string. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value.length > 0) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** Narrow an unknown JSON value to a record. */
function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Normalize one console window; invalid rows are dropped rather than zeroed. */
function windowOf(raw: unknown, asOf: string): QuotaWindow | undefined {
  const row = recordOf(raw)
  const duration = typeof row.durationSeconds === 'number' && Number.isFinite(row.durationSeconds)
    ? row.durationSeconds
    : undefined
  const used = textOf(row.usedCredits)
  const limit = textOf(row.limitCredits)
  const remaining = textOf(row.remainingCredits)
  if (duration === undefined || duration <= 0 || used === undefined || limit === undefined || remaining === undefined) {
    return undefined
  }
  return {
    status: 'ok',
    durationSeconds: duration,
    usedCredits: used,
    limitCredits: limit,
    remainingCredits: remaining,
    percentUsed: percentUsedOf(used, limit),
    resetsAt: textOf(row.resetsAt) ?? asOf,
  }
}

/** Collect usable windows, shortest first. */
function windowsOf(raw: unknown, asOf: string): QuotaWindow[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((row) => windowOf(row, asOf))
    .filter((row): row is QuotaWindow => row !== undefined)
    .sort((a, b) => a.durationSeconds - b.durationSeconds)
}

/** One console GET, classified without throwing. */
type ConsoleRead = { readonly ok: true, readonly value: unknown } | { readonly ok: false, readonly error: string }

/**
 * Issue one console GET and decode JSON.
 * @param fetchImpl - fetch implementation, injected for tests.
 * @param url - absolute URL.
 * @param headers - credential and scope headers.
 * @returns decoded JSON or a classified error string.
 */
async function getJson(fetchImpl: typeof fetch, url: string, headers: Record<string, string>): Promise<ConsoleRead> {
  try {
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { accept: 'application/json', ...headers },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) {
      try { await response.body?.cancel?.() } catch { /* the status is the answer */ }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, error: '控制台凭据已失效或无权访问该工作区（OPENDESIGN_CONTROL_KEY）' }
      }
      return { ok: false, error: `控制台 HTTP ${response.status}` }
    }
    return { ok: true, value: await response.json() }
  } catch (error) {
    return { ok: false, error: `控制台请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

/** Build a failed snapshot. */
function failed(asOf: string, error: string): UsageSnapshot {
  return { asOf, tier: '', eligible: false, windows: [], error }
}

/**
 * Read quota with the stored Cookie or control key.
 *
 * The workspace comes from configuration when it is set; otherwise
 * `workspaces/current` resolves it, so a single credential is enough.
 * @param credentialRaw - stored Cookie, Cookie header, or `vela_ctrl_…` key.
 * @param workspaceId - configured workspace id, when the caller knows one.
 * @param fetchImpl - fetch implementation, injected for tests.
 * @returns one quota snapshot; failure is carried in `error`, never thrown.
 */
export async function readControlKeyUsage(
  credentialRaw: string | undefined,
  workspaceId?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<UsageSnapshot> {
  const asOf = new Date().toISOString()
  const credential = normalizeQuotaCredential(credentialRaw)
  if (credential === undefined) {
    return failed(
      asOf,
      '未找到可用的额度凭据（OPENDESIGN_CONTROL_KEY）：需要控制台网页请求的完整 Cookie 或 vela_ctrl_ 控制密钥；推理 API Key 不能查额度',
    )
  }
  const base = CONSOLE_BASE_URL.replace(/\/+$/u, '')
  const headers: Record<string, string> = credential.kind === 'cookie'
    ? {
        cookie: credential.cookie,
        origin: 'https://open-design.ai',
        referer: 'https://open-design.ai/cloud/dashboard',
      }
    : { authorization: `Bearer ${credential.key}` }

  let workspace = typeof workspaceId === 'string' && WORKSPACE_ID.test(workspaceId.trim())
    ? workspaceId.trim()
    : ''
  if (workspace.length === 0) {
    const current = await getJson(fetchImpl, `${base}/workspaces/current`, headers)
    if (!current.ok) return failed(asOf, current.error)
    const row = recordOf(current.value)
    const id = textOf(row.activeWorkspaceId) ?? textOf(row.workspaceId)
    if (id === undefined || !WORKSPACE_ID.test(id)) {
      return failed(asOf, '未能取得 OpenDesign 当前工作区 ID')
    }
    workspace = id
  }

  const scope = `/workspaces/${encodeURIComponent(workspace)}`
  const cookieMode = credential.kind === 'cookie'
  const usageUrl = cookieMode ? `${scope}/billing/coding-plan-usage` : `${scope}/billing/preflight`
  const usageHeaders = cookieMode ? headers : { ...headers, 'x-vela-workspace-id': workspace }
  const walletUrl = cookieMode
    ? `/billing/summary?timeZone=${encodeURIComponent('Asia/Shanghai')}`
    : `${scope}/wallet/balance`

  const [usage, wallet] = await Promise.all([
    getJson(fetchImpl, `${base}${usageUrl}`, usageHeaders),
    getJson(fetchImpl, `${base}${walletUrl}`, usageHeaders),
  ])
  if (!usage.ok) return failed(asOf, usage.error)

  const outer = recordOf(usage.value)
  // `billing/preflight` nests the same window payload under `codingPlan`.
  const plan = cookieMode ? outer : recordOf(outer.codingPlan ?? outer)
  const windows = windowsOf(plan.windows, asOf)
  if (windows.length === 0) {
    const eligible = plan.eligible ?? outer.eligible
    return failed(asOf, eligible === false ? '当前账户没有生效的订阅套餐' : '控制台没有返回可用的额度窗口')
  }
  const tier = textOf(plan.tier) ?? textOf(outer.tier) ?? ''
  const eligible = plan.eligible === false || outer.eligible === false ? false : true

  let walletSnapshot: WalletSnapshot | undefined
  let creditsPerUsd: number | undefined
  if (wallet.ok) {
    const row = recordOf(wallet.value)
    if (cookieMode) {
      const balance = textOf(row.balanceUsd) ?? textOf(row.totalAvailableCreditsUsd)
      const periodEnd = textOf(row.subscriptionCurrentPeriodEnd)
      if (balance !== undefined) {
        walletSnapshot = {
          balanceUsd: balance,
          ...(periodEnd === undefined ? {} : { subscriptionPeriodEnd: periodEnd }),
        }
      }
      if (typeof row.creditsPerUsd === 'number' && Number.isFinite(row.creditsPerUsd) && row.creditsPerUsd > 0) {
        creditsPerUsd = row.creditsPerUsd
      }
    } else {
      const balance = textOf(row.balanceUsd)
      if (balance !== undefined) walletSnapshot = { balanceUsd: balance }
    }
  }
  // Preflight also reports the wallet balance; use it only when the wallet call failed.
  if (walletSnapshot === undefined && !cookieMode) {
    const fallback = textOf(outer.balanceUsd)
    if (fallback !== undefined) walletSnapshot = { balanceUsd: fallback }
  }

  return {
    asOf,
    tier,
    eligible,
    windows,
    ...(walletSnapshot === undefined ? {} : { wallet: walletSnapshot }),
    ...(creditsPerUsd === undefined ? {} : { creditsPerUsd }),
  }
}
