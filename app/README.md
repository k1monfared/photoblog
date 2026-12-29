# Photoblog phone app

A phone app for posting to and editing the photoblog, with a small server meant to run on a NAS.

- **Posts show at once.** Saving on the phone never waits for GitHub. A new post or an edit is on screen straight away, and reaches the server in well under a second.
- **Edit back to back.** Make ten edits in a row. The server writes each one into the blog's own files, then, about a minute after the last edit, makes **one commit** and pushes it to GitHub. **Publish now** skips the wait.
- **Weak signal is fine.** Changes wait in a queue on the phone and are retried until the server confirms them, even across a reload or a phone restart. Photos you just added show from the phone's own copy meanwhile.
- **The blog stays plain files.** The server keeps no copy of the posts of its own: it edits `metadata/*.json`, `posts/*.md` (made by the blog's own `scripts/process_photos.py`) and `files/photoblog/` in a git clone, exactly the way the other editors do. The blog never depends on the app.
- **Private preview.** The server builds the real site with `scripts/build.py` after every change (under a second once warm) and serves it at `/photoblog/`, so you see the page before GitHub Pages catches up.
- **Originals stay on the NAS.** Full-size photos from the phone are kept in the originals folder and never pushed. GitHub gets the same 1200×1600 web copies as before.

## Two ways to run it

- **On the phone (Android app):** no server at all. The app keeps your posts on the phone, and does the server's work itself: it makes the web copies of photos, writes the JSON and markdown the same way `scripts/process_photos.py` does, and pushes one commit straight to GitHub about a minute after your last edit, or as soon as you leave the app. If it can't finish, for example with no signal, a background job publishes once the phone is back online, even after a restart. There's no private preview in this mode; **See it on the blog** opens the live post once it's published.
- **With a server (laptop or NAS):** the server below does the work and publishes, and also serves a private preview of the real site.

### The Android app

1. Install `photoblog.apk` (built by the *Phone app (Android APK)* workflow on every change to `app/web` or `app/android`; it's under the run's artifacts). Android asks once to allow installs from the app you open it with.
2. Make a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new): repository access *Only select repositories* → photoblog, permission *Contents: Read and write*.
3. Open the app, paste the token, and tap **Connect**. The first start downloads every post's details (not the photos), which takes a minute; after that only changes are fetched.

The token is kept only in the app's private storage on the phone. Photos in the grid come from GitHub as you scroll and are cached by the phone.

## Using the app

- **+** makes a new post: pick photos, then a title, date, caption and tags. If the photos were taken on another day, it offers that date.
- Tap a post to edit it. Text saves as you type. Each photo has its caption, **Up**, **Down**, **Make first** and **Remove**. **+ Add photos** adds more.
- **Delete post** and **Remove** both have **Undo**, and deleted posts are under **⋯ → Deleted posts**, where they can be restored.
- The chip at the top says where things stand: *Saving 2…*, *Offline · 3 waiting*, *Saved · publishing in 40s*, *Published 2 min ago*. Tap it for details and **Publish now**.
- On Android, once the app is installed, you can share photos from Google Photos or the gallery straight into it.

## Try it now, without the NAS

Your laptop can play the NAS. Tailscale on the laptop and the phone lets the phone reach it from anywhere, privately.

1. Get the code: `git clone https://github.com/k1monfared/photoblog.git && cd photoblog && git checkout phone-app && cd app`
2. `cp .env.example .env`. For a first try, set `PHOTOBLOG_PUSH=false`: the server then commits only in its own clone and nothing reaches GitHub. To see real commits without touching the live site, keep pushing on and set `PHOTOBLOG_BRANCH=app-trial` plus a `GITHUB_TOKEN` (the site only deploys from `main`). Set a `PHOTOBLOG_APP_TOKEN` passcode too.
3. `docker compose up -d --build`. The first start clones the blog into `app/data/repo`, which takes a few minutes. `docker compose logs -f` shows progress.
4. Give the server an HTTPS address on your tailnet: `tailscale serve --bg 8080`. This needs MagicDNS and HTTPS certificates turned on in the Tailscale admin console. It prints an address like `https://laptop.your-tailnet.ts.net`.
5. Open that address on the phone, enter the passcode once, then add it to the home screen (Chrome: **⋮ → Add to Home screen** or **Install app**; Safari: **Share → Add to Home Screen**).

Without Docker: `pip install Pillow Markdown PyYAML Pygments`, then from `app/server`:
`PHOTOBLOG_DATA=~/photoblog-app-data PHOTOBLOG_REMOTE=https://github.com/k1monfared/photoblog.git PHOTOBLOG_PUSH=false python -m pbserver`.
On the laptop itself, `http://localhost:8080` works as is.

HTTPS matters: phones only keep the app working offline, and only offer to install it and share into it, over HTTPS (or on localhost). Over plain `http://100.x.y.z:8080` the app still works, but without those.

## On the NAS

1. Install Tailscale on the NAS (UGREEN has it in its app centre, or run it in Docker).
2. Copy this `app` folder to the NAS, `cp .env.example .env` and fill it in: a [fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new) limited to the photoblog repository with **Contents: read and write**, a passcode, and `ORIGINALS_DIR` pointing at a folder on the hard drives.
3. `docker compose up -d --build`, then `tailscale serve --bg 8080` on the NAS.
4. Put `app/data` on the SSD and include both it and the originals folder in the backups.

