/**
 * LearnHarness GitHub Sync frontend:
 *   - 3-step Settings flow (Sign in -> Auto-discover or Link/Create -> Done).
 *   - Optional pre-upload encryption offered before commit #1 so plaintext never
 *     touches GitHub history.
 *   - Per-render widget scope (zero PluginUiHost portal leaks) + draft/focus
 *     preservation across background SSE updates.
 *   - Serialized RFC 8628 Device Flow polling (honors slow_down & survives remount).
 *   - Draft-preserving stale-tab submission guard awaiting non-blocking boot check.
 */

import type {
	PluginAction,
	PluginFrontendContext,
	PluginSubmission,
	PluginSubmissionContext,
} from "learnharness-plugin-api";
import type { PublicSyncStatus, SyncRunResult } from "./backend.ts";
import { actionReloads, needsReload, nextWaitMark, syncActionName, type WaitMark } from "./sync-label.ts";

const SYNC_ICON =
	'<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>';
const PAT_CREATE_URL = "https://github.com/settings/personal-access-tokens/new";
const RESTART_NOTE = "Flashcards and plugin settings from your other computer will show after you restart LearnHarness.";
const ENC_HONEST_NOTE = "File names will stay visible on GitHub.";
const ENC_FORGET_NOTE = "Forget the passphrase and nobody will be able to open the GitHub copy.";
const PLAINTEXT_HISTORY_WARNING = "Older uploads will stay readable in this repo's GitHub history. A new repo will start clean.";

const ICONS = {
	github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>',
	clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
	cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
	monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><path d="M8 21h8"/><path d="M12 17v4"/>',
	chats: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
	graph: '<circle cx="12" cy="4.5" r="2.5"/><path d="m10.2 6.3-3.9 3.9"/><circle cx="4.5" cy="12" r="2.5"/><path d="M7 12h10"/><circle cx="19.5" cy="12" r="2.5"/><path d="m13.8 17.7 3.9-3.9"/><circle cx="12" cy="19.5" r="2.5"/>',
	cards: '<rect width="16" height="12" x="6" y="8" rx="2"/><path d="M2 14V6a2 2 0 0 1 2-2h12"/>',
	prompts: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M16 13H8"/><path d="M16 17H8"/>',
	themes: '<circle cx="13.5" cy="6.5" r="1"/><circle cx="17.5" cy="10.5" r="1"/><circle cx="8.5" cy="7.5" r="1"/><circle cx="6.5" cy="12.5" r="1"/><path d="M12 2a10 10 0 0 0 0 20c.93 0 1.65-.75 1.65-1.69 0-.44-.18-.84-.44-1.13-.29-.29-.44-.65-.44-1.13a1.64 1.64 0 0 1 1.67-1.67h2c3.05 0 5.56-2.5 5.56-5.55C21.97 6.01 17.46 2 12 2z"/>',
	key: '<path d="m15.5 7.5 2.3 2.3a1 1 0 0 0 1.4 0l2.1-2.1a1 1 0 0 0 0-1.4L19 4"/><path d="m21 2-9.6 9.6"/><circle cx="7.5" cy="15.5" r="5.5"/>',
	models: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
	folder: '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
	lock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
	unlock: '<rect width="18" height="11" x="3" y="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
} as const;

/** One small line icon. The shapes are constants above, never user text. */
function icon(name: keyof typeof ICONS, className = "lh-sync-icon"): HTMLSpanElement {
	const span = el("span", className);
	span.setAttribute("aria-hidden", "true");
	span.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
	return span;
}

/** Icon plus one short word, used to show what syncs and what stays. */
function chip(name: keyof typeof ICONS, label: string): HTMLSpanElement {
	const node = el("span", "lh-sync-chip");
	node.append(icon(name), label);
	return node;
}

function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className?: string,
	text?: string,
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
}

function scopeRow(iconName: keyof typeof ICONS, label: string, chips: HTMLElement[]): HTMLDivElement {
	const row = el("div", "lh-sync-scope");
	const head = el("span", "lh-sync-scope-label");
	head.append(icon(iconName), label);
	const list = el("div", "lh-sync-chips");
	list.append(...chips);
	row.append(head, list);
	return row;
}

function encHeading(on: boolean): HTMLHeadingElement {
	const h = el("h4", `lh-sync-h4 lh-sync-enc-head${on ? " is-on" : ""}`);
	h.append(icon(on ? "lock" : "unlock"), on ? "Encryption on" : "Encryption off");
	return h;
}

