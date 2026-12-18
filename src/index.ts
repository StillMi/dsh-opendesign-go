/**
 * Dedicated OpenDesign Go adapter plugin.
 *
 * Registers one `dsh-opendesign-go` route whose catalog follows the Go plan's
 * Design Plan models, and resolves the API key per request through the
 * credentials seam, falling back to the process environment. The route
 * registers only while the plugin is enabled and its credential resolves, so a
 * keyless install never sits in a model picker pretending to be usable.
 *
 * M2 scope: one route, static catalog, Chat Completions streaming. The live
 * catalog, usage windows, accounts and the settings section arrive in later
 * milestones; nothing here is removed by them.
 *
 * @module dsh-opendesign-go
 */
import type { Context } from '@deepseek-ai/cordis'
import { launchEnvironmentOf } from '@deepseek-ai/dsh-launch-environment'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import { OpenDesignAdapter } from './adapter.ts'
import { assertUsableApiKey } from './api-key.ts'
import { Config, assertApiKeyEnv, assertBaseURL, readConfig } from './config.ts'
import type { LiveConfig } from './config.ts'
import { DISPLAY_NAME, PLUGIN_VERSION, PROVIDER_ID, SETTINGS_NAMESPACE } from './config-contract.ts'
import type { OpenDesignConfig } from './config-contract.ts'
import { GO_DESIGN_PLAN_MODELS, isImageModel, listSeedModels } from './catalog.ts'
import { fetchGatewayModels } from './catalog-fetch.ts'
import { accountsOf, assertAccounts } from './accounts.ts'
import { LedgerStore } from './ledger-store.ts'
import { costOf, summarize } from './usage-ledger.ts'
import { priceOf } from './pricing.ts'
import { locateVela } from './vela-locate.ts'
import { readVelaUsage } from './vela-billing.ts'
import { CONTROL_KEY_REF, readControlKeyUsage } from './control-key-usage.ts'
import { effectsOfVolatileUpdate, volatileFields } from './config-reactivity.ts'
import type { RouteDiagnostics } from './diagnostics.ts'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { join } from 'node:path'
import { parseRecoveredProviders, scanSessions } from './session-usage.ts'
import { nextRetries, readDue } from './quota-cadence.ts'
import { fetchLatestRelease, fetchLatestTag, snapshotOf } from './update-check.ts'
import { imageResolverOf } from './image-bytes.ts'
import type { AttachmentsSeam } from './image-bytes.ts'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { retainedReading } from './usage-contract.ts'
import type { UsageSnapshot } from './usage-contract.ts'

/** Failed attempts at the steady interval before the reads back off.
 *
 * Reaching the cap no longer stops the polling: it selects the first backoff
 * step, so a source that stays down still refreshes the card every hour. */
const MAX_USAGE_RETRIES = 6


/** How often a configuration change is noticed, in milliseconds.
 *
 * The config document has no change event, so this is a poll of an in-memory
 * object — cheap, but not free on a host that stays open for days. One second
 * still reads as instant when a user flips a switch. */
const FAST_WATCH_MS = 1_000

/** Steady-state quota read interval, in milliseconds.
 *
 * A read spawns the OpenDesign CLI twice and costs about 2.1s of wall time, so a
 * five-second cadence would keep a process running roughly 43% of the day for a
 * number nobody watches. The manual refresh covers the moment the user does care.
 */
const SLOW_POLL_MS = 60_000

/** Local usage report window: the trailing 30 days. */
const REPORT_WINDOW_MS = 30 * 24 * 60 * 60 * 1000

/**
 * How often one cached field may be written into the profile.
 *
 * Every `settings.update` makes the host lock the profile directory and rewrite
 * the whole composition document, which recomposes this plugin tree. At one
 * write per model call that is thousands of file locks a day, and a plugin
 * install that needs the same lock then waits — the failure this constant
 * exists to prevent. Five minutes still publishes the first change of any quiet
 * period immediately; a user watching the page never sees a stale number for
 * more than one poll.
 *
 * The alternative the report deserves — publish only while the page is open —
 * is not reachable here: the only channel from the client to the host is the
 * config document itself, so asking "is the page open?" would cost the very
 * write being avoided.
 */
const PUBLISH_MIN_INTERVAL_MS = 5 * 60 * 1000

/**
 * How long to wait before republishing a cached field the host refused.
 *
 * A refusal is nearly always the profile's writer lock being held by someone
 * else — the App rewriting its own composition, or a plugin install — and the
 * host gives up on the lock after two seconds. Waiting longer than that lets the
 * other writer finish; three attempts over roughly 45 seconds covers a slow
 * install while keeping a profile that genuinely cannot be written to three log
 * lines instead of a spin.
 */
const CACHE_RETRY_MS = [3_000, 12_000, 30_000] as const

/**
 * How long to wait before asking both version sources a second time.
 *
 * The startup check runs while the Host is still opening its own profile. A
 * start observed on 2026-11-08 lost both requests to their deadline there, while
 * the same machine answered them in 0.4 s and 2.1 s a minute later. Retrying once
 * turns "could not check" into a real answer on exactly those starts; a second
 * miss is then taken as the truth until the next restart.
 */
const VERSION_RECHECK_MS = 60_000
import { fieldWriterOf, installHostSettings } from './host-settings.ts'
import { createCacheRetry } from './cache-retry.ts'
import type { CacheSnapshot } from './cache-retry.ts'
import {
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
} from './cache-fingerprint.ts'
import { createThrottle, systemClock } from './throttle.ts'
import { OpenDesignUsageService } from './usage.ts'
import { DEFAULT_SESSION_REF } from './config-contract.ts'
import { IMAGE_TOOL_NAME } from './image-tool.ts'
import { registerImageTool } from './image-tool-register.ts'

/** Plugin module name; stable, and declared in dsh-plugin.naming.json. */
export const name = 'llm-opendesign-go'

/** The adapter needs the LLM registry to exist before it can register a route. */
export const inject = ['llm']

/** Settings namespace this plugin will install from M4. */
export const NS = SETTINGS_NAMESPACE

