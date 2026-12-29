# Photoblog phone app

A phone app for posting to and editing the photoblog, with a small server meant to run on a NAS.

- **Posts show at once.** Saving on the phone never waits for GitHub. A new post or an edit is on screen straight away, and reaches the server in well under a second.
- **Edit back to back.** Make ten edits in a row. The server writes each one into the blog's own files, then, about a minute after the last edit, makes **one commit** and pushes it to GitHub. **Publish now** skips the wait.
- **Weak signal is fine.** Changes wait in a queue on the phone and are retried until the server confirms them, even across a reload or a phone restart. Photos you just added show from the phone's own copy meanwhile.
- **The blog stays plain files.** The server keeps no copy of the posts of its own: it edits `metadata/*.json`, `posts/*.md` (made by the blog's own `scripts/process_photos.py`) and `files/photoblog/` in a git clone, exactly the way the other editors do. The blog never depends on the app.
- **Private preview.** The server builds the real site with `scripts/build.py` after every change (under a second once warm) and serves it at `/photoblog/`, so you see the page before GitHub Pages catches up.
- **Originals stay on the NAS.** Full-size photos from the phone are kept in the originals folder and never pushed. GitHub gets the same 1200×1600 web copies as before.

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

## Not done yet

- Merging and splitting posts, which the desktop editor has.
- Uploads continue only while the app is open. A native app could keep sending in the background.
- Readers see changes once GitHub Pages deploys, about a minute after publishing. Serving the site from the NAS would make that instant, at the cost of the blog depending on the home connection.
