import type { CatalogSnapshot } from './catalog.ts';
import type { RouteDiagnostics } from './diagnostics.ts';
import type { UsageSnapshot } from './usage-contract.ts';
import type { UsageReport } from './usage-ledger.ts';
/** Maximum age before an unchanged `updateJson` timestamp is refreshed (half the UI's 24h stale mark). */
export declare const UPDATE_CHECK_FRESH_MS: number;
/** Stable identity of a quota snapshot, excluding `asOf` and `attemptedAt`. */
export declare function usageFactsFingerprint(snapshot: UsageSnapshot): string;
/** Seed fingerprint from the `usageJson` already stored in the profile, if valid. */
export declare function initialUsageFingerprint(raw: string | undefined): string | undefined;
/** Stable identity of a local usage report, excluding rolling `since` / `until` bounds. */
export declare function reportFactsFingerprint(report: UsageReport): string;
/** Seed fingerprint from the `reportJson` already stored in the profile, if valid. */
export declare function initialReportFingerprint(raw: string | undefined): string | undefined;
/** Stable identity of route diagnostics, excluding `asOf`. */
export declare function diagnosticsFactsFingerprint(diagnostics: Omit<RouteDiagnostics, 'asOf'>): string;
/** Seed fingerprint from the `diagnosticsJson` already stored in the profile, if valid. */
export declare function initialDiagnosticsFingerprint(raw: string | undefined): string | undefined;
/** Stable identity of a model catalog snapshot, excluding `asOf`. */
export declare function catalogFactsFingerprint(catalog: Pick<CatalogSnapshot, 'source' | 'ids' | 'imageIds'>): string;
/** Seed fingerprint from the `catalogJson` already stored in the profile, if valid. */
export declare function initialCatalogFingerprint(raw: string | undefined): string | undefined;
/** Stable identity of a version check snapshot, excluding `checkedAt`. */
export declare function updateFactsFingerprint(facts: {
    readonly current: string;
    readonly npm?: string | undefined;
    readonly github?: string | undefined;
}): string;
/**
 * Seed fingerprint from a stored `updateJson` when it belongs to this build and
 * its `checkedAt` timestamp is still fresh.
 *
 * Keeps the settings page's 24-hour staleness check green without rewriting the
 * profile document on every restart or 60-second startup retry.
 */
export declare function initialUpdateFingerprint(raw: string | undefined, currentVersion: string, nowMs?: number, freshWindowMs?: number): string | undefined;
