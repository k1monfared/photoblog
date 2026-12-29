"""End-to-end check of the phone app in a phone-sized headless browser.

    python e2e_phone.py http://127.0.0.1:8080 PASSCODE PHOTO1 PHOTO2 PHOTO3 OUTDIR

Needs Playwright with Chromium. Uses a running server (ideally one that pushes
to a scratch branch or a local bare repo, never the real main).
"""

import json
import sys
import time
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

BASE, PASS, P1, P2, P3, OUT = sys.argv[1:7]
OUT = Path(OUT)
OUT.mkdir(parents=True, exist_ok=True)
TITLE = f"Harbour test {int(time.time()) % 100000}"
results = {}


def step(name):
    print(f"-- {name}", flush=True)


def wait_queue_empty(page, timeout=30):
    end = time.time() + timeout
    while time.time() < end:
        if page.evaluate("window.__photoblog.queue.length") == 0:
            return True
        time.sleep(0.2)
    raise AssertionError("queue did not drain")


def api(page, path):
    return page.evaluate("async (p) => (await fetch(p)).json()", path)


with sync_playwright() as pw:
    browser = pw.chromium.launch()
    ctx = browser.new_context(
        viewport={"width": 412, "height": 915}, device_scale_factor=2.625, is_mobile=True, has_touch=True,
        user_agent="Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Mobile Safari/537.36")
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: m.type == "error" and errors.append(m.text))

    step("open and sign in with the passcode")
    page.goto(BASE + "/")
    page.locator("#login-sheet input").fill(PASS)
    page.get_by_role("button", name="Continue").click()
    expect(page.locator(".grid .tile").first).to_be_visible(timeout=15000)
    page.wait_for_timeout(1500)
    page.screenshot(path=str(OUT / "1-grid.png"))
    results["tiles_shown"] = page.locator(".grid .tile").count()

    step("new post with two photos")
    page.locator("#fab").click()
    page.locator(".picker input[type=file]").set_input_files([P1, P2])
    expect(page.locator(".strip .thumb")).to_have_count(2)
    use_date = page.get_by_role("button", name="Use the photo date")
    results["photo_date_offered"] = use_date.count() == 1
    if use_date.count():
        use_date.click()
    page.locator("#new-title").fill(TITLE)
    page.locator("#new-caption").fill("Testing the phone app.")
    page.screenshot(path=str(OUT / "2-new-post.png"))
    t0 = time.time()
    page.get_by_role("button", name="Post", exact=True).click()
    expect(page.locator("#f-title")).to_have_value(TITLE)
    expect(page.locator(".photo img")).to_have_count(2)
    results["post_visible_after_s"] = round(time.time() - t0, 3)
    page.screenshot(path=str(OUT / "3-post-right-away.png"))

    step("back-to-back edits without waiting")
    t0 = time.time()
    page.locator("#f-caption").fill("Testing the phone app. Edited right away.")
    page.locator("textarea.cap").nth(0).fill("First photo caption")
    page.locator("textarea.cap").nth(1).fill("Second photo caption")
    page.get_by_role("button", name="↑ Up").first.click()
    page.locator("#f-tags").fill("photoblog, test")
    page.locator("#f-title").fill(TITLE + " edited")
    page.locator("#f-title").blur()
    results["four_edits_typed_in_s"] = round(time.time() - t0, 3)
    wait_queue_empty(page)
    results["all_saved_on_server_after_s"] = round(time.time() - t0, 3)
    slug = page.evaluate("Object.values(window.__photoblog.refs).pop()")
    results["slug"] = slug
    post = api(page, f"/api/posts/{slug}")["post"]
    results["server_post"] = {
        "title": post["title"], "caption": post["caption"], "tags": post["tags"], "date": post["date"],
        "photo_captions": [p["caption"] for p in post["photos"]],
        "first_photo": post["photos"][0]["web"], "thumbnail": post["thumbnail"]}
    assert post["title"] == TITLE + " edited", post["title"]
    assert post["photos"][0]["caption"] == "Second photo caption", post["photos"]
    assert post["tags"] == ["photoblog", "test"]
    page.screenshot(path=str(OUT / "4-after-edits.png"), full_page=True)

    step("offline: edit and add a photo, reload, come back online")
    ctx.set_offline(True)
    page.wait_for_timeout(300)
    page.locator("#f-caption").fill("Written while offline.")
    page.locator("#f-caption").blur()
    page.locator(".post-page input[type=file]").set_input_files([P3])
    expect(page.locator(".photo img")).to_have_count(3)
    page.wait_for_timeout(800)
    results["chip_offline"] = page.locator("#status-chip").inner_text()
    page.screenshot(path=str(OUT / "5-offline.png"))
    page.reload()
    expect(page.locator(".photo img")).to_have_count(3, timeout=10000)
    expect(page.locator("#f-caption")).to_have_value("Written while offline.")
    results["queue_after_offline_reload"] = page.evaluate("window.__photoblog.queue.length")
    ctx.set_offline(False)
    page.evaluate("window.dispatchEvent(new Event('online'))")
    wait_queue_empty(page, 60)
    post = api(page, f"/api/posts/{slug}")["post"]
    results["after_reconnect"] = {"caption": post["caption"], "photos": len(post["photos"])}
    assert post["caption"] == "Written while offline." and len(post["photos"]) == 3

    step("wait for the quiet-minute publish")
    end = time.time() + 60
    status = None
    while time.time() < end:
        status = api(page, "/api/status")
        if not status["pending"] and status["last"] and status["last"].get("pushed"):
            break
        time.sleep(1)
    results["published"] = {k: status["last"].get(k) for k in ("commit", "pushed", "message")}
    page.wait_for_timeout(1500)
    page.screenshot(path=str(OUT / "6-published-chip.png"))
    results["chip_after_publish"] = page.locator("#status-chip").inner_text()

    step("private preview shows the post")
    m = slug.split("_", 1)
    preview_url = f"{BASE}/photoblog/{m[0]}-{m[1].replace('_', '-')}/"
    pv = ctx.new_page()
    for _ in range(20):
        r = pv.goto(preview_url)
        if r.status == 200:
            break
        pv.wait_for_timeout(500)
    results["preview_status"] = r.status
    results["preview_has_title"] = (TITLE + " edited") in pv.content()
    pv.screenshot(path=str(OUT / "7-preview.png"))
    pv.close()

    step("delete and undo")
    page.get_by_role("button", name="Delete post").click()
    expect(page.locator(".grid")).to_be_visible()
    page.get_by_role("button", name="Undo").click()
    page.wait_for_timeout(300)
    wait_queue_empty(page)
    post = api(page, f"/api/posts/{slug}")["post"]
    results["deleted_then_restored"] = not post.get("deleted")
    page.wait_for_timeout(500)
    page.screenshot(path=str(OUT / "8-grid-with-new-post.png"))

    step("status sheet")
    page.locator("#status-chip").click()
    page.wait_for_timeout(300)
    page.screenshot(path=str(OUT / "9-status-sheet.png"))
    results["service_worker"] = page.evaluate("navigator.serviceWorker && navigator.serviceWorker.controller ? 'active' : 'none'")
    results["page_errors"] = errors
    browser.close()

print(json.dumps(results, indent=2))
