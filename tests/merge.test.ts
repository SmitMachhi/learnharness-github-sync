import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	assertCompatibleManifest,
	createEncryptionMeta,
	DEFAULT_SCRYPT_PARAMS,
	decryptPayload,
	detectCaseCollisions,
	encryptPayload,
	extractPortableSettings,
	canHoldSyncedFiles,
	isAllowedSyncPath,
	isForeignRepo,
	isJobAwaitingDelivery,
	isSettledJobContent,
	mergeChatRecords,
	mergeFlashcardsJson,
	mergeGraphLedger,
	mergeSettingsJson,
	mergeSourceOrganizationJson,
	parseSyncManifest,
	planThreeWaySync,
	scanSecretWarnings,
	verifyKeyMatchesMeta,
	verifyPassphrase,
} from "../src/merge.ts";

describe("github-sync merge & policy", () => {
	it("enforces strict allowlist and blocks credentials, test-runs, positions, and third-party plugins", () => {
		assert.equal(isAllowedSyncPath("chats/chat_123.json"), true);
		assert.equal(isAllowedSyncPath("jobs/job_1.json"), true);
		assert.equal(isAllowedSyncPath("graph/nodes.jsonl"), true);
		assert.equal(isAllowedSyncPath("graph/source-organization.json"), true);
		assert.equal(isAllowedSyncPath("prompts/teacher/01.md"), true);
		assert.equal(isAllowedSyncPath("themes/warm-paper.json"), true);
		assert.equal(isAllowedSyncPath("settings.json"), true);
		assert.equal(isAllowedSyncPath("core-plugin-data/flashcards/flashcards.json"), true);
		assert.equal(isAllowedSyncPath("core-plugin-data/flashcards/sources/12345678-1234-1234-1234-123456789abc.md"), true);
		assert.equal(isAllowedSyncPath("core-plugin-data/drawing-pad/settings.json"), true);
		assert.equal(isAllowedSyncPath("core-plugin-data/session-notes/chat_abc123_4d5e6f.md"), true);

		// Blocked security/ephemeral paths
		assert.equal(isAllowedSyncPath("auth.json"), false);
		assert.equal(isAllowedSyncPath("plugins/listening/data/credentials.json"), false);
		assert.equal(isAllowedSyncPath("plugins/github-sync/data/credentials.json"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/github-sync/credentials.json"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/coding-questions/test-runs/q1/run.js"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/flashcards/usage.jsonl"), false);
		assert.equal(isAllowedSyncPath("graph/positions.json"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/session-notes/.note-1234.tmp"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/session-notes/agents/x.md"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data/session-notes/../../auth.md"), false);
		assert.equal(isAllowedSyncPath("debug/provider-events/c1.jsonl"), false);
		assert.equal(isAllowedSyncPath("../auth.json"), false);
		assert.equal(isAllowedSyncPath("C:\\Users\\alice\\chats\\c1.json"), false);
		assert.deepEqual(detectCaseCollisions(["chats/A.json", "chats/a.json"]), ["chats/A.json vs chats/a.json"]);
	});

	it("refuses any spelling of an allowed path that differs from its normalized form", () => {
		assert.equal(isAllowedSyncPath("prompts\\a.md"), false);
		assert.equal(isAllowedSyncPath("chats\\c1.json"), false);
		assert.equal(isAllowedSyncPath("core-plugin-data\\flashcards\\flashcards.json"), false);
		assert.equal(isAllowedSyncPath("prompts/teacher\\01.md"), false);
		assert.equal(isAllowedSyncPath("prompts//a.md"), false);
		assert.equal(isAllowedSyncPath("prompts/./a.md"), false);
		assert.equal(isAllowedSyncPath("/prompts/a.md"), false);
		assert.equal(isAllowedSyncPath("prompts/a.md/"), false);
		// The normalized spelling of the same files still passes.
		assert.equal(isAllowedSyncPath("prompts/a.md"), true);
		assert.equal(isAllowedSyncPath("chats/c1.json"), true);
	});

	it("knows which paths can hold synced files, so only links there are worth a note", () => {
		for (const rel of [
			"settings.json", "chats", "chats/c1.json", "jobs", "themes", "graph", "graph/nodes.jsonl", "prompts", "prompts/teacher", "prompts/teacher/01.md",
			"core-plugin-data", "core-plugin-data/flashcards", "core-plugin-data/flashcards/sources", "core-plugin-data/drawing-pad",
		]) assert.equal(canHoldSyncedFiles(rel), true, rel);
		for (const rel of [
			"notes", "plugins", "chats/extras", "graph/cache", "core-plugin-data/drawing-pad/cache", "core-plugin-data/coding-questions/test-runs",
			"core-plugin-data/other-plugin", "prompts/bad folder",
		]) assert.equal(canHoldSyncedFiles(rel), false, rel);
	});

	it("splits settings.json cleanly across API1/API2 and Windows/macOS without ping-pong or lockout", () => {
		const device1Win = JSON.stringify({
			version: 1,
			appearance: { theme: "ivory" },
			models: { strong: { provider: "anthropic", id: "claude-sonnet" } },
			customProvider: { baseUrl: "http://localhost:11434" },
			dictation: { language: "en" },
			agent: {
				models: { extractor: { provider: "anthropic", id: "claude-haiku" } },
				search: { engine: "tavily" },
				fileAccess: { restricted: true, folders: ["C:\\Users\\Alice\\Courses"] },
				prompts: { "teacher/01.md": true },
			},
		});
		const device2Mac = JSON.stringify({
			version: 1,
			appearance: { theme: "midnight" },
			models: { strong: { provider: "google", id: "gemini-2.5-pro" } },
			agent: {
				search: { engine: "exa" },
				fileAccess: { restricted: true, folders: ["/Users/alice/Courses"] },
				prompts: { "teacher/01.md": false },
			},
		});

		const portableFromWin = extractPortableSettings(JSON.parse(device1Win));
		assert.equal("models" in portableFromWin, false);
		assert.equal("customProvider" in portableFromWin, false);
		assert.equal("dictation" in portableFromWin, false);
		assert.equal("fileAccess" in (portableFromWin.agent as Record<string, unknown>), false);
		assert.equal("search" in (portableFromWin.agent as Record<string, unknown>), false);

		const mergedOnMac = mergeSettingsJson(null, device2Mac, JSON.stringify(portableFromWin));
		const parsedMac = JSON.parse(mergedOnMac.localResult);
		// Mac keeps its Gemini model, Exa search, and POSIX folder paths!
		assert.deepEqual(parsedMac.models, { strong: { provider: "google", id: "gemini-2.5-pro" } });
		assert.deepEqual(parsedMac.agent.fileAccess, { restricted: true, folders: ["/Users/alice/Courses"] });
		assert.deepEqual(parsedMac.agent.search, { engine: "exa" });
		// Portable preference (theme, prompts) still synced!
		assert.equal(parsedMac.appearance.theme, "ivory");
		assert.equal(parsedMac.agent.prompts["teacher/01.md"], true);
	});

	it("merges graph/*.jsonl 3-way keeping additions and never resurrecting deletions", () => {
		const base = '{"id":"n_1"}\n{"id":"n_2"}\n{"id":"n_3"}\n';
		const local = '{"id":"n_1"}\n{"id":"n_3"}\n{"id":"n_local"}\n'; // deleted n_2, added n_local
		const remote = '{"id":"n_1"}\n{"id":"n_2"}\n{"id":"n_remote"}\n'; // deleted n_3, added n_remote

		const merged = mergeGraphLedger(base, local, remote);
		const lines = merged.trim().split("\n");
		assert.deepEqual(lines, ['{"id":"n_1"}', '{"id":"n_local"}', '{"id":"n_remote"}']);
	});

	it("forks split-brain chats losslessly and fast-forwards prefix extensions", () => {
		const baseMsgs = [{ id: "m1", role: "user", content: "hi" }, { id: "m2", role: "assistant", content: "q4" }];
		const localExt = JSON.stringify({ id: "chat_1", title: "Calculus", messages: [...baseMsgs, { id: "m3a", role: "user", content: "ansA" }] });
		const remoteSamePrefix = JSON.stringify({ id: "chat_1", title: "Calculus", messages: baseMsgs });
		const ff = mergeChatRecords(localExt, remoteSamePrefix, "MacBook", new Date("2026-11-25T15:00:00Z"));
		assert.equal(ff.forked, undefined);
		assert.equal(ff.canonical, localExt);

		const remoteDiverged = JSON.stringify({ id: "chat_1", title: "Calculus", messages: [...baseMsgs, { id: "m3b", role: "user", content: "ansB" }] });
		const forked = mergeChatRecords(localExt, remoteDiverged, "MacBook", new Date("2026-11-25T15:00:00Z"), () => "chat_fork_1");
		assert.equal(forked.canonical, remoteDiverged);
		assert.ok(forked.forked);
		assert.equal(forked.forked.newChatId, "chat_fork_1");
		assert.equal(forked.forked.title, "Copy (MacBook): Calculus");
		const parsedFork = JSON.parse(forked.forked.content);
		assert.equal(parsedFork.id, "chat_fork_1");
		assert.equal(parsedFork.messages.length, 3);
	});

	it("merges flashcards reviews, decks, propositions while keeping local modelOverride", () => {
		const base = JSON.stringify({
			version: 1, revision: 2,
			settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1"] }],
			propositions: { p1: { id: "p1", version: 1, cues: [{ id: "c1" }] } },
			reviews: [{ id: "r1", reviewedAt: "2026-11-24T10:00:00Z", propositionId: "p1", cueId: "c1", rating: 3 }],
			batches: [],
		});
		const local = JSON.stringify({
			version: 1, revision: 3,
			settings: { retention: 0.9, modelOverride: { provider: "anthropic", id: "claude-haiku" } },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1", "p2"] }],
			propositions: {
				p1: { id: "p1", version: 1, cues: [{ id: "c1" }] },
				p2: { id: "p2", version: 1, cues: [{ id: "c2" }] },
			},
			reviews: [
				{ id: "r1", reviewedAt: "2026-11-24T10:00:00Z", propositionId: "p1", cueId: "c1", rating: 3 },
				{ id: "r2", reviewedAt: "2026-11-25T09:00:00Z", propositionId: "p2", cueId: "c2", rating: 4 },
			],
			batches: [],
		});
		const remote = JSON.stringify({
			version: 1, revision: 4,
			settings: { retention: 0.85, modelOverride: null },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1", "p3"] }],
			propositions: {
				p1: { id: "p1", version: 2, cues: [{ id: "c1" }, { id: "c1b" }] },
				p3: { id: "p3", version: 1, cues: [{ id: "c3" }] },
			},
			reviews: [
				{ id: "r1", reviewedAt: "2026-11-24T10:00:00Z", propositionId: "p1", cueId: "c1", rating: 3 },
				{ id: "r3", reviewedAt: "2026-11-25T10:00:00Z", propositionId: "p3", cueId: "c3", rating: 2 },
			],
			batches: [],
		});

		const merged = mergeFlashcardsJson(base, local, remote);
		const localOut = JSON.parse(merged.localResult);
		const portableOut = JSON.parse(merged.portableResult);
		assert.equal(localOut.revision, 5);
		assert.equal(localOut.reviews.length, 3);
		assert.deepEqual(Object.keys(localOut.propositions).sort(), ["p1", "p2", "p3"]);
		assert.deepEqual(localOut.decks[0].propositionIds.sort(), ["p1", "p2", "p3"]);
		assert.equal(localOut.settings.retention, 0.85);
		assert.deepEqual(localOut.settings.modelOverride, { provider: "anthropic", id: "claude-haiku" });
		assert.equal(portableOut.settings.modelOverride, null);
	});

	it("encrypts and decrypts payloads with AES-256-GCM + scrypt and rejects wrong passphrases", () => {
		const { meta, key } = createEncryptionMeta("correct-horse-battery");
		assert.ok(verifyPassphrase("correct-horse-battery", meta));
		assert.equal(verifyPassphrase("wrong-passphrase", meta), null);

		const plain = Buffer.from(JSON.stringify({ secret: "lesson transcript", n: 42 }));
		const encrypted = encryptPayload(plain, key);
		assert.equal(encrypted.subarray(0, 4).toString("ascii"), "LHS1");
		assert.equal(encrypted.includes(Buffer.from("lesson transcript")), false);
		assert.deepEqual(decryptPayload(encrypted, key), plain);

		const { key: otherKey } = createEncryptionMeta("different-passphrase");
		assert.throws(() => decryptPayload(encrypted, otherKey));
	});

	it("refuses foreign repos, newer schema versions, and flags leaked secrets", () => {
		assert.equal(isForeignRepo(["README.md", "index.html"]), true);
		assert.equal(isForeignRepo(["sync-manifest.json", "chats/c1.json"]), false);
		assert.equal(isForeignRepo([]), false);

		const newerManifest = parseSyncManifest(JSON.stringify({
			kind: "learnharness-sync",
			manifestVersion: 1,
			formats: { chat: 3, graph: 1, settings: 1 },
			updatedAt: "2026-11-25T00:00:00Z",
			device: "FuturePC",
		}));
		assert.throws(
			() => assertCompatibleManifest(newerManifest, { chat: 2, graph: 1, settings: 1 }),
			/Update LearnHarness/,
		);

		const warnings = scanSecretWarnings(new Map([["prompts/system-prompt.md", Buffer.from("use sk-ant-1234567890abcdefghijklmno")]]));
		assert.equal(warnings.length, 1);
	});

	it("keeps edited files over remote deletes and relinks jobs for forked chats", () => {
		const base = new Map<string, Buffer>([
			["chats/c1.json", Buffer.from(JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1" }] }))],
			["chats/c2.json", Buffer.from(JSON.stringify({ id: "c2", title: "Deleted", messages: [{ id: "m1" }] }))],
		]);
		const local = new Map<string, Buffer>([
			["chats/c1.json", Buffer.from(JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1" }, { id: "m2a" }] }))],
			["jobs/j_local.json", Buffer.from(JSON.stringify({ id: "j_local", chatId: "c1", status: "done" }))],
			["chats/c2.json", Buffer.from(JSON.stringify({ id: "c2", title: "Edited while deleted", messages: [{ id: "m1" }, { id: "m2" }] }))],
		]);
		const remote = new Map<string, Buffer>([
			["chats/c1.json", Buffer.from(JSON.stringify({ id: "c1", title: "T", messages: [{ id: "m1" }, { id: "m2b" }] }))],
			// c2 deleted on remote!
		]);

		const plan = planThreeWaySync({ base, local, remote, deviceName: "Laptop", makeChatId: () => "c1_fork" });
		// c1 forked, and local job relinked to c1_fork!
		assert.ok(plan.localWrites.has("chats/c1_fork.json"));
		const relinkedJob = JSON.parse(plan.remoteWrites.get("jobs/j_local.json")!.toString("utf8"));
		assert.equal(relinkedJob.chatId, "c1_fork");
		// c2 edited locally while deleted remotely -> kept, never destroyed!
		assert.ok(plan.remoteWrites.has("chats/c2.json"));
		assert.equal(plan.localDeletes.has("chats/c2.json"), false);
		assert.ok(plan.resolutions.some((r) => r.path === "chats/c2.json" && r.action === "kept-edited-over-delete"));
	});

	it("converges flashcards pure pulls without revision ping-pong and preserves fileSources/receipts/cue deletions", () => {
		const baseFc = JSON.stringify({
			version: 1, revision: 5,
			settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Math", newLimit: 20, propositionIds: ["p1"] }],
			propositions: { p1: { id: "p1", version: 1, cues: [{ id: "c1", q: "Q1" }, { id: "c2", q: "Q2" }] } },
			reviews: [],
			batches: [],
			fileSources: {},
			creationReceipts: [],
		});
		const localDevA = JSON.stringify({
			...JSON.parse(baseFc),
			settings: { retention: 0.9, modelOverride: { provider: "anthropic", id: "claude-haiku" }, thinkingOverride: "medium" },
		});
		const remoteDevB = JSON.stringify({
			...JSON.parse(baseFc),
			revision: 6,
			reviews: [{ id: "r1", at: 1764065000000, propositionId: "p1", cueId: "c1", rating: 3 }],
		});

		// Pure pull: Dev A keeps revision: 6 (NO bump to 7!) and keeps local modelOverride + thinkingOverride!
		const pullPlan = planThreeWaySync({
			base: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(baseFc)]]),
			local: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(localDevA)]]),
			remote: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(remoteDevB)]]),
			deviceName: "DevA",
		});
		const pulledLocal = pullPlan.localWrites.get("core-plugin-data/flashcards/flashcards.json")!;
		assert.equal(JSON.parse(pulledLocal.toString("utf8")).revision, 6);
		assert.equal(JSON.parse(pulledLocal.toString("utf8")).settings.thinkingOverride, "medium");
		// Second sync immediately after pure pull MUST be a complete no-op (zero ping-pong!).
		const secondPlan = planThreeWaySync({
			base: pullPlan.nextBase,
			local: new Map([["core-plugin-data/flashcards/flashcards.json", pulledLocal]]),
			remote: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(remoteDevB)]]),
			deviceName: "DevA",
		});
		assert.equal(secondPlan.changedLocal, false);
		assert.equal(secondPlan.changedRemote, false);

		// Concurrent merge: preserves fileSources, receipts, deck rename, and deleted cues stay deleted!
		const localEdited = JSON.stringify({
			version: 1, revision: 6,
			settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Calculus Renamed", newLimit: 30, propositionIds: ["p1"] }, { id: "d_pdf", name: "PDF Deck", propositionIds: [] }],
			propositions: { p1: { id: "p1", version: 2, cues: [{ id: "c1", q: "Q1" }] } }, // deleted c2!
			reviews: [],
			batches: [],
			fileSources: { "12345678-1234-1234-1234-123456789abc": { id: "12345678-1234-1234-1234-123456789abc", deckId: "d_pdf", name: "notes.pdf" } },
			creationReceipts: [{ requestId: "req-1", propositionId: "p1", cueId: "c1" }],
		});
		const merged = mergeFlashcardsJson(baseFc, localEdited, remoteDevB);
		const out = JSON.parse(merged.portableResult);
		assert.equal(out.decks.find((d: { id: string }) => d.id === "d1").name, "Calculus Renamed");
		assert.ok(out.fileSources["12345678-1234-1234-1234-123456789abc"]);
		assert.equal(out.creationReceipts.length, 1);
		assert.deepEqual(out.propositions.p1.cues.map((c: { id: string }) => c.id), ["c1"]);
	});

	it("merges source-organization.json preserving folder/placement integrity and chat fast-forward sideChats", () => {
		const baseOrg = JSON.stringify({ version: 1, folders: [], placements: {} });
		const localOrg = JSON.stringify({
			version: 1,
			folders: [{ id: "f_a", name: "Physics", parentId: null, createdAt: "2026-11-25T00:00:00Z" }],
			placements: { chat_1: { folderId: "f_a" } },
		});
		const remoteOrg = JSON.stringify({
			version: 1,
			folders: [{ id: "f_b", name: "Math", parentId: null, createdAt: "2026-11-25T00:00:00Z" }],
			placements: { chat_2: { folderId: "f_b" } },
		});
		const mergedOrg = JSON.parse(mergeSourceOrganizationJson(baseOrg, localOrg, remoteOrg));
		const folderIds = new Set(mergedOrg.folders.map((f: { id: string }) => f.id));
		assert.equal(folderIds.has("f_a"), true);
		assert.equal(folderIds.has("f_b"), true);
		assert.equal(mergedOrg.placements.chat_1.folderId, "f_a");
		assert.equal(mergedOrg.placements.chat_2.folderId, "f_b");

		// Fast-forward chat preserves local sideChats + title rename!
		const baseChat = JSON.stringify({ id: "c1", title: "Old Title", messages: [{ id: "m1", role: "user", content: "hi" }], sideChats: [] });
		const localChat = JSON.stringify({
			id: "c1", title: "Renamed Title",
			messages: [{ id: "m1", role: "user", content: "hi" }],
			sideChats: [{ id: "s1", messages: [{ id: "sm1", role: "user", text: "side q" }] }],
		});
		const remoteChat = JSON.stringify({
			id: "c1", title: "Old Title",
			messages: [{ id: "m1", role: "user", content: "hi" }, { id: "m2", role: "assistant", content: "hello" }],
			sideChats: [],
		});
		const ff = mergeChatRecords(localChat, remoteChat, "Laptop", new Date(), () => "fork", baseChat);
		assert.equal(ff.forked, undefined);
		const canonical = JSON.parse(ff.canonical);
		assert.equal(canonical.title, "Renamed Title");
		assert.equal(canonical.messages.length, 2);
		assert.equal(canonical.sideChats.length, 1);

		// claudeCode stays machine-local & verifyKeyMatchesMeta catches mismatched keys.
		const portable = extractPortableSettings({ version: 1, claudeCode: { enabled: true }, appearance: { theme: "dark" } });
		assert.equal("claudeCode" in portable, false);
		const { meta, key } = createEncryptionMeta("passphrase-123");
		assert.deepEqual(meta.params, DEFAULT_SCRYPT_PARAMS);
		assert.equal(verifyKeyMatchesMeta(key, meta), true);
		assert.equal(verifyKeyMatchesMeta(createEncryptionMeta("other-passphrase").key, meta), false);
	});

	it("uses deterministic fork IDs across retries, binds GCM AAD to file path, reconciles Flashcards schedule, and rejects future schemas", () => {
		// Deterministic fork ID: same divergence point -> identical forkId even if local added another follow-up message!
		const baseMsgs = [{ id: "m1", role: "user", content: "hi" }];
		const local1 = JSON.stringify({ id: "chat_det", title: "Calc", messages: [...baseMsgs, { id: "m2a", role: "user", content: "A" }] });
		const local2 = JSON.stringify({ id: "chat_det", title: "Calc", messages: [...baseMsgs, { id: "m2a", role: "user", content: "A" }, { id: "m3a", role: "assistant", content: "A2" }] });
		const remote = JSON.stringify({ id: "chat_det", title: "Calc", messages: [...baseMsgs, { id: "m2b", role: "user", content: "B" }] });
		const f1 = mergeChatRecords(local1, remote, "MacBook");
		const f2 = mergeChatRecords(local2, remote, "MacBook");
		assert.ok(f1.forked && f2.forked);
		assert.equal(f1.forked.newChatId, f2.forked.newChatId);
		assert.match(f1.forked.newChatId, /^chat_fork_[0-9a-f]{12}$/);

		// GCM AAD binds ciphertext strictly to its relative file path (blocks cross-path blob swap).
		const { meta, key } = createEncryptionMeta("aad-strong-pass");
		const parsedManifest = parseSyncManifest(JSON.stringify({
			kind: "learnharness-sync",
			manifestVersion: 1,
			formats: { chat: 2, graph: 1, settings: 1 },
			encryption: meta,
			updatedAt: "2026-11-26T00:00:00Z",
			device: "TestPC",
		}));
		assert.deepEqual(parsedManifest.encryption?.params, DEFAULT_SCRYPT_PARAMS);
		const plain = Buffer.from('{"id":"c1"}');
		const enc = encryptPayload(plain, key, "chats/c1.json");
		assert.deepEqual(decryptPayload(enc, key, "chats/c1.json"), plain);
		assert.throws(() => decryptPayload(enc, key, "chats/c2.json"));
		assert.throws(() => decryptPayload(enc, key));

		// Flashcards p.schedule reconciles to latest merged review's after snapshot.
		const baseFc = JSON.stringify({
			version: 1, revision: 1, settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1"] }],
			propositions: { p1: { id: "p1", version: 1, schedule: { state: "new", due: 0 }, cues: [{ id: "c1" }] } },
			reviews: [], batches: [],
		});
		const localFc = JSON.stringify({
			version: 1, revision: 2, settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1"] }],
			propositions: { p1: { id: "p1", version: 2, schedule: { state: "review", stability: 4, due: 1000 }, cues: [{ id: "c1" }] } },
			reviews: [{ id: "r_old", at: 1000, propositionId: "p1", cueId: "c1", rating: 3, after: { state: "review", stability: 4, due: 1000 } }],
			batches: [],
		});
		const remoteFc = JSON.stringify({
			version: 1, revision: 2, settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Math", propositionIds: ["p1"] }],
			propositions: { p1: { id: "p1", version: 2, schedule: { state: "review", stability: 12, due: 2000 }, cues: [{ id: "c1" }] } },
			reviews: [{ id: "r_new", at: 2000, propositionId: "p1", cueId: "c1", rating: 4, after: { state: "review", stability: 12, due: 2000 } }],
			batches: [],
		});
		const mergedSched = JSON.parse(mergeFlashcardsJson(baseFc, localFc, remoteFc).portableResult);
		assert.deepEqual(mergedSched.propositions.p1.schedule, { state: "review", stability: 12, due: 2000 });

		// Future schema version refusal for Flashcards and source-organization.
		assert.throws(
			() => mergeFlashcardsJson(null, JSON.stringify({ version: 2 }), baseFc),
			/format v2/,
		);
		assert.throws(
			() => mergeSourceOrganizationJson(null, JSON.stringify({ version: 2, folders: [], placements: {} }), JSON.stringify({ version: 1, folders: [], placements: {} })),
			/format v2/,
		);
	});

	it("round-trips full Flashcards v1 store schema (decks, cues, FSRS-6 schedules, reviews, local modelOverride)", () => {
		const baseState = {
			version: 1,
			revision: 1,
			settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null },
			decks: [{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1"] }],
			propositions: {
				p1: {
					id: "p1", origin: "manual", name: "Chain Rule", statement: "",
					cues: [{ id: "c1", question: "d/dx f(g(x))?", answer: "f'(g(x))g'(x)", latestRating: null }],
					schedule: { state: 0, due: 0, stability: 0, difficulty: 0, elapsedDays: 0, scheduledDays: 0, reps: 0, lapses: 0, learningStep: 0, lastReview: null as number | null },
					firstReviewedAt: null, learningCueId: null, version: 1,
				},
			},
			reviews: [],
			batches: [],
		};
		const devA = structuredClone(baseState);
		devA.revision = 2;
		(devA.settings as Record<string, unknown>).modelOverride = { provider: "anthropic", id: "claude-haiku" };
		devA.propositions.p1.schedule = { state: 2, due: 1500, stability: 3, difficulty: 4.5, elapsedDays: 0, scheduledDays: 1, reps: 1, lapses: 0, learningStep: 0, lastReview: 1500 };
		(devA.reviews as unknown[]).push({ id: "rA", at: 1500, propositionId: "p1", cueId: "c1", deckIds: ["d1"], rating: 3, after: devA.propositions.p1.schedule });

		const devB = structuredClone(baseState);
		devB.revision = 2;
		devB.decks.push({ id: "d2", name: "Linear Algebra", newLimit: 15, propositionIds: [] });
		devB.propositions.p1.schedule = { state: 2, due: 2500, stability: 9, difficulty: 4.1, elapsedDays: 1, scheduledDays: 4, reps: 2, lapses: 0, learningStep: 0, lastReview: 2500 };
		(devB.reviews as unknown[]).push({ id: "rB", at: 2500, propositionId: "p1", cueId: "c1", deckIds: ["d1"], rating: 4, after: devB.propositions.p1.schedule });

		const merged = mergeFlashcardsJson(JSON.stringify(baseState), JSON.stringify(devA), JSON.stringify(devB));
		const outA = JSON.parse(merged.localResult) as typeof devA;
		const outB = JSON.parse(merged.portableResult) as typeof devB;
		assert.equal(outA.version, 1);
		assert.equal(Number.isSafeInteger(outA.revision), true);
		assert.deepEqual(outA.decks.map((d) => d.id).sort(), ["d1", "d2"]);
		assert.deepEqual((outA.reviews as Array<{ id: string }>).map((r) => r.id), ["rA", "rB"]);
		assert.equal(outA.propositions.p1.schedule.stability, 9);
		assert.deepEqual(outA.settings.modelOverride, { provider: "anthropic", id: "claude-haiku" });
		assert.equal(outB.settings.modelOverride, null);
		assert.deepEqual((outB.reviews as Array<{ id: string }>).map((r) => r.id), ["rA", "rB"]);
	});

	it("holds back running jobs and finished jobs whose result has not reached its chat", () => {
		const job = (fields: Record<string, unknown>) => JSON.stringify({ id: "j1", kind: "research", chatId: "c1", ...fields });
		// Settled: nothing left to deliver, or nothing to say about delivery (older job files).
		assert.equal(isSettledJobContent(job({ status: "done", delivery: { kind: "result", status: "delivered" } })), true);
		assert.equal(isSettledJobContent(job({ status: "done" })), true);
		assert.equal(isSettledJobContent(job({ status: "error", delivery: { kind: "result", status: "dismissed" } })), true);
		// Held back: still running, or finished with its result waiting for the chat.
		assert.equal(isSettledJobContent(job({ status: "running" })), false);
		assert.equal(isSettledJobContent(job({ status: "done", delivery: { kind: "result", status: "pending" } })), false);
		assert.equal(isSettledJobContent("{ not json"), false);
		// Only the waiting result counts as awaiting delivery; a running job is not "finished".
		assert.equal(isJobAwaitingDelivery(job({ status: "done", delivery: { kind: "result", status: "pending" } })), true);
		assert.equal(isJobAwaitingDelivery(job({ status: "running", delivery: { kind: "result", status: "pending" } })), false);
		assert.equal(isJobAwaitingDelivery(job({ status: "done", delivery: { kind: "result", status: "delivered" } })), false);
		assert.equal(isJobAwaitingDelivery(job({ status: "done" })), false);
		assert.equal(isJobAwaitingDelivery("{ not json"), false);
	});
});

