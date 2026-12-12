# GitHub Sync for LearnHarness

Keep your chats, knowledge graph and flashcards the same on every computer. GitHub Sync stores them in your own private GitHub repository. No `git` install, no SSH keys, no server of ours in the middle.

![GitHub Sync settings, connected and synced](screenshots/01-connect.png)

## Install

1. In LearnHarness, open **Settings → Community plugins**.
2. Click **Exit restricted mode** if you see it.
3. Click **Browse**, find **GitHub Sync**, click **Install**, then turn it on.

Not in Browse yet? Download `learnharness-github-sync-v<version>.zip` from [Releases](https://github.com/SmitMachhi/learnharness-github-sync/releases). Click **Open plugins folder**, extract the ZIP there, click **Refresh plugins** and turn on **GitHub Sync**.

Needs LearnHarness 0.7.0 or newer.

## Set up your first computer (2 min)

1. Create one empty private repository on GitHub (for example `learnharness-data`).
2. Make one [fine-grained token](https://github.com/settings/personal-access-tokens/new) limited to that repository with **Contents: Read and write**.
3. Open **Settings → GitHub Sync** and paste your token.
4. Optional: open **Encrypt before first upload (optional)** and set one passphrase. GitHub then only ever sees scrambled file contents.
5. Click **Link & sync** (with GitHub App sign-in or broader tokens, you can use **Create private repo & start syncing**).

## Add another computer (1 min)

1. Install GitHub Sync, click **Connect with token** and paste token for the same GitHub account.
2. GitHub Sync fills in your `learnharness-data` repository. Click **Link & sync** to pull it.
3. Encrypted? Type your passphrase and click **Unlock & sync**.

## When it syncs

- **On start:** pulls anything newer from GitHub.
- **When you stop working:** once the lesson ends and the app sits idle for 5 seconds, it pushes your changes.
- **Every minute:** asks GitHub "anything new?". GitHub answers from cache, so this costs no API quota.
- **Any time:** click **Sync now** or press `Mod+Shift+Y`.

Flashcard reviews and plugin setting changes sync about 10 seconds after you stop.

Changes made in the last seconds before quitting sync at next launch.

Sync now while LearnHarness is busy shows **Sync queued** in the sidebar, then syncs by itself once the app is idle.

### How it writes your data

Pulled changes go straight into your LearnHarness data folder. LearnHarness has no official way for plugins to pause the app, so GitHub Sync checks right before writing:

1. No lesson running, no side question being answered, and no background job running (background graph extraction is not visible to plugins).
2. No app activity since this sync started.
3. No file changed on disk since sync read it.

If any check fails, GitHub Sync writes nothing and retries once the app is idle. Each push adds one commit to your repository, so GitHub history keeps earlier versions. Turning encryption on or off starts fresh branch history, while earlier commits stay on GitHub. It runs the same checks, and stops with encryption unchanged if the app gets busy.

After pull, the sidebar button changes to **Reload to see updates**. Click it to see new chats and graph. Flashcards and plugin settings from your other computer show after you restart LearnHarness, because those plugins read their files only at start. You can keep studying until then: sync merges your reviews with the other computer's cards, so nothing gets lost.

## Two computers, same lesson

Sync compares both sides against the last version they shared; only flashcard review ordering uses review timestamps:

- **Chats:** if only one side added messages, those messages win. If both sides replied, GitHub's copy stays and yours becomes `Copy (<device>): <title>`, linked in **Sync notes**. Nothing gets lost.
- **Knowledge graph:** additions from both sides merge. Deleted entries stay deleted.
- **Flashcards:** decks, cards and review history merge. Schedules follow your latest review.
- **Settings:** shared preferences sync. Models, API keys, providers, dictation and file access stay on each computer.

![Sync notes after both computers replied to one lesson](screenshots/02-lossless-sync-notes.png)

## What leaves your computer

| Synced | Never synced |
| --- | --- |
| `chats/`, finished `jobs/` | `auth.json` and provider API keys |
| `graph/` (except node positions) | Other plugins and their data |
| `prompts/`, `themes/` | Coding test runs, `debug/` |
| Portable `settings.json` | Running jobs, files over 45 MiB |
| Flashcards and core plugin settings | GitHub token (`credentials.json`) |

- Folders and files that are links (junctions, symlinks) are skipped. **Sync notes** names each one. Remove the link to sync it again.
- Your GitHub token stays in this plugin's own data folder (file mode `0600`). The settings screen never sees it again after you paste it.
- Do not use **learnharness-git** alongside GitHub Sync. Its default rules upload this plugin's data folder, including your token and encryption key.
- Encryption uses AES-256-GCM with scrypt key from your passphrase. File names and sizes stay visible on GitHub. Lost passphrase means lost data, so write it down.
- Turning encryption on after plain-text syncs leaves earlier plain-text uploads in GitHub history. To remove them, make one new repository, or delete and recreate the repository.
- First link with data on both sides? Your local files get copied to `<plugin data>/backups/` before anything merges.

![Encryption turned on](screenshots/03-encryption-active.png)

## Problems

| You see | Do this |
| --- | --- |
| **LearnHarness is busy** | Wait for the lesson or job to finish. Sync retries by itself. |
| **The sync branch is gone from `<repo>`** | Click **Disconnect GitHub**, then connect and link the repository again. Sync pushes this computer's files to it. |
| **Could not read `<folder>`** | Sync stopped before changing anything. Free the folder or fix its permissions, then click **Sync now**. |
| **Enter your encryption passphrase** | Type it in **Settings → GitHub Sync** and click **Unlock & sync**. |
| Token error | Make new token with **Contents: Read and write** on your sync repository, then paste it under **Replace GitHub token** in **Settings → GitHub Sync**. |
| Anything else | [Open issue](https://github.com/SmitMachhi/learnharness-github-sync/issues) with the message from **Settings → GitHub Sync**. |

## Build from source

```sh
npm ci
npm run typecheck
npm test
npm run package:zip
```

`npm run install:local -- "<plugins-directory>"` builds and copies the plugin into LearnHarness while keeping its `data/` folder. Restart LearnHarness after replacing loaded code.

## License

AGPL-3.0
