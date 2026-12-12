/**
 * End-to-end UI + backend tests for C06 (suggest learnharness-data without linking or uploading)
 * and C04 (public repository warning, continue-anyway confirmation, and per-repo memory).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it, mock } from "node:test";
import type { PluginBackendContext, PluginFrontendContext } from "learnharness-plugin-api";
import { activate as activateBackend } from "../src/backend.ts";
import type { FetchLike } from "../src/github.ts";
import { activate as activateFrontend } from "../src/main.ts";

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

function createFakeGitHub() {
	const repos = new Map<string, FakeRepo>();
	let seq = 0;
	function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
		return new Response(body === undefined ? null : JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json", ...headers },
		});
	}
	function seedRepo(owner: string, name: string, isPrivate = true, files?: Record<string, string | Buffer>) {
		const repo: FakeRepo = {
			owner,
			name,
			defaultBranch: "main",
			private: isPrivate,
			blobs: new Map(),
			trees: new Map(),
			commits: new Map(),
			refs: new Map(),
			etags: new Map(),
		};
		const entries = Object.entries(files ?? {});
		if (entries.length > 0) {
			const tree = new Map<string, string>();
			for (const [rel, val] of entries) {
				const buf = Buffer.isBuffer(val) ? val : Buffer.from(val, "utf8");
				const bSha = sha1(buf);
				repo.blobs.set(bSha, buf);
				tree.set(rel, bSha);
			}
			const tSha = sha1(`tree-${++seq}`);
			repo.trees.set(tSha, tree);
			const cSha = sha1(`commit-${++seq}`);
			repo.commits.set(cSha, { treeSha: tSha, parents: [], message: "seed" });
			repo.refs.set("main", cSha);
			repo.etags.set("main", `"etag-${cSha}"`);
		}
		repos.set(`${owner}/${name}`, repo);
		return repo;
	}
	const fetchImpl: FetchLike = async (rawUrl, init = {}) => {
		const url = new URL(String(rawUrl));
		const method = (init.method ?? "GET").toUpperCase();
		const headers = new Headers(init.headers);
		const body = typeof init.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
		if (url.pathname === "/user") return json(200, { login: "alice", name: "Alice" });
		if (url.pathname === "/graphql" && method === "POST") {
			const vars = (body?.variables ?? {}) as { repositoryId?: string; refUpdates?: Array<{ name: string; beforeOid: string; afterOid: string; force?: boolean }> };
			const target = [...repos.entries()].find(([k]) => `repo:${k}` === vars.repositoryId)?.[1];
			if (!target) return json(200, { data: null, errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }] });
			for (const update of vars.refUpdates ?? []) {
				const branch = update.name.replace(/^refs\/heads\//, "");
				const current = target.refs.get(branch) ?? "0000000000000000000000000000000000000000";
				if (current !== update.beforeOid || !target.commits.has(update.afterOid)) {
					return json(200, { errors: [{ message: "Something went wrong while executing your query." }] });
				}
				target.refs.set(branch, update.afterOid);
				target.etags.set(branch, `"etag-${update.afterOid}"`);
			}
			return json(200, { data: { updateRefs: { clientMutationId: null } } });
		}
		if (url.pathname === "/login/device/code" && method === "POST") {
			return json(200, {
				device_code: "dev_code_1",
				user_code: "ABCD-1234",
				verification_uri: "https://github.com/login/device",
				expires_in: 900,
				interval: 5,
			});
		}
		if (url.pathname === "/login/oauth/access_token" && method === "POST") {
			return json(200, { access_token: "gho_device_test" });
		}
		if (url.pathname === "/user/repos" && method === "POST") {
			const name = String(body?.name ?? "learnharness-data");
			const r = seedRepo("alice", name, true);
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
	return { fetchImpl, repos, seedRepo };
}

class MiniNode {
	children: Array<MiniNode | string> = [];
	parent: MiniNode | null = null;
	get textContent(): string { return ""; }
}

class MiniElement extends MiniNode {
	tagName: string;
	className = "";
	dataset: Record<string, string> = {};
	listeners = new Map<string, Array<() => void>>();
	open = false;
	disabled = false;
	type = "";
	placeholder = "";
	href = "";
	target = "";
	rel = "";
	title = "";
	attributes: Record<string, string> = {};
	private _text = "";
	private _onClick?: () => void | Promise<void>;
	constructor(tag: string) {
		super();
		this.tagName = tag.toLowerCase();
	}
	get textContent(): string {
		if (this.children.length === 0) return this._text;
		return this.children.map((c) => (typeof c === "string" ? c : c.textContent)).join("");
	}
	set textContent(v: string) {
		this.children = [];
		this._text = v;
	}
	setAttribute(name: string, value: string) {
		this.attributes[name] = value;
	}
	set innerHTML(v: string) {
		if (v === "") {
			this.children = [];
			this._text = "";
		}
	}
	append(...items: Array<MiniNode | string>) {
		for (const item of items) {
			if (typeof item === "string") this.children.push(item);
			else {
				item.parent = this;
				this.children.push(item);
			}
		}
	}
	addEventListener(type: string, fn: () => void) {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}
	contains(el: MiniNode | null): boolean {
		let cur: MiniNode | null = el;
		while (cur) {
			if (cur === this) return true;
			cur = cur.parent;
		}
		return false;
	}
	querySelector(sel: string): MiniElement | null {
		const m = /^input\[data-sync-field="([^"]+)"\]$/.exec(sel);
		if (!m) return null;
		return this.findAll((e) => e instanceof MiniInput && e.dataset.syncField === m[1])[0] ?? null;
	}
	findAll(pred: (el: MiniElement) => boolean): MiniElement[] {
		const out: MiniElement[] = [];
		for (const child of this.children) {
			if (child instanceof MiniElement) {
				if (pred(child)) out.push(child);
				out.push(...child.findAll(pred));
			}
		}
		return out;
	}
	setClickHandler(fn: () => void | Promise<void>) {
		this._onClick = fn;
	}
	async click() {
		if (this.disabled) return;
		if (this._onClick) await this._onClick();
	}
}

class MiniInput extends MiniElement {
	private _value = "";
	selectionStart: number | null = null;
	selectionEnd: number | null = null;
	constructor() {
		super("input");
	}
	get value() { return this._value; }
	set value(v: string) { this._value = v; }
	typeText(v: string) {
		this._value = v;
		for (const fn of this.listeners.get("input") ?? []) fn();
	}
	focus() {}
	setSelectionRange(start: number, end: number) {
		this.selectionStart = start;
		this.selectionEnd = end;
	}
}

class MiniTextNode extends MiniNode {
	private _text: string;
	constructor(text: string) {
		super();
		this._text = text;
	}
	get textContent(): string { return this._text; }
	set textContent(v: string) { this._text = v; }
}

async function mountPluginUi(server: ReturnType<typeof createFakeGitHub>, opts: { dataDirectory?: string; busy?: () => boolean } = {}) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-ui-c04-c06-"));
	const learning = path.join(root, "data");
	const dataDirectory = opts.dataDirectory ?? path.join(root, "plugin-data");
	fs.mkdirSync(path.join(learning, "chats"), { recursive: true });
	fs.mkdirSync(dataDirectory, { recursive: true });

	const prevDoc = (globalThis as { document?: unknown }).document;
	const prevInput = (globalThis as { HTMLInputElement?: unknown }).HTMLInputElement;
	const prevWin = (globalThis as { window?: unknown }).window;

	const fakeDoc = {
		activeElement: null as MiniNode | null,
		createElement: (tag: string) => (tag.toLowerCase() === "input" ? new MiniInput() : new MiniElement(tag)),
		createTextNode: (text: string) => new MiniTextNode(text),
	};
	(globalThis as { document: unknown }).document = fakeDoc;
	(globalThis as { HTMLInputElement: unknown }).HTMLInputElement = MiniInput;
	(globalThis as { window: unknown }).window = { open: () => null, location: { reload: () => {} } };

	const handlers = new Map<string, (input?: unknown) => unknown>();
	const noteListeners: Array<(note: { topic: string; data: unknown }) => void> = [];
	const abort = new AbortController();
	mock.method(globalThis, "fetch", server.fetchImpl as unknown as typeof fetch);

	const backendCtx = {
		signal: abort.signal,
		dataDirectory,
		learning: { directory: learning, listSessions: () => (opts.busy?.() ? [{ busy: true, compacting: false }] : []) },
		events: {
			on: () => () => {},
			emit: (topic: string, data: unknown) => {
				for (const fn of noteListeners) fn({ topic, data });
			},
		},
		handle: (name: string, fn: (input?: unknown) => unknown) => { handlers.set(name, fn); },
	} as unknown as PluginBackendContext;
	const stopBackend = activateBackend(backendCtx);

	let renderSettingsFn: ((container: HTMLElement, signal: AbortSignal) => void) | null = null;
	let actionObj: { name: string; run: () => Promise<void> } | null = null;

	const frontendCtx = {
		signal: abort.signal,
		call: (name: string, input?: unknown) => Promise.resolve(handlers.get(name)!(input)),
		onNotification: (fn: (note: { topic: string; data: unknown }) => void) => {
			noteListeners.push(fn);
			return () => {};
		},
		onResync: () => () => {},
		refreshActions: () => {},
		registerSubmissionInterceptor: () => () => {},
		registerAction: (action: { name: string; run: () => Promise<void> }) => { actionObj = action; return () => {}; },
		placeAction: () => () => {},
		registerSettings: (fn: (container: HTMLElement, signal: AbortSignal) => void) => {
			renderSettingsFn = fn;
			return () => {};
		},
		app: { openSettings: () => {}, openSession: () => {} },
		ui: {
			mountBadge(slot: HTMLElement, opts: { text: string }) {
				const b = new MiniElement("span");
				b.className = "lh-sync-badge";
				b.textContent = opts.text;
				(slot as unknown as MiniElement).append(b);
			},
			mountButton(slot: HTMLElement, opts: { label: string; disabled?: boolean; onClick: () => void | Promise<void> }) {
				const btn = new MiniElement("button");
				btn.textContent = opts.label;
				btn.disabled = Boolean(opts.disabled);
				btn.setClickHandler(opts.onClick);
				(slot as unknown as MiniElement).append(btn);
			},
			mountSettingsRows() {},
			openDialog() { return { dispose() {} }; },
		},
	} as unknown as PluginFrontendContext;

	const stopFrontend = await activateFrontend(frontendCtx);
	const settingsRoot = new MiniElement("div");
	renderSettingsFn!(settingsRoot as unknown as HTMLElement, abort.signal);
	// Wait for initial async refreshStatus() inside registerSettings
	await new Promise((r) => setTimeout(r, 15));

	const buttons = () => settingsRoot.findAll((e) => e.tagName === "button");
	const button = (label: string) => buttons().find((b) => b.textContent === label);
	const inputByField = (name: string) => settingsRoot.findAll((e) => e instanceof MiniInput && e.dataset.syncField === name)[0] as MiniInput | undefined;
	const texts = (cls: string) => settingsRoot.findAll((e) => e.className.split(" ").includes(cls)).map((e) => e.textContent);
	const allText = () => settingsRoot.textContent;

	return {
		root,
		learning,
		settingsRoot,
		button,
		buttons,
		inputByField,
		texts,
		allText,
		refreshStatus: async () => {
			renderSettingsFn!(settingsRoot as unknown as HTMLElement, abort.signal);
			await new Promise((r) => setTimeout(r, 15));
		},
		callBackend: (name: string, input?: unknown) => Promise.resolve(handlers.get(name)!(input)),
		sidebarLabel: () => actionObj?.name,
		writeChat(id: string, text: string) {
			fs.writeFileSync(
				path.join(learning, "chats", `${id}.json`),
				JSON.stringify({ id, title: id, messages: [{ id: "m1", role: "user", content: text }] }),
			);
		},
		cleanup() {
			stopFrontend();
			stopBackend();
			abort.abort();
			(globalThis as { document?: unknown }).document = prevDoc;
			(globalThis as { HTMLInputElement?: unknown }).HTMLInputElement = prevInput;
			(globalThis as { window?: unknown }).window = prevWin;
			fs.rmSync(root, { recursive: true, force: true });
		},
	};
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
	mock.restoreAll();
});

describe("Settings UI for C06 and C04", () => {
	it("C06: after connecting a token when learnharness-data exists, fills it in next to encryption without linking or uploading until Link & sync is clicked", async () => {
		const server = createFakeGitHub();
		const repo = server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "PRIVATE-C06-UI-NOTE");

		ui.inputByField("pat")!.typeText("github_pat_123");
		await ui.button("Connect with token")!.click();

		assert.equal(repo.commits.size, 0, "nothing uploaded on connect");
		assert.equal(ui.inputByField("existingRepo")?.value, "alice/learnharness-data", "suggested repo filled in");
		assert.ok(ui.allText().includes("Encrypt first (optional)"), "encryption option is shown");
		assert.ok(ui.button("Link & sync"), "Link & sync button sits next to encryption option");

		ui.inputByField("initEncPass")!.typeText("correct horse battery");
		ui.inputByField("initEncConfirm")!.typeText("correct horse battery");
		await ui.button("Link & sync")!.click();

		assert.ok(repo.commits.size > 0, "uploaded after clicking Link & sync");
		const blobs = [...repo.blobs.values()];
		assert.equal(blobs.some((b) => b.includes(Buffer.from("PRIVATE-C06-UI-NOTE"))), false, "no plaintext uploaded");
	});

	it("drops the Code copied hint when sign-in finishes through a status update", async () => {
		const server = createFakeGitHub();
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());

		await ui.button("Sign in with GitHub")!.click();
		await new Promise((r) => setTimeout(r, 15));
		await ui.button("Copy code & open GitHub")!.click();
		assert.match(ui.allText(), /Code copied/);

		// The backend finishes the sign-in and pushes the new status before the frontend poll tick returns.
		await ui.callBackend("device-poll");
		await new Promise((r) => setTimeout(r, 15));

		assert.match(ui.allText(), /Connected as @/);
		assert.doesNotMatch(ui.allText(), /Code copied/);
	});

	it("C04: warns once before linking a public repo, syncs only after Continue anyway, and remembers the choice", async () => {
		const server = createFakeGitHub();
		const repo = server.seedRepo("alice", "learnharness-data", false);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "PUBLIC-CHECK-MARKER");

		ui.inputByField("pat")!.typeText("github_pat_123");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();

		assert.equal(repo.commits.size, 0, "nothing uploaded before Continue anyway");
		assert.equal(ui.texts("lh-sync-banner").length, 1, "exactly one warning banner shown");
		assert.ok(ui.button("Continue anyway"), "Continue anyway button shown");
		assert.equal(ui.texts("lh-sync-err").length, 0, "no duplicate error below the warning");

		await ui.button("Continue anyway")!.click();
		assert.ok(repo.commits.size > 0, "uploaded after clicking Continue anyway");
		assert.equal(ui.texts("lh-sync-banner").length, 0, "warning cleared after confirming");

		// Second sync on the same public repo remembers the choice and does not ask again.
		ui.writeChat("c2", "SECOND-PUBLIC-NOTE");
		await ui.button("Sync now")!.click();
		assert.equal(ui.texts("lh-sync-banner").length, 0);
		assert.ok([...repo.blobs.values()].some((b) => b.includes(Buffer.from("SECOND-PUBLIC-NOTE"))));
	});

	it("C04: when a linked private repo turns public later, stops and asks again with one warning and Continue anyway", async () => {
		const server = createFakeGitHub();
		const repo = server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "PRIVATE-FIRST");

		ui.inputByField("pat")!.typeText("github_pat_123");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();
		assert.ok(repo.commits.size > 0);

		// Repo turns public later.
		repo.private = false;
		ui.writeChat("c2", "DO-NOT-LEAK-YET");
		await ui.button("Sync now")!.click();

		assert.equal([...repo.blobs.values()].some((b) => b.includes(Buffer.from("DO-NOT-LEAK-YET"))), false);
		assert.equal(ui.texts("lh-sync-banner").length, 1, "one warning banner shown");
		assert.equal(ui.texts("lh-sync-err").length, 0, "no duplicate error below the warning");
		assert.ok(ui.button("Continue anyway"), "Continue anyway button shown");
		assert.equal(ui.sidebarLabel(), "Sync needs attention");

		await ui.button("Continue anyway")!.click();
		assert.ok([...repo.blobs.values()].some((b) => b.includes(Buffer.from("DO-NOT-LEAK-YET"))));
		assert.equal(ui.texts("lh-sync-banner").length, 0);
	});

	it("C09: warns in Settings when the learnharness-git plugin folder sits next to this plugin", async () => {
		const server = createFakeGitHub();
		const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "lh-ui-c09-"));
		cleanups.push(() => fs.rmSync(baseDir, { recursive: true, force: true }));
		const pluginsDir = path.join(baseDir, "plugins");
		const dataDir = path.join(pluginsDir, "github-sync", "data");
		const ui = await mountPluginUi(server, { dataDirectory: dataDir });
		cleanups.push(() => ui.cleanup());

		assert.equal(ui.texts("lh-sync-banner").length, 0, "no warning before learnharness-git is installed");

		fs.mkdirSync(path.join(pluginsDir, "learnharness-git"), { recursive: true });
		await ui.refreshStatus();

		const warnings = ui.texts("lh-sync-warn");
		assert.equal(warnings.length, 1, "one warning shown when learnharness-git is installed");
		assert.match(warnings[0]!, /learnharness-git/i);
		assert.match(warnings[0]!, /token/i);
		assert.match(warnings[0]!, /data folder/i);

		fs.rmSync(path.join(pluginsDir, "learnharness-git"), { recursive: true, force: true });
		await ui.refreshStatus();
		assert.equal(ui.texts("lh-sync-warn").length, 0, "warning clears once learnharness-git is removed");
	});
});

describe("Settings UI for C27: replace expired or revoked token without Disconnect", () => {
	it("after a 401 lets the user save a new token in Settings and keeps the three-way base intact", async () => {
		const innerServer = createFakeGitHub();
		const repo = innerServer.seedRepo("alice", "learnharness-data", true);
		let deadToken: string | null = null;
		const wrappedFetch: FetchLike = async (url, init) => {
			const auth = new Headers(init?.headers).get("authorization");
			if (deadToken && auth === `Bearer ${deadToken}`) {
				return new Response(JSON.stringify({ message: "Bad credentials" }), {
					status: 401,
					headers: { "Content-Type": "application/json" },
				});
			}
			return innerServer.fetchImpl(url, init);
		};
		const ui = await mountPluginUi({ ...innerServer, fetchImpl: wrappedFetch });
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "first chat");
		ui.writeChat("c2", "second chat");

		ui.inputByField("pat")!.typeText("github_pat_old");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();
		assert.ok(repo.commits.size > 0, "initial sync pushed both chats");

		// Token is revoked on GitHub, and the user deletes c1 locally while offline/unauthenticated.
		deadToken = "github_pat_old";
		fs.rmSync(path.join(ui.learning, "chats", "c1.json"));
		await ui.button("Sync now")!.click();

		assert.match(ui.allText(), /Connected as @alice/);
		// Points to the screen that holds the fix, not to one button that does not exist.
		assert.match(ui.allText(), /GitHub rejected your sign-in\. Open Settings → GitHub Sync/);
		assert.equal(ui.texts("lh-sync-badge")[0], "Needs new token");
		assert.equal(ui.sidebarLabel(), "Sync needs attention");
		assert.ok(ui.button("Sync now"), "connected cards still render");

		const patInput = ui.inputByField("pat");
		const saveBtn = ui.button("Save new token");
		assert.ok(patInput, "token input is shown after 401 without Disconnect");
		assert.ok(saveBtn, "Save new token button is shown after 401");

		// Replace the dead token without disconnecting, then sync: c1 stays deleted and leaves GitHub.
		patInput.typeText("github_pat_new");
		await saveBtn.click();

		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
		assert.equal(ui.sidebarLabel(), "Sync now");

		await ui.button("Sync now")!.click();
		assert.equal(fs.existsSync(path.join(ui.learning, "chats", "c1.json")), false, "c1 stays deleted locally");
		const headSha = repo.refs.get("main")!;
		const headTree = repo.trees.get(repo.commits.get(headSha)!.treeSha)!;
		assert.equal(headTree.has("chats/c1.json"), false, "c1 is deleted on GitHub instead of resurrecting");
		assert.equal(headTree.has("chats/c2.json"), true, "c2 remains on GitHub");
	});

	it("allows proactive token replacement in Settings before a 401 without adding warning banners", async () => {
		const server = createFakeGitHub();
		server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());

		ui.inputByField("pat")!.typeText("github_pat_first");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();

		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
		assert.equal(ui.texts("lh-sync-banner").length, 0);
		assert.ok(ui.allText().includes("Replace GitHub token"));
		assert.ok(ui.button("Save new token"));

		ui.inputByField("pat")!.typeText("github_pat_rotated");
		await ui.button("Save new token")!.click();
		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
		assert.match(ui.allText(), /Token updated for @alice/);
	});
});

describe("Settings UI sidebar label on create-repo", () => {
	it("shows Sync queued in the sidebar when create-repo finds the app busy", async () => {
		const server = createFakeGitHub();
		let appBusy = false;
		const ui = await mountPluginUi(server, { busy: () => appBusy });
		cleanups.push(() => ui.cleanup());

		ui.inputByField("pat")!.typeText("github_pat_test");
		await ui.button("Connect with token")!.click();

		appBusy = true;
		await ui.button("Create repo and sync")!.click();
		assert.equal(ui.sidebarLabel(), "Sync queued");
	});
});

describe("Settings UI for C26: creating a repo with a token that lacks permission", () => {
	it("shows a plain Link & sync instruction instead of the raw GitHub 403 error", async () => {
		const inner = createFakeGitHub();
		inner.seedRepo("alice", "my-sync-notes", true);
		const wrappedFetch: FetchLike = async (rawUrl, init) => {
			const url = new URL(String(rawUrl));
			const method = (init?.method ?? "GET").toUpperCase();
			if (url.pathname === "/user/repos" && method === "POST") {
				return new Response(
					JSON.stringify({
						message: "Resource not accessible by personal access token",
						status: "403",
					}),
					{ status: 403, headers: { "Content-Type": "application/json" } },
				);
			}
			return inner.fetchImpl(rawUrl, init);
		};
		const ui = await mountPluginUi({ ...inner, fetchImpl: wrappedFetch });
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "hello");

		ui.inputByField("pat")!.typeText("github_pat_single_repo");
		await ui.button("Connect with token")!.click();

		await ui.button("Create repo and sync")!.click();

		const errs = ui.texts("lh-sync-err");
		assert.equal(errs.length, 1, "one error message shown");
		assert.doesNotMatch(errs[0]!, /^GitHub API error/i, "must not expose raw GitHub API error");
		assert.match(errs[0]!, /empty private/i);
		assert.match(errs[0]!, /GitHub/i);
		assert.match(errs[0]!, /Link & sync/i);
		assert.notEqual(ui.texts("lh-sync-badge")[0], "Needs new token", "token remains valid for linking");

		ui.inputByField("existingRepo")!.typeText("alice/my-sync-notes");
		await ui.button("Link & sync")!.click();
		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
	});
});

describe("Settings UI for C44: plain-text history warning around encryption", () => {
	function warnsPlaintextStaysInHistory(line: string): boolean {
		return /\b(earlier|older)\b/i.test(line)
			&& /(plain-?text|uploads?|history)/i.test(line)
			&& /\bstay\b/i.test(line)
			&& /(new repo|delete and recreate)/i.test(line);
	}

	it("warns next to the encryption option when plain-text commits exist before enabling encryption", async () => {
		const server = createFakeGitHub();
		const repo = server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "C44-PLAINTEXT-MARKER");

		ui.inputByField("pat")!.typeText("github_pat_test");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();

		const beforeHead = repo.refs.get("main");
		assert.ok(beforeHead, "plain-text sync created a commit");
		assert.ok(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			`expected warning next to encryption before enabling, got: ${JSON.stringify(ui.texts("lh-sync-warn"))}`,
		);

		ui.inputByField("encPass")!.typeText("correct-horse-battery");
		ui.inputByField("encConfirm")!.typeText("correct-horse-battery");
		await ui.button("Turn on encryption")!.click();

		assert.match(ui.allText(), /Encryption is on/);
		assert.ok(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			`expected warning next to encryption after enabling, got: ${JSON.stringify(ui.texts("lh-sync-warn"))}`,
		);
		assert.notEqual(repo.refs.get("main"), beforeHead, "branch moved to new encrypted commit");
	});

	it("warns when linking an existing unencrypted repository that already has commits", async () => {
		const server = createFakeGitHub();
		server.seedRepo("alice", "learnharness-data", true, {
			"sync-manifest.json": JSON.stringify({
				kind: "learnharness-sync",
				manifestVersion: 1,
				formats: { chat: 2, graph: 1, settings: 1 },
				updatedAt: "2026-11-25T15:00:00Z",
				device: "OtherPC",
			}),
			"chats/c1.json": JSON.stringify({ id: "c1", title: "c1", messages: [{ id: "m1", role: "user", content: "old plain chat" }] }),
		});
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());

		ui.inputByField("pat")!.typeText("github_pat_test");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();

		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
		assert.ok(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			`expected warning for repo with prior plain-text commits, got: ${JSON.stringify(ui.texts("lh-sync-warn"))}`,
		);
	});

	it("does not warn when encryption was enabled before the first upload", async () => {
		const server = createFakeGitHub();
		server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());
		ui.writeChat("c1", "SECRET-FIRST-UPLOAD");

		ui.inputByField("pat")!.typeText("github_pat_test");
		await ui.button("Connect with token")!.click();
		ui.inputByField("initEncPass")!.typeText("correct-horse-battery");
		ui.inputByField("initEncConfirm")!.typeText("correct-horse-battery");
		await ui.button("Link & sync")!.click();

		assert.equal(ui.texts("lh-sync-badge")[0], "Ready");
		assert.equal(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			false,
			"no warning when encrypted from the first commit",
		);
	});

	it("does not warn when no plain-text commits were made before", async () => {
		const server = createFakeGitHub();
		server.seedRepo("alice", "learnharness-data", true);
		const ui = await mountPluginUi(server);
		cleanups.push(() => ui.cleanup());

		ui.inputByField("pat")!.typeText("github_pat_test");
		await ui.button("Connect with token")!.click();
		await ui.button("Link & sync")!.click();

		assert.equal(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			false,
			"no warning on an empty repo with zero commits",
		);

		ui.inputByField("encPass")!.typeText("correct-horse-battery");
		ui.inputByField("encConfirm")!.typeText("correct-horse-battery");
		await ui.button("Turn on encryption")!.click();

		assert.match(ui.allText(), /Encryption is on/);
		assert.equal(
			ui.texts("lh-sync-warn").some(warnsPlaintextStaysInHistory),
			false,
			"still no warning when first commit was encrypted",
		);
	});
});
