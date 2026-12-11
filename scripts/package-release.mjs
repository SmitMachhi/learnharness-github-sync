/**
 * Package the built dist/ into release/learnharness-github-sync-v<version>.zip
 * using the official Community plugin layout: github-sync/dist/<files>.
 * Zero external dependencies — uses built-in OS zip tooling (bundled tar.exe
 * on Windows, zip on macOS/Linux) and prints the SHA-256 digest.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const distDir = path.join(root, "dist");
const manifest = JSON.parse(fs.readFileSync(path.join(distDir, "manifest.json"), "utf8"));
const releaseDir = path.join(root, "release");
const stageRoot = path.join(releaseDir, ".stage");
const stagePluginDist = path.join(stageRoot, manifest.id, "dist");
const zipPath = path.join(releaseDir, `learnharness-${manifest.id}-v${manifest.version}.zip`);

fs.rmSync(stageRoot, { recursive: true, force: true });
fs.rmSync(zipPath, { force: true });
fs.mkdirSync(stagePluginDist, { recursive: true });
fs.cpSync(distDir, stagePluginDist, { recursive: true });

try {
	if (process.platform === "win32") {
		// Windows' bundled bsdtar writes "/" paths; Compress-Archive on PowerShell 5.1
		// writes "\", which the LearnHarness installer rejects as an unsafe member name.
		const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
		execFileSync(tar, ["-a", "-c", "-f", zipPath, manifest.id], { cwd: stageRoot, stdio: "inherit" });
	} else {
		execFileSync("zip", ["-r", "-q", zipPath, manifest.id], { cwd: stageRoot, stdio: "inherit" });
	}
} finally {
	fs.rmSync(stageRoot, { recursive: true, force: true });
}

const bytes = fs.readFileSync(zipPath);
const sha256 = createHash("sha256").update(bytes).digest("hex");
console.log(`Packaged: ${zipPath} (${bytes.byteLength} bytes)`);
console.log(`SHA-256:  ${sha256}`);