function formatTime(iso: string | null): string {
	if (!iso) return "Never";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
	return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

function extractDraftText(input: PluginSubmission): string {
	if (input.type === "text" || input.type === "thinking") return input.content.text;
	if (input.type === "answer") {
		return [input.answer.text, input.answer.other, input.thinking.text, input.readingThinking.text]
			.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
			.join("\n\n");
	}
	const parts = [input.thinking.text];
	if (input.type === "plugin-question-answer") parts.push(input.readingThinking.text);
	return parts.filter((s) => s.trim().length > 0).join("\n\n");
}

function isSafeExternalUri(uri: string): boolean {
	try {
		const parsed = new URL(uri);
		if (parsed.protocol === "https:") return true;
		if (parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")) return true;
	} catch { /* invalid */ }
	return false;
}

export async function activate(ctx: PluginFrontendContext): Promise<() => void> {
	let status: PublicSyncStatus | null = null;
	let bootCheckAwaited = false;
	// When this window loaded. Files that sync wrote before it are already on screen. The page
	// start is never later than the moment the sidebar read its data, so no write slips through.
	const loadedAt = performance.timeOrigin;
	// Set when Sync now found LearnHarness busy: the backend retries by itself once the app is idle.
	let waiting: WaitMark | null = null;
	const listeners = new Set<() => void>();
	const notify = () => {
		ctx.refreshActions();
		for (const fn of [...listeners]) fn();
	};

	function noteSyncResult(res?: SyncRunResult) {
		if (!res) return;
		const hadMark = waiting !== null;
		waiting = nextWaitMark(res, status);
		if (hadMark || waiting) notify();
	}

	async function refreshStatus(): Promise<PublicSyncStatus | null> {
		if (ctx.signal.aborted) return status;
		try {
			status = await ctx.call<PublicSyncStatus>("status");
			notify();
		} catch { /* backend unavailable during shutdown */ }
		return status;
	}

	const offNote = ctx.onNotification((note) => {
		if (note.topic === "state" && note.data && typeof note.data === "object") {
			status = note.data as PublicSyncStatus;
			notify();
		}
	});
	const offResync = ctx.onResync(() => { void refreshStatus(); });

	const staleOverride = new Map<string, string>();

	function promptStaleTab(
		opts: { diskCount: number; localCount: number; remoteAheadOnly: boolean; draftText: string },
		dialogSignal: AbortSignal,
	): Promise<"refresh" | "send" | "cancel"> {
		return new Promise((resolve) => {
			if (dialogSignal.aborted) { resolve("cancel"); return; }
			const hostHooks = Boolean(status?.hostHooksAvailable);
			const hasDraft = opts.draftText.trim().length > 0;
			const bodyText = hostHooks
				? (opts.remoteAheadOnly
					? "Another device pushed updates to GitHub. Sync now to load any newer messages in place (your typed draft stays intact), or send anyway."
					: `This tab shows ${opts.localCount} messages, while your synced copy has ${opts.diskCount}. Load the latest messages in place (your typed draft stays intact), or send anyway onto the latest messages.`)
				: (opts.remoteAheadOnly
					? (hasDraft
						? "Another device pushed updates to GitHub. Syncing reloads this window; your draft gets copied so you can paste it after reload, or send anyway."
						: "Another device pushed updates to GitHub. Syncing reloads this window to show newer messages, or send anyway.")
					: (hasDraft
						? `This tab shows ${opts.localCount} messages, while your synced copy has ${opts.diskCount}. Reloading shows the latest messages; your draft gets copied so you can paste it after reload, or send anyway onto the latest messages.`
						: `This tab shows ${opts.localCount} messages, while your synced copy has ${opts.diskCount}. Reloading shows the latest messages, or send anyway onto the latest messages.`));
			let settled = false;
			const finish = (choice: "refresh" | "send" | "cancel") => {
				if (settled) return;
				settled = true;
				handle.dispose();
				resolve(choice);
			};
			const handle = ctx.ui.openDialog(
				{
					title: opts.remoteAheadOnly ? "Updates available on GitHub" : "Session updated on another device",
					onClose: () => finish("cancel"),
					content(container, signal) {
						const wrap = el("div", "lh-sync-dialog");
						wrap.append(
							el("h3", "lh-sync-h3", opts.remoteAheadOnly ? "Newer changes are waiting on GitHub" : "This lesson has newer messages"),
							el("p", "lh-sync-muted", bodyText),
						);
						const row = el("div", "lh-sync-row");
						const refreshSlot = el("div");
						const sendSlot = el("div");
						row.append(refreshSlot, sendSlot);
						wrap.append(row);
						container.append(wrap);
						let copying = false;
						let errEl: HTMLElement | null = null;
						const showCopyError = () => {
							const msg = "Could not copy your draft. Copy your draft first, then reload or send anyway.";
							if (!errEl) {
								errEl = el("p", "lh-sync-err", msg);
								wrap.append(errEl);
							} else {
								errEl.textContent = msg;
							}
						};
						ctx.ui.mountButton(refreshSlot, {
							label: opts.remoteAheadOnly ? "Sync & load latest" : "Load latest messages",
							variant: "default",
							onClick: async () => {
								if (copying) return;
								if (!hostHooks && hasDraft) {
									copying = true;
									try {
										if (typeof navigator === "undefined" || typeof navigator.clipboard?.writeText !== "function") {
											throw new Error("Clipboard unavailable");
										}
										await navigator.clipboard.writeText(opts.draftText);
									} catch {
										copying = false;
										showCopyError();
										return;
									}
								}
								finish("refresh");
							},
						}, { signal });
						ctx.ui.mountButton(sendSlot, {
							label: opts.remoteAheadOnly ? "Send anyway" : "Send anyway onto latest",
							variant: "outline",
							onClick: () => finish("send"),
						}, { signal });
					},
				},
				{ signal: dialogSignal },
			);
			dialogSignal.addEventListener("abort", () => finish("cancel"), { once: true });
		});
	}

	const offInterceptor = ctx.registerSubmissionInterceptor({
		id: "stale-tab-guard",
		priority: 10,
		async intercept(input: PluginSubmission, context: PluginSubmissionContext) {
			// Gate the first send briefly on the non-blocking background boot ETag check.
			if (!bootCheckAwaited) {
				bootCheckAwaited = true;
				try {
					status = await ctx.call<PublicSyncStatus>("wait-boot-check", { timeoutMs: 2000 });
					notify();
				} catch { /* proceed with current status */ }
			}
			const fresh = status?.sessionFreshness[context.sessionId];
			const tabCount = context.messages.length;
			const tabLastId = (context.messages.at(-1) as { id?: string } | undefined)?.id;
			const isDiskStale = Boolean(
				fresh && (
					fresh.messageCount > tabCount ||
					(tabLastId !== undefined && fresh.lastMessageId !== undefined && fresh.lastMessageId !== tabLastId && fresh.messageCount >= tabCount)
				),
			);
			const isRemoteAhead = Boolean(status?.connected && status.repo && status.remoteAhead && !status.encryptionLocked);
			if (!isDiskStale && !isRemoteAhead) return input;

			const overrideKey = `${fresh?.messageCount ?? 0}:${status?.remoteHeadSha ?? ""}:${isRemoteAhead ? 1 : 0}`;
			if (staleOverride.get(context.sessionId) === overrideKey) return input;

			const dialogSignal = AbortSignal.any([ctx.signal, context.signal]);
			const choice = await promptStaleTab(
				{
					diskCount: fresh?.messageCount ?? tabCount,
					localCount: tabCount,
					remoteAheadOnly: !isDiskStale && isRemoteAhead,
					draftText: extractDraftText(input),
				},
				dialogSignal,
			);
			if (choice === "refresh") {
				if (isRemoteAhead) {
					await ctx.call("sync").catch(() => {});
					await refreshStatus();
				}
				if (status?.hostHooksAvailable) {
					await ctx.call("refresh-session", { chatId: context.sessionId }).catch(() => {});
				} else {
					window.location.reload();
				}
				return null;
			}
			if (choice === "send") {
				staleOverride.set(context.sessionId, overrideKey);
				return input;
			}
			return null;
		},
	});

	function showSyncSummaryDialog(result: SyncRunResult) {
		const wroteFiles = Boolean(result.changedLocal && !status?.hostHooksAvailable);
		const dialog = ctx.ui.openDialog(
			{
				title: "GitHub Sync",
				content(container, signal) {
					const wrap = el("div", "lh-sync-dialog");
					wrap.append(el("h3", "lh-sync-h3", result.message));
					if (wroteFiles) {
						wrap.append(
							el(
								"p",
								"lh-sync-muted",
								result.touchesPluginData
									? `Reload this window to show updated chats and graph. ${RESTART_NOTE}`
									: "Reload this window to show updated chats and graph.",
							),
						);
					}
					if (result.resolutions.length > 0) {
						const list = el("ul", "lh-sync-list");
						for (const note of result.resolutions) {
							const item = el("li");
							item.append(el("strong", undefined, `${note.label ?? note.path}: `), document.createTextNode(note.detail));
							if (note.chatId) {
								const openLink = el("button", "lh-sync-inline-link", "Open copy");
								openLink.type = "button";
								openLink.addEventListener("click", () => {
									dialog.dispose();
									ctx.app.openSession(note.chatId!);
								});
								item.append(" ", openLink);
							}
							list.append(item);
						}
						wrap.append(list);
					}
					if (result.warnings.length > 0) {
						for (const w of result.warnings) wrap.append(el("p", "lh-sync-warn", w));
					}
					const btnRow = el("div", "lh-sync-row");
					if (wroteFiles) {
						const reloadSlot = el("div");
						btnRow.append(reloadSlot);
						ctx.ui.mountButton(reloadSlot, {
							label: "Reload window",
							variant: "default",
							onClick: () => window.location.reload(),
						}, { signal });
					}
					const closeSlot = el("div");
					btnRow.append(closeSlot);
					wrap.append(btnRow);
					container.append(wrap);
					ctx.ui.mountButton(closeSlot, {
						label: "Done",
						variant: wroteFiles ? "outline" : "default",
						onClick: () => dialog.dispose(),
					}, { signal });
				},
			},
			{ signal: ctx.signal },
		);
	}

	const syncAction: PluginAction = {
		id: "sync-now",
		icon: SYNC_ICON,
		shortcut: { scope: "app", defaultBinding: "mod+shift+y" },
		get name() {
			return syncActionName(status, waiting, loadedAt);
		},
		disabled: () => Boolean(status?.busy),
		async run() {
			const current = status ?? (await refreshStatus());
			if (!current?.connected || !current.repo || current.encryptionLocked || current.encryptionMismatch || current.publicRepoWarning || current.tokenInvalid) {
				ctx.app.openSettings();
				return;
			}
			// The label says Reload to see updates: the click reloads, it does not sync.
			if (actionReloads(current, waiting, loadedAt)) {
				window.location.reload();
				return;
			}
			try {
				const result = await ctx.call<SyncRunResult>("sync");
				await refreshStatus();
				noteSyncResult(result);
				if (
					(result.changedLocal && !status?.hostHooksAvailable) ||
					result.resolutions.length > 0 ||
					result.warnings.length > 0
				) {
					showSyncSummaryDialog(result);
				}
			} catch {
				await refreshStatus();
				ctx.app.openSettings();
			}
		},
	};

	const offAction = ctx.registerAction(syncAction);
	const offPlace = ctx.placeAction({ id: "sidebar-sync", actionId: "sync-now", location: "sidebar" });

	const offSettings = ctx.registerSettings((container, signal) => {
		let pollTimeout: ReturnType<typeof setTimeout> | null = null;
		let pollActive = false;
		let pollIntervalSec = 5;
		let renderScope: AbortController | null = null;
		let feedback = "";
		let feedbackKind: "ok" | "err" | "warn" = "ok";
		let lastSeenBackendError: string | null = null;
		let confirmingDisconnect = false;
		let confirmingDisableEnc = false;
		let pendingPublicConfirm: string | null = null;
		let appliedSuggestedRepo: string | null = null;
		let lastScreenKey = "";

		const drafts = {
			pat: "",
			clientId: "",
			createName: "learnharness-data",
			existingRepo: "",
			initEncPass: "",
			initEncConfirm: "",
			unlockPass: "",
			encPass: "",
			encConfirm: "",
		};
		const openDetails = {
			pat: false,
			adv: false,
			existing: false,
			createAlt: false,
			initEnc: false,
			replaceToken: false,
		};

		const stopPoll = () => {
			pollActive = false;
			if (pollTimeout !== null) {
				clearTimeout(pollTimeout);
				pollTimeout = null;
			}
		};

		function setFeedback(text: string, kind: "ok" | "err" | "warn" = "ok") {
			feedback = text;
			feedbackKind = kind;
			render(true);
		}

		function scheduleNextPoll(delaySec: number) {
			if (!pollActive || signal.aborted) return;
			if (pollTimeout !== null) clearTimeout(pollTimeout);
			pollTimeout = setTimeout(() => {
				pollTimeout = null;
				void runDevicePollTick();
			}, Math.max(5, delaySec) * 1000);
		}

		async function runDevicePollTick() {
			if (!pollActive || signal.aborted) return;
			try {
				const res = await ctx.call<{
					status: string;
					interval?: number;
					userLogin?: string;
					discovered?: boolean;
					repo?: { owner: string; repo: string };
					remoteEncrypted?: boolean;
					syncResult?: SyncRunResult;
					syncError?: string;
				}>("device-poll");
				if (!pollActive || signal.aborted) return;
				if (res.status === "authorized") {
					stopPoll();
					await refreshStatus();
					setFeedback(`Connected as @${res.userLogin ?? "github"}.`, "ok");
					return;
				}
				if (res.status === "expired" || res.status === "denied") {
					stopPoll();
					await refreshStatus();
					setFeedback(`GitHub sign-in ${res.status}. Try again.`, "err");
					return;
				}
				if (typeof res.interval === "number" && res.interval > pollIntervalSec) {
					pollIntervalSec = res.interval;
				}
				scheduleNextPoll(pollIntervalSec);
			} catch {
				pollIntervalSec = Math.min(30, pollIntervalSec + 5);
				scheduleNextPoll(pollIntervalSec);
			}
		}

		function startDevicePolling(intervalSec: number) {
			if (pollActive) return;
			pollActive = true;
			pollIntervalSec = Math.max(5, intervalSec);
			scheduleNextPoll(pollIntervalSec);
		}

		function screenKeyOf(s: PublicSyncStatus | null): string {
			if (!s) return "loading";
			return [
				s.connected ? "1" : "0",
				s.authMethod ?? "",
				s.repo ? `${s.repo.owner}/${s.repo.repo}` : "",
				s.suggestedRepo ?? "",
				pendingPublicConfirm ?? "",
				s.pendingDeviceFlow ? "devflow" : "idle",
				s.encryptionLocked ? "locked" : s.encryptionEnabled ? "enc" : "plain",
				s.encryptionMismatch ? "mismatch" : "",
				s.hadPlaintextCommits ? "hadplain" : "",
				s.publicRepoWarning ? "pubwarn" : "",
				s.tokenInvalid ? "tokbad" : "",
				s.gitPluginInstalled ? "gitwarn" : "",
				s.busy ? "busy" : "",
			].join("|");
		}

		function bindDraft(input: HTMLInputElement, key: keyof typeof drafts, fieldName: string) {
			input.dataset.syncField = fieldName;
			input.value = drafts[key];
			input.addEventListener("input", () => {
				drafts[key] = input.value;
				if (fieldName === "existingRepo" && pendingPublicConfirm !== null) {
					pendingPublicConfirm = null;
					render(true);
				}
			});
		}

		function mountPublicRepoWarning(
			parent: HTMLElement,
			disabled: boolean,
			childSignal: AbortSignal,
			onContinue: () => Promise<void>,
		) {
			const box = el("div", "lh-sync-banner");
			box.append(el("p", "lh-sync-warn", "This repository is public, so anyone on GitHub can read your synced data."));
			const slot = el("div");
			box.append(slot);
			ctx.ui.mountButton(slot, {
				label: "Continue anyway",
				variant: "outline",
				disabled,
				onClick: onContinue,
			}, { signal: childSignal });
			parent.append(box);
		}

		function validateOptionalInitialPassphrase(): { ok: true; passphrase?: string } | { ok: false } {
			const pass = drafts.initEncPass;
			const confirm = drafts.initEncConfirm;
			if (!pass && !confirm) return { ok: true };
			if (pass.length < 8) {
				setFeedback("Choose an encryption passphrase of at least 8 characters (or leave blank to sync without encryption).", "err");
				return { ok: false };
			}
			if (pass !== confirm) {
				setFeedback("Encryption passphrases do not match.", "err");
				return { ok: false };
			}
			return { ok: true, passphrase: pass };
		}

		function renderStatusCard(s: PublicSyncStatus, childSignal: AbortSignal): HTMLElement | null {
			const card = el("div", "lh-sync-card");
			// Before sign-in the page title already says GitHub Sync; the card only carries messages.
			if (s.connected || s.repo) {
				const header = el("div", "lh-sync-header");
				header.append(el("strong", undefined, s.connected ? `Connected as @${s.userLogin ?? "GitHub"}` : "GitHub Sync"));
				const badgeSlot = el("div");
				header.append(badgeSlot);
				card.append(header);
				ctx.ui.mountBadge(
				badgeSlot,
				{
					text: s.busy
						? "Syncing…"
						: s.tokenInvalid
							? s.authMethod === "device" ? "Sign in again" : "Needs new token"
							: s.encryptionLocked
								? "Locked"
								: s.encryptionMismatch || s.publicRepoWarning
									? "Action needed"
									: s.remoteAhead
										? "Updates ready"
										: s.connected && s.repo
											? "Ready"
											: "Setup needed",
				},
				{ signal: childSignal },
				);
			}

			if (s.repo) {
				const meta = el("p", "lh-sync-meta");
				const repoLink = el("a", "lh-sync-link", `${s.repo.owner}/${s.repo.repo}`);
				repoLink.href = `https://github.com/${s.repo.owner}/${s.repo.repo}`;
				repoLink.target = "_blank";
				repoLink.rel = "noreferrer";
				const repoPart = el("span");
				repoPart.append(icon("github"), repoLink);
				const timePart = el("span");
				timePart.title = "Last synced";
				timePart.append(icon("clock"), formatTime(s.lastSyncAt));
				meta.append(repoPart, timePart);
				card.append(meta);
			}

			if (needsReload(s, loadedAt)) {
				const reloadBox = el("div", "lh-sync-banner");
				reloadBox.append(
					el(
						"p",
						"lh-sync-muted",
						"Synced updates are on disk. Reload this window to show the latest chats and graph.",
					),
				);
				const reloadSlot = el("div");
				reloadBox.append(reloadSlot);
				ctx.ui.mountButton(reloadSlot, {
					label: "Reload window",
					variant: "outline",
					onClick: () => window.location.reload(),
				}, { signal: childSignal });
				card.append(reloadBox);
			}

			if (s.restartToSeePluginData) {
				const restartBox = el("div", "lh-sync-banner");
				restartBox.append(el("p", "lh-sync-muted", RESTART_NOTE));
				card.append(restartBox);
			}

			if (s.encryptionMismatch) {
				const mismatchBox = el("div", "lh-sync-banner");
				mismatchBox.append(el("p", "lh-sync-warn", "This repository is unencrypted on GitHub, while this device expects encryption."));
				const acceptSlot = el("div");
				mismatchBox.append(acceptSlot);
				ctx.ui.mountButton(acceptSlot, {
					label: "Accept unencrypted repository",
					variant: "outline",
					disabled: s.busy,
					onClick: async () => {
						try {
							const res = await ctx.call<SyncRunResult>("accept-unencrypted");
							await refreshStatus();
							setFeedback(res.message, "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
				card.append(mismatchBox);
			}

			if (s.gitPluginInstalled) {
				const gitBox = el("div", "lh-sync-banner");
				gitBox.append(el("p", "lh-sync-warn", "The learnharness-git plugin is installed and can upload this plugin's token and data folder."));
				card.append(gitBox);
			}

			if (s.publicRepoWarning) {
				mountPublicRepoWarning(card, s.busy, childSignal, async () => {
					try {
						const res = await ctx.call<SyncRunResult>("accept-public-repo");
						await refreshStatus();
						noteSyncResult(res);
						setFeedback(res.message, res.warnings.length > 0 ? "warn" : "ok");
					} catch (err) {
						await refreshStatus();
						if (status?.publicRepoWarning) setFeedback("", "ok");
						else setFeedback(err instanceof Error ? err.message : String(err), "err");
					}
				});
			}

			const primaryMsg = feedback || s.lastError || "";
			const primaryKind: "ok" | "err" | "warn" = feedback ? feedbackKind : "err";
			if (primaryMsg) {
				card.append(el("p", primaryKind === "err" ? "lh-sync-err" : primaryKind === "warn" ? "lh-sync-warn" : "lh-sync-ok", primaryMsg));
			}
			return card.children.length > 0 ? card : null;
		}

		function mountPatForm(parent: HTMLElement, primary: boolean, childSignal: AbortSignal, opts: { replacing?: boolean } = {}) {
			const help = el("p", "lh-sync-muted");
			help.append(opts.replacing ? "Paste new " : "Create one ");
			const patLink = el("a", "lh-sync-link", "Fine-Grained Personal Access Token");
			patLink.href = PAT_CREATE_URL;
			patLink.target = "_blank";
			patLink.rel = "noreferrer";
			help.append(
				patLink,
				opts.replacing
					? " with Contents: Read and write on your sync repository."
					: " scoped to your private sync repository with Contents: Read & Write.",
			);
			const patInput = el("input", "lh-sync-input");
			patInput.type = "password";
			patInput.placeholder = "github_pat_…";
			bindDraft(patInput, "pat", "pat");
			const patBtnSlot = el("div", "lh-sync-row");
			parent.append(help, patInput, patBtnSlot);
			ctx.ui.mountButton(patBtnSlot, {
				label: opts.replacing ? "Save new token" : "Connect with token",
				variant: primary ? "default" : "outline",
				onClick: async () => {
					try {
						const res = await ctx.call<{
							userLogin: string;
							discovered?: boolean;
							suggestedRepo?: string;
						}>("connect-pat", { token: patInput.value });
						drafts.pat = "";
						await refreshStatus();
						setFeedback(
							opts.replacing ? `Token updated for @${res.userLogin}.` : `Connected as @${res.userLogin}.`,
							"ok",
						);
					} catch (err) {
						setFeedback(err instanceof Error ? err.message : String(err), "err");
					}
				},
			}, { signal: childSignal });
		}

		function mountReplaceTokenBody(parent: HTMLElement, s: PublicSyncStatus, primary: boolean, childSignal: AbortSignal) {
			if (s.pendingDeviceFlow) {
				const code = s.pendingDeviceFlow.userCode;
				const uri = isSafeExternalUri(s.pendingDeviceFlow.verificationUri)
					? s.pendingDeviceFlow.verificationUri
					: "https://github.com/login/device";
				parent.append(
					el("p", "lh-sync-muted", "Enter this code on GitHub:"),
					el("div", "lh-sync-code", code),
				);
				const flowRow = el("div", "lh-sync-row");
				const copyOpenSlot = el("div");
				const cancelSlot = el("div");
				flowRow.append(copyOpenSlot, cancelSlot);
				parent.append(flowRow);
				ctx.ui.mountButton(copyOpenSlot, {
					label: "Copy code & open GitHub",
					variant: "default",
					onClick: () => {
						void navigator.clipboard?.writeText(code).catch(() => {});
						window.open(uri, "_blank", "noopener,noreferrer");
						setFeedback("Code copied. Paste it on GitHub, then click Authorize.", "ok");
					},
				}, { signal: childSignal });
				ctx.ui.mountButton(cancelSlot, {
					label: "Cancel",
					variant: "outline",
					onClick: async () => {
						stopPoll();
						await ctx.call("device-cancel").catch(() => {});
						await refreshStatus();
						setFeedback("Sign-in cancelled.", "ok");
					},
				}, { signal: childSignal });
				return;
			}
			if (s.clientId) {
				const devBtnSlot = el("div", "lh-sync-row");
				parent.append(devBtnSlot);
				ctx.ui.mountButton(devBtnSlot, {
					label: "Sign in with GitHub",
					variant: primary ? "default" : "outline",
					onClick: async () => {
						try {
							const started = await ctx.call<{ userCode: string; verificationUri: string; interval: number }>("device-start");
							await refreshStatus();
							startDevicePolling(started.interval);
							setFeedback("", "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
			}
			mountPatForm(parent, primary && !s.clientId, childSignal, { replacing: true });
		}

		function renderAuthCard(s: PublicSyncStatus, childSignal: AbortSignal): HTMLElement {
			const authCard = el("div", "lh-sync-card");
			authCard.append(
				el("h4", "lh-sync-h4", "Connect GitHub"),
				scopeRow("cloud", "Syncs", [chip("chats", "Chats"), chip("graph", "Graph"), chip("cards", "Flashcards"), chip("prompts", "Prompts"), chip("themes", "Themes")]),
				scopeRow("monitor", "Stays here", [chip("key", "API keys"), chip("models", "Models"), chip("folder", "Folders")]),
			);

			if (s.pendingDeviceFlow) {
				const code = s.pendingDeviceFlow.userCode;
				const uri = isSafeExternalUri(s.pendingDeviceFlow.verificationUri)
					? s.pendingDeviceFlow.verificationUri
					: "https://github.com/login/device";
				authCard.append(
					el("p", "lh-sync-muted", "Enter this code on GitHub:"),
					el("div", "lh-sync-code", code),
				);
				const flowRow = el("div", "lh-sync-row");
				const copyOpenSlot = el("div");
				const cancelSlot = el("div");
				flowRow.append(copyOpenSlot, cancelSlot);
				authCard.append(flowRow);
				ctx.ui.mountButton(copyOpenSlot, {
					label: "Copy code & open GitHub",
					variant: "default",
					onClick: () => {
						void navigator.clipboard?.writeText(code).catch(() => {});
						window.open(uri, "_blank", "noopener,noreferrer");
						setFeedback("Code copied. Paste it on GitHub, then click Authorize.", "ok");
					},
				}, { signal: childSignal });
				ctx.ui.mountButton(cancelSlot, {
					label: "Cancel",
					variant: "outline",
					onClick: async () => {
						stopPoll();
						await ctx.call("device-cancel").catch(() => {});
						await refreshStatus();
						setFeedback("Sign-in cancelled.", "ok");
					},
				}, { signal: childSignal });
				return authCard;
			}

			if (s.clientId) {
				const devBtnSlot = el("div", "lh-sync-row");
				authCard.append(devBtnSlot);
				ctx.ui.mountButton(devBtnSlot, {
					label: "Sign in with GitHub",
					variant: "default",
					onClick: async () => {
						try {
							const started = await ctx.call<{ userCode: string; verificationUri: string; interval: number }>("device-start");
							await refreshStatus();
							startDevicePolling(started.interval);
							setFeedback("", "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
				authCard.append(el("p", "lh-sync-muted", "GitHub will ask for access to your repositories. Sync will only use one."));

				const patDetails = el("details", "lh-sync-details");
				patDetails.open = openDetails.pat;
				patDetails.addEventListener("toggle", () => { openDetails.pat = patDetails.open; });
				patDetails.append(el("summary", "lh-sync-summary", "Use a token instead"));
				const patBody = el("div", "lh-sync-details-body");
				mountPatForm(patBody, false, childSignal);
				patDetails.append(patBody);
				authCard.append(patDetails);
			} else {
				mountPatForm(authCard, true, childSignal);

				const advDetails = el("details", "lh-sync-details");
				advDetails.open = openDetails.adv;
				advDetails.addEventListener("toggle", () => { openDetails.adv = advDetails.open; });
				advDetails.append(el("summary", "lh-sync-summary", "Advanced: sign in with a custom GitHub App"));
				const advBody = el("div", "lh-sync-details-body");
				const clientIdInput = el("input", "lh-sync-input");
				clientIdInput.type = "text";
				clientIdInput.placeholder = "GitHub App Client ID";
				bindDraft(clientIdInput, "clientId", "clientId");
				const advBtnSlot = el("div", "lh-sync-row");
				advBody.append(clientIdInput, advBtnSlot);
				ctx.ui.mountButton(advBtnSlot, {
					label: "Sign in with GitHub code",
					variant: "outline",
					onClick: async () => {
						try {
							const started = await ctx.call<{ userCode: string; verificationUri: string; interval: number }>("device-start", { clientId: clientIdInput.value });
							await refreshStatus();
							startDevicePolling(started.interval);
							setFeedback("", "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
				advDetails.append(advBody);
				authCard.append(advDetails);
			}
			return authCard;
		}

		function mountInitialEncryptionSection(parent: HTMLElement) {
			const encDetails = el("details", "lh-sync-details");
			encDetails.open = openDetails.initEnc;
			encDetails.addEventListener("toggle", () => { openDetails.initEnc = encDetails.open; });
			encDetails.append(el("summary", "lh-sync-summary", "Encrypt first (optional)"));
			const encBody = el("div", "lh-sync-details-body");
			encBody.append(
				el("p", "lh-sync-muted", `${ENC_HONEST_NOTE} ${ENC_FORGET_NOTE}`),
			);
			const initPass = el("input", "lh-sync-input");
			initPass.type = "password";
			initPass.placeholder = "Passphrase, 8+ characters";
			bindDraft(initPass, "initEncPass", "initEncPass");
			const initConfirm = el("input", "lh-sync-input");
			initConfirm.type = "password";
			initConfirm.placeholder = "Repeat passphrase";
			bindDraft(initConfirm, "initEncConfirm", "initEncConfirm");
			encBody.append(initPass, initConfirm);
			encDetails.append(encBody);
			parent.append(encDetails);
		}

		function renderRepoCard(s: PublicSyncStatus, childSignal: AbortSignal): HTMLElement {
			const repoCard = el("div", "lh-sync-card");
			const isPat = s.authMethod === "pat";

			const mountCreateForm = (target: HTMLElement, primary: boolean) => {
				if (primary) {
					target.append(el("p", "lh-sync-muted", "This will create one private repo on your GitHub and upload your study data."));
				}
				const createName = el("input", "lh-sync-input");
				createName.placeholder = "Private repository name";
				bindDraft(createName, "createName", "createName");
				target.append(createName);
				if (primary) mountInitialEncryptionSection(target);
				const createSlot = el("div", "lh-sync-row");
				target.append(createSlot);
				ctx.ui.mountButton(createSlot, {
					label: "Create repo and sync",
					variant: primary ? "default" : "outline",
					disabled: s.busy,
					onClick: async () => {
						const enc = validateOptionalInitialPassphrase();
						if (!enc.ok) return;
						try {
							const res = await ctx.call<{ repo: { owner: string; repo: string }; syncResult?: SyncRunResult }>("create-repo", {
								name: createName.value,
								...(enc.passphrase ? { passphrase: enc.passphrase } : {}),
							});
							drafts.initEncPass = "";
							drafts.initEncConfirm = "";
							await refreshStatus();
							noteSyncResult(res.syncResult);
							setFeedback(res.syncResult?.message ?? `Synced to ${res.repo.owner}/${res.repo.repo}.`, "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
			};

			const finishLink = async (fullName: string, allowPublic: boolean) => {
				const enc = validateOptionalInitialPassphrase();
				if (!enc.ok) return;
				try {
					const res = await ctx.call<{
						needsPublicConfirm?: boolean;
						fullName?: string;
						repo?: { owner: string; repo: string };
						remoteEncrypted?: boolean;
						syncResult?: SyncRunResult;
					}>("link-repo", {
						fullName,
						...(enc.passphrase ? { passphrase: enc.passphrase } : {}),
						...(allowPublic ? { allowPublic: true } : {}),
					});
					if (res.needsPublicConfirm) {
						pendingPublicConfirm = res.fullName ?? fullName;
						setFeedback("", "ok");
						return;
					}
					pendingPublicConfirm = null;
					drafts.existingRepo = "";
					drafts.initEncPass = "";
					drafts.initEncConfirm = "";
					await refreshStatus();
					noteSyncResult(res.syncResult);
					setFeedback(
						res.remoteEncrypted && !res.syncResult
							? `Linked ${res.repo?.owner}/${res.repo?.repo}. Enter your passphrase below to unlock.`
							: res.syncResult?.message ?? `Synced with ${res.repo?.owner}/${res.repo?.repo}.`,
						res.syncResult?.warnings.length ? "warn" : "ok",
					);
				} catch (err) {
					setFeedback(err instanceof Error ? err.message : String(err), "err");
				}
			};

			const mountLinkForm = (target: HTMLElement, primary: boolean) => {
				if (primary) {
					target.append(el("p", "lh-sync-muted", "Enter the private GitHub repository your token can access (empty or already used by LearnHarness)."));
				}
				const existingInput = el("input", "lh-sync-input");
				existingInput.placeholder = `${s.userLogin ?? "owner"}/learnharness-data`;
				bindDraft(existingInput, "existingRepo", "existingRepo");
				target.append(existingInput);
				if (primary) mountInitialEncryptionSection(target);
				if (pendingPublicConfirm) {
					const targetRepo = pendingPublicConfirm;
					mountPublicRepoWarning(target, s.busy, childSignal, () => finishLink(targetRepo, true));
				}
				const linkSlot = el("div", "lh-sync-row");
				target.append(linkSlot);
				ctx.ui.mountButton(linkSlot, {
					label: "Link & sync",
					variant: primary ? "default" : "outline",
					disabled: s.busy,
					onClick: () => finishLink(existingInput.value, false),
				}, { signal: childSignal });
			};

			repoCard.append(el("h4", "lh-sync-h4", "Start syncing"));
			if (s.tokenInvalid) {
				const tokenBox = el("div", "lh-sync-card");
				tokenBox.append(el("h4", "lh-sync-h4", s.authMethod === "device" ? "Sign in again" : "Replace GitHub token"));
				mountReplaceTokenBody(tokenBox, s, true, childSignal);
				repoCard.append(tokenBox);
			}
			if (isPat || Boolean(s.suggestedRepo)) {
				// Single-repo Fine-Grained PATs cannot call POST /user/repos; lead with Link existing repo.
				mountLinkForm(repoCard, true);
				const createDetails = el("details", "lh-sync-details");
				createDetails.open = openDetails.createAlt;
				createDetails.addEventListener("toggle", () => { openDetails.createAlt = createDetails.open; });
				createDetails.append(el("summary", "lh-sync-summary", "Create a new private repository instead"));
				const createBody = el("div", "lh-sync-details-body");
				mountCreateForm(createBody, false);
				createDetails.append(createBody);
				repoCard.append(createDetails);
			} else {
				mountCreateForm(repoCard, true);
				const existingDetails = el("details", "lh-sync-details");
				existingDetails.open = openDetails.existing;
				existingDetails.addEventListener("toggle", () => { openDetails.existing = existingDetails.open; });
				existingDetails.append(el("summary", "lh-sync-summary", "Use an existing repository instead"));
				const existingBody = el("div", "lh-sync-details-body");
				mountLinkForm(existingBody, false);
				existingDetails.append(existingBody);
				repoCard.append(existingDetails);
			}
			return repoCard;
		}

		function renderConnectedCards(s: PublicSyncStatus, root: HTMLElement, childSignal: AbortSignal) {
			if (s.tokenInvalid) {
				const tokenCard = el("div", "lh-sync-card");
				tokenCard.append(el("h4", "lh-sync-h4", s.authMethod === "device" ? "Sign in again" : "Replace GitHub token"));
				mountReplaceTokenBody(tokenCard, s, true, childSignal);
				root.append(tokenCard);
			}

			if (s.encryptionLocked) {
				const unlockCard = el("div", "lh-sync-card");
				unlockCard.append(
					el("h4", "lh-sync-h4", "Unlock encrypted repository"),
					el("p", "lh-sync-muted", "Enter your sync passphrase to decrypt and sync this device."),
				);
				const unlockInput = el("input", "lh-sync-input");
				unlockInput.type = "password";
				unlockInput.placeholder = "Enter repository passphrase";
				bindDraft(unlockInput, "unlockPass", "unlockPass");
				const unlockRow = el("div", "lh-sync-row");
				const unlockSlot = el("div");
				unlockRow.append(unlockSlot);
				unlockCard.append(unlockInput, unlockRow);
				ctx.ui.mountButton(unlockSlot, {
					label: "Unlock & sync",
					variant: "default",
					disabled: s.busy,
					onClick: async () => {
						try {
							const res = await ctx.call<{ unlocked?: boolean; syncResult?: SyncRunResult }>("unlock-encryption", { passphrase: unlockInput.value });
							drafts.unlockPass = "";
							await refreshStatus();
							noteSyncResult(res.syncResult);
							setFeedback(res.syncResult?.message ?? "Repository unlocked and synced.", res.syncResult?.warnings.length ? "warn" : "ok");
						} catch (err) {
							await refreshStatus();
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
				root.append(unlockCard);
			}

			const actionsCard = el("div", "lh-sync-card");
			const btnRow = el("div", "lh-sync-row");
			const syncSlot = el("div");
			btnRow.append(syncSlot);
			ctx.ui.mountButton(syncSlot, {
				label: s.busy ? "Syncing…" : "Sync now",
				variant: "default",
				disabled: s.busy || s.encryptionLocked || s.encryptionMismatch,
				onClick: async () => {
					try {
						const res = await ctx.call<SyncRunResult>("sync");
						await refreshStatus();
						noteSyncResult(res);
						setFeedback(res.message, res.warnings.length > 0 ? "warn" : "ok");
					} catch (err) {
						await refreshStatus();
						if (status?.publicRepoWarning) setFeedback("", "ok");
						else setFeedback(err instanceof Error ? err.message : String(err), "err");
					}
				},
			}, { signal: childSignal });

			if (s.busy) {
				const cancelBusySlot = el("div");
				btnRow.append(cancelBusySlot);
				ctx.ui.mountButton(cancelBusySlot, {
					label: "Cancel",
					variant: "outline",
					onClick: async () => {
						await ctx.call("cancel-sync").catch(() => {});
					},
				}, { signal: childSignal });
			}
			actionsCard.append(btnRow);

			const rowsSlot = el("div", "lh-sync-rows");
			actionsCard.append(rowsSlot);
			ctx.ui.mountSettingsRows(rowsSlot, {
				rows: [
					{
						key: "autoSync",
						type: "toggle",
						label: "Automatic sync",
						description: s.hostHooksAvailable ? "Will sync on launch, when idle and on quit." : undefined,
						value: s.autoSync,
						onChange: async (enabled) => {
							try {
								await ctx.call("set-settings", { autoSync: enabled });
								await refreshStatus();
							} catch (err) {
								setFeedback(err instanceof Error ? err.message : String(err), "err");
							}
						},
					},
					{
						key: "deviceName",
						type: "text",
						label: "Device name",
						description: "Will label the copy when two computers change the same lesson.",
						value: s.deviceName,
						onChange: async (name) => {
							try {
								await ctx.call("set-settings", { deviceName: name });
								await refreshStatus();
							} catch (err) {
								setFeedback(err instanceof Error ? err.message : String(err), "err");
							}
						},
					},
				],
			}, { signal: childSignal });
			root.append(actionsCard);

			if (s.lastResolutions.length > 0 || s.lastWarnings.length > 0) {
				const logCard = el("div", "lh-sync-card");
				const logHead = el("div", "lh-sync-header");
				logHead.append(el("h4", "lh-sync-h4", "Sync notes"));
				const clearBtn = el("button", "lh-sync-inline-link", "Dismiss");
				clearBtn.type = "button";
				clearBtn.addEventListener("click", async () => {
					await ctx.call("clear-notes").catch(() => {});
					await refreshStatus();
					setFeedback("", "ok");
				});
				logHead.append(clearBtn);
				logCard.append(logHead);

				const list = el("ul", "lh-sync-list");
				for (const r of s.lastResolutions) {
					const item = el("li");
					item.append(el("strong", undefined, `${r.label ?? r.path}: `), document.createTextNode(r.detail));
					if (r.chatId) {
						const openBtn = el("button", "lh-sync-inline-link", "Open copy");
						openBtn.type = "button";
						openBtn.addEventListener("click", () => ctx.app.openSession(r.chatId!));
						item.append(" ", openBtn);
					}
					list.append(item);
				}
				for (const w of s.lastWarnings) list.append(el("li", "lh-sync-warn", w));
				logCard.append(list);
				root.append(logCard);
			}

			if (!s.encryptionLocked) {
				const encCard = el("div", "lh-sync-card");
				encCard.append(
					encHeading(s.encryptionEnabled),
					el(
						"p",
						"lh-sync-muted",
						s.encryptionEnabled
							? ENC_HONEST_NOTE
							: `${ENC_HONEST_NOTE} ${ENC_FORGET_NOTE}`,
					),
				);
				if (s.hadPlaintextCommits) {
					encCard.append(el("p", "lh-sync-warn", PLAINTEXT_HISTORY_WARNING));
				}
				if (!s.encryptionEnabled) {
					const passInput = el("input", "lh-sync-input");
					passInput.type = "password";
					passInput.placeholder = "Passphrase, 8+ characters";
					bindDraft(passInput, "encPass", "encPass");
					const confirmInput = el("input", "lh-sync-input");
					confirmInput.type = "password";
					confirmInput.placeholder = "Repeat passphrase";
					bindDraft(confirmInput, "encConfirm", "encConfirm");
					const encRow = el("div", "lh-sync-row");
					const enableSlot = el("div");
					encRow.append(enableSlot);
					encCard.append(passInput, confirmInput, encRow);
					ctx.ui.mountButton(enableSlot, {
						label: "Turn on encryption",
						variant: "outline",
						disabled: s.busy,
						onClick: async () => {
							if (passInput.value.length < 8) {
								setFeedback("Use 8 or more characters.", "err");
								return;
							}
							if (passInput.value !== confirmInput.value) {
								setFeedback("Passphrases do not match.", "err");
								return;
							}
							try {
								await ctx.call("set-encryption", { enabled: true, passphrase: passInput.value });
								drafts.encPass = "";
								drafts.encConfirm = "";
								await refreshStatus();
								setFeedback("Encryption is on.", "ok");
							} catch (err) {
								setFeedback(err instanceof Error ? err.message : String(err), "err");
							}
						},
					}, { signal: childSignal });
				} else {
					const encRow = el("div", "lh-sync-row");
					if (!confirmingDisableEnc) {
						const disableSlot = el("div");
						encRow.append(disableSlot);
						ctx.ui.mountButton(disableSlot, {
							label: "Turn off encryption",
							variant: "outline",
							disabled: s.busy,
							onClick: () => {
								confirmingDisableEnc = true;
								render(true);
							},
						}, { signal: childSignal });
					} else {
						const confirmSlot = el("div");
						const cancelSlot = el("div");
						encRow.append(confirmSlot, cancelSlot);
						ctx.ui.mountButton(confirmSlot, {
							label: "Yes, turn off",
							variant: "destructive",
							disabled: s.busy,
							onClick: async () => {
								confirmingDisableEnc = false;
								try {
									await ctx.call("set-encryption", { enabled: false });
									await refreshStatus();
									setFeedback("Encryption is off.", "warn");
								} catch (err) {
									setFeedback(err instanceof Error ? err.message : String(err), "err");
								}
							},
						}, { signal: childSignal });
						ctx.ui.mountButton(cancelSlot, {
							label: "Cancel",
							variant: "outline",
							onClick: () => {
								confirmingDisableEnc = false;
								render(true);
							},
						}, { signal: childSignal });
					}
					encCard.append(encRow);
				}
				root.append(encCard);
			}

			const footerCard = el("div", "lh-sync-card lh-sync-footer");
			footerCard.append(
				el("p", "lh-sync-muted", "Disconnecting will keep everything on this computer."),
			);
			const footerRow = el("div", "lh-sync-row");
			if (!confirmingDisconnect) {
				const discSlot = el("div");
				footerRow.append(discSlot);
				ctx.ui.mountButton(discSlot, {
					label: "Disconnect",
					variant: "destructive",
					disabled: s.busy,
					onClick: () => {
						confirmingDisconnect = true;
						render(true);
					},
				}, { signal: childSignal });
			} else {
				const confirmSlot = el("div");
				const cancelSlot = el("div");
				footerRow.append(confirmSlot, cancelSlot);
				ctx.ui.mountButton(confirmSlot, {
					label: "Yes, disconnect",
					variant: "destructive",
					disabled: s.busy,
					onClick: async () => {
						confirmingDisconnect = false;
						try {
							await ctx.call("disconnect");
							await refreshStatus();
							setFeedback("Disconnected.", "ok");
						} catch (err) {
							setFeedback(err instanceof Error ? err.message : String(err), "err");
						}
					},
				}, { signal: childSignal });
				ctx.ui.mountButton(cancelSlot, {
					label: "Cancel",
					variant: "outline",
					onClick: () => {
						confirmingDisconnect = false;
						render(true);
					},
				}, { signal: childSignal });
			}
			footerCard.append(footerRow);
			if (!s.tokenInvalid && s.authMethod === "pat") {
				const replaceDetails = el("details", "lh-sync-details");
				replaceDetails.open = openDetails.replaceToken;
				replaceDetails.addEventListener("toggle", () => { openDetails.replaceToken = replaceDetails.open; });
				replaceDetails.append(el("summary", "lh-sync-summary", "Replace GitHub token"));
				const replaceBody = el("div", "lh-sync-details-body");
				mountReplaceTokenBody(replaceBody, s, false, childSignal);
				replaceDetails.append(replaceBody);
				footerCard.append(replaceDetails);
			}
			root.append(footerCard);
		}

		function render(force = false) {
			if (signal.aborted) return;
			const s = status;

			if (s && s.lastError && s.lastError !== lastSeenBackendError) {
				lastSeenBackendError = s.lastError;
				if (feedbackKind !== "err") feedback = "";
			} else if (s && !s.lastError) {
				lastSeenBackendError = null;
			}

			if (s?.pendingDeviceFlow && !pollActive) {
				startDevicePolling(s.pendingDeviceFlow.interval);
			} else if (!s?.pendingDeviceFlow && pollActive) {
				stopPoll();
			}

			if (!s || !s.connected || s.repo) {
				pendingPublicConfirm = null;
				appliedSuggestedRepo = null;
			} else if (s.suggestedRepo && s.suggestedRepo !== appliedSuggestedRepo) {
				drafts.existingRepo = s.suggestedRepo;
				appliedSuggestedRepo = s.suggestedRepo;
			} else if (!s.suggestedRepo) {
				appliedSuggestedRepo = null;
			}

			const nextScreenKey = screenKeyOf(s);
			const activeEl = document.activeElement;
			const typingInside =
				!force &&
				activeEl instanceof HTMLInputElement &&
				container.contains(activeEl) &&
				nextScreenKey === lastScreenKey;
			if (typingInside) return;
			lastScreenKey = nextScreenKey;

			const prevFocusedField = activeEl instanceof HTMLInputElement && container.contains(activeEl)
				? activeEl.dataset.syncField
				: undefined;
			const prevSelStart = activeEl instanceof HTMLInputElement ? activeEl.selectionStart : null;
			const prevSelEnd = activeEl instanceof HTMLInputElement ? activeEl.selectionEnd : null;

			renderScope?.abort();
			renderScope = new AbortController();
			const childSignal = AbortSignal.any([signal, renderScope.signal]);

			container.innerHTML = "";
			const root = el("div", "lh-sync-settings");

			if (!s) {
				root.append(el("p", "lh-sync-muted", "Loading GitHub Sync…"));
				container.append(root);
				return;
			}

			const statusCard = renderStatusCard(s, childSignal);
			if (statusCard) root.append(statusCard);
			if (!s.connected) root.append(renderAuthCard(s, childSignal));
			else if (!s.repo) root.append(renderRepoCard(s, childSignal));
			else renderConnectedCards(s, root, childSignal);

			container.append(root);

			if (prevFocusedField) {
				const restored = container.querySelector<HTMLInputElement>(`input[data-sync-field="${prevFocusedField}"]`);
				if (restored) {
					restored.focus();
					if (prevSelStart !== null && prevSelEnd !== null) {
						try { restored.setSelectionRange(prevSelStart, prevSelEnd); } catch { /* unsupported */ }
					}
				}
			}
		}

		const onStateUpdate = () => render(false);
		listeners.add(onStateUpdate);
		render(true);
		void refreshStatus();
		signal.addEventListener("abort", () => {
			stopPoll();
			renderScope?.abort();
			listeners.delete(onStateUpdate);
		}, { once: true });
		return () => {
			stopPoll();
			renderScope?.abort();
			listeners.delete(onStateUpdate);
		};
	});

	void refreshStatus();

	return () => {
		offNote();
		offResync();
		offInterceptor();
		offPlace();
		offAction();
		offSettings();
		listeners.clear();
	};
}
