"""Server tests on a small throwaway copy of the blog with a local bare repo as "GitHub".

    cd app && python -m unittest discover -s tests -p 'test_*.py'
"""

import io
import json
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE.parent / "server"))

from pbserver.journal import Journal  # noqa: E402
from pbserver.publisher import Publisher  # noqa: E402
from pbserver.store import OpError, Store, slug_name  # noqa: E402


def git(cwd, *args):
    return subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", *args], cwd=cwd,
                          check=True, capture_output=True, text=True).stdout.strip()


def jpeg_bytes(color=(200, 50, 50), size=(3000, 2000), model="Pixel 9"):
    im = Image.new("RGB", size, color)
    ex = Image.Exif()
    ex[272] = model
    buf = io.BytesIO()
    im.save(buf, "JPEG", exif=ex)
    return buf.getvalue()


class Env:
    """A blog clone with one existing post, a bare 'origin', and a store + publisher on it."""

    def __init__(self):
        self.tmp = Path(tempfile.mkdtemp())
        seed = self.tmp / "seed"
        (seed / "scripts").mkdir(parents=True)
        shutil.copy(REPO_ROOT / "scripts" / "process_photos.py", seed / "scripts")
        for d in ("metadata", "posts", "files/photoblog"):
            (seed / d).mkdir(parents=True)
        Image.new("RGB", (100, 80)).save(seed / "files/photoblog/2026-01-02_old_01.jpg")
        (seed / "metadata/20260102_old.json").write_text(json.dumps({
            "title": "Old", "date": "2026-01-02", "slug": "20260102_old", "caption": "", "tags": ["photoblog"],
            "photos": [{"web": "files/photoblog/2026-01-02_old_01.jpg", "original": "x.jpg", "alt": "Old",
                        "caption": "", "status": "jpeg"}],
            "thumbnail": "files/photoblog/2026-01-02_old_01.jpg"}, indent=2) + "\n")
        (seed / "posts/20260102_old.md").write_text("old\n")
        git(seed, "init", "-q", "-b", "main")
        git(seed, "add", "-A")
        git(seed, "commit", "-q", "-m", "seed")
        self.origin = self.tmp / "origin.git"
        git(self.tmp, "clone", "-q", "--bare", str(seed), str(self.origin))
        self.repo = self.tmp / "repo"
        git(self.tmp, "clone", "-q", str(self.origin), str(self.repo))
        self.cfg = SimpleNamespace(
            repo_dir=self.repo, author_name="App", author_email="app@x", github_token="", push=True,
            branch="main", idle_seconds=0.2, pull_seconds=0, clone_depth=0, remote_url=str(self.origin),
            site_url="")
        self.journal = Journal(self.tmp / "journal.sqlite")
        self.pub = Publisher(self.cfg, None, self.journal, log=lambda m: None)
        self.store = Store(self.repo, self.tmp / "originals", self.journal, on_change=self.pub.notify)
        self.pub.store = self.store
        self.n = 0

    def upload(self, **kw):
        self.n += 1
        data = jpeg_bytes(**kw)
        uid = f"upload{self.n:04d}"
        self.store.save_upload(uid, f"IMG_{self.n}.jpg", io.BytesIO(data), len(data))
        return uid

    def op(self, **op):
        self.n += 1
        op.setdefault("id", f"op{self.n}")
        return self.store.apply(op)

    def origin_file(self, path):
        return git(self.origin, "show", f"main:{path}")

    def close(self):
        self.journal._db.close()
        shutil.rmtree(self.tmp, ignore_errors=True)


