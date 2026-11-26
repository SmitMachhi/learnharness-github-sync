# GitHub Sync for LearnHarness

Your LearnHarness chats, knowledge graph, and flashcards, synced across devices over your own private GitHub repository.

## Install

Copy your plugins directory path from **Settings → Community plugins** in LearnHarness, then clone and build into it:

```sh
git clone https://github.com/SmitMachhi/learnharness-github-sync.git "<plugins-directory>/github-sync"
cd "<plugins-directory>/github-sync"
npm ci
npm run build
```

Return to **Settings → Community plugins**, click **Refresh**, and enable **GitHub Sync**. No `git` binary, SSH keys, or terminal setup is required at runtime — the plugin talks directly to GitHub over HTTPS using Node's built-in libraries.

To install without Node, download `learnharness-github-sync-v0.1.0.zip` from Releases and extract it into `<plugins-directory>` so `<plugins-directory>/github-sync/dist/manifest.json` exists, then refresh and enable it.

### Connect and sync

Open **Settings → GitHub Sync** and connect with a Fine-Grained Personal Access Token scoped to one private repository (**Contents: Read & Write**), or sign in with a GitHub App Device Flow Client ID (`LH_GITHUB_CLIENT_ID`).

Link an existing private repository (or create one) to run the first sync. On a second computer, signing in automatically discovers `learnharness-data` on your account and pulls without retyping the repository name. Use **Sync now** in the sidebar (`Mod+Shift+Y`) or Settings whenever you want to sync; unchanged checks use GitHub ETags (`304`) and spend zero API quota.

On stock LearnHarness `v0.7.0`, pulling remote changes shows a **Reload window** button so you can refresh open views without interrupting work (restart LearnHarness if Flashcards data changed). When running on a build that provides `ctx.host` (`acquireHold`, `onIdle`, `notifyDataChanged`, `beforeQuit`), background idle/quit sync and live sidebar, knowledge graph, and Flashcards reloads activate automatically.

Before syncing a repository that already has data on both machines, the plugin saves a full safety copy of your local files under `<plugin-data>/backups/`. Files written by a newer LearnHarness format version are refused cleanly rather than overwritten.

### How conflicts and merges work

Changes are merged three-way against the last synced base rather than relying on system clocks or forcing you to overwrite one device:

- Chats: prefix extensions fast-forward cleanly. If two devices answer the same lesson independently, remote stays canonical and your local reply is saved as a separate deterministic session (`Copy (<device>): <title>`) with a link in **Sync notes**.
- Knowledge graph: `graph/*.jsonl` ledgers merge additions across devices while keeping deletions deleted. `graph/source-organization.json` merges folders and placements cleanly.
- Flashcards: decks, propositions, cue deletions, and FSRS-6 reviews merge across devices and reconcile card schedules to the latest review while keeping `modelOverride` local.
- Settings: portable preferences sync, while `models`, `customProvider`, `claudeCode`, `dictation`, `agent.models`, `agent.search`, and `agent.fileAccess` stay strictly on each machine so different providers and Windows/macOS paths never break each other.

Single files larger than 45 MiB, in-flight running jobs, and damaged local files are skipped with a warning instead of failing the sync or deleting remote copies.

### Encryption and privacy

Sync uses a strict allowlist (`chats/`, settled `jobs/`, `graph/`, `prompts/`, `themes/`, portable `settings.json`, `core-plugin-data/flashcards/`, and core plugin settings). It never reads or uploads `auth.json`, third-party `plugins/`, `coding-questions/test-runs/`, `graph/positions.json`, `debug/`, symlinks, or its own `credentials.json`.

Optional client-side **AES-256-GCM** encryption (`scrypt` key derivation, file paths bound as GCM AAD) can be turned on before the first upload so plaintext never enters GitHub history, or toggled later via an orphan commit. File contents are encrypted on your device before upload; file paths and file sizes remain visible on GitHub. Save your passphrase safely — if forgotten, the GitHub backup cannot be decrypted. Your GitHub token and derived key stay local (`0o600`) in `<plugin-data>/credentials.json` and are never returned to the browser.

### Develop outside the plugins directory

To keep your checkout separate from LearnHarness's plugins folder and copy built updates safely while preserving `data/`:

```sh
npm ci
npm run install:local -- "<plugins-directory>"
```

Restart LearnHarness after replacing already-loaded plugin code.

### Prerequisites

- LearnHarness `v0.7.0+`
- Node.js 22+ (only required when building from source or running tests)

### Development checks

```sh
npm ci
npm run typecheck
npm test
npm run build
npm run package:zip
```

The test suite covers the allowlist, 3-way domain merges, AES-256-GCM + AAD encryption, GitHub REST/Device Flow error handling, and a deterministic 3-device chaos simulator (split-brain forks, 422 compare-and-swap races, HTTP 429 retries, ETag `304` short-circuits, and mid-upload crashes).

## License

AGPL-3.0
