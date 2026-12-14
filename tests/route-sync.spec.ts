/**
 * The route must follow live configuration, not just startup state.
 *
 * Regression pin: disabling then re-enabling the plugin writes volatile config
 * values without remounting, so no `apply` and no credential event happens. The
 * upstream build only recalculated the route on those two occasions, leaving the
 * provider withdrawn after the switch was turned back on.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as plugin from '../src/index.ts'

/** cosmokit's volatile write symbol, used by the loader to commit live values. */
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** Let queued promise chains and timers inside the plugin settle. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20))
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('volatile route registration', () => {
  it('registers when enabled flips on and withdraws when it flips off', async () => {
    const fetchMock = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url.includes('/models')) {
        return new Response(
          JSON.stringify({ data: [{ id: 'deepseek-v4.1-flash-1214', output_modalities: ['text'] }] }),
          { status: 200 },
        )
      }
      return new Response('{}', { status: 404 })
    })
    vi.stubGlobal('fetch', fetchMock)

    const listeners = new Map<string, ((arg: unknown) => void)[]>()
    const disposers: (() => void)[] = []
    const registered: string[][] = []
    let unregistered = 0
    let credentialsCallback: ((scope: unknown) => void) | undefined

    const settings = {
      writable: true,
      update: vi.fn(async () => {}),
      describe: vi.fn(() => [{ ns: 'opendesign-go', revision: 1, value: {} }]),
      configure: vi.fn(() => () => {}),
    }

    const fakeCtx = {
      logger: { info() {}, warn() {}, error() {} },
      get: (name: string) => (name === 'settings' ? settings : undefined),
      provide() {},
      set() {},
      effect(fn: () => unknown) {
        const disposer = fn()
        if (typeof disposer === 'function') disposers.push(disposer as () => void)
        return () => {}
      },
      on(event: string, listener: (arg: unknown) => void) {
        listeners.set(event, [...(listeners.get(event) ?? []), listener])
      },
      emit() {},
      inject(names: string[], cb: (scope: unknown) => void) {
        if (names.includes('credentials')) credentialsCallback = cb
      },
      llm: {
        registerAdapter(providers: string[]) {
          registered.push(providers)
          return () => { unregistered += 1 }
        },
      },
    }

    const config = plugin.Config({ enabled: false, apiKeyEnv: 'OPENDESIGN_API_KEY', refreshNonce: '' } as never) as unknown as {
      enabled: Record<symbol, (value: unknown) => void> & { get(): boolean }
      refreshNonce: Record<symbol, (value: unknown) => void> & { get(): string }
    }
    plugin.apply(fakeCtx as never, config as never)

    const credentialsScope = {
      credentials: {
        resolve: async (ref: unknown) => (ref === 'OPENDESIGN_API_KEY' ? { value: 'sk-amr-test-key' } : undefined),
      },
      on() {},
    }
    credentialsCallback?.(credentialsScope)
    await settle()
    expect(registered).toHaveLength(0)

    // Flip the live reference and announce the path the way DSH 0.3 does.
    config.enabled[VOLATILE_WRITE]!(true)
    for (const listener of listeners.get('loader/volatile-update') ?? []) listener([['enabled']])
    await settle()
    expect(registered).toEqual([['dsh-opendesign-go']])
    // The catalog read after registration wrote the gateway's fresh model list
    // into the config document, which is what the settings page renders.
    expect(settings.update).toHaveBeenCalledWith(
      'opendesign-go',
      expect.objectContaining({ catalogJson: expect.stringContaining('deepseek-v4.1-flash-1214') }),
      expect.anything(),
    )

    // The manual refresh button writes refreshNonce; that must re-read /models
    // even though no route or credential field changed.
    const readsBefore = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/models')).length
    config.refreshNonce[VOLATILE_WRITE]!(String(Date.now()))
    for (const listener of listeners.get('loader/volatile-update') ?? []) listener([['refreshNonce']])
    await settle()
    const readsAfter = fetchMock.mock.calls.filter((call) => String(call[0]).includes('/models')).length
    expect(readsAfter).toBe(readsBefore + 1)

    config.enabled[VOLATILE_WRITE]!(false)
    for (const listener of listeners.get('loader/volatile-update') ?? []) listener([['enabled']])
    await settle()
    expect(unregistered).toBe(1)
  })
})
