/**
 * Deterministic 3-Device Chaos Simulator for LearnHarness GitHub Sync.
 *
 * Uses an in-memory GitHub Git Data REST server (real blobs, trees, commits,
 * ETag 304 checks, atomic compare-and-swap PATCH ref force:false) to stress-test
 * real multi-device failure modes:
 *   1. Two devices answering Question #4 side-by-side (split-brain fork + zero loss).
 *   2. Stale-tab submission guard catching already-answered lessons.
 *   3. Simultaneous push race (422 CAS retry convergence).
 *   4. Flashcards live reload (dual FSRS-6 reviews + plugin-data-changed notification).
 *   5. Heterogeneous devices (API 1 Anthropic + Windows C:\ paths vs API 2 Gemini + macOS paths).
 *   6. 3-device graph additions + deletion propagation without zombie nodes.
 *   7. Optional AES-256-GCM encryption across devices + wrong-passphrase refusal.
 *   8. Mid-upload network failure leaving remote 100% atomic + schema downgrade refusal + foreign repo refusal.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import type { PluginBackendContext } from "learnharness-plugin-api";
import { activate, BUILT_IN_CLIENT_ID, beforeQuit, createFileChangeWatch, createLoadedCopies, createSyncController, type LoadedCopies, type PluginHostControl, type PublicSyncStatus } from "../src/backend.ts";
import { createGitHubClient, type FetchLike } from "../src/github.ts";
import { createEncryptionMeta, LOAD_ONCE_PATHS, MAX_BLOB_BYTES, SYNC_MANIFEST_PATH } from "../src/merge.ts";

interface FakeRepo {
	owner: string;
	name: string;
	defaultBranch: string;
	private: boolean;
	blobs: Map<string, Buffer>;
	trees: Map<string, Map<string, string>>; // treeSha -> (path -> blobSha)
	commits: Map<string, { treeSha: string; parents: string[]; message: string }>;
	refs: Map<string, string>; // branch -> commitSha
	etags: Map<string, string>;
}

function sha1(input: Buffer | string): string {
	return createHash("sha1").update(input).digest("hex");
}

function createFakeGitHubServer() {
	const repos = new Map<string, FakeRepo>();
	let failNextPatchCount = 0;
	let failMidBlobAfter: number | null = null;
	let rateLimitNextCount = 0;
	let blobUploads = 0;
	let commitSeq = 0;
	let treeGets = 0;
	let lastDeviceCodeBody: Record<string, unknown> | null = null;
	let beforeRefSwap: (() => Promise<void> | void) | null = null;
	let beforeRefPatch: (() => Promise<void> | void) | null = null;
	let afterEmptyRefRead: (() => Promise<void> | void) | null = null;
	let issuedTokens = 0;
	let liveRefresh: string | null = null;
	let refreshCalls = 0;
	let lastAuth: string | null = null;

	function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
		return new Response(body === undefined ? null : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json", ...headers },
		});
	}

	/** Omit files for a repo with no branch; pass {} for a commit with an empty tree. */
	function seedRepo(owner: string, name: string, files?: Record<string, string | Buffer>, branch = "main") {
		const repo: FakeRepo = {
			owner,
			name,
			defaultBranch: branch,
			private: true,
			blobs: new Map(),
			trees: new Map(),
			commits: new Map(),
			refs: new Map(),
			etags: new Map(),
		};
		if (files) {
			const tree = new Map<string, string>();
			for (const [rel, val] of Object.entries(files)) {
				const buf = Buffer.isBuffer(val) ? val : Buffer.from(val, "utf8");
				const bSha = sha1(buf);
				repo.blobs.set(bSha, buf);
				tree.set(rel, bSha);
			}
			const tSha = sha1(`tree-${++commitSeq}`);
			repo.trees.set(tSha, tree);
			const cSha = sha1(`commit-${++commitSeq}`);
			repo.commits.set(cSha, { treeSha: tSha, parents: [], message: "seed" });
			repo.refs.set(branch, cSha);
			repo.etags.set(branch, `"etag-${cSha}"`);
		}
		repos.set(`${owner}/${name}`, repo);
		return repo;
	}

	const fetchImpl: FetchLike = async (rawUrl, init = {}) => {
		const url = new URL(String(rawUrl));
		const method = (init.method ?? "GET").toUpperCase();
		const headers = new Headers(init.headers);
		const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

		if (url.pathname === "/login/device/code" && method === "POST") {
			lastDeviceCodeBody = body ?? null;
			return json(200, {
				device_code: "dev_code_test",
				user_code: "TEST-1234",
				verification_uri: "https://github.com/login/device",
				expires_in: 900,
				interval: 5,
			});
		}

		// Device sign-in and renewal, like one OAuth app with expiring tokens: 8 h tokens, rotating renewal tokens.
		if (url.pathname === "/login/oauth/access_token" && method === "POST") {
			if (body?.grant_type === "refresh_token") {
				refreshCalls++;
				if (!liveRefresh || body.refresh_token !== liveRefresh) {
					return json(200, { error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
				}
			}
			issuedTokens++;
			liveRefresh = `ghr_${issuedTokens}`;
			return json(200, { access_token: `ghu_${issuedTokens}`, token_type: "bearer", scope: "repo", expires_in: 28800, refresh_token: liveRefresh, refresh_token_expires_in: 15897600 });
		}
		if (url.hostname === "api.github.com") lastAuth = headers.get("authorization");

		if (rateLimitNextCount > 0) {
			rateLimitNextCount--;
			return json(429, { message: "You have exceeded a secondary rate limit." }, { "Retry-After": "0" });
		}

		if (url.pathname === "/graphql" && method === "POST") {
			// GraphQL updateRefs: moves a ref only if it still points at beforeOid. Like GitHub, a refused
			// swap comes back as HTTP 200 with a generic error and no type.
			if (beforeRefSwap) {
				const hook = beforeRefSwap;
				beforeRefSwap = null;
				await hook();
			}
			const vars = (body?.variables ?? {}) as { repositoryId?: string; refUpdates?: Array<{ name: string; beforeOid: string; afterOid: string; force?: boolean }> };
			const target = [...repos.entries()].find(([k]) => `repo:${k}` === vars.repositoryId)?.[1];
			const generic = json(200, { errors: [{ message: "Something went wrong while executing your query." }] });
			if (!target) return json(200, { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
			for (const update of vars.refUpdates ?? []) {
				const branch = update.name.replace(/^refs\/heads\//, "");
				const current = target.refs.get(branch) ?? "0000000000000000000000000000000000000000";
				if (current !== update.beforeOid || !target.commits.has(update.afterOid)) return generic;
				if (!update.force && !target.commits.get(update.afterOid)!.parents.includes(current)) {
					return json(200, { data: { updateRefs: null }, errors: [{ type: "UNPROCESSABLE", message: "rejecting non-fast forward update" }] });
				}
			}
			for (const update of vars.refUpdates ?? []) {
				const branch = update.name.replace(/^refs\/heads\//, "");
				target.refs.set(branch, update.afterOid);
				target.etags.set(branch, `"etag-${update.afterOid}"`);
			}
			return json(200, { data: { updateRefs: { clientMutationId: null } } });
		}

		if (url.pathname === "/user") return json(200, { login: "alice", name: "Alice" });
		if (url.pathname === "/user/repos" && method === "POST") {
			const name = String(body?.name ?? "learnharness-data");
			const r = seedRepo("alice", name);
			return json(201, { name: r.name, full_name: `alice/${r.name}`, default_branch: r.defaultBranch, private: true, owner: { login: "alice" } });
		}

		const repoMatch = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url.pathname);
		if (!repoMatch) return json(404, { message: `Unhandled ${url.pathname}` });
		const key = `${repoMatch[1]}/${repoMatch[2]}`;
		const rest = repoMatch[3]!;
		const repo = repos.get(key);
		if (!repo) return json(404, { message: "Not Found" });

		if (rest === "" && method === "GET") {
			return json(200, { node_id: `repo:${key}`, name: repo.name, full_name: key, default_branch: repo.defaultBranch, private: repo.private, owner: { login: repo.owner } });
		}

		// Contents API bootstrap for empty repos
		const contentsMatch = /^\/contents\/(.+)$/.exec(rest);
		if (contentsMatch && method === "PUT") {
			const rel = decodeURIComponent(contentsMatch[1]!);
			const branch = String(body?.branch ?? repo.defaultBranch);
			const buf = Buffer.from(String(body?.content ?? ""), "base64");
			const bSha = sha1(buf);
			repo.blobs.set(bSha, buf);
			const prevCommitSha = repo.refs.get(branch);
			const prevTree = prevCommitSha ? new Map(repo.trees.get(repo.commits.get(prevCommitSha)!.treeSha)!) : new Map<string, string>();
			prevTree.set(rel, bSha);
			const tSha = sha1(`tree-${++commitSeq}`);
			repo.trees.set(tSha, prevTree);
			const cSha = sha1(`commit-${++commitSeq}`);
			repo.commits.set(cSha, { treeSha: tSha, parents: prevCommitSha ? [prevCommitSha] : [], message: String(body?.message ?? "") });
			repo.refs.set(branch, cSha);
			repo.etags.set(branch, `"etag-${cSha}"`);
			return json(201, { commit: { sha: cSha, tree: { sha: tSha } } });
		}

		// Ref GET & PATCH (CAS)
		const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
		const refsMatch = /^\/git\/refs\/heads\/(.+)$/.exec(rest);
		if (refMatch && method === "GET") {
			const branch = decodeURIComponent(refMatch[1]!);
			const head = repo.refs.get(branch);
			if (!head) {
				const empty = json(409, { message: "Git Repository is empty." });
				if (afterEmptyRefRead) {
					const hook = afterEmptyRefRead;
					afterEmptyRefRead = null;
					await hook();
				}
				return empty;
			}
			const etag = repo.etags.get(branch)!;
			if (headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
			return json(200, { object: { sha: head } }, { ETag: etag });
		}
		if (refsMatch && method === "PATCH") {
			if (beforeRefPatch) {
				const hook = beforeRefPatch;
				beforeRefPatch = null;
				await hook();
			}
			const branch = decodeURIComponent(refsMatch[1]!);
			const nextSha = String(body?.sha ?? "");
			const force = body?.force === true;
			const commit = repo.commits.get(nextSha);
			if (!commit) return json(422, { message: "Unknown commit" });
			if (failNextPatchCount > 0) {
				failNextPatchCount--;
				return json(422, { message: "Update is not a fast forward" });
			}
			const current = repo.refs.get(branch);
			if (!force && current && !commit.parents.includes(current)) {
				return json(422, { message: "Update is not a fast forward" });
			}
			repo.refs.set(branch, nextSha);
			repo.etags.set(branch, `"etag-${nextSha}"`);
			return json(200, { object: { sha: nextSha } });
		}

		// Blobs
		if (rest === "/git/blobs" && method === "POST") {
			blobUploads++;
			if (failMidBlobAfter !== null && blobUploads > failMidBlobAfter) {
				throw new Error("Simulated laptop lid close mid-upload");
			}
			const buf = Buffer.from(String(body?.content ?? ""), body?.encoding === "base64" ? "base64" : "utf8");
			const bSha = sha1(buf);
			repo.blobs.set(bSha, buf);
			return json(201, { sha: bSha });
		}
		const blobGet = /^\/git\/blobs\/([^/]+)$/.exec(rest);
		if (blobGet && method === "GET") {
			const buf = repo.blobs.get(blobGet[1]!);
			if (!buf) return json(404, { message: "Blob not found" });
			return json(200, { content: buf.toString("base64"), encoding: "base64" });
		}

		// Trees
		if (rest === "/git/trees" && method === "POST") {
			const baseTreeSha = typeof body?.base_tree === "string" ? body.base_tree : undefined;
			const next = baseTreeSha ? new Map(repo.trees.get(baseTreeSha)!) : new Map<string, string>();
			for (const item of (body?.tree as Array<{ path: string; sha: string | null }>) ?? []) {
				if (item.sha === null) next.delete(item.path);
				else next.set(item.path, item.sha);
			}
			const tSha = sha1(`tree-${++commitSeq}`);
			repo.trees.set(tSha, next);
			return json(201, { sha: tSha });
		}
		const treeGet = /^\/git\/trees\/([^/]+)$/.exec(rest);
		if (treeGet && method === "GET") {
			treeGets++;
			const tree = repo.trees.get(treeGet[1]!);
			if (!tree) return json(404, { message: "Tree not found" });
			return json(200, {
				truncated: false,
				tree: [...tree.entries()].map(([p, sha]) => ({ path: p, type: "blob", sha, size: repo.blobs.get(sha)?.byteLength ?? 0 })),
			});
		}

		// Commits
		if (rest === "/git/commits" && method === "POST") {
			const cSha = sha1(`commit-${++commitSeq}`);
			repo.commits.set(cSha, {
				treeSha: String(body?.tree ?? ""),
				parents: Array.isArray(body?.parents) ? (body.parents as string[]) : [],
				message: String(body?.message ?? ""),
			});
			return json(201, { sha: cSha });
		}
		const commitGet = /^\/git\/commits\/([^/]+)$/.exec(rest);
		if (commitGet && method === "GET") {
			const c = repo.commits.get(commitGet[1]!);
			if (!c) return json(404, { message: "Commit not found" });
			return json(200, { sha: commitGet[1], tree: { sha: c.treeSha }, parents: c.parents.map((sha) => ({ sha })) });
		}

		return json(404, { message: `Unhandled ${method} ${rest}` });
	};

	return {
		fetchImpl,
		repos,
		seedRepo,
		injectCasConflicts(n: number) { failNextPatchCount = n; },
		injectMidUploadCrashAfter(n: number | null) { blobUploads = 0; failMidBlobAfter = n; },
		injectRateLimits(n: number) { rateLimitNextCount = n; },
		/** Runs once, right before the next GraphQL ref swap is checked (after all uploads). */
		beforeNextRefSwap(fn: () => Promise<void> | void) { beforeRefSwap = fn; },
		/** Runs once, right before the next REST branch update (a normal push) is applied. */
		beforeNextRefPatch(fn: () => Promise<void> | void) { beforeRefPatch = fn; },
		/** Runs once, right after a read finds the branch still empty (before the caller sees the answer). */
		afterNextEmptyRefRead(fn: () => Promise<void> | void) { afterEmptyRefRead = fn; },
		get treeGets() { return treeGets; },
		resetTreeGets() { treeGets = 0; },
		get lastDeviceCodeBody() { return lastDeviceCodeBody; },
		/** Renewals asked for, and the Authorization header of the last API call. */
		get refreshCalls() { return refreshCalls; },
		get lastAuth() { return lastAuth; },
		/** The learner revoked the app, or the renewal token aged out. */
		revokeRenewal() { liveRefresh = null; },
		headFiles(owner: string, name: string): Map<string, Buffer> {
			const repo = repos.get(`${owner}/${name}`)!;
			const head = repo.refs.get(repo.defaultBranch);
			if (!head) return new Map();
			const tree = repo.trees.get(repo.commits.get(head)!.treeSha)!;
			return new Map([...tree.entries()].map(([p, sha]) => [p, repo.blobs.get(sha)!]));
		},
	};
}

function makeDevice(
	name: string,
	server: ReturnType<typeof createFakeGitHubServer>,
	opts: {
		formats?: { chat: number; graph: number; settings: number };
		clockIso?: string;
		wrapFetch?: (inner: FetchLike) => FetchLike;
		/** Run like stock LearnHarness: no write hold, only the idle check and the app event count. */
		noHost?: { idle: () => boolean; activity: () => number };
		/** Hears which files sync wrote into the learning folder. */
		onLocalFilesWritten?: (paths: readonly string[]) => void;
		/** Hears each state notice that the app would send to its window. */
		onStateChange?: (status: PublicSyncStatus) => void;
		/** Clock that the test moves. Wins over `clockIso`. */
		now?: () => Date;
	} = {},
) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `lh-chaos-${name}-`));
	const learningDir = path.join(root, "data");
	const pluginDataDir = path.join(root, "plugin-data");
	fs.mkdirSync(learningDir, { recursive: true });
	fs.mkdirSync(pluginDataDir, { recursive: true });
	const notifiedPaths: string[][] = [];
	// One app process: what plugins loaded at start lives as long as this object.
	const build = (loadedCopies: LoadedCopies) => createSyncController({
		loadedCopies,
		learningDirectory: learningDir,
		dataDirectory: pluginDataDir,
		dataFormats: opts.formats ?? { chat: 2, graph: 1, settings: 1 },
		deviceName: name,
		...(opts.onLocalFilesWritten ? { onLocalFilesWritten: opts.onLocalFilesWritten } : {}),
		...(opts.onStateChange ? { onStateChange: opts.onStateChange } : {}),
		fetchImpl: opts.wrapFetch ? opts.wrapFetch(server.fetchImpl) : server.fetchImpl,
		now: opts.now ?? (opts.clockIso ? () => new Date(opts.clockIso!) : () => new Date("2026-11-25T15:30:00Z")),
		...(opts.noHost
			? { isIdleFallback: opts.noHost.idle, appActivity: opts.noHost.activity }
			: {
				host: {
					acquireHold: () => ({ signal: new AbortController().signal, release() {} }),
					onIdle: () => () => {},
					notifyDataChanged: (paths?: readonly string[]) => {
						notifiedPaths.push([...(paths ?? [])]);
					},
					dataFormats: opts.formats ?? { chat: 2, graph: 1, settings: 1 },
				},
			}),
	});
	return {
		root,
		learningDir,
		pluginDataDir,
		ctrl: build(createLoadedCopies()),
		/** Quit and reopen LearnHarness: plugins load their files again from disk. */
		restartApp() { this.ctrl = build(createLoadedCopies()); },
		notifiedPaths,
		write(rel: string, content: string) {
			const full = path.join(learningDir, ...rel.split("/"));
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, content, "utf8");
		},
		read(rel: string): string | null {
			const full = path.join(learningDir, ...rel.split("/"));
			return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
		},
		remove(rel: string) {
			fs.rmSync(path.join(learningDir, ...rel.split("/")), { force: true });
		},
		cleanup() { fs.rmSync(root, { recursive: true, force: true }); },
	};
}

describe("3-device chaos simulator", () => {
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		try {
			for (const fn of cleanups.splice(0)) fn();
		} finally {
			mock.timers.reset();
		}
	});

	/** The real plugin on stock LearnHarness, talking to the fake GitHub. */
	function startPlugin(server: ReturnType<typeof createFakeGitHubServer>, opts: { wrapFetch?: (inner: FetchLike) => FetchLike } = {}) {
		mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-first-upload-"));
		const learning = path.join(root, "data");
		const dataDirectory = path.join(root, "plugin-data");
		fs.mkdirSync(learning, { recursive: true });
		fs.mkdirSync(dataDirectory, { recursive: true });
		const app = { lessonRunning: false };
		const handlers = new Map<string, (input?: unknown) => unknown>();
		const eventListeners: Array<(event: { type: string }) => void> = [];
		const states: PublicSyncStatus[] = [];
		const abort = new AbortController();
		const ctx = {
			signal: abort.signal,
			dataDirectory,
			learning: { directory: learning, listSessions: () => (app.lessonRunning ? [{ busy: true, compacting: false }] : []) },
			events: {
				on: (fn: (event: { type: string }) => void) => { eventListeners.push(fn); return () => {}; },
				emit: (name: string, payload: PublicSyncStatus) => { if (name === "state") states.push(payload); },
			},
			handle: (name: string, fn: (input?: unknown) => unknown) => { handlers.set(name, fn); },
		} as unknown as PluginBackendContext;
		const fetchFn = opts.wrapFetch ? opts.wrapFetch(server.fetchImpl) : server.fetchImpl;
		const network = mock.method(globalThis, "fetch", (input: unknown, init?: RequestInit) => fetchFn(input as string, init as never));
		const stop = activate(ctx);
		cleanups.push(() => {
			stop();
			abort.abort();
			network.mock.restore();
			fs.rmSync(root, { recursive: true, force: true });
		});
		fs.writeFileSync(path.join(dataDirectory, "credentials.json"), JSON.stringify({ token: "tok" }));
		return {
			app,
			/** The learning folder of this device. */
			dir: learning,
			write(rel: string, content: string) {
				const full = path.join(learning, ...rel.split("/"));
				fs.mkdirSync(path.dirname(full), { recursive: true });
				fs.writeFileSync(full, content);
			},
			read: (rel: string): string | null => {
				const full = path.join(learning, ...rel.split("/"));
				return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
			},
			call: (name: string, input?: unknown) => handlers.get(name)!(input) as Promise<Record<string, unknown> & { syncResult?: { status: string } }>,
			status: () => handlers.get("status")!() as PublicSyncStatus,
			/** An app event for plugins, such as side-chats-changed. */
			emit(event: { type: string; chatId?: string }) { for (const fn of eventListeners) fn(event); },
			/** The lesson ends and the app says so. Sync runs after 5 idle seconds, as it does for the learner. */
			async lessonEnds() {
				app.lessonRunning = false;
				const mark = states.length;
				for (const fn of eventListeners) fn({ type: "turn-settled" });
				for (let left = 20_000; left > 0; left -= 1_000) {
					mock.timers.tick(1_000);
					await flush();
				}
				for (let i = 0; i < 3000; i++) {
					await flush();
					const after = states.slice(mark);
					const began = after.findIndex((s) => s.busy);
					if (began >= 0 && after.slice(began).some((s) => !s.busy)) break;
				}
			},
		};
	}

	it("handles side-by-side split-brain answers, stale-tab detection, and 422 CAS push races", async () => {
		const server = createFakeGitHubServer();
		const dev1 = makeDevice("WinPC", server);
		const dev2 = makeDevice("MacBook", server);
		try {
			await dev1.ctrl.connectPat("github_pat_dev1");
			await dev1.ctrl.createAndLinkRepo("learnharness-data");
			dev1.write("chats/chat_q4.json", JSON.stringify({
				id: "chat_q4", title: "Linear Algebra",
				messages: [{ id: "m1", role: "user", content: "start" }, { id: "m2", role: "assistant", content: "Question 4?" }],
			}));
			await dev1.ctrl.sync();

			await dev2.ctrl.connectPat("github_pat_dev2");
			await dev2.ctrl.linkExistingRepo("alice/learnharness-data");
			await dev2.ctrl.sync();
			assert.ok(dev2.read("chats/chat_q4.json"));

			// Side-by-side: Dev 1 answers Q4 and pushes; Dev 2 STILL has stale 2-message tab AND answers Q4!
			dev1.write("chats/chat_q4.json", JSON.stringify({
				id: "chat_q4", title: "Linear Algebra",
				messages: [
					{ id: "m1", role: "user", content: "start" },
					{ id: "m2", role: "assistant", content: "Question 4?" },
					{ id: "m3_win", role: "user", content: "Answer from WinPC" },
				],
			}));
			await dev1.ctrl.sync();

			// Dev 2 detects remote ahead via 0-quota ETag check before syncing!
			assert.equal((await dev2.ctrl.checkRemoteAhead()).ahead, true);

			// Dev 2 answers Q4 locally too (split-brain) + simulate simultaneous 422 push race!
			dev2.write("chats/chat_q4.json", JSON.stringify({
				id: "chat_q4", title: "Linear Algebra",
				messages: [
					{ id: "m1", role: "user", content: "start" },
					{ id: "m2", role: "assistant", content: "Question 4?" },
					{ id: "m3_mac", role: "user", content: "Answer from MacBook" },
				],
			}));
			server.injectCasConflicts(1);
			const res = await dev2.ctrl.sync();
			assert.equal(res.status, "synced");
			assert.ok(res.resolutions.some((r) => r.action === "forked-chat"));

			// Dev 1 syncs -> BOTH devices now have BOTH timelines (canonical + forked valid session) AND live UI notification fired!
			await dev1.ctrl.sync();
			assert.ok(dev1.notifiedPaths.some((paths) => paths.some((p) => p.startsWith("chats/"))));
			const dev1Chats = fs.readdirSync(path.join(dev1.learningDir, "chats")).sort();
			const dev2Chats = fs.readdirSync(path.join(dev2.learningDir, "chats")).sort();
			assert.equal(dev1Chats.length, 2);
			assert.deepEqual(dev1Chats, dev2Chats);

			// Cancelling a sync via AbortSignal returns "cancelled" cleanly without polluting lastError!
			const ac = new AbortController();
			ac.abort(new Error("Hold cancelled by user."));
			const cancelled = await dev1.ctrl.sync({ signal: ac.signal });
			assert.equal(cancelled.status, "cancelled");
			assert.equal(dev1.ctrl.getStatus().lastError, null);

			// Stale-tab freshness state records latest synced message count & ID for stale-tab-guard!
			const fresh = dev2.ctrl.getStatus().sessionFreshness["chat_q4"];
			assert.ok(fresh);
			assert.equal(fresh.messageCount, 3);
			assert.equal(fresh.lastMessageId, "m3_win");
		} finally {
			dev1.cleanup();
			dev2.cleanup();
		}
	});

	it("isolates API 1 (Windows) vs API 2 (macOS), merges 3-device graph deletions, and notifies Flashcards live reload", async () => {
		const server = createFakeGitHubServer();
		// Intentionally skewed system clocks (1970 vs 2028) to prove zero clock dependence!
		const win = makeDevice("WinPC", server, { clockIso: "1970-01-02T00:00:00Z" });
		const mac = makeDevice("MacBook", server, { clockIso: "2028-05-01T00:00:00Z" });
		const linux = makeDevice("LinuxBox", server, { clockIso: "2026-11-25T15:00:00Z" });
		try {
			await win.ctrl.connectPat("tok");
			await win.ctrl.createAndLinkRepo("learnharness-data");
			win.write("settings.json", JSON.stringify({
				version: 1,
				appearance: { theme: "ivory" },
				models: { strong: { provider: "anthropic", id: "claude-sonnet" } },
				agent: { fileAccess: { restricted: true, folders: ["C:\\Users\\Alice\\Notes"] } },
			}));
			win.write("graph/nodes.jsonl", '{"id":"n_base1"}\n{"id":"n_base2"}\n');
			win.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify({
				version: 1, revision: 1,
				settings: { retention: 0.9, modelOverride: { provider: "anthropic", id: "claude-haiku" } },
				decks: [{ id: "d1", propositionIds: ["p1"] }],
				propositions: { p1: { id: "p1", version: 1, cues: [{ id: "c1" }] } },
				reviews: [{ id: "r1", reviewedAt: "2026-11-24T10:00:00Z", propositionId: "p1", cueId: "c1", rating: 3 }],
				batches: [],
			}));
			await win.ctrl.sync();

			// Mac (API 2 Gemini + POSIX paths) and Linux link & sync
			await mac.ctrl.connectPat("tok");
			await mac.ctrl.linkExistingRepo("alice/learnharness-data");
			mac.write("settings.json", JSON.stringify({
				version: 1,
				appearance: { theme: "midnight" },
				models: { strong: { provider: "google", id: "gemini-2.5-pro" } },
				agent: { fileAccess: { restricted: true, folders: ["/Users/alice/Notes"] } },
			}));
			await mac.ctrl.sync();

			await linux.ctrl.connectPat("tok");
			await linux.ctrl.linkExistingRepo("alice/learnharness-data");
			await linux.ctrl.sync();

			// Verify Mac did NOT get poisoned by Windows C:\ paths or Anthropic model!
			const macSettings = JSON.parse(mac.read("settings.json")!);
			assert.deepEqual(macSettings.models, { strong: { provider: "google", id: "gemini-2.5-pro" } });
			assert.deepEqual(macSettings.agent.fileAccess, { restricted: true, folders: ["/Users/alice/Notes"] });
			assert.equal(macSettings.appearance.theme, "ivory");

			// 3-device graph divergence: Win deletes n_base2 & adds n_win; Mac adds n_mac; Linux adds n_linux
			win.write("graph/nodes.jsonl", '{"id":"n_base1"}\n{"id":"n_win"}\n');
			mac.write("graph/nodes.jsonl", '{"id":"n_base1"}\n{"id":"n_base2"}\n{"id":"n_mac"}\n');
			linux.write("graph/nodes.jsonl", '{"id":"n_base1"}\n{"id":"n_base2"}\n{"id":"n_linux"}\n');

			// Dual Flashcards reviews on Win & Mac
			const winCards = JSON.parse(win.read("core-plugin-data/flashcards/flashcards.json")!);
			winCards.reviews.push({ id: "r_win", reviewedAt: "2026-11-25T11:00:00Z", propositionId: "p1", cueId: "c1", rating: 4 });
			win.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify(winCards));

			const macCards = JSON.parse(mac.read("core-plugin-data/flashcards/flashcards.json")!);
			macCards.reviews.push({ id: "r_mac", reviewedAt: "2026-11-25T12:00:00Z", propositionId: "p1", cueId: "c1", rating: 2 });
			mac.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify(macCards));

			await win.ctrl.sync();
			const macSync = await mac.ctrl.sync();
			assert.equal(macSync.status, "synced");
			assert.ok(
				mac.notifiedPaths.some((paths) => paths.includes("core-plugin-data/flashcards/flashcards.json")),
				"Flashcards updates should notify host live instead of requesting a restart",
			);

			await linux.ctrl.sync();
			await win.ctrl.sync();
			await mac.ctrl.sync();

			// All 3 devices converged: n_base2 stays DELETED, and n_win + n_mac + n_linux ALL survived!
			for (const d of [win, mac, linux]) {
				const ids = d.read("graph/nodes.jsonl")!.trim().split("\n").map((l) => (JSON.parse(l) as { id: string }).id).sort();
				assert.deepEqual(ids, ["n_base1", "n_linux", "n_mac", "n_win"]);
				const fc = JSON.parse(d.read("core-plugin-data/flashcards/flashcards.json")!);
				assert.equal(fc.reviews.length, 3);
			}
		} finally {
			win.cleanup();
			mac.cleanup();
			linux.cleanup();
		}
	});

	it("encrypts end-to-end across devices, refuses wrong passphrase, refuses foreign repos, and survives mid-upload crashes", async () => {
		const server = createFakeGitHubServer();
		server.seedRepo("alice", "personal-blog", { "README.md": "# My Blog" });

		const dev1 = makeDevice("Dev1", server);
		const dev2 = makeDevice("Dev2", server);
		const olderApp = makeDevice("OldApp", server, { formats: { chat: 1, graph: 1, settings: 1 } });
		try {
			// Foreign non-empty repo is hard-refused!
			await dev1.ctrl.connectPat("tok");
			await assert.rejects(() => dev1.ctrl.linkExistingRepo("alice/personal-blog"), /non-LearnHarness files/);

			// Create clean sync repo & enable AES-256-GCM encryption
			await dev1.ctrl.createAndLinkRepo("encrypted-sync");
			dev1.write("chats/c_secret.json", JSON.stringify({ id: "c_secret", title: "Top Secret Notes", messages: [] }));
			await dev1.ctrl.sync();
			await dev1.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });

			// Verify remote GitHub blobs are genuinely ciphertext (no plaintext leakage!)
			const remoteBlobs = server.headFiles("alice", "encrypted-sync");
			const rawRemoteChat = remoteBlobs.get("chats/c_secret.json")!;
			assert.equal(rawRemoteChat.subarray(0, 4).toString("ascii"), "LHS1");
			assert.equal(rawRemoteChat.includes(Buffer.from("Top Secret Notes")), false);

			// Dev 2 links encrypted repo: locked until passphrase, rejects wrong passphrase, unlocks with right one!
			await dev2.ctrl.connectPat("tok");
			const link = await dev2.ctrl.linkExistingRepo("alice/encrypted-sync");
			assert.equal(link.remoteEncrypted, true);
			assert.equal((await dev2.ctrl.sync()).status, "locked");
			await assert.rejects(() => dev2.ctrl.setEncryption({ enabled: true, passphrase: "wrong-password" }), /Incorrect encryption passphrase/);
			await dev2.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			const dev2Sync = await dev2.ctrl.sync();
			assert.equal(dev2Sync.status, "synced");
			assert.match(dev2.read("chats/c_secret.json")!, /Top Secret Notes/);

			// Older app build (chat v1 < v2) refuses honestly before touching disk!
			await olderApp.ctrl.connectPat("tok");
			await assert.rejects(() => olderApp.ctrl.linkExistingRepo("alice/encrypted-sync"), /Update LearnHarness/);

			// Mid-upload crash (laptop lid closes after 1 blob) leaves remote ref 100% atomic & intact!
			const shaBeforeCrash = server.repos.get("alice/encrypted-sync")!.refs.get("main");
			dev1.write("chats/c_a.json", JSON.stringify({ id: "c_a", title: "A", messages: [] }));
			dev1.write("chats/c_b.json", JSON.stringify({ id: "c_b", title: "B", messages: [] }));
			server.injectMidUploadCrashAfter(1);
			await assert.rejects(() => dev1.ctrl.sync(), /Simulated laptop lid close/);
			assert.equal(server.repos.get("alice/encrypted-sync")!.refs.get("main"), shaBeforeCrash);

			// Recovery after crash succeeds cleanly!
			server.injectMidUploadCrashAfter(null);
			assert.equal((await dev1.ctrl.sync()).status, "synced");
			assert.equal((await dev2.ctrl.sync()).status, "synced");
			assert.ok(dev2.read("chats/c_a.json"));
			assert.ok(dev2.read("chats/c_b.json"));

			// Encryption mismatch recovery: Dev 1 disables encryption -> Dev 2 detects mismatch & recovers cleanly!
			await dev1.ctrl.setEncryption({ enabled: false });
			await assert.rejects(() => dev2.ctrl.sync(), /unencrypted on GitHub/);
			assert.equal(dev2.ctrl.getStatus().encryptionMismatch, true);
			const recovered = await dev2.ctrl.acceptUnencryptedRemote();
			assert.notEqual(recovered.status, "locked");
			assert.equal(dev2.ctrl.getStatus().encryptionMismatch, false);
			assert.equal(dev2.ctrl.getStatus().encryptionEnabled, false);
		} finally {
			dev1.cleanup();
			dev2.cleanup();
			olderApp.cleanup();
		}
	});

	it("auto-discovers existing learnharness-data repo on Device 2 in zero extra clicks", async () => {
		const server = createFakeGitHubServer();
		const dev1 = makeDevice("WinPC", server);
		const dev2 = makeDevice("MacBook", server);
		try {
			await dev1.ctrl.connectPat("tok1");
			await dev1.ctrl.createAndLinkRepo("learnharness-data");
			dev1.write("chats/c_auto.json", JSON.stringify({ id: "c_auto", title: "Auto Discovered Lesson", messages: [] }));
			await dev1.ctrl.sync();

			// Dev 2 connects -> tryAutoDiscoverDefaultRepo finds alice/learnharness-data & pulls immediately!
			await dev2.ctrl.connectPat("tok2");
			const discovered = await dev2.ctrl.tryAutoDiscoverDefaultRepo();
			assert.equal(discovered.discovered, true);
			assert.equal(discovered.repo?.repo, "learnharness-data");
			assert.equal(discovered.syncResult?.status, "synced");
			assert.match(dev2.read("chats/c_auto.json")!, /Auto Discovered Lesson/);
			assert.ok(dev2.notifiedPaths.some((p) => p.includes("chats/c_auto.json")));
		} finally {
			dev1.cleanup();
			dev2.cleanup();
		}
	});

	it("merges peer commits before orphan encryption toggle, works on empty repos, strips local settings, and skips corrupt local files", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		const emptyDev = makeDevice("EmptyDev", server);
		try {
			// H5 regression: enabling encryption on a brand-new completely EMPTY repo works cleanly!
			await emptyDev.ctrl.connectPat("tok_empty");
			await emptyDev.ctrl.createAndLinkRepo("brand-new-empty");
			const encEmpty = await emptyDev.ctrl.setEncryption({ enabled: true, passphrase: "empty-repo-pass" });
			assert.deepEqual(encEmpty, { enabled: true });

			// C2 regression: DevA & DevB sync; DevB pushes a new chat; DevA (stale!) toggles encryption -> DevB's chat MUST survive on BOTH!
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("shared-enc");
			devA.write("settings.json", JSON.stringify({
				version: 1,
				appearance: { theme: "dark" },
				claudeCode: { enabled: true },
				models: { strong: { provider: "anthropic", id: "claude-sonnet" } },
				agent: { fileAccess: { restricted: true, folders: ["C:\\Private\\Notes"] } },
			}));
			devA.write("chats/c_initial.json", JSON.stringify({ id: "c_initial", title: "Init", messages: [] }));
			await devA.ctrl.sync();

			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/shared-enc");
			await devB.ctrl.sync();
			devB.write("chats/c_peer_work.json", JSON.stringify({ id: "c_peer_work", title: "Peer Unpulled Work", messages: [] }));
			await devB.ctrl.sync();

			// DevA enables encryption WITHOUT manually pulling first -> pre-sync merges c_peer_work BEFORE orphan commit!
			await devA.ctrl.setEncryption({ enabled: true, passphrase: "shared-secret-2026" });
			assert.ok(devA.read("chats/c_peer_work.json"));
			// Now disable encryption -> verify remote plaintext settings.json NEVER leaks models/fileAccess/claudeCode!
			await devA.ctrl.setEncryption({ enabled: false });
			const remoteSettings = JSON.parse(server.headFiles("alice", "shared-enc").get("settings.json")!.toString("utf8"));
			assert.equal("models" in remoteSettings, false);
			assert.equal("claudeCode" in remoteSettings, false);
			assert.equal(remoteSettings.agent?.fileAccess, undefined);
			// DevB accepts unencrypted repo & syncs -> c_peer_work is STILL intact on DevB too!
			await devB.ctrl.acceptUnencryptedRemote();
			assert.ok(devB.read("chats/c_peer_work.json"));

			// M3 regression: one damaged local JSONL line warns and skips without bricking sync or deleting remote!
			devA.write("graph/nodes.jsonl", '{"id":"n1"}\n{torn-trailing-line');
			devA.write("chats/c_healthy.json", JSON.stringify({ id: "c_healthy", title: "Still Syncs", messages: [] }));
			const res = await devA.ctrl.sync();
			assert.equal(res.status, "synced");
			assert.ok(res.warnings.some((w) => w.includes("graph/nodes.jsonl")));
			await devB.ctrl.sync();
			assert.ok(devB.read("chats/c_healthy.json"));
		} finally {
			devA.cleanup();
			devB.cleanup();
			emptyDev.cleanup();
		}
	});

	it("supports pre-upload encryption (zero plaintext commits), preserves skipped-file blob cache, ETag short-circuits, retries 429s, omits scope for GitHub Apps, and aborts runPool siblings", async () => {
		const server = createFakeGitHubServer();
		const dev1 = makeDevice("Dev1", server);
		const dev2 = makeDevice("Dev2", server);
		try {
			// 1. GitHub App (Iv...) omits OAuth scope; classic OAuth App (Ov...) requests "repo".
			await dev1.ctrl.startDeviceLogin("Iv23li_github_app");
			assert.equal("scope" in (server.lastDeviceCodeBody ?? {}), false);
			await dev1.ctrl.startDeviceLogin("Ov23li_oauth_app");
			assert.equal(server.lastDeviceCodeBody?.scope, "repo");

			// 2. Pre-upload encryption: commit #1 is ALREADY ciphertext — zero plaintext blobs ever touch GitHub!
			await dev1.ctrl.connectPat("tok_enc_first");
			await dev1.ctrl.createAndLinkRepo("zero-plaintext-repo");
			dev1.write("chats/c_zero.json", JSON.stringify({ id: "c_zero", title: "Never Plaintext", messages: [] }));
			const initialEncryption = createEncryptionMeta("zero-plaintext-pass");
			const firstSync = await dev1.ctrl.sync({ initialEncryption });
			assert.equal(firstSync.status, "synced");
			const repoObj = server.repos.get("alice/zero-plaintext-repo")!;
			for (const blob of repoObj.blobs.values()) {
				assert.equal(blob.includes(Buffer.from("Never Plaintext")), false, "plaintext must never exist in any GitHub blob");
			}
			const headChat = server.headFiles("alice", "zero-plaintext-repo").get("chats/c_zero.json")!;
			assert.equal(headChat.subarray(0, 4).toString("ascii"), "LHS1");

			// 3. ETag 304 short-circuit on unchanged sync() spends 0 fetchTree calls!
			await dev1.ctrl.checkRemoteAhead(); // populates remoteEtag
			server.resetTreeGets();
			const noopSync = await dev1.ctrl.sync();
			assert.equal(noopSync.status, "up-to-date");
			assert.equal(server.treeGets, 0, "ETag 304 short-circuit must skip fetchTree");

			// 4. HTTP 429 retry/backoff succeeds automatically!
			server.injectRateLimits(2);
			dev1.write("chats/c_retry.json", JSON.stringify({ id: "c_retry", title: "After 429", messages: [] }));
			const retriedSync = await dev1.ctrl.sync();
			assert.equal(retriedSync.status, "synced");

			// 5. Skipped-file remoteBlobSha cache preservation: damaged local file must NOT poison blob cache with remote's newer SHA!
			await dev2.ctrl.connectPat("tok_dev2");
			await dev2.ctrl.linkExistingRepo("alice/zero-plaintext-repo");
			await dev2.ctrl.setEncryption({ enabled: true, passphrase: "zero-plaintext-pass" });
			await dev2.ctrl.sync();

			// Dev1 updates graph/nodes.jsonl and pushes.
			dev1.write("graph/nodes.jsonl", '{"id":"n_from_dev1"}\n');
			await dev1.ctrl.sync();
			// Dev2 temporarily has a damaged graph/nodes.jsonl while syncing another file.
			dev2.write("graph/nodes.jsonl", "{damaged-json-line");
			dev2.write("chats/c_other.json", JSON.stringify({ id: "c_other", title: "Other", messages: [] }));
			const skippedSync = await dev2.ctrl.sync();
			assert.equal(skippedSync.status, "synced");
			// Dev2 repairs (deletes) the damaged file and re-syncs -> MUST pull n_from_dev1!
			dev2.remove("graph/nodes.jsonl");
			const repairedSync = await dev2.ctrl.sync();
			assert.equal(repairedSync.status, "synced");
			assert.match(dev2.read("graph/nodes.jsonl") ?? "", /n_from_dev1/);

			// 6. runPool aborts sibling workers immediately on first failure.
			let siblingAborted = false;
			const abortingClient = createGitHubClient({
				token: "tok",
				fetchImpl: async (url, init) => {
					const s = String(url);
					if (s.endsWith("/sha_fail")) return new Response(JSON.stringify({ message: "boom" }), { status: 500 });
					return new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener("abort", () => {
							siblingAborted = true;
							reject(new DOMException("Aborted", "AbortError"));
						}, { once: true });
					});
				},
			});
			await assert.rejects(() => abortingClient.fetchBlobs("alice", "r", [
				{ path: "a", sha: "sha_fail" },
				{ path: "b", sha: "sha_slow" },
			]));
			assert.equal(siblingAborted, true);
		} finally {
			dev1.cleanup();
			dev2.cleanup();
		}
	});

	it("pulls a peer's push after the remote-ahead poll when this device has no edits", async () => {
		const server = createFakeGitHubServer();
		const dev1 = makeDevice("WinPC", server);
		const dev2 = makeDevice("MacBook", server);
		try {
			await dev1.ctrl.connectPat("github_pat_dev1");
			await dev1.ctrl.createAndLinkRepo("learnharness-data");
			dev1.write("chats/c1.json", JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1", role: "user", content: "v1" }] }));
			await dev1.ctrl.sync();
			await dev2.ctrl.connectPat("github_pat_dev2");
			await dev2.ctrl.linkExistingRepo("alice/learnharness-data");
			await dev2.ctrl.sync();

			dev1.write("chats/c1.json", JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1", role: "user", content: "v1" }, { id: "m2", role: "user", content: "v2" }] }));
			await dev1.ctrl.sync();

			// The 60 s poll sees the peer's push, then auto-sync runs with no local edits.
			assert.equal((await dev2.ctrl.checkRemoteAhead()).ahead, true);
			assert.equal((await dev2.ctrl.checkRemoteAhead()).ahead, true, "a second poll must still report the remote ahead");
			const result = await dev2.ctrl.sync();
			assert.equal(result.status, "synced");
			assert.match(dev2.read("chats/c1.json") ?? "", /"v2"/);
			assert.equal((await dev2.ctrl.checkRemoteAhead()).ahead, false);
		} finally {
			dev1.cleanup();
			dev2.cleanup();
		}
	});

	it("offers Sign in with GitHub out of the box, also after upgrade from 0.2.0", async () => {
		const server = createFakeGitHubServer();
		const fresh = makeDevice("Fresh", server);
		const upgraded = makeDevice("Upgraded", server);
		const savedEnv = process.env.LH_GITHUB_CLIENT_ID;
		delete process.env.LH_GITHUB_CLIENT_ID;
		try {
			assert.match(BUILT_IN_CLIENT_ID, /^Ov23[A-Za-z0-9]+$/, "one OAuth app client ID");
			assert.equal(fresh.ctrl.getStatus().clientId, BUILT_IN_CLIENT_ID);

			// 0.2.0 saved the empty ID with every state write.
			fs.writeFileSync(path.join(upgraded.pluginDataDir, "state.json"), JSON.stringify({ clientId: "", autoSync: true }));
			assert.equal(upgraded.ctrl.getStatus().clientId, BUILT_IN_CLIENT_ID);

			await fresh.ctrl.startDeviceLogin();
			assert.equal(server.lastDeviceCodeBody?.client_id, BUILT_IN_CLIENT_ID);
			assert.equal(server.lastDeviceCodeBody?.scope, "repo", "one sign-in can create and sync the private repo");
		} finally {
			if (savedEnv === undefined) delete process.env.LH_GITHUB_CLIENT_ID;
			else process.env.LH_GITHUB_CLIENT_ID = savedEnv;
			fresh.cleanup();
			upgraded.cleanup();
		}
	});

	describe("sign-in token renewal", () => {
		const chat = (text: string) => JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1", role: "user", content: text }] });
		const signedInDevice = async (server: ReturnType<typeof createFakeGitHubServer>, clock: { at: Date }) => {
			const dev = makeDevice("Laptop", server, { now: () => clock.at });
			await dev.ctrl.startDeviceLogin();
			assert.equal((await dev.ctrl.pollDeviceLogin()).status, "authorized");
			await dev.ctrl.createAndLinkRepo("learnharness-data");
			dev.write("chats/c1.json", chat("v1"));
			assert.equal((await dev.ctrl.sync()).status, "synced");
			assert.equal(server.lastAuth, "Bearer ghu_1");
			return dev;
		};
		const later = (clock: { at: Date }, hours: number) => { clock.at = new Date(clock.at.getTime() + hours * 3_600_000); };

		it("renews the 8 hour token by itself, once, even when two calls need it at the same time", async () => {
			const server = createFakeGitHubServer();
			const clock = { at: new Date("2026-12-12T10:00:00Z") };
			const dev = await signedInDevice(server, clock);
			try {
				later(clock, 8);
				dev.write("chats/c1.json", chat("v2"));
				const [, synced] = await Promise.all([dev.ctrl.checkRemoteAhead(), dev.ctrl.sync()]);
				assert.equal(synced.status, "synced");
				assert.equal(server.refreshCalls, 1, "one renewal for both calls");
				assert.equal(server.lastAuth, "Bearer ghu_2");
				const creds = JSON.parse(fs.readFileSync(path.join(dev.pluginDataDir, "credentials.json"), "utf8"));
				assert.equal(creds.token, "ghu_2");
				assert.equal(creds.refreshToken, "ghr_2", "the new renewal token replaces the used one");
				assert.equal(dev.ctrl.getStatus().tokenInvalid, false);
			} finally {
				dev.cleanup();
			}
		});

		it("asks to sign in again when GitHub refuses the renewal", async () => {
			const server = createFakeGitHubServer();
			const clock = { at: new Date("2026-12-12T10:00:00Z") };
			const dev = await signedInDevice(server, clock);
			try {
				server.revokeRenewal();
				later(clock, 9);
				dev.write("chats/c1.json", chat("v2"));
				await dev.ctrl.sync().catch(() => {});
				const status = dev.ctrl.getStatus();
				assert.equal(status.tokenInvalid, true);
				assert.match(status.lastError ?? "", /sign in again/i);
			} finally {
				dev.cleanup();
			}
		});

		it("stops renewing after the learner switches to one pasted token", async () => {
			const server = createFakeGitHubServer();
			const clock = { at: new Date("2026-12-12T10:00:00Z") };
			const dev = await signedInDevice(server, clock);
			try {
				await dev.ctrl.connectPat("github_pat_pasted");
				later(clock, 9);
				dev.write("chats/c1.json", chat("v2"));
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assert.equal(server.refreshCalls, 0);
				assert.equal(server.lastAuth, "Bearer github_pat_pasted");
			} finally {
				dev.cleanup();
			}
		});
	});

	// Found by Max Blazhin (pluxury-mp4) in PR #1.
	it("drops one ahead check that finishes after the device switched repos", async () => {
		const server = createFakeGitHubServer();
		server.seedRepo("alice", "repo-a");
		server.seedRepo("alice", "repo-b");
		let pauseNextRepoARead = false;
		let reached!: () => void;
		const reachedRead = new Promise<void>((resolve) => { reached = resolve; });
		let release!: () => void;
		const released = new Promise<void>((resolve) => { release = resolve; });
		const laptop = makeDevice("Laptop", server, {
			wrapFetch: (inner) => async (url, init) => {
				if (pauseNextRepoARead && String(url).includes("/repos/alice/repo-a/git/ref/heads/")) {
					pauseNextRepoARead = false;
					reached();
					await released;
				}
				return inner(url, init);
			},
		});
		const desktop = makeDevice("Desktop", server);
		try {
			await laptop.ctrl.connectPat("github_pat_laptop");
			await laptop.ctrl.linkExistingRepo("alice/repo-a");
			assert.equal(laptop.ctrl.getStatus().remoteAhead, false, "setup: repo A is empty");

			pauseNextRepoARead = true;
			const check = laptop.ctrl.checkRemoteAhead();
			await reachedRead;

			// While the check waits on GitHub: another device pushes to repo A, and the laptop moves to repo B.
			await desktop.ctrl.connectPat("github_pat_desktop");
			await desktop.ctrl.linkExistingRepo("alice/repo-a");
			desktop.write("chats/c1.json", JSON.stringify({ id: "c1", title: "T", messages: [] }));
			assert.equal((await desktop.ctrl.sync()).status, "synced");
			laptop.ctrl.disconnect();
			await laptop.ctrl.connectPat("github_pat_laptop");
			await laptop.ctrl.linkExistingRepo("alice/repo-b");

			release();
			await check;
			const status = laptop.ctrl.getStatus();
			assert.equal(status.repo?.repo, "repo-b");
			assert.equal(status.remoteAhead, false, "repo A's new commit must not mark repo B as ahead");
			assert.equal(status.remoteEtag, null, "repo A's ETag must not be saved for repo B");
		} finally {
			release();
			laptop.cleanup();
			desktop.cleanup();
		}
	});

	it("keeps one new token valid when the ahead check of the old token comes back 401", async () => {
		const server = createFakeGitHubServer();
		let pauseNextRead = false;
		let reached!: () => void;
		const reachedRead = new Promise<void>((resolve) => { reached = resolve; });
		let release!: () => void;
		const released = new Promise<void>((resolve) => { release = resolve; });
		const laptop = makeDevice("Laptop", server, {
			wrapFetch: (inner) => async (url, init) => {
				if (pauseNextRead && String(url).includes("/git/ref/heads/")) {
					pauseNextRead = false;
					reached();
					await released;
					return new Response(JSON.stringify({ message: "Bad credentials" }), { status: 401, headers: { "Content-Type": "application/json" } });
				}
				return inner(url, init);
			},
		});
		try {
			await laptop.ctrl.connectPat("github_pat_old");
			await laptop.ctrl.createAndLinkRepo("learnharness-data");
			laptop.write("chats/c1.json", JSON.stringify({ id: "c1", title: "T", messages: [] }));
			assert.equal((await laptop.ctrl.sync()).status, "synced");

			pauseNextRead = true;
			const check = laptop.ctrl.checkRemoteAhead();
			await reachedRead;
			await laptop.ctrl.connectPat("github_pat_new");
			release();
			await check;
			assert.equal(laptop.ctrl.getStatus().tokenInvalid, false, "the old token's 401 must not mark the new token dead");
		} finally {
			release();
			laptop.cleanup();
		}
	});

	it("never overwrites a peer's push made during an encryption switch", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("race-enc");
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await devA.ctrl.sync();
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/race-enc");
			await devB.ctrl.sync();

			// DevB pushes after DevA read the head but before DevA's branch move, whichever call moves it.
			let pushed = false;
			const peerPush = async () => {
				if (pushed) return;
				pushed = true;
				devB.write("chats/peer.json", JSON.stringify({ id: "peer", title: "Peer", messages: [] }));
				assert.equal((await devB.ctrl.sync()).status, "synced");
			};
			server.beforeNextRefSwap(peerPush);
			server.beforeNextRefPatch(peerPush);
			await assert.rejects(
				() => devA.ctrl.setEncryption({ enabled: true, passphrase: "race-pass-2026" }),
				/Another device pushed to GitHub while updating encryption/,
			);
			assert.ok(server.headFiles("alice", "race-enc").has("chats/peer.json"), "peer's push must survive on GitHub");

			// Retry after the failed switch picks up the peer's chat and keeps it.
			await devA.ctrl.setEncryption({ enabled: true, passphrase: "race-pass-2026" });
			assert.ok(devA.read("chats/peer.json"));
			assert.ok(server.headFiles("alice", "race-enc").has("chats/peer.json"));
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("never overwrites a peer's first push when encryption is switched on for an empty repository", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("empty-race");
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/empty-race");
			devB.write("chats/peer.json", JSON.stringify({ id: "peer", title: "Peer", messages: [] }));

			// The branch is still empty when DevA looks, and DevB fills it before DevA's switch starts.
			server.afterNextEmptyRefRead(async () => {
				assert.equal((await devB.ctrl.sync()).status, "synced");
			});
			await assert.rejects(
				() => devA.ctrl.setEncryption({ enabled: true, passphrase: "race-pass-2026" }),
				/Another device pushed to GitHub while updating encryption/,
			);
			assert.ok(server.headFiles("alice", "empty-race").has("chats/peer.json"), "peer's push must survive on GitHub");
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("never overwrites an app save that lands while the sync is pushing, and merges it on the next sync", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		const padFile = "core-plugin-data/drawing-pad/settings.json";
		const pad = (fields: Record<string, unknown>) => JSON.stringify({ revision: 1, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 50, ...fields });
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("save-during-push");
			devA.write(padFile, pad({}));
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await devA.ctrl.sync();
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/save-during-push");
			await devB.ctrl.sync();

			// DevA changes the image scale and pushes.
			devA.write(padFile, pad({ revision: 2, imageScale: 80 }));
			await devA.ctrl.sync();

			// DevB has its own edit to push, so its sync pushes and then pulls the pad file.
			devB.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Renamed on B", messages: [] }));
			// While DevB's push is in flight, DevB's app saves a new ink colour.
			server.beforeNextRefPatch(() => { devB.write(padFile, pad({ revision: 2, darkInkColor: "#123456" })); });
			const first = await devB.ctrl.sync();
			assert.equal(first.status, "synced");
			assert.equal(JSON.parse(devB.read(padFile)!).darkInkColor, "#123456", "the save made during the push survives");
			assert.equal(first.touchesPluginData, false, "no plugin data file landed on this device");

			const second = await devB.ctrl.sync();
			assert.equal(second.status, "synced");
			assert.equal(second.touchesPluginData, true, "the merged pad file landed on this device");
			const merged = JSON.parse(devB.read(padFile)!);
			assert.equal(merged.darkInkColor, "#123456");
			assert.equal(merged.imageScale, 80, "the peer's change is merged in, not reverted");
			const remote = JSON.parse(server.headFiles("alice", "save-during-push").get(padFile)!.toString("utf8"));
			assert.equal(remote.darkInkColor, "#123456");
			assert.equal(remote.imageScale, 80);
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("tells the app which files landed when applying remote changes fails partway", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		const padFile = "core-plugin-data/drawing-pad/settings.json";
		const chat = (title: string) => JSON.stringify({ id: "c1", title, messages: [] });
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("partial-apply");
			devA.write("chats/c1.json", chat("v1"));
			devA.write(padFile, JSON.stringify({ revision: 1, imageScale: 50 }));
			await devA.ctrl.sync();
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/partial-apply");
			await devB.ctrl.sync();

			devA.write("chats/c1.json", chat("v2"));
			devA.write(padFile, JSON.stringify({ revision: 2, imageScale: 80 }));
			await devA.ctrl.sync();

			// A plain file where DevB's drawing-pad folder belongs lets the chat land, then fails the pad write.
			fs.rmSync(path.join(devB.learningDir, "core-plugin-data", "drawing-pad"), { recursive: true });
			fs.writeFileSync(path.join(devB.learningDir, "core-plugin-data", "drawing-pad"), "in the way");
			devB.notifiedPaths.length = 0;
			await assert.rejects(() => devB.ctrl.sync());
			assert.deepEqual(devB.notifiedPaths.flat(), ["chats/c1.json"], "the app hears about the file that did change");
			assert.match(devB.read("chats/c1.json") ?? "", /v2/);
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("uses a new encryption key saved before the push when the app stopped before keeping it", async () => {
		const server = createFakeGitHubServer();
		const dev = makeDevice("Dev", server);
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("pending-key");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await dev.ctrl.sync();
			await dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			// Rewind credentials to the moment after the push and before the key was kept.
			const credFile = path.join(dev.pluginDataDir, "credentials.json");
			const creds = JSON.parse(fs.readFileSync(credFile, "utf8")) as Record<string, string>;
			fs.writeFileSync(credFile, JSON.stringify({ token: creds.token, pendingEncryptionKey: creds.encryptionKey }));
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Two", messages: [] }));
			const result = await dev.ctrl.sync();
			assert.equal(result.status, "synced", "no passphrase needed");
			const after = JSON.parse(fs.readFileSync(credFile, "utf8")) as Record<string, string>;
			assert.equal(after.encryptionKey, creds.encryptionKey);
			assert.equal(after.pendingEncryptionKey, undefined);
		} finally {
			dev.cleanup();
		}
	});

	it("never uploads this device's files in plain text while switching encryption on", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("plain-switch");
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Peer chat", messages: [] }));
			await devA.ctrl.sync();
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/plain-switch");
			devB.write("chats/c2.json", JSON.stringify({ id: "c2", title: "Secret", messages: [] }));

			await devB.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			assert.equal(devB.ctrl.getStatus().encryptionEnabled, true);
			const head = server.headFiles("alice", "plain-switch");
			assert.equal(head.has("chats/c2.json"), true, "pushed once encrypted");
			assert.equal(head.has("chats/c1.json"), true, "the peer's chat stays on GitHub");
			assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "Peer chat", "the peer's data was pulled first");
			for (const repo of server.repos.values()) {
				for (const blob of repo.blobs.values()) {
					assert.equal(blob.toString("utf8").includes("Secret"), false, "no blob ever held the chat in plain text");
				}
			}
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("refuses to push unencrypted when encryption was asked for but another device pushed plain data first", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("plain-first");
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Plain", messages: [] }));
			await devA.ctrl.sync();
			const headBefore = server.headFiles("alice", "plain-first");

			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/plain-first");
			devB.write("chats/c2.json", JSON.stringify({ id: "c2", title: "Secret", messages: [] }));
			const initialEncryption = createEncryptionMeta("my-strong-passphrase");
			await assert.rejects(() => devB.ctrl.sync({ initialEncryption }), /unencrypted data in this repository/);
			assert.equal(devB.ctrl.getStatus().encryptionMismatch, true, "asks the learner to choose");
			assert.equal(server.headFiles("alice", "plain-first").has("chats/c2.json"), false, "nothing pushed in plain text");
			assert.equal(server.headFiles("alice", "plain-first").size, headBefore.size);
			// The message offers turning encryption on from Settings: that path must work.
			await devB.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			assert.equal(devB.ctrl.getStatus().encryptionEnabled, true);
			assert.equal(devB.ctrl.getStatus().encryptionMismatch, false);
			assert.equal(server.headFiles("alice", "plain-first").has("chats/c2.json"), true, "pushed once encrypted");
			assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "Plain", "the peer's data was pulled first");
			for (const repo of server.repos.values()) {
				for (const blob of repo.blobs.values()) {
					assert.equal(blob.toString("utf8").includes("Secret"), false, "no blob ever held the chat in plain text");
				}
			}
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("refuses an encryption switch while files cannot be read, so they never vanish from GitHub", async () => {
		const server = createFakeGitHubServer();
		const dev = makeDevice("Dev", server);
		const graph = "graph/nodes.jsonl";
		const torn = '{"id":"n1"}\n{torn-trailing-line';
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("unreadable-switch");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			dev.write(graph, '{"id":"n1"}\n');
			await dev.ctrl.sync();

			// A file this device cannot read right now must not vanish from every device.
			dev.write(graph, torn);
			await assert.rejects(
				() => dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" }),
				/Encryption was not changed: .*graph\/nodes\.jsonl/,
			);
			const plain = JSON.parse(server.headFiles("alice", "unreadable-switch").get("sync-manifest.json")!.toString("utf8"));
			assert.equal(plain.encryption, undefined, "remote stays unencrypted after the refused switch");
			assert.equal(server.headFiles("alice", "unreadable-switch").has(graph), true, "the file stays on GitHub");

			// Once the file is readable again the switch works, and so does the way back.
			dev.write(graph, '{"id":"n1"}\n');
			await dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			dev.write(graph, torn);
			await assert.rejects(
				() => dev.ctrl.setEncryption({ enabled: false }),
				/Encryption was not changed: .*graph\/nodes\.jsonl/,
			);
			const manifest = JSON.parse(server.headFiles("alice", "unreadable-switch").get("sync-manifest.json")!.toString("utf8"));
			assert.equal(manifest.encryption?.enabled, true, "remote stays encrypted after the refused switch");
			assert.equal(server.headFiles("alice", "unreadable-switch").has(graph), true, "the file stays on GitHub");
		} finally {
			dev.cleanup();
		}
	});

	it("records what it pushed when a sync stops after the push, so a peer's later undo is not reverted", async () => {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DevA", server);
		const devB = makeDevice("DevB", server);
		const padFile = "core-plugin-data/drawing-pad/settings.json";
		const pad = (fields: Record<string, unknown>) => JSON.stringify({ revision: 1, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 50, ...fields });
		try {
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo("stop-after-push");
			devA.write(padFile, pad({}));
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await devA.ctrl.sync();
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo("alice/stop-after-push");
			await devB.ctrl.sync();

			// DevA edits the chat so DevB's next sync has something to pull after its push.
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "From A", messages: [] }));
			await devA.ctrl.sync();
			// DevB changes the ink colour; its sync is cancelled after GitHub takes the push.
			devB.write(padFile, pad({ revision: 2, darkInkColor: "#111111" }));
			const stop = new AbortController();
			server.beforeNextRefPatch(() => stop.abort());
			const cancelled = await devB.ctrl.sync({ signal: stop.signal });
			assert.equal(cancelled.status, "cancelled");
			assert.equal(cancelled.changedRemote, true);

			// DevA picks up DevB's colour, then puts the original settings back exactly.
			await devA.ctrl.sync();
			assert.equal(JSON.parse(devA.read(padFile)!).darkInkColor, "#111111");
			devA.write(padFile, pad({}));
			await devA.ctrl.sync();

			// With the old base, the original file looks unchanged on GitHub and DevB would push #111111 back.
			const finished = await devB.ctrl.sync();
			assert.equal(finished.status, "synced");
			assert.equal(JSON.parse(devB.read(padFile)!).darkInkColor, "#ffffff", "the peer's undo is kept");
			assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "From A");
			const remote = JSON.parse(server.headFiles("alice", "stop-after-push").get(padFile)!.toString("utf8"));
			assert.equal(remote.darkInkColor, "#ffffff");
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("records the encryption switch it pushed when the connection drops right after the push", async () => {
		const server = createFakeGitHubServer();
		let swapped = false;
		const dev = makeDevice("Dev", server, {
			wrapFetch: (inner) => async (url, init) => {
				const res = await inner(url, init);
				if (String(url).endsWith("/graphql")) swapped = true;
				// The connection drops on the first read after the branch moved.
				else if (swapped && /\/git\/commits\//.test(String(url))) throw new Error("connection lost");
				return res;
			},
		});
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("stop-after-switch");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await dev.ctrl.sync();
			await assert.rejects(() => dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" }));
			swapped = false;

			const repo = server.repos.get("alice/stop-after-switch")!;
			const status = dev.ctrl.getStatus();
			assert.equal(status.encryptionEnabled, true, "this device knows GitHub is encrypted now");
			assert.equal(status.remoteHeadSha, repo.refs.get("main"), "and which commit it pushed");
			const result = await dev.ctrl.sync();
			assert.notEqual(result.status, "locked", "no passphrase needed");
			assert.equal(dev.ctrl.getStatus().encryptionLocked, false);
		} finally {
			dev.cleanup();
		}
	});

	it("refuses to link, relink or disconnect while a sync runs", async () => {
		const server = createFakeGitHubServer();
		const dev = makeDevice("Dev", server);
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("mid-sync");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			const errors: Record<string, unknown> = {};
			const attempt = async (name: string, fn: () => unknown) => {
				try { await fn(); } catch (error) { errors[name] = error; }
			};
			server.beforeNextRefPatch(async () => {
				await attempt("disconnect", () => dev.ctrl.disconnect());
				await attempt("link", () => dev.ctrl.linkExistingRepo("alice/other"));
				await attempt("create", () => dev.ctrl.createAndLinkRepo("another-repo"));
				await attempt("accept", () => dev.ctrl.acceptUnencryptedRemote());
			});
			const first = await dev.ctrl.sync();
			assert.equal(first.status, "synced");
			for (const name of ["disconnect", "link", "create", "accept"]) {
				assert.match(String(errors[name]), /A sync is running/, `${name} is refused`);
			}
			const status = dev.ctrl.getStatus();
			assert.equal(status.connected, true);
			assert.equal(status.repo?.repo, "mid-sync");
			// Once the sync ended, the same calls work again.
			dev.ctrl.disconnect();
			assert.equal(dev.ctrl.getStatus().connected, false);
		} finally {
			dev.cleanup();
		}
	});

	it("lets only one controller sync a data folder at a time", async () => {
		const server = createFakeGitHubServer();
		const dev = makeDevice("Dev", server);
		// The same folder, as after turning the plugin off and on while a sync still runs.
		const second = createSyncController({
			learningDirectory: dev.learningDir,
			dataDirectory: dev.pluginDataDir,
			dataFormats: { chat: 2, graph: 1, settings: 1 },
			deviceName: "Dev",
			fetchImpl: server.fetchImpl,
			host: {
				acquireHold: () => ({ signal: new AbortController().signal, release() {} }),
				onIdle: () => () => {},
				notifyDataChanged: () => {},
				dataFormats: { chat: 2, graph: 1, settings: 1 },
			},
		});
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("one-owner");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			let secondResult: { status: string } | null = null;
			let secondDisconnect: unknown = null;
			server.beforeNextRefPatch(async () => {
				secondResult = await second.sync();
				try { second.disconnect(); } catch (error) { secondDisconnect = error; }
			});
			const first = await dev.ctrl.sync();
			assert.equal(first.status, "synced");
			assert.equal(secondResult!.status, "busy", "the second controller waits its turn");
			assert.match(String(secondDisconnect), /A sync is running/);
			assert.equal((await second.sync()).status, "up-to-date", "free once the first sync ended");
		} finally {
			dev.cleanup();
		}
	});

	it("keeps notes the learner cleared while a sync was running", async () => {
		const server = createFakeGitHubServer();
		let beforeRead: (() => void) | null = null;
		const dev = makeDevice("Dev", server, {
			wrapFetch: (inner) => async (url, init) => {
				if (beforeRead && /\/git\/ref\/heads\//.test(String(url))) {
					const hook = beforeRead;
					beforeRead = null;
					hook();
				}
				return inner(url, init);
			},
		});
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("clear-notes");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			dev.write("settings.json", "{ not json");

			// A sync that pushes: the learner clears the notes while it is mid-push.
			server.beforeNextRefPatch(() => { dev.ctrl.clearNotes(); });
			const pushed = await dev.ctrl.sync();
			assert.equal(pushed.status, "synced");
			assert.ok(pushed.warnings.some((w) => /damaged/.test(w)), "this run found a warning");
			assert.deepEqual(dev.ctrl.getStatus().lastWarnings, [], "the learner's clear is kept");

			// A sync with nothing to do: the learner clears the notes as it starts.
			beforeRead = () => { dev.ctrl.clearNotes(); };
			const idle = await dev.ctrl.sync();
			assert.equal(idle.status, "up-to-date");
			assert.ok(idle.warnings.some((w) => /damaged/.test(w)), "this run found the warning again");
			assert.deepEqual(dev.ctrl.getStatus().lastWarnings, [], "the learner's clear is kept");

			// The next sync reports its notes as usual.
			await dev.ctrl.sync();
			assert.equal(dev.ctrl.getStatus().lastWarnings.some((w) => /damaged/.test(w)), true);
		} finally {
			dev.cleanup();
		}
	});

	it("never pushes a job result still waiting for delivery, and still lets encryption switch on", async () => {
		const server = createFakeGitHubServer();
		const dev = makeDevice("Dev", server);
		const jobFile = "jobs/j1.json";
		const job = (delivery: "pending" | "delivered") => JSON.stringify({
			id: "j1", kind: "research", chatId: "c1", toolCallId: "t1", status: "done", activity: "",
			createdAt: "2026-11-25T15:00:00Z", updatedAt: "2026-11-25T15:00:00Z",
			delivery: { kind: "result", status: delivery },
		});
		try {
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo("job-wait");
			dev.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			dev.write(jobFile, job("pending"));
			const first = await dev.ctrl.sync();
			assert.equal(first.status, "synced");
			assert.equal(server.headFiles("alice", "job-wait").has(jobFile), false, "pending delivery stays on this device");
			// A waiting result does not block switching encryption on.
			await dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" });
			assert.equal(dev.ctrl.getStatus().encryptionEnabled, true);
			assert.equal(server.headFiles("alice", "job-wait").has(jobFile), false);
			assert.equal(dev.read(jobFile), job("pending"), "the waiting result is untouched");

			dev.write(jobFile, job("delivered"));
			await dev.ctrl.sync();
			assert.equal(server.headFiles("alice", "job-wait").has(jobFile), true, "pushed once delivered");
		} finally {
			dev.cleanup();
		}
	});

	describe("when the GitHub sync branch is missing or empty", () => {
		const LEARNER: Record<string, string> = {
			"chats/c1.json": JSON.stringify({ id: "c1", title: "Linear Algebra", messages: [{ id: "m1", role: "user", content: "What is a basis?" }] }),
			"graph/nodes.jsonl": '{"id":"n_basis"}\n',
			"core-plugin-data/flashcards/flashcards.json": JSON.stringify({ version: 1, revision: 1, settings: {}, decks: [], propositions: {}, reviews: [], batches: [] }),
		};
		/** A device that has synced everything once, so its saved base lists every file. */
		async function syncedDevice(server: ReturnType<typeof createFakeGitHubServer>, repoName: string, wrapFetch?: (inner: FetchLike) => FetchLike) {
			const dev = makeDevice("WinPC", server, wrapFetch ? { wrapFetch } : {});
			await dev.ctrl.connectPat("tok");
			await dev.ctrl.createAndLinkRepo(repoName);
			for (const [rel, content] of Object.entries(LEARNER)) dev.write(rel, content);
			assert.equal((await dev.ctrl.sync()).status, "synced");
			assert.ok(server.headFiles("alice", repoName).has("chats/c1.json"), "setup: the files reached GitHub");
			return dev;
		}
		function assertNothingLost(dev: ReturnType<typeof makeDevice>) {
			for (const [rel, content] of Object.entries(LEARNER)) assert.equal(dev.read(rel), content, `${rel} is untouched`);
		}

		it("stops with an error and keeps every local file when the repository was recreated empty", async () => {
			const server = createFakeGitHubServer();
			const dev = await syncedDevice(server, "recreated");
			try {
				server.repos.delete("alice/recreated");
				server.seedRepo("alice", "recreated");

				await assert.rejects(() => dev.ctrl.sync(), /sync branch is gone/);
				assertNothingLost(dev);
				assert.equal(server.headFiles("alice", "recreated").size, 0, "nothing is pushed into the new repository");
				assert.match(dev.ctrl.getStatus().lastError ?? "", /sync branch is gone/);
				// Names the real button, which is labeled "Disconnect".
				assert.match(dev.ctrl.getStatus().lastError ?? "", /click Disconnect in Settings/);
				// Syncing again says the same thing and still changes nothing.
				await assert.rejects(() => dev.ctrl.sync(), /sync branch is gone/);
				assertNothingLost(dev);
			} finally {
				dev.cleanup();
			}
		});

		it("stops with an error and keeps every local file when only the branch was deleted", async () => {
			const server = createFakeGitHubServer();
			// A repository that still exists answers 404 for a missing branch.
			let branchGone = false;
			const dev = await syncedDevice(server, "branch-deleted", (inner) => async (url, init) => {
				const res = await inner(url, init);
				if (branchGone && res.status === 409 && /\/git\/ref\/heads\//.test(String(url))) {
					return new Response(JSON.stringify({ message: "Not Found" }), { status: 404, headers: { "Content-Type": "application/json" } });
				}
				return res;
			});
			try {
				server.repos.get("alice/branch-deleted")!.refs.delete("main");
				branchGone = true;

				await assert.rejects(() => dev.ctrl.sync(), /sync branch is gone/);
				assertNothingLost(dev);
				assert.equal(server.headFiles("alice", "branch-deleted").size, 0);
			} finally {
				dev.cleanup();
			}
		});

		it("does not let an encryption switch push this device's files into the empty repository", async () => {
			const server = createFakeGitHubServer();
			const dev = await syncedDevice(server, "enc-gone");
			try {
				server.repos.delete("alice/enc-gone");
				server.seedRepo("alice", "enc-gone");

				await assert.rejects(() => dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" }), /sync branch is gone/);
				assertNothingLost(dev);
				assert.equal(server.headFiles("alice", "enc-gone").size, 0);
				assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);
			} finally {
				dev.cleanup();
			}
		});

		it("refuses an empty tree at a present head before syncing or switching encryption on", async () => {
			const server = createFakeGitHubServer();
			const dev = await syncedDevice(server, "empty-head");
			try {
				await dev.ctrl.checkRemoteAhead(); // Cache the old valid head's ETag.
				const repo = server.repos.get("alice/empty-head")!;
				const syncedHead = repo.refs.get("main");
				foreignCommit(server, "alice", "empty-head", {}, [...server.headFiles("alice", "empty-head").keys()]);
				const emptyHead = repo.refs.get("main");
				assert.ok(emptyHead && emptyHead !== syncedHead, "the branch still has a head");
				assert.equal(server.headFiles("alice", "empty-head").size, 0);

				await assert.rejects(() => dev.ctrl.sync(), /missing sync-manifest\.json/);
				assertNothingLost(dev);
				assert.equal(dev.ctrl.getStatus().remoteHeadSha, syncedHead);
				server.resetTreeGets();
				await assert.rejects(() => dev.ctrl.setEncryption({ enabled: true, passphrase: "my-strong-passphrase" }), /missing sync-manifest\.json/);
				assert.equal(server.treeGets, 1, "the initial manifest check stops the encryption switch before its pre-pull");
				assertNothingLost(dev);
				assert.equal(repo.refs.get("main"), emptyHead, "no new remote commit");
				assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);
			} finally {
				dev.cleanup();
			}
		});

		it("allows first upload into an existing empty tree, even after syncing with no local data", async () => {
			const server = createFakeGitHubServer();
			const repo = server.seedRepo("alice", "empty-first", {});
			const dev = makeDevice("Dev", server);
			try {
				const emptyHead = repo.refs.get("main");
				assert.ok(emptyHead);
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.linkExistingRepo("alice/empty-first");
				assert.equal((await dev.ctrl.sync()).status, "up-to-date");
				assert.equal(repo.refs.get("main"), emptyHead);

				for (const [rel, content] of Object.entries(LEARNER)) dev.write(rel, content);
				assert.equal((await dev.ctrl.sync()).status, "synced");
				const head = server.headFiles("alice", "empty-first");
				assert.ok(head.has(SYNC_MANIFEST_PATH));
				for (const rel of Object.keys(LEARNER)) assert.ok(head.has(rel), `${rel} was uploaded`);
				assertNothingLost(dev);
			} finally {
				dev.cleanup();
			}
		});

		it("still pulls genuine deletions when sync leaves only a valid manifest", async () => {
			const server = createFakeGitHubServer();
			const dev = await syncedDevice(server, "manifest-only");
			const peer = makeDevice("Peer", server);
			try {
				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.linkExistingRepo("alice/manifest-only");
				assert.equal((await peer.ctrl.sync()).status, "synced");
				for (const rel of Object.keys(LEARNER)) peer.remove(rel);
				assert.equal((await peer.ctrl.sync()).status, "synced");
				assert.deepEqual([...server.headFiles("alice", "manifest-only").keys()], [SYNC_MANIFEST_PATH]);

				assert.equal((await dev.ctrl.sync()).status, "synced");
				for (const rel of Object.keys(LEARNER)) assert.equal(dev.read(rel), null, `${rel} was deleted`);
				await dev.ctrl.checkRemoteAhead();
				server.resetTreeGets();
				assert.equal((await dev.ctrl.sync()).status, "up-to-date");
				assert.equal(server.treeGets, 0, "an unchanged, validated manifest-only head still uses ETag");

				dev.restartApp();
				assert.equal((await dev.ctrl.sync()).status, "up-to-date");
				assert.equal(server.treeGets, 1, "an empty saved base alone does not establish that its manifest was validated");
				server.resetTreeGets();
				assert.equal((await dev.ctrl.sync()).status, "up-to-date");
				assert.equal(server.treeGets, 0, "the shortcut resumes once the manifest is validated again");
			} finally {
				dev.cleanup();
				peer.cleanup();
			}
		});

		it("lets the learner push this device's files again after disconnecting and linking the repository", async () => {
			const server = createFakeGitHubServer();
			const dev = await syncedDevice(server, "start-over");
			try {
				server.repos.delete("alice/start-over");
				server.seedRepo("alice", "start-over");
				await assert.rejects(() => dev.ctrl.sync(), /sync branch is gone/);

				dev.ctrl.disconnect();
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.linkExistingRepo("alice/start-over");
				const again = await dev.ctrl.sync();
				assert.equal(again.status, "synced");
				assertNothingLost(dev);
				const head = server.headFiles("alice", "start-over");
				for (const [rel, content] of Object.entries(LEARNER)) assert.equal(head.get(rel)?.toString("utf8"), content, `${rel} is back on GitHub`);
			} finally {
				dev.cleanup();
			}
		});
	});

	describe("without app hooks (stock LearnHarness)", () => {
		/** One device with no write hold whose app events and blob reads the test controls. */
		function stockDevice(name: string, server: ReturnType<typeof createFakeGitHubServer>, extra: { onLocalFilesWritten?: (paths: readonly string[]) => void; onStateChange?: (status: PublicSyncStatus) => void; now?: () => Date; wrapFetch?: (inner: FetchLike) => FetchLike } = {}) {
			const app = { busy: false, events: 0, onBlobRead: null as null | (() => void) };
			const { wrapFetch: outerWrap, ...rest } = extra;
			const dev = makeDevice(name, server, {
				noHost: { idle: () => !app.busy, activity: () => app.events },
				...rest,
				wrapFetch: (inner) => async (input, init) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					if (url.includes("/git/blobs/") && (init?.method ?? "GET") === "GET" && app.onBlobRead) {
						const run = app.onBlobRead;
						app.onBlobRead = null;
						run();
					}
					return (outerWrap ? outerWrap(inner) : inner)(input, init);
				},
			});
			return { ...dev, app };
		}
		const chat = (title: string) => JSON.stringify({ id: "c1", title, messages: [] });

		it("writes nothing when the app moves during the pull, then lands the pull at the next quiet sync", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const devB = stockDevice("DevB", server);
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("stock-pull");
				devA.write("chats/c1.json", chat("One"));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/stock-pull");
				await devB.ctrl.sync();

				devA.write("chats/c1.json", chat("Renamed on A"));
				await devA.ctrl.sync();

				// A lesson starts on DevB while its sync downloads DevA's change.
				devB.app.onBlobRead = () => { devB.app.events++; };
				const first = await devB.ctrl.sync();
				assert.equal(first.status, "busy");
				assert.equal(first.changedLocal, false);
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "One", "nothing written while the app moved");

				const second = await devB.ctrl.sync();
				assert.equal(second.status, "synced");
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "Renamed on A");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("keeps the push but skips local writes when the app moves after the push, then merges next sync", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const devB = stockDevice("DevB", server);
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("stock-push");
				devA.write("chats/c1.json", chat("One"));
				devA.write("chats/c2.json", JSON.stringify({ id: "c2", title: "Two", messages: [] }));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/stock-push");
				await devB.ctrl.sync();

				devA.write("chats/c1.json", chat("Renamed on A"));
				await devA.ctrl.sync();

				devB.write("chats/c2.json", JSON.stringify({ id: "c2", title: "Renamed on B", messages: [] }));
				server.beforeNextRefPatch(() => { devB.app.events++; });
				const first = await devB.ctrl.sync();
				assert.equal(first.status, "synced");
				assert.equal(first.changedLocal, false, "no local file written after the app moved");
				assert.equal(first.deferred, true, "tells the scheduler to try again");
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "One");
				assert.equal(JSON.parse(server.headFiles("alice", "stock-push").get("chats/c2.json")!.toString("utf8")).title, "Renamed on B", "the push still landed");

				const second = await devB.ctrl.sync();
				assert.equal(second.status, "synced");
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "Renamed on A");
				assert.equal(JSON.parse(devB.read("chats/c2.json")!).title, "Renamed on B");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		describe("keeping the saved base, the head and the ETag shortcut in step", () => {
			const titleOf = (raw: string | Buffer | null | undefined) => (raw ? (JSON.parse(raw.toString("utf8")) as { title?: string }).title : undefined);
			const chatWith = (id: string, title: string, messages: Array<{ id: string; role: string; content: string }> = []) => JSON.stringify({ id, title, messages });
			const headTitles = (server: ReturnType<typeof createFakeGitHubServer>, repoName: string) =>
				[...server.headFiles("alice", repoName).entries()].filter(([p]) => p.startsWith("chats/")).map(([p, buf]) => `${p}=${titleOf(buf)}`);

			/** DevB pushed its own c2 edit, but GitHub also holds DevA's rename of c1 and new chat c3 that DevB has not applied. */
			async function pushThenStop(repoName: string, stop: "app-moved" | "cancelled") {
				const server = createFakeGitHubServer();
				const devA = makeDevice("DevA", server);
				const devB = stockDevice("DevB", server);
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo(repoName);
				devA.write("chats/c1.json", chatWith("c1", "One"));
				devA.write("chats/c2.json", chatWith("c2", "Two"));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo(`alice/${repoName}`);
				await devB.ctrl.sync();
				devA.write("chats/c1.json", chatWith("c1", "Renamed on A"));
				devA.write("chats/c3.json", chatWith("c3", "Made on A"));
				await devA.ctrl.sync();

				devB.write("chats/c2.json", chatWith("c2", "Renamed on B"));
				if (stop === "app-moved") {
					server.beforeNextRefPatch(() => { devB.app.events++; });
					const first = await devB.ctrl.sync();
					assert.equal(first.deferred, true, "setup: B pushed and held back its local writes");
				} else {
					const abort = new AbortController();
					server.beforeNextRefPatch(() => abort.abort());
					const first = await devB.ctrl.sync({ signal: abort.signal });
					assert.equal(first.status, "cancelled", "setup: B stopped after its push");
					assert.equal(first.changedRemote, true, "setup: the push landed");
				}
				assert.equal(titleOf(headFilesOf(server, repoName, "chats/c2.json")), "Renamed on B", "setup: GitHub holds B's edit");
				assert.equal(titleOf(devB.read("chats/c1.json")), "One", "setup: B still holds the old c1");
				assert.equal(devB.read("chats/c3.json"), null, "setup: B has no c3 yet");
				// The 60 second timer, or the check at start. B's own push is the head, so B is not behind.
				assert.equal((await devB.ctrl.checkRemoteAhead()).ahead, false, "setup: the head is B's own push");
				return { server, devA, devB };
			}
			const headFilesOf = (server: ReturnType<typeof createFakeGitHubServer>, repoName: string, rel: string) => server.headFiles("alice", repoName).get(rel);

			for (const stop of ["app-moved", "cancelled"] as const) {
				it(`pulls the peer's changes after the remote-ahead check when the sync stopped (${stop}) with them unapplied`, async () => {
					const { server, devA, devB } = await pushThenStop(`etag-pull-${stop}`, stop);
					try {
						server.resetTreeGets();
						const next = await devB.ctrl.sync();
						assert.equal(next.status, "synced", `sync said "${next.message}" after ${server.treeGets} tree reads (0 means the shortcut trusted the base)`);
						assert.equal(titleOf(devB.read("chats/c1.json")), "Renamed on A");
						assert.equal(titleOf(devB.read("chats/c3.json")), "Made on A", "a chat B never had arrives too");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it(`keeps the peer's rename on GitHub when this device edits that chat after the check (${stop})`, async () => {
					const { server, devA, devB } = await pushThenStop(`etag-edit-${stop}`, stop);
					try {
						await devB.ctrl.sync();
						const local = JSON.parse(devB.read("chats/c1.json")!) as { messages: unknown[] };
						local.messages.push({ id: "m1", role: "user", content: "Typed on B" });
						devB.write("chats/c1.json", JSON.stringify(local));
						await devB.ctrl.sync();
						assert.ok(headTitles(server, `etag-edit-${stop}`).includes("chats/c1.json=Renamed on A"), `GitHub lost the rename: ${headTitles(server, `etag-edit-${stop}`).join(", ")}`);
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});
			}

			it("pulls a peer's change to a file this device skipped as damaged, even after the remote-ahead check", async () => {
				const server = createFakeGitHubServer();
				const dev1 = makeDevice("Dev1", server);
				const dev2 = stockDevice("Dev2", server);
				try {
					await dev1.ctrl.connectPat("tok_1");
					await dev1.ctrl.createAndLinkRepo("etag-skipped");
					dev1.write("chats/c1.json", chatWith("c1", "One"));
					await dev1.ctrl.sync();
					await dev2.ctrl.connectPat("tok_2");
					await dev2.ctrl.linkExistingRepo("alice/etag-skipped");
					await dev2.ctrl.sync();

					dev1.write("graph/nodes.jsonl", '{"id":"n_from_dev1"}\n');
					await dev1.ctrl.sync();
					// Dev2's copy of the graph is damaged while it syncs another chat, so sync leaves that file alone.
					dev2.write("graph/nodes.jsonl", "{damaged-json-line");
					dev2.write("chats/c2.json", chatWith("c2", "Other"));
					assert.equal((await dev2.ctrl.sync()).status, "synced");
					await dev2.ctrl.checkRemoteAhead();

					dev2.remove("graph/nodes.jsonl");
					const repaired = await dev2.ctrl.sync();
					assert.equal(repaired.status, "synced", `sync said "${repaired.message}"`);
					assert.match(dev2.read("graph/nodes.jsonl") ?? "", /n_from_dev1/);
				} finally {
					dev1.cleanup();
					dev2.cleanup();
				}
			});

			const v0 = chatWith("c1", "One", [{ id: "m1", role: "user", content: "hello" }]);
			const v1 = chatWith("c1", "One", [{ id: "m1", role: "user", content: "hello" }, { id: "m2", role: "assistant", content: "A's new reply" }]);
			const PUSH = (url: unknown, init?: { method?: string }) => (init?.method ?? "GET").toUpperCase() === "PATCH" && /\/git\/refs\/heads\//.test(String(url));

			/** DevA's next branch update reaches GitHub, but the answer never comes back. */
			function answerLostOnce() {
				const state = { armed: false };
				const wrapFetch = (inner: FetchLike): FetchLike => async (url, init) => {
					const res = await inner(url, init);
					if (state.armed && PUSH(url, init)) {
						state.armed = false;
						throw new Error("connection reset by peer");
					}
					return res;
				};
				return { state, wrapFetch };
			}

			it("brings a peer's delete to this device after a push whose answer was lost", async () => {
				const server = createFakeGitHubServer();
				const lost = answerLostOnce();
				const devA = stockDevice("DevA", server, { wrapFetch: lost.wrapFetch });
				const devB = stockDevice("DevB", server);
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("answer-lost");
					devA.write("chats/c1.json", v0);
					await devA.ctrl.sync();
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo("alice/answer-lost");
					await devB.ctrl.sync();

					devA.write("chats/c1.json", v1);
					lost.state.armed = true;
					await assert.rejects(() => devA.ctrl.sync(), /Network error/);
					assert.equal(headFilesOf(server, "answer-lost", "chats/c1.json")?.toString("utf8"), v1, "setup: GitHub holds v1 anyway");
					assert.equal((await devA.ctrl.sync()).status, "up-to-date", "setup: nothing is left to push");

					await devB.ctrl.sync();
					devB.remove("chats/c1.json");
					await devB.ctrl.sync();
					assert.equal(server.headFiles("alice", "answer-lost").has("chats/c1.json"), false, "setup: B's delete reached GitHub");

					const final = await devA.ctrl.sync();
					const notes = final.resolutions.map((r) => `${r.action}: ${r.detail}`).join(" | ");
					assert.equal(devA.read("chats/c1.json"), null, `the chat B deleted is gone here too (sync said "${final.message}"; ${notes})`);
					assert.equal(server.headFiles("alice", "answer-lost").has("chats/c1.json"), false, "A did not push it back");
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			it("pushes this device's own delete after a push whose answer was lost, without bringing the chat back", async () => {
				const server = createFakeGitHubServer();
				const lost = answerLostOnce();
				const devA = stockDevice("DevA", server, { wrapFetch: lost.wrapFetch });
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("answer-lost-delete");
					devA.write("chats/c1.json", v0);
					await devA.ctrl.sync();

					devA.write("chats/c1.json", v1);
					lost.state.armed = true;
					await assert.rejects(() => devA.ctrl.sync(), /Network error/);
					devA.remove("chats/c1.json");
					await devA.ctrl.sync();
					assert.equal(devA.read("chats/c1.json"), null, "the delete stays");
					assert.equal(server.headFiles("alice", "answer-lost-delete").has("chats/c1.json"), false, "and reaches GitHub");
				} finally {
					devA.cleanup();
				}
			});

			it("keeps a peer's later undo when the app was killed right after its push landed", async () => {
				const server = createFakeGitHubServer();
				const devA = makeDevice("DevA", server);
				const devB = stockDevice("DevB", server);
				const titleOnGitHub = () => titleOf(headFilesOf(server, "killed-after-push", "chats/c1.json"));
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("killed-after-push");
					devA.write("chats/c1.json", chatWith("c1", "One"));
					await devA.ctrl.sync();
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo("alice/killed-after-push");
					await devB.ctrl.sync();

					// DevB renames the chat and pushes. The app is killed right after the branch moved, so
					// its plugin data folder is back to how it was just before that update.
					devB.write("chats/c1.json", chatWith("c1", "Two"));
					const beforePush = path.join(devB.root, "plugin-data-before-push");
					server.beforeNextRefPatch(() => { fs.cpSync(devB.pluginDataDir, beforePush, { recursive: true }); });
					assert.equal((await devB.ctrl.sync()).status, "synced");
					assert.equal(titleOnGitHub(), "Two", "setup: GitHub holds B's name");
					fs.rmSync(devB.pluginDataDir, { recursive: true, force: true });
					fs.cpSync(beforePush, devB.pluginDataDir, { recursive: true });
					devB.restartApp();

					// DevA takes B's name, then puts the original name back.
					await devA.ctrl.sync();
					assert.equal(titleOf(devA.read("chats/c1.json")), "Two");
					devA.write("chats/c1.json", chatWith("c1", "One"));
					await devA.ctrl.sync();
					assert.equal(titleOnGitHub(), "One", "setup: A's undo reached GitHub");

					await devB.ctrl.sync();
					assert.equal(titleOf(devB.read("chats/c1.json")), "One", "B keeps A's undo");
					assert.equal(titleOnGitHub(), "One", "B did not push its name back");
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			it("keeps this device's edit when its push never reached GitHub and a peer pushed meanwhile", async () => {
				const server = createFakeGitHubServer();
				let dropNextPush = false;
				const devA = stockDevice("DevA", server, {
					wrapFetch: (inner) => async (url, init) => {
						// The connection drops before the branch update is sent.
						if (dropNextPush && PUSH(url, init)) {
							dropNextPush = false;
							throw new Error("connection reset by peer");
						}
						return inner(url, init);
					},
				});
				const devB = stockDevice("DevB", server);
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("never-landed");
					devA.write("chats/c1.json", v0);
					devA.write("chats/c2.json", chatWith("c2", "Two"));
					await devA.ctrl.sync();
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo("alice/never-landed");
					await devB.ctrl.sync();

					devA.write("chats/c1.json", v1);
					dropNextPush = true;
					await assert.rejects(() => devA.ctrl.sync(), /Network error/);
					assert.equal(headFilesOf(server, "never-landed", "chats/c1.json")?.toString("utf8"), v0, "setup: GitHub never saw v1");
					devB.write("chats/c2.json", chatWith("c2", "Renamed on B"));
					await devB.ctrl.sync();

					await devA.ctrl.sync();
					assert.equal(devA.read("chats/c1.json"), v1, "A's edit is still here");
					assert.equal(titleOf(devA.read("chats/c2.json")), "Renamed on B", "and B's change arrived");
					assert.equal(headFilesOf(server, "never-landed", "chats/c1.json")?.toString("utf8"), v1, "A's edit reached GitHub");
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			it("keeps encryptionEnabled true when the first encrypted push lands on GitHub before the response arrives", async () => {
				for (const dropAt of ["patch", "post-commit-tree"] as const) {
					const server = createFakeGitHubServer();
					const lost = answerLostOnce();
					let dropNextTreeAfterPatch = false;
					let sawPatch = false;
					const devA = stockDevice("DevA", server, {
						wrapFetch: (inner) => async (url, init) => {
							const u = String(url);
							const method = (init?.method ?? "GET").toUpperCase();
							if (dropAt === "patch") return lost.wrapFetch(inner)(url, init);
							const res = await inner(url, init);
							if (PUSH(url, init)) sawPatch = true;
							if (dropNextTreeAfterPatch && sawPatch && method === "GET" && /\/git\/trees\//.test(u)) {
								dropNextTreeAfterPatch = false;
								throw new Error("connection reset after push");
							}
							return res;
						},
					});
					const peer = makeDevice("Peer", server);
					try {
						const pass = "first-push-secret";
						const enc = createEncryptionMeta(pass);
						await devA.ctrl.connectPat("tok_a");
						await devA.ctrl.createAndLinkRepo(`first-enc-${dropAt}`, undefined, enc);
						devA.write("chats/c1.json", v0);
						if (dropAt === "patch") lost.state.armed = true;
						else dropNextTreeAfterPatch = true;
						await assert.rejects(() => devA.ctrl.sync(), /Network error/);

						const head = server.headFiles("alice", `first-enc-${dropAt}`);
						const manifest = JSON.parse(head.get(SYNC_MANIFEST_PATH)!.toString("utf8")) as { encryption?: { enabled?: boolean } };
						assert.equal(manifest.encryption?.enabled, true, "setup: encrypted push landed on GitHub");
						if (dropAt === "post-commit-tree") {
							assert.equal(devA.ctrl.getStatus().encryptionEnabled, true, "recordPushedBase kept encryptionEnabled true");
						}

						// Recovery sync finds base == local == remote and returns up-to-date.
						const recovered = await devA.ctrl.sync();
						assert.equal(recovered.status, "up-to-date");
						assert.equal(devA.ctrl.getStatus().encryptionEnabled, true, `encryptionEnabled stays true (${dropAt})`);
						devA.restartApp();
						assert.equal(devA.ctrl.getStatus().encryptionEnabled, true, `persisted in state.json (${dropAt})`);

						// Mismatch guard must trigger if a peer disables encryption on GitHub.
						await peer.ctrl.connectPat("tok_peer");
						await peer.ctrl.linkExistingRepo(`alice/first-enc-${dropAt}`);
						await peer.ctrl.unlockEncryption(pass);
						assert.equal((await peer.ctrl.sync()).status, "synced");
						await peer.ctrl.setEncryption({ enabled: false });
						await assert.rejects(() => devA.ctrl.sync(), /unencrypted/i);
						assert.equal(devA.ctrl.getStatus().encryptionMismatch, true);
					} finally {
						devA.cleanup();
						peer.cleanup();
					}
				}
			});

			it("reads GitHub's tree once for a base saved by an older version, then uses the free check again", async () => {
				const server = createFakeGitHubServer();
				const dev = stockDevice("Dev", server);
				try {
					await dev.ctrl.connectPat("tok");
					await dev.ctrl.createAndLinkRepo("old-base");
					dev.write("chats/c1.json", v0);
					await dev.ctrl.sync();
					await dev.ctrl.checkRemoteAhead();
					// Older versions did not record whether the saved base matches GitHub.
					const baseRoot = path.join(dev.pluginDataDir, "base");
					for (const key of fs.readdirSync(baseRoot)) {
						const snapshot = (JSON.parse(fs.readFileSync(path.join(baseRoot, key, "current.json"), "utf8")) as { snapshotId: string }).snapshotId;
						const metaFile = path.join(baseRoot, key, "snapshots", snapshot, "meta.json");
						const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as Record<string, unknown>;
						assert.equal(meta.matchesRemote, true, "setup: a normal sync records that the base matches GitHub");
						delete meta.matchesRemote;
						fs.writeFileSync(metaFile, JSON.stringify(meta));
					}

					server.resetTreeGets();
					assert.equal((await dev.ctrl.sync()).status, "up-to-date");
					assert.ok(server.treeGets > 0, "the old base is not trusted to match GitHub");
					server.resetTreeGets();
					assert.equal((await dev.ctrl.sync()).status, "up-to-date");
					assert.equal(server.treeGets, 0, "once checked, the free 304 answer is enough again");
				} finally {
					dev.cleanup();
				}
			});

			it("records the shared state on a first link where both sides already match, so the backup is made once", async () => {
				const server = createFakeGitHubServer();
				const devA = makeDevice("DevA", server);
				let tick = 0;
				const devB = stockDevice("DevB", server, { now: () => new Date(Date.UTC(2026, 10, 25, 15, 30, 0) + (tick++) * 1000) });
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("same-on-link");
					devA.write("chats/c1.json", v0);
					await devA.ctrl.sync();
					// DevB already holds exactly the same chat before it links.
					devB.write("chats/c1.json", v0);
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo("alice/same-on-link");
					assert.equal((await devB.ctrl.sync()).status, "up-to-date");
					assert.equal((await devB.ctrl.sync()).status, "up-to-date");
					assert.equal((await devB.ctrl.sync()).status, "up-to-date");
					const backups = fs.readdirSync(path.join(devB.pluginDataDir, "backups"));
					assert.equal(backups.length, 1, `the first link copies the folder once, not on every sync (${backups.join(", ")})`);
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});
		});

		it("waits while one lesson or background job runs", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const devB = stockDevice("DevB", server);
			const running = JSON.stringify({ id: "j1", status: "running" });
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("stock-busy");
				devA.write("chats/c1.json", chat("One"));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/stock-busy");
				await devB.ctrl.sync();
				devA.write("chats/c1.json", chat("Renamed on A"));
				await devA.ctrl.sync();

				devB.app.busy = true;
				assert.equal((await devB.ctrl.sync()).status, "busy", "lesson running");
				devB.app.busy = false;

				devB.write("jobs/j1.json", running);
				assert.equal((await devB.ctrl.sync()).status, "busy", "job running before the sync");
				devB.remove("jobs/j1.json");

				devB.app.onBlobRead = () => { devB.write("jobs/j1.json", running); };
				assert.equal((await devB.ctrl.sync()).status, "busy", "job started during the sync");
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "One");
				devB.remove("jobs/j1.json");

				assert.equal((await devB.ctrl.sync()).status, "synced");
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "Renamed on A");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("tells the file watch which plugin files it wrote, so its own writes never start another sync", async () => {
			const cards = "core-plugin-data/flashcards/flashcards.json";
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const written: string[][] = [];
			let watch: ReturnType<typeof createFileChangeWatch> | null = null;
			const devB = stockDevice("DevB", server, { onLocalFilesWritten: (paths) => { written.push([...paths]); watch?.reset(paths); } });
			watch = createFileChangeWatch(LOAD_ONCE_PATHS, (rel) => {
				try {
					const stat = fs.statSync(path.join(devB.learningDir, ...rel.split("/")));
					return { mtimeMs: stat.mtimeMs, size: stat.size };
				} catch {
					return null;
				}
			});
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("watch-own-writes");
				devA.write(cards, JSON.stringify({ version: 1, revision: 1, settings: {}, decks: [], propositions: {}, reviews: [], batches: [] }));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/watch-own-writes");

				assert.equal((await devB.ctrl.sync()).status, "synced");
				assert.ok(devB.read(cards), "the pull wrote the flashcards file");
				assert.ok(written.some((paths) => paths.includes(cards)), "sync names the file it wrote");
				assert.equal(watch.changed(), false, "the pull's own write is not news");

				devB.write(cards, JSON.stringify({ version: 1, revision: 2, settings: {}, decks: [], propositions: {}, reviews: [{ id: "r1" }], batches: [] }));
				assert.equal(watch.changed(), true, "reviews saved by Flashcards still are news");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("stamps the time when sync wrote files here, and keeps the stamp through syncs that wrote none", async () => {
			const server = createFakeGitHubServer();
			let clock = new Date("2026-12-10T10:00:00.000Z");
			const at = (iso: string) => { clock = new Date(iso); };
			const notices: Array<string | null> = [];
			const devA = makeDevice("DevA", server);
			const devB = stockDevice("DevB", server, { now: () => clock, onStateChange: (status) => { notices.push(status.lastLocalChangeAt); } });
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("local-change-stamp");
				devA.write("chats/c1.json", chat("One"));
				await devA.ctrl.sync();
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/local-change-stamp");
				assert.equal(devB.ctrl.getStatus().lastLocalChangeAt, null, "nothing written here yet");

				// One pull that writes chats/c1.json here.
				const pulledAt = "2026-12-10T10:01:00.000Z";
				at(pulledAt);
				const pull = await devB.ctrl.sync();
				assert.equal(pull.changedLocal, true);
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).title, "One");
				assert.equal(devB.ctrl.getStatus().lastLocalChangeAt, pulledAt);
				assert.equal(notices.at(-1), pulledAt, "the last state notice of the sync already carries the time");

				// One push-only sync: this device wrote nothing.
				at("2026-12-10T10:02:00.000Z");
				devB.write("chats/c2.json", JSON.stringify({ id: "c2", title: "Two", messages: [] }));
				const push = await devB.ctrl.sync();
				assert.equal(push.changedRemote, true);
				assert.equal(push.changedLocal, false);
				assert.equal(devB.ctrl.getStatus().lastLocalChangeAt, pulledAt, "push-only sync leaves the stamp");
				assert.equal(notices.at(-1), pulledAt);

				// One sync with nothing to do.
				at("2026-12-10T10:03:00.000Z");
				assert.equal((await devB.ctrl.sync()).status, "up-to-date");
				assert.equal(devB.ctrl.getStatus().lastLocalChangeAt, pulledAt, "up-to-date sync leaves the stamp");
				assert.equal(notices.at(-1), pulledAt);

				// The next pull that writes files moves the stamp, so the checks above can see movement.
				devA.write("chats/c1.json", chat("Renamed on DevA"));
				await devA.ctrl.sync();
				const secondPullAt = "2026-12-10T10:04:00.000Z";
				at(secondPullAt);
				assert.equal((await devB.ctrl.sync()).changedLocal, true);
				assert.equal(devB.ctrl.getStatus().lastLocalChangeAt, secondPullAt);
				assert.equal(notices.at(-1), secondPullAt);
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		describe("plugins that load their file once at start", () => {
			const CARDS = "core-plugin-data/flashcards/flashcards.json";
			type Cards = { version: 1; revision: number; settings: Record<string, unknown>; decks: Array<{ id: string; propositionIds: string[] }>; propositions: Record<string, { id: string; version: number; cues: Array<{ id: string }> }>; reviews: Array<{ id: string; propositionId: string; cueId: string; rating: number; reviewedAt: string }>; batches: unknown[] };
			const deck = (cards: Cards, id: string): Cards => ({
				...cards,
				decks: [...cards.decks, { id, propositionIds: [`p_${id}`] }],
				propositions: { ...cards.propositions, [`p_${id}`]: { id: `p_${id}`, version: 1, cues: [{ id: `c_${id}` }] } },
			});
			const review = (cards: Cards, id: string, deckId: string): Cards => ({
				...cards,
				revision: cards.revision + 1,
				reviews: [...cards.reviews, { id, propositionId: `p_${deckId}`, cueId: `c_${deckId}`, rating: 3, reviewedAt: "2026-12-10T12:00:00Z" }],
			});
			const empty: Cards = { version: 1, revision: 1, settings: { retention: 0.9 }, decks: [], propositions: {}, reviews: [], batches: [] };
			const decksOn = (cards: string | Buffer | null | undefined) => (JSON.parse(String(cards)) as Cards).decks.map((d) => d.id).sort();
			const reviewsOn = (cards: string | Buffer | null | undefined) => (JSON.parse(String(cards)) as Cards).reviews.map((r) => r.id).sort();

			/** DevA made deck "a"; DevB made deck "b" and pulled "a" while its Flashcards kept only "b" in memory. */
			async function pulledWhileRunning(repo: string) {
				const server = createFakeGitHubServer();
				const devA = makeDevice("DevA", server);
				const devB = stockDevice("DevB", server);
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo(repo);
				devA.write(CARDS, JSON.stringify(deck(empty, "a")));
				await devA.ctrl.sync();
				const inMemoryOnB = deck(empty, "b");
				devB.write(CARDS, JSON.stringify(inMemoryOnB));
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo(`alice/${repo}`);
				await devB.ctrl.sync();
				assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"], "the pull landed on disk");
				return { server, devA, devB, inMemoryOnB };
			}

			it("keeps the other device's cards when Flashcards saves the copy it loaded before the pull", async () => {
				const { server, devA, devB, inMemoryOnB } = await pulledWhileRunning("stale-save");
				try {
					// One review on DevB: Flashcards saves its whole in-memory copy, without deck "a".
					const afterReview = review(inMemoryOnB, "r_b", "b");
					devB.write(CARDS, JSON.stringify(afterReview));
					assert.equal((await devB.ctrl.sync()).status, "synced");
					const remote = server.headFiles("alice", "stale-save").get(CARDS);
					assert.deepEqual(decksOn(remote), ["a", "b"], "deck a survives on GitHub");
					assert.deepEqual(reviewsOn(remote), ["r_b"], "the review lands");
					assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"]);
					assert.equal(devB.ctrl.getStatus().restartToSeePluginData, true, "tells the user to restart");

					// A second stale save, and one deck deleted in it, still count as real edits.
					const deleted = { ...review(afterReview, "r_b2", "b"), decks: [], propositions: {} };
					devB.write(CARDS, JSON.stringify(deleted));
					await devB.ctrl.sync();
					await devA.ctrl.sync();
					assert.deepEqual(decksOn(devA.read(CARDS)), ["a"], "deck b deleted on DevB, deck a kept");
					assert.deepEqual(reviewsOn(devA.read(CARDS)), ["r_b", "r_b2"]);
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			it("treats a missing deck as deleted again once the app restarted and loaded the merged file", async () => {
				const { server, devA, devB } = await pulledWhileRunning("restart-delete");
				try {
					devB.restartApp();
					assert.equal(devB.ctrl.getStatus().restartToSeePluginData, false);
					const loaded = JSON.parse(devB.read(CARDS)!) as Cards;
					devB.write(CARDS, JSON.stringify({ ...loaded, revision: loaded.revision + 1, decks: loaded.decks.filter((d) => d.id !== "a") }));
					await devB.ctrl.sync();
					assert.deepEqual(decksOn(server.headFiles("alice", "restart-delete").get(CARDS)), ["b"]);
					await devA.ctrl.sync();
					assert.deepEqual(decksOn(devA.read(CARDS)), ["b"]);
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			it("keeps the other device's plugin setting when a plugin saves the settings it loaded before the pull", async () => {
				const SETTINGS = "core-plugin-data/drawing-pad/settings.json";
				const server = createFakeGitHubServer();
				const devA = makeDevice("DevA", server);
				const devB = stockDevice("DevB", server);
				const ink = { revision: 1, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 1 };
				try {
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo("stale-settings");
					devA.write(SETTINGS, JSON.stringify(ink));
					await devA.ctrl.sync();
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo("alice/stale-settings");
					await devB.ctrl.sync();
					devB.restartApp();

					devA.write(SETTINGS, JSON.stringify({ ...ink, revision: 2, darkInkColor: "#ff0000" }));
					await devA.ctrl.sync();
					await devB.ctrl.sync();
					// Drawing Pad on DevB still holds the old settings and saves one change of its own.
					devB.write(SETTINGS, JSON.stringify({ ...ink, revision: 2, imageScale: 2 }));
					await devB.ctrl.sync();
					const remote = JSON.parse(server.headFiles("alice", "stale-settings").get(SETTINGS)!.toString("utf8"));
					assert.equal(remote.darkInkColor, "#ff0000", "DevA's change survives");
					assert.equal(remote.imageScale, 2, "DevB's change lands");
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});

			describe("an app restart or a failed apply must not lose what protects the other device's data", () => {
				// Sorts after flashcards.json, so a sync lands Flashcards first and then fails on this folder.
				const LATER = "core-plugin-data/rich-code-blocks";
				const LATER_FILE = `${LATER}/settings.json`;
				// Sorts before flashcards.json, so a sync fails on this folder before Flashcards lands.
				const EARLIER = "core-plugin-data/drawing-pad";
				const EARLIER_FILE = `${EARLIER}/settings.json`;
				const chat = (title: string) => JSON.stringify({ id: "c1", title, messages: [] });
				const titleOf = (buf: string | Buffer | null | undefined) => (JSON.parse(String(buf)) as { title: string }).title;

				/**
				 * DevA and DevB both have deck "b", and DevB's Flashcards loaded it. DevA adds deck "a" and changes a
				 * later plugin setting, and DevB edits a chat, so its next sync pushes and pulls in one run. With
				 * `breakApply`, a plain file sits where the later setting's folder belongs: flashcards.json lands
				 * and then the apply fails.
				 */
				async function pushedAndPulled(repo: string, breakApply: boolean) {
					const server = createFakeGitHubServer();
					const devA = makeDevice("DevA", server);
					const devB = stockDevice("DevB", server);
					const inMemoryOnB = deck(empty, "b");
					await devA.ctrl.connectPat("tok_a");
					await devA.ctrl.createAndLinkRepo(repo);
					devA.write(CARDS, JSON.stringify(inMemoryOnB));
					devA.write(LATER_FILE, JSON.stringify({ revision: 1, theme: "plain" }));
					devA.write("chats/c1.json", chat("v1"));
					await devA.ctrl.sync();
					devB.write(CARDS, JSON.stringify(inMemoryOnB));
					await devB.ctrl.connectPat("tok_b");
					await devB.ctrl.linkExistingRepo(`alice/${repo}`);
					assert.equal((await devB.ctrl.sync()).status, "synced");

					devA.write(CARDS, JSON.stringify(deck(inMemoryOnB, "a")));
					devA.write(LATER_FILE, JSON.stringify({ revision: 2, theme: "fancy" }));
					await devA.ctrl.sync();
					devB.write("chats/c1.json", chat("edited on B"));
					if (breakApply) {
						fs.rmSync(path.join(devB.learningDir, LATER), { recursive: true });
						fs.writeFileSync(path.join(devB.learningDir, LATER), "in the way");
						await assert.rejects(() => devB.ctrl.sync(), "the later write fails partway");
					} else {
						assert.equal((await devB.ctrl.sync()).status, "synced");
					}
					assert.equal(titleOf(server.headFiles("alice", repo).get("chats/c1.json")), "edited on B", "the push landed");
					assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"], "flashcards.json landed on disk");
					return { server, devA, devB, inMemoryOnB };
				}

				it("keeps the other device's deck when Flashcards saves its stale copy and the app restarts before the next sync", async () => {
					const { server, devA, devB, inMemoryOnB } = await pulledWhileRunning("stale-restart");
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						assert.deepEqual(decksOn(devB.read(CARDS)), ["b"], "Flashcards overwrote the pulled file with its stale copy");
						devB.restartApp();
						assert.equal((await devB.ctrl.sync()).status, "synced");
						const remote = server.headFiles("alice", "stale-restart").get(CARDS);
						assert.deepEqual(decksOn(remote), ["a", "b"], "deck a survives on GitHub");
						assert.deepEqual(reviewsOn(remote), ["r_b"], "the review lands");
						await devA.ctrl.sync();
						assert.deepEqual(decksOn(devA.read(CARDS)), ["a", "b"], "DevA keeps deck a");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps the other device's plugin setting when a plugin saves its stale settings and the app restarts before the next sync", async () => {
					const SETTINGS = "core-plugin-data/drawing-pad/settings.json";
					const server = createFakeGitHubServer();
					const devA = makeDevice("DevA", server);
					const devB = stockDevice("DevB", server);
					const ink = { revision: 1, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 1 };
					try {
						await devA.ctrl.connectPat("tok_a");
						await devA.ctrl.createAndLinkRepo("stale-restart-settings");
						devA.write(SETTINGS, JSON.stringify(ink));
						await devA.ctrl.sync();
						await devB.ctrl.connectPat("tok_b");
						await devB.ctrl.linkExistingRepo("alice/stale-restart-settings");
						await devB.ctrl.sync();
						devB.restartApp(); // Drawing Pad on DevB now holds revision 1 in memory.
						devA.write(SETTINGS, JSON.stringify({ ...ink, revision: 2, darkInkColor: "#ff0000" }));
						await devA.ctrl.sync();
						await devB.ctrl.sync();
						assert.equal(JSON.parse(devB.read(SETTINGS)!).darkInkColor, "#ff0000", "the pull landed on disk");
						devB.write(SETTINGS, JSON.stringify({ ...ink, revision: 2, imageScale: 2 }));
						devB.restartApp();
						await devB.ctrl.sync();
						const remote = JSON.parse(server.headFiles("alice", "stale-restart-settings").get(SETTINGS)!.toString("utf8"));
						assert.equal(remote.darkInkColor, "#ff0000", "DevA's change survives");
						assert.equal(remote.imageScale, 2, "DevB's change lands");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps the other device's deck when the app restarts twice before the next sync", async () => {
					const { server, devA, devB, inMemoryOnB } = await pulledWhileRunning("stale-two-restarts");
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						devB.restartApp();
						devB.restartApp();
						assert.equal((await devB.ctrl.sync()).status, "synced");
						const remote = server.headFiles("alice", "stale-two-restarts").get(CARDS);
						assert.deepEqual(decksOn(remote), ["a", "b"]);
						assert.deepEqual(reviewsOn(remote), ["r_b"]);
						await devA.ctrl.sync();
						assert.deepEqual(decksOn(devA.read(CARDS)), ["a", "b"]);
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("a deck deleted after a restart stays deleted when the app restarts again before the next sync", async () => {
					const { server, devA, devB } = await pulledWhileRunning("delete-two-restarts");
					try {
						devB.restartApp(); // Flashcards loads the merged file.
						const loaded = JSON.parse(devB.read(CARDS)!) as Cards;
						devB.write(CARDS, JSON.stringify({ ...loaded, revision: loaded.revision + 1, decks: loaded.decks.filter((d) => d.id !== "a") }));
						devB.restartApp();
						await devB.ctrl.sync();
						assert.deepEqual(decksOn(server.headFiles("alice", "delete-two-restarts").get(CARDS)), ["b"]);
						await devA.ctrl.sync();
						assert.deepEqual(decksOn(devA.read(CARDS)), ["b"]);
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("tells the user to restart only for files that sync wrote since the app started", async () => {
					const { devA, devB, inMemoryOnB } = await pulledWhileRunning("restart-banner");
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						assert.equal(devB.ctrl.getStatus().restartToSeePluginData, true);
						devB.restartApp();
						assert.equal(devB.ctrl.getStatus().restartToSeePluginData, false, "Flashcards just loaded the file on disk");
						assert.equal((await devB.ctrl.sync()).status, "synced");
						assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"], "the merged file is on disk");
						assert.equal(devB.ctrl.getStatus().restartToSeePluginData, true, "Flashcards needs another restart to show it");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("syncs as before when the saved record of plugin copies is damaged", async () => {
					const { devA, devB, inMemoryOnB } = await pulledWhileRunning("damaged-record");
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						fs.writeFileSync(path.join(devB.pluginDataDir, "loaded-copies.json"), "{ not json");
						devB.restartApp();
						assert.ok(["synced", "up-to-date"].includes((await devB.ctrl.sync()).status));
						assert.equal(devB.ctrl.getStatus().lastError, null);
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps deck a when Flashcards saves a stale copy after a sync that pushed and then failed partway", async () => {
					const { server, devA, devB, inMemoryOnB } = await pushedAndPulled("c15-partial", true);
					try {
						assert.ok(devB.ctrl.getStatus().lastError, "the failure is recorded");
						fs.rmSync(path.join(devB.learningDir, LATER), { force: true });
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						assert.equal((await devB.ctrl.sync()).status, "synced");
						const remote = server.headFiles("alice", "c15-partial").get(CARDS);
						assert.deepEqual(decksOn(remote), ["a", "b"], "deck a survives on GitHub");
						assert.deepEqual(reviewsOn(remote), ["r_b"], "the review lands");
						await devA.ctrl.sync();
						assert.deepEqual(decksOn(devA.read(CARDS)), ["a", "b"], "DevA keeps deck a");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps deck a when the failed sync is retried first and Flashcards saves its stale copy only after the retry", async () => {
					const { server, devA, devB, inMemoryOnB } = await pushedAndPulled("c15-retry", true);
					try {
						fs.rmSync(path.join(devB.learningDir, LATER), { force: true });
						assert.equal((await devB.ctrl.sync()).status, "synced", "the retry finishes the pull");
						assert.equal(JSON.parse(devB.read(LATER_FILE)!).theme, "fancy", "the later file landed on the retry");
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						assert.equal((await devB.ctrl.sync()).status, "synced");
						const remote = server.headFiles("alice", "c15-retry").get(CARDS);
						assert.deepEqual(decksOn(remote), ["a", "b"], "deck a survives on GitHub");
						assert.deepEqual(reviewsOn(remote), ["r_b"], "the review lands");
						await devA.ctrl.sync();
						assert.deepEqual(decksOn(devA.read(CARDS)), ["a", "b"], "DevA keeps deck a");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps deck a when the app restarts after a sync that pushed and then failed partway", async () => {
					const { server, devA, devB, inMemoryOnB } = await pushedAndPulled("c15-restart", true);
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						devB.restartApp();
						fs.rmSync(path.join(devB.learningDir, LATER), { force: true });
						assert.equal((await devB.ctrl.sync()).status, "synced");
						const remote = server.headFiles("alice", "c15-restart").get(CARDS);
						assert.deepEqual(decksOn(remote), ["a", "b"], "deck a survives on GitHub");
						assert.deepEqual(reviewsOn(remote), ["r_b"], "the review lands");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps deck a when a pull fails before Flashcards lands and the next sync finds Flashcards' old copy on disk", async () => {
					const server = createFakeGitHubServer();
					const devA = makeDevice("DevA", server);
					const devB = stockDevice("DevB", server);
					const inMemoryOnB = deck(empty, "b");
					try {
						await devA.ctrl.connectPat("tok_a");
						await devA.ctrl.createAndLinkRepo("c15-pull-fails");
						devA.write(CARDS, JSON.stringify(inMemoryOnB));
						await devA.ctrl.sync();
						devB.write(CARDS, JSON.stringify(inMemoryOnB));
						await devB.ctrl.connectPat("tok_b");
						await devB.ctrl.linkExistingRepo("alice/c15-pull-fails");
						await devB.ctrl.sync();
						devA.write(CARDS, JSON.stringify(deck(inMemoryOnB, "a")));
						await devA.ctrl.sync();
						await devB.ctrl.sync();
						assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"], "the pull landed on disk");

						// Flashcards saves the copy it loaded again, and a new setting from DevA cannot land yet.
						devB.write(CARDS, JSON.stringify(inMemoryOnB));
						devA.write(EARLIER_FILE, JSON.stringify({ revision: 1, imageScale: 1 }));
						await devA.ctrl.sync();
						fs.writeFileSync(path.join(devB.learningDir, EARLIER), "in the way");
						await assert.rejects(() => devB.ctrl.sync(), "the pull fails before flashcards.json lands");
						assert.deepEqual(decksOn(devB.read(CARDS)), ["b"], "flashcards.json did not land");
						assert.deepEqual(decksOn(server.headFiles("alice", "c15-pull-fails").get(CARDS)), ["a", "b"], "nothing was pushed");

						fs.rmSync(path.join(devB.learningDir, EARLIER), { force: true });
						assert.equal((await devB.ctrl.sync()).status, "synced");
						assert.deepEqual(decksOn(server.headFiles("alice", "c15-pull-fails").get(CARDS)), ["a", "b"], "deck a survives on GitHub");
						assert.deepEqual(decksOn(devB.read(CARDS)), ["a", "b"], "the pull lands on the retry");
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});

				it("keeps Flashcards when disconnecting after a stale save and linking an empty repository", async () => {
					const { server, devA, devB, inMemoryOnB } = await pulledWhileRunning("c15-disconnect-empty");
					try {
						devB.write(CARDS, JSON.stringify(review(inMemoryOnB, "r_b", "b")));
						devB.ctrl.disconnect();
						assert.equal(fs.existsSync(path.join(devB.pluginDataDir, "loaded-copies.json")), false, "disconnect clears loaded-copies.json");
						assert.equal(devB.ctrl.getStatus().restartToSeePluginData, false, "disconnect clears restart banner");

						await devB.ctrl.connectPat("tok_b");
						server.seedRepo("alice", "c15-new-empty");
						await devB.ctrl.linkExistingRepo("alice/c15-new-empty");
						assert.equal((await devB.ctrl.sync()).status, "synced");
						assert.deepEqual(decksOn(devB.read(CARDS)), ["b"], "Flashcards stays on disk");
						assert.deepEqual(reviewsOn(devB.read(CARDS)), ["r_b"], "review stays on disk");
						const pushed = server.headFiles("alice", "c15-new-empty").get(CARDS);
						assert.ok(pushed, "Flashcards was pushed to the new repository");
						assert.deepEqual(decksOn(pushed), ["b"]);
						assert.deepEqual(reviewsOn(pushed), ["r_b"]);
					} finally {
						devA.cleanup();
						devB.cleanup();
					}
				});
			});
		});

		describe("turning encryption on or off while a lesson starts", () => {
			type Msg = { id: string; role: string; content: string };
			const msg = (id: string, role: string, content: string): Msg => ({ id, role, content });
			const chatText = (messages: Msg[]) => JSON.stringify({ id: "c1", title: "Linear Algebra", messages });
			const BASE = [msg("m1", "user", "start"), msg("m2", "assistant", "Question 4?")];
			const PEER = [...BASE, msg("m3_peer", "user", "Answer from the other device"), msg("m4_peer", "assistant", "Correct.")];
			const LEARNER = msg("m3_local", "user", "Wait, why is that true?");
			const SHARED = "peer-pass-2026";
			const NEW_PASS = "my-strong-passphrase";
			type StockDev = ReturnType<typeof stockDevice>;
			const idsOn = (dev: StockDev) => (JSON.parse(dev.read("chats/c1.json")!) as { messages: Msg[] }).messages.map((m) => m.id);
			const chatFilesOn = (dev: StockDev) => fs.readdirSync(path.join(dev.learningDir, "chats")).sort();

			/** The learner sends a message: the app goes busy and saves the input before the answer. */
			function lessonStarts(dev: StockDev) {
				dev.app.busy = true;
				dev.app.events++;
				dev.write("chats/c1.json", chatText([...BASE, LEARNER]));
			}
			/** The turn ends: the reply is appended to what the chat file holds then. */
			function lessonEnds(dev: StockDev) {
				const saved = JSON.parse(dev.read("chats/c1.json")!) as { messages: Msg[] };
				dev.write("chats/c1.json", chatText([...saved.messages, msg("m4_local", "assistant", "Because of the rank theorem.")]));
				dev.app.busy = false;
			}

			/** A stock device and a peer share chat c1, then the peer pushes a changed c1. `when` says which download starts the lesson. */
			async function setup(repoName: string, opts: { encrypted: boolean; when: "pull" | "first-download" }) {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				const trigger = { sha: null as string | null, run: null as null | (() => void) };
				const dev = stockDevice("Stock", server, {
					wrapFetch: (inner) => async (input, init) => {
						const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
						if (trigger.run && trigger.sha && (init?.method ?? "GET") === "GET" && url.endsWith(`/git/blobs/${trigger.sha}`)) {
							const run = trigger.run;
							trigger.run = null;
							run();
						}
						return inner(input, init);
					},
				});
				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.createAndLinkRepo(repoName);
				peer.write("chats/c1.json", chatText(BASE));
				await peer.ctrl.sync();
				if (opts.encrypted) await peer.ctrl.setEncryption({ enabled: true, passphrase: SHARED });
				await dev.ctrl.connectPat("tok_stock");
				await dev.ctrl.linkExistingRepo(`alice/${repoName}`);
				if (opts.encrypted) await dev.ctrl.setEncryption({ enabled: true, passphrase: SHARED });
				assert.equal((await dev.ctrl.sync()).status, "synced");
				peer.write("chats/c1.json", chatText(PEER));
				assert.equal((await peer.ctrl.sync()).status, "synced");
				if (opts.when === "pull") {
					trigger.sha = sha1(server.headFiles("alice", repoName).get("chats/c1.json")!);
					trigger.run = () => lessonStarts(dev);
				} else {
					dev.app.onBlobRead = () => lessonStarts(dev);
				}
				return { server, peer, dev };
			}

			for (const when of ["pull", "first-download"] as const) {
				const moment = when === "pull" ? "while it downloads the other computer's chat" : "on the first file it downloads";
				it(`turning encryption on stops and leaves the chat alone when a lesson starts ${moment}`, async () => {
					const { peer, dev } = await setup(`enc-on-${when}`, { encrypted: false, when });
					try {
						await assert.rejects(() => dev.ctrl.setEncryption({ enabled: true, passphrase: NEW_PASS }), /got busy/);
						assert.equal(dev.app.busy, true, "harness check: the lesson started during the switch");
						assert.deepEqual(idsOn(dev), ["m1", "m2", "m3_local"], "the other computer's messages did not replace the learner's input");
						assert.deepEqual(chatFilesOn(dev), ["c1.json"], "no copy was made");
						assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);

						lessonEnds(dev);
						assert.deepEqual(idsOn(dev), ["m1", "m2", "m3_local", "m4_local"], "the reply follows the learner's message");

						assert.deepEqual(await dev.ctrl.setEncryption({ enabled: true, passphrase: NEW_PASS }), { enabled: true }, "works again once the app is idle");
					} finally {
						peer.cleanup();
						dev.cleanup();
					}
				});

				it(`turning encryption off stops and loses nothing when a lesson starts ${moment}`, async () => {
					const { server, peer, dev } = await setup(`enc-off-${when}`, { encrypted: true, when });
					try {
						assert.equal(dev.ctrl.getStatus().encryptionEnabled, true, "setup: encryption is on");
						await assert.rejects(() => dev.ctrl.setEncryption({ enabled: false }), /got busy/);
						assert.equal(dev.app.busy, true, "harness check: the lesson started during the switch");
						assert.deepEqual(idsOn(dev), ["m1", "m2", "m3_local"], "the other computer's messages did not replace the learner's input");
						assert.deepEqual(chatFilesOn(dev), ["c1.json"], "no copy was made");
						assert.equal(dev.ctrl.getStatus().encryptionEnabled, true, "encryption stays on");
						const manifest = JSON.parse(server.headFiles("alice", `enc-off-${when}`).get(SYNC_MANIFEST_PATH)!.toString("utf8")) as { encryption?: { enabled?: boolean } };
						assert.equal(manifest.encryption?.enabled, true, "GitHub still holds the encrypted history");

						lessonEnds(dev);
						assert.equal((await dev.ctrl.sync()).status, "synced");
						assert.ok(idsOn(dev).includes("m4_peer"), "the other computer's answer is still on GitHub and arrives");
					} finally {
						peer.cleanup();
						dev.cleanup();
					}
				});
			}

			it("turning encryption on on an empty repository stops when a lesson starts", async () => {
				for (const phase of ["check-head", "pre-commit", "blob-upload"] as const) {
					const server = createFakeGitHubServer();
					server.seedRepo("alice", `enc-empty-${phase}`);
					let armed = false;
					let refReads = 0;
					const dev = stockDevice("Stock", server, {
						wrapFetch: (inner) => async (input, init) => {
							const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
							const method = (init?.method ?? "GET").toUpperCase();
							if (armed && phase === "pre-commit" && method === "GET" && url.includes("/git/ref/heads/")) {
								refReads++;
								if (refReads === 2) {
									armed = false;
									lessonStarts(dev);
								}
							}
							if (armed && phase === "blob-upload" && method === "POST" && url.includes("/git/blobs")) {
								armed = false;
								lessonStarts(dev);
							}
							return inner(input, init);
						},
					});
					try {
						await dev.ctrl.connectPat("tok_stock");
						await dev.ctrl.linkExistingRepo(`alice/enc-empty-${phase}`);
						dev.write("chats/c1.json", chatText(BASE));
						refReads = 0;
						armed = true;
						if (phase === "check-head") {
							server.afterNextEmptyRefRead(() => {
								armed = false;
								lessonStarts(dev);
							});
						}
						await assert.rejects(() => dev.ctrl.setEncryption({ enabled: true, passphrase: NEW_PASS }), /got busy/);
						assert.equal(armed, false, `harness check: lesson started during ${phase}`);
						assert.equal(dev.app.busy, true, `harness check: lesson is running during ${phase}`);
						assert.deepEqual(idsOn(dev), ["m1", "m2", "m3_local"]);
						assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);
						const headChat = server.headFiles("alice", `enc-empty-${phase}`).get("chats/c1.json");
						assert.equal(headChat, undefined, "mid-turn chat was not pushed in an orphan commit");

						lessonEnds(dev);
						const retried = await dev.ctrl.setEncryption({ enabled: true, passphrase: NEW_PASS });
						if (phase === "blob-upload") {
							// The empty-repo bootstrap manifest already landed before blob upload aborted, so retry unlocks and sync pushes encrypted.
							assert.ok("unlocked" in retried && retried.unlocked);
							assert.equal((await dev.ctrl.sync()).status, "synced");
						} else {
							assert.deepEqual(retried, { enabled: true });
						}
						assert.equal(dev.ctrl.getStatus().encryptionEnabled, true);
						const pushedChat = server.headFiles("alice", `enc-empty-${phase}`).get("chats/c1.json");
						assert.ok(pushedChat, "finished chat was pushed");
						assert.equal(pushedChat.toString("utf8").includes("Rank theorem"), false);
						assert.equal(pushedChat.toString("utf8").includes("m4_local"), false, "pushed encrypted");
					} finally {
						dev.cleanup();
					}
				}
			});

			for (const enable of [true, false] as const) {
				const action = enable ? "on" : "off";
				for (const phase of ["pre-pull", "orphan-upload"] as const) {
					it(`turning encryption ${action} on an up-to-date repository stops when a lesson starts (${phase})`, async () => {
						const server = createFakeGitHubServer();
						const repoName = `enc-uptodate-${action}-${phase}`;
						let refReads = 0;
						let treeReads = 0;
						let armed = false;
						const dev = stockDevice("Stock", server, {
							wrapFetch: (inner) => async (input, init) => {
								const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
								const method = (init?.method ?? "GET").toUpperCase();
								if (method === "GET" && url.includes("/git/ref/heads/")) {
									refReads++;
									// For enable: call 1 is setEncryption.checkRefHead, call 2 is pre-pull.
									// For disable: call 1 is pre-pull.
									if (armed && phase === "pre-pull" && refReads === (enable ? 2 : 1)) {
										armed = false;
										lessonStarts(dev);
									}
								}
								if (method === "GET" && url.includes("/git/trees/")) {
									treeReads++;
									// For enable: call 1 is remoteManifestAt, call 2 is orphanReset.
									// For disable: call 1 is orphanReset (pre-pull used 304 ETag).
									if (armed && phase === "orphan-upload" && treeReads === (enable ? 2 : 1)) {
										armed = false;
										lessonStarts(dev);
									}
								}
								return inner(input, init);
							},
						});
						try {
							await dev.ctrl.connectPat("tok_stock");
							await dev.ctrl.createAndLinkRepo(repoName);
							dev.write("chats/c1.json", chatText(BASE));
							assert.equal((await dev.ctrl.sync()).status, "synced");
							if (!enable) {
								await dev.ctrl.setEncryption({ enabled: true, passphrase: SHARED });
							}
							await dev.ctrl.checkRemoteAhead();
							refReads = 0;
							treeReads = 0;
							armed = true;

							await assert.rejects(
								() => dev.ctrl.setEncryption(enable ? { enabled: true, passphrase: NEW_PASS } : { enabled: false }),
								/got busy/,
							);
							assert.equal(armed, false, `harness check: lesson started during ${phase}`);
							assert.equal(dev.app.busy, true);
							assert.deepEqual(idsOn(dev), ["m1", "m2", "m3_local"]);
							assert.equal(dev.ctrl.getStatus().encryptionEnabled, !enable);
							const head = server.headFiles("alice", repoName);
							const manifest = JSON.parse(head.get(SYNC_MANIFEST_PATH)!.toString("utf8")) as { encryption?: { enabled?: boolean } };
							assert.equal(Boolean(manifest.encryption?.enabled), !enable, "GitHub encryption state did not change");

							lessonEnds(dev);
							assert.deepEqual(
								await dev.ctrl.setEncryption(enable ? { enabled: true, passphrase: NEW_PASS } : { enabled: false }),
								{ enabled: enable },
							);
						} finally {
							dev.cleanup();
						}
					});
				}
			}
		});

		describe("a side question whose answer is still streaming", () => {
			type Msg = { id: string; role: string; content: string };
			const msg = (id: string, role: string, content: string): Msg => ({ id, role, content });
			const BASE = [msg("m1", "user", "start"), msg("m2", "assistant", "Question 4?")];
			const question = { id: "side_q1", role: "user", text: "Why does the determinant drop out?", at: "2026-12-10T10:00:00.000Z" };
			const answer = { id: "side_a1", role: "assistant", text: "Because the rank is full.", at: "2026-12-10T10:00:30.000Z", model: "slow:reasoner" };
			const thread = (messages: unknown[]) => ({ id: "side_m2", anchor: { messageId: "m2", partId: "m2-t0", blockIndex: 0, blockText: "Question 4?" }, open: true, createdAt: question.at, messages });
			const chatText = (messages: Msg[], sideChats?: unknown[]) => JSON.stringify({ id: "c1", title: "Linear Algebra", messages, ...(sideChats ? { sideChats } : {}) });
			type Plugin = ReturnType<typeof startPlugin>;
			const chatFilesOf = (x: Plugin) => fs.readdirSync(path.join(x.dir, "chats")).sort();

			/** The app saves the answer into the thread inside chats/c1.json. Nothing is saved when the thread is not there. */
			function saveAnswer(x: Plugin): boolean {
				const record = JSON.parse(x.read("chats/c1.json")!) as { sideChats?: Array<{ id: string; messages: unknown[] }> };
				const found = record.sideChats?.find((entry) => entry.id === "side_m2");
				if (!found) return false;
				found.messages.push(answer);
				x.write("chats/c1.json", JSON.stringify(record));
				return true;
			}
			const holdersOfAnswer = (x: Plugin) => {
				const chats = path.join(x.dir, "chats");
				return fs.readdirSync(chats).filter((file) => {
					const record = JSON.parse(fs.readFileSync(path.join(chats, file), "utf8")) as { sideChats?: Array<{ messages: Array<{ id: string }> }> };
					return (record.sideChats ?? []).some((entry) => entry.messages.some((m) => m.id === answer.id) && entry.messages.some((m) => m.id === question.id));
				});
			};

			it("holds sync back until the answer is saved, so a chat that split on another computer does not lose it", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("side-answer");
					peer.write("chats/c1.json", chatText(BASE));
					await peer.ctrl.sync();
					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/side-answer" });
					assert.equal(x.read("chats/c1.json"), chatText(BASE), "setup: this device pulled the lesson");

					// The other computer answered in the lesson. So did this one, and its learner then asked a side question.
					peer.write("chats/c1.json", chatText([...BASE, msg("m3_peer", "user", "Answer from the other computer")]));
					await peer.ctrl.sync();
					x.write("chats/c1.json", chatText([...BASE, msg("m3_local", "user", "Answer from this computer")], [thread([question])]));
					x.emit({ type: "side-chats-changed", chatId: "c1" });

					// The answer streams for minutes. The app sends nothing and marks nothing busy.
					for (let i = 0; i < 90; i++) { mock.timers.tick(1_000); await flush(); }
					const midStream = await x.call("sync");
					assert.equal(midStream.status, "busy", "Sync now waits for the answer");
					assert.deepEqual(chatFilesOf(x), ["c1.json"], "no copy was made while the answer streams");

					assert.equal(saveAnswer(x), true, "the thread is still in the chat when the answer lands");
					x.emit({ type: "side-chats-changed", chatId: "c1" });
					x.emit({ type: "record-changed", chatId: "c1" });
					const after = await x.call("sync");
					assert.equal(after.status, "synced", "sync runs once the answer is saved");
					assert.ok(holdersOfAnswer(x).length > 0, "the question and its answer are in a chat on this device");
					assert.equal(chatFilesOf(x).length, 2, "the chat split into the other computer's lesson and this computer's copy");
				} finally {
					peer.cleanup();
				}
			});

			it("does not hold sync for a question left unanswered by an earlier quit that nobody asked again", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("side-left");
					peer.write("chats/c1.json", chatText(BASE));
					await peer.ctrl.sync();
					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/side-left" });
					x.write("chats/c1.json", chatText(BASE, [thread([question])]));
					assert.equal((await x.call("sync")).status, "synced");
				} finally {
					peer.cleanup();
				}
			});

			it("holds sync back while a failed side answer is being retried, until record-changed arrives", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				const failedAnswer = { id: "side_a_fail", role: "assistant", text: "", error: "The model call failed.", at: "2026-12-10T10:00:10.000Z", model: "slow:reasoner" };
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("side-retry");
					peer.write("chats/c1.json", chatText(BASE));
					await peer.ctrl.sync();
					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/side-retry" });
					assert.equal(x.read("chats/c1.json"), chatText(BASE), "setup: this device pulled the lesson");

					// Initial side answer failed and settled (side-chats-changed + record-changed).
					x.write("chats/c1.json", chatText([...BASE, msg("m3_local", "user", "Answer from this computer")], [thread([question, failedAnswer])]));
					x.emit({ type: "side-chats-changed", chatId: "c1" });
					x.emit({ type: "record-changed", chatId: "c1" });

					// Another computer pushed a lesson answer. Then the learner retries the failed side answer:
					// LearnHarness keeps the failed assistant message at the end and emits side-chats-changed without record-changed.
					peer.write("chats/c1.json", chatText([...BASE, msg("m3_peer", "user", "Answer from the other computer")]));
					await peer.ctrl.sync();
					x.emit({ type: "side-chats-changed", chatId: "c1" });

					for (let i = 0; i < 90; i++) { mock.timers.tick(1_000); await flush(); }
					const midStream = await x.call("sync");
					assert.equal(midStream.status, "busy", "Sync waits while the retried side answer streams");
					assert.deepEqual(chatFilesOf(x), ["c1.json"], "no copy was made while the retry streams");

					assert.equal(saveAnswer(x), true, "the thread is still in the chat when the retried answer lands");
					x.emit({ type: "side-chats-changed", chatId: "c1" });
					x.emit({ type: "record-changed", chatId: "c1" });
					const after = await x.call("sync");
					assert.equal(after.status, "synced", "sync runs once the retried answer is saved");
					assert.ok(holdersOfAnswer(x).length > 0, "the question and its retried answer are in a chat on this device");
					assert.equal(chatFilesOf(x).length, 2, "the chat split into the other computer's lesson and this computer's copy");
				} finally {
					peer.cleanup();
				}
			});
		});

		describe("changes made just before quitting", () => {
			const chatJson = (count: number) => JSON.stringify({
				id: "c1",
				title: "Linear Algebra",
				messages: Array.from({ length: count }, (_, i) => ({ id: `m${i + 1}`, role: i % 2 === 0 ? "user" : "assistant", content: `msg ${i + 1}` })),
			});

			it("pushes changes made right before quitting at next launch without waiting for a lesson event", async () => {
				const server = createFakeGitHubServer();
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-c10-launch-"));
				const learning = path.join(root, "data");
				const dataDirectory = path.join(root, "plugin-data");
				fs.mkdirSync(learning, { recursive: true });
				fs.mkdirSync(dataDirectory, { recursive: true });
				cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
				const write = (rel: string, content: string) => {
					const full = path.join(learning, ...rel.split("/"));
					fs.mkdirSync(path.dirname(full), { recursive: true });
					fs.writeFileSync(full, content);
				};

				const firstRun = createSyncController({
					loadedCopies: createLoadedCopies(),
					learningDirectory: learning,
					dataDirectory,
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					deviceName: "Laptop",
					fetchImpl: server.fetchImpl,
					now: () => new Date("2026-12-11T10:00:00Z"),
					isIdleFallback: () => true,
					appActivity: () => 0,
				});
				await firstRun.connectPat("tok_c10");
				await firstRun.createAndLinkRepo("c10-repo");
				write("chats/c1.json", chatJson(2));
				assert.equal((await firstRun.sync()).status, "synced");

				// Learner finishes a turn and closes the app before the 5-second push runs.
				write("chats/c1.json", chatJson(4));

				const abort = new AbortController();
				const network = mock.method(globalThis, "fetch", (input: unknown, init?: RequestInit) => server.fetchImpl(input as string, init as never));
				const ctx = {
					signal: abort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: () => () => {}, emit: () => {} },
					handle: () => {},
				} as unknown as PluginBackendContext;
				const stop = activate(ctx);
				cleanups.push(() => {
					stop();
					abort.abort();
					network.mock.restore();
				});

				for (let i = 0; i < 40; i++) {
					await flush();
					const head = server.headFiles("alice", "c10-repo").get("chats/c1.json");
					if (head && (JSON.parse(head.toString("utf8")) as { messages: unknown[] }).messages.length === 4) break;
				}
				const pushed = server.headFiles("alice", "c10-repo").get("chats/c1.json");
				assert.ok(pushed, "chat exists on GitHub");
				assert.equal((JSON.parse(pushed.toString("utf8")) as { messages: unknown[] }).messages.length, 4, "stranded messages pushed at next launch");
			});

			it("pushes a session note that was edited with no other activity in the app", async () => {
				const note = "core-plugin-data/session-notes/c1.md";
				const server = createFakeGitHubServer();
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-note-"));
				const learning = path.join(root, "data");
				const dataDirectory = path.join(root, "plugin-data");
				fs.mkdirSync(path.join(learning, "core-plugin-data", "session-notes"), { recursive: true });
				fs.mkdirSync(path.join(learning, "chats"), { recursive: true });
				fs.mkdirSync(dataDirectory, { recursive: true });
				cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
				fs.writeFileSync(path.join(learning, "chats", "c1.json"), chatJson(2));

				const firstRun = createSyncController({
					loadedCopies: createLoadedCopies(),
					learningDirectory: learning,
					dataDirectory,
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					deviceName: "Laptop",
					fetchImpl: server.fetchImpl,
					isIdleFallback: () => true,
					appActivity: () => 0,
				});
				await firstRun.connectPat("tok_note");
				await firstRun.createAndLinkRepo("note-repo");
				assert.equal((await firstRun.sync()).status, "synced");

				const abort = new AbortController();
				const network = mock.method(globalThis, "fetch", (input: unknown, init?: RequestInit) => server.fetchImpl(input as string, init as never));
				mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
				const stop = activate({
					signal: abort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: () => () => {}, emit: () => {} },
					handle: () => {},
				} as unknown as PluginBackendContext);
				cleanups.push(() => {
					stop();
					abort.abort();
					mock.timers.reset();
					network.mock.restore();
				});
				const pushed = async () => {
					for (let i = 0; i < 40; i++) {
						await new Promise((resolve) => setImmediate(resolve));
						mock.timers.tick(1_000);
						const text = server.headFiles("alice", "note-repo").get(note)?.toString("utf8");
						if (text !== undefined) return text;
					}
					return undefined;
				};
				assert.equal(await pushed(), undefined, "no note yet");
				fs.writeFileSync(path.join(learning, ...note.split("/")), "# Limits\n");
				assert.equal(await pushed(), "# Limits\n");
			});

			it("does not run an extra sync at launch when only non-portable settings changed", async () => {
				const server = createFakeGitHubServer();
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-c10-noop-"));
				const learning = path.join(root, "data");
				const dataDirectory = path.join(root, "plugin-data");
				fs.mkdirSync(learning, { recursive: true });
				fs.mkdirSync(dataDirectory, { recursive: true });
				cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
				fs.writeFileSync(path.join(learning, "settings.json"), JSON.stringify({ theme: "dark", models: { chat: "m1" } }));

				const firstRun = createSyncController({
					loadedCopies: createLoadedCopies(),
					learningDirectory: learning,
					dataDirectory,
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					deviceName: "Laptop",
					fetchImpl: server.fetchImpl,
					now: () => new Date("2026-12-11T10:00:00Z"),
					isIdleFallback: () => true,
					appActivity: () => 0,
				});
				await firstRun.connectPat("tok_c10_noop");
				await firstRun.createAndLinkRepo("c10-noop");
				assert.equal((await firstRun.sync()).status, "synced");
				const commitsBefore = server.repos.get("alice/c10-noop")!.commits.size;
				server.resetTreeGets();

				// Change only a local-only setting before closing.
				fs.writeFileSync(path.join(learning, "settings.json"), JSON.stringify({ theme: "dark", models: { chat: "m2" } }));

				const handlers = new Map<string, (input?: unknown) => unknown>();
				const abort = new AbortController();
				const network = mock.method(globalThis, "fetch", (input: unknown, init?: RequestInit) => server.fetchImpl(input as string, init as never));
				const ctx = {
					signal: abort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: () => () => {}, emit: () => {} },
					handle: (name: string, fn: (input?: unknown) => unknown) => { handlers.set(name, fn); },
				} as unknown as PluginBackendContext;
				const stop = activate(ctx);
				cleanups.push(() => {
					stop();
					abort.abort();
					network.mock.restore();
				});
				await (handlers.get("wait-boot-check")!({ timeoutMs: 1000 }) as Promise<unknown>);
				assert.equal(server.treeGets, 0, "no tree fetch at launch");
				assert.equal(server.repos.get("alice/c10-noop")!.commits.size, commitsBefore, "no extra commit pushed");
			});
		});

		describe("when GitHub rejects the token with 401", () => {
			it("stops all background syncs and polls until the token is replaced", async () => {
				mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-401-bg-"));
				const learning = path.join(root, "data");
				const dataDirectory = path.join(root, "plugin-data");
				fs.mkdirSync(path.join(learning, "chats"), { recursive: true });
				fs.mkdirSync(dataDirectory, { recursive: true });
				cleanups.push(() => {
					peer.cleanup();
					fs.rmSync(root, { recursive: true, force: true });
				});

				let tokenRevoked = false;
				let deadCalls = 0;
				const wrappedFetch: FetchLike = async (input, init) => {
					const auth = new Headers(init?.headers).get("authorization");
					if (tokenRevoked && auth === "Bearer dead_tok") {
						deadCalls++;
						return new Response(JSON.stringify({ message: "Bad credentials" }), {
							status: 401,
							headers: { "Content-Type": "application/json" },
						});
					}
					return server.fetchImpl(input, init);
				};
				const network = mock.method(globalThis, "fetch", (input: unknown, init?: RequestInit) => wrappedFetch(input as string, init as never));
				cleanups.push(() => network.mock.restore());

				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.createAndLinkRepo("revoked-repo");
				peer.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Lesson", messages: [] }));
				assert.equal((await peer.ctrl.sync()).status, "synced");

				const ctrl = createSyncController({
					loadedCopies: createLoadedCopies(),
					learningDirectory: learning,
					dataDirectory,
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					deviceName: "Stock",
					fetchImpl: wrappedFetch,
					isIdleFallback: () => true,
					appActivity: () => 0,
				});
				await ctrl.connectPat("dead_tok");
				await ctrl.linkExistingRepo("alice/revoked-repo");
				assert.equal((await ctrl.sync()).status, "synced");

				// Peer pushes a change so remoteAhead is true when the 401 happens, then the token dies.
				peer.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Peer edit", messages: [] }));
				assert.equal((await peer.ctrl.sync()).status, "synced");
				tokenRevoked = true;
				await assert.rejects(() => ctrl.sync(), /401|Bad credentials|rejected/i);
				assert.equal(ctrl.getStatus().tokenInvalid, true, "setup: tokenInvalid is recorded");

				// 1. checkRemoteAhead must not hit GitHub with the dead token.
				deadCalls = 0;
				await ctrl.checkRemoteAhead();
				assert.equal(deadCalls, 0, "checkRemoteAhead skips network calls while tokenInvalid");

				// 2. Stock plugin: pollTimer and quietSync must not hit GitHub.
				const eventListeners: Array<(e: { type: string }) => void> = [];
				const stockAbort = new AbortController();
				const stopStock = activate({
					signal: stockAbort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: (fn: (e: { type: string }) => void) => { eventListeners.push(fn); return () => {}; }, emit: () => {} },
					handle: () => {},
				} as unknown as PluginBackendContext);
				cleanups.push(() => { stopStock(); stockAbort.abort(); });

				// Wait out boot check, trigger quietSync via app event, and trigger pollTimer (60s).
				await flush();
				for (const fn of eventListeners) fn({ type: "turn-settled" });
				mock.timers.tick(65_000);
				for (let i = 0; i < 10; i++) await flush();
				assert.equal(deadCalls, 0, "bootCheckPromise, quietSync, and pollTimer skip network calls while tokenInvalid");
				stopStock();
				stockAbort.abort();

				// 3. Host-hook onIdle must not hit GitHub.
				let idleCb: (() => void) | null = null;
				const hostAbort = new AbortController();
				const host: PluginHostControl = {
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					acquireHold: () => ({ signal: hostAbort.signal, release: () => {} }),
					onIdle: (fn) => { idleCb = fn; return () => {}; },
				};
				const stopHost = activate({
					signal: hostAbort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: () => () => {}, emit: () => {} },
					handle: () => {},
					host,
				} as unknown as PluginBackendContext & { host: PluginHostControl });
				cleanups.push(() => { stopHost(); hostAbort.abort(); });
				idleCb!();
				for (let i = 0; i < 10; i++) await flush();
				assert.equal(deadCalls, 0, "host onIdle skips network calls while tokenInvalid");
				stopHost();
				hostAbort.abort();

				// 4. beforeQuit must not hit GitHub.
				await beforeQuit({
					learningDirectory: learning,
					dataDirectory,
					dataFormats: { chat: 2, graph: 1, settings: 1 },
					signal: new AbortController().signal,
				});
				assert.equal(deadCalls, 0, "beforeQuit skips network calls while tokenInvalid");
			});
		});

		describe("rate limits while changing encryption", () => {
			it("hitting a rate limit does not schedule a normal sync that pushes plain text", async () => {
				const server = createFakeGitHubServer();
				server.seedRepo("alice", "enc-rate-limit");
				let rateLimitBlobOnce = true;
				const x = startPlugin(server, {
					wrapFetch: (inner) => async (input, init) => {
						const url = String(input);
						const method = (init?.method ?? "GET").toUpperCase();
						if (rateLimitBlobOnce && method === "POST" && url.includes("/git/blobs")) {
							rateLimitBlobOnce = false;
							return new Response(JSON.stringify({ message: "Secondary rate limit" }), {
								status: 429,
								headers: { "Content-Type": "application/json", "Retry-After": "15" },
							});
						}
						return inner(input, init);
					},
				});
				await x.call("link-repo", { fullName: "alice/enc-rate-limit" });
				x.write("chats/secret.json", JSON.stringify({ id: "secret", title: "Top Secret Plaintext", messages: [] }));

				await assert.rejects(
					() => x.call("set-encryption", { enabled: true, passphrase: "my-strong-passphrase" }),
					/rate limit/i,
				);
				assert.equal(x.status().encryptionEnabled, false);

				// Advance past the 15s Retry-After window: no scheduled normal sync may run and push plaintext.
				for (let i = 0; i < 20; i++) {
					mock.timers.tick(1_000);
					await flush();
				}
				const head = server.headFiles("alice", "enc-rate-limit");
				assert.equal(head.has("chats/secret.json"), false, "secret chat was never pushed in plain text");
			});
		});

		describe("queuing retries after busy or deferred results", () => {
			it("queues a retry when the 60-second poll pushes and defers local writes", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("poll-defer");
					peer.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Base", messages: [] }));
					await peer.ctrl.sync();

					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/poll-defer" });
					assert.ok(x.read("chats/c1.json"));

					peer.write("chats/c2.json", JSON.stringify({ id: "c2", title: "From peer", messages: [] }));
					await peer.ctrl.sync();
					x.write("prompts/local.md", "Local edit\n");
					server.beforeNextRefPatch(() => { x.app.lessonRunning = true; });

					// Wait for the 60-second poll to push local.md and defer c2.json.
					for (let i = 0; i < 65; i++) {
						mock.timers.tick(1_000);
						await flush();
						if (server.headFiles("alice", "poll-defer").has("prompts/local.md")) break;
					}
					assert.ok(server.headFiles("alice", "poll-defer").has("prompts/local.md"), "poll pushed local edit");
					assert.equal(x.status().remoteAhead, false, "remoteAhead cleared after push");
					assert.equal(x.read("chats/c2.json"), null, "local pull was deferred while busy");

					// App becomes idle without emitting another event; queued retry must pull c2.json.
					x.app.lessonRunning = false;
					for (let i = 0; i < 15; i++) { mock.timers.tick(1_000); await flush(); }
					assert.ok(x.read("chats/c2.json"), "queued retry pulled deferred remote chat");
				} finally {
					peer.cleanup();
				}
			});

			it("queues a retry when the 60-second poll finds the app busy", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("poll-busy");
					peer.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Base", messages: [] }));
					await peer.ctrl.sync();

					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/poll-busy" });

					peer.write("chats/c2.json", JSON.stringify({ id: "c2", title: "From peer", messages: [] }));
					await peer.ctrl.sync();
					x.app.lessonRunning = true;

					for (let i = 0; i < 65; i++) { mock.timers.tick(1_000); await flush(); }
					assert.equal(x.read("chats/c2.json"), null, "busy poll deferred pull");

					x.app.lessonRunning = false;
					for (let i = 0; i < 15; i++) { mock.timers.tick(1_000); await flush(); }
					assert.ok(x.read("chats/c2.json"), "queued retry pulled remote chat once idle");
				} finally {
					peer.cleanup();
				}
			});

			it("queues a retry when create-repo finds the app busy", async () => {
				const server = createFakeGitHubServer();
				const x = startPlugin(server);
				await x.call("set-settings", { autoSync: false });
				x.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Created busy", messages: [] }));
				x.app.lessonRunning = true;
				const created = await x.call("create-repo", { name: "busy-create" });
				assert.equal(created.syncResult?.status, "busy");
				x.app.lessonRunning = false;
				for (let i = 0; i < 15; i++) { mock.timers.tick(1_000); await flush(); }
				assert.ok(server.headFiles("alice", "busy-create").has("chats/c1.json"), "create-repo retry pushed once idle");
			});

			it("queues a retry when link-repo finds the app busy", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("busy-link");
					peer.write("chats/c_link.json", JSON.stringify({ id: "c_link", title: "Linked", messages: [] }));
					await peer.ctrl.sync();

					const x = startPlugin(server);
					await x.call("set-settings", { autoSync: false });
					x.app.lessonRunning = true;
					const linked = await x.call("link-repo", { fullName: "alice/busy-link" });
					assert.equal(linked.syncResult?.status, "busy");
					x.app.lessonRunning = false;
					for (let i = 0; i < 15; i++) { mock.timers.tick(1_000); await flush(); }
					assert.ok(x.read("chats/c_link.json"), "link-repo retry pulled once idle");
				} finally {
					peer.cleanup();
				}
			});

			it("queues a retry when unlock-encryption finds the app busy", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("busy-unlock");
					peer.write("chats/c_link.json", JSON.stringify({ id: "c_link", title: "Locked", messages: [] }));
					await peer.ctrl.sync();
					await peer.ctrl.setEncryption({ enabled: true, passphrase: "correct horse battery staple" });

					const x = startPlugin(server);
					await x.call("set-settings", { autoSync: false });
					await x.call("link-repo", { fullName: "alice/busy-unlock" });
					x.app.lessonRunning = true;
					const unlocked = await x.call("unlock-encryption", { passphrase: "correct horse battery staple" });
					assert.equal(unlocked.syncResult?.status, "busy");
					x.app.lessonRunning = false;
					for (let i = 0; i < 15; i++) { mock.timers.tick(1_000); await flush(); }
					assert.ok(x.read("chats/c_link.json"), "unlock-encryption retry pulled once idle");
				} finally {
					peer.cleanup();
				}
			});
		});
	});

	describe("encryption chosen before the first upload", () => {
		const PASS = "correct horse battery staple";
		const SECRET = "Zebra private notes 7731";
		const SECRET_CHAT = "chats/c_secret.json";
		const secretChat = JSON.stringify({ id: "c_secret", title: SECRET, messages: [] });
		const keptEncryption = (dev: { pluginDataDir: string }) =>
			(JSON.parse(fs.readFileSync(path.join(dev.pluginDataDir, "credentials.json"), "utf8")) as { firstUploadEncryption?: unknown }).firstUploadEncryption;
		/** True when any blob on GitHub shows the secret notes in readable form. */
		const showsSecret = (server: ReturnType<typeof createFakeGitHubServer>) =>
			[...server.repos.values()].some((repo) => [...repo.blobs.values()].some((blob) => blob.includes(Buffer.from(SECRET))));
		/** Stock LearnHarness: no write hold, the test says when a lesson is running. */
		function stockApp(name: string, server: ReturnType<typeof createFakeGitHubServer>, wrapFetch?: (inner: FetchLike) => FetchLike) {
			const app = { busy: false };
			return { ...makeDevice(name, server, { noHost: { idle: () => !app.busy, activity: () => 0 }, ...(wrapFetch ? { wrapFetch } : {}) }), app };
		}
		function assertAllScrambled(server: ReturnType<typeof createFakeGitHubServer>, repoName: string) {
			const head = server.headFiles("alice", repoName);
			assert.equal(head.get(SECRET_CHAT)?.subarray(0, 4).toString("ascii"), "LHS1", "the chat is ciphertext on GitHub");
			assert.equal(JSON.parse(head.get(SYNC_MANIFEST_PATH)!.toString("utf8")).encryption?.enabled, true, "the manifest says encrypted");
			assert.equal(showsSecret(server), false, "no blob on GitHub shows the notes");
		}

		it("keeps the passphrase when the first sync finds the app busy, so the next sync uploads scrambled files", async () => {
			const server = createFakeGitHubServer();
			const dev = stockApp("Dev", server);
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				await dev.ctrl.createAndLinkRepo("enc-busy", undefined, initialEncryption);
				dev.write(SECRET_CHAT, secretChat);
				dev.app.busy = true;
				assert.equal((await dev.ctrl.sync({ initialEncryption })).status, "busy");
				assert.equal(server.headFiles("alice", "enc-busy").size, 0, "nothing on GitHub yet");

				dev.app.busy = false;
				// Automatic sync never gets the passphrase handed in.
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assertAllScrambled(server, "enc-busy");
				assert.equal(dev.ctrl.getStatus().encryptionEnabled, true);
				assert.equal(keptEncryption(dev), undefined, "the kept passphrase goes once the first upload landed");

				dev.write("chats/c_later.json", JSON.stringify({ id: "c_later", title: SECRET, messages: [] }));
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assert.equal(showsSecret(server), false, "later syncs stay scrambled");
			} finally {
				dev.cleanup();
			}
		});

		it("keeps the passphrase over an app restart, and another device unlocks with it", async () => {
			const server = createFakeGitHubServer();
			const dev = stockApp("Dev", server);
			const other = makeDevice("Other", server);
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				await dev.ctrl.createAndLinkRepo("enc-restart", undefined, initialEncryption);
				dev.write(SECRET_CHAT, secretChat);
				dev.app.busy = true;
				assert.equal((await dev.ctrl.sync({ initialEncryption })).status, "busy");

				dev.restartApp();
				dev.app.busy = false;
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assertAllScrambled(server, "enc-restart");

				await other.ctrl.connectPat("tok");
				await other.ctrl.linkExistingRepo("alice/enc-restart");
				await other.ctrl.unlockEncryption(PASS);
				assert.equal((await other.ctrl.sync()).status, "synced");
				assert.match(other.read(SECRET_CHAT)!, new RegExp(SECRET));
			} finally {
				dev.cleanup();
				other.cleanup();
			}
		});

		it("keeps the passphrase when the first sync fails on the network before anything is uploaded", async () => {
			const server = createFakeGitHubServer();
			let dropped = false;
			const dev = stockApp("Dev", server, (inner) => async (input, init) => {
				const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
				// The first write to the new repository fails once, like dropped Wi-Fi.
				if (!dropped && (init?.method ?? "GET") === "PUT" && url.includes("/contents/")) {
					dropped = true;
					throw new Error("Simulated network drop");
				}
				return inner(input, init);
			});
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				await dev.ctrl.createAndLinkRepo("enc-offline", undefined, initialEncryption);
				dev.write(SECRET_CHAT, secretChat);
				await assert.rejects(() => dev.ctrl.sync({ initialEncryption }), /Network error/);
				assert.equal(dropped, true, "the first write failed");
				assert.equal(server.headFiles("alice", "enc-offline").size, 0, "nothing on GitHub yet");

				assert.equal((await dev.ctrl.sync()).status, "synced");
				assertAllScrambled(server, "enc-offline");
			} finally {
				dev.cleanup();
			}
		});

		it("keeps the passphrase when an existing empty repository is linked while the app is busy", async () => {
			const server = createFakeGitHubServer();
			server.seedRepo("alice", "enc-empty");
			const dev = stockApp("Dev", server);
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				const linked = await dev.ctrl.linkExistingRepo("alice/enc-empty", undefined, initialEncryption);
				assert.equal(linked.isEmpty, true);
				dev.write(SECRET_CHAT, secretChat);
				dev.app.busy = true;
				assert.equal((await dev.ctrl.sync({ initialEncryption })).status, "busy");
				dev.app.busy = false;
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assertAllScrambled(server, "enc-empty");
			} finally {
				dev.cleanup();
			}
		});

		it("does not link a repository that already has data when a passphrase was typed, and syncs nothing", async () => {
			const server = createFakeGitHubServer();
			const peer = makeDevice("Peer", server);
			const dev = stockApp("Dev", server);
			try {
				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.createAndLinkRepo("has-data");
				peer.write("chats/c_peer.json", JSON.stringify({ id: "c_peer", title: "From the peer", messages: [] }));
				await peer.ctrl.sync();

				await dev.ctrl.connectPat("tok");
				dev.write(SECRET_CHAT, secretChat);
				await assert.rejects(
					() => dev.ctrl.linkExistingRepo("alice/has-data", undefined, createEncryptionMeta(PASS)),
					/already has data/,
				);
				assert.equal(dev.ctrl.getStatus().repo, null, "the device is not linked");
				assert.equal(keptEncryption(dev), undefined);
				await assert.rejects(() => dev.ctrl.sync(), /Connect GitHub and choose a sync repository/);
				assert.equal(showsSecret(server), false);
				assert.equal(server.headFiles("alice", "has-data").has(SECRET_CHAT), false);

				// What the message says to do works: link without the passphrase, then turn encryption on.
				await dev.ctrl.linkExistingRepo("alice/has-data");
				await dev.ctrl.setEncryption({ enabled: true, passphrase: PASS });
				assertAllScrambled(server, "has-data");
			} finally {
				peer.cleanup();
				dev.cleanup();
			}
		});

		it("never uploads plain when another device pushed plain data first, and Accept then settles it once", async () => {
			const server = createFakeGitHubServer();
			const peer = makeDevice("Peer", server);
			const dev = stockApp("Dev", server);
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				await dev.ctrl.createAndLinkRepo("enc-race", undefined, initialEncryption);
				dev.write(SECRET_CHAT, secretChat);
				dev.app.busy = true;
				assert.equal((await dev.ctrl.sync({ initialEncryption })).status, "busy");

				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.linkExistingRepo("alice/enc-race");
				peer.write("chats/c_peer.json", JSON.stringify({ id: "c_peer", title: "From the peer", messages: [] }));
				await peer.ctrl.sync();

				dev.app.busy = false;
				await assert.rejects(() => dev.ctrl.sync(), /unencrypted data in this repository/);
				assert.equal(dev.ctrl.getStatus().encryptionMismatch, true, "waits for the learner to choose");
				assert.equal(showsSecret(server), false);
				assert.equal(keptEncryption(dev), undefined, "the choice is settled, so the kept passphrase goes");

				assert.equal((await dev.ctrl.acceptUnencryptedRemote()).status, "synced");
				assert.equal(dev.ctrl.getStatus().encryptionMismatch, false);
				assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);
				assert.equal((await dev.ctrl.sync()).status, "up-to-date", "no second mismatch after Accept");
			} finally {
				peer.cleanup();
				dev.cleanup();
			}
		});

		it("does not use a kept passphrase after disconnecting and linking again without one", async () => {
			const server = createFakeGitHubServer();
			const dev = stockApp("Dev", server);
			try {
				await dev.ctrl.connectPat("tok");
				const initialEncryption = createEncryptionMeta(PASS);
				await dev.ctrl.createAndLinkRepo("first-try", undefined, initialEncryption);
				dev.app.busy = true;
				assert.equal((await dev.ctrl.sync({ initialEncryption })).status, "busy");
				dev.ctrl.disconnect();
				assert.equal(keptEncryption(dev), undefined, "disconnect removes the kept passphrase");

				dev.app.busy = false;
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.createAndLinkRepo("second-try");
				assert.equal(keptEncryption(dev), undefined, "linking without a passphrase keeps none");
				dev.write(SECRET_CHAT, secretChat);
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assert.equal(dev.ctrl.getStatus().encryptionEnabled, false);
				assert.equal(server.headFiles("alice", "second-try").get(SECRET_CHAT)?.includes(Buffer.from(SECRET)), true, "this repository was linked without encryption");
			} finally {
				dev.cleanup();
			}
		});

		it("replaces a kept passphrase when the learner turns encryption on with another one", async () => {
			const server = createFakeGitHubServer();
			const dev = stockApp("Dev", server);
			const other = makeDevice("Other", server);
			try {
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.createAndLinkRepo("enc-switch", undefined, createEncryptionMeta(PASS));
				await dev.ctrl.setEncryption({ enabled: true, passphrase: "another passphrase 2026" });
				assert.equal(keptEncryption(dev), undefined);
				dev.write(SECRET_CHAT, secretChat);
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assertAllScrambled(server, "enc-switch");

				await other.ctrl.connectPat("tok");
				await other.ctrl.linkExistingRepo("alice/enc-switch");
				await assert.rejects(() => other.ctrl.unlockEncryption(PASS), /Incorrect encryption passphrase/);
				await other.ctrl.unlockEncryption("another passphrase 2026");
				assert.equal((await other.ctrl.sync()).status, "synced");
			} finally {
				dev.cleanup();
				other.cleanup();
			}
		});

		describe("through the plugin's own handlers (Settings buttons)", () => {
			it("Create private repo & start syncing with a passphrase while a lesson runs: the automatic sync after the lesson uploads scrambled files", async () => {
				const server = createFakeGitHubServer();
				const x = startPlugin(server);
				x.write(SECRET_CHAT, secretChat);
				x.app.lessonRunning = true;

				const created = await x.call("create-repo", { name: "enc-handler", passphrase: PASS });
				assert.equal(created.syncResult?.status, "busy");
				assert.equal(showsSecret(server), false);

				await x.lessonEnds();
				assertAllScrambled(server, "enc-handler");
				assert.equal(x.status().encryptionEnabled, true);
			});

			it("Link & sync with a passphrase on a repository that has data: refused, not linked, nothing uploaded", async () => {
				const server = createFakeGitHubServer();
				const peer = makeDevice("Peer", server);
				try {
					await peer.ctrl.connectPat("tok_peer");
					await peer.ctrl.createAndLinkRepo("has-data");
					peer.write("chats/c_peer.json", JSON.stringify({ id: "c_peer", title: "From the peer", messages: [] }));
					await peer.ctrl.sync();

					const x = startPlugin(server);
					x.write(SECRET_CHAT, secretChat);
					await assert.rejects(() => x.call("link-repo", { fullName: "alice/has-data", passphrase: PASS }), /already has data/);
					assert.equal(x.status().repo, null);
					await x.lessonEnds();
					assert.equal(showsSecret(server), false);
				} finally {
					peer.cleanup();
				}
			});

			it("Unlock & sync unlocks an encrypted repository with the right passphrase and syncs it", async () => {
				const server = createFakeGitHubServer();
				const owner = makeDevice("Owner", server);
				try {
					await owner.ctrl.connectPat("tok_owner");
					await owner.ctrl.createAndLinkRepo("unlock-ok");
					owner.write("chats/c_owner.json", JSON.stringify({ id: "c_owner", title: "Owner notes", messages: [] }));
					await owner.ctrl.sync();
					await owner.ctrl.setEncryption({ enabled: true, passphrase: PASS });

					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/unlock-ok" });
					assert.equal(x.status().encryptionLocked, true);
					const done = await x.call("unlock-encryption", { passphrase: PASS });
					assert.equal(done.unlocked, true);
					assert.equal(done.syncResult?.status, "synced");
					assert.equal(x.status().encryptionLocked, false);
					assert.equal(x.read("chats/c_owner.json") !== null, true, "the owner's chat arrived");
				} finally {
					owner.cleanup();
				}
			});

			it("Unlock & sync refuses the wrong passphrase and never starts encryption when GitHub holds none", async () => {
				const server = createFakeGitHubServer();
				const owner = makeDevice("Owner", server);
				try {
					await owner.ctrl.connectPat("tok_owner");
					await owner.ctrl.createAndLinkRepo("unlock-handler");
					owner.write("chats/c_owner.json", JSON.stringify({ id: "c_owner", title: "Owner notes", messages: [] }));
					await owner.ctrl.sync();
					await owner.ctrl.setEncryption({ enabled: true, passphrase: PASS });

					const x = startPlugin(server);
					await x.call("link-repo", { fullName: "alice/unlock-handler" });
					assert.equal(x.status().encryptionLocked, true);
					await assert.rejects(() => x.call("unlock-encryption", { passphrase: "wrong passphrase" }), /Incorrect encryption passphrase/);

					// GitHub turns plain while this device is still locked, and the learner types a passphrase anyway.
					await owner.ctrl.setEncryption({ enabled: false });
					await assert.rejects(() => x.call("unlock-encryption", { passphrase: "typo passphrase" }), /unencrypted on GitHub/);
					const manifest = JSON.parse(server.headFiles("alice", "unlock-handler").get(SYNC_MANIFEST_PATH)!.toString("utf8"));
					assert.equal(manifest.encryption, undefined, "still plain on GitHub");
				} finally {
					owner.cleanup();
				}
			});
		});
	});

	describe("Unlock & sync only unlocks", () => {
		const PASS = "correct horse battery staple";
		const TYPO = "typo-passphrase-xyz";
		const remoteManifest = (server: ReturnType<typeof createFakeGitHubServer>, repoName: string) =>
			JSON.parse(server.headFiles("alice", repoName).get(SYNC_MANIFEST_PATH)!.toString("utf8")) as { encryption?: { enabled?: boolean } };

		/** Device A turns encryption on, device B links and is locked, then device A turns it off again. */
		async function lockedDeviceWhoseRepoTurnedPlain(server: ReturnType<typeof createFakeGitHubServer>, repoName: string) {
			const devA = makeDevice("DevA", server);
			const devB = makeDevice("DevB", server);
			await devA.ctrl.connectPat("tok_a");
			await devA.ctrl.createAndLinkRepo(repoName);
			devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
			await devA.ctrl.sync();
			await devA.ctrl.setEncryption({ enabled: true, passphrase: PASS });
			await devB.ctrl.connectPat("tok_b");
			await devB.ctrl.linkExistingRepo(`alice/${repoName}`);
			assert.equal(devB.ctrl.getStatus().encryptionLocked, true, "device B is locked");
			await devA.ctrl.setEncryption({ enabled: false });
			assert.equal(remoteManifest(server, repoName).encryption, undefined, "GitHub is plain now");
			return { devA, devB };
		}

		it("does not start encryption with the typed text when GitHub turned plain", async () => {
			const server = createFakeGitHubServer();
			const { devA, devB } = await lockedDeviceWhoseRepoTurnedPlain(server, "plain-again");
			try {
				await assert.rejects(() => devB.ctrl.unlockEncryption(TYPO), /unencrypted on GitHub/);
				assert.equal(remoteManifest(server, "plain-again").encryption, undefined, "GitHub is still plain");
				assert.equal(server.headFiles("alice", "plain-again").get("chats/c1.json")?.subarray(0, 4).toString("ascii") === "LHS1", false);
				assert.equal((await devA.ctrl.sync()).status, "up-to-date", "device A is not locked out");
				// The learner can choose, as for any repository that turned plain.
				assert.equal(devB.ctrl.getStatus().encryptionLocked, false);
				assert.equal(devB.ctrl.getStatus().encryptionMismatch, true);
				assert.notEqual((await devB.ctrl.acceptUnencryptedRemote()).status, "locked");
				assert.equal(devB.ctrl.getStatus().encryptionMismatch, false);
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("does not start encryption when the enable call arrives on a locked device", async () => {
			const server = createFakeGitHubServer();
			const { devA, devB } = await lockedDeviceWhoseRepoTurnedPlain(server, "plain-enable");
			try {
				await assert.rejects(() => devB.ctrl.setEncryption({ enabled: true, passphrase: TYPO }), /unencrypted on GitHub/);
				assert.equal(remoteManifest(server, "plain-enable").encryption, undefined, "GitHub is still plain");
				assert.equal((await devA.ctrl.sync()).status, "up-to-date", "device A is not locked out");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("does not push anything when the branch was emptied", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const devB = makeDevice("DevB", server);
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("emptied");
				devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
				await devA.ctrl.sync();
				await devA.ctrl.setEncryption({ enabled: true, passphrase: PASS });
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/emptied");
				const repo = server.repos.get("alice/emptied")!;
				repo.refs.delete("main");
				repo.etags.delete("main");

				await assert.rejects(() => devB.ctrl.unlockEncryption(TYPO), /unencrypted on GitHub/);
				assert.equal(repo.refs.has("main"), false, "nothing was pushed");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("refuses a present empty tree without treating it as a valid switch to plaintext", async () => {
			const server = createFakeGitHubServer();
			const owner = makeDevice("Owner", server);
			const peer = makeDevice("Peer", server);
			try {
				await owner.ctrl.connectPat("tok_owner");
				await owner.ctrl.createAndLinkRepo("missing-encrypted-manifest", undefined, createEncryptionMeta(PASS));
				assert.equal((await owner.ctrl.sync()).status, "synced");
				await peer.ctrl.connectPat("tok_peer");
				await peer.ctrl.linkExistingRepo("alice/missing-encrypted-manifest");
				assert.equal(peer.ctrl.getStatus().encryptionLocked, true);

				foreignCommit(server, "alice", "missing-encrypted-manifest", {}, [SYNC_MANIFEST_PATH]);
				await assert.rejects(() => peer.ctrl.unlockEncryption(PASS), /missing sync-manifest\.json/);
				assert.equal(peer.ctrl.getStatus().encryptionLocked, true);
				assert.equal(peer.ctrl.getStatus().encryptionMismatch, false);
			} finally {
				owner.cleanup();
				peer.cleanup();
			}
		});

		it("still unlocks with the right passphrase and refuses the wrong one", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const devB = makeDevice("DevB", server);
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("still-locked");
				devA.write("chats/c1.json", JSON.stringify({ id: "c1", title: "One", messages: [] }));
				await devA.ctrl.sync();
				await devA.ctrl.setEncryption({ enabled: true, passphrase: PASS });
				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/still-locked");

				await assert.rejects(() => devB.ctrl.unlockEncryption(TYPO), /Incorrect encryption passphrase/);
				assert.equal(devB.ctrl.getStatus().encryptionLocked, true, "stays locked");
				assert.deepEqual(await devB.ctrl.unlockEncryption(PASS), { unlocked: true });
				assert.equal(devB.ctrl.getStatus().encryptionLocked, false);
				assert.equal((await devB.ctrl.sync()).status, "synced");
				assert.ok(devB.read("chats/c1.json"));
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});
	});

	describe("connect token suggestion and public repository check", () => {
		const SECRET = "C04-C06-PRIVATE-STUDY-NOTES";
		const PASS = "correct horse battery staple";
		const writeSecretChat = (write: (rel: string, content: string) => void, marker = SECRET) => {
			write("chats/chat_secret.json", JSON.stringify({
				id: "chat_secret",
				title: "Private notes",
				messages: [
					{ id: "m1", role: "user", content: marker },
					{ id: "m2", role: "assistant", content: "Noted." },
				],
			}));
		};
		const trackWrites = () => {
			const writes: string[] = [];
			const wrap = (inner: FetchLike): FetchLike => async (input, init) => {
				const method = (init?.method ?? "GET").toUpperCase();
				const pathname = new URL(String(input)).pathname;
				if (method !== "GET" && (pathname.startsWith("/repos/") || pathname === "/graphql")) writes.push(`${method} ${pathname}`);
				return inner(input, init);
			};
			return { writes, wrap };
		};
		const showsMarker = (server: ReturnType<typeof createFakeGitHubServer>, key: string, marker = SECRET) => {
			const repo = server.repos.get(key);
			return repo ? [...repo.blobs.values()].some((b) => b.includes(Buffer.from(marker))) : false;
		};
		function startUnconnectedPlugin(server: ReturnType<typeof createFakeGitHubServer>) {
			const x = startPlugin(server);
			// startPlugin seeds credentials.json; remove it so connect-pat / device-poll start fresh.
			const rootDir = path.dirname(x.dir);
			fs.rmSync(path.join(rootDir, "plugin-data", "credentials.json"), { force: true });
			return x;
		}

		it("C06: connecting a token suggests existing learnharness-data without linking or uploading until link-repo is clicked", async () => {
			const server = createFakeGitHubServer();
			const repo = server.seedRepo("alice", "learnharness-data");
			const x = startUnconnectedPlugin(server);
			writeSecretChat(x.write);

			const res = await x.call("connect-pat", { token: "github_pat_scoped" }) as {
				userLogin: string;
				discovered?: boolean;
				suggestedRepo?: string;
			};
			assert.equal(res.userLogin, "alice");
			assert.equal(res.discovered, true);
			assert.equal(res.suggestedRepo, "alice/learnharness-data");
			assert.equal(x.status().repo, null, "must not link yet");
			assert.equal((x.status() as { suggestedRepo?: string | null }).suggestedRepo, "alice/learnharness-data");
			assert.equal(repo.commits.size, 0, "must not commit before the user clicks Link");
			assert.equal(showsMarker(server, "alice/learnharness-data"), false, "no plaintext uploaded on connect");

			// User now sets an encryption passphrase and clicks Link & sync.
			await x.call("link-repo", { fullName: "alice/learnharness-data", passphrase: PASS });
			assert.equal(x.status().repo?.repo, "learnharness-data");
			assert.equal((x.status() as { suggestedRepo?: string | null }).suggestedRepo, null);
			assert.equal(x.status().encryptionEnabled, true);
			assert.equal(showsMarker(server, "alice/learnharness-data"), false, "only encrypted blobs reach GitHub");
			assert.equal(server.headFiles("alice", "learnharness-data").get("chats/chat_secret.json")?.subarray(0, 4).toString("ascii"), "LHS1");
		});

		it("C06: device-poll suggests existing learnharness-data without linking or uploading", async () => {
			const server = createFakeGitHubServer();
			const repo = server.seedRepo("alice", "learnharness-data");
			const innerFetch = server.fetchImpl;
			const oauthFetch: FetchLike = async (input, init) => {
				if (new URL(String(input)).pathname === "/login/oauth/access_token") {
					return new Response(JSON.stringify({ access_token: "gho_device_tok" }), {
						status: 200,
						headers: { "Content-Type": "application/json" },
					});
				}
				return innerFetch(input, init);
			};
			const prevFetch = globalThis.fetch;
			globalThis.fetch = oauthFetch as unknown as typeof fetch;
			try {
				const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-c06-dev-"));
				const learning = path.join(root, "data");
				const dataDirectory = path.join(root, "plugin-data");
				fs.mkdirSync(learning, { recursive: true });
				fs.mkdirSync(dataDirectory, { recursive: true });
				const handlers = new Map<string, (input?: unknown) => unknown>();
				const abort = new AbortController();
				const ctx = {
					signal: abort.signal,
					dataDirectory,
					learning: { directory: learning, listSessions: () => [] },
					events: { on: () => () => {}, emit: () => {} },
					handle: (name: string, fn: (input?: unknown) => unknown) => { handlers.set(name, fn); },
				} as unknown as PluginBackendContext;
				const stop = activate(ctx);
				try {
					fs.mkdirSync(path.join(learning, "chats"), { recursive: true });
					fs.writeFileSync(path.join(learning, "chats", "chat_secret.json"), JSON.stringify({
						id: "chat_secret", title: "Private notes",
						messages: [{ id: "m1", role: "user", content: SECRET }],
					}));
					await handlers.get("device-start")!({ clientId: "Iv1.test" });
					const polled = await handlers.get("device-poll")!() as { status: string; discovered?: boolean; suggestedRepo?: string };
					assert.equal(polled.status, "authorized");
					assert.equal(polled.discovered, true);
					assert.equal(polled.suggestedRepo, "alice/learnharness-data");
					const st = handlers.get("status")!() as PublicSyncStatus & { suggestedRepo?: string | null };
					assert.equal(st.repo, null);
					assert.equal(st.suggestedRepo, "alice/learnharness-data");
					assert.equal(repo.commits.size, 0);
				} finally {
					stop();
					abort.abort();
					fs.rmSync(root, { recursive: true, force: true });
				}
			} finally {
				globalThis.fetch = prevFetch;
			}
		});

		it("C04: refuses to link or sync a public repo until the user chooses to continue anyway, and remembers that choice for that repo", async () => {
			const server = createFakeGitHubServer();
			server.seedRepo("alice", "public-repo").private = false;
			server.seedRepo("alice", "other-public").private = false;
			const rec = trackWrites();
			const dev = makeDevice("WinPC", server, { wrapFetch: rec.wrap });
			try {
				writeSecretChat((r, c) => dev.write(r, c));
				await dev.ctrl.connectPat("tok");

				// First link attempt without allowPublic must refuse and leave nothing linked or written.
				await assert.rejects(() => dev.ctrl.linkExistingRepo("alice/public-repo"), /public/i);
				assert.equal(dev.ctrl.getStatus().repo, null);
				assert.deepEqual(rec.writes, []);
				assert.equal(showsMarker(server, "alice/public-repo"), false);

				// Explicitly continuing anyway links and remembers the choice for this repo.
				await (dev.ctrl as { linkExistingRepo: (name: string, signal?: AbortSignal, enc?: unknown, opts?: { allowPublic?: boolean }) => Promise<unknown> })
					.linkExistingRepo("alice/public-repo", undefined, undefined, { allowPublic: true });
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assert.equal(showsMarker(server, "alice/public-repo"), true);

				// Subsequent syncs (even across restart) remember the choice and do not ask again.
				dev.restartApp();
				writeSecretChat((r, c) => dev.write(r, c), "SECOND-NOTE");
				assert.equal((await dev.ctrl.sync()).status, "synced");
				assert.equal(showsMarker(server, "alice/public-repo", "SECOND-NOTE"), true);

				// A different public repo still asks.
				await assert.rejects(() => dev.ctrl.linkExistingRepo("alice/other-public"), /public/i);
				assert.equal(dev.ctrl.getStatus().repo?.repo, "public-repo");
			} finally {
				dev.cleanup();
			}
		});

		it("C04: stops and asks again when a linked private repo turns public, or when a confirmed public repo turns private then public again", async () => {
			const server = createFakeGitHubServer();
			const repo = server.seedRepo("alice", "learnharness-data"); // private initially
			const rec = trackWrites();
			const dev = makeDevice("WinPC", server, { wrapFetch: rec.wrap, noHost: { idle: () => true, activity: () => 0 } });
			try {
				writeSecretChat((r, c) => dev.write(r, c), "FIRST-PRIVATE");
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.linkExistingRepo("alice/learnharness-data");
				assert.equal((await dev.ctrl.sync()).status, "synced");

				// Owner flips repo to public without new commits (ETag unchanged!).
				repo.private = false;
				rec.writes.length = 0;
				writeSecretChat((r, c) => dev.write(r, c), "LEAKED-AFTER-PUBLIC");
				await assert.rejects(() => dev.ctrl.sync(), /public/i);
				assert.deepEqual(rec.writes, [], "must not write after repo turned public");
				assert.equal(showsMarker(server, "alice/learnharness-data", "LEAKED-AFTER-PUBLIC"), false);
				const st = dev.ctrl.getStatus() as PublicSyncStatus & { publicRepoWarning?: boolean };
				assert.equal(st.publicRepoWarning, true);
				assert.equal(st.lastError, null, "only the warning banner shows, no duplicate lastError");

				// Continuing anyway remembers the choice and syncs the pending note.
				const confirmed = await (dev.ctrl as { confirmPublicRepo: () => Promise<{ status: string }> }).confirmPublicRepo();
				assert.equal(confirmed.status, "synced");
				assert.equal((dev.ctrl.getStatus() as PublicSyncStatus & { publicRepoWarning?: boolean }).publicRepoWarning, false);
				assert.equal(showsMarker(server, "alice/learnharness-data", "LEAKED-AFTER-PUBLIC"), true);

				// Repo turns private -> sync forgets the old public allowance -> turns public again -> stops and asks again!
				repo.private = true;
				writeSecretChat((r, c) => dev.write(r, c), "WHILE-PRIVATE-AGAIN");
				assert.equal((await dev.ctrl.sync()).status, "synced");

				repo.private = false;
				rec.writes.length = 0;
				writeSecretChat((r, c) => dev.write(r, c), "PUBLIC-SECOND-TIME");
				await assert.rejects(() => dev.ctrl.sync(), /public/i);
				assert.deepEqual(rec.writes, []);
				assert.equal(showsMarker(server, "alice/learnharness-data", "PUBLIC-SECOND-TIME"), false);
				assert.equal((dev.ctrl.getStatus() as PublicSyncStatus & { publicRepoWarning?: boolean }).publicRepoWarning, true);
			} finally {
				dev.cleanup();
			}
		});

		it("C04: link-repo handler returns needsPublicConfirm without linking or writing until allowPublic is passed", async () => {
			const server = createFakeGitHubServer();
			server.seedRepo("alice", "public-handler").private = false;
			const x = startUnconnectedPlugin(server);
			writeSecretChat(x.write);
			await x.call("connect-pat", { token: "tok" });

			const first = await x.call("link-repo", { fullName: "alice/public-handler", passphrase: PASS }) as {
				needsPublicConfirm?: boolean;
				fullName?: string;
			};
			assert.equal(first.needsPublicConfirm, true);
			assert.equal(first.fullName, "alice/public-handler");
			assert.equal(x.status().repo, null);
			assert.equal(server.headFiles("alice", "public-handler").size, 0);

			const second = await x.call("link-repo", { fullName: "alice/public-handler", passphrase: PASS, allowPublic: true }) as {
				syncResult?: { status: string };
			};
			assert.equal(second.syncResult?.status, "synced");
			assert.equal(x.status().repo?.repo, "public-handler");
			assert.equal(x.status().encryptionEnabled, true);
			assert.equal(showsMarker(server, "alice/public-handler"), false, "passphrase kept across public confirm");
		});
	});

	describe("C12: large uploads survive rate limits and reuse uploaded blobs", () => {
		function withBlobBudget(server: ReturnType<typeof createFakeGitHubServer>, budgetPerMinute: number, retryAfterHeader: string | null) {
			let used = 0;
			const postedShas: string[] = [];
			const wrapFetch: FetchLike = async (url, init) => {
				const u = new URL(String(url));
				const method = (init?.method ?? "GET").toUpperCase();
				if (u.pathname.endsWith("/git/blobs") && method === "POST") {
					if (used >= budgetPerMinute) {
						return new Response(
							JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
							{
								status: 403,
								headers: {
									"Content-Type": "application/json",
									...(retryAfterHeader !== null ? { "Retry-After": retryAfterHeader } : {}),
								},
							},
						);
					}
					used++;
					const res = await server.fetchImpl(url, init);
					if (res.ok) {
						const cloned = await res.clone().json() as { sha?: string };
						if (cloned.sha) postedShas.push(cloned.sha);
					}
					return res;
				}
				return server.fetchImpl(url, init);
			};
			return {
				wrapFetch,
				postedShas,
				startNewMinute() { used = 0; },
			};
		}

		it("finishes a 150-file upload across rate-limited attempts without re-posting already uploaded blobs", async () => {
			for (const header of ["60", null] as const) {
				const server = createFakeGitHubServer();
				const budget = withBlobBudget(server, 80, header);
				const dev = makeDevice("WinPC", server, { wrapFetch: () => budget.wrapFetch });
				try {
					await dev.ctrl.connectPat("github_pat_c12");
					await dev.ctrl.createAndLinkRepo("learnharness-data");
					for (let i = 0; i < 150; i++) {
						const id = `chat_${String(i).padStart(3, "0")}`;
						dev.write(`chats/${id}.json`, JSON.stringify({ id, title: `Chat ${i}`, messages: [] }));
					}

					let finished = false;
					for (let attempt = 1; attempt <= 3 && !finished; attempt++) {
						budget.startNewMinute();
						try {
							const res = await dev.ctrl.sync();
							finished = res.status === "synced";
						} catch {
							// rate-limited on this minute's budget
						}
					}
					assert.equal(finished, true, `upload should finish within 3 attempts (Retry-After: ${String(header)})`);
					const onGitHub = [...server.headFiles("alice", "learnharness-data").keys()].filter((p) => p.startsWith("chats/")).length;
					assert.equal(onGitHub, 150);
					const counts = new Map<string, number>();
					for (const sha of budget.postedShas) counts.set(sha, (counts.get(sha) ?? 0) + 1);
					const reposted = [...counts.values()].filter((n) => n > 1).length;
					assert.equal(reposted, 0, "no file blob should be posted twice");
				} finally {
					dev.cleanup();
				}
			}
		});

		it("reuses encrypted blobs across rate-limited attempts too", async () => {
			const server = createFakeGitHubServer();
			const budget = withBlobBudget(server, 80, "60");
			const dev = makeDevice("WinPC", server, { wrapFetch: () => budget.wrapFetch });
			try {
				await dev.ctrl.connectPat("github_pat_c12_enc");
				const initialEncryption = createEncryptionMeta("strong-passphrase-c12");
				await dev.ctrl.createAndLinkRepo("learnharness-enc", undefined, initialEncryption);
				for (let i = 0; i < 120; i++) {
					const id = `chat_${String(i).padStart(3, "0")}`;
					dev.write(`chats/${id}.json`, JSON.stringify({ id, title: `Encrypted Chat ${i}`, messages: [] }));
				}

				budget.startNewMinute();
				await assert.rejects(() => dev.ctrl.sync(), /rate limit/i);
				const firstPosts = budget.postedShas.length;
				assert.equal(firstPosts, 80);

				budget.startNewMinute();
				const second = await dev.ctrl.sync();
				assert.equal(second.status, "synced");
				const onGitHub = [...server.headFiles("alice", "learnharness-enc").keys()].filter((p) => p.startsWith("chats/")).length;
				assert.equal(onGitHub, 120);
				// Only remaining 40 chats + sync-manifest.json needed on second attempt.
				assert.ok(budget.postedShas.length - firstPosts <= 41, `expected <=41 new blob posts, got ${budget.postedShas.length - firstPosts}`);
			} finally {
				dev.cleanup();
			}
		});

		it("stock plugin waits as GitHub asks (bounded) and resumes automatically after a rate-limit response", async () => {
			const server = createFakeGitHubServer();
			const budget = withBlobBudget(server, 80, "30");
			const x = startPlugin({ ...server, fetchImpl: budget.wrapFetch } as ReturnType<typeof createFakeGitHubServer>);
			for (let i = 0; i < 120; i++) {
				const id = `chat_${String(i).padStart(3, "0")}`;
				x.write(`chats/${id}.json`, JSON.stringify({ id, title: `Chat ${i}`, messages: [] }));
			}
			await assert.rejects(() => x.call("create-repo", { name: "learnharness-data" }), /rate limit/i);
			assert.equal(budget.postedShas.length, 80);

			// GitHub's 30s window clears; advancing the timer by 30s triggers the automatic retry and finishes.
			budget.startNewMinute();
			for (let left = 31_000; left > 0; left -= 1_000) {
				mock.timers.tick(1_000);
				await flush();
			}
			for (let i = 0; i < 200; i++) {
				await flush();
				if (x.status().lastError === null && server.headFiles("alice", "learnharness-data").size > 1) break;
			}
			const onGitHub = [...server.headFiles("alice", "learnharness-data").keys()].filter((p) => p.startsWith("chats/")).length;
			assert.equal(onGitHub, 120, "background retry finished the upload after waiting Retry-After");
			assert.equal(x.status().lastError, null);
		});

		it("does not auto-wait past the bounded rate-limit cap", async () => {
			const server = createFakeGitHubServer();
			const budget = withBlobBudget(server, 80, "600");
			const x = startPlugin({ ...server, fetchImpl: budget.wrapFetch } as ReturnType<typeof createFakeGitHubServer>);
			await x.call("set-settings", { autoSync: false });
			for (let i = 0; i < 90; i++) {
				const id = `chat_${String(i).padStart(3, "0")}`;
				x.write(`chats/${id}.json`, JSON.stringify({ id, title: `Chat ${i}`, messages: [] }));
			}
			await assert.rejects(() => x.call("create-repo", { name: "learnharness-data" }), /Retry in 600s/);
			budget.startNewMinute();
			for (let left = 130_000; left > 0; left -= 5_000) {
				mock.timers.tick(5_000);
				await flush();
			}
			assert.equal(budget.postedShas.length, 80, "no automatic retry scheduled past the bounded wait cap");
			assert.match(x.status().lastError ?? "", /Retry in 600s/);
		});
	});

	describe("C18: concurrent edit and review on the same Flashcards card", () => {
		it("two devices keep both the edited cue wording and the review rating", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("LaptopA", server);
			const devB = makeDevice("DesktopB", server);
			const CARDS = "core-plugin-data/flashcards/flashcards.json";
			const baseCard = () => ({
				version: 1,
				revision: 5,
				settings: { retention: 0.9, modelOverride: null },
				decks: [{ id: "d1", name: "Calculus", propositionIds: ["p1"] }],
				propositions: {
					p1: {
						id: "p1",
						origin: "manual",
						name: "Power rule",
						statement: "",
						cues: [{ id: "c1", question: "What is d/dx of x^2", answer: "2x", latestRating: null as number | null }],
						schedule: { due: 1000, stability: 0, difficulty: 0, elapsed_days: 0, scheduled_days: 0, reps: 0, lapses: 0, learning_steps: 0, state: 0, last_review: null as number | null },
						firstReviewedAt: null as number | null,
						learningCueId: null as string | null,
						version: 1,
					},
				},
				reviews: [] as Array<Record<string, unknown>>,
				batches: [],
			});
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("cards-c18");
				devA.write(CARDS, JSON.stringify(baseCard()));
				assert.equal((await devA.ctrl.sync()).status, "synced");

				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/cards-c18");
				assert.equal((await devB.ctrl.sync()).status, "synced");

				const edited = baseCard();
				edited.propositions.p1.cues[0]!.question = "What is the derivative of x squared?";
				edited.propositions.p1.cues[0]!.answer = "Two x";
				edited.propositions.p1.version++;
				edited.revision++;
				devA.write(CARDS, JSON.stringify(edited));

				const reviewed = baseCard();
				const after = { due: 90_000_000, stability: 2.3, difficulty: 5.1, elapsed_days: 0, scheduled_days: 0, reps: 1, lapses: 0, learning_steps: 1, state: 1, last_review: 80_000_000 };
				reviewed.propositions.p1.schedule = after;
				reviewed.propositions.p1.learningCueId = "c1";
				reviewed.propositions.p1.firstReviewedAt = 80_000_000;
				reviewed.propositions.p1.cues[0]!.latestRating = 3;
				(reviewed.propositions.p1.cues[0] as Record<string, unknown>).lastReviewedAt = 80_000_000;
				reviewed.propositions.p1.version++;
				reviewed.revision++;
				reviewed.reviews.push({ id: "rev-1", propositionId: "p1", cueId: "c1", rating: 3, at: 80_000_000, after });
				devB.write(CARDS, JSON.stringify(reviewed));

				assert.equal((await devB.ctrl.sync()).status, "synced");
				const second = await devA.ctrl.sync();
				assert.equal(second.status, "synced");
				assert.ok(second.resolutions.some((r) => r.action === "merged-flashcards"));
				assert.equal((await devB.ctrl.sync()).status, "synced");

				for (const dev of [devA, devB]) {
					const c1 = JSON.parse(dev.read(CARDS)!).propositions.p1.cues[0];
					assert.equal(c1.latestRating, 3);
					assert.equal(c1.question, "What is the derivative of x squared?");
					assert.equal(c1.answer, "Two x");
				}
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});
	});

	describe("C32: newer-format guard reads real data stamps without ctx.host", () => {
		const chatWithVersion = (version: number, messages: unknown[], extra: Record<string, unknown> = {}) =>
			JSON.stringify({ id: "c1", title: "Linear algebra", version, messages, ...extra });
		const m1 = { id: "m1", role: "user", content: [{ type: "text", text: "Teach me eigenvalues" }] };
		const m2 = { id: "m2", role: "assistant", content: [{ type: "text", text: "Start with Av = lambda v." }] };
		const m3 = { id: "m3", role: "user", content: [{ type: "text", text: "Why does det(A - lambda I) = 0 matter?" }] };

		function startStockDevice(server: ReturnType<typeof createFakeGitHubServer>, name: string) {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), `lh-c32-${name}-`));
			const learning = path.join(root, "data");
			const dataDirectory = path.join(root, "plugin-data");
			fs.mkdirSync(learning, { recursive: true });
			fs.mkdirSync(dataDirectory, { recursive: true });
			fs.writeFileSync(path.join(dataDirectory, "credentials.json"), JSON.stringify({ token: `tok_${name}` }));
			const handlers = new Map<string, (input?: unknown) => unknown>();
			const abort = new AbortController();
			const ctx = {
				signal: abort.signal,
				dataDirectory,
				learning: { directory: learning, listSessions: () => [] },
				events: { on: () => () => {}, emit: () => {} },
				handle: (handlerName: string, fn: (input?: unknown) => unknown) => { handlers.set(handlerName, fn); },
			} as unknown as PluginBackendContext;
			const stop = activate(ctx);
			return {
				write(rel: string, content: string) {
					const full = path.join(learning, ...rel.split("/"));
					fs.mkdirSync(path.dirname(full), { recursive: true });
					fs.writeFileSync(full, content);
				},
				read: (rel: string): string | null => {
					const full = path.join(learning, ...rel.split("/"));
					return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
				},
				async call(handlerName: string, input?: unknown) {
					const prevFetch = globalThis.fetch;
					globalThis.fetch = ((u: unknown, init?: unknown) => server.fetchImpl(u as never, init as never)) as typeof fetch;
					try {
						return await handlers.get(handlerName)!(input);
					} finally {
						globalThis.fetch = prevFetch;
					}
				},
				cleanup() {
					stop();
					abort.abort();
					fs.rmSync(root, { recursive: true, force: true });
				},
			};
		}

		it("stamps sync-manifest.json with the real chat and graph versions and refuses them on an older stock app", async () => {
			const server = createFakeGitHubServer();
			const future = startStockDevice(server, "future");
			const older = startStockDevice(server, "older");
			try {
				future.write("chats/c1.json", chatWithVersion(3, [m1, m2], { futureField: { keep: "me" } }));
				future.write("graph/format.json", JSON.stringify({ version: 2 }));
				await future.call("create-repo", { name: "learnharness-data" });

				const manifestBuf = server.headFiles("alice", "learnharness-data").get(SYNC_MANIFEST_PATH)!;
				const manifest = JSON.parse(manifestBuf.toString("utf8")) as { formats: { chat: number; graph: number; settings: number } };
				assert.ok(manifest.formats.chat >= 3, `expected formats.chat >= 3, got ${manifest.formats.chat}`);
				assert.ok(manifest.formats.graph >= 2, `expected formats.graph >= 2, got ${manifest.formats.graph}`);

				await assert.rejects(() => older.call("link-repo", { fullName: "alice/learnharness-data" }), /Update LearnHarness/);
				assert.equal(older.read("chats/c1.json"), null, "older app must not pull v3 chat");
				assert.equal(older.read("graph/format.json"), null, "older app must not pull v2 graph format");
			} finally {
				future.cleanup();
				older.cleanup();
			}
		});

		it("refuses to pull a bumped chat or push an older chat over a newer one on GitHub", async () => {
			const server = createFakeGitHubServer();
			const devA = startStockDevice(server, "A");
			const devB = startStockDevice(server, "B");
			try {
				devA.write("chats/c1.json", chatWithVersion(2, [m1, m2]));
				await devA.call("create-repo", { name: "learnharness-data" });

				await devB.call("link-repo", { fullName: "alice/learnharness-data" });
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).version, 2);

				// A upgrades and pushes version 3 chat with futureField.
				devA.write("chats/c1.json", chatWithVersion(3, [m1, m2], { futureField: { keep: "me" } }));
				await devA.call("sync");

				// B edits its v2 copy locally and tries to sync: must refuse instead of pulling v3 or overwriting v3 on GitHub.
				devB.write("chats/c1.json", chatWithVersion(2, [m1, m2, m3]));
				await assert.rejects(() => devB.call("sync"), /Update LearnHarness/);
				assert.equal(JSON.parse(devB.read("chats/c1.json")!).version, 2, "B keeps its local v2 copy");
				const onGitHub = JSON.parse(server.headFiles("alice", "learnharness-data").get("chats/c1.json")!.toString("utf8"));
				assert.equal(onGitHub.version, 3, "GitHub keeps v3");
				assert.deepEqual(onGitHub.futureField, { keep: "me" }, "v3 fields stay intact on GitHub");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});
	});
});