class StoreTests(unittest.TestCase):
    def setUp(self):
        self.e = Env()

    def tearDown(self):
        self.e.close()

    def test_slug_rule_matches_online_editor(self):
        self.assertEqual(slug_name("Winter walk, by the sea!"), "winter_walk_by_the_sea")
        self.assertEqual(slug_name("2026-12-27"), "20261227")
        self.assertEqual(slug_name("سلام"), "photo")

    def test_create_writes_blog_files_with_blog_generator(self):
        e = self.e
        r = e.op(type="create_post", ref="r1", title="Winter walk", date="2026-12-28", caption="Cold.",
                 tags=["photoblog", "vancouver"], photos=[{"upload": e.upload()}, {"upload": e.upload(), "caption": "Two"}])
        self.assertEqual(r["slug"], "20261228_winter_walk")
        meta = json.loads((e.repo / "metadata/20261228_winter_walk.json").read_text())
        self.assertEqual([p["web"] for p in meta["photos"]],
                         ["files/photoblog/2026-12-28_winter_walk_01.jpg", "files/photoblog/2026-12-28_winter_walk_02.jpg"])
        self.assertEqual(meta["photos"][0]["alt"], "Winter walk - 1")
        self.assertEqual(meta["photos"][0]["exif"]["camera"], "Pixel 9")
        expected = e.store.pipeline.generate_markdown_from_json(e.repo / "metadata/20261228_winter_walk.json")
        self.assertEqual((e.repo / "posts/20261228_winter_walk.md").read_text(), expected)
        with Image.open(e.repo / meta["photos"][0]["web"]) as im:
            self.assertEqual(im.size, (1200, 800))

    def test_same_op_twice_applies_once(self):
        e = self.e
        up = e.upload()
        op = dict(id="same", type="create_post", ref="r1", title="Once", date="2026-12-28", photos=[{"upload": up}])
        a = e.store.apply(dict(op))
        b = e.store.apply(dict(op))
        self.assertTrue(b["repeat"])
        self.assertEqual(a["slug"], b["slug"])
        self.assertEqual(len(list((e.repo / "metadata").glob("*once*.json"))), 1)

    def test_ref_and_alias_resolution(self):
        e = self.e
        e.op(type="create_post", ref="r1", title="Trip", date="2026-12-28", photos=[{"upload": e.upload()}])
        e.op(type="update_post", post="ref:r1", caption="by ref")
        r = e.op(type="update_post", post="ref:r1", date="2026-12-20")
        self.assertEqual(r["slug"], "20261220_trip")
        self.assertFalse((e.repo / "metadata/20261228_trip.json").exists())
        self.assertFalse((e.repo / "posts/20261228_trip.md").exists())
        # the phone may still use the old slug or the ref
        r = e.op(type="update_post", post="20261228_trip", title="Trip two")
        self.assertEqual(r["slug"], "20261220_trip")
        self.assertEqual(e.store.get_post("ref:r1")["title"], "Trip two")
        self.assertEqual(e.store.get_post("ref:r1")["photos"][0]["alt"], "Trip two")

    def test_photo_edits(self):
        e = self.e
        e.op(type="create_post", ref="r", title="P", date="2026-12-28",
             photos=[{"upload": e.upload()}, {"upload": e.upload()}])
        e.op(type="add_photos", post="ref:r", photos=[{"upload": e.upload()}])
        webs = [p["web"] for p in e.store.get_post("ref:r")["photos"]]
        self.assertTrue(webs[2].endswith("_03.jpg"))
        e.op(type="reorder_photos", post="ref:r", order=[webs[2], webs[0], webs[1]])
        e.op(type="update_photo", post="ref:r", photo=webs[0], caption="hello")
        e.op(type="delete_photo", post="ref:r", photo=webs[1])
        p = e.store.get_post("ref:r")
        self.assertEqual(p["thumbnail"], webs[2])
        self.assertEqual([x["web"] for x in p["photos"]], [webs[2], webs[0], webs[1]])
        self.assertTrue(p["photos"][2]["deleted"])
        self.assertNotIn("_02.jpg", (e.repo / "posts/20261228_p.md").read_text())
        with self.assertRaises(OpError):
            e.op(type="reorder_photos", post="ref:r", order=[webs[0]])

    def test_delete_and_restore_post(self):
        e = self.e
        e.op(type="delete_post", post="20260102_old")
        self.assertTrue(e.store.get_post("20260102_old")["deleted"])
        e.op(type="restore_post", post="20260102_old")
        self.assertNotIn("deleted", e.store.get_post("20260102_old"))

    def test_bad_input_is_refused_not_retried(self):
        e = self.e
        with self.assertRaises(OpError):
            e.op(type="create_post", title="x", date="2026-12-28", photos=[{"upload": "missing123"}])
        with self.assertRaises(OpError):
            e.op(type="update_post", post="nope", title="x")
        with self.assertRaises(OpError):
            e.op(type="update_post", post="20260102_old", date="tomorrow")

    def test_hand_edit_on_server_regenerates_markdown(self):
        e = self.e
        jp = e.repo / "metadata/20260102_old.json"
        d = json.loads(jp.read_text())
        d["caption"] = "Edited by hand"
        time.sleep(0.01)
        jp.write_text(json.dumps(d, indent=2))
        changed = e.store.scan_external()
        self.assertEqual(changed, ["20260102_old"])
        self.assertIn("Edited by hand", (e.repo / "posts/20260102_old.md").read_text())
        self.assertTrue(e.pub.pending)