If the laptop was used for a trial, the phone just needs the new address. The phone keeps unsent changes per address, so let the chip reach *Published* before switching.

## How it fits with the other editors

- **Online editor and laptop commits** still work. When the server has nothing of its own waiting, it pulls new commits from GitHub every few minutes (`PHOTOBLOG_PULL_SECONDS`). If GitHub moved on while the app had changes waiting, the server rebases its commit on top before pushing. If both changed the same post in clashing ways, nothing is lost: the app's commit stays on the server, unpushed, and the status sheet says so.
- **Editing files by hand on the server** works too. Edit `metadata/<post>.json` in `app/data/repo`, and within a few seconds the server regenerates the markdown and publishes it like any other change. Edit the files on the server rather than on GitHub, so there's one place changes start from.
- **New posts** are named the way the online editor names them (`YYYYMMDD_title`), and `original` holds the photo's file name from the phone. That needs the pre-commit hook fix in `scripts/process_photos.py` (on this branch, also on `speed-up-deploys`), so the hook never deletes these posts.
- Changing a post's date renames its JSON and markdown to the new date, the way the site expects. Its images keep their names.

## Settings

| Variable | Default | |
|---|---|---|
| `PHOTOBLOG_REMOTE` | | Where to clone from on first start, and push to |
| `PHOTOBLOG_BRANCH` | `main` | Branch to commit to; created if it doesn't exist |
| `GITHUB_TOKEN` | | Token for pushing over HTTPS |
| `PHOTOBLOG_PUSH` | `true` | `false` commits on the server only |
| `PHOTOBLOG_IDLE_SECONDS` | `60` | Quiet time before publishing |
| `PHOTOBLOG_PULL_SECONDS` | `300` | How often to pull commits made elsewhere |
| `PHOTOBLOG_APP_TOKEN` | | Passcode for the app |
| `PHOTOBLOG_DATA` | `/data` | Clone (`repo/`), journal and caches |
| `PHOTOBLOG_ORIGINALS` | `/data/originals` | Full-size photos |
| `PHOTOBLOG_PREVIEW` | `true` | Build and serve the preview |
| `PHOTOBLOG_SITE_URL` | GitHub Pages address | Linked from the app's menu |
| `PHOTOBLOG_PORT` | `8080` | |

## How the on-phone mode works

`web/github.js` reads the branch through the GitHub API (one listing of the tree, then only the post files whose content changed) and keeps a copy in IndexedDB. Publishing takes the phone's queue, applies every change to the *latest* version of each post on GitHub, so a commit made elsewhere in the meantime is kept, and creates one commit through the Git data API. If GitHub moved on before the push lands, it starts over from the new latest commit. Each commit carries a `Photoblog-Batch` line, so a commit that went through just as the connection dropped isn't made twice.

The Android wrapper (`android/`) is a WebView that shows these same `web/` files from inside the APK, adds the photo picker and the share sheet, and runs the background job (`PublishJob`) with Android's JobScheduler. To make every new build install over the last one, the workflow signs with a key from two repository secrets, `APK_KEYSTORE_B64` (the keystore, base64) and `APK_KEYSTORE_PASSWORD`. Without them it signs with a throwaway debug key, and a new build only installs after removing the old app, which also removes anything not yet published.

## How it works

```
phone (PWA)                         server (NAS)                        GitHub
-----------                         ------------                        ------
edit -> shown at once
     -> queue in IndexedDB  --->  apply to metadata JSON, regenerate
        (retried until done)      markdown, make web copies of photos
                                  rebuild preview at /photoblog/
                                  after 60s quiet: one commit  ------->  push -> Pages deploy
```

- `server/pbserver/store.py`: the changes, written into the blog's files. Each change from the phone has its own id, and the server remembers ids in a small SQLite journal (`data/journal.sqlite`), so a change the phone sends twice is applied once.
- `server/pbserver/publisher.py`: commit, push, rebase, pull.
- `server/pbserver/preview.py`: the preview build.
- `web/`: the app itself, plain HTML, CSS and JavaScript with no build step.

## Tests

- `python -m unittest discover -s tests -p 'test_*.py'`: the server against a throwaway copy of the blog and a local bare repo.
- `tests/e2e_phone.py`: the app in a phone-sized headless browser (Playwright), against a running server that pushes to a scratch branch. It posts, edits back to back, goes offline and back, waits for the publish, and checks the preview.
- `tests/e2e_phone_github.py` with `tests/fake_github.py`: on-phone mode against a stand-in for the GitHub API backed by a real bare repo. It checks every commit with plain git and the blog's own Python, a commit made elsewhere during an edit, offline edits and a date change, and the background job's page.

## Not done yet

- Merging and splitting posts, which the desktop editor has.
- In server mode, uploads continue only while the app is open. (The Android app's background job covers on-phone mode.)
- Readers see changes once GitHub Pages deploys, about a minute after publishing. Serving the site from the NAS would make that instant, at the cost of the blog depending on the home connection.