// ─── Scan safety: unreadable folders, linked folders and odd remote paths ───

/** Makes `fs.readdirSync` fail for one folder, the way a locked or busy folder does. */
function failReaddirFor(blockedDir: string, code: string) {
	// The plugin reads the live fs object, so patch that one and tell the ES module view about it.
	const cjsFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const original = cjsFs.readdirSync;
	const target = path.resolve(blockedDir);
	const state = { hits: 0 };
	(cjsFs as unknown as { readdirSync: unknown }).readdirSync = function patched(this: unknown, p: fs.PathLike, ...rest: unknown[]) {
		if (path.resolve(String(p)) === target) {
			state.hits++;
			const err = new Error(`${code}: injected error, scandir '${String(p)}'`) as NodeJS.ErrnoException;
			err.code = code;
			err.syscall = "scandir";
			err.path = String(p);
			throw err;
		}
		return (original as (...a: unknown[]) => unknown).call(this, p, ...rest);
	};
	syncBuiltinESMExports();
	return {
		state,
		restore() {
			(cjsFs as unknown as { readdirSync: unknown }).readdirSync = original;
			syncBuiltinESMExports();
		},
	};
}

/** Someone edits or removes files with a git client on top of the sync repository's head. */
function foreignCommit(server: ReturnType<typeof createFakeGitHubServer>, owner: string, name: string, extra: Record<string, string>, removed: readonly string[] = []): void {
	const repo = server.repos.get(`${owner}/${name}`)!;
	const branch = repo.defaultBranch;
	const head = repo.refs.get(branch)!;
	const tree = new Map(repo.trees.get(repo.commits.get(head)!.treeSha)!);
	for (const rel of removed) tree.delete(rel);
	for (const [rel, text] of Object.entries(extra)) {
		const buf = Buffer.from(text, "utf8");
		const blobSha = sha1(buf);
		repo.blobs.set(blobSha, buf);
		tree.set(rel, blobSha);
	}
	const changes = JSON.stringify({ extra, removed });
	const treeSha = sha1(`foreign-tree-${head}-${changes}`);
	repo.trees.set(treeSha, tree);
	const commitSha = sha1(`foreign-commit-${head}-${changes}`);
	repo.commits.set(commitSha, { treeSha, parents: [head], message: "edit from a git client" });
	repo.refs.set(branch, commitSha);
	repo.etags.set(branch, `"etag-${commitSha}"`);
}

