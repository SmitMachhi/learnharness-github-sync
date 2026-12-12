/**
 * C47: credentials.json atomic-write temp files must match LearnHarness host's
 * PLUGIN_CREDENTIAL guard (`.credentials.json-<uuid>.tmp`) and stale credential
 * temp files must be cleaned up on startup and disconnect.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fsDefault from "node:fs";
import * as fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { createLoadedCopies, createSyncController } from "../src/backend.ts";

// Exact regex from LearnHarness host app/src/agent/tools/fs-shared.ts (PLUGIN_CREDENTIAL).
const HOST_PLUGIN_CREDENTIAL = /^(?:credentials\.json|\.credentials\.json-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp)$/i;

const fakeGitHub = (async () => new Response(JSON.stringify({ login: "alice" }), {
	status: 200,
	headers: { "Content-Type": "application/json" },
})) as typeof fetch;

describe("C47: credentials temp file matches host secret-file guard", () => {
	it("writes credentials through a temp filename covered by PLUGIN_CREDENTIAL", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cred-tmp-"));
		const learningDir = path.join(root, "learning");
		const dataDir = path.join(root, "plugins", "github-sync", "data");
		fs.mkdirSync(learningDir, { recursive: true });
		fs.mkdirSync(dataDir, { recursive: true });

		const seenTemps: string[] = [];
		const realRename = fsDefault.renameSync;
		fsDefault.renameSync = ((src: fs.PathLike, dest: fs.PathLike) => {
			if (path.basename(String(dest)) === "credentials.json") {
				seenTemps.push(path.basename(String(src)));
			}
			return realRename(src, dest);
		}) as typeof fsDefault.renameSync;
		syncBuiltinESMExports();

		try {
			const ctrl = createSyncController({
				learningDirectory: learningDir,
				dataDirectory: dataDir,
				dataFormats: { chat: 2, graph: 1, settings: 1 },
				loadedCopies: createLoadedCopies(),
				fetchImpl: fakeGitHub,
			});
			await ctrl.connectPat("github_pat_fake_test_token");
			assert.equal(seenTemps.length, 1);
			assert.match(
				seenTemps[0]!,
				HOST_PLUGIN_CREDENTIAL,
				`temp filename ${seenTemps[0]} is not covered by host PLUGIN_CREDENTIAL guard`,
			);
		} finally {
			fsDefault.renameSync = realRename;
			syncBuiltinESMExports();
			fs.rmSync(root, { recursive: true, force: true });
		}
	});

	it("sweeps leftover credential temp files on startup and disconnect", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "lh-cred-sweep-"));
		const learningDir = path.join(root, "learning");
		const dataDir = path.join(root, "plugins", "github-sync", "data");
		fs.mkdirSync(learningDir, { recursive: true });
		fs.mkdirSync(dataDir, { recursive: true });

		const legacyTmp = path.join(dataDir, `credentials.json.${randomUUID()}.tmp`);
		const guardedTmp = path.join(dataDir, `.credentials.json-${randomUUID()}.tmp`);
		const unrelated = path.join(dataDir, "state.json");
		fs.writeFileSync(legacyTmp, JSON.stringify({ token: "github_pat_stale" }));
		fs.writeFileSync(guardedTmp, JSON.stringify({ token: "github_pat_stale" }));
		fs.writeFileSync(unrelated, "{}\n");

		try {
			const ctrl = createSyncController({
				learningDirectory: learningDir,
				dataDirectory: dataDir,
				dataFormats: { chat: 2, graph: 1, settings: 1 },
				loadedCopies: createLoadedCopies(),
				fetchImpl: fakeGitHub,
			});
			assert.equal(fs.existsSync(legacyTmp), false, "legacy unguarded temp is swept on startup");
			assert.equal(fs.existsSync(guardedTmp), false, "guarded temp is swept on startup");
			assert.equal(fs.existsSync(unrelated), true, "ordinary state file is untouched");

			await ctrl.connectPat("github_pat_fake_test_token");
			const extraTmp = path.join(dataDir, `.credentials.json-${randomUUID()}.tmp`);
			fs.writeFileSync(extraTmp, JSON.stringify({ token: "github_pat_stale" }));
			ctrl.disconnect();
			assert.equal(fs.existsSync(extraTmp), false, "leftover credential temp is swept on disconnect");
		} finally {
			fs.rmSync(root, { recursive: true, force: true });
		}
	});
});
