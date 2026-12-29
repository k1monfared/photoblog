"""Private preview: the real site, built by the blog's own build.py on the server.

Rebuilt a moment after each change (incremental builds take well under a
second), and served at /photoblog/ on the server, the same path as GitHub
Pages, so it's the page readers will see once it's published.
"""

import subprocess
import sys
import threading
import time


class Preview:
    DEBOUNCE = 1.0

    def __init__(self, repo_dir, enabled=True, log=print):
        self.repo = repo_dir
        self.enabled = enabled
        self.log = log
        self.site = repo_dir / "_site"
        self._event = threading.Event()
        self._lock = threading.Lock()
        self.building = False
        self.built_at = None
        self.duration = None
        self.error = None
        self.requested_at = None

    def start(self):
        if not self.enabled:
            return
        threading.Thread(target=self._run, name="preview", daemon=True).start()
        self.trigger()

    def trigger(self):
        with self._lock:
            self.requested_at = time.time()
        self._event.set()

    def status(self):
        with self._lock:
            stale = bool(self.requested_at and (not self.built_at or self.requested_at > self.built_at))
            return {"enabled": self.enabled, "building": self.building, "built_at": self.built_at,
                    "duration": self.duration, "error": self.error, "stale": stale}

    def _run(self):
        while True:
            self._event.wait()
            time.sleep(self.DEBOUNCE)
            self._event.clear()
            with self._lock:
                self.building = True
                started = time.time()
            try:
                r = subprocess.run([sys.executable, "scripts/build.py"], cwd=self.repo,
                                   capture_output=True, text=True, timeout=900)
                err = None if r.returncode == 0 else (r.stderr or r.stdout)[-500:]
            except Exception as e:
                err = str(e)
            with self._lock:
                self.building = False
                self.duration = round(time.time() - started, 2)
                self.error = err
                if not err:
                    self.built_at = started
            if err:
                self.log(f"preview build failed: {err}")