class PublishTests(unittest.TestCase):
    def setUp(self):
        self.e = Env()

    def tearDown(self):
        self.e.close()

    def test_many_edits_one_commit_pushed(self):
        e = self.e
        e.op(type="create_post", ref="r", title="Batch", date="2026-12-28", photos=[{"upload": e.upload()}])
        for i in range(5):
            e.op(type="update_post", post="ref:r", caption=f"v{i}")
        before = git(e.origin, "rev-list", "--count", "main")
        last = e.pub.publish()
        self.assertTrue(last["pushed"])
        self.assertEqual(int(git(e.origin, "rev-list", "--count", "main")), int(before) + 1)
        self.assertIn("v4", e.origin_file("posts/20261228_batch.md"))
        msg = git(e.origin, "log", "-1", "--format=%B", "main")
        self.assertIn("6 changes", msg)
        self.assertIn("Edit caption: Batch (5 times)", msg)
        self.assertEqual(e.pub.pending, [])
        # nothing new: no empty commit
        e.pub.publish()
        self.assertEqual(int(git(e.origin, "rev-list", "--count", "main")), int(before) + 1)

    def test_commit_from_elsewhere_is_rebased_under_ours(self):
        e = self.e
        other = e.tmp / "laptop"
        git(e.tmp, "clone", "-q", str(e.origin), str(other))
        (other / "README.md").write_text("from the laptop\n")
        git(other, "add", "README.md")
        git(other, "commit", "-q", "-m", "laptop edit")
        git(other, "push", "-q", "origin", "main")
        e.op(type="update_post", post="20260102_old", caption="from the phone")
        self.assertTrue(e.pub.publish()["pushed"])
        log = git(e.origin, "log", "--format=%s", "main").splitlines()
        self.assertEqual(log[:2], ["Edit caption: Old", "laptop edit"])
        self.assertTrue((e.repo / "README.md").exists())

    def test_clash_keeps_changes_and_reports(self):
        e = self.e
        other = e.tmp / "laptop"
        git(e.tmp, "clone", "-q", str(e.origin), str(other))
        jp = other / "metadata/20260102_old.json"
        d = json.loads(jp.read_text())
        d["caption"] = "laptop caption"
        jp.write_text(json.dumps(d, indent=2) + "\n")
        git(other, "commit", "-qam", "laptop caption")
        git(other, "push", "-q", "origin", "main")
        e.op(type="update_post", post="20260102_old", caption="phone caption")
        with self.assertRaises(Exception):
            e.pub.publish()
        self.assertIn("clash", e.pub.error)
        self.assertIn("phone caption", (e.repo / "metadata/20260102_old.json").read_text())
        self.assertEqual(e.pub.unpushed(), 1)

    def test_pull_brings_in_commits_when_idle(self):
        e = self.e
        other = e.tmp / "laptop"
        git(e.tmp, "clone", "-q", str(e.origin), str(other))
        jp = other / "metadata/20260102_old.json"
        d = json.loads(jp.read_text())
        d["title"] = "Renamed online"
        jp.write_text(json.dumps(d, indent=2) + "\n")
        git(other, "commit", "-qam", "online editor")
        git(other, "push", "-q", "origin", "main")
        self.assertTrue(e.pub.pull())
        self.assertEqual(e.store.get_post("20260102_old")["title"], "Renamed online")
        self.assertEqual(e.store.scan_external(), [])  # pulled files are not mistaken for hand edits


if __name__ == "__main__":
    unittest.main()
