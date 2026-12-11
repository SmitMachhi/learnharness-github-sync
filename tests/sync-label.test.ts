/**
 * Sidebar label: after Sync now finds the app busy, the label says the sync waits for
 * quiet, until the next sync ends that is not busy.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { nextWaitMark, syncActionName, type LabelStatus } from "../src/sync-label.ts";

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
};

describe("syncActionName", () => {
	it("keeps the plain labels when nothing waits", () => {
		assert.equal(syncActionName(ready, null), "Sync now");
		assert.equal(syncActionName({ ...ready, remoteAhead: true }, null), "Sync updates");
		assert.equal(syncActionName({ ...ready, connected: false }, null), "Set up sync");
		assert.equal(syncActionName({ ...ready, encryptionLocked: true }, null), "Sync needs attention");
		assert.equal(syncActionName(null, null), "Set up sync");
	});

	it("reads Sync waits for quiet while the mark still matches the status", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName(ready, mark), "Sync waits for quiet");
	});

	it("loses to Syncing, set up and attention labels, and wins over Sync updates", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName({ ...ready, busy: true }, mark), "Syncing…");
		assert.equal(syncActionName({ ...ready, connected: false }, mark), "Set up sync");
		assert.equal(syncActionName({ ...ready, repo: null }, mark), "Set up sync");
		assert.equal(syncActionName({ ...ready, encryptionLocked: true }, mark), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, encryptionMismatch: true }, mark), "Sync needs attention");
		assert.equal(syncActionName({ ...ready, remoteAhead: true }, mark), "Sync waits for quiet");
	});

	it("goes back to the plain label once the next sync ended", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		const later = { ...ready, lastSyncAt: "2026-12-10T10:05:00.000Z" };
		assert.equal(syncActionName(later, mark), "Sync now");
		assert.equal(syncActionName({ ...later, remoteAhead: true }, mark), "Sync updates");
	});

	it("goes back to the plain label when the retry failed", () => {
		const mark = nextWaitMark({ status: "busy" }, ready);
		assert.equal(syncActionName({ ...ready, lastError: "Network is down." }, mark), "Sync now");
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
