"""End-to-end check of on-phone mode: the app publishes to GitHub itself.

    python e2e_phone_github.py APP_URL FAKE_GITHUB_URL BARE_REPO PHOTO1 PHOTO2 PHOTO3 OUTDIR

APP_URL serves app/web as static files; FAKE_GITHUB_URL is tests/fake_github.py on BARE_REPO.
Checks every commit with plain git and the blog's own Python generator.
"""

import json
import subprocess
import sys
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

APP, FAKE, BARE, P1, P2, P3, OUT = sys.argv[1:8]
OUT = Path(OUT)
OUT.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
TITLE = f"Phone test {int(time.time()) % 100000}"
results = {}


def git(*a, inp=None):
    return subprocess.run(["git", "--git-dir", BARE, *a], capture_output=True, text=True, check=True, input=inp).stdout


def head():
    return git("rev-parse", "refs/heads/main").strip()


def wait(cond, timeout, what):
    end = time.time() + timeout
    while time.time() < end:
        v = cond()
        if v:
            return v
        time.sleep(0.25)
    raise AssertionError(f"timed out waiting for {what}")


def commit_elsewhere(path, text, message):
    """A commit made somewhere else (the online editor, a laptop), straight into the repo."""
    sha = git("hash-object", "-w", "--stdin", inp=text).strip()
    import os, tempfile
    with tempfile.TemporaryDirectory() as d:
        env = dict(os.environ, GIT_INDEX_FILE=os.path.join(d, "i"))
        run = lambda *a: subprocess.run(["git", "--git-dir", BARE, *a], env=env, capture_output=True, text=True, check=True).stdout.strip()
        run("read-tree", "refs/heads/main")
        run("update-index", "--add", "--cacheinfo", f"100644,{sha},{path}")
        tree = run("write-tree")
        c = subprocess.run(["git", "--git-dir", BARE, "commit-tree", tree, "-p", "refs/heads/main", "-m", message],
                           capture_output=True, text=True, check=True,
                           env=dict(os.environ, GIT_AUTHOR_NAME="Laptop", GIT_AUTHOR_EMAIL="l@x",
                                    GIT_COMMITTER_NAME="Laptop", GIT_COMMITTER_EMAIL="l@x")).stdout.strip()
        git("update-ref", "refs/heads/main", c)


