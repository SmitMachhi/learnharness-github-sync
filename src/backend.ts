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
	type RefHeadCheck,
	type RemoteTreeSnapshot,
} from "./github.ts";
import {
	assertCompatibleData,
	assertCompatibleManifest,
	canHoldSyncedFiles,
	createEncryptionMeta,
	CURRENT_MANIFEST_VERSION,
	decryptPayload,
	detectCaseCollisions,
	detectDataFormats,
	encryptPayload,
	extractPortableSettings,
	isAllowedSyncPath,
	isChatPath,
	isForeignRepo,
	isJobAwaitingDelivery,
	isJobPath,
	isPluginDataPath,
	LOAD_ONCE_PATHS,
	SESSION_NOTES_DIR,
	isSessionNotePath,
	isSettledJobContent,
	MAX_BLOB_BYTES,
	normalizeRelPath,
	parseSyncManifest,
	planThreeWaySync,
	scanSecretWarnings,
	sha256Hex,
	stripFlashcardsLocalModel,
	SUPPORTED_DATA_FORMATS,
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
	readonly suggestedRepo: string | null;
	readonly confirmedPublicRepo: string | null;
	readonly publicRepoWarning: boolean;
	readonly userLogin: string | null;
	readonly authMethod: "device" | "pat" | null;
	readonly tokenInvalid: boolean;
	readonly encryptionEnabled: boolean;
	readonly encryptionLocked: boolean;
	readonly encryptionMismatch: boolean;
	readonly hadPlaintextCommits: boolean;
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
	/** From Sign in with GitHub only: trades for one fresh 8 hour token. GitHub rotates it on each use. */
	refreshToken?: string;
	tokenExpiresAt?: string;
	/** The app the learner signed in through; renewal must name the same one. */
	signInClientId?: string;
	/** Base64-encoded 32-byte derived encryption key (0o600 local only; never uploaded). */
	encryptionKey?: string;
	/** A new key saved before the push that starts using it, promoted once GitHub has it.
	 *  If the app stops between the two, the next sync promotes it instead of locking. */
	pendingEncryptionKey?: string;
	/** Encryption chosen before the first upload. It stays until the first push, which is always
	 *  encrypted, has landed, so a first sync that stopped (busy, offline) never turns into a plain one. */
	firstUploadEncryption?: { meta: EncryptionMeta; key: string };
}

/** Said when GitHub holds plain files and this device expects encryption. */
const PLAIN_REMOTE_MESSAGE = "This repository is now unencrypted on GitHub, while this device expects encryption.";
/** Said when a repository is public and has not been confirmed for this device. */
const PUBLIC_REPO_MESSAGE = "This repository is public, so anyone on GitHub can read your synced data.";

class PublicRepoError extends Error {
	readonly repoFullName: string;
	constructor(repoFullName: string) {
		super(PUBLIC_REPO_MESSAGE);
		this.name = "PublicRepoError";
		this.repoFullName = repoFullName;
	}
}

class BusyDuringSyncError extends Error {}
class FilesChangedDuringSyncError extends Error {}

interface StoredBaseMeta {
	repoKey: string;
	commitSha: string | null;
	encryption?: EncryptionMeta;
	/** True when every saved copy is what GitHub holds at `commitSha`, so a 304 on the branch
	 *  means nothing is new here. False while this device keeps its own copy of a file whose
	 *  GitHub version it has not applied yet. Missing in bases saved by older versions. */
	matchesRemote?: boolean;
	/** path -> { sha256, remoteBlobSha } */
	files: Record<string, { sha256: string; remoteBlobSha?: string }>;
}

/** Written before a push moves the branch, so an app that stops before it saves the base can
 *  still tell the next sync what that push left behind. It only lists what differs from the saved base. */
