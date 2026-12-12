/**
 * End-to-end tests for C34: stale-tab dialog copy-draft-then-reload behavior on stock LearnHarness
 * (no host hooks) and in-place refresh when host hooks are available.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createLoadedCopies, createSyncController, type PublicSyncStatus } from "../src/backend.ts";
import type { FetchLike } from "../src/github.ts";
import { activate } from "../src/main.ts";

interface FakeRepo {
	owner: string;
	name: string;
	defaultBranch: string;
	private: boolean;
	blobs: Map<string, Buffer>;
	trees: Map<string, Map<string, string>>;
	commits: Map<string, { treeSha: string; parents: string[]; message: string }>;
	refs: Map<string, string>;
	etags: Map<string, string>;
}

function sha1(input: Buffer | string): string {
	return createHash("sha1").update(input).digest("hex");
}

function createFakeGitHubServer() {
	const repos = new Map<string, FakeRepo>();
	let seq = 0;

	function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
		return new Response(body === undefined ? null : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json", ...headers },
		});
	}

	function seedRepo(owner: string, name: string, branch = "main") {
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
		repos.set(`${owner}/${name}`, repo);
		return repo;
	}

	const fetchImpl: FetchLike = async (rawUrl, init = {}) => {
		const url = new URL(String(rawUrl));
		const method = (init.method ?? "GET").toUpperCase();
		const headers = new Headers(init.headers);
		const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

		if (url.pathname === "/user") return json(200, { login: "alice", name: "Alice" });
		if (url.pathname === "/user/repos" && method === "POST") {
			const name = String(body?.name ?? "learnharness-data");
			const r = seedRepo("alice", name);
			return json(201, { name: r.name, full_name: `alice/${r.name}`, default_branch: r.defaultBranch, private: true, owner: { login: "alice" } });
		}

		const m = /^\/repos\/([^/]+)\/([^/]+)(.*)$/.exec(url.pathname);
		if (!m) return json(404, { message: "Not Found" });
		const key = `${m[1]}/${m[2]}`;
		const rest = m[3]!;
		const repo = repos.get(key);
		if (!repo) return json(404, { message: "Not Found" });

		if (rest === "" && method === "GET") {
			return json(200, { node_id: `repo:${key}`, name: repo.name, full_name: key, default_branch: repo.defaultBranch, private: repo.private, owner: { login: repo.owner } });
		}

		const contentsMatch = /^\/contents\/(.+)$/.exec(rest);
		if (contentsMatch && method === "PUT") {
			const rel = decodeURIComponent(contentsMatch[1]!);
			const branch = String(body?.branch ?? repo.defaultBranch);
			const buf = Buffer.from(String(body?.content ?? ""), "base64");
			const bSha = sha1(buf);
			repo.blobs.set(bSha, buf);
			const prev = repo.refs.get(branch);
			const prevTree = prev ? new Map(repo.trees.get(repo.commits.get(prev)!.treeSha)!) : new Map<string, string>();
			prevTree.set(rel, bSha);
			const tSha = sha1(`tree-${++seq}`);
			repo.trees.set(tSha, prevTree);
			const cSha = sha1(`commit-${++seq}`);
			repo.commits.set(cSha, { treeSha: tSha, parents: prev ? [prev] : [], message: String(body?.message ?? "") });
			repo.refs.set(branch, cSha);
			repo.etags.set(branch, `"etag-${cSha}"`);
			return json(201, { commit: { sha: cSha, tree: { sha: tSha } } });
		}

		const refMatch = /^\/git\/ref\/heads\/(.+)$/.exec(rest);
		const refsMatch = /^\/git\/refs\/heads\/(.+)$/.exec(rest);
		if (refMatch && method === "GET") {
			const branch = decodeURIComponent(refMatch[1]!);
			const head = repo.refs.get(branch);
			if (!head) return json(409, { message: "Git Repository is empty." });
			const etag = repo.etags.get(branch)!;
			if (headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
			return json(200, { object: { sha: head } }, { ETag: etag });
		}
		if (refsMatch && method === "PATCH") {
			const branch = decodeURIComponent(refsMatch[1]!);
			const nextSha = String(body?.sha ?? "");
			repo.refs.set(branch, nextSha);
			repo.etags.set(branch, `"etag-${nextSha}"`);
			return json(200, { object: { sha: nextSha } });
		}

		if (rest === "/git/blobs" && method === "POST") {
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

		if (rest === "/git/trees" && method === "POST") {
			const baseTreeSha = typeof body?.base_tree === "string" ? body.base_tree : undefined;
			const next = baseTreeSha ? new Map(repo.trees.get(baseTreeSha)!) : new Map<string, string>();
			for (const item of (body?.tree as Array<{ path: string; sha: string | null }>) ?? []) {
				if (item.sha === null) next.delete(item.path);
				else next.set(item.path, item.sha);
			}
			const tSha = sha1(`tree-${++seq}`);
			repo.trees.set(tSha, next);
			return json(201, { sha: tSha });
		}
		const treeGet = /^\/git\/trees\/([^/]+)$/.exec(rest);
		if (treeGet && method === "GET") {
			const tree = repo.trees.get(treeGet[1]!);
			if (!tree) return json(404, { message: "Tree not found" });
			return json(200, {
				truncated: false,
				tree: [...tree.entries()].map(([p, sha]) => ({ path: p, type: "blob", sha, size: repo.blobs.get(sha)?.byteLength ?? 0 })),
			});
		}

		if (rest === "/git/commits" && method === "POST") {
			const cSha = sha1(`commit-${++seq}`);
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

	return { fetchImpl };
}

function makeDevice(name: string, server: ReturnType<typeof createFakeGitHubServer>, stock: boolean) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), `lh-c34-${name}-`));
	const learningDir = path.join(root, "data");
	const pluginDataDir = path.join(root, "plugin-data");
	fs.mkdirSync(learningDir, { recursive: true });
	fs.mkdirSync(pluginDataDir, { recursive: true });
	const formats = { chat: 2, graph: 1, settings: 1 };
	const ctrl = createSyncController({
		loadedCopies: createLoadedCopies(),
		learningDirectory: learningDir,
		dataDirectory: pluginDataDir,
		dataFormats: formats,
		deviceName: name,
		fetchImpl: server.fetchImpl,
		now: () => new Date("2026-11-25T15:30:00Z"),
		...(stock
			? { isIdleFallback: () => true, appActivity: () => 0 }
			: {
				host: {
					acquireHold: () => ({ signal: new AbortController().signal, release() {} }),
					onIdle: () => () => {},
					notifyDataChanged: () => {},
					dataFormats: formats,
				},
			}),
	});
	return {
		ctrl,
		write(rel: string, content: string) {
			const full = path.join(learningDir, ...rel.split("/"));
			fs.mkdirSync(path.dirname(full), { recursive: true });
			fs.writeFileSync(full, content, "utf8");
		},
		read(rel: string): string | null {
			const full = path.join(learningDir, ...rel.split("/"));
			return fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
		},
		cleanup() {
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
}

class FakeElement {
	className = "";
	textContent = "";
	children: Array<FakeElement | string> = [];
	append(...nodes: Array<FakeElement | string>) {
		this.children.push(...nodes);
	}
	text(): string {
		return [this.textContent, ...this.children.map((c) => (typeof c === "string" ? c : c.text()))].join(" ").trim();
	}
}

interface OpenedDialog {
	title: string;
	container: FakeElement;
	buttons: Array<{ label: string; onClick: () => void | Promise<void> }>;
	disposed: boolean;
}

type Interceptor = {
	id: string;
	intercept(input: unknown, context: unknown): Promise<unknown> | unknown;
};

async function withFrontend<T>(
	ctrl: ReturnType<typeof makeDevice>["ctrl"],
	opts: {
		clipboardWrite?: (text: string) => Promise<void>;
		omitClipboard?: boolean;
	},
	body: (h: {
		interceptor: Interceptor;
		dialogs: OpenedDialog[];
		events: string[];
	}) => Promise<T>,
): Promise<T> {
	const g = globalThis as Record<string, unknown>;
	const savedWindow = g.window;
	const savedDocument = g.document;
	const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const events: string[] = [];

	g.window = {
		location: {
			reload: () => {
				events.push("reload");
			},
		},
	};
	g.document = {
		createElement: () => new FakeElement(),
		createTextNode: (t: string) => t,
	};
	Object.defineProperty(globalThis, "navigator", {
		configurable: true,
		writable: true,
		value: opts.omitClipboard
			? {}
			: {
				clipboard: {
					writeText: async (text: string) => {
						events.push(`copy:${text}`);
						if (opts.clipboardWrite) await opts.clipboardWrite(text);
					},
				},
			},
	});

	const ac = new AbortController();
	const dialogs: OpenedDialog[] = [];
	let interceptor: Interceptor | null = null;
	let current: OpenedDialog | null = null;
	const noop = () => () => {};
	const ctx = {
		signal: ac.signal,
		async call(name: string, input?: unknown) {
			if (name === "status" || name === "wait-boot-check") return ctrl.getStatus();
			if (name === "sync") {
				events.push("sync");
				return ctrl.sync({ signal: ac.signal });
			}
			if (name === "refresh-session") {
				events.push("refresh-session");
				return ctrl.refreshSession(String((input as { chatId?: string })?.chatId ?? ""));
			}
			throw new Error(`unexpected ctx.call(${name})`);
		},
		onNotification: noop,
		onResync: noop,
		refreshActions() {},
		registerAction: noop,
		placeAction: noop,
		registerSettings: noop,
		registerSubmissionInterceptor(def: Interceptor) {
			interceptor = def;
			return () => {};
		},
		ui: {
			openDialog(def: { title: string; content(container: FakeElement, signal: AbortSignal): void }) {
				const container = new FakeElement();
				const entry: OpenedDialog = { title: def.title, container, buttons: [], disposed: false };
				current = entry;
				def.content(container, ac.signal);
				dialogs.push(entry);
				return {
					dispose() {
						entry.disposed = true;
					},
				};
			},
			mountButton(_slot: unknown, cfg: { label: string; onClick: () => void | Promise<void> }) {
				current?.buttons.push({ label: cfg.label, onClick: cfg.onClick });
			},
		},
		app: { openSession() {}, openSettings() {} },
	};

	const dispose = await activate(ctx as never);
	try {
		assert.ok(interceptor);
		return await body({ interceptor: interceptor as Interceptor, dialogs, events });
	} finally {
		dispose();
		ac.abort();
		g.window = savedWindow;
		g.document = savedDocument;
		if (savedNavDesc) Object.defineProperty(globalThis, "navigator", savedNavDesc);
		else delete g.navigator;
	}
}

const chatJson = (messages: Array<{ id: string; role: string; content: string }>) =>
	JSON.stringify({ id: "chat_q4", title: "Linear Algebra", messages });
const M1 = { id: "m1", role: "user", content: "start" };
const M2 = { id: "m2", role: "assistant", content: "Question 4?" };
const M3 = { id: "m3_win", role: "user", content: "Answer from WinPC" };

const draftSubmission = (text: string) => ({ type: "text", content: { text, images: [] } });

async function untilDialogOrDone(dialogs: OpenedDialog[], pending: Promise<unknown>): Promise<void> {
	let done = false;
	void pending.then(() => { done = true; }, () => { done = true; });
	for (let i = 0; i < 500 && dialogs.length === 0 && !done; i++) await new Promise((r) => setImmediate(r));
}

async function setupTwoDevices(stockB: boolean) {
	const server = createFakeGitHubServer();
	const devA = makeDevice("WinPC", server, false);
	const devB = makeDevice("MacBook", server, stockB);
	await devA.ctrl.connectPat("github_pat_a");
	await devA.ctrl.createAndLinkRepo("learnharness-data");
	devA.write("chats/chat_q4.json", chatJson([M1, M2]));
	await devA.ctrl.sync();
	await devB.ctrl.connectPat("github_pat_b");
	await devB.ctrl.linkExistingRepo("alice/learnharness-data");
	await devB.ctrl.sync();
	assert.ok(devB.read("chats/chat_q4.json"));
	devA.write("chats/chat_q4.json", chatJson([M1, M2, M3]));
	await devA.ctrl.sync();
	return { devA, devB };
}

describe("stale-tab dialog copy and reload behavior", () => {
	it("copies typed draft before syncing and reloading when GitHub is ahead on stock LearnHarness", async () => {
		const { devA, devB } = await setupTwoDevices(true);
		try {
			assert.equal((await devB.ctrl.checkRemoteAhead()).ahead, true);
			const draft = "my long unsent reply";
			await withFrontend(devB.ctrl, {}, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission(draft), context));
				await untilDialogOrDone(dialogs, pending);
				assert.equal(dialogs.length, 1);
				const text = dialogs[0]!.container.text();
				assert.doesNotMatch(text, /in place|stays intact/i);
				assert.match(text, /copied/i);
				assert.match(text, /paste/i);
				assert.match(text, /reload/i);

				const btn = dialogs[0]!.buttons.find((b) => b.label === "Sync & load latest");
				assert.ok(btn);
				await btn.onClick();
				assert.equal(await pending, null);
				assert.deepEqual(events, [`copy:${draft}`, "sync", "reload"]);
			});
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("copies typed draft before reloading when the tab is behind the synced copy on stock LearnHarness", async () => {
		const { devA, devB } = await setupTwoDevices(true);
		try {
			assert.equal((await devB.ctrl.sync()).status, "synced");
			const draft = "my second unsent reply";
			await withFrontend(devB.ctrl, {}, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission(draft), context));
				await untilDialogOrDone(dialogs, pending);
				assert.equal(dialogs.length, 1);
				const text = dialogs[0]!.container.text();
				assert.doesNotMatch(text, /in place|stays intact/i);
				assert.match(text, /copied/i);
				assert.match(text, /paste/i);
				assert.match(text, /reload/i);

				const btn = dialogs[0]!.buttons.find((b) => b.label === "Load latest messages");
				assert.ok(btn);
				await btn.onClick();
				assert.equal(await pending, null);
				assert.deepEqual(events, [`copy:${draft}`, "reload"]);
			});
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("says nothing about the draft and skips clipboard when the draft is empty", async () => {
		const { devA, devB } = await setupTwoDevices(true);
		try {
			assert.equal((await devB.ctrl.checkRemoteAhead()).ahead, true);
			await withFrontend(devB.ctrl, {}, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission("   "), context));
				await untilDialogOrDone(dialogs, pending);
				assert.equal(dialogs.length, 1);
				const text = dialogs[0]!.container.text();
				assert.doesNotMatch(text, /draft|copied|paste|stays intact/i);

				const btn = dialogs[0]!.buttons.find((b) => b.label === "Sync & load latest");
				assert.ok(btn);
				await btn.onClick();
				assert.equal(await pending, null);
				assert.deepEqual(events, ["sync", "reload"]);
			});

			await withFrontend(devB.ctrl, {}, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission(""), context));
				await untilDialogOrDone(dialogs, pending);
				assert.equal(dialogs.length, 1);
				const text = dialogs[0]!.container.text();
				assert.doesNotMatch(text, /draft|copied|paste|stays intact/i);

				const btn = dialogs[0]!.buttons.find((b) => b.label === "Load latest messages");
				assert.ok(btn);
				await btn.onClick();
				assert.equal(await pending, null);
				assert.deepEqual(events, ["reload"]);
			});
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("does not reload and tells the user to copy the draft first when copying fails", async () => {
		const { devA, devB } = await setupTwoDevices(true);
		try {
			assert.equal((await devB.ctrl.checkRemoteAhead()).ahead, true);
			const draft = "important draft";
			await withFrontend(
				devB.ctrl,
				{ clipboardWrite: async () => { throw new Error("Clipboard permission denied"); } },
				async ({ interceptor, dialogs, events }) => {
					const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
					const submission = draftSubmission(draft);
					const pending = Promise.resolve(interceptor.intercept(submission, context));
					await untilDialogOrDone(dialogs, pending);
					assert.equal(dialogs.length, 1);

					const reloadBtn = dialogs[0]!.buttons.find((b) => b.label === "Sync & load latest");
					assert.ok(reloadBtn);
					await reloadBtn.onClick();
					assert.equal(dialogs[0]!.disposed, false);
					assert.deepEqual(events, [`copy:${draft}`]);
					assert.match(dialogs[0]!.container.text(), /copy.*draft.*first/i);

					const sendBtn = dialogs[0]!.buttons.find((b) => b.label === "Send anyway");
					assert.ok(sendBtn);
					await sendBtn.onClick();
					assert.equal(await pending, submission);
				},
			);

			await withFrontend(devB.ctrl, { omitClipboard: true }, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission(draft), context));
				await untilDialogOrDone(dialogs, pending);
				const reloadBtn = dialogs[0]!.buttons.find((b) => b.label === "Sync & load latest");
				assert.ok(reloadBtn);
				await reloadBtn.onClick();
				assert.deepEqual(events, []);
				assert.match(dialogs[0]!.container.text(), /copy.*draft.*first/i);
				const sendBtn = dialogs[0]!.buttons.find((b) => b.label === "Send anyway");
				assert.ok(sendBtn);
				await sendBtn.onClick();
				await pending;
			});
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});

	it("keeps in-place refresh without touching clipboard when host hooks are available", async () => {
		const { devA, devB } = await setupTwoDevices(false);
		try {
			assert.equal((await devB.ctrl.checkRemoteAhead()).ahead, true);
			await withFrontend(devB.ctrl, {}, async ({ interceptor, dialogs, events }) => {
				const context = { sessionId: "chat_q4", sessionKind: "teaching", messages: [M1, M2], signal: new AbortController().signal, onAccepted() {} };
				const pending = Promise.resolve(interceptor.intercept(draftSubmission("my host draft"), context));
				await untilDialogOrDone(dialogs, pending);
				assert.equal(dialogs.length, 1);
				assert.match(dialogs[0]!.container.text(), /in place/);
				assert.match(dialogs[0]!.container.text(), /stays intact/);

				const btn = dialogs[0]!.buttons.find((b) => b.label === "Sync & load latest");
				assert.ok(btn);
				await btn.onClick();
				assert.equal(await pending, null);
				assert.deepEqual(events, ["sync", "refresh-session"]);
			});
		} finally {
			devA.cleanup();
			devB.cleanup();
		}
	});
});
