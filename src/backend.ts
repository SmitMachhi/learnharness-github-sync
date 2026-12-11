/**
 * LearnHarness GitHub Sync backend orchestrator & lifecycle hooks.
 *
 * Usage:
 *   - Exports beforeQuit and activate for the LearnHarness plugin host.
 *   - createSyncController(deps) contains all logic with zero module-level mutable
 *     state so unit and 3-device chaos tests can drive it deterministically.
 *
 * Honest limits:
 *   - Credentials live in <dataDirectory>/credentials.json (0o600), excluded from
 *     sync and never returned to the frontend. Follow PR #768 host hiding rules.
 *   - When optional encryption is enabled, file contents are encrypted locally with
 *     AES-256-GCM (file paths bound as AAD); file paths and sizes remain visible on GitHub.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { PluginBackendContext } from "learnharness-plugin-api";

/** Optional host lifecycle primitives (used automatically when LearnHarness exposes ctx.host; degrades cleanly on stock v0.7.0). */
export interface PluginDataFormats {
	readonly chat: number;
	readonly graph: number;
	readonly settings: number;
}

export interface PluginHostHold {
	readonly signal: AbortSignal;
	release(): void;
}

export interface PluginHostControl {
	readonly dataFormats: PluginDataFormats;
	acquireHold(reason: string): PluginHostHold | null;
	onIdle(listener: () => void): () => void;
	notifyDataChanged?(changedPaths?: readonly string[]): void;
}

export interface PluginLifecycleContext {
	readonly learningDirectory: string;
	readonly dataDirectory: string;
	readonly dataFormats: PluginDataFormats;
	readonly signal: AbortSignal;
}
import {
	createGitHubClient,
	GitHubApiError,
	parseRepoFullName,
	type DeviceCodeStart,
	type FetchLike,
} from "./github.ts";
import {
	assertCompatibleManifest,
	createEncryptionMeta,
	CURRENT_MANIFEST_VERSION,
	decryptPayload,
	detectCaseCollisions,
	encryptPayload,
	extractPortableSettings,
	isAllowedSyncPath,
	isChatPath,
	isForeignRepo,
	isJobAwaitingDelivery,
	isJobPath,
	isPluginDataPath,
	LOAD_ONCE_PATHS,
	isSettledJobContent,
	MAX_BLOB_BYTES,
	normalizeRelPath,
	parseSyncManifest,
	planThreeWaySync,
	scanSecretWarnings,
	sha256Hex,
	stripFlashcardsLocalModel,
	SYNC_MANIFEST_KIND,
	SYNC_MANIFEST_PATH,
	validateSyncContent,
	verifyKeyMatchesMeta,
	verifyPassphrase,
	type EncryptionMeta,
	type ResolutionNote,
	type SyncManifest,
} from "./merge.ts";

export interface SyncRepoConfig {
	readonly owner: string;
	readonly repo: string;
	readonly branch: string;
}

export interface SessionFreshness {
	readonly messageCount: number;
	readonly lastMessageId?: string;
}

export interface SyncState {
	readonly deviceName: string;
	readonly clientId: string;
	readonly autoSync: boolean;
	readonly pollIntervalSec: number;
	readonly repo: SyncRepoConfig | null;
	readonly userLogin: string | null;
	readonly authMethod: "device" | "pat" | null;
	readonly encryptionEnabled: boolean;
	readonly encryptionLocked: boolean;
	readonly encryptionMismatch: boolean;
	readonly remoteHeadSha: string | null;
	readonly remoteEtag: string | null;
	readonly remoteAhead: boolean;
	readonly lastSyncAt: string | null;
	readonly lastError: string | null;
	readonly lastWarnings: string[];
	readonly lastResolutions: ResolutionNote[];
	readonly sessionFreshness: Record<string, SessionFreshness>;
}

interface StoredCredentials {
	token?: string;
	/** Base64-encoded 32-byte derived encryption key (0o600 local only; never uploaded). */
	encryptionKey?: string;
	/** A new key saved before the push that starts using it, promoted once GitHub has it.
	 *  If the app stops between the two, the next sync promotes it instead of locking. */
	pendingEncryptionKey?: string;
}

interface StoredBaseMeta {
	repoKey: string;
	commitSha: string | null;
	encryption?: EncryptionMeta;
	/** path -> { sha256, remoteBlobSha } */
	files: Record<string, { sha256: string; remoteBlobSha?: string }>;
}

export interface SyncRunResult {
	readonly status: "synced" | "up-to-date" | "locked" | "busy" | "cancelled";
	readonly message: string;
	readonly changedLocal: boolean;
	readonly changedRemote: boolean;
	readonly touchesPluginData: boolean;
	readonly resolutions: ResolutionNote[];
	readonly warnings: string[];
	/** True when GitHub's changes still wait to land here because the app got busy. */
	readonly deferred?: boolean;
}

/** Runs `attempt` once no `poke` has arrived for `delayMs`, and again after the same
 *  delay while it answers "retry". Used to sync on quiet moments without host hooks. */
export function createQuietScheduler(delayMs: number, attempt: () => Promise<"done" | "retry">) {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;
	const arm = () => {
		if (disposed) return;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = undefined;
			void attempt().then((next) => { if (next === "retry") arm(); }, () => { /* error recorded in state */ });
		}, delayMs);
		if (typeof timer === "object" && "unref" in timer) timer.unref();
	};
	return {
		poke: arm,
		dispose() {
			disposed = true;
			if (timer) clearTimeout(timer);
		},
	};
}

export interface FileStat {
	readonly mtimeMs: number;
	readonly size: number;
}

/** Finds files that changed on disk without any event. Other plugins (Flashcards, plugin settings)
 *  save their own files and tell nobody. The state when the watch starts is the baseline.
 *  `changed()` answers true once for each change. `reset(paths)` takes the current state of those
 *  files (all files without paths) as the baseline, for changes that sync made itself.
 *  Unreadable files count as missing. */
export function createFileChangeWatch(paths: readonly string[], stat: (file: string) => FileStat | null) {
	const signatureOf = (file: string): string => {
		try {
			const found = stat(file);
			return found ? `${found.mtimeMs}:${found.size}` : "missing";
		} catch {
			return "missing";
		}
	};
	const seen = new Map<string, string>(paths.map((file) => [file, signatureOf(file)]));
	return {
		changed(): boolean {
			let any = false;
			for (const file of paths) {
				const now = signatureOf(file);
				if (now === seen.get(file)) continue;
				seen.set(file, now);
				any = true;
			}
			return any;
		},
		reset(only?: readonly string[]): void {
			for (const file of only ?? paths) {
				if (seen.has(file)) seen.set(file, signatureOf(file));
			}
		},
	};
}

export interface SyncControllerDeps {
	readonly learningDirectory: string;
	readonly dataDirectory: string;
	readonly dataFormats: PluginDataFormats;
	readonly deviceName?: string;
	readonly host?: PluginHostControl;
	/** Without host: true while no lesson runs. Enables the stock-app write guard. */
	readonly isIdleFallback?: () => boolean;
	/** Without host: count of app events seen so far. Any change during one sync means the app moved. */
	readonly appActivity?: () => number;
	readonly fetchImpl?: FetchLike;
	readonly apiBase?: string;
	readonly oauthBase?: string;
	readonly now?: () => Date;
	readonly onStateChange?: (status: PublicSyncStatus) => void;
	readonly makeChatId?: () => string;
	/** What plugins that read their file once at start hold in memory in this app process. */
	readonly loadedCopies?: LoadedCopies;
	/** Files that sync wrote or deleted in the learning folder, called as the sync ends. Lets the
	 *  file watch count those changes as its own, so they never start another sync. */
	readonly onLocalFilesWritten?: (paths: readonly string[]) => void;
}

/**
 * Flashcards and the plugin settings files are read once when the app starts and saved
 * whole from memory. Without host hooks nothing tells them sync rewrote the file, so their
 * next save writes the copy they loaded. Per path, `loaded` is that copy (null: no file)
 * and `written` is what sync last wrote there (null: deleted) in this app process.
 */
export interface LoadedCopies {
	readonly loaded: Map<string, Buffer | null>;
	readonly written: Map<string, Buffer | null>;
}

export function createLoadedCopies(): LoadedCopies {
	return { loaded: new Map(), written: new Map() };
}

/** Kept on the Node process, so it outlives a reload of this plugin and ends when the app quits. */
function processLoadedCopies(learningDirectory: string): LoadedCopies {
	const key = Symbol.for("learnharness-github-sync.loaded-copies");
	const all = ((globalThis as Record<symbol, unknown>)[key] ??= new Map<string, LoadedCopies>()) as Map<string, LoadedCopies>;
	const dir = path.resolve(learningDirectory);
	let copies = all.get(dir);
	if (!copies) all.set(dir, (copies = createLoadedCopies()));
	return copies;
}

export interface PublicSyncStatus extends SyncState {
	readonly connected: boolean;
	readonly busy: boolean;
	readonly hostHooksAvailable: boolean;
	/** Sync changed files that a running plugin only reads at start: restart to see them. */
	readonly restartToSeePluginData: boolean;
	/** ISO time when sync last wrote or deleted files in the learning folder. Null until that
	 *  happens since this backend started. Windows loaded before it may still show the old files. */
	readonly lastLocalChangeAt: string | null;
	readonly pendingDeviceFlow: Pick<DeviceCodeStart, "userCode" | "verificationUri" | "interval"> | null;
}

