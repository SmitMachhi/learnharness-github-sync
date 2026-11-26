# GitHub Sync for LearnHarness

Sync LearnHarness chats, knowledge graph, and flashcards across devices using your own private GitHub repository. No `git` binary, SSH keys, or runtime dependencies.

## Install (~2 min)

### From source

1. In LearnHarness, open **Settings → Community plugins** and copy the **Plugins directory** path.
2. Clone and build into that directory:
   ```sh
   git clone https://github.com/SmitMachhi/learnharness-github-sync.git "<plugins-directory>/github-sync"
   cd "<plugins-directory>/github-sync"
   npm ci
   npm run build
   ```
3. Return to **Settings → Community plugins**, click **Refresh**, and enable **GitHub Sync**.

### Without Node (~1 min)

1. Download `learnharness-github-sync-v0.1.0.zip` from Releases.
2. Extract it into `<plugins-directory>` so `<plugins-directory>/github-sync/dist/manifest.json` exists.
3. Click **Refresh** in **Settings → Community plugins** and enable **GitHub Sync**.

## First-time setup (~2 min)

1. Open **Settings → GitHub Sync**.
2. Sign in with a Fine-Grained Personal Access Token scoped to one private repository (**Contents: Read & Write**), or use a GitHub App Device Flow Client ID (`LH_GITHUB_CLIENT_ID`).
3. Link an existing private repository (or create one). Optional: expand **Encrypt before first upload** to set a passphrase so plaintext never enters GitHub history.
4. Click **Sync now** (`Mod+Shift+Y`) anytime to sync. Unchanged checks use GitHub ETags (`304`, 0 API quota).

## Second computer (~1 min)

1. Install and enable **GitHub Sync**.
2. Sign in to the same GitHub account in **Settings → GitHub Sync**.
3. If `learnharness-data` exists on your account, it links and pulls automatically. If the repo is encrypted, enter your passphrase and click **Unlock & sync**.

## What happens on pull

- **Stock LearnHarness `v0.7.0`:** Click the **Reload window** button shown after pulling remote changes (restart LearnHarness if Flashcards changed). Nothing reloads unexpectedly while you work.
- **Builds with `ctx.host` hooks:** Idle/quit sync and live sidebar, knowledge graph, and Flashcards reloads activate automatically.
- **Safety backup:** If both your device and GitHub already have data on first link, your local files are copied to `<plugin-data>/backups/` before merging.

## How merges work

Changes merge 3-way against the last synced base (never by wall-clock time):

1. **Chats:** Prefix extensions fast-forward. Independent replies on two devices keep remote canonical and save your local reply as `Copy (<device>): <title>` with a link in **Sync notes**.
2. **Knowledge graph:** `graph/*.jsonl` merges additions across devices and keeps deletions deleted. `graph/source-organization.json` merges folders and placements.
3. **Flashcards:** Decks, propositions, cue deletions, and FSRS-6 reviews merge and reconcile schedules to the latest review; `modelOverride` stays local.
4. **Settings:** Portable preferences sync. `models`, `customProvider`, `claudeCode`, `dictation`, `agent.models`, `agent.search`, and `agent.fileAccess` stay on each machine.
5. **Skipped safely:** Files over 45 MiB, running jobs, and damaged local files warn and skip instead of failing sync or deleting remote copies. Newer LearnHarness data formats are refused cleanly.

## Privacy and allowlist

- **Synced:** `chats/`, settled `jobs/`, `graph/`, `prompts/`, `themes/`, portable `settings.json`, `core-plugin-data/flashcards/`, and core plugin settings.
- **Never synced:** `auth.json`, third-party `plugins/`, `coding-questions/test-runs/`, `graph/positions.json`, `debug/`, symlinks, and `credentials.json`.
- **Optional encryption:** AES-256-GCM (`scrypt`, file paths bound as GCM AAD). Encrypts file contents on your device before upload; file paths and sizes remain visible on GitHub. Forgotten passphrases cannot be recovered.
- **Local credentials:** GitHub token and derived key stay on disk (`0o600`) in `<plugin-data>/credentials.json` and are never returned to the browser.

## Develop locally

1. Install updates from outside `<plugins-directory>` while preserving `data/`:
   ```sh
   npm ci
   npm run install:local -- "<plugins-directory>"
   ```
2. Restart LearnHarness after replacing already-loaded code.
3. Run checks (~10 s):
   ```sh
   npm run typecheck
   npm test
   npm run build
   npm run package:zip
   ```

**Prerequisites:** LearnHarness `v0.7.0+` (Node.js 22+ only if building from source).

## License

AGPL-3.0