describe("scan safety", () => {
	const REPO = "alice/learnharness-data";
	const chatJson = (id: string) => JSON.stringify({ id, title: `Chat ${id}`, messages: [{ id: "m1", role: "user", content: `text of ${id}` }] });
	const chatsOnGitHub = (server: ReturnType<typeof createFakeGitHubServer>) =>
		[...server.headFiles("alice", "learnharness-data").keys()].filter((p) => p.startsWith("chats/")).sort();
	/** What sync tells the user about each link it skipped. */
	const skipNote = (rel: string) => `Skipped ${rel}: sync does not follow links.`;
	/** A folder link that needs no admin rights: a junction on Windows, a plain link elsewhere. */
	const linkFolder = (linkPath: string, target: string) => fs.symlinkSync(target, linkPath, "junction");
	/** Removes the link itself, never what it points at. */
	const dropLink = (linkPath: string) => {
		try { fs.unlinkSync(linkPath); } catch { try { fs.rmdirSync(linkPath); } catch { /* no link here */ } }
	};
	const listFiles = (dir: string): string[] =>
		fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(path.join(dir, e.name)).map((n) => `${e.name}/${n}`) : [e.name])).sort();

	/** Two devices that both hold chats/c1.json and chats/c2.json, in step with GitHub. */
	async function twoSyncedDevices() {
		const server = createFakeGitHubServer();
		const dev1 = makeDevice("WinPC", server);
		const dev2 = makeDevice("MacBook", server);
		await dev1.ctrl.connectPat("github_pat_dev1");
		await dev1.ctrl.createAndLinkRepo("learnharness-data");
		dev1.write("chats/c1.json", chatJson("c1"));
		dev1.write("chats/c2.json", chatJson("c2"));
		assert.equal((await dev1.ctrl.sync()).status, "synced");
		await dev2.ctrl.connectPat("github_pat_dev2");
		await dev2.ctrl.linkExistingRepo(REPO);
		assert.equal((await dev2.ctrl.sync()).status, "synced");
		assert.ok(dev2.read("chats/c1.json"), "setup: the other device pulled c1");
		assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"], "setup: GitHub holds both chats");
		return { server, dev1, dev2 };
	}

	describe("C16: a folder that cannot be read is not an empty folder", () => {
		it("control: deleting one chat on this device still deletes it on GitHub", async () => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			try {
				dev1.remove("chats/c1.json");
				assert.equal((await dev1.ctrl.sync()).status, "synced");
				assert.deepEqual(chatsOnGitHub(server), ["chats/c2.json"]);
			} finally {
				dev1.cleanup();
				dev2.cleanup();
			}
		});

		it("control: a learning folder that does not exist yet counts as empty", async () => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			const fresh = makeDevice("Tablet", server);
			try {
				fs.rmSync(fresh.learningDir, { recursive: true, force: true });
				await fresh.ctrl.connectPat("github_pat_fresh");
				await fresh.ctrl.linkExistingRepo(REPO);
				assert.equal((await fresh.ctrl.sync()).status, "synced");
				assert.ok(fresh.read("chats/c1.json"), "the pull created the folder");
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"]);
			} finally {
				fresh.cleanup();
				dev1.cleanup();
				dev2.cleanup();
			}
		});

		for (const code of ["EACCES", "EPERM", "EBUSY", "EMFILE"]) {
			it(`stops the sync and keeps every chat on GitHub when chats/ fails with ${code}`, async () => {
				const { server, dev1, dev2 } = await twoSyncedDevices();
				try {
					const fault = failReaddirFor(path.join(dev1.learningDir, "chats"), code);
					try {
						await assert.rejects(() => dev1.ctrl.sync(), new RegExp(`Could not read chats \\(${code}\\)\\. Sync stopped\\.`));
					} finally {
						fault.restore();
					}
					assert.ok(fault.state.hits > 0, "harness: the error reached the folder scan");
					assert.match(dev1.ctrl.getStatus().lastError ?? "", /Could not read chats/);
					assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"], "GitHub kept every chat");
					assert.ok(dev1.read("chats/c1.json") && dev1.read("chats/c2.json"), "the chats are still on this device");

					// Once the folder opens again, sync carries on and nothing was lost on the way.
					assert.equal((await dev1.ctrl.sync()).status, "up-to-date");
					await dev2.ctrl.sync();
					assert.ok(dev2.read("chats/c1.json") && dev2.read("chats/c2.json"), "the other device kept its chats");
					assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"]);
				} finally {
					dev1.cleanup();
					dev2.cleanup();
				}
			});
		}

		it("stops the sync when the learning folder itself cannot be read", async () => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			try {
				const fault = failReaddirFor(dev1.learningDir, "EACCES");
				try {
					await assert.rejects(() => dev1.ctrl.sync(), /Could not read the learning folder \(EACCES\)\. Sync stopped\./);
				} finally {
					fault.restore();
				}
				assert.ok(fault.state.hits > 0, "harness: the error reached the folder scan");
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"]);
			} finally {
				dev1.cleanup();
				dev2.cleanup();
			}
		});
	});

	describe("C40: a linked folder is skipped, never read as deleted", () => {
		it("keeps every chat on GitHub when chats/ is moved elsewhere and linked back, then syncs normally once the link is gone", async () => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "lh-linked-chats-"));
			const link = path.join(dev1.learningDir, "chats");
			try {
				fs.renameSync(link, path.join(elsewhere, "chats"));
				linkFolder(link, path.join(elsewhere, "chats"));
				assert.ok(fs.lstatSync(link).isSymbolicLink(), "harness: chats is a link");
				assert.ok(dev1.read("chats/c1.json"), "harness: the chat still reads through the link");

				// The other device adds a chat while this device's chats folder is linked.
				dev2.write("chats/c3.json", chatJson("c3"));
				assert.equal((await dev2.ctrl.sync()).status, "synced");

				const res = await dev1.ctrl.sync();
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json", "chats/c3.json"], "no chat was deleted from GitHub");
				assert.deepEqual(fs.readdirSync(path.join(elsewhere, "chats")).sort(), ["c1.json", "c2.json"], "nothing was written through the link");
				assert.ok(res.warnings.includes(skipNote("chats")), `no note names chats (warnings=${JSON.stringify(res.warnings)})`);
				await dev2.ctrl.sync();
				assert.ok(dev2.read("chats/c1.json") && dev2.read("chats/c2.json"), "the other device kept its chats");
				assert.ok(dev1.ctrl.getStatus().lastWarnings.includes(skipNote("chats")), "the note stays on the sync notes");

				// Put the folder back: the skipped chat arrives and the note is gone.
				dropLink(link);
				fs.renameSync(path.join(elsewhere, "chats"), link);
				const after = await dev1.ctrl.sync();
				assert.equal(after.warnings.some((w) => w.includes("links")), false, "no note once the link is gone");
				assert.ok(dev1.read("chats/c3.json"), "the chat added meanwhile was pulled");
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json", "chats/c3.json"]);
			} finally {
				dropLink(link);
				dev1.cleanup();
				dev2.cleanup();
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		});

		it("keeps a chat on GitHub when its file is replaced by a link", async (t) => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "lh-linked-file-"));
			const file = path.join(dev1.learningDir, "chats", "c1.json");
			try {
				fs.renameSync(file, path.join(elsewhere, "c1.json"));
				try { fs.symlinkSync(path.join(elsewhere, "c1.json"), file, "file"); }
				catch { t.skip("this system does not allow file links"); return; }

				const res = await dev1.ctrl.sync();
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"], "the chat was not deleted from GitHub");
				assert.ok(res.warnings.includes(skipNote("chats/c1.json")), `no note names the file (warnings=${JSON.stringify(res.warnings)})`);
				await dev2.ctrl.sync();
				assert.ok(dev2.read("chats/c1.json"), "the other device kept its copy");
			} finally {
				dev1.cleanup();
				dev2.cleanup();
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		});

		it("ignores links that can never hold a synced file: no note, and encryption still turns on", async () => {
			const { dev1, dev2 } = await twoSyncedDevices();
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "lh-linked-idle-"));
			const links = ["chats/extras", "graph/cache", "core-plugin-data/drawing-pad/cache", "notes"].map((where) => path.join(dev1.learningDir, ...where.split("/")));
			try {
				dev1.write("graph/nodes.jsonl", '{"id":"n1"}\n');
				dev1.write("core-plugin-data/drawing-pad/settings.json", "{}");
				for (const link of links) linkFolder(link, elsewhere);
				const res = await dev1.ctrl.sync();
				assert.deepEqual(res.warnings.filter((w) => w.includes("links")), [], "no note for links that hold nothing synced");
				await dev1.ctrl.setEncryption({ enabled: true, passphrase: "correct horse battery" });
				assert.equal(dev1.ctrl.getStatus().encryptionEnabled, true);
			} finally {
				for (const link of links) dropLink(link);
				dev1.cleanup();
				dev2.cleanup();
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		});

		it("skips a linked prompts subfolder and keeps its prompts on GitHub", async () => {
			const server = createFakeGitHubServer();
			const dev = makeDevice("WinPC", server);
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "lh-linked-prompts-"));
			const link = path.join(dev.learningDir, "prompts", "teacher");
			try {
				await dev.ctrl.connectPat("github_pat_dev");
				await dev.ctrl.createAndLinkRepo("learnharness-data");
				dev.write("prompts/teacher/01.md", "# Teacher\n");
				dev.write("prompts/keep.md", "Keep\n");
				assert.equal((await dev.ctrl.sync()).status, "synced");

				fs.renameSync(link, path.join(elsewhere, "teacher"));
				linkFolder(link, path.join(elsewhere, "teacher"));
				const res = await dev.ctrl.sync();
				const head = server.headFiles("alice", "learnharness-data");
				assert.ok(head.has("prompts/teacher/01.md") && head.has("prompts/keep.md"), "no prompt was deleted from GitHub");
				assert.ok(res.warnings.includes(skipNote("prompts/teacher")), `no note names the folder (warnings=${JSON.stringify(res.warnings)})`);
			} finally {
				dropLink(link);
				dev.cleanup();
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		});

		it("refuses to start encryption while a synced folder is linked, so the new history keeps every file", async () => {
			const { server, dev1, dev2 } = await twoSyncedDevices();
			const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "lh-linked-enc-"));
			const link = path.join(dev1.learningDir, "chats");
			try {
				fs.renameSync(link, path.join(elsewhere, "chats"));
				linkFolder(link, path.join(elsewhere, "chats"));
				await assert.rejects(
					() => dev1.ctrl.setEncryption({ enabled: true, passphrase: "correct horse battery" }),
					/^Error: Encryption was not changed: sync does not follow links \(chats\)\. Remove them, then retry\.$/,
				);
				assert.deepEqual(chatsOnGitHub(server), ["chats/c1.json", "chats/c2.json"], "GitHub still holds every chat");
				assert.equal(dev1.ctrl.getStatus().encryptionEnabled, false);
			} finally {
				dropLink(link);
				dev1.cleanup();
				dev2.cleanup();
				fs.rmSync(elsewhere, { recursive: true, force: true });
			}
		});
	});

	describe("C41: pulled writes never follow a link out of the learning folder", () => {
		const MODES = [
			{ label: "with host hold", noHost: false },
			{ label: "stock app without host hold", noHost: true },
		];
		for (const mode of MODES) {
			it(`creates nothing behind a linked prompts folder and keeps the prompt on GitHub (${mode.label})`, async () => {
				const server = createFakeGitHubServer();
				const author = makeDevice("Author", server);
				const victim = makeDevice("Victim", server, mode.noHost ? { noHost: { idle: () => true, activity: () => 0 } } : {});
				// Stands in for something the user keeps elsewhere, such as Documents or a notes vault.
				const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lh-outside-"));
				const link = path.join(victim.learningDir, "prompts");
				try {
					await author.ctrl.connectPat("github_pat_author");
					await author.ctrl.createAndLinkRepo("learnharness-data");
					author.write("prompts/teacher/01.md", "# Teacher\nBe kind.\n");
					assert.equal((await author.ctrl.sync()).status, "synced");

					fs.writeFileSync(path.join(outside, "unrelated.txt"), "my own file", "utf8");
					linkFolder(link, outside);
					assert.ok(fs.lstatSync(link).isSymbolicLink(), "harness: prompts is a link");

					await victim.ctrl.connectPat("github_pat_victim");
					await victim.ctrl.linkExistingRepo(REPO);
					const first = await victim.ctrl.sync();
					const second = await victim.ctrl.sync();

					assert.deepEqual(listFiles(outside), ["unrelated.txt"], "nothing was written through the link");
					assert.ok(first.warnings.includes(skipNote("prompts")), `no note names prompts (warnings=${JSON.stringify(first.warnings)})`);
					assert.ok(second.warnings.includes(skipNote("prompts")));
					assert.ok(server.headFiles("alice", "learnharness-data").has("prompts/teacher/01.md"), "the prompt was not deleted from GitHub");
					await author.ctrl.sync();
					assert.ok(author.read("prompts/teacher/01.md"), "the other device kept its prompt");
				} finally {
					dropLink(link);
					victim.cleanup();
					author.cleanup();
					fs.rmSync(outside, { recursive: true, force: true });
				}
			});
		}

		it("writes and deletes nothing behind a folder that became a link while the push was running", async () => {
			const server = createFakeGitHubServer();
			const dev1 = makeDevice("WinPC", server);
			const dev2 = makeDevice("MacBook", server);
			const outside = fs.mkdtempSync(path.join(os.tmpdir(), "lh-outside-"));
			const prompts = path.join(dev1.learningDir, "prompts");
			try {
				await dev1.ctrl.connectPat("github_pat_dev1");
				await dev1.ctrl.createAndLinkRepo("learnharness-data");
				dev1.write("prompts/mine.md", "Mine\n");
				dev1.write("chats/c1.json", chatJson("c1"));
				assert.equal((await dev1.ctrl.sync()).status, "synced");
				await dev2.ctrl.connectPat("github_pat_dev2");
				await dev2.ctrl.linkExistingRepo(REPO);
				await dev2.ctrl.sync();
				dev2.write("prompts/new.md", "New from the other device\n");
				dev2.remove("prompts/mine.md");
				assert.equal((await dev2.ctrl.sync()).status, "synced");

				// This device pushes an edit, and while the push runs its prompts folder is swapped for a link.
				// The folder behind the link holds the same prompts/mine.md that the other device just deleted.
				fs.writeFileSync(path.join(outside, "mine.md"), "Mine\n", "utf8");
				dev1.write("chats/c1.json", JSON.stringify({ id: "c1", title: "Edited", messages: [] }));
				let swapped = false;
				const swap = () => {
					if (swapped) return;
					swapped = true;
					fs.rmSync(prompts, { recursive: true, force: true });
					linkFolder(prompts, outside);
				};
				server.beforeNextRefSwap(swap);
				server.beforeNextRefPatch(swap);
				await dev1.ctrl.sync();
				assert.ok(swapped, "harness: the folder was swapped during the push");
				assert.deepEqual(listFiles(outside), ["mine.md"], "nothing was written or deleted through the link");
				assert.equal(fs.readFileSync(path.join(outside, "mine.md"), "utf8"), "Mine\n");

				const next = await dev1.ctrl.sync();
				assert.ok(next.warnings.includes(skipNote("prompts")), `no note names prompts (warnings=${JSON.stringify(next.warnings)})`);
				assert.deepEqual(listFiles(outside), ["mine.md"]);
				const head = server.headFiles("alice", "learnharness-data");
				assert.ok(head.has("prompts/new.md"), "GitHub holds the new prompt");
				assert.equal(head.has("prompts/mine.md"), false, "the other device's delete stands on GitHub");
			} finally {
				dropLink(prompts);
				dev1.cleanup();
				dev2.cleanup();
				fs.rmSync(outside, { recursive: true, force: true });
			}
		});
	});

	describe("C38: remote paths must be spelled the way sync writes them", () => {
		/** A device that is linked to a fresh sync repository and has synced prompts/a.md once. */
		async function linkedDevice(name: string, server: ReturnType<typeof createFakeGitHubServer>, written: string[][]) {
			const dev = makeDevice(name, server, { onLocalFilesWritten: (paths) => written.push([...paths]) });
			await dev.ctrl.connectPat("github_pat_test");
			await dev.ctrl.createAndLinkRepo("learnharness-data");
			dev.write("prompts/a.md", "LOCAL A");
			assert.equal((await dev.ctrl.sync()).status, "synced");
			return dev;
		}
		/** Every file name anywhere under the folder, so a literal backslash name would show up. */
		const allNames = (dir: string): string[] =>
			fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name, ...allNames(path.join(dir, e.name))] : [e.name]));
		const syncError = async (dev: { ctrl: { sync: () => Promise<unknown> } }): Promise<string | null> => {
			try { await dev.ctrl.sync(); return null; } catch (error) { return error instanceof Error ? error.message : String(error); }
		};

		it("ignores a remote path with a backslash instead of writing it into the learning folder", async () => {
			const server = createFakeGitHubServer();
			const written: string[][] = [];
			const dev = await linkedDevice("Dev", server, written);
			try {
				foreignCommit(server, "alice", "learnharness-data", { "prompts\\evil.md": "ATTACKER TEXT" });
				assert.equal(await syncError(dev), null, "an odd remote path must not break sync");
				assert.deepEqual([...written.flat(), ...dev.notifiedPaths.flat()].filter((p) => p.includes("\\")), [], "no backslash path was written");
				// On macOS and Linux the raw path would become one file name. It cannot exist on Windows.
				assert.deepEqual(allNames(dev.learningDir).filter((n) => n.includes("\\")), []);
				assert.equal(dev.read("prompts/evil.md"), null, "and no file was made under the normal spelling either");
			} finally {
				dev.cleanup();
			}
		});

		for (const [canonical, badContent, why] of [
			["core-plugin-data/flashcards/flashcards.json", "123", "the Flashcards file must hold a JSON object"],
			["chats/c9.json", "[]", "a chat file must hold a JSON object"],
		] as const) {
			it(`the backslash spelling of ${canonical} skips no check that the real path gets (${why})`, async () => {
				// Control: the real path with this content is refused, so the check exists.
				const controlServer = createFakeGitHubServer();
				const controlDev = await linkedDevice("Control", controlServer, []);
				try {
					foreignCommit(controlServer, "alice", "learnharness-data", { [canonical]: badContent });
					assert.match((await syncError(controlDev)) ?? "", /must contain a JSON object/, "control: the real path is refused");
					assert.equal(controlDev.read(canonical), null);
				} finally {
					controlDev.cleanup();
				}

				const server = createFakeGitHubServer();
				const written: string[][] = [];
				const dev = await linkedDevice("Dev", server, written);
				try {
					foreignCommit(server, "alice", "learnharness-data", { [canonical.replace(/\//g, "\\")]: badContent });
					assert.equal(await syncError(dev), null, "the odd path is ignored, not an error");
					assert.equal(dev.read(canonical), null, `the backslash spelling wrote ${JSON.stringify(badContent)} into ${canonical}`);
					assert.deepEqual(written.flat().filter((p) => p.includes("\\")), []);
				} finally {
					dev.cleanup();
				}
			});
		}

		it("leaves the real file alone when a backslash spelling of it appears, and later syncs keep working", async () => {
			const server = createFakeGitHubServer();
			const written: string[][] = [];
			const dev = await linkedDevice("Dev", server, written);
			try {
				const chat = chatJson("c1");
				dev.write("chats/c1.json", chat);
				assert.equal((await dev.ctrl.sync()).status, "synced");
				foreignCommit(server, "alice", "learnharness-data", {
					"prompts\\a.md": "ATTACKER TEXT",
					"chats\\c1.json": JSON.stringify({ id: "c1", title: "OTHER", messages: [] }),
				});
				assert.equal(await syncError(dev), null, "first sync after the odd paths");
				assert.equal(await syncError(dev), null, "second sync after the odd paths");
				assert.equal(dev.read("prompts/a.md"), "LOCAL A");
				assert.equal(dev.read("chats/c1.json"), chat);
				dev.write("prompts/a.md", "LOCAL A, EDITED");
				assert.equal((await dev.ctrl.sync()).status, "synced", "a normal edit still pushes");
				assert.equal(server.headFiles("alice", "learnharness-data").get("prompts/a.md")?.toString("utf8"), "LOCAL A, EDITED");
			} finally {
				dev.cleanup();
			}
		});
	});
});

