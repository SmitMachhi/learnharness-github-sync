/**
 * Sidebar label: after Sync now finds the app busy, the label says the sync waits for
 * quiet, until the next sync ends that is not busy. After sync wrote files that this window
 * has not loaded, the label asks for one reload (stock app only).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { actionReloads, needsReload, nextWaitMark, RELOAD_LABEL, syncActionName, type LabelStatus } from "../src/sync-label.ts";

const ready: LabelStatus = {
	busy: false,
	connected: true,
	repo: { owner: "alice", repo: "learnharness-data", branch: "main" },
	encryptionLocked: false,
	encryptionMismatch: false,
	remoteAhead: false,
	hostHooksAvailable: false,
	lastSyncAt: "2026-12-10T10:00:00.000Z",
	lastError: null,
	lastLocalChangeAt: null,
};

/** This window loaded at 10:20. */
const LOADED_AT = Date.parse("2026-12-10T10:20:00.000Z");
const BEFORE_LOAD = "2026-12-10T10:10:00.000Z";
const AFTER_LOAD = "2026-12-10T10:30:00.000Z";
/** Sync wrote files after this window loaded. */
const stale: LabelStatus = { ...ready, lastLocalChangeAt: AFTER_LOAD };

describe("syncActionName", () => {
	it("keeps the plain labels when nothing waits", () => {
		assert.equal(syncActionName(ready, null, LOADED_AT), "Sync now");
		assert.equal(syncActionName({ ...ready, remoteAhead: true }, null, LOADED_AT), "Sync updates");
		assert.equal(syncActionName({ ...ready, connected: false }, null, LOADED_AT), "Set up sync");
		assert.equal(syncActionName({ ...ready, encryptionLocked: true }, null, LOADED_AT), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, publicRepoWarning: true } as LabelStatus, null, LOADED_AT), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, tokenInvalid: true } as LabelStatus, null, LOADED_AT), "Sync needs attention");
		assert.equal(syncActionName(null, null, LOADED_AT), "Set up sync");
	});

	it("reads Sync queued while the mark still matches the status", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName(ready, mark, LOADED_AT), "Sync queued");
	});

	it("loses to Syncing, set up and attention labels, and wins over Sync updates", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName({ ...ready, busy: true }, mark, LOADED_AT), "Syncing…");
		assert.equal(syncActionName({ ...ready, connected: false }, mark, LOADED_AT), "Set up sync");
		assert.equal(syncActionName({ ...ready, repo: null }, mark, LOADED_AT), "Set up sync");
		assert.equal(syncActionName({ ...ready, encryptionLocked: true }, mark, LOADED_AT), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, encryptionMismatch: true }, mark, LOADED_AT), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, remoteAhead: true }, mark, LOADED_AT), "Sync queued");
	});

	it("goes back to the plain label once the next sync ended", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		const later = { ...ready, lastSyncAt: "2026-12-10T10:05:00.000Z" };
		assert.equal(syncActionName(later, mark, LOADED_AT), "Sync now");
		assert.equal(syncActionName({ ...later, remoteAhead: true }, mark, LOADED_AT), "Sync updates");
	});

	it("goes back to the plain label when the retry failed", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName({ ...ready, lastError: "Network is down." }, mark, LOADED_AT), "Sync now");
	});

	describe("Reload to see updates", () => {
		it("reads exactly Reload to see updates once sync wrote files after this window loaded", () => {
			assert.equal(RELOAD_LABEL, "Reload to see updates");
			assert.equal(syncActionName(stale, null, LOADED_AT), "Reload to see updates");
		});

		it("wins over Sync updates and Sync now", () => {
			assert.equal(syncActionName({ ...stale, remoteAhead: true }, null, LOADED_AT), "Reload to see updates");
			assert.equal(syncActionName({ ...stale, remoteAhead: false }, null, LOADED_AT), "Reload to see updates");
		});

		it("loses to Syncing, set up, attention and wait labels", () => {
			const mark = nextWaitMark({ status: "busy" }, stale);
			assert.equal(syncActionName(stale, null, LOADED_AT), RELOAD_LABEL, "the reload label is the base case");
			assert.equal(syncActionName({ ...stale, busy: true }, mark, LOADED_AT), "Syncing…");
			assert.equal(syncActionName({ ...stale, connected: false }, null, LOADED_AT), "Set up sync");
			assert.equal(syncActionName({ ...stale, repo: null }, null, LOADED_AT), "Set up sync");
			assert.equal(syncActionName({ ...stale, encryptionLocked: true }, null, LOADED_AT), "Sync needs attention");
			assert.equal(syncActionName({ ...stale, encryptionMismatch: true }, null, LOADED_AT), "Sync needs attention");
			assert.equal(syncActionName(stale, mark, LOADED_AT), "Sync queued");
		});

		it("comes back after the wait ended, because the change is still newer than this window", () => {
			const mark = nextWaitMark({ status: "busy" }, stale);
			const later = { ...stale, lastSyncAt: "2026-12-10T10:35:00.000Z" };
			assert.equal(syncActionName(later, mark, LOADED_AT), "Reload to see updates");
		});

		it("never shows with host hooks, since the app reloads its own views there", () => {
			assert.equal(syncActionName(stale, null, LOADED_AT), RELOAD_LABEL, "the same status without host hooks shows it");
			assert.equal(syncActionName({ ...stale, hostHooksAvailable: true }, null, LOADED_AT), "Sync now");
			assert.equal(syncActionName({ ...stale, hostHooksAvailable: true, remoteAhead: true }, null, LOADED_AT), "Sync updates");
		});

		it("stays away for one change older than this window", () => {
			assert.equal(syncActionName({ ...ready, lastLocalChangeAt: AFTER_LOAD }, null, LOADED_AT), RELOAD_LABEL, "the same change after the load shows it");
			assert.equal(syncActionName({ ...ready, lastLocalChangeAt: BEFORE_LOAD }, null, LOADED_AT), "Sync now");
			assert.equal(syncActionName({ ...ready, lastLocalChangeAt: BEFORE_LOAD, remoteAhead: true }, null, LOADED_AT), "Sync updates");
		});

		it("goes away after the reload, because the same change is now older than the new page", () => {
			assert.equal(syncActionName(stale, null, LOADED_AT), "Reload to see updates");
			const reloadedAt = Date.parse(AFTER_LOAD) + 1000;
			assert.equal(syncActionName(stale, null, reloadedAt), "Sync now");
		});
	});
});

