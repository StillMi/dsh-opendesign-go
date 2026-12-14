/**
 * Which live configuration changes require host-side follow-up work.
 *
 * DSH commits volatile config values into the running plugin and emits
 * `loader/volatile-update` with the changed paths. The route registration and
 * the model catalog are facts that must be re-evaluated when their inputs move —
 * most visibly, switching `enabled` back on after it was off.
 *
 * Pure so the mapping can be covered without a Cordis runtime.
 *
 * @module dsh-opendesign-go/config-reactivity
 */

/** Follow-up work one volatile update calls for. */
export interface VolatileUpdateEffects {
  /** Re-resolve the credential and register or withdraw the provider route. */
  readonly resyncRoute: boolean
  /** Ask the gateway for the model catalog again. */
  readonly refreshCatalog: boolean
  /** Tell the client the advertised model list or its metadata changed. */
  readonly notifyModels: boolean
}

/** Fields that change whether and how the route is registered. */
const ROUTE_FIELDS = new Set(['enabled', 'apiKeyEnv', 'accounts', 'autoSwitch'])

/** Fields that change which catalog the gateway would answer with. */
const CATALOG_FIELDS = new Set(['apiKeyEnv', 'accounts', 'autoSwitch', 'baseURL', 'refreshNonce'])

/** Fields that change the advertised model rows without a gateway read. */
const MODEL_FIELDS = new Set(['enabledModelsJson', 'modelParamsJson'])

/**
 * Normalize the emitted path list into top-level field names.
 * @param paths - changed paths as emitted by the loader (arrays of keys).
 * @returns top-level field names, deduplicated.
 */
export function volatileFields(paths: unknown): string[] {
  const fields = new Set<string>()
  if (!Array.isArray(paths)) return []
  for (const entry of paths) {
    let first: unknown
    if (Array.isArray(entry)) first = entry[0]
    else if (typeof entry === 'string') first = entry
    if (typeof first === 'string' && first.length > 0) fields.add(first.split('.')[0]!)
  }
  return [...fields]
}

/**
 * Decide what a volatile configuration update needs.
 * @param paths - changed paths as emitted by the loader.
 * @returns the follow-up effects.
 */
export function effectsOfVolatileUpdate(paths: unknown): VolatileUpdateEffects {
  const fields = volatileFields(paths)
  return {
    resyncRoute: fields.some((field) => ROUTE_FIELDS.has(field)),
    refreshCatalog: fields.some((field) => CATALOG_FIELDS.has(field)),
    notifyModels: fields.some((field) => MODEL_FIELDS.has(field)),
  }
}
