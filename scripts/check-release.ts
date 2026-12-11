/**
 * Check a release ZIP with LearnHarness's own catalog code, then print the
 * catalog entry for the listing request.
 *
 * Usage: tsx scripts/check-release.ts <learnharness-checkout> <zip> [tag]
 *
 * Runs the app's verifyCommunityPluginPackage (the same check Browse → Install
 * runs) and parseCommunityFeed on the entry, so a ZIP that passes here installs.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [appDir, zipPath, tagArg] = process.argv.slice(2);
if (!appDir || !zipPath) {
	console.error("Usage: tsx scripts/check-release.ts <learnharness-checkout> <zip> [tag]");
	process.exit(2);
}

const appModule = (relative: string) => import(pathToFileURL(path.resolve(appDir, relative)).href);
const { verifyCommunityPluginPackage } = await appModule("src/server/community-plugin-package.ts");
const {
	parseCommunityFeed,
	communityReadmeImagePath,
	COMMUNITY_README_MARKDOWN_LIMIT,
	COMMUNITY_README_IMAGE_LIMIT,
	COMMUNITY_README_IMAGE_COUNT,
} = await appModule("src/core/community-catalog.ts");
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

// Browse shows README.md from this exact commit as the store page.
const repository = "SmitMachhi/learnharness-github-sync";
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const readme = { commit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(), path: "README.md" };
const markdown = fs.readFileSync(path.join(repoRoot, readme.path));
if (markdown.length > COMMUNITY_README_MARKDOWN_LIMIT) throw new Error(`README is ${markdown.length} bytes; Browse shows at most ${COMMUNITY_README_MARKDOWN_LIMIT}`);
const imageSources = [...markdown.toString("utf8").matchAll(/!\[[^\]]*\]\(([^)\s]+)[^)]*\)|<img[^>]+src="([^"]+)"/g)].map((m) => m[1] ?? m[2]!);
if (imageSources.length > COMMUNITY_README_IMAGE_COUNT) throw new Error(`README has ${imageSources.length} images; Browse shows at most ${COMMUNITY_README_IMAGE_COUNT}`);
for (const source of imageSources) {
	const imagePath: string | undefined = communityReadmeImagePath(repository, readme, source);
	if (!imagePath) throw new Error(`Browse cannot show README image ${source}: use one PNG or JPEG path inside this repository`);
	const size = fs.statSync(path.join(repoRoot, imagePath)).size;
	if (size > COMMUNITY_README_IMAGE_LIMIT) throw new Error(`README image ${imagePath} is ${size} bytes; Browse shows at most ${COMMUNITY_README_IMAGE_LIMIT}`);
}

const release = {
	version: manifest.version,
	apiVersion: manifest.apiVersion,
	minAppVersion: manifest.minAppVersion,
	publishedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
	tag: tagArg ?? `v${manifest.version}`,
	asset: path.basename(zipPath),
	sha256: checked.sha256,
	readme,
};
const entry = {
	id: manifest.id,
	name: manifest.name,
	author: manifest.author,
	description: manifest.description,
	repository,
	releases: [release],
};
parseCommunityFeed({ schemaVersion: 1, plugins: [entry] }, ["flashcards", "coding-questions", "drawing-pad", "rich-code-blocks"]);

console.log(`OK ${path.basename(zipPath)}: installs on LearnHarness ${appVersion}`);
console.log(`files: ${[...checked.files.keys()].sort().join(", ")}`);
console.log(`sha256: ${checked.sha256}`);
console.log(JSON.stringify(entry, null, "\t"));
