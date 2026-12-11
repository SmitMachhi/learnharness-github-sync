/**
 * Sidebar label of the Sync now action. When Sync now finds LearnHarness busy, the backend
 * retries at the next quiet moment by itself. The label says so until the next sync ends
 * that is not busy.
 */
import type { PublicSyncStatus, SyncRunResult } from "./backend.ts";

export type LabelStatus = Pick<
	PublicSyncStatus,
	"busy" | "connected" | "repo" | "encryptionLocked" | "encryptionMismatch" | "remoteAhead" | "hostHooksAvailable" | "lastSyncAt" | "lastError"
>;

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

export function syncActionName(status: LabelStatus | null, waiting: WaitMark | null): string {
	if (status?.busy) return "Syncing…";
	if (!status?.connected || !status.repo) return "Set up sync";
	if (status.encryptionLocked || status.encryptionMismatch) return "Sync needs attention";
	if (waiting && waiting.lastSyncAt === status.lastSyncAt && waiting.lastError === status.lastError) return "Sync waits for quiet";
	if (status.remoteAhead) return "Sync updates";
	return "Sync now";
}