def check_files(slug):
    """The committed JSON and markdown are exactly what the blog's own Python would write."""
    from process_photos import generate_markdown_from_json
    import tempfile
    text = git("show", f"main:metadata/{slug}.json")
    data = json.loads(text)
    assert text == json.dumps(data, indent=2, ensure_ascii=False) + "\n", "JSON not formatted like the Python editors"
    md = git("show", f"main:posts/{slug}.md")
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "x.json"
        p.write_text(text, encoding="utf-8")
        assert md == generate_markdown_from_json(p), "markdown differs from process_photos.py"
    return data


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    ctx = browser.new_context(viewport={"width": 412, "height": 915}, device_scale_factor=2.625, is_mobile=True, has_touch=True)
    ctx.add_init_script(f"""
      if (!localStorage.getItem('pb_github')) localStorage.setItem('pb_github', JSON.stringify({{
        api: '{FAKE}', raw: '{FAKE}/raw', idle: 6 }}));""")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: m.type in ("error", "warning") and errors.append(m.text))

    def debug():
        print("CHIP:", page.locator("#status-chip").inner_text())
        print("QUEUE:", page.evaluate("JSON.stringify(window.__photoblog.queue.map(i => i.op))")[:1500])
        print("ERRORS:", errors[-10:])

    print("-- connect with a token and load every post from GitHub", flush=True)
    t0 = time.time()
    page.goto(APP + "/?mode=github")
    page.locator("#s-token").fill("test-token")
    page.screenshot(path=str(OUT / "g1-setup.png"))
    page.locator("#s-save").click()
    expect(page.locator(".grid .tile").first).to_be_visible(timeout=60000)
    wait(lambda: page.locator("#status-chip").inner_text().startswith(("All published", "Published")), 120, "posts to load")
    results["first_load_s"] = round(time.time() - t0, 1)
    results["tiles"] = page.locator(".grid .tile").count()
    page.wait_for_timeout(1500)
    page.screenshot(path=str(OUT / "g2-grid.png"))

    print("-- new post, then edits straight away, including a caption on a photo not yet published", flush=True)
    start_head = head()
    page.locator("#fab").click()
    page.locator(".picker input[type=file]").set_input_files([P1, P2])
    page.locator("#new-title").fill(TITLE)
    t0 = time.time()
    page.get_by_role("button", name="Post", exact=True).click()
    expect(page.locator(".photo img")).to_have_count(2)
    results["post_visible_after_s"] = round(time.time() - t0, 3)
    page.locator("textarea.cap").nth(1).fill("Caption on the second photo")
    page.get_by_role("button", name="↑ Up").first.click()
    page.locator("#f-caption").fill("Posted from the phone.")
    page.locator("#f-caption").blur()
    page.screenshot(path=str(OUT / "g3-post.png"))
    results["chip_while_waiting"] = page.locator("#status-chip").inner_text()

    print("-- someone else commits meanwhile; the app must build on top of it", flush=True)
    old = json.loads(git("show", "main:metadata/20260525_the_irony.json"))
    old["caption"] = "Edited on the laptop"
    commit_elsewhere("metadata/20260525_the_irony.json", json.dumps(old, indent=2, ensure_ascii=False) + "\n", "laptop edit")

    wait(lambda: page.evaluate("window.__photoblog.queue.length") == 0, 60, "publish")
    log = git("log", "--format=%s", f"{start_head}..main").splitlines()
    results["commits"] = log
    assert log[0] == "Photoblog app: 4 changes" and log[1] == "laptop edit", log
    slug = page.evaluate("Object.values(window.__photoblog.refs).pop()")
    data = check_files(slug)
    results["published_post"] = {"slug": slug, "title": data["title"], "caption": data["caption"],
                                 "photos": [(p["web"], p["caption"], p.get("exif", {}).get("camera")) for p in data["photos"]]}
    assert data["photos"][0]["caption"] == "Caption on the second photo"
    assert "Edited on the laptop" in git("show", "main:metadata/20260525_the_irony.json")
    size = subprocess.run(["python3", "-c", "import sys;from PIL import Image;im=Image.open(sys.stdin.buffer);print(im.size)"],
                          input=subprocess.run(["git", "--git-dir", BARE, "show", f"main:{data['photos'][0]['web']}"], capture_output=True).stdout,
                          capture_output=True).stdout.decode().strip()
    results["web_copy_size"] = size
    page.wait_for_timeout(1200)
    page.screenshot(path=str(OUT / "g4-published.png"))
    results["chip_after_publish"] = page.locator("#status-chip").inner_text()

    print("-- offline: change the date and add a photo, reload, come back", flush=True)
    ctx.set_offline(True)
    page.locator("#f-date").fill("2026-12-24")
    page.locator("#f-date").dispatch_event("change")
    page.locator(".post-page input[type=file]").set_input_files([P3])
    expect(page.locator(".photo img")).to_have_count(3)
    page.wait_for_timeout(500)
    results["chip_offline"] = page.locator("#status-chip").inner_text()
    page.reload()
    expect(page.locator(".photo img")).to_have_count(3, timeout=15000)
    ctx.set_offline(False)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    try:
        wait(lambda: page.evaluate("window.__photoblog.queue.length") == 0, 60, "publish after reconnect")
    except AssertionError:
        debug()
        raise
    new_slug = slug.replace(slug[:8], "20261224")
    data = check_files(new_slug)
    results["after_date_change"] = {"slug": new_slug, "photos": len(data["photos"]),
                                    "old_file_gone": subprocess.run(["git", "--git-dir", BARE, "cat-file", "-e", f"main:metadata/{slug}.json"]).returncode != 0}
    assert len(data["photos"]) == 3

    print("-- delete and undo: nothing to publish", flush=True)
    before = head()
    page.get_by_role("button", name="Delete post").click()
    page.get_by_role("button", name="Undo").click()
    page.wait_for_timeout(300)
    wait(lambda: page.evaluate("window.__photoblog.queue.length") == 0, 60, "no-op publish")
    results["delete_undo_made_no_commit"] = head() == before
    page.locator("#status-chip").click()
    page.wait_for_timeout(300)
    page.screenshot(path=str(OUT / "g5-status.png"))
    print("-- background job: a change left waiting when the app closed is published by the job's page", flush=True)
    before = head()
    ctx.set_offline(True)
    page.keyboard.press("Escape")
    page.goto(APP + "/?mode=github#/post/" + new_slug)
    page.locator("#f-caption").fill("Published by the background job.")
    page.locator("#f-caption").blur()
    page.wait_for_timeout(500)
    page.close()
    ctx.set_offline(False)
    bg = ctx.new_page()
    bg.add_init_script("""window.__done = null; window.PhotoblogAndroid = {
      pending(n) { window.__pending = n; }, sharedFiles() { return '[]'; },
      backgroundDone(left, problem) { window.__done = { left, problem }; } };""")
    bg.goto(APP + "/#/background")
    done = wait(lambda: bg.evaluate("window.__done"), 60, "background job to finish")
    results["background_job"] = {"done": done, "new_commit": head() != before,
                                 "caption": json.loads(git("show", f"main:metadata/{new_slug}.json"))["caption"]}
    assert done["left"] == 0 and results["background_job"]["caption"] == "Published by the background job."
    results["page_errors"] = errors
    browser.close()

print(json.dumps(results, indent=2))
