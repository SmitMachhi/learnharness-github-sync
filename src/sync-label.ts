/**
 * Sidebar label of the Sync now action. When Sync now finds LearnHarness busy, the backend
 * retries at the next quiet moment by itself. The label says so until the next sync ends
 * that is not busy. After sync wrote files that this window has not loaded, the label asks
 * for one reload. Order, highest first: Syncing…, Set up sync, Sync needs attention,
 * Sync queued, Reload to see updates, Sync updates, Sync now.
 */
import type { PublicSyncStatus, SyncRunResult } from "./backend.ts";

export type LabelStatus = Pick<
	PublicSyncStatus,
	"busy" | "connected" | "repo" | "encryptionLocked" | "encryptionMismatch" | "remoteAhead" | "hostHooksAvailable" | "lastSyncAt" | "lastError" | "lastLocalChangeAt"
> & { readonly publicRepoWarning?: boolean; readonly tokenInvalid?: boolean };

/** What the status said when Sync now found the app busy. Any later sync, good or failed, changes it. */
export interface WaitMark {
	readonly lastSyncAt: string | null;
	readonly lastError: string | null;
}

/** The mark to keep after one sync result: set for busy results and for results with GitHub's
 *  changes still waiting here, cleared for every other result. Host hooks never set it, because
 *  only the stock-app backend promises the retry. Pass the status read after the result. */
export function nextWaitMark(result: Pick<SyncRunResult, "status" | "deferred">, status: LabelStatus | null): WaitMark | null {
	if (!status || status.hostHooksAvailable) return null;
	if (result.status !== "busy" && result.deferred !== true) return null;
	return { lastSyncAt: status.lastSyncAt, lastError: status.lastError };
}

export const RELOAD_LABEL = "Reload to see updates";

/** True when sync wrote files after this window loaded, so the window may still show the old ones.
 *  Only the stock app needs this: with host hooks, the app refreshes its own views.
 *  `loadedAt` is the load time of this window, in milliseconds since the epoch. */
export function needsReload(status: Pick<LabelStatus, "hostHooksAvailable" | "lastLocalChangeAt"> | null, loadedAt: number): boolean {
	if (!status || status.hostHooksAvailable || !status.lastLocalChangeAt) return false;
	return Date.parse(status.lastLocalChangeAt) > loadedAt;
}

/** True when the action reloads the window instead of syncing. It follows the label, so the
 *  click always does what the label says. */
export function actionReloads(status: LabelStatus | null, waiting: WaitMark | null, loadedAt: number): boolean {
	return syncActionName(status, waiting, loadedAt) === RELOAD_LABEL;
}

export function syncActionName(status: LabelStatus | null, waiting: WaitMark | null, loadedAt: number): string {
	if (status?.busy) return "Syncing…";
	if (!status?.connected || !status.repo) return "Set up sync";
	if (status.encryptionLocked || status.encryptionMismatch || status.publicRepoWarning || status.tokenInvalid) return "Sync needs attention";
	if (waiting && waiting.lastSyncAt === status.lastSyncAt && waiting.lastError === status.lastError) return "Sync queued";
	if (needsReload(status, loadedAt)) return RELOAD_LABEL;
	if (status.remoteAhead) return "Sync updates";
	return "Sync now";
}