export { OpenDesignAdapter } from './adapter.ts'
export { DEFAULT_API_KEY_ENV, DEFAULT_BASE_URL, DISPLAY_NAME, PROVIDER_ID, SETTINGS_NAMESPACE } from './config-contract.ts'
export type { OpenDesignAccount, OpenDesignConfig } from './config-contract.ts'
export { GO_DESIGN_PLAN_MODELS, listSeedModels } from './catalog.ts'
export { OpenDesignUsageService, CONSOLE_BASE_URL } from './usage.ts'
export { percentUsedOf, windowLabel } from './usage-contract.ts'
export type { QuotaWindow, UsageSnapshot, WalletSnapshot } from './usage-contract.ts'
export { Config, PlainConfig, assertApiKeyEnv, assertBaseURL, readConfig } from './config.ts'

/**
 * Mount the plugin for one composition entry.
 * @param ctx - Cordis context carrying the LLM registry.
 * @param raw - composition-entry config, or the Loader's live references.
 */
export function apply(ctx: Context, raw?: Partial<OpenDesignConfig> | LiveConfig): void {
  const config = raw !== undefined && typeof (raw as LiveConfig).enabled === 'object'
    ? (raw as LiveConfig)
    : Config(raw as Partial<OpenDesignConfig> | undefined)
  const current = (): OpenDesignConfig => readConfig(config as LiveConfig)

  /**
   * Resolve one credential reference through the mounted credentials service.
   *
   * Captured from the `ctx.inject(['credentials'])` scope once it exists: a
   * service is only readable on a context that declared it, and `ctx.get` on
   * the outer context answers undefined even while a credential is stored.
   * Falls back to the launch environment for hosts without that service.
   */
  let connectedCredentialResolver: ((ref: string) => Promise<string | undefined>) | undefined
  const resolveCredentialValue = async (ref: string): Promise<string | undefined> => {
    let hit: string | undefined
    if (connectedCredentialResolver !== undefined) {
      hit = await connectedCredentialResolver(ref)
    } else {
      const credentials = ctx.get('credentials')
      hit = credentials !== undefined
        ? (await credentials.resolve(credentialRef(ref)))?.value
        : launchEnvironmentOf(ctx).get(ref)?.value
    }
    const value = hit?.trim()
    return value !== undefined && value.length > 0 ? value : undefined
  }

  /**
   * The workspace id configured for one account, if any.
   *
   * The console channel can discover the current workspace by itself, so an
   * empty answer is not an error any more — it only means "ask the console".
   */
  const workspaceOfAccount = (config: OpenDesignConfig, accountRef: string): string | undefined => {
    const account = config.accounts?.find((row) => row.apiKeyEnv === accountRef)
    const workspace = account?.workspaceId ?? (accountRef === config.apiKeyEnv ? config.workspaceId : '')
    return workspace !== undefined && workspace.length > 0 ? workspace : undefined
  }

  // A self-contained misconfiguration fails at load, naming the field that is
  // wrong, instead of surfacing as a confusing failure at first request.
  const initial = current()
  assertBaseURL(initial.baseURL)
  assertApiKeyEnv(initial.apiKeyEnv)
  // A malformed account list would resolve to a surprising reference at
  // request time, so it fails here with a message naming the problem.
  assertAccounts(initial.accounts, initial.apiKeyEnv)
  ctx.logger.info('llm-opendesign-go: mounted')
  installHostSettings(ctx)

  /**
   * Retries for the two cached fields that are written once per change.
   *
   * The other two cached fields — the quota reading and the usage report — are
   * republished by a timer, so a refused write heals on the next poll. These two
   * are not: nothing touches them again until the facts move, so a refusal has
   * to be retried here or the page keeps the value it happened to see at boot.
   */
  const diagnosticsRetry = createCacheRetry({
    delays: CACHE_RETRY_MS,
    initialFingerprint: initialDiagnosticsFingerprint(initial.diagnosticsJson),
    onRetry: (delayMs, attempt) => {
      ctx.logger.info(`llm-opendesign-go: retrying diagnosticsJson in ${delayMs}ms (attempt ${attempt})`)
    },
    onGiveUp: (attempts) => {
      ctx.logger.warn(`llm-opendesign-go: diagnosticsJson is still not cached after ${attempts} attempts`)
    },
  })
  const updateRetry = createCacheRetry({
    delays: CACHE_RETRY_MS,
    initialFingerprint: initialUpdateFingerprint(initial.updateJson, PLUGIN_VERSION),
    onRetry: (delayMs, attempt) => {
      ctx.logger.info(`llm-opendesign-go: retrying updateJson in ${delayMs}ms (attempt ${attempt})`)
    },
    onGiveUp: (attempts) => {
      ctx.logger.warn(`llm-opendesign-go: updateJson is still not cached after ${attempts} attempts`)
    },
  })
  const catalogRetry = createCacheRetry({
    delays: CACHE_RETRY_MS,
    initialFingerprint: initialCatalogFingerprint(initial.catalogJson),
    onRetry: (delayMs, attempt) => {
      ctx.logger.info(`llm-opendesign-go: retrying catalogJson in ${delayMs}ms (attempt ${attempt})`)
    },
    onGiveUp: (attempts) => {
      ctx.logger.warn(`llm-opendesign-go: catalogJson is still not cached after ${attempts} attempts`)
    },
  })
  ctx.effect(() => () => {
    diagnosticsRetry.dispose()
    updateRetry.dispose()
    catalogRetry.dispose()
  })

  // The quota channel is off until the user stores a console session reference:
  // it reads account state far beyond inference, so it is opt-in by design.
  const usage = new OpenDesignUsageService({
    resolveSession: async () => {
      const ref = current().sessionRef
      if (ref.length === 0) return undefined
      // Honour the configured reference, not just the historical constant.
      return await resolveCredentialValue(ref)
    },
    workspaceOf: (accountRef) => workspaceOfAccount(current(), accountRef),
    activeRef: () => current().apiKeyEnv,
  })
  // Publish the service for other plugins and the page. `provide` must come
  // first: `ctx.set` throws without it, and a throw inside `apply` aborts this
  // entry's activation — which silently removes the plugin from the settings
  // service's `describe()` and leaves its page stuck on "unavailable".
  ctx.provide('openDesignGoUsage')
  ctx.set('openDesignGoUsage', usage)

  /**
   * Publish a quota reading at most once per throttle interval.
   *
   * Two mechanisms cooperate. The throttle bounds how often a *reading* costs a
   * profile write; the writer's own value check skips the write when the reading
   * is identical anyway. Readings carry a fresh `asOf`, so the value check alone
   * would never fire — the throttle is what keeps a 60-second poll from becoming
   * 1,440 profile-level file locks a day.
   */
  let pendingUsage: UsageSnapshot | undefined
  /** Whether an explicit user refresh requested writing even when quota facts are unchanged. */
  let pendingUsageForce = false
  /** Last quota facts known to be persisted in `cordis.patch.yml` (excluding timestamps). */
  let lastPublishedUsageFingerprint = initialUsageFingerprint(initial.usageJson)
  /** Most recent reading that carried numbers, and the source it belongs to. */
  let lastGoodUsage: { readonly source: string, readonly snapshot: UsageSnapshot } | undefined

  /**
   * Which subscription a reading describes.
   *
   * A failure keeps the previous numbers, and those numbers belong to one
   * account's plan: after switching account, console session or workspace, the
   * retained bars would be somebody else's. This key is what the merge checks,
   * so a configuration change starts from an empty card rather than a stale one
   * that looks current.
   * @param config - configuration the read was taken under.
   * @returns a stable string for the account inputs that decide the read.
   */
  const usageSource = (config: OpenDesignConfig): string => [
    String(config.useVelaCredential),
    config.sessionRef,
    config.workspaceId,
    config.apiKeyEnv,
    ...(config.accounts ?? []).map((account) => `${account.apiKeyEnv}:${account.workspaceId ?? ''}`),
  ].join('|')

  const usageThrottle = createThrottle({
    intervalMs: PUBLISH_MIN_INTERVAL_MS,
    clock: systemClock,
    publish: () => {
      const snapshot = pendingUsage
      const force = pendingUsageForce
      if (snapshot === undefined) return
      pendingUsage = undefined
      pendingUsageForce = false
      const fingerprint = usageFactsFingerprint(snapshot)
      if (!force && fingerprint === lastPublishedUsageFingerprint) return
      const write = fieldWriterOf(ctx)
      if (write === undefined) {
        return
      }
      // Refusals are left to the next poll: this field is republished by the
      // quota timer, so a missed write costs one interval rather than sticking.
      void write('usageJson', JSON.stringify(snapshot)).then((stored) => {
        if (stored) lastPublishedUsageFingerprint = fingerprint
      }, () => {
      })
    },
  })
  ctx.effect(() => () => { usageThrottle.dispose() })

  /** A reading that answered with numbers is final; anything else may recover. */
  const usable = (snapshot: UsageSnapshot | undefined): boolean =>
    snapshot !== undefined && snapshot.error === undefined && snapshot.windows.length > 0

  /**
   * Read the quota channel and publish the result into the config document,
   * which is the channel the page already receives.
   *
   * Two sources, chosen by configuration. The `vela` path reuses the OpenDesign
   * app's own login and needs nothing from the user; the console-session path is
   * the older one and stays available for anyone who prefers it.
   *
   * A failure is published too, so the page can say why the numbers stopped
   * moving. It keeps the last usable reading instead of replacing it: one failed
   * attempt should cost the user a stale timestamp and an explanation, not the
   * bars themselves.
   * @param options - `force` publishes this reading regardless of the throttle,
   * used when the user pressed refresh and is waiting on the result.
   * @returns the reading, published or not.
   */
  /**
   * Read one quota snapshot from whichever source the configuration offers.
   *
   * Sources are tried in order and the first usable reading wins: `vela` (when
   * selected), the configured console session reference, then the standard
   * control credential (`OPENDESIGN_CONTROL_KEY`: browser Cookie or
   * `vela_ctrl_…` key). The last source is what keeps the composer pill working
   * for a user who never installed the OpenDesign desktop app.
   */
  const readQuotaSnapshot = async (config: OpenDesignConfig): Promise<UsageSnapshot> => {
    const errors: string[] = []
    if (config.useVelaCredential) {
      const vela = locateVela()
      if (vela === undefined) {
        errors.push(`未找到 vela 命令行（OpenDesign 桌面端未安装；LOCALAPPDATA=${process.env.LOCALAPPDATA ?? 'unset'}）`)
      } else {
        ctx.logger.info(`llm-opendesign-go: reading quota via vela (${vela.via}) ${vela.path}`)
        const snapshot = await readVelaUsage(vela.path, config.workspaceId)
        if (usable(snapshot)) return snapshot
        errors.push(snapshot.error ?? 'vela 未返回可用的额度窗口')
      }
    }
    if (config.sessionRef.length > 0) {
      const snapshot = await usage.read()
      if (usable(snapshot)) return snapshot
      errors.push(snapshot.error ?? '控制台会话未返回可用的额度窗口')
    }
    const control = await resolveCredentialValue(CONTROL_KEY_REF).catch(() => undefined)
    if (control !== undefined) {
      const snapshot = await readControlKeyUsage(control, workspaceOfAccount(config, config.apiKeyEnv))
      if (usable(snapshot)) return snapshot
      errors.push(snapshot.error ?? '额度凭据未返回可用的额度窗口')
    } else if (!config.useVelaCredential && config.sessionRef.length === 0) {
      errors.push(
        '未配置额度凭据：请把 OpenDesign 控制台网页请求的完整 Cookie 或 vela_ctrl_ 控制密钥存入 DSH 凭据 '
        + `${CONTROL_KEY_REF}，或安装并登录 OpenDesign 桌面端后开启「使用本机 OpenDesign 的登录凭证」`,
      )
    }
    return {
      asOf: new Date().toISOString(),
      tier: '',
      eligible: false,
      windows: [],
      error: errors.join('；') || '额度来源未配置',
    }
  }

  /**
   * Hard ceiling for one quota read.
   *
   * Every source already bounds itself (fetch 15 s, vela 15 s per call), but a
   * read must also survive a credential lookup or a transport path that never
   * settles: the refresh button and the scheduler wait on the whole promise, so
   * an unbounded read is the "读取中… forever" failure.
   */
  const QUOTA_READ_DEADLINE_MS = 20_000

  /** One shared read, so a hung source cannot pile up one promise per tick. */
  let quotaReadInflight: Promise<UsageSnapshot> | undefined

  /** Read quota, sharing an in-flight attempt and resolving by the deadline. */
  const readQuota = (config: OpenDesignConfig): Promise<UsageSnapshot> => {
    if (quotaReadInflight === undefined) {
      quotaReadInflight = readQuotaSnapshot(config).finally(() => { quotaReadInflight = undefined })
    }
    const pending = quotaReadInflight
    return new Promise<UsageSnapshot>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined
      const finish = (snapshot: UsageSnapshot): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        resolve(snapshot)
      }
      timer = setTimeout(() => {
        finish({
          asOf: new Date().toISOString(),
          tier: '',
          eligible: false,
          windows: [],
          error: `额度读取超时（${QUOTA_READ_DEADLINE_MS / 1000} 秒），请检查网络后重试`,
        })
      }, QUOTA_READ_DEADLINE_MS)
      pending.then(finish, (error: unknown) => finish({
        asOf: new Date().toISOString(),
        tier: '',
        eligible: false,
        windows: [],
        error: `额度读取失败：${error instanceof Error ? error.message : String(error)}`,
      }))
    })
  }

  const refreshUsage = async (
    options: { force?: boolean, forceWrite?: boolean } = {},
  ): Promise<UsageSnapshot | undefined> => {
    const config = current()
    const startedAt = Date.now()
    let snapshot = await readQuota(config)
    if (usable(snapshot)) {
      lastGoodUsage = { source: usageSource(config), snapshot }
    } else if (lastGoodUsage !== undefined && lastGoodUsage.source === usageSource(config)) {
      // Publish what was last known to be true. The page renders this as
      // "部分数据缺失" with the older `asOf`, and the composer pill adds that the
      // figures predate the failure — both states exist in the page for exactly
      // this case, which the empty replacement used to skip.
      snapshot = retainedReading(lastGoodUsage.snapshot, snapshot)
    }
    // `asOf` says when the numbers were read; this says when a read last
    // finished. They differ when a failure kept the previous numbers, and the
    // page settles its refresh button on this one.
    snapshot = { ...snapshot, attemptedAt: new Date().toISOString() }
    const forceThrottle = options.force === true || options.forceWrite === true
    const forceWrite = options.forceWrite === true
    const fingerprint = usageFactsFingerprint(snapshot)
    // Skip profile writes on steady-state polls (and startup credential mount)
    // whose quota facts did not move; explicit manual refreshes (`forceWrite`)
    // still publish immediately so `attemptedAt` advances and clears the spinner.
    if (forceWrite || pendingUsageForce || fingerprint !== lastPublishedUsageFingerprint) {
      pendingUsage = snapshot
      pendingUsageForce = pendingUsageForce || forceWrite
      usageThrottle.request(forceThrottle)
    }
    ctx.logger.info(`llm-opendesign-go: quota ${usage.describe(snapshot)}`)
    return snapshot
  }

  /** Whether this configuration asks for a quota read at all. */
  const wantsUsage = (): boolean => current().enabled

  /**
   * Refresh the quota reading, replacing what is stored.
   *
   * The outcome is returned so the caller can tell a usable reading from a
   * failed one: a startup attempt can lose a race against the settings service
   * or the CLI probe, and treating that as success would leave the bar empty
   * for the whole session.
   * @param options - `force` publishes immediately when facts moved instead of
   * waiting out the publish throttle; `forceWrite` also writes when facts are
   * unchanged, used when the user clicked refresh and is waiting on `attemptedAt`.
   * @returns the reading, when one was attempted.
   */
  const refreshIfConfigured = async (
    options: { force?: boolean, forceWrite?: boolean } = {},
  ): Promise<UsageSnapshot | undefined> => {
    if (!wantsUsage()) return undefined
    try {
      return await refreshUsage(options)
    } catch (error) {
      ctx.logger.warn(`llm-opendesign-go: quota refresh failed (${String(error)})`)
      return undefined
    }
  }

  void refreshIfConfigured()

  /** How often the gateway model catalog is re-read while the plugin runs. */
  const CATALOG_REFRESH_MS = 30 * 60_000

  /** One shared catalog fetch, so a burst of triggers costs one request. */
  let catalogInflight: Promise<void> | undefined
  /** When the last catalog read started; drives the periodic refresh. */
  let catalogFetchedAt = 0

  /**
   * Tell DSH 0.3 clients to reload `listModels()` for this provider.
   *
   * 0.3 caches the model catalog in the client and only reloads it on an
   * invalidation event. The event is unknown to older hosts, where emitting it
   * simply reaches no listener.
   */
  const emitModelsUpdated = (): void => {
    try {
      const emitter = ctx as unknown as { emit(event: string, ...args: unknown[]): unknown }
      emitter.emit('llm/models-updated', PROVIDER_ID)
    } catch (error: unknown) {
      ctx.logger.warn(`llm-opendesign-go: could not announce the model catalog change (${String(error)})`)
    }
  }

  /**
   * Read which models this account may use and publish the answer.
   *
   * `GET {baseURL}/models` answers per entitlement, which is the only way a Plus
   * or Pro subscriber sees the models their tier pays for without this plugin
   * shipping a table per tier. A failed read falls back to the bundled Go list
   * so the picker is never empty, and records why so the page can say it.
   *
   * The write fingerprint excludes `asOf`: an unchanged catalog costs no profile
   * rewrite even though the poll repeats, and a changed one is announced to the
   * client after it lands.
   * @param ref - credential reference of the account to ask as.
   */
  const publishCatalog = async (ref: string): Promise<void> => {
    const write = fieldWriterOf(ctx)
    if (write === undefined) return
    const baseURL = current().baseURL
    const key = await resolveCredentialValue(ref)
      .then((value) => value === undefined ? undefined : assertUsableApiKey(value, name, ref))
      .catch(() => undefined)
    // No key means the route is not registered either; writing a fallback
    // snapshot here would claim a catalog for a route that cannot serve it.
    if (key === undefined) return
    const entries = await fetchGatewayModels(baseURL, key)
    const asOf = new Date().toISOString()
    // The gateway mixes chat models with image-generation models, and the two
    // are served by different endpoints, so the snapshot records which is which.
    // An id the gateway did not describe is classified from the known-id table;
    // a declared modality always wins.
    const split = entries === undefined
      ? { ids: GO_DESIGN_PLAN_MODELS.map((model) => model.id), imageIds: [] as string[] }
      : {
        ids: entries.map((entry) => entry.id),
        imageIds: entries
          .filter((entry) => isImageModel(entry.id, entry.outputModalities))
          .map((entry) => entry.id),
      }
    const payload = entries === undefined
      ? {
        asOf,
        source: 'fallback' as const,
        ids: split.ids,
        error: '未能读取网关模型目录，正在显示内置的 Go 套餐列表',
      }
      : { asOf, source: 'gateway' as const, ids: split.ids, ...(split.imageIds.length === 0 ? {} : { imageIds: split.imageIds }) }
    ctx.logger.info(
      `llm-opendesign-go: catalog ${payload.source} (${split.ids.length} models, ${split.imageIds.length} image)`,
    )
    const facts = catalogFactsFingerprint({
      source: payload.source,
      ids: split.ids,
      imageIds: split.imageIds,
    })
    const json = JSON.stringify(payload)
    void catalogRetry.publish(
      () => ({ fingerprint: facts, json }),
      (value) => write('catalogJson', value),
    ).then((stored) => {
      if (stored) emitModelsUpdated()
    })
  }

  /**
   * Ask the gateway for the model catalog, sharing one in-flight request.
   * @param ref - credential reference to ask as; defaults to the selected account.
   */
  const refreshCatalog = (ref?: string): Promise<void> => {
    if (catalogInflight !== undefined) return catalogInflight
    catalogFetchedAt = Date.now()
    const config = current()
    const target = ref ?? (config.autoSwitch ? accountsOf(config)[0]?.apiKeyEnv : undefined) ?? config.apiKeyEnv
    const run = publishCatalog(target)
      .catch((error: unknown) => {
        ctx.logger.warn(`llm-opendesign-go: catalog refresh failed (${String(error)})`)
      })
      .finally(() => {
        if (catalogInflight === run) catalogInflight = undefined
      })
    catalogInflight = run
    return run
  }

  /** Refresh the catalog once the periodic budget has elapsed. */
  const maybeRefreshCatalog = (): void => {
    if (catalogInflight !== undefined) return
    if (Date.now() - catalogFetchedAt < CATALOG_REFRESH_MS) return
    void refreshCatalog()
  }

  // One registry read per start, and one more a minute later when the first
  // misses. Both sources are written whenever they answer, even when neither is
  // newer: the settings page shows what each source last reported, and "did not
  // answer" has to stay distinguishable from "no update".
  let versionRetryTimer: ReturnType<typeof setTimeout> | undefined
  let versionCheckDisposed = false
  ctx.effect(() => () => {
    versionCheckDisposed = true
    if (versionRetryTimer !== undefined) clearTimeout(versionRetryTimer)
  })

  /** Read both versions, record the snapshot, and report whether both answered. */
  const checkVersions = async (): Promise<boolean> => {
    const started = Date.now()
    const [release, tag] = await Promise.all([fetchLatestRelease(), fetchLatestTag()])
    // Logged every time. The fetch helpers swallow failures on purpose — a miss
    // says nothing about whether inference works — but a swallowed failure in
    // the only source of this number leaves the page saying "unknown" with no way
    // to tell a deadline from an HTTP status.
    ctx.logger.info(
      `llm-opendesign-go: version check npm=${release?.version ?? 'miss'} github=${tag ?? 'miss'} (${Date.now() - started}ms)`,
    )
    const write = fieldWriterOf(ctx)
    if (write !== undefined) {
      const json = snapshotOf(release, tag)
      const fingerprint = updateFactsFingerprint({
        current: PLUGIN_VERSION,
        npm: release?.version,
        github: tag,
      })
      // This runs at most twice per start, so a refused write would leave the
      // page with no snapshot at all until the next restart — the one case where
      // a retry is worth more than the lock it costs.
      void updateRetry.publish(
        () => ({ fingerprint, json }),
        (value) => write('updateJson', value),
      )
    }
    return release !== undefined && tag !== undefined
  }

  void (async () => {
    if (await checkVersions() || versionCheckDisposed) return
    versionRetryTimer = setTimeout(() => {
      if (!versionCheckDisposed) void checkVersions()
    }, VERSION_RECHECK_MS)
    versionRetryTimer.unref?.()
  })()

  /**
   * Bumped when a quota credential is rewritten, so the next tick re-reads.
   *
   * A credential update is not visible in the config document (credentials live
   * in their own store), so without this the bar would wait out the current
   * backoff before noticing the fix.
   */
  let credentialEpoch = 0

  /** Configuration inputs that call for a fresh reading. */
  const quotaKey = (config: OpenDesignConfig): string => [
    String(config.useVelaCredential),
    config.sessionRef,
    config.workspaceId,
    config.refreshNonce,
    config.apiKeyEnv,
    String(config.enabled),
    String(credentialEpoch),
    ...(config.accounts ?? []).map((account) => `${account.apiKeyEnv}:${account.workspaceId ?? ''}`),
  ].join('|')
  /** Config fields that change which quota source is read or force a re-read. */
  const QUOTA_FIELDS = new Set([
    'refreshNonce', 'useVelaCredential', 'sessionRef', 'workspaceId',
    'apiKeyEnv', 'accounts', 'autoSwitch', 'enabled',
  ])
  let lastUsageKey = quotaKey(current())
  let lastRefreshNonce = current().refreshNonce
  let retries = 0
  // Timestamp of the previous attempt, which the backoff measures against.
  // Negative infinity because nothing has been tried yet on the first tick.
  let lastAttemptAt = Number.NEGATIVE_INFINITY
  /** Read once, recording whether the result was usable. */
  const tick = (force: boolean): void => {
    const config = current()
    const key = quotaKey(config)
    const changed = key !== lastUsageKey
    const nonceChanged = config.refreshNonce !== lastRefreshNonce
    if (changed) {
      lastUsageKey = key
      retries = 0
    }
    if (nonceChanged) {
      lastRefreshNonce = config.refreshNonce
    }
    if (!force && !readDue({
      changed,
      retries,
      maxRetries: MAX_USAGE_RETRIES,
      wantsUsage: wantsUsage(),
      sinceLastAttemptMs: Date.now() - lastAttemptAt,
    })) return
    if (!changed) retries += 1
    lastAttemptAt = Date.now()
    // A configuration change publishes immediately when facts differ; an explicit
    // refresh button click (`refreshNonce`) also writes unchanged facts so
    // `attemptedAt` advances and clears the button spinner.
    void refreshIfConfigured({ force: changed, forceWrite: nonceChanged || force }).then((snapshot) => {
      retries = nextRetries(retries, usable(snapshot))
    })
  }

  ctx.effect(() => {
    // The config document has no change event on this host, so the same values
    // are compared on a timer. The watch polls an in-memory object while the
    // read spawns a CLI process, so watching faster than reading is what keeps a
    // flipped switch from feeling dead; steady-state reads stay once a minute.
    let timer: ReturnType<typeof setTimeout> | undefined
    const step = (): void => {
      // `tick` queues the read and returns; overlapping reads are already
      // collapsed inside refreshIfConfigured by the usage cache key.
      try {
        tick(false)
      } catch (error) {
        ctx.logger.warn(`llm-opendesign-go: quota tick failed (${String(error)})`)
      }
      try {
        // Model catalogs drift (new models appear, retired ones leave), so the
        // same minute timer refreshes them on a much slower cadence.
        maybeRefreshCatalog()
      } catch (error) {
        ctx.logger.warn(`llm-opendesign-go: catalog tick failed (${String(error)})`)
      }
      timer = setTimeout(step, SLOW_POLL_MS)
    }
    const watch = setInterval(() => {
      try {
        const config = current()
        if (quotaKey(config) === lastUsageKey) return
        // A change is the user waiting on a result: read now rather than at the
        // next scheduled tick.
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        step()
      } catch (error) {
        ctx.logger.warn(`llm-opendesign-go: quota watch failed (${String(error)})`)
      }
    }, FAST_WATCH_MS)
    timer = setTimeout(step, SLOW_POLL_MS)
    return () => {
      if (timer !== undefined) clearTimeout(timer)
      clearInterval(watch)
    }
  })

  // Local usage ledger: every request this plugin serves, priced with the public
  // list. It needs no credential and covers the question a user can act on —
  // which model on which key is spending what.
  const ledger = new LedgerStore(LedgerStore.pathIn(resolveDshHome()))

  /**
   * Spend from session logs that never passed this adapter.
   *
   * Computed once and cached: it walks every session log on disk (12 files and
   * several hundred megabytes of decompressed JSONL on this machine), so doing
   * it per report write would stall every request. History does not change
   * while the process runs — new calls are metered live — so one pass is enough.
   */
  let recoveredCache: { calls: number, costUsd: number, unpricedCalls: number, cacheReadTokens: number } | undefined
  let recoveredKey = ''
  const recoveredSpend = (): typeof recoveredCache => {
    // Off by default: the scan reads every session on the machine, so its total
    // includes traffic from other agents sharing the key and other workspaces.
    const config = current()
    if (!config.recoveredEnabled) return undefined
    // Re-scan when the provider list changes, since the cached total was
    // computed against the previous one.
    const key = config.recoveredProviders
    if (recoveredCache !== undefined && key === recoveredKey) return recoveredCache
    let calls = 0
    let costUsd = 0
    let unpricedCalls = 0
    let cacheReadTokens = 0
    try {
      const since = Date.now() - REPORT_WINDOW_MS
      const scan = {
        since,
        providers: parseRecoveredProviders(config.recoveredProviders),
      }
      for (const call of scanSessions(join(resolveDshHome(), 'sessions'), scan)) {
        const price = priceOf(call.model)
        if (price === undefined) {
          unpricedCalls += 1
          continue
        }
        calls += 1
        cacheReadTokens += call.cacheReadTokens
        costUsd += (call.inputTokens * price.input
          + call.outputTokens * price.output
          + call.cacheReadTokens * (price.cacheRead ?? price.input)) / 1_000_000
      }
    } catch (error) {
      ctx.logger.warn(`llm-opendesign-go: session history scan failed (${String(error)})`)
      return undefined
    }
    // Only cache a real result: caching an empty scan would hide history that a
    // later fix could recover.
    recoveredCache = { calls, costUsd, unpricedCalls, cacheReadTokens }
    recoveredKey = key
    return recoveredCache
  }

  /**
   * Publish the usage report at most once per throttle interval.
   *
   * The report is recomputed from the local ledger on every model call, but
   * writing it into the profile costs a profile-level file lock and a plugin-tree
   * recomposition — far more than a page that nobody is looking at is worth. The
   * burst behaviour still lands one write, so a single call updates the page.
   */
  /** Last usage report facts known to be persisted in `cordis.patch.yml`. */
  let lastPublishedReportFingerprint = initialReportFingerprint(initial.reportJson)
  const reportThrottle = createThrottle({
    intervalMs: PUBLISH_MIN_INTERVAL_MS,
    clock: systemClock,
    publish: () => {
      const write = fieldWriterOf(ctx)
      if (write === undefined) return
      const now = Date.now()
      const base = summarize(ledger.all(), now - REPORT_WINDOW_MS, now)
      const recovered = recoveredSpend()
      const report = recovered === undefined ? base : { ...base, recovered }
      const fingerprint = reportFactsFingerprint(report)
      if (fingerprint === lastPublishedReportFingerprint) return
      void write('reportJson', JSON.stringify(report)).then((stored) => {
        if (stored) lastPublishedReportFingerprint = fingerprint
      }, () => {
      })
    },
  })
  const publishReport = (): void => { reportThrottle.request() }
  ctx.effect(() => () => { reportThrottle.dispose() })
  const recordUsage = (call: { model: string, accountRef: string, usage: TokenUsage }): void => {
    const price = priceOf(call.model)
    ledger.record({
      at: Date.now(),
      model: call.model,
      accountRef: call.accountRef,
      inputTokens: call.usage.inputTokens,
      outputTokens: call.usage.outputTokens,
      cacheReadTokens: call.usage.cacheReadTokens ?? 0,
      cacheWriteTokens: call.usage.cacheWriteTokens ?? 0,
      costUsd: costOf(price, call.usage),
    })
    publishReport()
  }
  ctx.provide('openDesignGoUsageLedger')
  ctx.set('openDesignGoUsageLedger', { record: recordUsage, report: () => summarize(ledger.all(), Date.now() - REPORT_WINDOW_MS, Date.now()) })
  publishReport()

  /**
   * Resolve one account's key through the credentials seam, falling back to the
   * launch environment when the seam is not mounted yet.
   * @param ref - credential reference of the account to resolve.
   * @returns the usable key, or undefined when nothing is configured for it.
   */
  const resolveApiKey = async (ref: string): Promise<string | undefined> => {
    const hit = await resolveCredentialValue(ref)
    if (hit === undefined) return undefined
    return assertUsableApiKey(hit, name, ref)
  }

  let registration: AdapterRegistrationHandle | undefined
  let routeCheck = 0

  /**
   * The attachment store, resolved through its own injection scope.
   *
   * A service is only readable on a context that declared it: `ctx.get` on the
   * plugin's own context answers `undefined` even while the store is mounted.
   * Reading it there would make every image resolve to no bytes, and the request
   * would carry the text-only placeholder instead of the picture — which looks
   * exactly like a model that cannot see images, so the symptom points at the
   * model rather than at this lookup. Declaring the dependency fixes the lookup
   * for the whole dispatch path.
   */
  let attachments: AttachmentsSeam | undefined

  /**
   * Read one durable image's normalized bytes as an inline data URL.
   *
   * The store owns the normalized raster; nothing else can produce it, and the
   * harness keeps no copy in the request. Bytes are read synchronously because
   * projection is synchronous — these are small normalized rasters and this runs
   * once per image per request.
   * @param attachment - durable attachment reference from an image block.
   * @returns a data URL, or undefined when this route cannot supply bytes.
   */
  const imageDataUrl = imageResolverOf(
    () => attachments,
    (message) => { ctx.logger.warn(message) },
  )

  /**
   * Mount the image-bytes seam.
   *
   * Optional on purpose: a host without an attachment store still serves text
   * requests, and vetoing activation over it would turn a missing optional
   * service into a plugin that refuses to load. When it is absent, image blocks
   * fall back to their placeholder text and the model is told an image exists
   * rather than being handed nothing.
   */
  ctx.inject(['attachments'], (attachmentCtx) => {
    attachments = attachmentCtx.get('attachments') as AttachmentsSeam | undefined
    ctx.logger.info(
      `llm-opendesign-go: attachment store ${attachments === undefined ? 'absent; images project to text' : 'mounted'}`,
    )
  })

  /**
   * Mount the generation tool.
   *
   * Optional like the store: a host with no tool registry (a one-shot embedder)
   * still needs the chat route, and refusing to activate over a missing optional
   * service would turn an unused feature into a plugin that will not load.
   *
   * Registration is what makes an image model usable at all. Those ids cannot be
   * the route of a conversation turn — they answer with a picture and no text —
   * so the tool is the only way to call one, and the adapter refuses them by name
   * rather than letting the gateway report an unknown model.
   */
  ctx.inject(['tools'], (toolCtx) => {
    if (toolCtx.get('tools') === undefined) return
    toolCtx.effect(() => registerImageTool(toolCtx, {
      config: current,
      resolveApiKey,
      attachments: () => attachments,
    }), 'dsh-opendesign-go: image tool')
    ctx.logger.info(`llm-opendesign-go: image tool "${IMAGE_TOOL_NAME}" registered`)
  })

  const adapter = new OpenDesignAdapter({
    config: current,
    resolveApiKey,
    imageDataUrl,
    attachments: () => attachments,
    onAccountSettled: (ref) => {
      // Promote a fallback account only after it produced output. The write goes
      // through the same config field the page edits, so the ordering the user
      // sees always matches what the next request resolves.
      const config = current()
      if (config.apiKeyEnv === ref) return
      ctx.logger.info(`llm-opendesign-go: account settled on ${ref}`)
    },
    onUsage: recordUsage,
  })

  /**
   * Publish what the routing layer currently believes.
   *
   * The model picker shows nothing when the route is absent, and the reason can
   * be any of "disabled", "no credential", or "registration refused" — all of
   * which look identical in the UI. This makes the state visible instead.
   *
   * Only a change in what is being *said* is published. `syncRoute` runs on
   * every credential event and on every configuration change, so an
   * unconditional write here would mean a profile-level file lock — and a plugin
   * tree recomposition — for each of them, while the answer almost never moves.
   * The timestamp therefore follows the last real change rather than the last
   * call.
   *
   * Because nothing calls this again until the facts move, a refused write has
   * to be retried here: with the watermark advancing on the attempt rather than
   * on the result, one refusal at boot left the page reporting twelve declared
   * models while fourteen were registered, and no later event could repair it.
   * @param configured - whether the selected account's credential resolved.
   * @param triedRef - the reference that was resolved.
   * @param lastError - registration failure, when one occurred.
   */
  const publishDiagnostics = (configured: boolean, triedRef: string, lastError?: string): void => {
    const write = fieldWriterOf(ctx)
    if (write === undefined) return
    const snapshot = (): CacheSnapshot => {
      const payload: RouteDiagnostics = {
        registered: registration !== undefined,
        enabled: current().enabled,
        credentialResolved: configured,
        triedRef,
        ...(lastError === undefined ? {} : { lastError }),
        modelCount: listSeedModels(PROVIDER_ID).length,
        attachmentsMounted: attachments !== undefined,
        asOf: new Date().toISOString(),
      }
      return { fingerprint: diagnosticsFactsFingerprint(payload), json: JSON.stringify(payload) }
    }
    void diagnosticsRetry.publish(snapshot, (json) => write('diagnosticsJson', json))
  }

  /**
   * Add or withdraw the route so its presence always matches "enabled and
   * credential available". Nothing else is torn down with it: discovery and
   * (from M4) the settings section stay mounted so the page that owns the
   * switch remains reachable.
   * @param configured - whether the credential resolved.
   */
  const applyRoute = (configured: boolean, triedRef = ''): void => {
    const enabled = current().enabled
    if (configured && enabled && registration === undefined) {
      try {
        void refreshCatalog(triedRef.length > 0 ? triedRef : current().apiKeyEnv)
        registration = ctx.llm.registerAdapter([PROVIDER_ID], adapter)
        ctx.logger.info(`llm-opendesign-go: route "${PROVIDER_ID}" registered as ${DISPLAY_NAME}`)
        publishDiagnostics(configured, triedRef)
      } catch (error: unknown) {
        ctx.logger.error(`llm-opendesign-go: not registering "${PROVIDER_ID}" (${String(error)})`)
        publishDiagnostics(configured, triedRef, String(error))
      }
      return
    }
    if ((!configured || !enabled) && registration !== undefined) {
      registration()
      registration = undefined
      if (!enabled) ctx.logger.info('llm-opendesign-go: disabled by configuration; the route is withdrawn')
      publishDiagnostics(configured, triedRef)
      return
    }
    publishDiagnostics(configured, triedRef)
  }

  /** Credential resolver captured from the injected credentials scope. */
  let routeResolver: ((ref: string) => Promise<string | undefined>) | undefined

  const syncRoute = (
    resolve: (ref: string) => Promise<string | undefined> = routeResolver ?? resolveApiKey,
  ): void => {
    const check = ++routeCheck
    // The route's presence follows the selected account: with auto-switch on,
    // any configured account could serve a request, so any of them counts.
    const config = current()
    const refs = config.autoSwitch
      ? accountsOf(config).map((account) => account.apiKeyEnv)
      : [config.apiKeyEnv]
    const anyRef = refs[0] ?? config.apiKeyEnv
    void resolve(anyRef)
      .then((key) => {
        if (check !== routeCheck) return
        applyRoute(key !== undefined, anyRef)
      })
      .catch((error: unknown) => {
        if (check !== routeCheck) return
        if (error instanceof LlmError && error.code === 'INVALID_CREDENTIAL') {
          ctx.logger.error(`llm-opendesign-go: ${error.message}`)
          applyRoute(false, anyRef)
          return
        }
        ctx.logger.error(`llm-opendesign-go: credential resolution failed; keeping the previous route state (${String(error)})`)
      })
  }

  /**
   * React to live configuration commits.
   *
   * DSH commits volatile config values into the running plugin and emits
   * `loader/volatile-update` with the changed paths. Without this listener a
   * toggle of `enabled` back on left the route withdrawn until the app
   * restarted, and model visibility edits never reached the client's cached
   * catalog.
   * @param paths - changed paths emitted by the loader.
   */
  const onVolatileUpdate = (paths: unknown): void => {
    const effects = effectsOfVolatileUpdate(paths)
    const fields = volatileFields(paths)
    if (effects.resyncRoute) {
      syncRoute()
      // Account/reference switches change which catalog the gateway answers
      // with; an already-registered route needs an explicit refresh because
      // applyRoute only refreshes when it first registers.
      if (registration !== undefined && effects.refreshCatalog) void refreshCatalog()
    } else if (effects.refreshCatalog) {
      void refreshCatalog()
    }
    if (effects.notifyModels) emitModelsUpdated()
    // React to quota-related switches directly instead of waiting for the
    // one-second config watch. The refresh button (refreshNonce) must read
    // immediately even if the watch timer was somehow lost.
    if (fields.some((field) => QUOTA_FIELDS.has(field))) {
      try {
        tick(false)
      } catch (error) {
        ctx.logger.warn(`llm-opendesign-go: quota tick after config change failed (${String(error)})`)
      }
    }
  }
  try {
    const events = ctx as unknown as { on(event: string, listener: (paths: unknown) => void): unknown }
    events.on('loader/volatile-update', onVolatileUpdate)
  } catch (error: unknown) {
    ctx.logger.warn(`llm-opendesign-go: could not watch live configuration (${String(error)})`)
  }

  ctx.effect(() => () => {
    registration?.()
    registration = undefined
  })

  ctx.inject(['credentials'], (credentialsCtx) => {
    // Resolve through the injected context, not the outer one: a service is only
    // readable on a context that declared it, and `ctx.get` on the outer context
    // answers `undefined` even while the credential is stored. That reads as
    // "credential unresolved" and leaves the route unregistered for good — the
    // model list then looks absent rather than broken.
    const resolveVia = async (ref: string): Promise<string | undefined> => {
      const hit = (await credentialsCtx.credentials.resolve(credentialRef(ref)))?.value
      if (hit === undefined || hit.length === 0) return undefined
      return assertUsableApiKey(hit, name, ref)
    }
    connectedCredentialResolver = async (ref: string): Promise<string | undefined> =>
      (await credentialsCtx.credentials.resolve(credentialRef(ref)))?.value
    routeResolver = resolveVia
    // The credentials service was not visible when the startup quota read ran;
    // wake the one-second watch so the control-key source is tried right away.
    credentialEpoch += 1
    credentialsCtx.on('credentials/reference-updated', (ref) => {
      const config = current()
      const routeRefs = config.autoSwitch
        ? accountsOf(config).map((account) => account.apiKeyEnv)
        : [config.apiKeyEnv]
      if (routeRefs.includes(ref)) syncRoute(resolveVia)
      // A rewritten quota credential is not part of the config document; bump
      // the epoch so the next tick re-reads immediately instead of waiting out
      // a held backoff.
      if (ref === CONTROL_KEY_REF || ref === config.sessionRef) credentialEpoch += 1
    })
    syncRoute(resolveVia)
  })
}

/** Re-exported so composition patches can list the seed without importing internals. */
export { listSeedModels as seedCatalog }
