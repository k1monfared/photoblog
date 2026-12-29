"""SQLite journal: what the server must remember that isn't part of the blog.

The posts themselves live as the blog's own files (metadata JSON, markdown,
web images) in the git clone, so the blog never depends on this database.
The journal only keeps:
  - ops: every change the phone sent, by its id, so a retried send is never
    applied twice (the phone's offline queue retries until it hears back)
  - refs: the phone names a post it created offline by its own id until the
    server has given the post a slug
  - aliases: old slug -> new slug when a date change renames a post
  - uploads / photos: where each full-size original is kept on the NAS
  - state: publish bookkeeping
"""

import json
import sqlite3
import threading
import time


class Journal:
    def __init__(self, path):
        self.path = str(path)
        self._lock = threading.Lock()
        self._db = sqlite3.connect(self.path, check_same_thread=False, isolation_level=None)
        self._db.execute("PRAGMA journal_mode=WAL")
        self._db.executescript(
            """
            CREATE TABLE IF NOT EXISTS ops (
                id TEXT PRIMARY KEY, received REAL, type TEXT, payload TEXT,
                result TEXT, published INTEGER DEFAULT 0);
            CREATE TABLE IF NOT EXISTS refs (ref TEXT PRIMARY KEY, slug TEXT);
            CREATE TABLE IF NOT EXISTS aliases (old TEXT PRIMARY KEY, new TEXT);
            CREATE TABLE IF NOT EXISTS uploads (
                id TEXT PRIMARY KEY, path TEXT, filename TEXT, size INTEGER, received REAL);
            CREATE TABLE IF NOT EXISTS photos (web TEXT PRIMARY KEY, original TEXT);
            CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT);
            """
        )

    def _q(self, sql, args=()):
        with self._lock:
            return self._db.execute(sql, args).fetchall()

    # ops
    def op_result(self, op_id):
        rows = self._q("SELECT result FROM ops WHERE id=?", (op_id,))
        return json.loads(rows[0][0]) if rows else None

    def record_op(self, op_id, op_type, payload, result):
        self._q(
            "INSERT OR REPLACE INTO ops(id, received, type, payload, result, published) VALUES(?,?,?,?,?,0)",
            (op_id, time.time(), op_type, json.dumps(payload, ensure_ascii=False),
             json.dumps(result, ensure_ascii=False)),
        )

    def unpublished_ops(self):
        rows = self._q("SELECT id, type, payload FROM ops WHERE published=0 ORDER BY received")
        return [(r[0], r[1], json.loads(r[2])) for r in rows]

    def mark_published(self, ids):
        for i in ids:
            self._q("UPDATE ops SET published=1 WHERE id=?", (i,))

    # refs and aliases
    def set_ref(self, ref, slug):
        self._q("INSERT OR REPLACE INTO refs(ref, slug) VALUES(?,?)", (ref, slug))

    def get_ref(self, ref):
        rows = self._q("SELECT slug FROM refs WHERE ref=?", (ref,))
        return rows[0][0] if rows else None

    def set_alias(self, old, new):
        self._q("INSERT OR REPLACE INTO aliases(old, new) VALUES(?,?)", (old, new))
        # keep chains short: anything that pointed at `old` now points at `new`
        self._q("UPDATE aliases SET new=? WHERE new=?", (new, old))
        self._q("UPDATE refs SET slug=? WHERE slug=?", (new, old))

    def get_alias(self, old):
        rows = self._q("SELECT new FROM aliases WHERE old=?", (old,))
        return rows[0][0] if rows else None

    # uploads and originals
    def add_upload(self, upload_id, path, filename, size):
        self._q("INSERT OR REPLACE INTO uploads(id, path, filename, size, received) VALUES(?,?,?,?,?)",
                (upload_id, str(path), filename, size, time.time()))

    def get_upload(self, upload_id):
        rows = self._q("SELECT path, filename, size FROM uploads WHERE id=?", (upload_id,))
        return {"path": rows[0][0], "filename": rows[0][1], "size": rows[0][2]} if rows else None

    def set_photo_original(self, web, original):
        self._q("INSERT OR REPLACE INTO photos(web, original) VALUES(?,?)", (web, str(original)))

    def rename_photo(self, old_web, new_web):
        self._q("UPDATE photos SET web=? WHERE web=?", (new_web, old_web))

    # state
    def get_state(self, key, default=None):
        rows = self._q("SELECT value FROM state WHERE key=?", (key,))
        return json.loads(rows[0][0]) if rows else default

    def set_state(self, key, value):
        self._q("INSERT OR REPLACE INTO state(key, value) VALUES(?,?)", (key, json.dumps(value)))