describe("needsReload", () => {
	it("is true when sync wrote files after this window loaded and the app has no host hooks", () => {
		assert.equal(needsReload(stale, LOADED_AT), true);
	});

	it("is false at the load moment and before it", () => {
		assert.equal(needsReload({ ...ready, lastLocalChangeAt: new Date(LOADED_AT).toISOString() }, LOADED_AT), false);
		assert.equal(needsReload({ ...ready, lastLocalChangeAt: BEFORE_LOAD }, LOADED_AT), false);
	});

	it("is false without status, with host hooks, without change time, or with unreadable change time", () => {
		assert.equal(needsReload(null, LOADED_AT), false);
		assert.equal(needsReload({ ...stale, hostHooksAvailable: true }, LOADED_AT), false);
		assert.equal(needsReload({ ...stale, lastLocalChangeAt: null }, LOADED_AT), false);
		assert.equal(needsReload({ ...stale, lastLocalChangeAt: "unreadable" }, LOADED_AT), false);
	});
});

describe("actionReloads", () => {
	it("is true exactly when the label reads Reload to see updates", () => {
		assert.equal(actionReloads(stale, null, LOADED_AT), true);
		assert.equal(actionReloads({ ...stale, remoteAhead: true }, null, LOADED_AT), true);
	});

	it("is false while the label says anything else, even with files waiting on disk", () => {
		const mark = nextWaitMark({ status: "busy" }, stale);
		assert.equal(actionReloads(stale, null, LOADED_AT), true, "the base case reloads");
		assert.equal(actionReloads(null, null, LOADED_AT), false);
		assert.equal(actionReloads({ ...stale, busy: true }, null, LOADED_AT), false);
		assert.equal(actionReloads({ ...stale, connected: false }, null, LOADED_AT), false);
		assert.equal(actionReloads({ ...stale, encryptionLocked: true }, null, LOADED_AT), false);
		assert.equal(actionReloads(stale, mark, LOADED_AT), false);
		assert.equal(actionReloads({ ...stale, hostHooksAvailable: true }, null, LOADED_AT), false);
		assert.equal(actionReloads(ready, null, LOADED_AT), false);
	});
});

describe("nextWaitMark", () => {
	it("marks busy results and results with changes still waiting to land here", () => {
		assert.deepEqual(nextWaitMark({ status: "busy" }, ready), { lastSyncAt: ready.lastSyncAt, lastError: null });
		assert.notEqual(nextWaitMark({ status: "synced", deferred: true }, ready), null);
	});

	it("clears the mark after each other result", () => {
		for (const status of ["synced", "up-to-date", "locked", "cancelled"] as const) {
			assert.equal(nextWaitMark({ status }, ready), null, status);
		}
		assert.equal(nextWaitMark({ status: "synced", deferred: false }, ready), null);
	});

	it("marks nothing with host hooks, since the app syncs by itself at idle there, or without status", () => {
		assert.equal(nextWaitMark({ status: "busy" }, { ...ready, hostHooksAvailable: true }), null);
		assert.equal(nextWaitMark({ status: "busy" }, null), null);
	});
});
