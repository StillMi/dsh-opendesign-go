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
    readonly resyncRoute: boolean;
    /** Ask the gateway for the model catalog again. */
    readonly refreshCatalog: boolean;
    /** Tell the client the advertised model list or its metadata changed. */
    readonly notifyModels: boolean;
}
/**
 * Normalize the emitted path list into top-level field names.
 * @param paths - changed paths as emitted by the loader (arrays of keys).
 * @returns top-level field names, deduplicated.
 */
export declare function volatileFields(paths: unknown): string[];
/**
 * Decide what a volatile configuration update needs.
 * @param paths - changed paths as emitted by the loader.
 * @returns the follow-up effects.
 */
export declare function effectsOfVolatileUpdate(paths: unknown): VolatileUpdateEffects;
