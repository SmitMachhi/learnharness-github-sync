/**
 * Check a release ZIP with LearnHarness's own catalog code, then print the
 * catalog entry for the listing request.
 *
 * Usage: tsx scripts/check-release.ts <learnharness-checkout> <zip> [tag]
 *
 * Runs the app's verifyCommunityPluginPackage (the same check Browse → Install
 * runs) and parseCommunityFeed on the entry, so a ZIP that passes here installs.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [appDir, zipPath, tagArg] = process.argv.slice(2);
if (!appDir || !zipPath) {
	console.error("Usage: tsx scripts/check-release.ts <learnharness-checkout> <zip> [tag]");
	process.exit(2);
}

const appModule = (relative: string) => import(pathToFileURL(path.resolve(appDir, relative)).href);
const { verifyCommunityPluginPackage } = await appModule("src/server/community-plugin-package.ts");
const { parseCommunityFeed } = await appModule("src/core/community-catalog.ts");
const appVersion: string = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")).version;

const manifest = JSON.parse(fs.readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const zip = fs.readFileSync(zipPath);
const checked = verifyCommunityPluginPackage(zip, {
	expectedId: manifest.id,
	expectedVersion: manifest.version,
	expectedApiVersion: manifest.apiVersion,
	expectedMinAppVersion: manifest.minAppVersion,
	appVersion,
});

const release = {
	version: manifest.version,
	apiVersion: manifest.apiVersion,
	minAppVersion: manifest.minAppVersion,
	publishedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
	tag: tagArg ?? `v${manifest.version}`,
	asset: path.basename(zipPath),
	sha256: checked.sha256,
};
const entry = {
	id: manifest.id,
	name: manifest.name,
	author: manifest.author,
	description: manifest.description,
	repository: "SmitMachhi/learnharness-github-sync",
	releases: [release],
};
parseCommunityFeed({ schemaVersion: 1, plugins: [entry] }, ["flashcards", "coding-questions", "drawing-pad", "rich-code-blocks"]);

console.log(`OK ${path.basename(zipPath)}: installs on LearnHarness ${appVersion}`);
console.log(`files: ${[...checked.files.keys()].sort().join(", ")}`);
console.log(`sha256: ${checked.sha256}`);
console.log(JSON.stringify(entry, null, "\t"));
