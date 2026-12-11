/**
 * Stock LearnHarness gives plugins no host hooks, so the backend itself starts syncs on quiet moments:
 *   - Sync now while the app is busy hands the retry to the quiet scheduler.
 *   - Flashcard reviews and plugin settings saves send no app event, so file stats start syncs.
 * The app stays busy in every test, so no sync gets to the network, and fetch is stubbed to prove it.
 * Each sync attempt shows as one more idle check. Tests stop short of 60 seconds, when the remote poll starts. Only the stop test goes past, since it clears that poll.
 */
import { afterEach, describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { activate } from "../src/backend.ts";
import { LOAD_ONCE_PATHS } from "../src/merge.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const CARDS = LOAD_ONCE_PATHS[0]!;
const SETTINGS = LOAD_ONCE_PATHS[1]!;

const cleanups: Array<() => void> = [];
afterEach(() => {
	try {
		for (const fn of cleanups.splice(0)) fn();
	} finally {
		mock.timers.reset();
	}
});

function startApp(opts: { host?: { acquireHold: () => null }; seed?: Record<string, string> } = {}) {
	mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-quiet-retry-"));
	const learning = path.join(root, "data");
	const dataDirectory = path.join(root, "plugin-data");
	fs.mkdirSync(learning, { recursive: true });
	fs.mkdirSync(dataDirectory, { recursive: true });
	for (const [rel, content] of Object.entries(opts.seed ?? {})) {
		const full = path.join(learning, ...rel.split("/"));
		fs.mkdirSync(path.dirname(full), { recursive: true });
		fs.writeFileSync(full, content);
	}
	const handlers = new Map<string, (input?: unknown) => unknown>();
	const abort = new AbortController();
	const app = { idleChecks: 0 };
	const ctx = {
		signal: abort.signal,
		dataDirectory,
		learning: {
			directory: learning,
			listSessions: () => {
				app.idleChecks++;
				return [{ busy: true, compacting: false }];
			},
		},
		events: { on: () => () => {}, emit: () => {} },
		handle: (name: string, fn: (input?: unknown) => unknown) => { handlers.set(name, fn); },
		...(opts.host ? { host: { dataFormats: { chat: 2, graph: 1, settings: 1 }, onIdle: () => () => {}, ...opts.host } } : {}),
	} as unknown as PluginBackendContext;
	const network = mock.method(globalThis, "fetch", async (input: unknown) => {
		throw new Error(`No network in this test: ${String(input)}`);
	});
	const stop = activate(ctx);
	cleanups.push(() => {
		stop();
		abort.abort();
		fs.rmSync(root, { recursive: true, force: true });
		const calls = network.mock.calls.map((call) => String(call.arguments[0]));
		network.mock.restore();
		assert.deepEqual(calls, [], "no sync reaches the network");
	});
	return {
		app,
		/** Connect after activate, so the boot check stays off the network. */
		connect(autoSync = true) {
			fs.writeFileSync(path.join(dataDirectory, "state.json"), JSON.stringify({ repo: { owner: "alice", repo: "learnharness-data", branch: "main" }, autoSync }));
			fs.writeFileSync(path.join(dataDirectory, "credentials.json"), JSON.stringify({ token: "tok" }));
		},
		write(rel: string, content: string) {
			const full = path.join(learning, ...rel.split("/"));
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, content);
		},
		call: (name: string) => handlers.get(name)!() as Promise<{ status: string }>,
		/** Moves the clock in steps of one second. Timers armed during one big step would count from its end. */
		async tick(ms: number) {
			for (let left = ms; left > 0; left -= 1_000) {
				mock.timers.tick(Math.min(1_000, left));
				await flush();
			}
		},
		stop() { stop(); },
	};
}

describe("Sync now while LearnHarness is busy", () => {
	it("tries again by itself after the next quiet stretch, and keeps trying while busy", async () => {
		const x = startApp();
		x.connect();
		assert.equal((await x.call("sync")).status, "busy");
		assert.equal(x.app.idleChecks, 1);
		await x.tick(14_999);
		assert.equal(x.app.idleChecks, 1, "waits for the quiet stretch");
		await x.tick(1);
		assert.equal(x.app.idleChecks, 2, "tries again after 15 seconds");
		await x.tick(15_000);
		assert.equal(x.app.idleChecks, 3, "and again while the app stays busy");
	});

	it("tries again even with Automatic sync off, since the click asked for it", async () => {
		const x = startApp();
		x.connect(false);
		assert.equal((await x.call("sync")).status, "busy");
		await x.tick(15_000);
		assert.equal(x.app.idleChecks, 2);
	});

	it("does not schedule anything when the app gives plugins host hooks", async () => {
		let holds = 0;
		const x = startApp({ host: { acquireHold: () => { holds++; return null; } } });
		x.connect();
		assert.equal((await x.call("sync")).status, "busy");
		await x.tick(45_000);
		assert.equal(holds, 1, "the host syncs at idle by itself");
	});
});

describe("Flashcard reviews and plugin settings changes", () => {
	it("start one sync about 20 seconds after the file changed", async () => {
		const x = startApp();
		x.connect();
		x.write(CARDS, JSON.stringify({ reviews: [{ id: "r1" }] }));
		await x.tick(5_000);
		assert.equal(x.app.idleChecks, 0, "the sync waits for the quiet stretch");
		await x.tick(14_999);
		assert.equal(x.app.idleChecks, 0);
		await x.tick(1);
		assert.equal(x.app.idleChecks, 1, "the review syncs 20 seconds after it was saved");
	});

	it("also start one for core plugin settings", async () => {
		const x = startApp();
		x.connect();
		x.write(SETTINGS, JSON.stringify({ retention: 0.9 }));
		await x.tick(5_000);
		await x.tick(15_000);
		assert.equal(x.app.idleChecks, 1);
	});

	it("do not count files that already existed at start", async () => {
		const x = startApp({ seed: { [CARDS]: JSON.stringify({ reviews: [] }), [SETTINGS]: "{}" } });
		x.connect();
		await x.tick(45_000);
		assert.equal(x.app.idleChecks, 0, "nothing changed, nothing synced");
	});

	it("count files that changed since start", async () => {
		const x = startApp({ seed: { [CARDS]: JSON.stringify({ reviews: [] }) } });
		x.connect();
		x.write(CARDS, JSON.stringify({ reviews: [{ id: "r1" }] }));
		await x.tick(5_000);
		await x.tick(15_000);
		assert.equal(x.app.idleChecks, 1);
	});

	it("start nothing with Automatic sync off", async () => {
		const x = startApp();
		x.connect(false);
		x.write(CARDS, JSON.stringify({ reviews: [{ id: "r1" }] }));
		await x.tick(45_000);
		assert.equal(x.app.idleChecks, 0);
	});

	it("start nothing when the app gives plugins host hooks", async () => {
		let holds = 0;
		const x = startApp({ host: { acquireHold: () => { holds++; return null; } } });
		x.connect();
		x.write(CARDS, JSON.stringify({ reviews: [{ id: "r1" }] }));
		await x.tick(45_000);
		assert.equal(holds, 0);
	});

	it("start nothing after the plugin stopped", async () => {
		const x = startApp();
		x.connect();
		x.stop();
		x.write(CARDS, JSON.stringify({ reviews: [{ id: "r1" }] }));
		await x.tick(60_000);
		assert.equal(x.app.idleChecks, 0);
	});
});
