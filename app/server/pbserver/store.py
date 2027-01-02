"""The post store: the blog's own files in the git clone.

Every change is written straight into metadata/<slug>.json, posts/<slug>.md
(made by the blog's own generator in scripts/process_photos.py, so the output
is identical to the other editors) and files/photoblog/. Nothing else holds a
copy of the posts, so there is nothing to keep in sync: a commit of those
folders is the whole blog.
"""

import importlib.util
import json
import os
import re
import shutil
import threading
import time
from pathlib import Path

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
WEB_NN_RE = re.compile(r"_(\d+)\.jpg$")


class OpError(Exception):
    """A change the server can't apply (bad input, missing post). Not retried."""


def slug_name(title):
    """Same rule as the online editor's generateSlug (ASCII word characters)."""
    s = title.lower()
    s = re.sub(r"[^\w\s]", "", s, flags=re.ASCII)
    s = re.sub(r"\s+", "_", s)
    s = re.sub(r"_+", "_", s).strip("_")
    return s or "photo"


def _atomic_write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


def load_pipeline(repo_dir):
    """Load the blog's own scripts/process_photos.py from the clone."""
    path = Path(repo_dir) / "scripts" / "process_photos.py"
    spec = importlib.util.spec_from_file_location("photoblog_process_photos", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


try:  # iPhone photos can arrive as HEIC when picked from the Files app
    from pillow_heif import register_heif_opener

    register_heif_opener()
except Exception:  # pragma: no cover - optional
    pass


class Store:
    def __init__(self, repo_dir, originals_dir, journal, on_change=None):
        self.repo = Path(repo_dir)
        self.meta_dir = self.repo / "metadata"
        self.posts_dir = self.repo / "posts"
        self.web_dir = self.repo / "files" / "photoblog"
        self.originals = Path(originals_dir)
        self.journal = journal
        self.lock = threading.RLock()
        self.on_change = on_change or (lambda description: None)
        self._cache = {}        # slug -> (mtime_ns, summary)
        self._known = {}        # slug -> mtime_ns of the metadata file as we last saw it
        self.reload_pipeline()
        self.scan_external(initial=True)

    def reload_pipeline(self):
        self.pipeline = load_pipeline(self.repo)

    # ---------- reading ----------

    def _meta_path(self, slug):
        return self.meta_dir / f"{slug}.json"

    def _read(self, slug):
        p = self._meta_path(slug)
        if not p.exists():
            raise OpError(f"post not found: {slug}")
        data = json.loads(p.read_text(encoding="utf-8"))
        data["slug"] = slug
        return data

    @staticmethod
    def _summary(data):
        photos = [p for p in data.get("photos", []) if not p.get("deleted")]
        return {
            "slug": data["slug"],
            "title": data.get("title") or data.get("date", ""),
            "date": data.get("date", ""),
            "tags": data.get("tags", []),
            "thumbnail": photos[0]["web"] if photos else data.get("thumbnail", ""),
            "count": len(photos),
            "deleted": bool(data.get("deleted")),
        }

    def list_posts(self):
        with self.lock:
            out = []
            seen = set()
            for p in self.meta_dir.glob("*.json"):
                slug = p.stem
                seen.add(slug)
                try:
                    m = p.stat().st_mtime_ns
                except FileNotFoundError:
                    continue
                cached = self._cache.get(slug)
                if not cached or cached[0] != m:
                    try:
                        data = json.loads(p.read_text(encoding="utf-8"))
                    except (ValueError, OSError):
                        continue
                    data["slug"] = slug
                    cached = (m, self._summary(data))
                    self._cache[slug] = cached
                out.append(cached[1])
            for gone in set(self._cache) - seen:
                del self._cache[gone]
            out.sort(key=lambda s: (s["date"], s["slug"]), reverse=True)
            return out

    def get_post(self, key):
        with self.lock:
            return self._read(self.resolve(key))

    def resolve(self, key):
        if not key:
            raise OpError("no post given")
        slug = key
        if key.startswith("ref:"):
            slug = self.journal.get_ref(key[4:])
            if not slug:
                raise OpError(f"unknown post reference: {key}")
        for _ in range(20):
            if self._meta_path(slug).exists():
                return slug
            nxt = self.journal.get_alias(slug)
            if not nxt:
                break
            slug = nxt
        raise OpError(f"post not found: {key}")

    def original_of(self, web):
        rows = self.journal._q("SELECT original FROM photos WHERE web=?", (web,))
        return rows[0][0] if rows else None

    # ---------- writing ----------

    def _write(self, data):
        slug = data["slug"]
        body = {k: v for k, v in data.items() if k != "slug"}
        body["slug"] = slug
        visible = [p for p in body.get("photos", []) if not p.get("deleted")]
        if visible:
            body["thumbnail"] = visible[0]["web"]
        # key order like the other editors write it
        order = ["title", "date", "slug", "caption", "tags", "photos", "thumbnail", "deleted"]
        ordered = {k: body[k] for k in order if k in body}
        ordered.update({k: v for k, v in body.items() if k not in ordered})
        jp = self._meta_path(slug)
        _atomic_write(jp, json.dumps(ordered, indent=2, ensure_ascii=False) + "\n")
        md = self.pipeline.generate_markdown_from_json(jp)
        mp = self.posts_dir / f"{slug}.md"
        if md and (not mp.exists() or mp.read_text(encoding="utf-8") != md):
            _atomic_write(mp, md)
        self._known[slug] = jp.stat().st_mtime_ns
        ordered["slug"] = slug
        return ordered

    def _unique_slug(self, base):
        slug, n = base, 2
        while self._meta_path(slug).exists() or (self.posts_dir / f"{slug}.md").exists():
            slug = f"{base}_{n}"
            n += 1
        return slug

    def _check_date(self, date):
        if not isinstance(date, str) or not DATE_RE.match(date):
            raise OpError(f"date must look like 2026-12-29, got {date!r}")
        return date

    @staticmethod
    def _clean_tags(tags):
        if isinstance(tags, str):
            tags = tags.split(",")
        tags = [str(t).strip() for t in (tags or []) if str(t).strip()]
        return tags or ["photoblog"]

    def _process_uploads(self, data, items):
        """Make web copies for uploaded originals and append them to the post."""
        name = re.sub(r"^\d{8}_", "", data["slug"])
        used = [int(m.group(1)) for p in data["photos"] if (m := WEB_NN_RE.search(p["web"]))]
        nn = max(used, default=0)
        title = data.get("title") or data.get("date")
        for item in items:
            up = self.journal.get_upload(item.get("upload", ""))
            if not up or not Path(up["path"]).exists():
                raise OpError(f"photo not uploaded yet: {item.get('upload')}")
            while True:
                nn += 1
                web = f"files/photoblog/{data['date']}_{name}_{nn:02d}.jpg"
                if not (self.repo / web).exists():
                    break
            src = Path(up["path"])
            try:
                self.pipeline.resize_image(src, self.repo / web)
            except Exception as e:  # unreadable image
                raise OpError(f"could not read {up['filename']}: {e}")
            exif = self.pipeline.read_exif(src)
            photo = {
                "web": web,
                "original": up["filename"],
                "alt": title,
                "caption": str(item.get("caption", "")),
                "status": "jpeg",
            }
            if exif:
                photo["exif"] = exif
            data["photos"].append(photo)
            self.journal.set_photo_original(web, src)
        self._number_alts(data)

    @staticmethod
    def _number_alts(data):
        """Alt text the way the online editor writes it: title, or 'title - n'.

        Only alt text that still looks automatic (empty, the title, or
        'title - n' for the current or previous title) is rewritten.
        """
        title = data.get("title") or data.get("date")
        old = data.pop("_old_title", None)
        names = {t for t in (title, old, data.get("date")) if t}
        auto = re.compile(r"^(?:%s)(?: - \d+)?$" % "|".join(re.escape(t) for t in names))
        visible = [p for p in data["photos"] if not p.get("deleted")]
        for i, p in enumerate(visible, 1):
            if not p.get("alt") or auto.match(p["alt"]):
                p["alt"] = f"{title} - {i}" if len(visible) > 1 else title

    def save_upload(self, upload_id, filename, stream, length):
        """Store a full-size original from the phone. Safe to repeat."""
        if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", upload_id or ""):
            raise OpError("bad upload id")
        existing = self.journal.get_upload(upload_id)
        if existing and Path(existing["path"]).exists() and existing["size"] == length:
            # already have it: drain the body and say so
            remaining = length
            while remaining > 0:
                chunk = stream.read(min(remaining, 1 << 20))
                if not chunk:
                    break
                remaining -= len(chunk)
            return existing
        safe = re.sub(r"[^A-Za-z0-9._-]", "_", filename or "photo.jpg")[-80:] or "photo.jpg"
        folder = self.originals / time.strftime("%Y-%m")
        folder.mkdir(parents=True, exist_ok=True)
        dst = folder / f"{upload_id}_{safe}"
        tmp = dst.with_name(dst.name + ".part")
        got = 0
        with open(tmp, "wb") as f:
            while got < length:
                chunk = stream.read(min(length - got, 1 << 20))
                if not chunk:
                    break
                f.write(chunk)
                got += len(chunk)
        if got != length:
            tmp.unlink(missing_ok=True)
            raise OpError("upload was cut off")
        os.replace(tmp, dst)
        self.journal.add_upload(upload_id, dst, filename or safe, length)
        return self.journal.get_upload(upload_id)

    # ---------- operations ----------

    def apply(self, op):
        """Apply one change from the phone. Returns {'slug', 'post'}.

        Each op carries the phone's own id; applying the same id twice returns
        the first result without changing anything again.
        """
        op_id = op.get("id")
        if not op_id or not isinstance(op_id, str):
            raise OpError("op needs an id")
        with self.lock:
            done = self.journal.op_result(op_id)
            if done is not None:
                done = dict(done)
                try:
                    done["post"] = self._read(self.resolve(done["slug"]))
                except OpError:
                    pass
                done["repeat"] = True
                return done
            kind = op.get("type")
            handler = getattr(self, f"_op_{kind}", None)
            if not handler:
                raise OpError(f"unknown change type: {kind}")
            data, description = handler(op)
            data = self._write(data)
            result = {"slug": data["slug"], "description": description}
            self.journal.record_op(op_id, kind, op, result)
            self.on_change(description)
            return {**result, "post": data}

    def _op_create_post(self, op):
        date = self._check_date(op.get("date") or time.strftime("%Y-%m-%d"))
        title = (op.get("title") or "").strip() or date
        photos = op.get("photos") or []
        if not photos:
            raise OpError("a post needs at least one photo")
        ref = op.get("ref")
        if ref:
            known = self.journal.get_ref(ref)
            if known:
                raise OpError(f"post reference already used: {ref}")
        slug = self._unique_slug(f"{date.replace('-', '')}_{slug_name(title)}")
        data = {
            "title": title,
            "date": date,
            "slug": slug,
            "caption": str(op.get("caption", "")),
            "tags": self._clean_tags(op.get("tags")),
            "photos": [],
        }
        self._process_uploads(data, photos)
        if ref:
            self.journal.set_ref(ref, slug)
        return data, f"Add post: {title}"

    def _op_update_post(self, op):
        slug = self.resolve(op.get("post"))
        data = self._read(slug)
        changed = []
        if "title" in op:
            new_title = (op["title"] or "").strip() or data.get("date")
            if new_title != data.get("title"):
                data["_old_title"] = data.get("title")
                data["title"] = new_title
                self._number_alts(data)
                changed.append("title")
        if "caption" in op and op["caption"] != data.get("caption"):
            data["caption"] = str(op["caption"])
            changed.append("caption")
        if "tags" in op:
            tags = self._clean_tags(op["tags"])
            if tags != data.get("tags"):
                data["tags"] = tags
                changed.append("tags")
        if "date" in op:
            date = self._check_date(op["date"])
            if date != data.get("date"):
                data["date"] = date
                name = re.sub(r"^\d{8}_", "", slug)
                new_slug = self._unique_slug(f"{date.replace('-', '')}_{name}")
                # move the post's files to the new name; images keep theirs
                (self._meta_path(slug)).rename(self._meta_path(new_slug))
                old_md = self.posts_dir / f"{slug}.md"
                if old_md.exists():
                    old_md.unlink()
                self._known.pop(slug, None)
                self.journal.set_alias(slug, new_slug)
                data["slug"] = new_slug
                changed.append("date")
        what = ", ".join(changed) or "nothing"
        return data, f"Edit {what}: {data.get('title')}"

    def _find_photo(self, data, web):
        for p in data.get("photos", []):
            if p.get("web") == web:
                return p
        raise OpError(f"photo not in post: {web}")

    def _op_update_photo(self, op):
        data = self._read(self.resolve(op.get("post")))
        photo = self._find_photo(data, op.get("photo"))
        if "caption" in op:
            photo["caption"] = str(op["caption"])
        if "alt" in op:
            photo["alt"] = str(op["alt"])
        return data, f"Edit photo caption: {data.get('title')}"

    def _op_reorder_photos(self, op):
        data = self._read(self.resolve(op.get("post")))
        order = op.get("order") or []
        by_web = {p["web"]: p for p in data["photos"]}
        if sorted(order) != sorted(w for w, p in by_web.items() if not p.get("deleted")):
            raise OpError("new order must list every photo in the post once")
        hidden = [p for p in data["photos"] if p.get("deleted")]
        data["photos"] = [by_web[w] for w in order] + hidden
        self._number_alts(data)
        return data, f"Reorder photos: {data.get('title')}"

    def _op_add_photos(self, op):
        data = self._read(self.resolve(op.get("post")))
        items = op.get("photos") or []
        if not items:
            raise OpError("no photos to add")
        self._process_uploads(data, items)
        return data, f"Add {len(items)} photo(s): {data.get('title')}"

    def _op_delete_photo(self, op):
        data = self._read(self.resolve(op.get("post")))
        self._find_photo(data, op.get("photo"))["deleted"] = True
        if all(p.get("deleted") for p in data["photos"]):
            data["deleted"] = True
        self._number_alts(data)
        return data, f"Remove a photo: {data.get('title')}"

    def _op_restore_photo(self, op):
        data = self._read(self.resolve(op.get("post")))
        self._find_photo(data, op.get("photo")).pop("deleted", None)
        data.pop("deleted", None)
        self._number_alts(data)
        return data, f"Restore a photo: {data.get('title')}"

    def _op_delete_post(self, op):
        data = self._read(self.resolve(op.get("post")))
        data["deleted"] = True
        return data, f"Delete post: {data.get('title')}"

    def _op_restore_post(self, op):
        data = self._read(self.resolve(op.get("post")))
        data.pop("deleted", None)
        if all(p.get("deleted") for p in data["photos"]):
            for p in data["photos"]:
                p.pop("deleted", None)
        return data, f"Restore post: {data.get('title')}"

    # ---------- edits made on the server by hand ----------

    def scan_external(self, initial=False):
        """Pick up metadata JSON edited by hand in the clone.

        Regenerates the markdown and reports the change, so it's published
        like any other. Returns the slugs that changed.
        """
        changed = []
        with self.lock:
            current = {}
            for p in self.meta_dir.glob("*.json"):
                try:
                    current[p.stem] = p.stat().st_mtime_ns
                except FileNotFoundError:
                    pass
            if initial:
                self._known = current
                return []
            for slug, m in current.items():
                if self._known.get(slug) != m:
                    changed.append(slug)
                    jp = self._meta_path(slug)
                    try:
                        md = self.pipeline.generate_markdown_from_json(jp)
                    except Exception:
                        md = None  # half-written or invalid JSON: try again next scan
                        continue
                    mp = self.posts_dir / f"{slug}.md"
                    if md and (not mp.exists() or mp.read_text(encoding="utf-8") != md):
                        _atomic_write(mp, md)
                    self._known[slug] = m
            removed = [s for s in self._known if s not in current]
            for slug in removed:
                del self._known[slug]
                changed.append(slug)
        if changed:
            self.on_change("Edited on the server: " + ", ".join(sorted(changed)[:5]))
        return changed

    def forget_known(self):
        """After a git pull, take the files as they are now without reporting them."""
        with self.lock:
            self.scan_external(initial=True)
            self._cache.clear()