interface PendingPushMeta {
	/** Commit of the saved base this record changes. */
	baseCommitSha: string | null;
	/** The commit the push builds on, and the commit it moves the branch to. */
	parentSha: string;
	commitSha: string;
	encryption?: EncryptionMeta;
	matchesRemote: boolean;
	/** Paths the base gains or changes: path -> sha256 of the copy kept in files/. */
	changed: Record<string, string>;
	removed: string[];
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
 *  Unreadable files count as missing. `list` names files that come and go, such as one note per lesson. */
export function createFileChangeWatch(fixedPaths: readonly string[], stat: (file: string) => FileStat | null, list: () => readonly string[] = () => []) {
	const signatureOf = (file: string): string => {
		try {
			const found = stat(file);
			return found ? `${found.mtimeMs}:${found.size}` : "missing";
		} catch {
			return "missing";
		}
	};
	const seen = new Map<string, string>([...fixedPaths, ...list()].map((file) => [file, signatureOf(file)]));
	// A file seen before stays in the check, so its removal counts as a change.
	const watched = (): Set<string> => new Set([...seen.keys(), ...list()]);
	return {
		changed(): boolean {
			let any = false;
			for (const file of watched()) {
				const now = signatureOf(file);
				if (now === (seen.get(file) ?? "missing")) continue;
				seen.set(file, now);
				any = true;
			}
			return any;
		},
		reset(only?: readonly string[]): void {
			const files = watched();
			for (const file of only ?? files) {
				if (files.has(file)) seen.set(file, signatureOf(file));
			}
		},
	};
}

/** Stock LearnHarness shows no sign of an answer to a side question while it streams: the lesson is not busy,
 *  no job file exists and no event comes until the answer is saved. The question is saved first, so a thread
 *  that ends in the learner's question still waits for its answer. `changed(chatId)` takes each
 *  side-chats-changed event. `running()` reads the saved chats at that moment, so an answer that was saved,
 *  stopped or failed, or a deleted chat, ends it at once. A question that stays unanswered counts for
 *  `maxMs` after the last event of its chat. */
export function createSideAnswerWatch(learningDirectory: string, maxMs: number) {
	const watched = new Map<string, ReturnType<typeof setTimeout>>();
	// When retrying a failed side answer, the host keeps the failed assistant message at the end
	// and emits side-chats-changed without record-changed until the retry finishes.
	const retryingErrors = new Map<string, Set<string>>();
	const forget = (chatId: string): void => {
		clearTimeout(watched.get(chatId));
		watched.delete(chatId);
		retryingErrors.delete(chatId);
	};
	const readThreads = (chatId: string): { ok: true; threads: unknown[] } | { ok: false; missing: boolean } => {
		let raw: string;
		try {
			raw = fs.readFileSync(path.join(learningDirectory, "chats", `${chatId}.json`), "utf8");
		} catch (error) {
			// A deleted chat has no answer to wait for. Any other failure may pass, so the wait goes on.
			const code = (error as NodeJS.ErrnoException).code;
			return { ok: false, missing: code === "ENOENT" || code === "ENOTDIR" };
		}
		try {
			const threads = (JSON.parse(raw) as { sideChats?: unknown }).sideChats;
			return { ok: true, threads: Array.isArray(threads) ? threads : [] };
		} catch {
			return { ok: false, missing: false };
		}
	};
	const erroredTailIds = (threads: unknown[]): Set<string> => {
		const ids = new Set<string>();
		threads.forEach((thread, index) => {
			const messages = (thread as { messages?: unknown } | null)?.messages;
			if (!Array.isArray(messages) || messages.length === 0) return;
			const last = messages.at(-1) as { id?: unknown; role?: unknown; error?: unknown } | undefined;
			if (last?.role === "assistant" && last.error !== undefined) {
				ids.add(typeof last.id === "string" ? last.id : `#${index}:${messages.length}`);
			}
		});
		return ids;
	};
	const waiting = (chatId: string): boolean => {
		const read = readThreads(chatId);
		if (!read.ok) return !read.missing;
		if (read.threads.some((thread) => {
			const messages = (thread as { messages?: unknown } | null)?.messages;
			return Array.isArray(messages) && (messages.at(-1) as { role?: unknown } | undefined)?.role === "user";
		})) {
			return true;
		}
		const retryIds = retryingErrors.get(chatId);
		if (!retryIds || retryIds.size === 0) return false;
		const errored = erroredTailIds(read.threads);
		if (retryIds.has("*")) return errored.size > 0;
		for (const id of errored) {
			if (retryIds.has(id)) return true;
		}
		return false;
	};
	return {
		changed(chatId: string): void {
			if (!/^[A-Za-z0-9_-]+$/.test(chatId)) return;
			clearTimeout(watched.get(chatId));
			const timer = setTimeout(() => forget(chatId), maxMs);
			if (typeof timer === "object" && "unref" in timer) timer.unref();
			watched.set(chatId, timer);
			const read = readThreads(chatId);
			if (!read.ok) {
				if (read.missing) retryingErrors.delete(chatId);
				else retryingErrors.set(chatId, new Set(["*"]));
				return;
			}
			const errored = erroredTailIds(read.threads);
			if (errored.size > 0) retryingErrors.set(chatId, errored);
			else retryingErrors.delete(chatId);
		},
		recordChanged(chatId: string): void {
			retryingErrors.delete(chatId);
		},
		running(): boolean {
			for (const chatId of [...watched.keys()]) {
				if (waiting(chatId)) return true;
				forget(chatId);
			}
			return false;
		},
		dispose(): void {
			for (const chatId of [...watched.keys()]) forget(chatId);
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
 * The data folder keeps both, so an app restart cannot make a save from `loaded` look
 * like a deletion of what sync wrote.
 */
export interface LoadedCopies {
	readonly loaded: Map<string, Buffer | null>;
	readonly written: Map<string, Buffer | null>;
	/** Paths in `written` that an earlier run of the app wrote. The plugins started again since, so none of them waits for a restart. */
	readonly fromEarlierRun: Set<string>;
}

/** `loaded-copies.json` in the data folder: per path, `loaded` and `written` as base64, or null for no file. */
interface StoredLoadedCopies {
	readonly version: 1;
	readonly files: Record<string, { readonly loaded: string | null; readonly written: string | null }>;
}

export function createLoadedCopies(): LoadedCopies {
	return { loaded: new Map(), written: new Map(), fromEarlierRun: new Set() };
}

/** Copies that already took in what the data folder kept. A reload of this plugin reuses them, a restart of the app makes new ones. */
const restoredCopies = new WeakSet<LoadedCopies>();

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
	/** True when the learnharness-git plugin folder is installed next to this plugin. */
	readonly gitPluginInstalled: boolean;
	readonly pendingDeviceFlow: Pick<DeviceCodeStart, "userCode" | "verificationUri" | "interval"> | null;
}

const DEFAULT_POLL_SEC = 60;
const MAX_CAS_RETRIES = 3;
const DEFAULT_DATA_FORMATS: PluginDataFormats = SUPPORTED_DATA_FORMATS;
const CREDENTIAL_TEMP_RE = /^(?:credentials\.json\.|\.credentials\.json-)[0-9a-f-]+\.tmp$/i;

function sweepCredentialTemps(dataDirectory: string): void {
	let names: string[];
	try { names = fs.readdirSync(dataDirectory); } catch { return; }
	for (const name of names) {
		if (!CREDENTIAL_TEMP_RE.test(name)) continue;
		try { fs.unlinkSync(path.join(dataDirectory, name)); } catch { /* ignore */ }
	}
}

function detectDataFormatsFromDir(learningDir: string, baseFormats: PluginDataFormats): PluginDataFormats {
	const found = new Map<string, Buffer>();
	const tryRead = (rel: string) => {
		const full = path.join(learningDir, ...rel.split("/"));
		try {
			if (fs.lstatSync(full).isSymbolicLink()) return;
			found.set(rel, fs.readFileSync(full));
		} catch { /* ignore missing or unreadable */ }
	};
	tryRead("graph/format.json");
	tryRead("settings.json");
	try {
		const chatsDir = path.join(learningDir, "chats");
		if (!fs.lstatSync(chatsDir).isSymbolicLink()) {
			for (const entry of fs.readdirSync(chatsDir, { withFileTypes: true })) {
				if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
				const rel = `chats/${entry.name}`;
				if (isAllowedSyncPath(rel)) tryRead(rel);
			}
		}
	} catch { /* ignore missing or unreadable */ }
	return detectDataFormats(found, baseFormats);
}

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
	// Prefix with a dot and hyphen before UUID so credentials.json temps match the host's PLUGIN_CREDENTIAL guard.
	const tmp = path.join(path.dirname(file), `.${path.basename(file)}-${randomUUID()}.tmp`);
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

function sameBytes(a: Buffer | undefined, b: Buffer | undefined): boolean {
	return a === undefined || b === undefined ? a === b : a.equals(b);
}

/** The same file: both missing, or the same bytes. */
function sameCopy(a: Buffer | null, b: Buffer | null): boolean {
	return a === null || b === null ? a === b : a.equals(b);
}

/** A copy as kept in `loaded-copies.json`. Undefined when the stored value is not one. */
function decodeCopy(value: unknown): Buffer | null | undefined {
	return value === null ? null : typeof value === "string" ? Buffer.from(value, "base64") : undefined;
}

function sameFiles(a: ReadonlyMap<string, Buffer>, b: ReadonlyMap<string, Buffer>): boolean {
	if (a.size !== b.size) return false;
	for (const [rel, buf] of a) if (!sameBytes(buf, b.get(rel))) return false;
	return true;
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

function isDirectory(dir: string): boolean {
	try {
		return fs.statSync(dir).isDirectory();
	} catch {
		return false;
	}
}

/** True when the learnharness-git plugin folder sits next to this plugin's folder under plugins/. */
function hasGitPluginFolder(dataDirectory: string, learningDirectory: string): boolean {
	const resolved = path.resolve(dataDirectory);
	const candidates = [path.join(path.resolve(learningDirectory), "plugins", "learnharness-git")];
	if (path.basename(resolved) === "data") {
		candidates.push(path.join(path.dirname(path.dirname(resolved)), "learnharness-git"));
	} else if (path.basename(path.dirname(resolved)) === "plugins") {
		candidates.push(path.join(path.dirname(resolved), "learnharness-git"));
	}
	return candidates.some(isDirectory);
}

/** The folders under the learning folder that sync reads and writes. */
const SYNCED_FOLDERS = ["chats", "jobs", "graph", "prompts", "themes", "core-plugin-data"];

/** True when `rel` runs through a link below the learning folder, or cannot be checked. */
function runsThroughLink(learningDir: string, rel: string): boolean {
	let current = learningDir;
	for (const part of rel.split("/")) {
		current = path.join(current, part);
		try { if (fs.lstatSync(current).isSymbolicLink()) return true; }
		catch (error) {
			// Nothing deeper can exist below a missing path or a plain file.
			const code = (error as NodeJS.ErrnoException).code;
			return code !== "ENOENT" && code !== "ENOTDIR";
		}
	}
	return false;
}

/** Collect all allowlisted files from learningDirectory, skipping running jobs and damaged files safely.
 *  Links are never followed: each one is listed in `linkedPaths`. A folder that cannot be read stops the scan. */
function readLocalSnapshot(learningDir: string): { files: Map<string, Buffer>; warnings: string[]; skippedPaths: Set<string>; waitingJobs: Map<string, Buffer>; linkedPaths: Set<string> } {
	const files = new Map<string, Buffer>();
	const warnings: string[] = [];
	const skippedPaths = new Set<string>();
	const linkedPaths = new Set<string>();
	/** Job results still waiting for their chat: held back on purpose, not unreadable. */
	const waitingJobs = new Map<string, Buffer>();

	function walk(absDir: string, relPrefix: string) {
		let entries: fs.Dirent[];
		try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
		catch (error) {
			// A folder that is gone is empty. Any other failure says nothing about what is inside it.
			const code = (error as NodeJS.ErrnoException).code;
			if (code === "ENOENT") return;
			throw new Error(`Could not read ${relPrefix || "the learning folder"} (${code ?? "unknown error"}). Sync stopped.`);
		}
		for (const entry of entries) {
			const rel = normalizeRelPath(relPrefix ? `${relPrefix}/${entry.name}` : entry.name);
			if (!rel || rel === "core-plugin-data/coding-questions/test-runs") continue;
			if (entry.isSymbolicLink()) {
				// Not followed, so what is behind it is not scanned and must not be read as deleted.
				if (canHoldSyncedFiles(rel)) {
					linkedPaths.add(rel);
					warnings.push(`Skipped ${rel}: sync does not follow links.`);
				}
				continue;
			}
			const abs = path.join(absDir, entry.name);
			if (entry.isDirectory()) {
				if (!relPrefix && !SYNCED_FOLDERS.includes(entry.name)) continue;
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
				if (isJobAwaitingDelivery(buf.toString("utf8"))) waitingJobs.set(rel, buf);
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
	return { files, warnings, skippedPaths, waitingJobs, linkedPaths };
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

/** The plugin's own GitHub OAuth app, so Sign in with GitHub works with no setup. A client ID is public. */
export const BUILT_IN_CLIENT_ID = "Ov23li9eNoTGvzk4a8ty";

/** GitHub App client IDs start with "Iv" and omit OAuth scopes so single-repo installation permissions apply. */
function deviceFlowScopeForClientId(clientId: string): string | undefined {
	return /^Iv/i.test(clientId.trim()) ? undefined : "repo";
}

function mergeResolutionNotes(existing: readonly ResolutionNote[], incoming: readonly ResolutionNote[]): ResolutionNote[] {
	const key = (r: ResolutionNote) => `${r.action}\0${r.path}\0${r.chatId ?? ""}`;
	const map = new Map<string, ResolutionNote>();
	for (const r of existing) map.set(key(r), r);
	for (const r of incoming) {
		const k = key(r);
		map.delete(k);
		map.set(k, r);
	}
	const all = [...map.values()];
	return all.length > 50 ? all.slice(-50) : all;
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
			clientId: process.env.LH_GITHUB_CLIENT_ID?.trim() || BUILT_IN_CLIENT_ID,
			autoSync: true,
			pollIntervalSec: DEFAULT_POLL_SEC,
			repo: null,
			suggestedRepo: null,
			confirmedPublicRepo: null,
			publicRepoWarning: false,
			userLogin: null,
			authMethod: null,
			tokenInvalid: false,
			encryptionEnabled: false,
			encryptionLocked: false,
			encryptionMismatch: false,
			hadPlaintextCommits: false,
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
		const defaults = defaultState();
		const merged = { ...defaults, ...(saved ?? {}) };
		// 0.2.0 saved its empty client ID: fall back to the built-in one, so Sign in with GitHub shows.
		if (!merged.clientId?.trim()) merged.clientId = defaults.clientId;
		if (saved?.hadPlaintextCommits === undefined && !merged.encryptionEnabled && (merged.remoteHeadSha !== null || merged.remoteAhead)) {
			merged.hadPlaintextCommits = true;
		}
		return merged;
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
		if (next.refreshToken === undefined) delete next.refreshToken;
		if (next.tokenExpiresAt === undefined) delete next.tokenExpiresAt;
		if (next.signInClientId === undefined) delete next.signInClientId;
		if (next.encryptionKey === undefined) delete next.encryptionKey;
		if (next.pendingEncryptionKey === undefined) delete next.pendingEncryptionKey;
		if (next.firstUploadEncryption === undefined) delete next.firstUploadEncryption;
		atomicWriteFile(credFile, `${JSON.stringify(next, null, "\t")}\n`, 0o600);
	}

	function clientFor(token?: string | (() => Promise<string | undefined>)) {
		return createGitHubClient({
			token,
			apiBase: deps.apiBase,
			oauthBase: deps.oauthBase,
			fetchImpl: deps.fetchImpl,
		});
	}

	/** Each request asks for the token, so one that ran out gets renewed first. */
	function signedInClient() {
		return clientFor(currentToken);
	}

	const RENEW_BEFORE_MS = 10 * 60_000;
	let renewing: Promise<string | undefined> | null = null;

	/** The saved token, renewed first when it runs out within 10 minutes. Calls that need it at the
	 *  same time share one renewal, since GitHub accepts each renewal token only once. */
	async function currentToken(): Promise<string | undefined> {
		const creds = readCreds();
		if (!creds.token || !creds.refreshToken || !creds.tokenExpiresAt || !creds.signInClientId) return creds.token;
		if (Date.parse(creds.tokenExpiresAt) - now().getTime() > RENEW_BEFORE_MS) return creds.token;
		renewing ??= renewSignIn(creds).finally(() => { renewing = null; });
		return renewing;
	}

	async function renewSignIn(creds: StoredCredentials): Promise<string | undefined> {
		let renewed: Awaited<ReturnType<ReturnType<typeof clientFor>["renewAccessToken"]>>;
		try {
			// No signal: one renewal serves every waiting call, so one cancelled call must not stop it.
			renewed = await clientFor().renewAccessToken(creds.signInClientId!, creds.refreshToken!);
		} catch {
			// Offline or GitHub down: try the old token. GitHub answers 401 if it ran out.
			return creds.token;
		}
		// Signed out or switched to one pasted token while this ran: keep what the learner chose.
		if (readCreds().refreshToken !== creds.refreshToken) return readCreds().token;
		if (renewed.status === "refused") {
			throw new GitHubApiError("unauthorized", "Your GitHub sign-in ran out. Click Sign in with GitHub to sign in again.");
		}
		writeCreds({ token: renewed.accessToken, ...signInRenewal(renewed, creds.signInClientId!) });
		return renewed.accessToken;
	}

	/** What renewal needs later, or nothing when the app's tokens never expire. */
	function signInRenewal(got: { refreshToken?: string; expiresIn?: number }, clientId: string): Partial<StoredCredentials> {
		return got.refreshToken && got.expiresIn
			? { refreshToken: got.refreshToken, tokenExpiresAt: new Date(now().getTime() + got.expiresIn * 1000).toISOString(), signInClientId: clientId }
			: { refreshToken: undefined, tokenExpiresAt: undefined, signInClientId: undefined };
	}

	/** What gets saved so a first sync that stops still finds the encryption the learner chose. */
	function keptFirstUpload(initial?: { meta: EncryptionMeta; key: Buffer }): StoredCredentials["firstUploadEncryption"] {
		return initial ? { meta: initial.meta, key: initial.key.toString("base64") } : undefined;
	}

	/** Checks the typed passphrase against the repository's encryption. It never starts encryption. */
	function unlockWith(encryption: EncryptionMeta, passphrase: string): void {
		const key = verifyPassphrase(passphrase, encryption);
		if (!key) throw new Error("Incorrect encryption passphrase for this repository.");
		writeCreds({ encryptionKey: key.toString("base64"), firstUploadEncryption: undefined });
		writeState({ encryptionEnabled: true, encryptionLocked: false, encryptionMismatch: false, lastError: null });
	}

	let validatedManifestHead: string | undefined;

	function canBootstrapEmptyTree(state: SyncState, baseCommitSha: string | null): boolean {
		return !baseCommitSha && !state.remoteHeadSha && !state.encryptionEnabled && !state.encryptionLocked;
	}

	async function validateTreeManifest(
		gh: ReturnType<typeof clientFor>,
		repo: SyncRepoConfig,
		tree: RemoteTreeSnapshot,
		options: { allowEmpty?: () => boolean; foreignMessage?: string; signal?: AbortSignal },
	): Promise<SyncManifest | null> {
		const entry = tree.entries.get(SYNC_MANIFEST_PATH);
		if (!entry) {
			const name = `${repo.owner}/${repo.repo}`;
			if (isForeignRepo([...tree.entries.keys()])) {
				throw new Error(options.foreignMessage ?? `Repository ${name} already has unrelated files and no ${SYNC_MANIFEST_PATH}. Choose an empty repo or one created by LearnHarness.`);
			}
			if (options.allowEmpty?.()) return null;
			// Even a sync that deleted all user files would have left the manifest behind.
			throw new Error(`The sync branch in ${name} is missing ${SYNC_MANIFEST_PATH}. Your files here are untouched. Restore the sync branch on GitHub and try again.`);
		}
		if (entry.size > MAX_BLOB_BYTES) {
			throw new Error(`${SYNC_MANIFEST_PATH} on GitHub exceeds ${Math.round(MAX_BLOB_BYTES / (1024 * 1024))} MiB and cannot be read.`);
		}
		const blobs = await gh.fetchBlobs(repo.owner, repo.repo, [{ path: SYNC_MANIFEST_PATH, sha: entry.sha }], options.signal);
		const manifest = parseSyncManifest(blobs.get(SYNC_MANIFEST_PATH)!.toString("utf8"));
		assertCompatibleManifest(manifest, localSupportedFormats());
		validatedManifestHead = tree.commitSha;
		return manifest;
	}

	/** Read and validate the manifest before deciding what encryption action is possible. */
	async function remoteManifestAt(gh: ReturnType<typeof clientFor>, repo: SyncRepoConfig, head: RefHeadCheck, signal?: AbortSignal, allowEmpty?: () => boolean): Promise<SyncManifest | null> {
		if (head.status !== "head" || !head.commitSha) return null;
		const tree = await gh.fetchTree(repo.owner, repo.repo, head.commitSha, signal);
		return validateTreeManifest(gh, repo, tree, { signal, allowEmpty });
	}

	/** There is nothing to unlock: GitHub holds no encryption now. The learner decides what to do next. */
	function remoteLostEncryption(): never {
		writeState({ encryptionLocked: false, encryptionMismatch: true, lastError: PLAIN_REMOTE_MESSAGE });
		throw new Error(PLAIN_REMOTE_MESSAGE);
	}

	function buildStatus(state = readState()): PublicSyncStatus {
		const creds = readCreds();
		return {
			...state,
			connected: Boolean(creds.token),
			busy: running,
			hostHooksAvailable: Boolean(deps.host),
			restartToSeePluginData: Boolean(copies && [...copies.written.keys()].some((rel) => !copies.fromEarlierRun.has(rel))),
			lastLocalChangeAt,
			gitPluginInstalled: hasGitPluginFolder(deps.dataDirectory, deps.learningDirectory),
			pendingDeviceFlow: pendingDevice
				? { userCode: pendingDevice.userCode, verificationUri: pendingDevice.verificationUri, interval: pendingDevice.interval }
				: null,
		};
	}

	const loadedCopiesFile = path.join(deps.dataDirectory, "loaded-copies.json");

	/** Keeps the copies in the data folder, so an app restart does not forget them. A failed save leaves them in memory only. */
	function saveLoadedCopies(): void {
		if (!copies) return;
		const files: StoredLoadedCopies["files"] = {};
		for (const [rel, written] of copies.written) {
			files[rel] = { loaded: copies.loaded.get(rel)?.toString("base64") ?? null, written: written?.toString("base64") ?? null };
		}
		const stored: StoredLoadedCopies = { version: 1, files };
		try {
			if (copies.written.size === 0) fs.rmSync(loadedCopiesFile, { force: true });
			else atomicWriteFile(loadedCopiesFile, JSON.stringify(stored));
		} catch (error) {
			console.error("[github-sync] could not save the plugin copies:", error);
		}
	}

	/** Once, as the app starts. Each plugin read its file again, so a file still equal to what sync wrote
	 *  holds that copy now and needs no guard. A file that differs was saved over what sync wrote, from
	 *  the copy the plugin held before: that guard stays. */
	function restoreLoadedCopies(): void {
		if (!copies || restoredCopies.has(copies)) return;
		restoredCopies.add(copies);
		const stored = readJsonOrNull<Partial<StoredLoadedCopies>>(loadedCopiesFile, { ignoreCorrupt: true });
		if (stored?.version !== 1 || typeof stored.files !== "object" || stored.files === null) return;
		for (const rel of LOAD_ONCE_PATHS) {
			const entry = stored.files[rel];
			const loaded = decodeCopy(entry?.loaded), written = decodeCopy(entry?.written);
			if (loaded === undefined || written === undefined) continue;
			let onDisk: Buffer | null | undefined;
			try { onDisk = fs.readFileSync(path.join(deps.learningDirectory, ...rel.split("/"))); }
			catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				// A file that cannot be read keeps its guard: nothing shows that the plugin loaded what sync wrote.
				onDisk = code === "ENOENT" || code === "ENOTDIR" ? null : undefined;
			}
			if (onDisk !== undefined && sameCopy(onDisk, written)) continue;
			copies.loaded.set(rel, loaded);
			copies.written.set(rel, written);
			copies.fromEarlierRun.add(rel);
		}
		saveLoadedCopies();
	}

	function baseDirFor(repo: SyncRepoConfig): string {
		return path.join(baseRoot, repoKeyOf(repo));
	}

	function uploadCacheFile(repo: SyncRepoConfig): string {
		return path.join(baseDirFor(repo), "upload-cache.json");
	}

	function clearUploadCache(repo: SyncRepoConfig): void {
		try { fs.rmSync(uploadCacheFile(repo), { force: true }); } catch { /* ignore */ }
	}

	function prepareBlobCache(
		repo: SyncRepoConfig,
		plainContents: ReadonlyMap<string, Buffer>,
		encKey?: Buffer,
	) {
		const keyTag = encKey ? sha256Hex(Buffer.concat([Buffer.from("blob-cache-v1:"), encKey])) : "plain";
		const saved = readJsonOrNull<{ version?: unknown; blobs?: Record<string, { contentHash?: unknown; keyTag?: unknown; blobSha?: unknown }> }>(
			uploadCacheFile(repo),
			{ ignoreCorrupt: true },
		);
		const cacheBlobs: Record<string, { contentHash: string; keyTag: string; blobSha: string }> = {};
		const knownBlobs = new Map<string, string>();
		const plainHashes = new Map<string, string>();
		for (const [rel, buf] of plainContents) {
			const h = sha256Hex(buf);
			plainHashes.set(rel, h);
			const entry = saved?.version === 1 && saved.blobs ? saved.blobs[rel] : undefined;
			if (entry && entry.contentHash === h && entry.keyTag === keyTag && typeof entry.blobSha === "string" && entry.blobSha) {
				cacheBlobs[rel] = { contentHash: h, keyTag, blobSha: entry.blobSha };
				knownBlobs.set(rel, entry.blobSha);
			}
		}
		let unsaved = 0;
		const writeNow = () => {
			try { atomicWriteFile(uploadCacheFile(repo), JSON.stringify({ version: 1, blobs: cacheBlobs })); } catch { /* best-effort cache */ }
			unsaved = 0;
		};
		return {
			knownBlobs,
			onBlobUploaded(rel: string, blobSha: string) {
				const contentHash = plainHashes.get(rel);
				if (!contentHash) return;
				cacheBlobs[rel] = { contentHash, keyTag, blobSha };
				unsaved++;
				if (unsaved >= 25) writeNow();
			},
			flushCache() {
				if (unsaved > 0) writeNow();
			},
		};
	}

	function localSupportedFormats(localFiles?: ReadonlyMap<string, Buffer>): PluginDataFormats {
		if (deps.host) return deps.dataFormats;
		return localFiles
			? detectDataFormats(localFiles, deps.dataFormats)
			: detectDataFormatsFromDir(deps.learningDirectory, deps.dataFormats);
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
		encryption: EncryptionMeta | undefined,
		matchesRemote: boolean,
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
			matchesRemote,
			files: metaFiles,
		};
		atomicWriteFile(path.join(snapDir, "meta.json"), JSON.stringify(meta, null, "\t"));
		atomicWriteFile(path.join(dir, "current.json"), JSON.stringify({ snapshotId }));
		// A pending push was written against the base before this one. Even if this removal
		// fails, the next sync sees that the base moved on and drops the record.
		try { fs.rmSync(pendingPushDir(repo), { recursive: true, force: true }); } catch { /* ignore transient Windows locks */ }
		try {
			for (const entry of fs.readdirSync(snapshotsDir)) {
				if (entry !== snapshotId) fs.rmSync(path.join(snapshotsDir, entry), { recursive: true, force: true });
			}
		} catch { /* ignore transient Windows locks */ }
	}

	function pendingPushDir(repo: SyncRepoConfig): string {
		return path.join(baseDirFor(repo), "pending");
	}

	/** Writes down what the push about to move the branch leaves behind, as changes to the saved base. */
	function writePendingPush(
		repo: SyncRepoConfig,
		loaded: { meta: StoredBaseMeta; files: ReadonlyMap<string, Buffer> },
		afterPush: ReadonlyMap<string, Buffer>,
		info: { parentSha: string; commitSha: string; encryption: EncryptionMeta | undefined; matchesRemote: boolean },
	): void {
		const dir = pendingPushDir(repo);
		// A record that cannot be removed now is replaced below, and meta.json is written last.
		try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore transient Windows locks */ }
		const changed: Record<string, string> = {};
		for (const [rel, buf] of afterPush) {
			if (loaded.files.get(rel)?.equals(buf)) continue;
			writeDurableFile(path.join(dir, "files", ...rel.split("/")), buf);
			changed[rel] = sha256Hex(buf);
		}
		const meta: PendingPushMeta = {
			baseCommitSha: loaded.meta.commitSha,
			parentSha: info.parentSha,
			commitSha: info.commitSha,
			...(info.encryption ? { encryption: info.encryption } : {}),
			matchesRemote: info.matchesRemote,
			changed,
			removed: [...loaded.files.keys()].filter((rel) => !afterPush.has(rel)),
		};
		// The record only counts once this file exists, so a stop halfway through leaves nothing to adopt.
		atomicWriteFile(path.join(dir, "meta.json"), JSON.stringify(meta));
	}

	/** The pending push record with its changed files, or null when it is missing or damaged. */
	function readPendingPush(repo: SyncRepoConfig): { meta: PendingPushMeta; changed: Map<string, Buffer> } | null {
		const dir = pendingPushDir(repo);
		const meta = readJsonOrNull<PendingPushMeta>(path.join(dir, "meta.json"), { ignoreCorrupt: true });
		if (!meta || typeof meta.commitSha !== "string" || typeof meta.parentSha !== "string") return null;
		const changed = new Map<string, Buffer>();
		for (const [rel, sha] of Object.entries(meta.changed ?? {})) {
			const safe = normalizeRelPath(rel);
			if (!safe) return null;
			try {
				const buf = fs.readFileSync(path.join(dir, "files", ...safe.split("/")));
				if (sha256Hex(buf) !== sha) return null;
				changed.set(safe, buf);
			} catch { return null; }
		}
		return { meta, changed };
	}

	/** Settles a push that was written down before the branch moved and never reached the saved base
	 *  (the answer was lost, or the app stopped). If GitHub shows the push landed, what it left behind
	 *  becomes the base. Anything unproven counts as not landed: adopting a push that never happened
	 *  would make the next sync undo this device's own edits. */
	async function settlePendingPush(
		repo: SyncRepoConfig,
		gh: ReturnType<typeof clientFor>,
		loaded: ReturnType<typeof loadBase>,
		head: RefHeadCheck,
		signal?: AbortSignal,
	): Promise<ReturnType<typeof loadBase>> {
		const pending = readPendingPush(repo);
		const headSha = head.status === "head" ? head.commitSha : undefined;
		const landed = pending !== null && headSha !== undefined && pending.meta.baseCommitSha === loaded.meta.commitSha && (
			headSha === pending.meta.commitSha ||
			(headSha !== pending.meta.parentSha &&
				await gh.commitReaches(repo.owner, repo.repo, headSha, pending.meta.commitSha, pending.meta.parentSha, signal))
		);
		if (!pending || !landed) {
			try { fs.rmSync(pendingPushDir(repo), { recursive: true, force: true }); } catch { /* ignore transient Windows locks */ }
			return loaded;
		}
		const files = new Map(loaded.files);
		for (const rel of pending.meta.removed) files.delete(rel);
		for (const [rel, buf] of pending.changed) files.set(rel, buf);
		// A file this push left alone still has the GitHub copy it had before, so keep that cache entry.
		const shas = new Map<string, string>();
		for (const [rel, entry] of Object.entries(loaded.meta.files)) {
			if (entry.remoteBlobSha && files.get(rel) === loaded.files.get(rel)) shas.set(rel, entry.remoteBlobSha);
		}
		saveBase(repo, pending.meta.commitSha, files, shas, pending.meta.encryption, pending.meta.matchesRemote);
		return loadBase(repo);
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

	/** Paths whose bytes on disk differ from the scan (written, created or removed since),
	 *  and paths that now run through a link: those are never written or deleted. */
	function filesChangedSince(scanned: ReadonlyMap<string, Buffer>, rels: Iterable<string>): Set<string> {
		const moved = new Set<string>();
		for (const rel of rels) {
			if (runsThroughLink(deps.learningDirectory, rel)) { moved.add(rel); continue; }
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
		/** App event count captured when the caller started (e.g. setEncryption). */
		activityAtStart?: number;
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
		// Encryption asked for before the first upload outlives a first sync that stopped. Only a plain
		// sync uses it: the pull before an encryption switch and the switch itself bring their own.
		const kept = creds.firstUploadEncryption;
		const initialEncryption = options.initialEncryption ?? (kept && !options.orphanReset && !options.pullOnly
			? { meta: kept.meta, key: Buffer.from(kept.key, "base64") }
			: undefined);

		// skipHold only says the caller already holds or checked idle at its start. Stock has no hold,
		// so the check right before writing stays on for every run, encryption switches included.
		const guardStockWrites = !deps.host && Boolean(deps.isIdleFallback);
		const activityAtStart = options.activityAtStart ?? deps.appActivity?.();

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
		} else if (guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle())) {
			return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
		}

		running = true;
		syncOwners.set(deps.dataDirectory, controllerId);
		const localCancel = new AbortController();
		activeCancelController = localCancel;
		const notesGeneration = notesClearedGeneration;
		deps.onStateChange?.(buildStatus());
		const signals = [localCancel.signal, ...(hold ? [hold.signal] : []), ...(options.signal ? [options.signal] : [])];
		const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

		const gh = signedInClient();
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
				const repoInfo = await gh.getRepo(repo.owner, repo.repo, signal);
				const latestState = readState();
				if (!repoInfo.isPrivate) {
					const confirmed = latestState.confirmedPublicRepo?.toLowerCase() === repoInfo.fullName.toLowerCase();
					if (!confirmed) throw new PublicRepoError(repoInfo.fullName);
					if (latestState.publicRepoWarning) writeState({ publicRepoWarning: false });
				} else if (latestState.confirmedPublicRepo !== null || latestState.publicRepoWarning) {
					// Once private again, forget any earlier public allowance so turning public later asks again.
					writeState({ confirmedPublicRepo: null, publicRepoWarning: false });
				}
				let loadedBase = loadBase(repo);
				const hasPendingPush = fs.existsSync(path.join(pendingPushDir(repo), "meta.json"));
				const canUseEtag =
					attempt === 0 &&
					!options.orphanReset &&
					!initialEncryption &&
					loadedBase.integrityOk &&
					Boolean(loadedBase.meta.commitSha) &&
					loadedBase.meta.commitSha === state.remoteHeadSha &&
					// A 304 only says nothing is new if the base is GitHub's tree. Bases from older versions are not known to be.
					loadedBase.meta.matchesRemote === true &&
					// Older syncs could save a manifestless empty tree as the base, but never a nonempty one.
					(loadedBase.files.size > 0 || loadedBase.meta.commitSha === validatedManifestHead) &&
					!hasPendingPush &&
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
				if (head.status === "empty" && loadedBase.meta.commitSha) {
					// This device has synced here before, so an empty answer means GitHub lost the branch.
					// It never means "everything was deleted": planning from it would delete every local file.
					throw new Error(`The sync branch is gone from ${repo.owner}/${repo.repo}. Your files here are untouched. To push them again, click Disconnect in Settings → GitHub Sync, then sign in and link the repo again.`);
				}
				if (hasPendingPush) loadedBase = await settlePendingPush(repo, gh, loadedBase, head, signal);

				let remoteFiles = new Map<string, Buffer>();
				let remoteBlobShas = new Map<string, string>();
				const remoteSkippedPaths = new Set<string>();
				const remoteWarnings: string[] = [];
				let remoteManifest: SyncManifest | null = null;
				let parentSha: string | undefined;
				let baseTreeSha: string | undefined;

				if (head.status === "unchanged" && canUseEtag && loadedBase.meta.commitSha) {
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
					remoteManifest = await validateTreeManifest(gh, repo, tree, {
						signal,
						allowEmpty: () => canBootstrapEmptyTree(state, loadedBase.meta.commitSha),
					});

					let localKey = options.orphanReset?.key ?? (creds.encryptionKey ? Buffer.from(creds.encryptionKey, "base64") : undefined);
					if (remoteManifest?.encryption?.enabled && !options.orphanReset && creds.pendingEncryptionKey &&
						(!localKey || !verifyKeyMatchesMeta(localKey, remoteManifest.encryption))) {
						// The app stopped after pushing with a new key but before saving it as current.
						const pending = Buffer.from(creds.pendingEncryptionKey, "base64");
						if (verifyKeyMatchesMeta(pending, remoteManifest.encryption)) {
							writeCreds({ encryptionKey: creds.pendingEncryptionKey, pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
							writeState({ encryptionEnabled: true });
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
						writeState({ encryptionMismatch: true, hadPlaintextCommits: true, lastError: PLAIN_REMOTE_MESSAGE });
						throw new Error(PLAIN_REMOTE_MESSAGE);
					} else if (!remoteManifest?.encryption?.enabled && initialEncryption) {
						// Encryption was asked for when linking, but another device pushed unencrypted
						// data first. Never push this device's data unencrypted without asking.
						const message = "Another device put unencrypted data in this repository before encryption was set up. Accept it unencrypted, or enable encryption from Settings.";
						writeState({ encryptionEnabled: true, encryptionMismatch: true, hadPlaintextCommits: true, lastError: message });
						// Settled: the device now waits for the learner's choice, so the kept passphrase goes.
						writeCreds({ firstUploadEncryption: undefined });
						throw new Error(message);
					}

					if (!options.orphanReset) {
						const toFetch: Array<{ path: string; sha: string }> = [];
						for (const [rel, entry] of tree.entries) {
							if (rel === SYNC_MANIFEST_PATH || !isAllowedSyncPath(rel)) continue;
							if (entry.size > MAX_BLOB_BYTES) {
								remoteSkippedPaths.add(rel);
								remoteWarnings.push(`${rel} on GitHub exceeds ${Math.round(MAX_BLOB_BYTES / (1024 * 1024))} MiB and was skipped.`);
								continue;
							}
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
								let plain: Buffer;
								if (remoteManifest?.encryption?.enabled) {
									try { plain = decryptPayload(rawBlob, localKey!, rel); }
									catch {
										writeState({ encryptionEnabled: true, encryptionLocked: true, lastError: "Could not decrypt remote data. Re-enter your encryption passphrase." });
										return { status: "locked", message: "Decryption failed. Check your encryption passphrase.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
									}
								} else {
									plain = rawBlob;
								}
								if (plain.byteLength > MAX_BLOB_BYTES) {
									remoteSkippedPaths.add(rel);
									remoteBlobShas.delete(rel);
									remoteWarnings.push(`${rel} on GitHub exceeds ${Math.round(MAX_BLOB_BYTES / (1024 * 1024))} MiB and was skipped.`);
									continue;
								}
								remoteFiles.set(rel, plain);
							}
						}
					}
				} else if (head.status !== "empty") {
					throw new Error("Could not verify the current GitHub sync branch head.");
				}

				const { files: localFiles, warnings: scanWarnings, skippedPaths, waitingJobs, linkedPaths } = readLocalSnapshot(deps.learningDirectory);
				for (const rel of remoteSkippedPaths) skippedPaths.add(rel);
				const activeFormats = localSupportedFormats(localFiles);
				if (remoteManifest) assertCompatibleManifest(remoteManifest, activeFormats);
				assertCompatibleData(remoteFiles, activeFormats);
				// What is behind a link is not scanned, so it would look deleted. Skip every file sync knows there:
				// it is never pushed as a delete, pulled into the link, or deleted through it.
				for (const link of linkedPaths) {
					for (const rel of [...loadedBase.files.keys(), ...remoteFiles.keys()]) {
						if (rel === link || rel.startsWith(`${link}/`)) skippedPaths.add(rel);
					}
				}
				const secretWarnings = scanPortableSecretWarnings(localFiles);

				if (loadedBase.meta.commitSha === null && localFiles.size > 0 && remoteFiles.size > 0 && !options.orphanReset) {
					savePrelinkBackup(localFiles);
				}

				if (options.orphanReset) {
					// The new history holds only files read here, so a skipped file would vanish on every device.
					// A job result waiting for its chat is never on GitHub, so it syncs once delivered instead.
					const listed = (paths: string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? ` and ${paths.length - 5} more` : ""}`;
					// What is behind a link is not read, so it would be missing from the new history.
					if (linkedPaths.size > 0) {
						throw new Error(`Encryption was not changed: sync does not follow links (${listed([...linkedPaths].sort())}). Remove them, then retry.`);
					}
					const unreadable = [...skippedPaths].filter((rel) => !waitingJobs.has(rel)).sort();
					if (unreadable.length > 0) {
						throw new Error(`Encryption was not changed: some files could not be read right now (${listed(unreadable)}). Wait for running work to finish or repair them, then retry.`);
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
						formats: detectDataFormats(portableBase, activeFormats),
						...(encMeta ? { encryption: encMeta } : {}),
						updatedAt: now().toISOString(),
						device: state.deviceName,
					};
					uploads.set(SYNC_MANIFEST_PATH, Buffer.from(`${JSON.stringify(manifestObj, null, "\t")}\n`));
					if (guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle())) {
						return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
					}
					if (filesChangedSince(new Map([...localFiles, ...waitingJobs]), localFiles.keys()).size > 0) {
						if (attempt + 1 < MAX_CAS_RETRIES) continue;
						throw new Error("Files kept changing while syncing. Nothing on this device was overwritten. Sync again.");
					}
					// commitChanges swaps the branch only if it still points at parentSha, so a peer's push
					// during the upload makes it fail instead of being overwritten.
					const blobCache = prepareBlobCache(repo, portableBase, encKey);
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
							knownBlobs: blobCache.knownBlobs,
							onBlobUploaded: blobCache.onBlobUploaded,
							beforeRefUpdate: () => {
								if (guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle())) {
									throw new BusyDuringSyncError();
								}
								if (filesChangedSince(new Map([...localFiles, ...waitingJobs]), localFiles.keys()).size > 0) {
									throw new FilesChangedDuringSyncError();
								}
							},
							signal,
						});
						clearUploadCache(repo);
					} catch (error) {
						if (error instanceof GitHubApiError && (error.kind === "validation" || error.kind === "not-found") && blobCache.knownBlobs.size > 0) {
							clearUploadCache(repo);
						} else {
							blobCache.flushCache();
						}
						if (error instanceof BusyDuringSyncError) {
							return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
						}
						if (error instanceof FilesChangedDuringSyncError) {
							if (attempt + 1 < MAX_CAS_RETRIES) continue;
							throw new Error("Files kept changing while syncing. Nothing on this device was overwritten. Sync again.");
						}
						if (error instanceof GitHubApiError && error.kind === "conflict-cas") {
							throw new Error("Another device pushed to GitHub while updating encryption. Sync again and retry.");
						}
						throw error;
					}
					validatedManifestHead = committed.commitSha; // This commit contains the manifest we just wrote.
					const hadPlaintext = state.hadPlaintextCommits || !encMeta || (head.status === "head" && !remoteManifest?.encryption?.enabled);
					remoteCommitted = true;
					recordPushedBase = () => {
						saveBase(repo, committed.commitSha, portableBase, new Map(), encMeta, true);
						writeState({ encryptionEnabled: Boolean(encMeta), encryptionMismatch: false, hadPlaintextCommits: hadPlaintext, remoteHeadSha: committed.commitSha, remoteEtag: null, remoteAhead: false });
					};
					const freshTree = await gh.fetchTree(repo.owner, repo.repo, committed.commitSha, signal);
					const freshShas = new Map([...freshTree.entries.entries()].map(([p, e]) => [p, e.sha]));
					saveBase(repo, committed.commitSha, portableBase, freshShas, encMeta, true);
					recordPushedBase = null;
					writeState({
						encryptionEnabled: Boolean(encMeta),
						encryptionLocked: false,
						encryptionMismatch: false,
						hadPlaintextCommits: hadPlaintext,
						remoteHeadSha: committed.commitSha,
						remoteEtag: null,
						remoteAhead: false,
						lastSyncAt: now().toISOString(),
						lastError: null,
						...(notesGeneration === notesClearedGeneration ? { lastWarnings: [...scanWarnings, ...secretWarnings] } : {}),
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

				// Protect skipped damaged/running/oversized files so they are never misread as deletions or overwritten.
				const effectiveBase = new Map(loadedBase.files);
				const effectiveLocal = new Map(localFiles);
				const effectiveRemote = new Map(remoteFiles);
				for (const skipped of skippedPaths) {
					effectiveBase.delete(skipped);
					effectiveRemote.delete(skipped);
				}
				for (const skipped of remoteSkippedPaths) {
					effectiveLocal.delete(skipped);
				}
				// A plugin that saved over a file this sync wrote saved from the copy it loaded,
				// so its save only means "my edits to that copy": merge it against that copy.
				const savedOverSync = new Set<string>();
				if (copies && loadedBase.meta.commitSha !== null) {
					for (const rel of LOAD_ONCE_PATHS) {
						if (!copies.written.has(rel) || skippedPaths.has(rel)) continue;
						const local = localFiles.get(rel) ?? null, written = copies.written.get(rel)!;
						if (sameCopy(local, written)) continue;
						savedOverSync.add(rel);
						const loaded = copies.loaded.get(rel) ?? null;
						if (loaded) effectiveBase.set(rel, toPortableUpload(rel, loaded));
						else effectiveBase.delete(rel);
					}
				}
				/** After a sync that succeeded: record what each such plugin now holds and what sync wrote.
				 *  After an apply that failed partway (`onlyApplied`): only the files that landed. A file that
				 *  did not land keeps its guard, since the next sync still has to bring it in. */
				const keepLoadedCopies = (applied: ReadonlySet<string>, writes: ReadonlyMap<string, Buffer>, onlyApplied = false) => {
					if (!copies) return;
					let changed = false;
					for (const rel of LOAD_ONCE_PATHS) {
						if (skippedPaths.has(rel) || (onlyApplied && !applied.has(rel))) continue;
						// Until sync first writes the file, the plugin holds what is on disk.
						if (savedOverSync.has(rel) || !copies.written.has(rel)) copies.loaded.set(rel, localFiles.get(rel) ?? null);
						if (applied.has(rel)) copies.written.set(rel, writes.get(rel) ?? null);
						else if (savedOverSync.has(rel)) copies.written.delete(rel);
						else continue;
						copies.fromEarlierRun.delete(rel);
						changed = true;
					}
					if (changed) saveLoadedCopies();
				};

				const plan = planThreeWaySync({
					base: effectiveBase,
					local: effectiveLocal,
					remote: effectiveRemote,
					deviceName: state.deviceName,
					now: now(),
					makeChatId: deps.makeChatId,
					heldJobs: waitingJobs,
					localFormats: activeFormats,
				});
				for (const skipped of skippedPaths) {
					const b = loadedBase.files.get(skipped);
					if (b) plan.nextBase.set(skipped, b);
				}
				// A skipped file keeps the base it had. If GitHub's copy differs, the base is not GitHub's tree.
				const skippedLag = remoteSkippedPaths.size > 0 || [...skippedPaths].some((rel) => !sameBytes(loadedBase.files.get(rel), remoteFiles.get(rel)));
				/** What the base holds once the push is done and only the local changes in `applied` have landed here. */
				const baseAfterPush = (applied: ReadonlySet<string>) => {
					// Files not yet updated here keep what this device had as their base, so the
					// next sync pulls them instead of pushing them back as a revert.
					const base = new Map(plan.nextBase);
					let matchesRemote = !skippedLag;
					for (const rel of [...plan.localWrites.keys(), ...plan.localDeletes]) {
						// A waiting job is never part of the base, so leaving its change for later says nothing about GitHub.
						if (applied.has(rel) || waitingJobs.has(rel)) continue;
						matchesRemote = false;
						const scanned = localFiles.get(rel);
						if (scanned) base.set(rel, toPortableUpload(rel, scanned));
						else base.delete(rel);
					}
					return { base, matchesRemote };
				};

				// Pre-upload encryption applies on an empty repository so commit #1 is already ciphertext.
				const useInitialEncryption = Boolean(initialEncryption && !parentSha);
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
				const allWarnings = [...scanWarnings, ...remoteWarnings, ...secretWarnings, ...plan.warnings];
				const encryptionMeta = useInitialEncryption
					? initialEncryption!.meta
					: options.pullOnly
						? remoteManifest?.encryption
						: (remoteManifest?.encryption ?? (state.encryptionEnabled ? loadedBase.meta.encryption : undefined));
				/** Blob SHAs to save with the base. A skipped file keeps its old SHA, so the blob cache is never poisoned. */
				const shasForBase = (shas: ReadonlyMap<string, string>) => {
					const out = new Map(shas);
					for (const skipped of skippedPaths) {
						const prevSha = loadedBase.meta.files[skipped]?.remoteBlobSha;
						if (prevSha) out.set(skipped, prevSha);
						else out.delete(skipped);
					}
					return out;
				};

				if (!doLocal && !doRemote) {
					if (guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle())) {
						return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
					}
					keepLoadedCopies(new Set(), new Map());
					// This device and GitHub agree, so that is the shared state. Without saving it, a base left
					// behind by a push whose answer was lost keeps calling this device's own edit new.
					// Not on the 304 shortcut (nothing was read) or before the first upload (no manifest).
					const baseMoved = head.status === "head" && remoteManifest !== null && Boolean(parentSha) && (
						loadedBase.meta.commitSha !== parentSha ||
						loadedBase.meta.matchesRemote !== !skippedLag ||
						!sameFiles(plan.nextBase, loadedBase.files)
					);
					if (baseMoved) saveBase(repo, parentSha!, plan.nextBase, shasForBase(remoteBlobShas), encryptionMeta, !skippedLag);
					writeState({
						encryptionEnabled: Boolean(encryptionMeta),
						hadPlaintextCommits: state.hadPlaintextCommits || (Boolean(parentSha) && !encryptionMeta),
						remoteHeadSha: remoteManifest ? (parentSha ?? state.remoteHeadSha) : state.remoteHeadSha,
						remoteEtag: skippedLag ? null : (head.etag ?? (parentSha === state.remoteHeadSha ? state.remoteEtag : null)),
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

				const encKey = useInitialEncryption
					? initialEncryption!.key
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
						formats: detectDataFormats(plan.nextBase, activeFormats),
						...(encryptionMeta ? { encryption: encryptionMeta } : {}),
						updatedAt: now().toISOString(),
						device: state.deviceName,
					};
					uploads.set(SYNC_MANIFEST_PATH, Buffer.from(`${JSON.stringify(manifestObj, null, "\t")}\n`));
					if (useInitialEncryption && encKey) {
						// Kept before the push, so a stop right after it never locks this device out.
						writeCreds({ pendingEncryptionKey: encKey.toString("base64") });
					}
					const blobCache = prepareBlobCache(repo, plan.remoteWrites, encKey);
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
							knownBlobs: blobCache.knownBlobs,
							onBlobUploaded: blobCache.onBlobUploaded,
							// If this app stops, or the answer never arrives, before the base is saved, the next
							// sync reads this record and, once GitHub shows the push landed, takes it as the base.
							beforeRefUpdate: ({ parentSha: pushParent, commitSha }) => {
								const { base, matchesRemote } = baseAfterPush(new Set());
								writePendingPush(repo, loadedBase, base, { parentSha: pushParent, commitSha, encryption: encryptionMeta, matchesRemote });
							},
							signal,
						});
						clearUploadCache(repo);
						remoteCommitted = true;
						finalCommitSha = committed.commitSha;
						const pushedSha = committed.commitSha;
						validatedManifestHead = pushedSha;
						const hadPlaintext = state.hadPlaintextCommits || !encryptionMeta || (Boolean(parentSha) && !remoteManifest?.encryption?.enabled);
						recordPushedBase = () => {
							const { base, matchesRemote } = baseAfterPush(new Set(changedLocalPaths));
							// No blob SHAs: the next sync downloads files again instead of trusting a cache.
							saveBase(repo, pushedSha, base, new Map(), encryptionMeta, matchesRemote);
							writeState({ encryptionEnabled: Boolean(encryptionMeta), hadPlaintextCommits: hadPlaintext, remoteHeadSha: pushedSha, remoteEtag: null, remoteAhead: false });
						};
						const freshTree = await gh.fetchTree(repo.owner, repo.repo, committed.commitSha, signal);
						finalRemoteShas = new Map([...freshTree.entries.entries()].map(([p, e]) => [p, e.sha]));
					} catch (error) {
						if (error instanceof GitHubApiError && (error.kind === "validation" || error.kind === "not-found") && blobCache.knownBlobs.size > 0) {
							clearUploadCache(repo);
						} else {
							blobCache.flushCache();
						}
						if (error instanceof GitHubApiError && error.kind === "conflict-cas" && attempt + 1 < MAX_CAS_RETRIES) {
							continue;
						}
						throw error;
					}
				}

				if (useInitialEncryption && encKey) {
					writeCreds({ encryptionKey: encKey.toString("base64"), pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
				}

				const remoteShasForBase = shasForBase(finalRemoteShas);
				const nextBase = new Map(plan.nextBase);
				// Stays true unless a planned local change is left for the next sync, which leaves this device's own copy as the base.
				let leftForLater = false;
				let localWrites: ReadonlyMap<string, Buffer> = plan.localWrites;
				let localDeletes: ReadonlySet<string> = plan.localDeletes;

				let filesMovedAfterPush = false;
				// Step 2: Apply local writes atomically via staging dir.
				if (doLocal) {
					signal?.throwIfAborted();
					// Without host there is no hold: if any lesson, job or app event started since
					// this sync began, write nothing here now and let the next idle sync land it.
					const plannedPaths = [...plan.localWrites.keys(), ...plan.localDeletes];
					const plannedSyncedPaths = plannedPaths.filter((rel) => !waitingJobs.has(rel));
					const plannedJobPaths = plannedPaths.filter((rel) => waitingJobs.has(rel));
					deferredLocal = guardStockWrites && (deps.appActivity?.() !== activityAtStart || !stockAppIdle());
					if (deferredLocal && !remoteCommitted) {
						return { status: "busy", message: "LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.", changedLocal: false, changedRemote: false, touchesPluginData: false, resolutions: [], warnings: [] };
					}
					// The hold keeps new app saves out, but one admitted just before it, or a
					// plugin call, can still write after the scan above. Never overwrite it.
					// A waiting job is not in localFiles, but a change planned for it still must not overwrite a newer save.
					const movedSynced = deferredLocal ? new Set(plannedSyncedPaths) : filesChangedSince(localFiles, plannedSyncedPaths);
					const movedJobs = deferredLocal ? new Set(plannedJobPaths) : filesChangedSince(waitingJobs, plannedJobPaths);
					if (movedSynced.size > 0 && !remoteCommitted) {
						// Nothing was pushed: plan again from what is on disk now.
						if (attempt + 1 < MAX_CAS_RETRIES) continue;
						throw new Error("Files kept changing while syncing. Nothing on this device was overwritten. Sync again.");
					}
					if (deferredLocal || movedSynced.size > 0) {
						// GitHub already holds this push. Write no pulled files now and request a retry;
						// record what this device pushed from as the base so the next sync merges instead of reverting.
						filesMovedAfterPush = !deferredLocal && movedSynced.size > 0;
						leftForLater = true;
						localWrites = new Map();
						localDeletes = new Set();
						for (const rel of plannedSyncedPaths) {
							const scanned = localFiles.get(rel);
							if (scanned) nextBase.set(rel, toPortableUpload(rel, scanned));
							else nextBase.delete(rel);
							remoteShasForBase.delete(rel);
						}
					} else if (movedJobs.size > 0) {
						localWrites = new Map([...plan.localWrites].filter(([rel]) => !movedJobs.has(rel)));
					}
					const applied: string[] = [];
					try {
						applyLocalChangesStaged(localWrites, localDeletes, applied);
					} catch (error) {
						// The files that landed are on disk, and a plugin that saves its old copy over them must still be merged, not pushed.
						keepLoadedCopies(new Set(applied), localWrites, true);
						throw error;
					} finally {
						// Even a partial apply changed files the app and plugins hold in memory.
						changedLocalPaths = applied;
					}
				}

				// Step 3: Persist updated base manifest.
				saveBase(repo, finalCommitSha, nextBase, remoteShasForBase, encryptionMeta, !skippedLag && !leftForLater);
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
					hadPlaintextCommits: state.hadPlaintextCommits || (doRemote && !encryptionMeta) || (Boolean(parentSha) && !remoteManifest?.encryption?.enabled),
					remoteHeadSha: finalCommitSha || state.remoteHeadSha,
					remoteEtag: null,
					remoteAhead: false,
					lastSyncAt: now().toISOString(),
					lastError: null,
					...(notesGeneration === notesClearedGeneration
						? {
							lastWarnings: allWarnings,
							lastResolutions: mergeResolutionNotes(readState().lastResolutions, plan.resolutions),
						}
						: {}),
					sessionFreshness: freshness,
				});

				const needsRetry = deferredLocal || filesMovedAfterPush;
				return {
					status: "synced",
					message: deferredLocal
						? "Pushed changes to GitHub. LearnHarness got busy, so this device gets GitHub's changes once it is idle."
						: filesMovedAfterPush
							? "Pushed changes to GitHub. Files changed on disk during sync, so this device gets GitHub's changes on the next sync."
							: doLocal && doRemote
								? "Synced changes in both directions."
								: doLocal
									? "Pulled latest changes from GitHub."
									: "Pushed changes to GitHub.",
					changedLocal: changedLocalPaths.length > 0,
					deferred: needsRetry,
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
			if (error instanceof PublicRepoError) {
				writeState({ publicRepoWarning: true, confirmedPublicRepo: null, lastError: null });
				throw error;
			}
			const msg = error instanceof Error ? error.message : String(error);
			writeState({
				lastError: msg,
				...(error instanceof GitHubApiError && error.kind === "unauthorized" ? { tokenInvalid: true } : {}),
			});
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
		if (!creds.token || !before.repo || running || before.encryptionLocked || before.encryptionMismatch || before.publicRepoWarning || before.tokenInvalid) {
			return { ahead: before.remoteAhead };
		}
		const gh = signedInClient();
		try {
			const head = await gh.checkRefHead(before.repo.owner, before.repo.repo, before.repo.branch, before.remoteEtag ?? undefined, signal);
			if (head.status === "unchanged") return { ahead: readState().remoteAhead };
			const after = readState();
			// The answer describes the repo this check started on. A switch while it waited makes it stale.
			if (running || after.remoteHeadSha !== before.remoteHeadSha || !after.repo || repoKeyOf(after.repo) !== repoKeyOf(before.repo)) {
				return { ahead: after.remoteAhead };
			}
			const ahead = head.status === "head" && Boolean(head.commitSha) && head.commitSha !== after.remoteHeadSha;
			// Once there is a saved head, its ETag must describe that head: sync's 304 shortcut trusts it
			// to mean "remote still equals our base". Keep the old one while the remote is ahead.
			writeState(ahead ? { remoteAhead: true } : { remoteEtag: head.etag ?? null, remoteAhead: false });
			return { ahead };
		} catch (error) {
			// Only the token this check used is dead: one replaced while it waited may work.
			if (error instanceof GitHubApiError && error.kind === "unauthorized" && readCreds().token === creds.token) {
				writeState({ tokenInvalid: true, lastError: error.message });
			}
			return { ahead: readState().remoteAhead };
		}
	}

	function hasPendingLocalChanges(): boolean {
		const state = readState();
		if (!state.repo) return false;
		if (fs.existsSync(path.join(pendingPushDir(state.repo), "meta.json"))) return true;
		const loadedBase = loadBase(state.repo);
		if (!loadedBase.integrityOk || loadedBase.meta.matchesRemote === false) return true;
		let localFiles: Map<string, Buffer>;
		let skippedPaths: Set<string>;
		let linkedPaths: Set<string>;
		try {
			({ files: localFiles, skippedPaths, linkedPaths } = readLocalSnapshot(deps.learningDirectory));
		} catch {
			return true;
		}
		for (const link of linkedPaths) {
			for (const rel of loadedBase.files.keys()) {
				if (rel === link || rel.startsWith(`${link}/`)) skippedPaths.add(rel);
			}
		}
		if (!loadedBase.meta.commitSha) return localFiles.size > 0;
		for (const [rel, buf] of localFiles) {
			if (skippedPaths.has(rel)) continue;
			const baseBuf = loadedBase.files.get(rel);
			if (!baseBuf || !sameBytes(toPortableUpload(rel, buf), baseBuf)) return true;
		}
		for (const rel of loadedBase.files.keys()) {
			if (skippedPaths.has(rel)) continue;
			if (!localFiles.has(rel)) return true;
		}
		return false;
	}

	restoreLoadedCopies();
	if (!syncOwners.has(deps.dataDirectory)) sweepCredentialTemps(deps.dataDirectory);

	return {
		getStatus: () => buildStatus(),
		hasPendingLocalChanges,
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
					writeCreds({ token: polled.accessToken, ...signInRenewal(polled, currentDevice.clientId) });
					pendingDevice = null;
					writeState({ userLogin: user.login, authMethod: "device", tokenInvalid: false, lastError: null });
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
			writeCreds({ token, refreshToken: undefined, tokenExpiresAt: undefined, signInClientId: undefined });
			pendingDevice = null;
			writeState({ userLogin: user.login, authMethod: "pat", tokenInvalid: false, lastError: null });
			return { userLogin: user.login };
		},

		async createAndLinkRepo(nameInput?: string, signal?: AbortSignal, initialEncryption?: { meta: EncryptionMeta; key: Buffer }) {
			assertNotSyncing();
			const creds = readCreds();
			if (!creds.token) throw new Error("Connect GitHub first.");
			const gh = signedInClient();
			const created = await gh.createPrivateRepo(nameInput?.trim() || "learnharness-data", signal).catch((err) => {
				if (err instanceof GitHubApiError && err.kind === "unauthorized") writeState({ tokenInvalid: true, lastError: err.message });
				if (err instanceof GitHubApiError && err.status === 403 && err.kind !== "rate-limited") {
					throw new GitHubApiError(
						err.kind,
						"This token cannot create repositories. Create one empty private repository on GitHub, then use Link & sync.",
						err.status,
					);
				}
				throw err;
			});
			if (!created.isPrivate) throw new PublicRepoError(created.fullName);
			const repo: SyncRepoConfig = { owner: created.owner, repo: created.repo, branch: created.defaultBranch };
			// Saved before the link, so a linked device never lacks the encryption the learner chose.
			writeCreds({ firstUploadEncryption: keptFirstUpload(initialEncryption) });
			writeState({ repo, suggestedRepo: null, confirmedPublicRepo: null, publicRepoWarning: false, hadPlaintextCommits: false, remoteHeadSha: null, remoteEtag: null, remoteAhead: false, lastError: null });
			return { repo };
		},

		async linkExistingRepo(
			fullNameInput: string,
			signal?: AbortSignal,
			initialEncryption?: { meta: EncryptionMeta; key: Buffer },
			options?: { allowPublic?: boolean },
		) {
			assertNotSyncing();
			const creds = readCreds();
			if (!creds.token) throw new Error("Connect GitHub first.");
			const { owner, repo: repoName } = parseRepoFullName(fullNameInput);
			const gh = signedInClient();
			let info;
			let head: RefHeadCheck;
			try {
				info = await gh.getRepo(owner, repoName, signal);
				if (!info.isPrivate && !options?.allowPublic) {
					throw new PublicRepoError(info.fullName);
				}
				head = await gh.checkRefHead(info.owner, info.repo, info.defaultBranch, undefined, signal);
			} catch (err) {
				if (err instanceof GitHubApiError && err.kind === "unauthorized") writeState({ tokenInvalid: true, lastError: err.message });
				throw err;
			}
			const repo: SyncRepoConfig = { owner: info.owner, repo: info.repo, branch: info.defaultBranch };
			let remoteEncrypted = false;
			if (head.status === "head" && head.commitSha) {
				const tree = await gh.fetchTree(info.owner, info.repo, head.commitSha, signal);
				const manifest = await validateTreeManifest(gh, repo, tree, {
					signal,
					foreignMessage: `Repository ${info.fullName} already contains non-LearnHarness files. Pick an empty private repo or one created by LearnHarness.`,
					allowEmpty: () => {
						const state = readState();
						const baseCommitSha = loadBase(repo).meta.commitSha;
						return state.repo && repoKeyOf(state.repo) === repoKeyOf(repo)
							? canBootstrapEmptyTree(state, baseCommitSha)
							: !baseCommitSha;
					},
				});
				remoteEncrypted = Boolean(manifest?.encryption?.enabled);
			}
			const isEmpty = head.status === "empty";
			const locked = remoteEncrypted && !readCreds().encryptionKey;
			// Encryption before the first upload only fits an empty repository. Refused before linking,
			// so this device never syncs plain data after the learner asked for encryption.
			if (initialEncryption && !isEmpty && !locked) {
				throw new Error("Repository already has data. Link it without the passphrase, then enable encryption.");
			}
			writeCreds({ firstUploadEncryption: isEmpty ? keptFirstUpload(initialEncryption) : undefined });
			writeState({
				repo,
				suggestedRepo: null,
				confirmedPublicRepo: info.isPrivate ? null : info.fullName,
				publicRepoWarning: false,
				encryptionEnabled: remoteEncrypted,
				encryptionLocked: locked,
				hadPlaintextCommits: head.status === "head" && !remoteEncrypted,
				remoteHeadSha: null,
				remoteEtag: null,
				remoteAhead: head.status === "head",
				lastError: null,
			});
			return { repo, remoteEncrypted, isEmpty };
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
			const activityAtStart = deps.appActivity?.();
			const stockBusySinceStart = () => !deps.host && Boolean(deps.isIdleFallback) && (deps.appActivity?.() !== activityAtStart || !stockAppIdle());
			const opSignal = hold && signal ? AbortSignal.any([signal, hold.signal]) : (hold?.signal ?? signal);

			try {
				if (input.enabled) {
					const pass = input.passphrase ?? "";
					const gh = signedInClient();
					const repo = state.repo;
					const head = await gh.checkRefHead(repo.owner, repo.repo, repo.branch, undefined, opSignal);
					const manifest = await remoteManifestAt(gh, repo, head, opSignal, () => canBootstrapEmptyTree(state, loadBase(repo).meta.commitSha));
					if (manifest?.encryption?.enabled) {
						unlockWith(manifest.encryption, pass);
						return { unlocked: true };
					}
					// A locked device only ever unlocks. Starting new encryption from the typed text would lock out every other device.
					if (state.encryptionLocked) remoteLostEncryption();
					const { meta, key } = createEncryptionMeta(pass);
					if (head.status === "head") {
						const pre = await runSyncCore({ signal: opSignal, skipHold: true, pullOnly: true, activityAtStart });
						if (pre.status !== "synced" && pre.status !== "up-to-date") {
							throw new Error(pre.message || "Finish current work before enabling encryption.");
						}
					}
					if (stockBusySinceStart()) {
						throw new Error("LearnHarness got busy during sync. Nothing changed; sync runs again once it is idle.");
					}
					const expectedHeadSha = readState().remoteHeadSha ?? (head.status === "head" ? head.commitSha ?? null : null);
					// Kept before the push, so a stop right after it never locks this device out.
					writeCreds({ pendingEncryptionKey: key.toString("base64") });
					const result = await runSyncCore({
						signal: opSignal,
						skipHold: true,
						orphanReset: { encryption: meta, key, expectedHeadSha },
						activityAtStart,
					});
					if (result.status !== "synced") {
						throw new Error(result.message || "Could not enable encryption right now.");
					}
					writeCreds({ encryptionKey: key.toString("base64"), pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
					return { enabled: true };
				} else {
					const pre = await runSyncCore({ signal: opSignal, skipHold: true, activityAtStart });
					if (pre.status !== "synced" && pre.status !== "up-to-date") {
						throw new Error(pre.message || "Finish current work before disabling encryption.");
					}
					// GitHub took this device's push but GitHub's own changes were held back here. Switching now would drop them.
					if (pre.deferred) throw new Error("LearnHarness got busy during sync. Encryption was not changed.");
					if (stockBusySinceStart()) {
						throw new Error("LearnHarness got busy during sync. Encryption was not changed.");
					}
					const expectedHeadSha = readState().remoteHeadSha;
					const result = await runSyncCore({
						signal: opSignal,
						skipHold: true,
						orphanReset: { encryption: undefined, key: undefined, expectedHeadSha },
						activityAtStart,
					});
					if (result.status !== "synced") {
						throw new Error(result.message || "Could not disable encryption right now.");
					}
					writeCreds({ encryptionKey: undefined, pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
					return { enabled: false };
				}
			} catch (err) {
				if (err instanceof GitHubApiError && err.kind === "unauthorized") writeState({ tokenInvalid: true, lastError: err.message });
				throw err;
			} finally {
				hold?.release();
			}
		},

		/** Unlocks this device with the repository's passphrase. It cannot start encryption, whatever was typed. */
		async unlockEncryption(passphrase: string, signal?: AbortSignal) {
			assertNotSyncing();
			const state = readState();
			const creds = readCreds();
			if (!creds.token || !state.repo) throw new Error("Connect GitHub and link repository first.");
			const gh = signedInClient();
			const head = await gh.checkRefHead(state.repo.owner, state.repo.repo, state.repo.branch, undefined, signal).catch((err) => {
				if (err instanceof GitHubApiError && err.kind === "unauthorized") writeState({ tokenInvalid: true, lastError: err.message });
				throw err;
			});
			const manifest = await remoteManifestAt(gh, state.repo, head, signal);
			if (!manifest?.encryption?.enabled) remoteLostEncryption();
			unlockWith(manifest.encryption, passphrase);
			return { unlocked: true };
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

		async suggestDefaultRepo(signal?: AbortSignal): Promise<{ discovered: boolean; suggestedRepo?: string }> {
			const state = readState();
			const creds = readCreds();
			if (!creds.token || !state.userLogin || state.repo) return { discovered: false };
			const gh = signedInClient();
			try {
				const info = await gh.getRepo(state.userLogin, "learnharness-data", signal);
				writeState({ suggestedRepo: info.fullName });
				return { discovered: true, suggestedRepo: info.fullName };
			} catch {
				if (state.suggestedRepo !== null) writeState({ suggestedRepo: null });
				return { discovered: false };
			}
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
			const gh = signedInClient();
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
			writeCreds({ encryptionKey: undefined, pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
			writeState({ encryptionEnabled: false, encryptionLocked: false, encryptionMismatch: false, lastError: null });
			return runSyncCore({ signal });
		},

		async confirmPublicRepo(signal?: AbortSignal) {
			assertNotSyncing();
			const state = readState();
			const creds = readCreds();
			if (!creds.token || !state.repo) throw new Error("Connect GitHub and link repository first.");
			const gh = signedInClient();
			const info = await gh.getRepo(state.repo.owner, state.repo.repo, signal).catch((err) => {
				if (err instanceof GitHubApiError && err.kind === "unauthorized") writeState({ tokenInvalid: true, lastError: err.message });
				throw err;
			});
			writeState({
				confirmedPublicRepo: info.isPrivate ? null : info.fullName,
				publicRepoWarning: false,
				lastError: null,
			});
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
			writeCreds({ token: undefined, refreshToken: undefined, tokenExpiresAt: undefined, signInClientId: undefined, encryptionKey: undefined, pendingEncryptionKey: undefined, firstUploadEncryption: undefined });
			sweepCredentialTemps(deps.dataDirectory);
			fs.rmSync(baseRoot, { recursive: true, force: true });
			if (copies) {
				copies.loaded.clear();
				copies.written.clear();
				copies.fromEarlierRun.clear();
			}
			fs.rmSync(loadedCopiesFile, { force: true });
			return writeState({
				repo: null,
				suggestedRepo: null,
				confirmedPublicRepo: null,
				publicRepoWarning: false,
				userLogin: null,
				authMethod: null,
				tokenInvalid: false,
				encryptionEnabled: false,
				encryptionLocked: false,
				encryptionMismatch: false,
				hadPlaintextCommits: false,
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
	if (!status.connected || !status.repo || !status.autoSync || status.encryptionLocked || status.encryptionMismatch || status.publicRepoWarning || status.tokenInvalid || status.busy) return;
	await controller.sync({ signal: ctx.signal, skipHold: true });
}

/** App events that mean LearnHarness is writing or about to write learning data. */
const APP_DATA_EVENTS: ReadonlySet<string> = new Set([
	"turn-started", "turn-settled", "jobs-changed", "activity-changed", "chats-changed",
	"sources-changed", "record-changed", "compaction-changed", "side-chats-changed",
]);
/** Without host hooks, push after the app has sent no data event for this long. */
const QUIET_SYNC_MS = 5_000;
/** Without host hooks, check this often whether other plugins saved their files (no app event says so). */
const FILE_WATCH_MS = 5_000;
/** Without host hooks, a side question left unanswered counts as running this long after its chat's last event. */
const SIDE_ANSWER_MAX_MS = 5 * 60_000;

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
	}, () => {
		// The folder exists only once Session Notes is on. A read that fails now is tried again at the next check.
		try { return fs.readdirSync(path.join(ctx.learning.directory, SESSION_NOTES_DIR)).map((name) => `${SESSION_NOTES_DIR}/${name}`).filter(isSessionNotePath); }
		catch { return []; }
	});
	// A side question's answer streams with no busy flag, job file or event. Its saved question shows it.
	const sideAnswers = hostControl ? null : createSideAnswerWatch(ctx.learning.directory, SIDE_ANSWER_MAX_MS);
	// Set when Sync now found the app busy: the retry at the next quiet moment runs even with Automatic sync off.
	let syncRequested = false;
	const controller = createSyncController({
		learningDirectory: ctx.learning.directory,
		dataDirectory: ctx.dataDirectory,
		dataFormats: hostControl?.dataFormats ?? DEFAULT_DATA_FORMATS,
		host: hostControl,
		apiBase: process.env.LH_GITHUB_API_BASE,
		oauthBase: process.env.LH_GITHUB_OAUTH_BASE,
		isIdleFallback: () => !ctx.learning.listSessions().some((s) => s.busy || s.compacting) && !sideAnswers?.running(),
		appActivity: () => appEvents,
		onLocalFilesWritten: (paths) => fileWatch?.reset(paths),
		onStateChange: (status) => {
			if (!ctx.signal.aborted) ctx.events.emit("state", status);
		},
	});
	activeControllers.set(ctx.dataDirectory, controller);

	// Rate-limit retry: wait as GitHub asks (bounded) and resume reusing cached blobs.
	const MAX_RATE_LIMIT_WAIT_SEC = 120;
	const MAX_RATE_LIMIT_AUTO_RETRIES = 10;
	let rateLimitTimer: ReturnType<typeof setTimeout> | undefined;
	let rateLimitRetries = 0;
	const clearRateLimitRetry = () => {
		if (rateLimitTimer !== undefined) {
			clearTimeout(rateLimitTimer);
			rateLimitTimer = undefined;
		}
	};
	const queueRetryIfDeferred = (res: SyncRunResult | undefined, requested = false) => {
		if (!hostControl && !ctx.signal.aborted && res && (res.status === "busy" || res.deferred)) {
			if (requested) syncRequested = true;
			quietSync.poke();
		}
	};
	const scheduleRateLimitRetry = (error: unknown) => {
		if (ctx.signal.aborted || !(error instanceof GitHubApiError) || error.kind !== "rate-limited") return;
		const waitSec = error.retryAfterSec ?? 60;
		if (waitSec > MAX_RATE_LIMIT_WAIT_SEC || rateLimitRetries >= MAX_RATE_LIMIT_AUTO_RETRIES) return;
		rateLimitRetries++;
		clearRateLimitRetry();
		rateLimitTimer = setTimeout(() => {
			rateLimitTimer = undefined;
			void runControllerSync().then((res) => queueRetryIfDeferred(res)).catch(() => { /* error recorded in state */ });
		}, Math.max(1, waitSec) * 1_000);
		if (typeof rateLimitTimer === "object" && "unref" in rateLimitTimer) rateLimitTimer.unref();
	};
	const runControllerSync = async (opts?: { initialEncryption?: { meta: EncryptionMeta; key: Buffer } }) => {
		clearRateLimitRetry();
		try {
			const res = await controller.sync({ signal: ctx.signal, ...opts });
			if (res.status === "synced" || res.status === "up-to-date") rateLimitRetries = 0;
			return res;
		} catch (error) {
			scheduleRateLimitRetry(error);
			throw error;
		}
	};

	// Stock app: no idle hook, so push once the app has been quiet for QUIET_SYNC_MS after
	// its last data event. Every event also counts toward the write guard in sync.
	// Busy, or pushed but GitHub's changes still waiting here: try again after the next quiet stretch.
	const quietSync = createQuietScheduler(QUIET_SYNC_MS, async () => {
		const st = controller.getStatus();
		const requested = syncRequested;
		if (ctx.signal.aborted || !st.connected || !st.repo || (!st.autoSync && !requested) || st.encryptionLocked || st.encryptionMismatch || st.publicRepoWarning || st.tokenInvalid) {
			syncRequested = false;
			return "done";
		}
		if (st.busy) return "retry";
		let again = false;
		try {
			const res = await runControllerSync();
			again = res.status === "busy" || res.deferred === true;
			return again ? "retry" : "done";
		} finally {
			if (!again) syncRequested = false;
		}
	});

	// Non-blocking background boot ETag check + live pull/push (never delays server boot).
	const bootCheckPromise = (async () => {
		const st = controller.getStatus();
		if (ctx.signal.aborted || !st.connected || !st.repo || !st.autoSync || st.encryptionLocked || st.encryptionMismatch || st.publicRepoWarning || st.tokenInvalid) return;
		const { ahead } = await controller.checkRemoteAhead(ctx.signal);
		if ((ahead || controller.hasPendingLocalChanges()) && !ctx.signal.aborted && !controller.getStatus().tokenInvalid) {
			const res = await runControllerSync().catch(() => undefined);
			queueRetryIfDeferred(res);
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
		const res = await runControllerSync();
		// Stock app: the click found the app busy. Hand it to the quiet scheduler, so it is not lost.
		queueRetryIfDeferred(res, true);
		return res;
	});
	ctx.handle("device-start", (input) => {
		const r = record(input);
		return controller.startDeviceLogin(typeof r.clientId === "string" ? r.clientId : undefined, ctx.signal);
	});
	ctx.handle("device-poll", async () => {
		const res = await controller.pollDeviceLogin(ctx.signal);
		if (res.status === "authorized") {
			const discovery = await controller.suggestDefaultRepo(ctx.signal);
			return { ...res, ...discovery };
		}
		return res;
	});
	ctx.handle("device-cancel", () => controller.cancelDeviceLogin());
	ctx.handle("connect-pat", async (input) => {
		const r = record(input);
		const res = await controller.connectPat(typeof r.token === "string" ? r.token : "", ctx.signal);
		const discovery = await controller.suggestDefaultRepo(ctx.signal);
		return { ...res, ...discovery };
	});
	ctx.handle("create-repo", async (input) => {
		const r = record(input);
		const pass = typeof r.passphrase === "string" && r.passphrase.length > 0 ? r.passphrase : undefined;
		const initialEncryption = pass ? createEncryptionMeta(pass) : undefined;
		const created = await controller.createAndLinkRepo(typeof r.name === "string" ? r.name : undefined, ctx.signal, initialEncryption);
		const syncResult = await runControllerSync({ initialEncryption });
		queueRetryIfDeferred(syncResult, true);
		return { ...created, syncResult };
	});
	ctx.handle("link-repo", async (input) => {
		const r = record(input);
		const pass = typeof r.passphrase === "string" && r.passphrase.length > 0 ? r.passphrase : undefined;
		const initialEncryption = pass ? createEncryptionMeta(pass) : undefined;
		const allowPublic = r.allowPublic === true;
		let linked: { repo: SyncRepoConfig; remoteEncrypted: boolean; isEmpty: boolean };
		try {
			linked = await controller.linkExistingRepo(
				typeof r.fullName === "string" ? r.fullName : "",
				ctx.signal,
				initialEncryption,
				{ allowPublic },
			);
		} catch (error) {
			if (error instanceof PublicRepoError) {
				return { needsPublicConfirm: true, fullName: error.repoFullName };
			}
			throw error;
		}
		if (linked.remoteEncrypted && controller.getStatus().encryptionLocked) {
			return linked;
		}
		const syncResult = await runControllerSync({ initialEncryption });
		queueRetryIfDeferred(syncResult, true);
		return { ...linked, syncResult };
	});
	ctx.handle("set-encryption", async (input) => {
		const r = record(input);
		clearRateLimitRetry();
		const res = await controller.setEncryption(
			{ enabled: r.enabled === true, passphrase: typeof r.passphrase === "string" ? r.passphrase : undefined },
			ctx.signal,
		);
		if ("unlocked" in res && res.unlocked) {
			const syncResult = await runControllerSync();
			queueRetryIfDeferred(syncResult, true);
			return { ...res, syncResult };
		}
		return res;
	});
	ctx.handle("unlock-encryption", async (input) => {
		const r = record(input);
		const res = await controller.unlockEncryption(typeof r.passphrase === "string" ? r.passphrase : "", ctx.signal);
		const syncResult = await runControllerSync();
		queueRetryIfDeferred(syncResult, true);
		return { ...res, syncResult };
	});
	ctx.handle("accept-unencrypted", () => controller.acceptUnencryptedRemote(ctx.signal));
	ctx.handle("accept-public-repo", () => controller.confirmPublicRepo(ctx.signal));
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
	ctx.handle("disconnect", () => {
		clearRateLimitRetry();
		rateLimitRetries = 0;
		return controller.disconnect();
	});

	// Automatic bidirectional sync after the host settles idle (when host hooks are available).
	const offIdle = hostControl?.onIdle(() => {
		const st = controller.getStatus();
		if (ctx.signal.aborted || !st.connected || !st.repo || !st.autoSync || st.encryptionLocked || st.encryptionMismatch || st.publicRepoWarning || st.tokenInvalid) return;
		void runControllerSync().catch(() => { /* error recorded in state */ });
	});

	const offAppEvents = ctx.events.on((event) => {
		if (!APP_DATA_EVENTS.has(event.type)) return;
		if (event.type === "side-chats-changed" && typeof event.chatId === "string") sideAnswers?.changed(event.chatId);
		if (event.type === "record-changed" && typeof event.chatId === "string") sideAnswers?.recordChanged(event.chatId);
		appEvents++;
		if (!hostControl && !ctx.signal.aborted) quietSync.poke();
	});

	// Passive 0-quota ETag polling: quietly auto-pulls when remote moves ahead and the host is idle.
	const pollTimer = setInterval(() => {
		if (ctx.signal.aborted) return;
		void controller.checkRemoteAhead(ctx.signal).then(({ ahead }) => {
			if (!ahead || ctx.signal.aborted) return;
			const st = controller.getStatus();
			if (st.autoSync && !st.encryptionLocked && !st.encryptionMismatch && !st.publicRepoWarning && !st.tokenInvalid && !st.busy) {
				void runControllerSync().then((res) => queueRetryIfDeferred(res)).catch(() => { /* recorded in state */ });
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
		clearRateLimitRetry();
		quietSync.dispose();
		sideAnswers?.dispose();
		offAppEvents();
		offIdle?.();
		if (activeControllers.get(ctx.dataDirectory) === controller) {
			activeControllers.delete(ctx.dataDirectory);
		}
	};
}
