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

1. Open **Settings → GitHub Sync**.
2. Paste one [fine-grained token](https://github.com/settings/personal-access-tokens/new) limited to one private repository with **Contents: Read and write**.
3. Optional: open **Encrypt before first upload (optional)** and set one passphrase. GitHub then only ever sees scrambled file contents.
4. Click **Create private repo & start syncing** (or pick one repository you already have and click **Link & sync**).

## Add another computer (1 min)

1. Install GitHub Sync, click **Connect with token** and paste token for the same GitHub account.
2. GitHub Sync finds your `learnharness-data` repository and pulls it.
3. Encrypted? Type your passphrase and click **Unlock & sync**.

## When it syncs

- **On start:** pulls anything newer from GitHub.
- **When you stop working:** after lesson ends and the app stays quiet for 15 seconds, it pushes your changes.
- **Every minute:** asks GitHub "anything new?". GitHub answers from cache, so this costs no API quota.
- **Any time:** click **Sync now** or press `Mod+Shift+Y`.

Flashcard reviews and plugin setting changes sync about 20 seconds after you stop.

Sync now while LearnHarness is busy shows "Sync waits for quiet" in the sidebar, then syncs by itself once the app is quiet.

### How it writes your data

Pulled changes go straight into your LearnHarness data folder. LearnHarness has no official way for plugins to pause the app, so GitHub Sync does its own check right before each write:

1. No lesson running and no background job running.
2. No app activity since this sync started.
3. No file changed on disk since sync read it.

The check and the file swap happen in one step, so app saves cannot land in between. If any check fails, GitHub Sync writes nothing and retries at the next quiet moment. Each push adds one commit to your repository, so GitHub history keeps earlier versions. Turning encryption on or off starts that history fresh.

After pull, the sidebar button changes to **Reload to see updates**. Click it to see new chats and graph. Flashcards and plugin settings from your other computer show after you restart LearnHarness, because those plugins read their files only at start. You can keep studying until then: sync merges your reviews with the other computer's cards, so nothing gets lost.

## Two computers, same lesson

Sync compares both sides against the last version they shared, never clock times:

- **Chats:** if only one side added messages, those messages win. If both sides replied, GitHub's copy stays and yours becomes `Copy (<device>): <title>`, linked in **Sync notes**. Nothing gets lost.
- **Knowledge graph:** additions from both sides merge. Deletions stay deleted.
- **Flashcards:** decks, cards and review history merge. Schedules follow your latest review.
- **Settings:** shared preferences sync. Models, API keys, providers, dictation and file access stay on each computer.

![Sync notes after both computers replied to one lesson](screenshots/02-lossless-sync-notes.png)

## What leaves your computer

| Synced | Never synced |
| --- | --- |
| `chats/`, finished `jobs/` | `auth.json` and every API key |
| `graph/` (except node positions) | Other plugins and their data |
| `prompts/`, `themes/` | Coding test runs, `debug/` |
| Portable `settings.json` | Running jobs, files over 45 MiB |
| Flashcards and core plugin settings | GitHub token (`credentials.json`) |

- Your GitHub token stays in this plugin's own data folder (file mode `0600`). The settings screen never sees it again after you paste it.
- Encryption uses AES-256-GCM with scrypt key from your passphrase. File names and sizes stay visible on GitHub. Lost passphrase means lost data, so write it down.
- First link with data on both sides? Your local files get copied to `<plugin data>/backups/` before anything merges.

![Encryption turned on](screenshots/03-encryption-active.png)

## Problems

| You see | Do this |
| --- | --- |
| **LearnHarness is busy** | Wait for the lesson or job to finish. Sync retries by itself. |
| **Enter your encryption passphrase** | Type it in **Settings → GitHub Sync** and click **Unlock & sync**. |
| Token error | Make new token with **Contents: Read and write** on your sync repository. |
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