// ─── One lesson answered on two computers: write order, extraction coverage and waiting jobs ───

/** Chat messages in the shape the app saves: learner text, teacher text, tool calls and their results. */
const splitUser = (id: string, text: string) => ({ id, role: "user", content: [{ type: "text", text }] });
const splitTeacher = (id: string, text: string) => ({ id, role: "assistant", content: [{ type: "text", text }] });
const splitQuestion = (id: string, callId: string, text: string) => ({
	id, role: "assistant", content: [{ type: "toolCall", id: callId, name: "send_to_user", arguments: { question: text } }],
});
const splitAnswer = (id: string, callId: string, text: string) => ({
	id, role: "toolResult", toolCallId: callId, toolName: "send_to_user", isError: false, content: [{ type: "text", text }],
});
const splitResearch = (id: string, callId: string) => ({
	id, role: "assistant", content: [{ type: "toolCall", id: callId, name: "research", arguments: { topic: "eigenvalues" } }],
});
const splitChat = (messages: unknown[], chatId = "c1") => JSON.stringify({ id: chatId, title: "Linear Algebra", messages }, null, "\t");

/** Makes `fs.renameSync` refuse some targets, the way a virus scanner or indexer holding a new file does, and lists every rename that landed. */
function watchRenames(shouldRefuse: (dest: string) => boolean = () => false) {
	// The plugin reads the live fs object, so patch that one and tell the ES module view about it.
	const cjsFs = createRequire(import.meta.url)("node:fs") as typeof fs;
	const original = cjsFs.renameSync;
	const landed: string[] = [];
	const refused: string[] = [];
	(cjsFs as unknown as { renameSync: unknown }).renameSync = function patched(this: unknown, src: fs.PathLike, dest: fs.PathLike) {
		if (shouldRefuse(String(dest))) {
			refused.push(path.basename(String(dest)));
			throw Object.assign(new Error(`EPERM: operation not permitted, rename '${String(src)}' -> '${String(dest)}'`), { code: "EPERM" });
		}
		landed.push(path.basename(String(dest)));
		return original.call(this, src, dest);
	};
	syncBuiltinESMExports();
	return {
		landed,
		refused,
		restore() {
			(cjsFs as unknown as { renameSync: unknown }).renameSync = original;
			syncBuiltinESMExports();
		},
	};
}