describe("github-sync when one chat splits in two", () => {
	const chatText = (messages: Array<{ id: string; role?: string; content?: unknown }>) => JSON.stringify({ id: "c1", title: "Linear Algebra", messages });
	const shared = [{ id: "m1" }, { id: "m2" }];
	const sides = {
		base: chatText(shared),
		local: chatText([...shared, { id: "m3_local" }]),
		remote: chatText([...shared, { id: "m3_remote" }]),
	};
	const buf = (text: string) => Buffer.from(text);
	const row = (chatId: string, fp: string) => JSON.stringify({ chatId, fp, tokens: 4800, foldedAt: "2026-11-25T12:00:00.000Z" });
	const ledger = (...rows: string[]) => `${rows.join("\n")}\n`;
	const forkId = "c1_fork";
	const rowsOf = (raw: string | undefined, chatId: string) =>
		(raw ?? "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { chatId: string; fp: string }).filter((r) => r.chatId === chatId).map((r) => r.fp);

	/** One chat that both sides answered differently, plus any extra files each side holds. */
	function splitPlan(extra: { base?: Record<string, string>; local?: Record<string, string>; remote?: Record<string, string> } = {}) {
		const files = (chat: string, more: Record<string, string> = {}) => new Map(Object.entries({ "chats/c1.json": chat, ...more }).map(([k, v]) => [k, buf(v)]));
		return planThreeWaySync({
			base: files(sides.base, extra.base),
			local: files(sides.local, extra.local),
			remote: files(sides.remote, extra.remote),
			deviceName: "Laptop",
			makeChatId: () => forkId,
		});
	}

	describe("write order", () => {
		it("writes the copy before it replaces the chat it copies from", () => {
			const order = [...splitPlan().localWrites.keys()];
			assert.ok(order.includes(`chats/${forkId}.json`) && order.includes("chats/c1.json"), `both chat files are written: ${order.join(", ")}`);
			assert.ok(order.indexOf(`chats/${forkId}.json`) < order.indexOf("chats/c1.json"), `the copy must land first, got ${order.join(", ")}`);
		});

		it("writes the conflict copy before it replaces the text file it copies from", () => {
			const plan = planThreeWaySync({
				base: new Map([["prompts/teacher.md", buf("base")]]),
				local: new Map([["prompts/teacher.md", buf("local edit")]]),
				remote: new Map([["prompts/teacher.md", buf("remote edit")]]),
				deviceName: "Laptop",
			});
			assert.deepEqual([...plan.localWrites.keys()], ["prompts/teacher.conflict-Laptop.md", "prompts/teacher.md"]);
		});
	});

	describe("session notes", () => {
		const NOTE = "core-plugin-data/session-notes/c1.md";
		const plan = (base: string | null, local: string | null, remote: string | null) => {
			const side = (text: string | null) => new Map(text === null ? [] : [[NOTE, buf(text)]]);
			return planThreeWaySync({ base: side(base), local: side(local), remote: side(remote), deviceName: "Laptop" });
		};

		it("uploads a note GitHub does not have", () => {
			assert.equal(plan(null, "# Limits", null).remoteWrites.get(NOTE)?.toString(), "# Limits");
		});

		it("pulls a note this device does not have", () => {
			assert.equal(plan(null, null, "# Limits").localWrites.get(NOTE)?.toString(), "# Limits");
		});

		it("takes the longer text when one device only added to the other's", () => {
			const p = plan("a", "a\nb\nc", "a\nb");
			assert.equal(p.remoteWrites.get(NOTE)?.toString(), "a\nb\nc");
			assert.equal(p.localWrites.has(NOTE), false);
		});

		it("keeps both texts in the one note the editor opens when both devices edited it", () => {
			const p = plan("base", "local edit", "remote edit");
			const merged = p.localWrites.get(NOTE)?.toString() ?? "";
			assert.ok(merged.startsWith("remote edit") && merged.endsWith("local edit") && merged.includes("**Laptop:**"), merged);
			assert.equal(p.remoteWrites.get(NOTE)?.toString(), merged);
			assert.deepEqual([...p.localWrites.keys()], [NOTE]);
			assert.equal(p.resolutions[0]?.action, "merged-note");
		});
	});

	describe("extraction coverage", () => {
		const COVERAGE = "graph/coverage.jsonl";

		it("gives the copy the extraction rows its chat already had, and only those", () => {
			const same = ledger(row("c1", "fp_m1"), row("c1", "fp_m2"), row("other", "fp_x"));
			const plan = splitPlan({ base: { [COVERAGE]: same }, local: { [COVERAGE]: same }, remote: { [COVERAGE]: same } });
			assert.ok(plan.resolutions.some((r) => r.action === "forked-chat"), "the chat did split");
			const written = plan.localWrites.get(COVERAGE)?.toString("utf8");
			assert.deepEqual(rowsOf(written, forkId), ["fp_m1", "fp_m2"], "the copy holds the old chat's rows");
			assert.deepEqual(rowsOf(written, "c1"), ["fp_m1", "fp_m2"], "the old chat keeps its rows");
			assert.deepEqual(rowsOf(written, "other"), ["fp_x"], "other chats are not copied");
			assert.equal(plan.remoteWrites.get(COVERAGE)?.toString("utf8"), written, "GitHub gets the same rows, so the other device agrees");
			assert.equal(plan.nextBase.get(COVERAGE)?.toString("utf8"), written, "and so does the saved base");
		});

		it("also covers messages this device extracted from its own side before the split", () => {
			const before = ledger(row("c1", "fp_m2"));
			const plan = splitPlan({ base: { [COVERAGE]: before }, local: { [COVERAGE]: ledger(row("c1", "fp_m2"), row("c1", "fp_m3_local")) }, remote: { [COVERAGE]: before } });
			assert.deepEqual(rowsOf(plan.localWrites.get(COVERAGE)?.toString("utf8"), forkId), ["fp_m2", "fp_m3_local"]);
			assert.deepEqual(rowsOf(plan.remoteWrites.get(COVERAGE)?.toString("utf8"), forkId), ["fp_m2", "fp_m3_local"]);
		});

		it("copies the rows from the combined ledger when both sides added rows", () => {
			const before = ledger(row("c1", "fp_m2"));
			const plan = splitPlan({
				base: { [COVERAGE]: before },
				local: { [COVERAGE]: ledger(row("c1", "fp_m2"), row("c1", "fp_m3_local")) },
				remote: { [COVERAGE]: ledger(row("c1", "fp_m2"), row("c1", "fp_m3_remote")) },
			});
			assert.deepEqual(rowsOf(plan.localWrites.get(COVERAGE)?.toString("utf8"), forkId).sort(), ["fp_m2", "fp_m3_local", "fp_m3_remote"]);
		});

		it("adds nothing twice when the copy already has its rows", () => {
			const done = ledger(row("c1", "fp_m2"), row(forkId, "fp_m2"));
			const plan = splitPlan({ base: { [COVERAGE]: done }, local: { [COVERAGE]: done }, remote: { [COVERAGE]: done } });
			assert.equal(plan.localWrites.has(COVERAGE), false, "the ledger is left as it is");
			assert.equal(plan.remoteWrites.has(COVERAGE), false);
		});

		it("leaves the ledger alone when no chat splits, or the split chat had no rows", () => {
			const rows = ledger(row("c1", "fp_m2"));
			const noSplit = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(sides.base)], [COVERAGE, buf(rows)]]),
				local: new Map([["chats/c1.json", buf(sides.local)], [COVERAGE, buf(rows)]]),
				remote: new Map([["chats/c1.json", buf(sides.base)], [COVERAGE, buf(rows)]]),
				deviceName: "Laptop",
			});
			assert.equal(noSplit.localWrites.has(COVERAGE) || noSplit.remoteWrites.has(COVERAGE), false);
			const other = ledger(row("other", "fp_x"));
			const noRows = splitPlan({ base: { [COVERAGE]: other }, local: { [COVERAGE]: other }, remote: { [COVERAGE]: other } });
			assert.ok(noRows.resolutions.some((r) => r.action === "forked-chat"));
			assert.equal(noRows.localWrites.has(COVERAGE) || noRows.remoteWrites.has(COVERAGE), false);
		});
	});

	describe("a finished job still waiting to deliver", () => {
		const JOB = "jobs/j_local.json";
		const toolCall = (id: string) => ({ id: `m_${id}`, role: "assistant", content: [{ type: "toolCall", id, name: "research", arguments: {} }] });
		const toolResult = (id: string) => ({ id: `r_${id}`, role: "toolResult", toolCallId: id, content: [] });
		const job = (chatId: string) => JSON.stringify({ id: "j_local", kind: "research", chatId, toolCallId: "t_research", status: "done", delivery: { kind: "result", status: "pending" } });
		const held = new Map([[JOB, buf(job("c1"))]]);
		const chatIdOf = (raw: Buffer | undefined) => (raw ? (JSON.parse(raw.toString("utf8")) as { chatId: string }).chatId : undefined);

		it("follows the copy that holds its tool call when the chat splits", () => {
			const plan = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(chatText(shared))]]),
				local: new Map([["chats/c1.json", buf(chatText([...shared, toolCall("t_research")]))]]),
				remote: new Map([["chats/c1.json", buf(chatText([...shared, { id: "m3_remote" }]))]]),
				deviceName: "Laptop",
				makeChatId: () => forkId,
				heldJobs: held,
			});
			assert.equal(chatIdOf(plan.localWrites.get(JOB)), forkId);
			assert.equal(plan.remoteWrites.has(JOB), false, "a waiting result never goes to GitHub");
			assert.equal(plan.nextBase.has(JOB), false, "and is never part of the base");
			const order = [...plan.localWrites.keys()];
			assert.ok(order.indexOf(JOB) > order.indexOf(`chats/${forkId}.json`), "the job points at the copy only after the copy is written");
			assert.equal(plan.changedLocal, true);
		});

		it("stays on its chat when that chat still holds the tool call, even if the copy holds it too", () => {
			const withCall = [...shared, toolCall("t_research")];
			const plan = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(chatText(withCall))]]),
				local: new Map([["chats/c1.json", buf(chatText([...withCall, { id: "m4_local" }]))]]),
				remote: new Map([["chats/c1.json", buf(chatText([...withCall, { id: "m4_remote" }]))]]),
				deviceName: "Laptop",
				makeChatId: () => forkId,
				heldJobs: held,
			});
			assert.ok(plan.resolutions.some((r) => r.action === "forked-chat"));
			assert.equal(plan.localWrites.has(JOB), false);
		});

		it("is not fooled by a tool result that only names the call", () => {
			const plan = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(chatText(shared))]]),
				local: new Map([["chats/c1.json", buf(chatText([...shared, toolResult("t_research")]))]]),
				remote: new Map([["chats/c1.json", buf(chatText([...shared, { id: "m3_remote" }]))]]),
				deviceName: "Laptop",
				makeChatId: () => forkId,
				heldJobs: held,
			});
			assert.equal(plan.localWrites.has(JOB), false, "only a tool call block holds the call");
		});

		it("follows the copy when the copy arrives as a plain pull, not as a split in this plan", () => {
			// An earlier sync pushed the copy but could not write here. Now GitHub's chat and the copy both come down.
			const withCall = chatText([...shared, toolCall("t_research")]);
			const plan = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(withCall)]]),
				local: new Map([["chats/c1.json", buf(withCall)]]),
				remote: new Map([
					["chats/c1.json", buf(chatText([...shared, { id: "m3_remote" }]))],
					[`chats/${forkId}.json`, buf(JSON.stringify({ id: forkId, title: "Copy (Laptop): Linear Algebra", messages: [...shared, toolCall("t_research")] }))],
				]),
				deviceName: "Laptop",
				heldJobs: held,
			});
			assert.equal(plan.resolutions.some((r) => r.action === "forked-chat"), false);
			assert.equal(chatIdOf(plan.localWrites.get(JOB)), forkId);
		});

		it("is left where it is when two chats could hold its tool call", () => {
			const plan = planThreeWaySync({
				base: new Map([["chats/c1.json", buf(chatText(shared))]]),
				local: new Map([
					["chats/c1.json", buf(chatText([...shared, toolCall("t_research")]))],
					["chats/c2.json", buf(JSON.stringify({ id: "c2", title: "Other", messages: [toolCall("t_research")] }))],
				]),
				remote: new Map([["chats/c1.json", buf(chatText([...shared, { id: "m3_remote" }]))]]),
				deviceName: "Laptop",
				makeChatId: () => forkId,
				heldJobs: held,
			});
			assert.equal(plan.localWrites.has(JOB), false, "no guessing between two chats");
		});

		it("is left alone when its chat does not split", () => {
			const same = new Map([["chats/c1.json", buf(chatText([...shared, toolCall("t_research")]))]]);
			const plan = planThreeWaySync({ base: same, local: same, remote: same, deviceName: "Laptop", heldJobs: held });
			assert.equal(plan.localWrites.has(JOB), false);
			assert.equal(plan.changedLocal, false);
		});
	});

	describe("C18: Flashcards field-by-field card merge", () => {
		const baseFc = () => ({
			version: 1,
			revision: 5,
			settings: { retention: 0.9, modelOverride: null },
			decks: [{ id: "d1", name: "Calculus", propositionIds: ["p1"] }],
			propositions: {
				p1: {
					id: "p1",
					origin: "manual",
					name: "Power rule",
					statement: "Original statement",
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

		it("keeps local cue wording edits when another device reviewed the same cue (tie version)", () => {
			const edited = baseFc();
			edited.propositions.p1.cues[0]!.question = "What is the derivative of x squared?";
			edited.propositions.p1.cues[0]!.answer = "Two x";
			edited.propositions.p1.version++;
			edited.revision++;

			const reviewed = baseFc();
			const after = { due: 90_000_000, stability: 2.3, difficulty: 5.1, elapsed_days: 0, scheduled_days: 0, reps: 1, lapses: 0, learning_steps: 1, state: 1, last_review: 80_000_000 };
			reviewed.propositions.p1.schedule = after;
			reviewed.propositions.p1.learningCueId = "c1";
			reviewed.propositions.p1.firstReviewedAt = 80_000_000;
			reviewed.propositions.p1.cues[0]!.latestRating = 3;
			(reviewed.propositions.p1.cues[0] as Record<string, unknown>).lastReviewedAt = 80_000_000;
			reviewed.propositions.p1.version++;
			reviewed.revision++;
			reviewed.reviews.push({ id: "rev-1", propositionId: "p1", cueId: "c1", rating: 3, at: 80_000_000, after });

			const merged = mergeFlashcardsJson(JSON.stringify(baseFc()), JSON.stringify(edited), JSON.stringify(reviewed));
			for (const raw of [merged.localResult, merged.portableResult]) {
				const p1 = JSON.parse(raw).propositions.p1;
				assert.equal(p1.cues[0].question, "What is the derivative of x squared?");
				assert.equal(p1.cues[0].answer, "Two x");
				assert.equal(p1.cues[0].latestRating, 3);
			}
		});

		it("keeps remote cue wording edits when local device reviewed twice (higher local version)", () => {
			const edited = baseFc();
			edited.propositions.p1.cues[0]!.question = "Updated Q";
			edited.propositions.p1.cues[0]!.answer = "Updated A";
			edited.propositions.p1.version++;

			const reviewedTwice = baseFc();
			const after = { due: 90_000_000, stability: 2.3, difficulty: 5.1, elapsed_days: 0, scheduled_days: 0, reps: 2, lapses: 0, learning_steps: 1, state: 1, last_review: 80_000_000 };
			reviewedTwice.propositions.p1.schedule = after;
			reviewedTwice.propositions.p1.learningCueId = "c1";
			reviewedTwice.propositions.p1.firstReviewedAt = 80_000_000;
			reviewedTwice.propositions.p1.cues[0]!.latestRating = 4;
			(reviewedTwice.propositions.p1.cues[0] as Record<string, unknown>).lastReviewedAt = 80_000_000;
			reviewedTwice.propositions.p1.version += 2;
			reviewedTwice.reviews.push({ id: "rev-2", propositionId: "p1", cueId: "c1", rating: 4, at: 80_000_000, after });

			const merged = mergeFlashcardsJson(JSON.stringify(baseFc()), JSON.stringify(reviewedTwice), JSON.stringify(edited));
			for (const raw of [merged.localResult, merged.portableResult]) {
				const p1 = JSON.parse(raw).propositions.p1;
				assert.equal(p1.cues[0].question, "Updated Q");
				assert.equal(p1.cues[0].answer, "Updated A");
				assert.equal(p1.cues[0].latestRating, 4);
			}
		});

		it("merges different proposition fields edited on separate devices", () => {
			const local = baseFc();
			local.propositions.p1.name = "Renamed card";
			local.propositions.p1.version++;

			const remote = baseFc();
			remote.propositions.p1.statement = "Updated statement";
			remote.propositions.p1.version++;

			const merged = mergeFlashcardsJson(JSON.stringify(baseFc()), JSON.stringify(local), JSON.stringify(remote));
			const p1 = JSON.parse(merged.portableResult).propositions.p1;
			assert.equal(p1.name, "Renamed card");
			assert.equal(p1.statement, "Updated statement");
		});
	});

	describe("C32: refuses to merge or overwrite newer-stamped chat, graph, or settings formats", () => {
		it("mergeChatRecords refuses to rewrite a chat stamped newer than this plugin understands", () => {
			const v2 = JSON.stringify({ id: "c1", title: "T", version: 2, messages: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] });
			const v3 = JSON.stringify({ id: "c1", title: "T", version: 3, futureField: { keep: true }, messages: [{ id: "m1" }, { id: "m2" }] });
			assert.throws(() => mergeChatRecords(v2, v3, "Laptop"), /Update LearnHarness/);
		});

		it("mergeSettingsJson refuses settings stamped newer than this plugin understands", () => {
			const v1 = JSON.stringify({ version: 1, theme: "dark" });
			const v2 = JSON.stringify({ version: 2, theme: "light", futurePref: 42 });
			assert.throws(() => mergeSettingsJson(null, v1, v2), /Update LearnHarness/);
		});

		it("planThreeWaySync refuses remote chats or graph formats newer than local data", () => {
			const local = new Map<string, Buffer>([
				["chats/c1.json", Buffer.from(JSON.stringify({ id: "c1", title: "T", version: 2, messages: [{ id: "m1" }, { id: "m2" }] }))],
				["graph/format.json", Buffer.from(JSON.stringify({ version: 1 }))],
			]);
			const remoteNewChat = new Map<string, Buffer>([
				["chats/c1.json", Buffer.from(JSON.stringify({ id: "c1", title: "T", version: 3, messages: [{ id: "m1" }] }))],
			]);
			assert.throws(() => planThreeWaySync({ base: new Map(), local, remote: remoteNewChat, deviceName: "Laptop" }), /Update LearnHarness/);

			const remoteNewGraph = new Map<string, Buffer>([
				["graph/format.json", Buffer.from(JSON.stringify({ version: 2 }))],
			]);
			assert.throws(() => planThreeWaySync({ base: new Map(), local, remote: remoteNewGraph, deviceName: "Laptop" }), /Update LearnHarness/);
		});
	});

	describe("flashcards delete and review conflicts", () => {
		const fcStore = (decks: Array<{ id: string; name: string; newLimit: number; propositionIds: string[] }>, propositions: Record<string, unknown>, reviews: Array<Record<string, unknown>> = [], revision = 1) =>
			JSON.stringify({
				version: 1,
				revision,
				settings: { retention: 0.9, learningSteps: [1, 10], relearningSteps: [10], dayStart: 4, fuzz: false, chunkBudget: 4000, modelOverride: null },
				decks,
				propositions,
				reviews,
				batches: [],
			});
		const freshSched = { state: 0, due: 0, stability: 0, difficulty: 0, elapsedDays: 0, scheduledDays: 0, reps: 0, lapses: 0, learningStep: 0, lastReview: null as number | null };
		const reviewedSched = { state: 2, due: 90_000_000, stability: 3, difficulty: 4.5, elapsedDays: 0, scheduledDays: 1, reps: 1, lapses: 0, learningStep: 0, lastReview: 1_764_065_000_000 };
		const card = (id: string, schedule = freshSched, version = 1) => ({
			id,
			origin: "manual",
			name: `Card ${id}`,
			statement: "",
			cues: [{ id: `${id}-c1`, question: `Question ${id}?`, answer: `Answer ${id}`, latestRating: null as number | null }],
			schedule,
			firstReviewedAt: null as number | null,
			learningCueId: null as string | null,
			version,
		});
		const orphansOf = (raw: string) => {
			const parsed = JSON.parse(raw) as { decks: Array<{ propositionIds?: string[] }>; propositions: Record<string, unknown> };
			const listed = new Set(parsed.decks.flatMap((d) => d.propositionIds ?? []));
			return Object.keys(parsed.propositions).filter((id) => !listed.has(id)).sort();
		};

		it("keeps a reviewed card in a deck when another device deleted that card", () => {
			const base = fcStore(
				[{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1", "p2"] }],
				{ p1: card("p1"), p2: card("p2") },
			);
			const deleted = fcStore(
				[{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p2"] }],
				{ p2: card("p2") },
				[],
				2,
			);
			const reviewed = fcStore(
				[{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1", "p2"] }],
				{ p1: card("p1", reviewedSched, 2), p2: card("p2") },
				[{ id: "rev-p1", at: 1_764_065_000_000, propositionId: "p1", cueId: "p1-c1", deckIds: ["d1"], rating: 3, after: reviewedSched }],
				2,
			);
			for (const [local, remote] of [[deleted, reviewed], [reviewed, deleted]] as const) {
				const merged = mergeFlashcardsJson(base, local, remote);
				assert.deepEqual(orphansOf(merged.localResult), []);
				assert.deepEqual(orphansOf(merged.portableResult), []);
				const out = JSON.parse(merged.portableResult);
				assert.ok(out.propositions.p1, "reviewed card survives");
				assert.equal(out.reviews.length, 1);
			}
			const plan = planThreeWaySync({
				base: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(base)]]),
				local: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(deleted)]]),
				remote: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(reviewed)]]),
				deviceName: "Laptop",
			});
			assert.deepEqual(orphansOf(plan.localWrites.get("core-plugin-data/flashcards/flashcards.json")!.toString("utf8")), []);
			assert.deepEqual(orphansOf(plan.remoteWrites.get("core-plugin-data/flashcards/flashcards.json")!.toString("utf8")), []);
		});

		it("keeps a reviewed card in its deck without resurrecting unreviewed deleted siblings when the whole deck was deleted", () => {
			const base = fcStore(
				[
					{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1", "p2"] },
					{ id: "d2", name: "Algebra", newLimit: 20, propositionIds: ["p3"] },
				],
				{ p1: card("p1"), p2: card("p2"), p3: card("p3") },
			);
			const deletedDeck = fcStore(
				[{ id: "d2", name: "Algebra", newLimit: 20, propositionIds: ["p3"] }],
				{ p3: card("p3") },
				[],
				2,
			);
			const reviewed = fcStore(
				[
					{ id: "d1", name: "Calculus", newLimit: 20, propositionIds: ["p1", "p2"] },
					{ id: "d2", name: "Algebra", newLimit: 20, propositionIds: ["p3"] },
				],
				{ p1: card("p1", reviewedSched, 2), p2: card("p2"), p3: card("p3") },
				[{ id: "rev-p1", at: 1_764_065_000_000, propositionId: "p1", cueId: "p1-c1", deckIds: ["d1"], rating: 3, after: reviewedSched }],
				2,
			);
			for (const [local, remote] of [[deletedDeck, reviewed], [reviewed, deletedDeck]] as const) {
				const merged = mergeFlashcardsJson(base, local, remote);
				assert.deepEqual(orphansOf(merged.localResult), []);
				assert.deepEqual(orphansOf(merged.portableResult), []);
				const out = JSON.parse(merged.portableResult);
				assert.ok(out.propositions.p1, "reviewed card survives");
				assert.equal(out.propositions.p2, undefined, "unreviewed card stays deleted");
				assert.equal(out.reviews.length, 1);
			}
			const plan = planThreeWaySync({
				base: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(base)]]),
				local: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(deletedDeck)]]),
				remote: new Map([["core-plugin-data/flashcards/flashcards.json", Buffer.from(reviewed)]]),
				deviceName: "Laptop",
			});
			assert.deepEqual(orphansOf(plan.localWrites.get("core-plugin-data/flashcards/flashcards.json")!.toString("utf8")), []);
			assert.deepEqual(orphansOf(plan.remoteWrites.get("core-plugin-data/flashcards/flashcards.json")!.toString("utf8")), []);
		});
	});

	describe("graph node deletion vs link-append lines", () => {
		const n1Create = JSON.stringify({ id: "n_1", name: "Chain rule", statement: "Original statement", aliases: [], createdAt: "2026-11-20T10:00:00.000Z", provenance: [{ chatId: "chat_1", messageId: "m1" }] });
		const n1Link = JSON.stringify({ id: "n_1", name: "Nested derivative", statement: "Link statement", aliases: ["peeling"], createdAt: "2026-11-24T09:00:00.000Z", provenance: [{ chatId: "chat_2", messageId: "m7" }] });
		const n2Create = JSON.stringify({ id: "n_2", name: "Product rule", statement: "f'g + fg'", aliases: [], createdAt: "2026-11-20T10:05:00.000Z", provenance: [{ chatId: "chat_1", messageId: "m2" }] });

		it("keeps a deleted node deleted even when the other device appended a link line for its id", () => {
			const base = `${n1Create}\n${n2Create}\n`;
			const deleted = `${n2Create}\n`;
			const linked = `${n1Create}\n${n2Create}\n${n1Link}\n`;
			for (const [local, remote] of [[deleted, linked], [linked, deleted]] as const) {
				const merged = mergeGraphLedger(base, local, remote);
				const rows = merged.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: string });
				assert.deepEqual(rows.map((r) => r.id), ["n_2"]);
			}
		});

		it("keeps original node identity when a surviving create line had a deleted chat stripped", () => {
			const n1Stripped = JSON.stringify({ id: "n_1", name: "Chain rule", statement: "Original statement", aliases: [], createdAt: "2026-11-20T10:00:00.000Z", provenance: [] });
			const base = `${n1Create}\n${n2Create}\n`;
			const stripped = `${n1Stripped}\n${n2Create}\n`;
			const linked = `${n1Create}\n${n2Create}\n${n1Link}\n`;
			for (const [local, remote] of [[stripped, linked], [linked, stripped]] as const) {
				const merged = mergeGraphLedger(base, local, remote);
				const n1Lines = merged.trim().split("\n").map((l) => JSON.parse(l) as { id: string; name: string }).filter((r) => r.id === "n_1");
				assert.equal(n1Lines.length, 2);
				assert.equal(n1Lines[0]!.name, "Chain rule");
			}
		});
	});
});