const DEFAULT_POLL_SEC = 60;
const MAX_CAS_RETRIES = 3;
const DEFAULT_DATA_FORMATS: PluginDataFormats = { chat: 2, graph: 1, settings: 1 };

function renameWithRetry(src: string, dest: string): void {
	const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
	for (let attempt = 0; attempt < 5; attempt++) {
		try {
			fs.renameSync(src, dest);
			return;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (attempt < 4 && code && retryCodes.has(code)) {
				const until = Date.now() + 25 * (attempt + 1);
				while (Date.now() < until) { /* yield */ }
				continue;
			}
			throw error;
		}
	}
}

function atomicWriteFile(file: string, content: Buffer | string, mode?: number): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.${randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tmp, "wx", mode ?? 0o644);
		fs.writeFileSync(fd, content);
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		renameWithRetry(tmp, file);
	} finally {
		if (fd !== undefined) fs.closeSync(fd);
		try { fs.unlinkSync(tmp); } catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
	}
}

function writeDurableFile(file: string, content: Buffer | string, mode = 0o644): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const fd = fs.openSync(file, "w", mode);
	try {
		fs.writeFileSync(fd, content);
		fs.fsyncSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

function readJsonOrNull<T>(file: string, opts: { ignoreCorrupt?: boolean } = {}): T | null {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		return JSON.parse(raw) as T;
	} catch (error) {
		if (opts.ignoreCorrupt) return null;
		throw new Error(`Corrupt sync file ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`);
	}
}

function repoKeyOf(repo: SyncRepoConfig): string {
	return `${repo.owner}/${repo.repo}@${repo.branch}`.replace(/[^A-Za-z0-9._@-]+/g, "_");
}

function defaultDeviceName(): string {
	return os.hostname().split(".")[0] || "this-device";
}

function extractChatFreshness(raw: Buffer): SessionFreshness | null {
	try {
		const parsed = JSON.parse(raw.toString("utf8")) as { messages?: Array<{ id?: string }> };
		if (!Array.isArray(parsed.messages)) return null;
		const last = parsed.messages.at(-1);
		return {
			messageCount: parsed.messages.length,
			...(typeof last?.id === "string" ? { lastMessageId: last.id } : {}),
		};
	} catch {
		return null;
	}
}

/** Collect all allowlisted files from learningDirectory, skipping symlinks, running jobs, and damaged files safely. */
function readLocalSnapshot(learningDir: string): { files: Map<string, Buffer>; warnings: string[]; skippedPaths: Set<string>; waitingJobPaths: Set<string> } {
	const files = new Map<string, Buffer>();
	const warnings: string[] = [];
	const skippedPaths = new Set<string>();
	/** Job results still waiting for their chat: held back on purpose, not unreadable. */
	const waitingJobPaths = new Set<string>();

	function walk(absDir: string, relPrefix: string) {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
		catch { return; }
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			const rel = normalizeRelPath(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
			if (!rel) continue;
			const abs = path.join(absDir, entry.name);
			if (entry.isDirectory()) {
				if (!relPrefix && !["chats", "jobs", "graph", "prompts", "themes", "core-plugin-data"].includes(entry.name)) {
					continue;
				}
				if (rel === "core-plugin-data/coding-questions/test-runs") continue;
				walk(abs, rel);
				continue;
			}
			if (!entry.isFile() || !isAllowedSyncPath(rel)) continue;
			const stat = fs.lstatSync(abs);
			if (stat.size > MAX_BLOB_BYTES) {
				warnings.push(`${rel} exceeds ${Math.round(MAX_BLOB_BYTES / (1024 * 1024))} MiB and was skipped.`);
				skippedPaths.add(rel);
				continue;
			}
			const buf = fs.readFileSync(abs);
			const validationErr = validateSyncContent(rel, buf);
			if (validationErr) {
				warnings.push(`Skipped damaged local file (${validationErr}).`);
				skippedPaths.add(rel);
				continue;
			}
			if (isJobPath(rel) && !isSettledJobContent(buf.toString("utf8"))) {
				skippedPaths.add(rel);
				if (isJobAwaitingDelivery(buf.toString("utf8"))) waitingJobPaths.add(rel);
				continue;
			}
			files.set(rel, buf);
		}
	}

	walk(learningDir, "");
	const collisions = detectCaseCollisions(files.keys());
	if (collisions.length > 0) {
		throw new Error(`Case-colliding filenames cannot be synced safely: ${collisions.join(", ")}`);
	}
	return { files, warnings, skippedPaths, waitingJobPaths };
}

function toPortableUpload(rel: string, buf: Buffer): Buffer {
	if (rel === "settings.json") {
		const parsed = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
		return Buffer.from(`${JSON.stringify(extractPortableSettings(parsed), null, "\t")}\n`);
	}
	if (rel === "core-plugin-data/flashcards/flashcards.json") {
		return Buffer.from(stripFlashcardsLocalModel(buf.toString("utf8")));
	}
	return buf;
}

function scanPortableSecretWarnings(localFiles: ReadonlyMap<string, Buffer>): string[] {
	const portableForScan = new Map<string, Buffer>();
	for (const [rel, buf] of localFiles) {
		if (rel === "settings.json") {
			portableForScan.set(rel, toPortableUpload(rel, buf));
		} else if (rel.startsWith("prompts/")) {
			portableForScan.set(rel, buf);
		}
	}
	return scanSecretWarnings(portableForScan);
}

/** GitHub App client IDs start with "Iv" and omit OAuth scopes so single-repo installation permissions apply. */
function deviceFlowScopeForClientId(clientId: string): string | undefined {
	return /^Iv/i.test(clientId.trim()) ? undefined : "repo";
}

/** Which controller is syncing each data folder. A controller left over from before the
 *  plugin was turned off and on again may still be finishing; the new one waits for it. */
const syncOwners = new Map<string, symbol>();

