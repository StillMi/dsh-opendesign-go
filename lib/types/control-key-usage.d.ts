import type { UsageSnapshot } from './usage-contract.ts';
/** DSH credential reference holding the console Cookie or control key. */
export declare const CONTROL_KEY_REF = "OPENDESIGN_CONTROL_KEY";
/** Normalized quota credential: a browser Cookie or a control key. */
export type QuotaCredential = {
    readonly kind: 'cookie';
    readonly cookie: string;
} | {
    readonly kind: 'control-key';
    readonly key: string;
};
/**
 * Turn a stored credential into the shape the console expects.
 *
 * Accepts a full `Cookie:` header, a bare cookie pair string, a control key
 * with or without a `Bearer ` prefix. An inference key is refused: it is a
 * different credential class and the console answers 401 for it.
 * @param raw - credential value from the DSH credential store or environment.
 * @returns the normalized credential, or undefined when unusable.
 */
export declare function normalizeQuotaCredential(raw: string | undefined): QuotaCredential | undefined;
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
export declare function readControlKeyUsage(credentialRaw: string | undefined, workspaceId?: string, fetchImpl?: typeof fetch): Promise<UsageSnapshot>;