/** Message ids found in every chats/*.json of one device, with the files that hold each. */
function splitIdsOnDisk(learningDir: string): Map<string, string[]> {
	const found = new Map<string, string[]>();
	const dir = path.join(learningDir, "chats");
	for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
		if (!name.endsWith(".json")) continue;
		const record = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")) as { messages?: Array<{ id?: string }> };
		for (const m of record.messages ?? []) if (typeof m.id === "string") found.set(m.id, [...(found.get(m.id) ?? []), name]);
	}
	return found;
}

/** The copy of a split chat on one device, as the file it sits in. */
function splitCopyOf(dev: { learningDir: string }): { id: string; title: string; messages: Array<{ id: string; role: string; content: unknown }> } {
	const names = fs.readdirSync(path.join(dev.learningDir, "chats")).filter((n) => n.startsWith("chat_fork_"));
	assert.equal(names.length, 1, `one copy of the split chat, found ${names.join(", ") || "none"}`);
	return JSON.parse(fs.readFileSync(path.join(dev.learningDir, "chats", names[0]!), "utf8")) as { id: string; title: string; messages: Array<{ id: string; role: string; content: unknown }> };
}

describe("one lesson answered on two computers", () => {
	const REPO = "alice/split-lesson";
	const SPLIT_PASSPHRASE = "my-strong-passphrase";

	/** Device A and B share a lesson that ends in an open question. A answers it and pushes; B answers differently and has not synced. */
	async function twoAnswers(
		deviceOptions: (name: string) => Parameters<typeof makeDevice>[2] = () => ({}),
		opts: { shared?: unknown[]; bAnswer?: unknown[]; /** Other files both devices hold before the answers. */ files?: Record<string, string> } = {},
	) {
		const server = createFakeGitHubServer();
		const devA = makeDevice("DeviceA", server, deviceOptions("DeviceA"));
		const devB = makeDevice("DeviceB", server, deviceOptions("DeviceB"));
		// The open question is always the call "q1".
		const shared = opts.shared ?? [splitUser("m1", "Teach me eigenvalues"), splitQuestion("m2", "q1", "Ready for an example?")];
		await devA.ctrl.connectPat("tok_a");
		await devA.ctrl.createAndLinkRepo("split-lesson");
		devA.write("chats/c1.json", splitChat(shared));
		for (const [rel, text] of Object.entries(opts.files ?? {})) devA.write(rel, text);
		assert.equal((await devA.ctrl.sync()).status, "synced");
		await devB.ctrl.connectPat("tok_b");
		await devB.ctrl.linkExistingRepo(REPO);
		assert.equal((await devB.ctrl.sync()).status, "synced");
		assert.ok(devB.read("chats/c1.json"), "device B received the lesson");

		devA.write("chats/c1.json", splitChat([...shared, splitAnswer("m3_a", "q1", "Yes, from device A")]));
		assert.equal((await devA.ctrl.sync()).status, "synced", "GitHub now holds device A's answer");
		devB.write("chats/c1.json", splitChat([...shared, ...(opts.bAnswer ?? [splitAnswer("m3_b", "q1", "No, from device B")])]));
		return { server, devA, devB };
	}

	describe("write order", () => {
		it("lands the copy of device B's reply before it replaces the chat", async () => {
			const { devA, devB } = await twoAnswers();
			const spy = watchRenames();
			try {
				const result = await devB.ctrl.sync();
				assert.equal(result.status, "synced");
				const order = spy.landed.filter((n) => n === "c1.json" || n.startsWith("chat_fork_"));
				assert.equal(order.length, 2, `both chat files landed: ${spy.landed.join(", ")}`);
				assert.match(order[0]!, /^chat_fork_/, `the copy must land before c1.json, got ${order.join(", ")}`);
				assert.equal(order[1], "c1.json");
			} finally {
				spy.restore();
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("keeps device B's reply when the copy cannot be written during the pull before turning encryption on", async () => {
			const { devA, devB } = await twoAnswers();
			const chatsDir = path.join(devB.learningDir, "chats");
			// Only the copy is refused, as when a scanner holds a new file longer than the retries wait.
			const lock = watchRenames((dest) => path.dirname(dest) === chatsDir && path.basename(dest).startsWith("chat_fork_"));
			try {
				await assert.rejects(() => devB.ctrl.setEncryption({ enabled: true, passphrase: SPLIT_PASSPHRASE }), /EPERM/);
				assert.ok(lock.refused.length > 0, "the copy write was reached and refused (harness check)");
				lock.restore();
				const where = Object.fromEntries(splitIdsOnDisk(devB.learningDir));
				assert.ok(splitIdsOnDisk(devB.learningDir).has("m3_b"), `device B's reply must still be in some chat file, found ${JSON.stringify(where)}`);

				// Once the lock is gone, the next sync keeps the reply in a copy and brings in device A's answer.
				await devB.ctrl.sync();
				const ids = splitIdsOnDisk(devB.learningDir);
				assert.equal(ids.get("m3_b")?.length, 1, "the reply is in exactly one file");
				assert.ok(ids.has("m3_a"), "device A's answer arrived");
				assert.equal(splitCopyOf(devB).messages.some((m) => m.id === "m3_b"), true, "the reply sits in the copy");
			} finally {
				lock.restore();
				devA.cleanup();
				devB.cleanup();
			}
		});
	});

	describe("extraction coverage", () => {
		// What the app does when the learner sends the next message (core/coverage.ts, turn-service.ts): rows are looked up
		// by chat id, and the fingerprint of a message does not include the chat id.
		const LESSON = `Lesson part one. ${"Eigenvalues describe how a linear map stretches space. ".repeat(350)}`;
		const LESSON_TOKENS = Math.ceil(LESSON.length / 4);
		const CHUNK_TOKENS = 4096;
		const textOf = (m: { content: unknown }) => (Array.isArray(m.content) ? ((m.content[0] as { type?: string; text?: string } | undefined)?.type === "text" ? (m.content[0] as { text: string }).text : null) : null);
		const fingerprint = (m: { id: string; role: string; content: unknown }) =>
			createHash("sha256").update(JSON.stringify([m.role, [`TEACHER [${m.id}] ${textOf(m)!.trim()}`]])).digest("hex");
		const rowFor = (chatId: string, m: { id: string; role: string; content: unknown }) =>
			JSON.stringify({ chatId, fp: fingerprint(m), tokens: LESSON_TOKENS, foldedAt: "2026-11-25T12:00:00.000Z" });
		/** Teacher text that the ledger holds no row for under this chat id, in tokens. */
		const uncoveredTokens = (ledger: string | null, chatId: string, messages: Array<{ id: string; role: string; content: unknown }>) => {
			const covered = new Set((ledger ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { chatId: string; fp: string }).filter((r) => r.chatId === chatId).map((r) => r.fp));
			return messages
				.filter((m) => m.role === "assistant" && textOf(m) !== null && !covered.has(fingerprint(m)))
				.reduce((sum, m) => sum + Math.ceil(textOf(m)!.length / 4), 0);
		};

		it("does not start extracting the whole lesson again in the copy, on either computer", async () => {
			const lesson = splitTeacher("m2", LESSON);
			// The lesson was extracted before the answers: its row is keyed by the chat id and both computers hold it.
			const { devA, devB } = await twoAnswers(() => ({}), {
				shared: [splitUser("m1", "Teach me eigenvalues"), lesson, splitQuestion("m2q", "q1", "Ready for an example?")],
				files: { "graph/coverage.jsonl": `${rowFor("c1", lesson)}\n` },
			});
			try {
				assert.equal((await devB.ctrl.sync()).status, "synced");
				await devA.ctrl.sync();

				for (const dev of [devB, devA]) {
					const copy = splitCopyOf(dev);
					assert.match(copy.title, /^Copy \(DeviceB\)/);
					const text = dev.read("graph/coverage.jsonl");
					assert.equal(uncoveredTokens(text, "c1", copy.messages), 0, "control: the lesson counts as extracted under the old chat id");
					const open = uncoveredTokens(text, copy.id, copy.messages);
					assert.ok(open < CHUNK_TOKENS, `the next message in ${copy.id} would extract ${open} tokens of the shared lesson again (a run starts at ${CHUNK_TOKENS})`);
				}
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});
	});

	describe("a finished job still waiting to deliver its result", () => {
		const RESEARCH = "t_research";
		const jobText = (delivery: "pending" | "delivered", chatId = "c1") => JSON.stringify({
			id: "j_local", kind: "research", chatId, toolCallId: RESEARCH, status: "done", activity: "",
			createdAt: "2026-11-25T15:00:00Z", updatedAt: "2026-11-25T15:05:00Z",
			result: { summary: "Eigenvalue notes" },
			delivery: { kind: "result", status: delivery },
		}, null, "\t");
		/** Device B's own reply starts the research job and asks the next question, so the finished result has to wait. */
		const bStartsResearch = [splitAnswer("m3_b", "q1", "No, from device B"), splitResearch("m4_b", RESEARCH), splitQuestion("m5_b", "q2", "Which example next?")];
		const jobOf = (dev: { read: (rel: string) => string | null }) => JSON.parse(dev.read("jobs/j_local.json")!) as { chatId: string; delivery: { status: string }; result: unknown };

		/** Stock LearnHarness has no write hold and no host hooks: the app is idle until the test says it moved. */
		function stockApp() {
			const app = { busy: false, events: 0 };
			return { app, options: () => ({ noHost: { idle: () => !app.busy, activity: () => app.events } }) };
		}

		for (const mode of ["stock", "host"] as const) {
			it(`points the job at the copy that holds its tool call (${mode} app)`, async () => {
				const stock = stockApp();
				const written: string[][] = [];
				const { server, devA, devB } = await twoAnswers(
					(name) => ({ ...(mode === "stock" ? stock.options() : {}), ...(name === "DeviceB" ? { onLocalFilesWritten: (p: readonly string[]) => { written.push([...p]); } } : {}) }),
					{ bAnswer: bStartsResearch },
				);
				try {
					devB.write("jobs/j_local.json", jobText("pending"));
					const result = await devB.ctrl.sync();
					assert.equal(result.status, "synced", result.message);
					const copy = splitCopyOf(devB);
					assert.equal(fs.readFileSync(path.join(devB.learningDir, "chats", "c1.json"), "utf8").includes(RESEARCH), false, "c1 now holds device A's timeline");
					assert.equal(fs.readFileSync(path.join(devB.learningDir, "chats", `${copy.id}.json`), "utf8").includes(RESEARCH), true, "the copy holds the tool call");

					const job = jobOf(devB);
					assert.equal(job.chatId, copy.id, "the result will be delivered into the chat that started the job");
					assert.equal(job.delivery.status, "pending", "still waiting to deliver");
					assert.deepEqual(job.result, { summary: "Eigenvalue notes" }, "the result is untouched");
					assert.equal(server.headFiles("alice", "split-lesson").has("jobs/j_local.json"), false, "a waiting result never goes to GitHub");
					assert.ok(written.flat().includes("jobs/j_local.json"), "sync reports the job file it wrote, so the file watch does not start another sync");
					if (mode === "host") assert.ok(devB.notifiedPaths.flat().includes("jobs/j_local.json"), "the app is told the job file changed");

					const again = await devB.ctrl.sync();
					assert.equal(again.status, "up-to-date", "nothing is left to do");
					assert.equal(jobOf(devB).chatId, copy.id);
				} finally {
					devA.cleanup();
					devB.cleanup();
				}
			});
		}

		it("points the job at the copy at the next sync when the first one could not write here", async () => {
			const stock = stockApp();
			const { server, devA, devB } = await twoAnswers(() => stock.options(), { bAnswer: bStartsResearch });
			try {
				devB.write("jobs/j_local.json", jobText("pending"));
				// A lesson starts on device B right after the push, so this sync keeps its writes for later.
				server.beforeNextRefPatch(() => { stock.app.events++; });
				const first = await devB.ctrl.sync();
				assert.equal(first.status, "synced");
				assert.equal(first.deferred, true, "the local writes wait for the next sync");
				assert.equal(jobOf(devB).chatId, "c1", "nothing was written yet");

				const second = await devB.ctrl.sync();
				assert.equal(second.status, "synced");
				assert.equal(jobOf(devB).chatId, splitCopyOf(devB).id, "the later sync points the job at the copy");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("never overwrites the job file when the app saves it while sync is running", async () => {
			const stock = stockApp();
			const { server, devA, devB } = await twoAnswers(() => stock.options(), { bAnswer: bStartsResearch });
			try {
				devB.write("jobs/j_local.json", jobText("pending"));
				// The app delivers the result right after the push, so its newer save must stay as it is.
				server.beforeNextRefPatch(() => { devB.write("jobs/j_local.json", jobText("delivered")); });
				const result = await devB.ctrl.sync();
				assert.equal(result.status, "synced");
				assert.equal(jobOf(devB).delivery.status, "delivered", "the app's save is kept");
				assert.equal(jobOf(devB).chatId, "c1", "and not replaced by the copy sync planned from its earlier read");
				assert.ok(splitCopyOf(devB).messages.some((m) => m.id === "m4_b"), "the other files of this sync still landed");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("leaves the job on its chat when both timelines hold the tool call", async () => {
			const shared = [splitUser("m1", "Teach me eigenvalues"), splitResearch("m2", RESEARCH), splitQuestion("m3", "q1", "Ready for an example?")];
			const { devA, devB } = await twoAnswers(() => ({}), { shared, bAnswer: [splitAnswer("m4_b", "q1", "No, from device B")] });
			try {
				devB.write("jobs/j_local.json", jobText("pending"));
				const result = await devB.ctrl.sync();
				assert.equal(result.status, "synced");
				assert.ok(result.resolutions.some((r) => r.action === "forked-chat"), "the chat did split");
				assert.equal(jobOf(devB).chatId, "c1");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("control: a job whose result already reached its chat follows the copy too", async () => {
			const { devA, devB } = await twoAnswers(() => ({}), { bAnswer: bStartsResearch });
			try {
				devB.write("jobs/j_local.json", jobText("delivered"));
				const result = await devB.ctrl.sync();
				assert.equal(result.status, "synced");
				assert.equal(jobOf(devB).chatId, splitCopyOf(devB).id);
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});
	});

	describe("split-chat notes, mid-sync file changes, and oversized remote files", () => {
		it("keeps split-chat notes across later syncs until the user dismisses them", async () => {
			const server = createFakeGitHubServer();
			const win = makeDevice("WinPC", server);
			const mac = makeDevice("MacBook", server);
			const chatJson = (id: string, title: string, messages: Array<{ id: string; role: string; content: string }>) =>
				JSON.stringify({ id, title, messages });
			const baseMsgs = [{ id: "m1", role: "user", content: "start" }, { id: "m2", role: "assistant", content: "Question 4?" }];
			try {
				await win.ctrl.connectPat("tok_win");
				await win.ctrl.createAndLinkRepo("notes-persist");
				win.write("chats/chat_q4.json", chatJson("chat_q4", "Linear Algebra", baseMsgs));
				await win.ctrl.sync();

				await mac.ctrl.connectPat("tok_mac");
				await mac.ctrl.linkExistingRepo("alice/notes-persist");
				await mac.ctrl.sync();

				win.write("chats/chat_q4.json", chatJson("chat_q4", "Linear Algebra", [...baseMsgs, { id: "m3_win", role: "user", content: "Win reply" }]));
				await win.ctrl.sync();
				mac.write("chats/chat_q4.json", chatJson("chat_q4", "Linear Algebra", [...baseMsgs, { id: "m3_mac", role: "user", content: "Mac reply" }]));

				const forkSync = await mac.ctrl.sync();
				const forkNote = forkSync.resolutions.find((r) => r.action === "forked-chat");
				assert.ok(forkNote?.chatId);
				assert.ok(mac.ctrl.getStatus().lastResolutions.some((r) => r.chatId === forkNote.chatId));

				// Later clean sync that pushes a new lesson must keep the undismissed fork note.
				mac.write("chats/chat_other.json", chatJson("chat_other", "Calculus", [{ id: "o1", role: "user", content: "hello" }]));
				const next = await mac.ctrl.sync();
				assert.equal(next.status, "synced");
				assert.equal(next.changedRemote, true);
				assert.equal(next.resolutions.length, 0);
				assert.ok(
					mac.ctrl.getStatus().lastResolutions.some((r) => r.action === "forked-chat" && r.chatId === forkNote.chatId),
					"fork note survives later clean sync",
				);

				// Turning encryption on must also keep undismissed notes.
				await mac.ctrl.setEncryption({ enabled: true, passphrase: "strong-passphrase-123" });
				assert.ok(
					mac.ctrl.getStatus().lastResolutions.some((r) => r.action === "forked-chat" && r.chatId === forkNote.chatId),
					"fork note survives encryption enable",
				);

				// Dismiss clears it.
				mac.ctrl.clearNotes();
				assert.deepEqual(mac.ctrl.getStatus().lastResolutions, []);
			} finally {
				win.cleanup();
				mac.cleanup();
			}
		});

		it("defers all pulled writes and requests retry when a file changed on disk after push", async () => {
			const server = createFakeGitHubServer();
			const devA = makeDevice("DevA", server);
			const app = { busy: false, events: 0 };
			const devB = makeDevice("DevB", server, { noHost: { idle: () => !app.busy, activity: () => app.events } });
			const chat = (id: string, title: string) => JSON.stringify({ id, title, messages: [] });
			const titleOf = (raw: string | null) => (raw === null ? null : (JSON.parse(raw) as { title: string }).title);
			const padFile = "core-plugin-data/drawing-pad/settings.json";
			const pad = (fields: Record<string, unknown>) => JSON.stringify({ revision: 1, darkInkColor: "#ffffff", lightInkColor: "#000000", imageScale: 50, ...fields });
			try {
				await devA.ctrl.connectPat("tok_a");
				await devA.ctrl.createAndLinkRepo("c30-defer-all");
				devA.write("chats/c1.json", chat("c1", "One"));
				devA.write("chats/c2.json", chat("c2", "Two"));
				devA.write("chats/c3.json", chat("c3", "Three"));
				devA.write(padFile, pad({}));
				await devA.ctrl.sync();

				await devB.ctrl.connectPat("tok_b");
				await devB.ctrl.linkExistingRepo("alice/c30-defer-all");
				await devB.ctrl.sync();
				devB.restartApp();

				devA.write("chats/c1.json", chat("c1", "Renamed on A"));
				devA.write("chats/c3.json", chat("c3", "Three renamed on A"));
				devA.write(padFile, pad({ revision: 2, imageScale: 80 }));
				await devA.ctrl.sync();

				devB.write("chats/c2.json", chat("c2", "Renamed on B"));
				server.beforeNextRefPatch(() => { devB.write(padFile, pad({ revision: 2, darkInkColor: "#123456" })); });
				const first = await devB.ctrl.sync();
				assert.equal(first.status, "synced");
				assert.equal(first.changedLocal, false, "no pulled file written when check 3 failed");
				assert.equal(first.deferred, true, "requests retry when files changed on disk after push");
				assert.notEqual(first.message, "Synced changes in both directions.");
				assert.equal(titleOf(devB.read("chats/c1.json")), "One", "c1 stays untouched");
				assert.equal(titleOf(devB.read("chats/c3.json")), "Three", "c3 stays untouched");
				assert.equal(JSON.parse(devB.read(padFile)!).darkInkColor, "#123456");

				// Next sync pulls the deferred files and merges the pad file.
				const second = await devB.ctrl.sync();
				assert.equal(second.status, "synced");
				assert.equal(titleOf(devB.read("chats/c1.json")), "Renamed on A");
				assert.equal(titleOf(devB.read("chats/c3.json")), "Three renamed on A");
				assert.equal(JSON.parse(devB.read(padFile)!).imageScale, 80);
				assert.equal(JSON.parse(devB.read(padFile)!).darkInkColor, "#123456");
			} finally {
				devA.cleanup();
				devB.cleanup();
			}
		});

		it("skips oversized remote files before download, lands good files, and warns which file was skipped", async () => {
			const server = createFakeGitHubServer();
			const mib = 1024 * 1024;
			const manifest = `${JSON.stringify({ kind: "learnharness-sync", manifestVersion: 1, formats: { chat: 2, graph: 1, settings: 1 }, updatedAt: "2026-11-25T15:00:00Z", device: "Peer" })}\n`;
			const goodChat = JSON.stringify({ id: "good", title: "Good lesson", messages: [] });
			const huge = Buffer.alloc(MAX_BLOB_BYTES + mib, "a");
			server.seedRepo("alice", "remote-oversized", {
				"sync-manifest.json": manifest,
				"chats/good.json": goodChat,
				"prompts/huge.md": huge,
			});
			const requestedBlobs: string[] = [];
			const dev = makeDevice("Dev", server, {
				wrapFetch: (inner) => async (input, init) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const hit = /\/git\/blobs\/([0-9a-f]+)$/.exec(new URL(url).pathname);
					if (hit && (init?.method ?? "GET").toUpperCase() === "GET") requestedBlobs.push(hit[1]!);
					return inner(input, init);
				},
			});
			try {
				await dev.ctrl.connectPat("tok");
				await dev.ctrl.linkExistingRepo("alice/remote-oversized");
				const first = await dev.ctrl.sync();
				assert.equal(first.status, "synced");
				assert.equal(dev.read("chats/good.json"), goodChat);
				assert.equal(requestedBlobs.includes(sha1(huge)), false, "oversized blob must not be downloaded");
				assert.ok(first.warnings.some((w) => w.includes("prompts/huge.md")), "warning names skipped file");

				const second = await dev.ctrl.sync();
				assert.equal(second.status, "up-to-date");
				assert.equal(requestedBlobs.includes(sha1(huge)), false, "still not downloaded on later sync");
				assert.ok(dev.ctrl.getStatus().lastWarnings.some((w) => w.includes("prompts/huge.md")), "warning stays while remote file is oversized");
			} finally {
				dev.cleanup();
			}
		});

		it("refuses to download sync-manifest.json when its tree entry exceeds 45 MiB", async () => {
			const server = createFakeGitHubServer();
			const mib = 1024 * 1024;
			const manifest = JSON.stringify({ kind: "learnharness-sync", manifestVersion: 1, formats: { chat: 2, graph: 1, settings: 1 }, updatedAt: "2026-11-25T15:00:00Z", device: "Peer" });
			const bigManifest = Buffer.from(manifest + " ".repeat(MAX_BLOB_BYTES + mib));
			const goodChat = JSON.stringify({ id: "good", title: "Good lesson", messages: [] });
			server.seedRepo("alice", "huge-manifest", { "sync-manifest.json": bigManifest, "chats/good.json": goodChat });
			const requestedBlobs: string[] = [];
			const dev = makeDevice("Dev", server, {
				wrapFetch: (inner) => async (input, init) => {
					const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
					const hit = /\/git\/blobs\/([0-9a-f]+)$/.exec(new URL(url).pathname);
					if (hit && (init?.method ?? "GET").toUpperCase() === "GET") requestedBlobs.push(hit[1]!);
					return inner(input, init);
				},
			});
			try {
				await dev.ctrl.connectPat("tok");
				await assert.rejects(() => dev.ctrl.linkExistingRepo("alice/huge-manifest"), /sync-manifest\.json.*45 MiB/);
				assert.equal(requestedBlobs.includes(sha1(bigManifest)), false, "oversized manifest must not be downloaded");
			} finally {
				dev.cleanup();
			}
		});

		it("two devices converge without orphan flashcards or resurrected graph identity", async () => {
			const server = createFakeGitHubServer();
			const a = makeDevice("Laptop", server);
			const b = makeDevice("Phone", server);
			const freshSched = { state: 0, due: 0, stability: 0, difficulty: 0, elapsedDays: 0, scheduledDays: 0, reps: 0, lapses: 0, learningStep: 0, lastReview: null as number | null };
			const revSched = { state: 2, due: 90_000_000, stability: 3, difficulty: 4.5, elapsedDays: 0, scheduledDays: 1, reps: 1, lapses: 0, learningStep: 0, lastReview: 1_764_065_000_000 };
			const baseFc = {
				version: 1, revision: 1,
				settings: { retention: 0.9, modelOverride: null },
				decks: [{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1", "p2"] }],
				propositions: {
					p1: { id: "p1", origin: "manual", name: "Card p1", statement: "", cues: [{ id: "p1-c1", question: "Q1?", answer: "A1", latestRating: null }], schedule: freshSched, firstReviewedAt: null, learningCueId: null, version: 1 },
					p2: { id: "p2", origin: "manual", name: "Card p2", statement: "", cues: [{ id: "p2-c1", question: "Q2?", answer: "A2", latestRating: null }], schedule: freshSched, firstReviewedAt: null, learningCueId: null, version: 1 },
				},
				reviews: [] as Array<Record<string, unknown>>,
				batches: [],
			};
			const n1Create = JSON.stringify({ id: "n_1", name: "Chain rule", statement: "Original", aliases: [], createdAt: "2026-11-20T10:00:00.000Z", provenance: [{ chatId: "c1", messageId: "m1" }] });
			const n1Link = JSON.stringify({ id: "n_1", name: "Nested derivative", statement: "Link", aliases: ["peeling"], createdAt: "2026-11-24T09:00:00.000Z", provenance: [{ chatId: "c2", messageId: "m7" }] });
			const n2Create = JSON.stringify({ id: "n_2", name: "Product rule", statement: "f'g + fg'", aliases: [], createdAt: "2026-11-20T10:05:00.000Z", provenance: [{ chatId: "c1", messageId: "m2" }] });
			try {
				await a.ctrl.connectPat("tok_a");
				await a.ctrl.createAndLinkRepo("c17-c20-e2e");
				a.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify(baseFc));
				a.write("graph/nodes.jsonl", `${n1Create}\n${n2Create}\n`);
				await a.ctrl.sync();

				await b.ctrl.connectPat("tok_b");
				await b.ctrl.linkExistingRepo("alice/c17-c20-e2e");
				await b.ctrl.sync();

				// A deletes whole deck d1 and deletes node n_1.
				a.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify({ ...baseFc, revision: 2, decks: [], propositions: {} }));
				a.write("graph/nodes.jsonl", `${n2Create}\n`);
				await a.ctrl.sync();

				// B reviews p1 and appends link line for n_1.
				const bFc = structuredClone(baseFc);
				bFc.revision = 2;
				bFc.propositions.p1.schedule = revSched as typeof freshSched;
				bFc.propositions.p1.version = 2;
				bFc.reviews.push({ id: "rev-p1", at: 1_764_065_000_000, propositionId: "p1", cueId: "p1-c1", deckIds: ["d1"], rating: 3, after: revSched });
				b.write("core-plugin-data/flashcards/flashcards.json", JSON.stringify(bFc));
				b.write("graph/nodes.jsonl", `${n1Create}\n${n2Create}\n${n1Link}\n`);
				await b.ctrl.sync();
				await a.ctrl.sync();

				for (const dev of [a, b]) {
					const fc = JSON.parse(dev.read("core-plugin-data/flashcards/flashcards.json")!) as typeof baseFc;
					const listed = new Set(fc.decks.flatMap((d) => d.propositionIds));
					assert.deepEqual(Object.keys(fc.propositions).filter((id) => !listed.has(id)), []);
					assert.ok(fc.propositions.p1, "reviewed card survives");
					assert.equal(fc.propositions.p2, undefined, "unreviewed sibling stays deleted");
					const nodeIds = dev.read("graph/nodes.jsonl")!.trim().split("\n").filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id);
					assert.deepEqual(nodeIds, ["n_2"], "deleted node stays deleted");
				}
			} finally {
				a.cleanup();
				b.cleanup();
			}
		});
	});
});
