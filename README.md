# GitHub Sync for LearnHarness

GitHub Sync keeps your LearnHarness lessons in your own private repo on GitHub. Start any lesson on your first computer and finish it on your second.

https://github.com/user-attachments/assets/d05e9866-05c1-4dd3-b859-27f95333fd92

You skip `git` and SSH keys. Your computer talks to GitHub itself, with no other server in between.

## Install

1. In LearnHarness, open **Settings → Community plugins**. If restricted mode is on, turn it off.
2. Click **Browse**, find **GitHub Sync**, click **Install**, then switch it on.

If GitHub Sync isn't in Browse yet, grab `learnharness-github-sync-v<version>.zip` from [Releases](https://github.com/SmitMachhi/learnharness-github-sync/releases). Click **Open plugins folder**, unzip it there, click **Refresh plugins**, then switch on **GitHub Sync**.

Needs LearnHarness 0.7.0 or newer.

## Set up your first computer (about 2 minutes)

1. Open **Settings → GitHub Sync** and click **Sign in with GitHub**.

   ![Connect GitHub card with Sign in with GitHub button](screenshots/01-sign-in.png)

2. Click **Copy code & open GitHub**.

   ![Sign-in code with Copy code & open GitHub button](screenshots/02-code.png)

3. On GitHub, paste the code, hit **Continue**, then **Authorize**.
4. Back in LearnHarness, click **Create repo and sync**. GitHub Sync creates your private `learnharness-data` repo and uploads your lessons.

   ![Start syncing card with Create repo and sync button](screenshots/03-create-repo.png)

That's setup done. From here GitHub Sync syncs on its own. Click **Sync now** any time you want it to sync this second.

![Connected and synced, with Sync now and Automatic sync](screenshots/04-synced.png)

**About the GitHub permission:** GitHub asks for access to all your repos, because its sign-in can't limit itself to your sync repo. GitHub Sync touches your sync repo and nothing else. To hand over less, open **Use a token instead** and paste [fine-grained token](https://github.com/settings/personal-access-tokens/new) that reaches only your empty private sync repo, with **Contents: Read and write**. Then link that repo with **Link & sync**.

## Add your other computer (about 1 minute)

1. Install GitHub Sync and switch it on.
2. Click **Sign in with GitHub** and do the same code trick as before.
3. GitHub Sync already knows your repo. Hit **Link & sync**.

   ![Start syncing card with the repo filled in and Link & sync button](screenshots/05-second-computer.png)

4. After it finishes, hit **Reload window** and your lessons pop up.

If your repo is encrypted, type your passphrase and click **Unlock & sync**.

## When it syncs

- **When you open LearnHarness:** it checks GitHub and pulls anything new.
- **When you stop working:** 5 seconds after the app goes quiet, it pushes your changes.
- **Every minute:** it asks GitHub "anything new?" GitHub answers from cache, so this costs you no API quota.
- **Whenever you like:** click **Sync now** in the sidebar, or press `Mod+Shift+Y`.

Switch off **Automatic sync** in settings, and it syncs only when you click **Sync now**.

If you're mid-lesson, the sidebar says **Sync queued**. GitHub Sync waits for the app to go quiet, then syncs. Changes you make in the last few seconds before you quit sync the next time you open LearnHarness.

After it pulls, the sidebar button says **Reload to see updates**. Click it to see new chats and graph. Flashcards and plugin settings from your other computer show up after you restart LearnHarness.

## Both computers changed the same lesson

Say you type something on this computer, but your other computer already has newer messages in that lesson. Hit send, and LearnHarness pauses to tell you.

![Popup with Load latest and Send anyway buttons](screenshots/06-changed-lesson.png)

- **Load latest** pulls in the newer messages first. It copies what you typed, so you can paste it back.
- **Send anyway** adds your message after the newer ones.

If both computers got new replies before they synced, GitHub Sync sorts it out like this:

- **Chats:** GitHub's copy stays. Yours becomes `Copy (<device name>): <title>`, listed in **Sync notes** with its own **Open copy** button.
- **Knowledge graph:** additions from both sides merge. Deletions stick.
- **Flashcards:** decks, cards and reviews merge. Schedules follow your latest review.
- **Session notes:** if one computer's note only adds to the other's, the longer one stays. Otherwise the note keeps both texts: GitHub's first, then yours under your device name.
- **Settings:** shared preferences merge. Each computer keeps its own models, API keys, provider and folders.
- **Prompts:** GitHub's version stays. Yours lands next to it as `<name>.conflict-<device name>.md`.
- **Edited on this computer, deleted on your other computer, or the reverse:** the edit wins.

**Device name** in settings labels these copies, so you know which computer wrote what.

If both sides already have files the first time you link, GitHub Sync copies your local files to `backups/` in its plugin data folder before it syncs.

## What leaves your computer

| Synced | Stays here |
| --- | --- |
| `chats/`, finished `jobs/` | `auth.json` and your API keys |
| `graph/` (not node positions) | Models, provider, dictation and file access settings |
| `prompts/`, `themes/` | Other plugins and their data |
| Shared parts of `settings.json` | Coding test runs, `debug/` |
| Flashcards, session notes and core plugin settings | Running jobs, files over 45 MiB |
| | Your GitHub sign-in (`credentials.json`) |

- GitHub Sync skips links (symlinks, junctions) and lists each link in **Sync notes**. Remove the link to sync it again.
- Your GitHub sign-in stays in `credentials.json` in this plugin's data folder (file mode `0600`). The settings screen never sees it.
- Don't run **learnharness-git** next to GitHub Sync. Its default rules upload this plugin's data folder, sign-in and encryption key included. GitHub Sync warns you when it spots it.

## Encryption (optional)

Before your first upload, open **Encrypt first (optional)** and type your passphrase twice (8 or more characters). GitHub then sees only scrambled file contents.

- It uses AES-256-GCM, with the key made from your passphrase by scrypt.
- File names, file sizes, your device name and commit messages stay readable on GitHub.
- If you forget the passphrase, you can't open the GitHub copy, and neither can anyone else. Write it down.
- Your other computers type the same passphrase and click **Unlock & sync**.
- To turn it on later, click **Turn on encryption** in settings. Your older uploads stay readable in the repo's GitHub history. For history with no readable files, encrypt in new repo.

## Something went wrong?

| You see | Do this |
| --- | --- |
| **LearnHarness is busy** | Let the lesson or job finish. Sync retries by itself. |
| **The sync branch is gone from `<repo>`** | Click **Disconnect**, then sign in and link the repo again. GitHub Sync pushes this computer's files back up. |
| **The sync branch in `<repo>` is missing `sync-manifest.json`** | Your local files are untouched. Restore the sync branch on GitHub and try again. If you're sure the repo never held synced data, link a fresh empty repo instead. |
| **Could not read `<folder>`** | Nothing changed. Free the folder or fix its permissions, then click **Sync now**. |
| **Enter your encryption passphrase** | Type it in **Settings → GitHub Sync** and click **Unlock & sync**. |
| **Your GitHub sign-in ran out** or **Sign in again** | Click **Sign in with GitHub** again. |
| **Needs new token** | Make new fine-grained token with **Contents: Read and write** on your sync repo, then paste it under **Replace GitHub token**. |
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