export function createSyncController(deps: SyncControllerDeps) {
	const stateFile = path.join(deps.dataDirectory, "state.json");
	const credFile = path.join(deps.dataDirectory, "credentials.json");
	const baseRoot = path.join(deps.dataDirectory, "base");
	const now = deps.now ?? (() => new Date());
	// With host hooks the app tells plugins to reload, so their memory always matches the file.
	const copies = deps.host ? null : (deps.loadedCopies ?? processLoadedCopies(deps.learningDirectory));

	let running = false;
	// Kept in memory only, so it resets when this backend restarts. After the app restarts, the
	// new window loads later than any earlier write, so nothing is lost. If only this plugin
	// restarts while the window stays open, the label drops early. Storing the time would fix that.
	let lastLocalChangeAt: string | null = null;
	const controllerId = Symbol("github-sync-controller");
	// Bumped by clearNotes, so a sync that was running when the notes were cleared keeps them cleared.
	let notesClearedGeneration = 0;
	let activeCancelController: AbortController | null = null;
	let pendingDevice: (DeviceCodeStart & { clientId: string }) | null = null;
	let pollInFlight: Promise<
		| { status: "authorized"; userLogin: string }
		| { status: "pending"; interval?: number }
		| { status: "expired" }
		| { status: "denied" }
	> | null = null;

	function defaultState(): SyncState {
		return {
			deviceName: deps.deviceName ?? defaultDeviceName(),
			clientId: process.env.LH_GITHUB_CLIENT_ID ?? "",
			autoSync: true,
			pollIntervalSec: DEFAULT_POLL_SEC,
			repo: null,
			userLogin: null,
			authMethod: null,
			encryptionEnabled: false,
			encryptionLocked: false,
			encryptionMismatch: false,
			remoteHeadSha: null,
			remoteEtag: null,
			remoteAhead: false,
			lastSyncAt: null,
			lastError: null,
			lastWarnings: [],
			lastResolutions: [],
			sessionFreshness: {},
		};
	}

	function readState(): SyncState {
		const saved = readJsonOrNull<Partial<SyncState>>(stateFile);
		return { ...defaultState(), ...(saved ?? {}) };
	}

	function writeState(patch: Partial<SyncState>): SyncState {
		const next = { ...readState(), ...patch };
		atomicWriteFile(stateFile, `${JSON.stringify(next, null, "\t")}\n`, 0o600);
		deps.onStateChange?.(buildStatus(next));
		return next;
	}

	/** Repo and key changes mid-sync would mix two repos' data. Ask to wait instead. */
	function assertNotSyncing(): void {
		const owner = syncOwners.get(deps.dataDirectory);
		if (running || (owner !== undefined && owner !== controllerId)) {
			throw new Error("A sync is running. Wait for it to finish or cancel it, then try again.");
		}
	}

	function readCreds(): StoredCredentials {
		return readJsonOrNull<StoredCredentials>(credFile) ?? {};
	}

	function writeCreds(patch: Partial<StoredCredentials>): void {
		const next = { ...readCreds(), ...patch };
		if (next.token === undefined) delete next.token;
		if (next.encryptionKey === undefined) delete next.encryptionKey;
		if (next.pendingEncryptionKey === undefined) delete next.pendingEncryptionKey;
		atomicWriteFile(credFile, `${JSON.stringify(next, null, "\t")}\n`, 0o600);
	}

	function clientFor(token?: string) {
		return createGitHubClient({
			token,
			apiBase: deps.apiBase,
			oauthBase: deps.oauthBase,
			fetchImpl: deps.fetchImpl,
		});
	}

	function buildStatus(state = readState()): PublicSyncStatus {
		const creds = readCreds();
		return {
			...state,
			connected: Boolean(creds.token),
			busy: running,
			hostHooksAvailable: Boolean(deps.host),
			restartToSeePluginData: Boolean(copies && copies.written.size > 0),
			lastLocalChangeAt,
			pendingDeviceFlow: pendingDevice
				? { userCode: pendingDevice.userCode, verificationUri: pendingDevice.verificationUri, interval: pendingDevice.interval }
				: null,
		};
	}

	function baseDirFor(repo: SyncRepoConfig): string {
		return path.join(baseRoot, repoKeyOf(repo));
	}

	function loadBase(repo: SyncRepoConfig): { meta: StoredBaseMeta; files: Map<string, Buffer>; integrityOk: boolean } {
		const dir = baseDirFor(repo);
		const pointer = readJsonOrNull<{ snapshotId?: string }>(path.join(dir, "current.json"), { ignoreCorrupt: true });
		const snapDir = pointer?.snapshotId ? path.join(dir, "snapshots", pointer.snapshotId) : dir;
		const meta = readJsonOrNull<StoredBaseMeta>(path.join(snapDir, "meta.json"), { ignoreCorrupt: true });
		const files = new Map<string, Buffer>();
		if (!meta || meta.repoKey !== repoKeyOf(repo)) {
			return { meta: { repoKey: repoKeyOf(repo), commitSha: null, files: {} }, files, integrityOk: true };
		}
		let integrityOk = true;
		for (const [rel, entry] of Object.entries(meta.files)) {
			const safe = normalizeRelPath(rel);
			if (!safe) {
				integrityOk = false;
				continue;
			}
			const filePath = path.join(snapDir, "files", ...safe.split("/"));
			try {
				const buf = fs.readFileSync(filePath);
				if (entry?.sha256 && sha256Hex(buf) !== entry.sha256) {
					// Corrupt base snapshot file: ignore it and re-fetch remote blob cleanly.
					integrityOk = false;
					continue;
				}
				files.set(safe, buf);
			} catch {
				integrityOk = false;
			}
		}
		return { meta, files, integrityOk };
	}

	function saveBase(
		repo: SyncRepoConfig,
		commitSha: string,
		baseFiles: ReadonlyMap<string, Buffer>,
		remoteShas: ReadonlyMap<string, string>,
		encryption?: EncryptionMeta,
	): void {
		const dir = baseDirFor(repo);
		const snapshotsDir = path.join(dir, "snapshots");
		const snapshotId = randomUUID();
		const snapDir = path.join(snapshotsDir, snapshotId);
		fs.mkdirSync(path.join(snapDir, "files"), { recursive: true });
		const metaFiles: StoredBaseMeta["files"] = {};
		for (const [rel, buf] of baseFiles) {
			const dest = path.join(snapDir, "files", ...rel.split("/"));
			writeDurableFile(dest, buf);
			metaFiles[rel] = { sha256: sha256Hex(buf), ...(remoteShas.has(rel) ? { remoteBlobSha: remoteShas.get(rel) } : {}) };
		}
		const meta: StoredBaseMeta = {
			repoKey: repoKeyOf(repo),
			commitSha,
			...(encryption ? { encryption } : {}),
			files: metaFiles,
		};
		atomicWriteFile(path.join(snapDir, "meta.json"), JSON.stringify(meta, null, "\t"));
		atomicWriteFile(path.join(dir, "current.json"), JSON.stringify({ snapshotId }));
		try {
			for (const entry of fs.readdirSync(snapshotsDir)) {
				if (entry !== snapshotId) fs.rmSync(path.join(snapshotsDir, entry), { recursive: true, force: true });
			}
		} catch { /* ignore transient Windows locks */ }
	}

	function savePrelinkBackup(localFiles: ReadonlyMap<string, Buffer>): void {
		if (localFiles.size === 0) return;
		const stamp = now().toISOString().replace(/[:.]/g, "-");
		const backupDir = path.join(deps.dataDirectory, "backups", `prelink-${stamp}`);
		for (const [rel, buf] of localFiles) {
			const dest = path.join(backupDir, ...rel.split("/"));
			writeDurableFile(dest, buf);
		}
	}

	/** Stock LearnHarness gives plugins no write hold, so sync checks for itself: no lesson
	 *  running (isIdleFallback) and no job file still running. Background jobs do not mark
	 *  their lesson busy, yet they write that lesson's chat when they finish. */
	function stockAppIdle(): boolean {
		if (deps.isIdleFallback && !deps.isIdleFallback()) return false;
		const jobsDir = path.join(deps.learningDirectory, "jobs");
		let names: string[];
		try { names = fs.readdirSync(jobsDir); } catch { return true; }
		for (const name of names) {
			if (!name.endsWith(".json")) continue;
			try {
				const job = JSON.parse(fs.readFileSync(path.join(jobsDir, name), "utf8")) as { status?: unknown };
				if (job.status === "running") return false;
			} catch { /* half-written or removed job: the next check sees it settled */ }
		}
		return true;
	}

	/** Paths whose bytes on disk differ from the scan (written, created or removed since). */
	function filesChangedSince(scanned: ReadonlyMap<string, Buffer>, rels: Iterable<string>): Set<string> {
		const moved = new Set<string>();
		for (const rel of rels) {
			let current: Buffer | undefined;
			try { current = fs.readFileSync(path.join(deps.learningDirectory, ...rel.split("/"))); }
			catch (error) {
				// A path under a plain file cannot exist: Windows reports ENOENT for it, Linux and macOS ENOTDIR.
				const code = (error as NodeJS.ErrnoException).code;
				if (code !== "ENOENT" && code !== "ENOTDIR") { moved.add(rel); continue; }
			}
			const before = scanned.get(rel);
			if (before === undefined ? current !== undefined : current === undefined || !before.equals(current)) moved.add(rel);
		}
		return moved;
	}

	/** Stage every local write, verify SHA-256 + JSON validity, then swap atomically.
	 *  `applied` collects each path as it lands, so a partial failure still reports them. */
	function applyLocalChangesStaged(writes: ReadonlyMap<string, Buffer>, deletes: ReadonlySet<string>, applied: string[] = []): void {
		if (writes.size === 0 && deletes.size === 0) return;
		const stagingDir = path.join(deps.dataDirectory, "staging", randomUUID());
		fs.mkdirSync(stagingDir, { recursive: true });
		try {
			const staged: Array<{ rel: string; stagePath: string; targetPath: string; expectedHash: string }> = [];
			for (const [rel, buf] of writes) {
				const err = validateSyncContent(rel, buf);
				if (err) throw new Error(`Refusing to apply invalid remote file: ${err}`);
				const stagePath = path.join(stagingDir, ...rel.split("/"));
				writeDurableFile(stagePath, buf);
				const written = fs.readFileSync(stagePath);
				const expectedHash = sha256Hex(buf);
				if (sha256Hex(written) !== expectedHash) {
					throw new Error(`Staging verification failed for ${rel}`);
				}
				staged.push({
					rel,
					stagePath,
					targetPath: path.join(deps.learningDirectory, ...rel.split("/")),
					expectedHash,
				});
			}
			for (const item of staged) {
				fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
				const content = fs.readFileSync(item.stagePath);
				atomicWriteFile(item.targetPath, content);
				applied.push(item.rel);
			}
			for (const rel of deletes) {
				const target = path.join(deps.learningDirectory, ...rel.split("/"));
				try { fs.unlinkSync(target); } catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
				}
				applied.push(rel);
			}
		} finally {
			fs.rmSync(stagingDir, { recursive: true, force: true });
		}
	}

	async function runSyncCore(options: {
		signal?: AbortSignal;
		skipHold?: boolean;
		initialEncryption?: { meta: EncryptionMeta; key: Buffer };
		orphanReset?: { encryption?: EncryptionMeta; key?: Buffer; expectedHeadSha?: string | null };
		/** Bring GitHub's changes here but push nothing: used right before turning encryption on,
		 *  so this device's files never reach GitHub in plain text on the way. */
		pullOnly?: boolean;
	} = {}): Promise<SyncRunResult> {
		const owner = syncOwners.get(deps.dataDirectory);
		if (running || (owner !== undefined && owner !== controllerId)) {
			return { status: "busy", message: "Another sync is already running.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
		}
		const state = readState();
		let creds = readCreds();
		if (!creds.token || !state.repo) {
			throw new Error("Connect GitHub and choose a sync repository first.");
		}
		const repo = state.repo;

		let hold = null as ReturnType<PluginHostControl["acquireHold"]>;
		if (!options.skipHold) {
			if (deps.host) {
				hold = deps.host.acquireHold("GitHub Sync is syncing");
				if (!hold) {
					return { status: "busy", message: "LearnHarness is busy (a lesson, job, or extraction is running).", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
				}
			} else if (deps.isIdleFallback && !stockAppIdle()) {
				return { status: "busy", message: "LearnHarness is busy (a lesson or job is running).", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
			}
		}
		const guardStockWrites = !deps.host && Boolean(deps.isIdleFallback) && !options.skipHold;
		const activityAtStart = deps.appActivity?.();

		running = true;
		syncOwners.set(deps.dataDirectory, controllerId);
		const localCancel = new AbortController();
		activeCancelController = localCancel;
		const notesGeneration = notesClearedGeneration;
		deps.onStateChange?.(buildStatus());
		const signals = [localCancel.signal, ...(hold ? [hold.signal] : []), ...(options.signal ? [options.signal] : [])];
		const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

		const gh = clientFor(creds.token);
		let changedLocalPaths: string[] = [];
		let remoteCommitted = false;
		let deferredLocal = false;
		// Set once GitHub holds this sync's push and cleared once the base is saved. If the
		// sync stops in between, it records what this device pushed from as the base, so the
		// next sync merges later local edits instead of reverting them against a stale base.
		let recordPushedBase: (() => void) | null = null;
		try {
			for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt++) {
				signal?.throwIfAborted();
				const loadedBase = loadBase(repo);
				const canUseEtag =
					attempt === 0 &&
					!options.orphanReset &&
					!options.initialEncryption &&
					loadedBase.integrityOk &&
					Boolean(loadedBase.meta.commitSha) &&
					loadedBase.meta.commitSha === state.remoteHeadSha &&
					Boolean(state.remoteEtag) &&
					!state.encryptionLocked &&
					!state.encryptionMismatch;
				const head = await gh.checkRefHead(
					repo.owner,
					repo.repo,
					repo.branch,
					canUseEtag ? (state.remoteEtag ?? undefined) : undefined,
					signal,
				);

				let remoteFiles = new Map<string, Buffer>();
				let remoteBlobShas = new Map<string, string>();
				let remoteManifest: SyncManifest | null = null;
				let parentSha: string | undefined;
				let baseTreeSha: string | undefined;

				if (head.status === "unchanged" && loadedBase.meta.commitSha) {
					// 0-quota ETag short-circuit: remote tree matches our verified base snapshot verbatim.
					parentSha = loadedBase.meta.commitSha;
					remoteFiles = new Map(loadedBase.files);
					for (const [rel, entry] of Object.entries(loadedBase.meta.files)) {
						if (entry.remoteBlobSha) remoteBlobShas.set(rel, entry.remoteBlobSha);
					}
					if (loadedBase.meta.encryption) {
						remoteManifest = {
							kind: SYNC_MANIFEST_KIND,
							manifestVersion: CURRENT_MANIFEST_VERSION,
							formats: deps.dataFormats,
							encryption: loadedBase.meta.encryption,
							updatedAt: "",
							device: "",
						};
					}
				} else if (head.status === "head" && head.commitSha) {
					parentSha = head.commitSha;
					// A null expectedHeadSha means the branch was empty, so any head now is a peer's push.
					if (options.orphanReset && head.commitSha !== options.orphanReset.expectedHeadSha) {
						throw new Error("Another device pushed to GitHub while updating encryption. Sync again and retry.");
					}
					const tree = await gh.fetchTree(repo.owner, repo.repo, head.commitSha, signal);
					baseTreeSha = tree.treeSha;
					const remotePaths = [...tree.entries.keys()];
					if (isForeignRepo(remotePaths)) {
						throw new Error(`Repository ${repo.owner}/${repo.repo} already has unrelated files and no ${SYNC_MANIFEST_PATH}. Choose an empty repo or one created by LearnHarness.`);
					}
					const manifestEntry = tree.entries.get(SYNC_MANIFEST_PATH);
					if (manifestEntry) {
						const manifestBlobs = await gh.fetchBlobs(repo.owner, repo.repo, [{ path: SYNC_MANIFEST_PATH, sha: manifestEntry.sha }], signal);
						remoteManifest = parseSyncManifest(manifestBlobs.get(SYNC_MANIFEST_PATH)!.toString("utf8"));
						assertCompatibleManifest(remoteManifest, deps.dataFormats);
					}

					let localKey = options.orphanReset?.key ?? (creds.encryptionKey ? Buffer.from(creds.encryptionKey, "base64") : undefined);
					if (remoteManifest?.encryption?.enabled && !options.orphanReset && creds.pendingEncryptionKey &&
						(!localKey || !verifyKeyMatchesMeta(localKey, remoteManifest.encryption))) {
						// The app stopped after pushing with a new key but before saving it as current.
						const pending = Buffer.from(creds.pendingEncryptionKey, "base64");
						if (verifyKeyMatchesMeta(pending, remoteManifest.encryption)) {
							writeCreds({ encryptionKey: creds.pendingEncryptionKey, pendingEncryptionKey: undefined });
							creds = readCreds();
							localKey = pending;
						}
					}
					if (remoteManifest?.encryption?.enabled && !options.orphanReset) {
						if (!localKey || !verifyKeyMatchesMeta(localKey, remoteManifest.encryption)) {
							writeState({ encryptionEnabled: true, encryptionLocked: true, encryptionMismatch: false, lastError: null });
							return { status: "locked", message: "Enter your encryption passphrase to unlock this repository.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
						}
					} else if (!remoteManifest?.encryption?.enabled && state.encryptionEnabled && !options.orphanReset && !options.pullOnly) {
						writeState({ encryptionMismatch: true, lastError: "This repository is now unencrypted on GitHub, while this device expects encryption." });
						throw new Error("This repository is now unencrypted on GitHub, while this device expects encryption.");
					} else if (!remoteManifest?.encryption?.enabled && options.initialEncryption) {
						// Encryption was asked for when linking, but another device pushed unencrypted
						// data first. Never push this device's data unencrypted without asking.
						const message = "Another device put unencrypted data in this repository before encryption was set up. Accept it unencrypted, or enable encryption from Settings.";
						writeState({ encryptionEnabled: true, encryptionMismatch: true, lastError: message });
						throw new Error(message);
					}

					if (!options.orphanReset) {
						const toFetch: Array<{ path: string; sha: string }> = [];
						for (const [rel, entry] of tree.entries) {
							if (rel === SYNC_MANIFEST_PATH || !isAllowedSyncPath(rel)) continue;
							remoteBlobShas.set(rel, entry.sha);
							const cached = loadedBase.meta.files[rel];
							const baseBuf = loadedBase.files.get(rel);
							if (cached?.remoteBlobSha === entry.sha && baseBuf) {
								remoteFiles.set(rel, baseBuf);
							} else {
								toFetch.push({ path: rel, sha: entry.sha });
							}
						}
						if (toFetch.length > 0) {
							const fetched = await gh.fetchBlobs(repo.owner, repo.repo, toFetch, signal);
							for (const [rel, rawBlob] of fetched) {
								if (remoteManifest?.encryption?.enabled) {
									try { remoteFiles.set(rel, decryptPayload(rawBlob, localKey!, rel)); }
									catch {
										writeState({ encryptionEnabled: true, encryptionLocked: true, lastError: "Could not decrypt remote data. Re-enter your encryption passphrase." });
										return { status: "locked", message: "Decryption failed. Check your encryption passphrase.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
									}
								} else {
									remoteFiles.set(rel, rawBlob);
								}
							}
						}
					}
				}

				const { files: localFiles, warnings: scanWarnings, skippedPaths, waitingJobPaths } = readLocalSnapshot(deps.learningDirectory);
				const secretWarnings = scanPortableSecretWarnings(localFiles);

				if (loadedBase.meta.commitSha === null && localFiles.size > 0 && remoteFiles.size > 0 && !options.orphanReset) {
					savePrelinkBackup(localFiles);
				}

				if (options.orphanReset) {
					// The new history holds only files read here, so a skipped file would vanish on every device.
					// A job result waiting for its chat is never on GitHub, so it syncs once delivered instead.
					const unreadable = [...skippedPaths].filter((rel) => !waitingJobPaths.has(rel)).sort();
					if (unreadable.length > 0) {
						const shown = unreadable.slice(0, 5).join(", ");
						const more = unreadable.length > 5 ? ` and ${unreadable.length - 5} more` : "";
						throw new Error(`Encryption was not changed: some files could not be read right now (${shown}${more}). Wait for running work to finish or repair them, then retry.`);
					}
					const encMeta = options.orphanReset.encryption;
					const encKey = options.orphanReset.key;
					const portableBase = new Map<string, Buffer>();
					const uploads = new Map<string, Buffer>();
					for (const [rel, buf] of localFiles) {
						const portable = toPortableUpload(rel, buf);
						portableBase.set(rel, portable);
						uploads.set(rel, encMeta && encKey ? encryptPayload(portable, encKey, rel) : portable);
					}
					const manifestObj: SyncManifest = {
						kind: SYNC_MANIFEST_KIND,
						manifestVersion: CURRENT_MANIFEST_VERSION,
						formats: deps.dataFormats,
						...(encMeta ? { encryption: encMeta } : {}),
						updatedAt: now().toISOString(),
						device: state.deviceName,
					};
					uploads.set(SYNC_MANIFEST_PATH, Buffer.from(`${JSON.stringify(manifestObj, null, "\t")}\n`));
					// commitChanges swaps the branch only if it still points at parentSha, so a peer's push
					// during the upload makes it fail instead of being overwritten.
					let committed: { commitSha: string; treeSha: string };
					try {
						committed = await gh.commitChanges({
							owner: repo.owner,
							repo: repo.repo,
							branch: repo.branch,
							parentSha,
							baseTreeSha,
							uploads,
							deletions: new Set(),
							message: encMeta ? `Enable encryption (${state.deviceName})` : `Disable encryption (${state.deviceName})`,
							orphan: true,
							signal,
						});
					} catch (error) {
						if (error instanceof GitHubApiError && error.kind === "conflict-cas") {
							throw new Error("Another device pushed to GitHub while updating encryption. Sync again and retry.");
						}
						throw error;
					}
					remoteCommitted = true;
					recordPushedBase = () => {
						saveBase(repo, committed.commitSha, portableBase, new Map(), encMeta);
						writeState({ encryptionEnabled: Boolean(encMeta), encryptionMismatch: false, remoteHeadSha: committed.commitSha, remoteEtag: null, remoteAhead: false });
					};
					const freshTree = await gh.fetchTree(repo.owner, repo.repo, committed.commitSha, signal);
					const freshShas = new Map([...freshTree.entries.entries()].map(([p, e]) => [p, e.sha]));
					saveBase(repo, committed.commitSha, portableBase, freshShas, encMeta);
					recordPushedBase = null;
					writeState({
						encryptionEnabled: Boolean(encMeta),
						encryptionLocked: false,
						encryptionMismatch: false,
						remoteHeadSha: committed.commitSha,
						remoteEtag: null,
						remoteAhead: false,
						lastSyncAt: now().toISOString(),
						lastError: null,
						...(notesGeneration === notesClearedGeneration ? { lastWarnings: [...scanWarnings, ...secretWarnings], lastResolutions: [] } : {}),
					});
					return {
						status: "synced",
						message: encMeta ? "Encryption enabled." : "Encryption disabled.",
						changedLocal: false,
						changedRemote: true,
						touchesPluginData: false,
						resolutions: [],
						warnings: [...scanWarnings, ...secretWarnings],
					};
				}

				// Protect skipped damaged/running local files so they are never misread as local deletions.
				const effectiveBase = new Map(loadedBase.files);
				const effectiveRemote = new Map(remoteFiles);
				for (const skipped of skippedPaths) {
					effectiveBase.delete(skipped);
					effectiveRemote.delete(skipped);
				}
				// A plugin that saved over a file this sync wrote saved from the copy it loaded,
				// so its save only means "my edits to that copy": merge it against that copy.
				const savedOverSync = new Set<string>();
				if (copies) {
					for (const rel of LOAD_ONCE_PATHS) {
						if (!copies.written.has(rel) || skippedPaths.has(rel)) continue;
						const local = localFiles.get(rel) ?? null, written = copies.written.get(rel)!;
						if (local === null ? written === null : written !== null && local.equals(written)) continue;
						savedOverSync.add(rel);
						const loaded = copies.loaded.get(rel) ?? null;
						if (loaded) effectiveBase.set(rel, toPortableUpload(rel, loaded));
						else effectiveBase.delete(rel);
					}
				}
				/** After a sync that succeeded: record what each such plugin now holds and what sync wrote. */
				const keepLoadedCopies = (applied: ReadonlySet<string>, writes: ReadonlyMap<string, Buffer>) => {
					if (!copies) return;
					for (const rel of LOAD_ONCE_PATHS) {
						if (skippedPaths.has(rel)) continue;
						// Until sync first writes the file, the plugin holds what is on disk.
						if (savedOverSync.has(rel) || !copies.written.has(rel)) copies.loaded.set(rel, localFiles.get(rel) ?? null);
						if (applied.has(rel)) copies.written.set(rel, writes.get(rel) ?? null);
						else if (savedOverSync.has(rel)) copies.written.delete(rel);
					}
				};

				const plan = planThreeWaySync({
					base: effectiveBase,
					local: localFiles,
					remote: effectiveRemote,
					deviceName: state.deviceName,
					now: now(),
					makeChatId: deps.makeChatId,
				});
				for (const skipped of skippedPaths) {
					const b = loadedBase.files.get(skipped);
					if (b) plan.nextBase.set(skipped, b);
				}

				// Pre-upload encryption applies on an empty repository so commit #1 is already ciphertext.
				const useInitialEncryption = Boolean(options.initialEncryption && !parentSha);
				const doLocal = plan.changedLocal;
				const doRemote = !options.pullOnly && (plan.changedRemote || (!parentSha && (plan.nextBase.size > 0 || useInitialEncryption)));
				if (options.pullOnly && plan.changedRemote) {
					// Nothing is pushed, so the base keeps GitHub's version of each file that would
					// have gone up: the next push (encrypted) still sees this device's change.
					for (const rel of [...plan.remoteWrites.keys(), ...plan.remoteDeletes]) {
						const remote = effectiveRemote.get(rel);
						if (remote) plan.nextBase.set(rel, remote);
						else plan.nextBase.delete(rel);
					}
				}
				const allWarnings = [...scanWarnings, ...secretWarnings, ...plan.warnings];

				if (!doLocal && !doRemote) {
					keepLoadedCopies(new Set(), new Map());
					writeState({
						remoteHeadSha: parentSha ?? state.remoteHeadSha,
						remoteEtag: head.etag ?? state.remoteEtag,
						remoteAhead: false,
						lastSyncAt: now().toISOString(),
						lastError: null,
						...(notesGeneration === notesClearedGeneration ? { lastWarnings: allWarnings } : {}),
					});
					return {
						status: "up-to-date",
						message: "Already up to date.",
						changedLocal: false,
						changedRemote: false,
						touchesPluginData: false,
						resolutions: [],
						warnings: allWarnings,
					};
				}

				const encryptionMeta = useInitialEncryption
					? options.initialEncryption!.meta
					: options.pullOnly
						? remoteManifest?.encryption
						: (remoteManifest?.encryption ?? (state.encryptionEnabled ? loadedBase.meta.encryption : undefined));
				const encKey = useInitialEncryption
					? options.initialEncryption!.key
					: (encryptionMeta && creds.encryptionKey ? Buffer.from(creds.encryptionKey, "base64") : undefined);
				if (encryptionMeta && !encKey) {
					return { status: "locked", message: "Unlock encryption passphrase before pushing.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: allWarnings };
				}

				let finalCommitSha = parentSha ?? "";
				let finalRemoteShas = remoteBlobShas;

				// Step 1: Remote commit FIRST (with CAS retry) so we never half-apply on conflict.
				if (doRemote) {
					if (!baseTreeSha && parentSha) {
						// ETag short-circuit deferred tree lookup until we actually need to push.
						const snap = await gh.fetchTree(repo.owner, repo.repo, parentSha, signal);
						baseTreeSha = snap.treeSha;
					}
					const uploads = new Map<string, Buffer>();
					for (const [rel, buf] of plan.remoteWrites) {
						uploads.set(rel, encryptionMeta && encKey ? encryptPayload(buf, encKey, rel) : buf);
					}
					const manifestObj: SyncManifest = {
						kind: SYNC_MANIFEST_KIND,
						manifestVersion: CURRENT_MANIFEST_VERSION,
						formats: deps.dataFormats,
						...(encryptionMeta ? { encryption: encryptionMeta } : {}),
						updatedAt: now().toISOString(),
						device: state.deviceName,
					};
					uploads.set(SYNC_MANIFEST_PATH, Buffer.from(`${JSON.stringify(manifestObj, null, "\t")}\n`));
					if (useInitialEncryption && encKey) {
						// Kept before the push, so a stop right after it never locks this device out.
						writeCreds({ pendingEncryptionKey: encKey.toString("base64") });
					}
					try {
						const committed = await gh.commitChanges({
							owner: repo.owner,
							repo: repo.repo,
							branch: repo.branch,
							parentSha,
							baseTreeSha,
							uploads,
							deletions: plan.remoteDeletes,
							message: `LearnHarness sync (${state.deviceName})`,
							signal,
						});
						remoteCommitted = true;
						finalCommitSha = committed.commitSha;
						const pushedSha = committed.commitSha;
						recordPushedBase = () => {
							// Files not yet updated here keep what this device had as their base, so the
							// next sync pulls them instead of pushing them back as a revert.
							const applied = new Set(changedLocalPaths);
							const base = new Map(plan.nextBase);
							for (const rel of [...plan.localWrites.keys(), ...plan.localDeletes]) {
								if (applied.has(rel)) continue;
								const scanned = localFiles.get(rel);
								if (scanned) base.set(rel, toPortableUpload(rel, scanned));
								else base.delete(rel);
							}
							// No blob SHAs: the next sync downloads files again instead of trusting a cache.
							saveBase(repo, pushedSha, base, new Map(), encryptionMeta);
							writeState({ remoteHeadSha: pushedSha, remoteEtag: null, remoteAhead: false });
						};
						const freshTree = await gh.fetchTree(repo.owner, repo.repo, committed.commitSha, signal);
						finalRemoteShas = new Map([...freshTree.entries.entries()].map(([p, e]) => [p, e.sha]));
					} catch (error) {
						if (error instanceof GitHubApiError && error.kind === "conflict-cas" && attempt + 1 < MAX_CAS_RETRIES) {
							continue;
						}
						throw error;
					}
				}

				if (useInitialEncryption && encKey) {
					writeCreds({ encryptionKey: encKey.toString("base64"), pendingEncryptionKey: undefined });
				}

				// Preserve prior remoteBlobSha for skipped paths so blob cache is never poisoned.
				const remoteShasForBase = new Map(finalRemoteShas);
				for (const skipped of skippedPaths) {
					const prevSha = loadedBase.meta.files[skipped]?.remoteBlobSha;
					if (prevSha) remoteShasForBase.set(skipped, prevSha);
					else remoteShasForBase.delete(skipped);
				}
				const nextBase = new Map(plan.nextBase);
				let localWrites: ReadonlyMap<string, Buffer> = plan.localWrites;
				let localDeletes: ReadonlySet<string> = plan.localDeletes;

				// Step 2: Apply local writes atomically via staging dir.
				if (doLocal) {
					signal?.throwIfAborted();
					// Without host there is no hold: if any lesson, job or app event started since
					// this sync began, write nothing here now and let the next quiet sync land it.
					const plannedPaths = [...plan.localWrites.keys(), ...plan.localDeletes];
					deferredLocal = guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle());
					if (deferredLocal && !remoteCommitted) {
						return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
					}
					// The hold keeps new app saves out, but one admitted just before it, or a
					// plugin call, can still write after the scan above. Never overwrite it.
					const moved = deferredLocal ? new Set(plannedPaths) : filesChangedSince(localFiles, plannedPaths);
					if (moved.size > 0 && !remoteCommitted) {
						// Nothing was pushed: plan again from what is on disk now.
						if (attempt + 1 < MAX_CAS_RETRIES) continue;
						throw new Error("Files kept changing while syncing. Nothing on this device was overwritten. Sync again.");
					}
					if (moved.size > 0) {
						// GitHub already holds this push. Leave the changed files for the next sync, and
						// record what this device pushed from as their base, so that sync merges the
						// new edit with the remote instead of treating either side as a revert.
						localWrites = new Map([...plan.localWrites].filter(([rel]) => !moved.has(rel)));
						localDeletes = new Set([...plan.localDeletes].filter((rel) => !moved.has(rel)));
						for (const rel of moved) {
							const scanned = localFiles.get(rel);
							if (scanned) nextBase.set(rel, toPortableUpload(rel, scanned));
							else nextBase.delete(rel);
							remoteShasForBase.delete(rel);
						}
					}
					const applied: string[] = [];
					try {
						applyLocalChangesStaged(localWrites, localDeletes, applied);
					} finally {
						// Even a partial apply changed files the app and plugins hold in memory.
						changedLocalPaths = applied;
					}
				}

				// Step 3: Persist updated base manifest.
				saveBase(repo, finalCommitSha, nextBase, remoteShasForBase, encryptionMeta);
				recordPushedBase = null;
				keepLoadedCopies(new Set(changedLocalPaths), localWrites);

				const freshness = { ...state.sessionFreshness };
				for (const [rel, buf] of nextBase) {
					if (!isChatPath(rel)) continue;
					const chatId = rel.slice("chats/".length, -".json".length);
					const info = extractChatFreshness(buf);
					if (info) freshness[chatId] = info;
				}
				for (const rel of localDeletes) {
					if (isChatPath(rel)) delete freshness[rel.slice("chats/".length, -".json".length)];
				}

				writeState({
					encryptionEnabled: Boolean(encryptionMeta),
					encryptionLocked: false,
					encryptionMismatch: false,
					remoteHeadSha: finalCommitSha || state.remoteHeadSha,
					remoteEtag: null,
					remoteAhead: false,
					lastSyncAt: now().toISOString(),
					lastError: null,
					...(notesGeneration === notesClearedGeneration ? { lastWarnings: allWarnings, lastResolutions: plan.resolutions } : {}),
					sessionFreshness: freshness,
				});

				return {
					status: "synced",
					message: deferredLocal
						? "Pushed changes to GitHub. LearnHarness got busy, so this device gets GitHub's changes once it is idle."
						: doLocal && doRemote
							? "Synced changes in both directions."
							: doLocal
								? "Pulled latest changes from GitHub."
								: "Pushed changes to GitHub.",
					changedLocal: doLocal && !deferredLocal,
					deferred: deferredLocal,
					changedRemote: doRemote,
					touchesPluginData: changedLocalPaths.some(isPluginDataPath),
					resolutions: plan.resolutions,
					warnings: allWarnings,
				};
			}
			throw new Error("Sync failed after repeated concurrent pushes. Try again.");
		} catch (error) {
			if (recordPushedBase) {
				try { recordPushedBase(); }
				catch (baseError) { console.error("[github-sync] could not record the pushed base:", baseError); }
			}
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
				writeState({ lastError: null });
				return {
					status: "cancelled",
					message: remoteCommitted
						? "Sync cancelled after updating GitHub. Run Sync now to finish updating this device."
						: "Sync cancelled. Nothing was changed.",
					changedLocal: false,
					changedRemote: remoteCommitted,
					touchesPluginData: false,
					resolutions: [],
					warnings: [],
				};
			}
			const msg = error instanceof Error ? error.message : String(error);
			writeState({ lastError: msg });
			throw error;
		} finally {
			running = false;
			if (syncOwners.get(deps.dataDirectory) === controllerId) syncOwners.delete(deps.dataDirectory);
			if (activeCancelController === localCancel) activeCancelController = null;
			// Notify live UI & core plugins (e.g. Flashcards live reload) BEFORE releasing hold.
			if (changedLocalPaths.length > 0) {
				// Also for syncs that failed after writing some files. The state notice below carries it.
				lastLocalChangeAt = now().toISOString();
				deps.host?.notifyDataChanged?.(changedLocalPaths);
				deps.onLocalFilesWritten?.(changedLocalPaths);
			}
			hold?.release();
			deps.onStateChange?.(buildStatus());
		}
	}

	async function checkRemoteAhead(signal?: AbortSignal): Promise<{ ahead: boolean }> {
		const before = readState();
		const creds = readCreds();
		if (!creds.token || !before.repo || running || before.encryptionLocked || before.encryptionMismatch) {
			return { ahead: before.remoteAhead };
		}
		const gh = clientFor(creds.token);
		try {
			const head = await gh.checkRefHead(before.repo.owner, before.repo.repo, before.repo.branch, before.remoteEtag ?? undefined, signal);
			if (head.status === "unchanged") return { ahead: readState().remoteAhead };
			const after = readState();
			if (running || after.remoteHeadSha !== before.remoteHeadSha) {
				return { ahead: after.remoteAhead };
			}
			const ahead = head.status === "head" && Boolean(head.commitSha) && head.commitSha !== after.remoteHeadSha;
			// The stored ETag must always describe remoteHeadSha: sync's 304 shortcut trusts it to mean
			// "remote still equals our base". Keep the old one while the remote is ahead.
			writeState(ahead ? { remoteAhead: true } : { remoteEtag: head.etag ?? null, remoteAhead: false });
			return { ahead };
		} catch {
			return { ahead: readState().remoteAhead };
		}
	}

	return {
		getStatus: () => buildStatus(),
		cancelSync: () => {
			if (!activeCancelController) return { cancelled: false };
			activeCancelController.abort(new Error("Sync cancelled by user."));
			return { cancelled: true };
		},
		sync: (opts?: { signal?: AbortSignal; skipHold?: boolean; initialEncryption?: { meta: EncryptionMeta; key: Buffer } }) =>
			runSyncCore(opts),
		checkRemoteAhead,

		async startDeviceLogin(clientIdInput?: string, signal?: AbortSignal) {
			const state = readState();
			const clientId = (clientIdInput ?? state.clientId).trim();
			const gh = clientFor();
			const started = await gh.startDeviceFlow(clientId, deviceFlowScopeForClientId(clientId), signal);
			pendingDevice = { ...started, clientId };
			writeState({ clientId, lastError: null });
			return {
				userCode: started.userCode,
				verificationUri: started.verificationUri,
				interval: started.interval,
				expiresIn: started.expiresIn,
			};
		},

		async pollDeviceLogin(signal?: AbortSignal) {
			if (pollInFlight) return pollInFlight;
			if (!pendingDevice) return { status: "pending" as const };
			const currentDevice = pendingDevice;
			pollInFlight = (async () => {
				const gh = clientFor();
				const polled = await gh.pollDeviceFlow(currentDevice.clientId, currentDevice.deviceCode, signal);
				if (polled.status === "authorized") {
					const authed = clientFor(polled.accessToken);
					const user = await authed.getUser(signal);
					writeCreds({ token: polled.accessToken });
					pendingDevice = null;
					writeState({ userLogin: user.login, authMethod: "device", lastError: null });
					return { status: "authorized" as const, userLogin: user.login };
				}
				if (polled.status === "expired" || polled.status === "denied") {
					pendingDevice = null;
					deps.onStateChange?.(buildStatus());
				}
				return polled;
			})().finally(() => { pollInFlight = null; });
			return pollInFlight;
		},

		async connectPat(tokenInput: string, signal?: AbortSignal) {
			const token = tokenInput.trim();
			if (!token || /\s/.test(token)) throw new Error("Enter a valid GitHub personal access token.");
			const gh = clientFor(token);
			const user = await gh.getUser(signal);
			writeCreds({ token });
			pendingDevice = null;
			writeState({ userLogin: user.login, authMethod: "pat", lastError: null });
			return { userLogin: user.login };
		},

		async createAndLinkRepo(nameInput?: string, signal?: AbortSignal) {
			assertNotSyncing();
			const creds = readCreds();
			if (!creds.token) throw new Error("Connect GitHub first.");
			const gh = clientFor(creds.token);
			const created = await gh.createPrivateRepo(nameInput?.trim() || "learnharness-data", signal);
			const repo: SyncRepoConfig = { owner: created.owner, repo: created.repo, branch: created.defaultBranch };
			writeState({ repo, remoteHeadSha: null, remoteEtag: null, remoteAhead: false, lastError: null });
			return { repo };
		},

		async linkExistingRepo(fullNameInput: string, signal?: AbortSignal) {
			assertNotSyncing();
			const creds = readCreds();
			if (!creds.token) throw new Error("Connect GitHub first.");
			const { owner, repo: repoName } = parseRepoFullName(fullNameInput);
			const gh = clientFor(creds.token);
			const info = await gh.getRepo(owner, repoName, signal);
			const head = await gh.checkRefHead(info.owner, info.repo, info.defaultBranch, undefined, signal);
			let remoteEncrypted = false;
			if (head.status === "head" && head.commitSha) {
				const tree = await gh.fetchTree(info.owner, info.repo, head.commitSha, signal);
				if (isForeignRepo([...tree.entries.keys()])) {
					throw new Error(`Repository ${info.fullName} already contains non-LearnHarness files. Pick an empty private repo or one created by LearnHarness.`);
				}
				const manifestEntry = tree.entries.get(SYNC_MANIFEST_PATH);
				if (manifestEntry) {
					const blobs = await gh.fetchBlobs(info.owner, info.repo, [{ path: SYNC_MANIFEST_PATH, sha: manifestEntry.sha }], signal);
					const manifest = parseSyncManifest(blobs.get(SYNC_MANIFEST_PATH)!.toString("utf8"));
					assertCompatibleManifest(manifest, deps.dataFormats);
					remoteEncrypted = Boolean(manifest.encryption?.enabled);
				}
			}
			const repo: SyncRepoConfig = { owner: info.owner, repo: info.repo, branch: info.defaultBranch };
			writeState({
				repo,
				encryptionEnabled: remoteEncrypted,
				encryptionLocked: remoteEncrypted && !readCreds().encryptionKey,
				remoteHeadSha: null,
				remoteEtag: null,
				remoteAhead: head.status === "head",
				lastError: null,
			});
			return { repo, remoteEncrypted, isEmpty: head.status === "empty" };
		},

		async setEncryption(input: { enabled: boolean; passphrase?: string }, signal?: AbortSignal) {
			const state = readState();
			const creds = readCreds();
			if (!creds.token || !state.repo) throw new Error("Connect GitHub and link a repository first.");

			let hold: ReturnType<PluginHostControl["acquireHold"]> = null;
			if (deps.host) {
				hold = deps.host.acquireHold("GitHub Sync is updating encryption");
				if (!hold) throw new Error("LearnHarness is busy (a lesson, job, or extraction is running).");
			} else if (deps.isIdleFallback && !stockAppIdle()) {
				throw new Error("LearnHarness is busy (a lesson or job is running).");
			}
			const opSignal = hold && signal ? AbortSignal.any([signal, hold.signal]) : (hold?.signal ?? signal);

			try {
				if (input.enabled) {
					const pass = input.passphrase ?? "";
					const gh = clientFor(creds.token);
					const head = await gh.checkRefHead(state.repo.owner, state.repo.repo, state.repo.branch, undefined, opSignal);
					if (head.status === "head" && head.commitSha) {
						const tree = await gh.fetchTree(state.repo.owner, state.repo.repo, head.commitSha, opSignal);
						const manifestEntry = tree.entries.get(SYNC_MANIFEST_PATH);
						if (manifestEntry) {
							const blobs = await gh.fetchBlobs(state.repo.owner, state.repo.repo, [{ path: SYNC_MANIFEST_PATH, sha: manifestEntry.sha }], opSignal);
							const manifest = parseSyncManifest(blobs.get(SYNC_MANIFEST_PATH)!.toString("utf8"));
							if (manifest.encryption?.enabled) {
								const verifiedKey = verifyPassphrase(pass, manifest.encryption);
								if (!verifiedKey) throw new Error("Incorrect encryption passphrase for this repository.");
								writeCreds({ encryptionKey: verifiedKey.toString("base64") });
								writeState({ encryptionEnabled: true, encryptionLocked: false, encryptionMismatch: false, lastError: null });
								return { unlocked: true };
							}
						}
					}
					const { meta, key } = createEncryptionMeta(pass);
					if (head.status === "head") {
						const pre = await runSyncCore({ signal: opSignal, skipHold: true, pullOnly: true });
						if (pre.status !== "synced" && pre.status !== "up-to-date") {
							throw new Error(pre.message || "Finish current work before enabling encryption.");
						}
					}
					const expectedHeadSha = readState().remoteHeadSha ?? (head.status === "head" ? head.commitSha ?? null : null);
					// Kept before the push, so a stop right after it never locks this device out.
					writeCreds({ pendingEncryptionKey: key.toString("base64") });
					const result = await runSyncCore({
						signal: opSignal,
						skipHold: true,
						orphanReset: { encryption: meta, key, expectedHeadSha },
					});
					if (result.status !== "synced") {
						throw new Error(result.message || "Could not enable encryption right now.");
					}
					writeCreds({ encryptionKey: key.toString("base64"), pendingEncryptionKey: undefined });
					return { enabled: true };
				} else {
					const pre = await runSyncCore({ signal: opSignal, skipHold: true });
					if (pre.status !== "synced" && pre.status !== "up-to-date") {
						throw new Error(pre.message || "Finish current work before disabling encryption.");
					}
					const expectedHeadSha = readState().remoteHeadSha;
					const result = await runSyncCore({
						signal: opSignal,
						skipHold: true,
						orphanReset: { encryption: undefined, key: undefined, expectedHeadSha },
					});
					if (result.status !== "synced") {
						throw new Error(result.message || "Could not disable encryption right now.");
					}
					writeCreds({ encryptionKey: undefined, pendingEncryptionKey: undefined });
					return { enabled: false };
				}
			} finally {
				hold?.release();
			}
		},

		updateSettings(patch: { autoSync?: boolean; deviceName?: string; clientId?: string }) {
			return writeState({
				...(typeof patch.autoSync === "boolean" ? { autoSync: patch.autoSync } : {}),
				...(typeof patch.deviceName === "string" && patch.deviceName.trim() ? { deviceName: patch.deviceName.trim().slice(0, 48) } : {}),
				...(typeof patch.clientId === "string" ? { clientId: patch.clientId.trim() } : {}),
			});
		},

		cancelDeviceLogin() {
			pendingDevice = null;
			writeState({ lastError: null });
			return { cancelled: true };
		},

		async tryAutoDiscoverDefaultRepo(signal?: AbortSignal): Promise<{
			discovered: boolean;
			repo?: SyncRepoConfig;
			remoteEncrypted?: boolean;
			syncResult?: SyncRunResult;
			syncError?: string;
		}> {
			const state = readState();
			const creds = readCreds();
			if (!creds.token || !state.userLogin || state.repo) return { discovered: false };
			const gh = clientFor(creds.token);
			try {
				await gh.getRepo(state.userLogin, "learnharness-data", signal);
			} catch {
				return { discovered: false };
			}
			let linked: { repo: SyncRepoConfig; remoteEncrypted: boolean };
			try {
				linked = await this.linkExistingRepo(`${state.userLogin}/learnharness-data`, signal);
			} catch {
				return { discovered: false };
			}
			if (linked.remoteEncrypted && !readCreds().encryptionKey) {
				return { discovered: true, repo: linked.repo, remoteEncrypted: true };
			}
			try {
				const syncResult = await runSyncCore({ signal });
				return { discovered: true, repo: linked.repo, remoteEncrypted: linked.remoteEncrypted, syncResult };
			} catch (err) {
				return {
					discovered: true,
					repo: linked.repo,
					remoteEncrypted: linked.remoteEncrypted,
					syncError: err instanceof Error ? err.message : String(err),
				};
			}
		},

		async acceptUnencryptedRemote(signal?: AbortSignal) {
			assertNotSyncing();
			writeCreds({ encryptionKey: undefined, pendingEncryptionKey: undefined });
			writeState({ encryptionEnabled: false, encryptionLocked: false, encryptionMismatch: false, lastError: null });
			return runSyncCore({ signal });
		},

		clearNotes() {
			notesClearedGeneration++;
			return writeState({ lastResolutions: [], lastWarnings: [], lastError: null });
		},

		refreshSession(chatId: string) {
			if (!/^[A-Za-z0-9_-]+$/.test(chatId)) return { ok: false };
			deps.host?.notifyDataChanged?.([`chats/${chatId}.json`]);
			return { ok: true };
		},

		disconnect() {
			assertNotSyncing();
			pendingDevice = null;
			writeCreds({ token: undefined, encryptionKey: undefined, pendingEncryptionKey: undefined });
			fs.rmSync(baseRoot, { recursive: true, force: true });
			return writeState({
				repo: null,
				userLogin: null,
				authMethod: null,
				encryptionEnabled: false,
				encryptionLocked: false,
				encryptionMismatch: false,
				remoteHeadSha: null,
				remoteEtag: null,
				remoteAhead: false,
				lastError: null,
				lastResolutions: [],
				lastWarnings: [],
			});
		},
	};
}

// ─── Plugin Host Lifecycle Exports ──────────────────────────────────────────

const activeControllers = new Map<string, ReturnType<typeof createSyncController>>();

export async function beforeQuit(ctx: PluginLifecycleContext): Promise<void> {
	const controller = activeControllers.get(ctx.dataDirectory) ?? createSyncController({
		learningDirectory: ctx.learningDirectory,
		dataDirectory: ctx.dataDirectory,
		dataFormats: ctx.dataFormats ?? DEFAULT_DATA_FORMATS,
		apiBase: process.env.LH_GITHUB_API_BASE,
		oauthBase: process.env.LH_GITHUB_OAUTH_BASE,
	});
	const status = controller.getStatus();
	if (!status.connected || !status.repo || !status.autoSync || status.encryptionLocked || status.encryptionMismatch || status.busy) return;
	await controller.sync({ signal: ctx.signal, skipHold: true });
}

/** App events that mean LearnHarness is writing or about to write learning data. */
const APP_DATA_EVENTS: ReadonlySet<string> = new Set([
	"turn-started", "turn-settled", "jobs-changed", "activity-changed", "chats-changed",
	"sources-changed", "record-changed", "compaction-changed", "side-chats-changed",
]);
/** Without host hooks, push after the app has sent no data event for this long. */
const QUIET_SYNC_MS = 15_000;
/** Without host hooks, check this often whether other plugins saved their files (no app event says so). */
const FILE_WATCH_MS = 5_000;

export function activate(ctx: PluginBackendContext): () => void {
	const hostControl = (ctx as PluginBackendContext & { host?: PluginHostControl }).host;
	let appEvents = 0;
	// Flashcards and plugin settings are saved by other plugins, which announce nothing. Without host
	// hooks, the stats of their files tell sync when to run. Taken now, so files already there do not count.
	const fileWatch = hostControl ? null : createFileChangeWatch(LOAD_ONCE_PATHS, (rel) => {
		try {
			const stat = fs.statSync(path.join(ctx.learning.directory, ...rel.split("/")));
			return { mtimeMs: stat.mtimeMs, size: stat.size };
		} catch {
			return null;
		}
	});
	// Set when Sync now found the app busy: the retry at the next quiet moment runs even with Automatic sync off.
	let syncRequested = false;
	const controller = createSyncController({
		learningDirectory: ctx.learning.directory,
		dataDirectory: ctx.dataDirectory,
		dataFormats: hostControl?.dataFormats ?? DEFAULT_DATA_FORMATS,
		host: hostControl,
		apiBase: process.env.LH_GITHUB_API_BASE,
		oauthBase: process.env.LH_GITHUB_OAUTH_BASE,
		isIdleFallback: () => !ctx.learning.listSessions().some((s) => s.busy || s.compacting),
		appActivity: () => appEvents,
		onLocalFilesWritten: (paths) => fileWatch?.reset(paths),
		onStateChange: (status) => {
			if (!ctx.signal.aborted) ctx.events.emit("state", status);
		},
	});
	activeControllers.set(ctx.dataDirectory, controller);

	// Non-blocking background boot ETag check + live pull (never delays server boot).
	const bootCheckPromise = (async () => {
		const st = controller.getStatus();
		if (ctx.signal.aborted || !st.connected || !st.repo || !st.autoSync || st.encryptionLocked || st.encryptionMismatch) return;
		const { ahead } = await controller.checkRemoteAhead(ctx.signal);
		if (ahead && !ctx.signal.aborted) {
			await controller.sync({ signal: ctx.signal }).catch(() => { /* recorded in state */ });
		}
	})().catch(() => { /* non-fatal boot check */ });

	const record = (v: unknown): Record<string, unknown> =>
		typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

	ctx.handle("status", () => controller.getStatus());
	ctx.handle("wait-boot-check", async (input) => {
		const r = record(input);
		const timeoutMs = typeof r.timeoutMs === "number" ? Math.min(2500, Math.max(100, r.timeoutMs)) : 2000;
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			bootCheckPromise,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs);
				if (typeof timer === "object" && "unref" in timer) timer.unref();
			}),
		]);
		if (timer) clearTimeout(timer);
		return controller.getStatus();
	});
	ctx.handle("cancel-sync", () => controller.cancelSync());
	ctx.handle("sync", async () => {
		const res = await controller.sync({ signal: ctx.signal });
		// Stock app: the click found the app busy. Hand it to the quiet scheduler, so it is not lost.
		if (!hostControl && !ctx.signal.aborted && (res.status === "busy" || res.deferred)) {
			syncRequested = true;
			quietSync.poke();
		}
		return res;
	});
	ctx.handle("device-start", (input) => {
		const r = record(input);
		return controller.startDeviceLogin(typeof r.clientId === "string" ? r.clientId : undefined, ctx.signal);
	});
	ctx.handle("device-poll", async () => {
		const res = await controller.pollDeviceLogin(ctx.signal);
		if (res.status === "authorized") {
			const discovery = await controller.tryAutoDiscoverDefaultRepo(ctx.signal);
			return { ...res, ...discovery };
		}
		return res;
	});
	ctx.handle("device-cancel", () => controller.cancelDeviceLogin());
	ctx.handle("connect-pat", async (input) => {
		const r = record(input);
		const res = await controller.connectPat(typeof r.token === "string" ? r.token : "", ctx.signal);
		const discovery = await controller.tryAutoDiscoverDefaultRepo(ctx.signal);
		return { ...res, ...discovery };
	});
	ctx.handle("create-repo", async (input) => {
		const r = record(input);
		const pass = typeof r.passphrase === "string" && r.passphrase.length > 0 ? r.passphrase : undefined;
		const initialEncryption = pass ? createEncryptionMeta(pass) : undefined;
		const created = await controller.createAndLinkRepo(typeof r.name === "string" ? r.name : undefined, ctx.signal);
		const syncResult = await controller.sync({ signal: ctx.signal, initialEncryption });
		return { ...created, syncResult };
	});
	ctx.handle("link-repo", async (input) => {
		const r = record(input);
		const pass = typeof r.passphrase === "string" && r.passphrase.length > 0 ? r.passphrase : undefined;
		const initialEncryption = pass ? createEncryptionMeta(pass) : undefined;
		const linked = await controller.linkExistingRepo(typeof r.fullName === "string" ? r.fullName : "", ctx.signal);
		if (linked.remoteEncrypted && controller.getStatus().encryptionLocked) {
			return linked;
		}
		if (initialEncryption && !linked.isEmpty) {
			throw new Error("Repository already has data. Link first, then enable encryption from Settings.");
		}
		const syncResult = await controller.sync({ signal: ctx.signal, initialEncryption });
		return { ...linked, syncResult };
	});
	ctx.handle("set-encryption", async (input) => {
		const r = record(input);
		const res = await controller.setEncryption(
			{ enabled: r.enabled === true, passphrase: typeof r.passphrase === "string" ? r.passphrase : undefined },
			ctx.signal,
		);
		if ("unlocked" in res && res.unlocked) {
			const syncResult = await controller.sync({ signal: ctx.signal });
			return { ...res, syncResult };
		}
		return res;
	});
	ctx.handle("accept-unencrypted", () => controller.acceptUnencryptedRemote(ctx.signal));
	ctx.handle("clear-notes", () => controller.clearNotes());
	ctx.handle("refresh-session", (input) => {
		const r = record(input);
		return controller.refreshSession(typeof r.chatId === "string" ? r.chatId : "");
	});
	ctx.handle("set-settings", (input) => {
		const r = record(input);
		return controller.updateSettings({
			...(typeof r.autoSync === "boolean" ? { autoSync: r.autoSync } : {}),
			...(typeof r.deviceName === "string" ? { deviceName: r.deviceName } : {}),
			...(typeof r.clientId === "string" ? { clientId: r.clientId } : {}),
		});
	});
	ctx.handle("disconnect", () => controller.disconnect());

	// Automatic bidirectional sync after the host settles idle (when host hooks are available).
	const offIdle = hostControl?.onIdle(() => {
		const st = controller.getStatus();
		if (ctx.signal.aborted || !st.connected || !st.repo || !st.autoSync || st.encryptionLocked || st.encryptionMismatch) return;
		void controller.sync({ signal: ctx.signal }).catch(() => { /* error recorded in state */ });
	});

	// Stock app: no idle hook, so push once the app has been quiet for QUIET_SYNC_MS after
	// its last data event. Every event also counts toward the write guard in sync.
	// Busy, or pushed but GitHub's changes still waiting here: try again after the next quiet stretch.
	const quietSync = createQuietScheduler(QUIET_SYNC_MS, async () => {
		const st = controller.getStatus();
		const requested = syncRequested;
		if (ctx.signal.aborted || !st.connected || !st.repo || (!st.autoSync && !requested) || st.encryptionLocked || st.encryptionMismatch) {
			syncRequested = false;
			return "done";
		}
		if (st.busy) return "retry";
		let again = false;
		try {
			const res = await controller.sync({ signal: ctx.signal });
			again = res.status === "busy" || res.deferred === true;
			return again ? "retry" : "done";
		} finally {
			if (!again) syncRequested = false;
		}
	});
	const offAppEvents = ctx.events.on((event) => {
		if (!APP_DATA_EVENTS.has(event.type)) return;
		appEvents++;
		if (!hostControl && !ctx.signal.aborted) quietSync.poke();
	});

	// Passive 0-quota ETag polling: quietly auto-pulls when remote moves ahead and the host is idle.
	const pollTimer = setInterval(() => {
		if (ctx.signal.aborted) return;
		void controller.checkRemoteAhead(ctx.signal).then(({ ahead }) => {
			if (!ahead || ctx.signal.aborted) return;
			const st = controller.getStatus();
			if (st.autoSync && !st.encryptionLocked && !st.encryptionMismatch && !st.busy) {
				void controller.sync({ signal: ctx.signal }).catch(() => { /* recorded in state */ });
			}
		});
	}, DEFAULT_POLL_SEC * 1_000);
	if (typeof pollTimer === "object" && "unref" in pollTimer) pollTimer.unref();

	// Stock app: reviews and plugin settings saves announce nothing. When their files changed, push at the
	// next quiet moment. Sync reports its own writes (onLocalFilesWritten), so those never start another sync.
	const watchTimer = fileWatch
		? setInterval(() => {
			if (!ctx.signal.aborted && fileWatch.changed()) quietSync.poke();
		}, FILE_WATCH_MS)
		: undefined;
	if (typeof watchTimer === "object" && "unref" in watchTimer) watchTimer.unref();

	return () => {
		clearInterval(pollTimer);
		clearInterval(watchTimer);
		quietSync.dispose();
		offAppEvents();
		offIdle?.();
		if (activeControllers.get(ctx.dataDirectory) === controller) {
			activeControllers.delete(ctx.dataDirectory);
		}
	};
}
