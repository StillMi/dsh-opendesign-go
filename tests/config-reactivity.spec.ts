import { describe, expect, it } from 'vitest'
import { effectsOfVolatileUpdate, volatileFields } from '../src/config-reactivity.ts'

describe('volatile config reactivity', () => {
  it('re-registers the route when enabled flips back on', () => {
    // The reported failure: disabling then re-enabling left the route withdrawn
    // until the app restarted, so the provider disappeared from the picker.
    expect(effectsOfVolatileUpdate([['enabled']]).resyncRoute).toBe(true)
  })

  it('re-evaluates the route when the credential reference or account list changes', () => {
    for (const field of ['apiKeyEnv', 'accounts', 'autoSwitch']) {
      expect(effectsOfVolatileUpdate([[field]]).resyncRoute).toBe(true)
    }
  })

  it('refreshes the catalog when an input to the gateway read changes', () => {
    for (const field of ['apiKeyEnv', 'accounts', 'autoSwitch', 'baseURL', 'refreshNonce']) {
      expect(effectsOfVolatileUpdate([[field]]).refreshCatalog).toBe(true)
    }
  })

  it('announces model list changes without re-registering the route', () => {
    for (const field of ['enabledModelsJson', 'modelParamsJson']) {
      const effects = effectsOfVolatileUpdate([[field]])
      expect(effects.notifyModels).toBe(true)
      expect(effects.resyncRoute).toBe(false)
    }
  })

  it('ignores the plugin’s own cache writes so they cannot loop back into a refresh', () => {
    for (const field of ['usageJson', 'reportJson', 'catalogJson', 'diagnosticsJson', 'updateJson', 'refreshNonce']) {
      const effects = effectsOfVolatileUpdate([[field]])
      expect(effects.resyncRoute).toBe(false)
      expect(effects.notifyModels).toBe(false)
    }
  })

  it('normalizes both array paths and dotted or string forms', () => {
    expect(volatileFields([['accounts', 0, 'workspaceId'], 'enabled'])).toEqual(['accounts', 'enabled'])
    expect(volatileFields(['accounts.0.workspaceId'])).toEqual(['accounts'])
    expect(volatileFields(undefined)).toEqual([])
  })
})
