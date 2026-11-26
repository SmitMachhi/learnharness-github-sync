# GitHub Sync for LearnHarness

Zero-CLI, zero-dependency cross-device sync for [LearnHarness](https://github.com/amosblomqvist/learnharness) (`v0.7.0+`) using your own private GitHub repository over HTTPS.

- **No `git` binary, SSH keys, or terminal needed** — talks directly to GitHub's Git Data REST API with atomic compare-and-swap commits and 0-quota ETag `304` polling.
- **Zero runtime npm dependencies** — uses only Node built-ins (`node:crypto`, `node:zlib`, `node:fs`, `fetch`).
- **Domain-aware 3-way merge (lossless):**
  - `settings.json` keeps API models, `customProvider`, `claudeCode`, `dictation`, `agent.search`, and OS-specific `agent.fileAccess` folders strictly on each machine (mix Windows + macOS, Anthropic + Gemini safely).
  - `graph/*.jsonl` merges additions from multiple devices while keeping deletions deleted (no zombie nodes).
  - `core-plugin-data/flashcards/` merges decks, propositions, FSRS-6 reviews, and schedules while keeping `modelOverride` local.
  - Concurrent answers to the same lesson fork losslessly into a deterministic `Copy (<device>): <title>` session instead of asking you to overwrite one device.
- **Strict allowlist + optional end-to-end encryption:**
  - Never touches `auth.json`, third-party `plugins/*`, `test-runs/`, `debug/`, `positions.json`, or running jobs.
  - Optional **AES-256-GCM + `scrypt`** encryption can be enabled **before commit #1** so plaintext never enters GitHub history (file paths are bound as GCM AAD).

---

## Install (LearnHarness v0.7.0+)

### Option 1 — Prebuilt Release ZIP (fastest)

1. Download `learnharness-github-sync-v0.1.0.zip` from Releases.
2. In LearnHarness, open **Settings → Community plugins** and copy the **Plugins directory** path.
3. Extract the ZIP into that plugins directory so the layout is:
   ```text
   <plugins-directory>/github-sync/dist/manifest.json
   ```
4. Click **Refresh** in **Settings → Community plugins**, enable **GitHub Sync**, and open **Settings → GitHub Sync**.

### Option 2 — Clone & build from source

```bash
git clone https://github.com/SmitMachhi/learnharness-github-sync "<plugins-directory>/github-sync"
cd "<plugins-directory>/github-sync"
npm ci
npm run build
```

Then click **Refresh** in **Settings → Community plugins** and enable **GitHub Sync**.

### Option 3 — Develop outside the plugins directory

```bash
npm ci
npm run install:local -- "<plugins-directory>"
```

---

## Setup in LearnHarness

1. Open **Settings → GitHub Sync**.
2. Sign in with a **Fine-Grained Personal Access Token** scoped to a private repo (`Contents: Read & Write`), or with a GitHub App Device Flow Client ID (`LH_GITHUB_CLIENT_ID`).
3. Link your private repo (or create one). Optionally set an encryption passphrase **before first upload**.
4. On your second device, sign in — if `learnharness-data` exists on your account it auto-discovers and pulls in one step.

---

## What syncs (strict allowlist)

- `chats/<id>.json`
- `jobs/<id>.json` (settled jobs only)
- `graph/{nodes,chains,sessions,coverage}.jsonl` and `graph/{sources,source-organization,render-settings,format}.json`
- `prompts/**/*.md` and `themes/<id>.json`
- `settings.json` (portable preferences only; models, providers, `claudeCode`, `dictation`, and local folders stay device-local)
- `core-plugin-data/flashcards/` (merges decks/reviews/schedules; `modelOverride` stays local)
- `core-plugin-data/{drawing-pad,rich-code-blocks,coding-questions}/settings.json`

## Honest limits

- **Stock LearnHarness `v0.7.0`:** Because stock `v0.7.0` does not yet expose host write-hold or live-reload hooks, the plugin checks session busy state before syncing and shows a 1-click **Reload window** button after pulling remote changes (restart LearnHarness if Flashcards data updated). When running on a build that provides `ctx.host` (`acquireHold`, `onIdle`, `notifyDataChanged`, `beforeQuit`), it automatically upgrades to background idle/quit sync and live UI + Flashcards reload.
- **Single-file cap:** Files larger than 45 MiB are skipped with a warning (GitHub REST blob cap).
- **Encryption metadata:** Optional AES-256-GCM encrypts file contents on this device (binding each file path as AAD); file paths and file sizes remain visible on GitHub.
- **Local credentials:** Your GitHub token and derived encryption key are stored locally at `0o600` in `<plugin-data>/credentials.json` (never synced and never returned to the browser).

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
npm run package:zip   # writes release/learnharness-github-sync-v0.1.0.zip + SHA-256
```

## License

[AGPL-3.0](LICENSE)
