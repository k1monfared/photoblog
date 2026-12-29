"""Publishing: after a quiet minute, one commit of the changed blog files, pushed to GitHub.

GitHub is only a copy. The phone never waits for it: changes are already in
the files on the server, and this just ships them, a minute after the last
edit (or at once with "Publish now"). Commits made elsewhere, for example
with the online editor, are pulled in when the server is idle.
"""

import base64
import os
import subprocess
import threading
import time

PUBLISH_PATHS = ["metadata", "posts", "files/photoblog"]


class GitError(Exception):
    pass


class Publisher:
    def __init__(self, cfg, store, journal, preview=None, log=print):
        self.cfg = cfg
        self.store = store
        self.journal = journal
        self.preview = preview
        self.log = log
        self._lock = threading.Lock()       # guards the fields below
        self._wake = threading.Event()
        self.last_change = None
        self.pending = []                   # descriptions since the last commit
        self.publish_requested = False
        self.publishing = False
        self.error = None
        self.last_pull_check = 0.0
        self._stop = False

    # ---------- git plumbing ----------

    def _env(self):
        env = dict(os.environ)
        env.update(
            GIT_AUTHOR_NAME=self.cfg.author_name,
            GIT_AUTHOR_EMAIL=self.cfg.author_email,
            GIT_COMMITTER_NAME=self.cfg.author_name,
            GIT_COMMITTER_EMAIL=self.cfg.author_email,
            GIT_TERMINAL_PROMPT="0",
        )
        if self.cfg.github_token:
            # passed in the environment, so it never shows in a process list or log
            basic = base64.b64encode(f"x-access-token:{self.cfg.github_token}".encode()).decode()
            env["GIT_CONFIG_COUNT"] = "1"
            env["GIT_CONFIG_KEY_0"] = "http.https://github.com/.extraheader"
            env["GIT_CONFIG_VALUE_0"] = f"AUTHORIZATION: basic {basic}"
        return env

    def git(self, *args, check=True, cwd=None, timeout=600):
        cmd = ["git", "-c", "core.hooksPath=/dev/null", "-c", "core.quotepath=false", *args]
        r = subprocess.run(cmd, cwd=cwd or self.cfg.repo_dir, env=self._env(),
                           capture_output=True, text=True, timeout=timeout)
        if check and r.returncode != 0:
            raise GitError(f"git {args[0]} failed: {(r.stderr or r.stdout).strip()[-400:]}")
        return r

    def ensure_repo(self):
        repo = self.cfg.repo_dir
        if (repo / ".git").exists():
            return
        if not self.cfg.remote_url:
            raise SystemExit(f"No clone at {repo} and PHOTOBLOG_REMOTE is not set")
        repo.parent.mkdir(parents=True, exist_ok=True)
        args = ["clone", "--no-single-branch"]
        if self.cfg.clone_depth:
            args += ["--depth", str(self.cfg.clone_depth)]
        self.log(f"Cloning {self.cfg.remote_url} into {repo} (first start only)")
        self.git(*args, self.cfg.remote_url, str(repo), cwd=repo.parent, timeout=3600)
        branch = self.cfg.branch
        current = self.git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
        if current != branch:
            if self.git("rev-parse", "--verify", "-q", f"origin/{branch}", check=False).returncode == 0:
                self.git("checkout", "-q", "-B", branch, f"origin/{branch}")
            else:
                # a new branch, e.g. for trying the app out: starts from the default branch
                self.log(f"Branch {branch} is new; it starts from {current} and is created on the first push")
                self.git("checkout", "-q", "-b", branch)

    def has_remote(self):
        return self.git("remote", check=False).stdout.strip() != ""

    def unpushed(self):
        if not (self.cfg.push and self.has_remote()):
            return 0
        r = self.git("rev-list", "--count", f"origin/{self.cfg.branch}..HEAD", check=False)
        if r.returncode != 0:  # branch not on the remote yet
            r = self.git("rev-list", "--count", "HEAD", "--not", "--remotes=origin", check=False)
        return int(r.stdout.strip() or 0) if r.returncode == 0 else 0

    # ---------- change tracking ----------

    def notify(self, description):
        with self._lock:
            self.last_change = time.time()
            self.pending.append(description)
        if self.preview:
            self.preview.trigger()
        self._wake.set()

    def request_publish(self):
        with self._lock:
            self.publish_requested = True
        self._wake.set()

    def status(self):
        with self._lock:
            publish_at = None
            if self.pending and self.last_change:
                publish_at = self.last_change + self.cfg.idle_seconds
            return {
                "pending": self._collapse(self.pending),
                "publish_at": publish_at,
                "publishing": self.publishing,
                "error": self.error,
                "last": self.journal.get_state("last_publish"),
                "push": self.cfg.push,
                "branch": self.cfg.branch,
                "site_url": self.cfg.site_url,
                "server_time": time.time(),
            }

    # ---------- the loop ----------

    def start(self):
        threading.Thread(target=self._run, name="publisher", daemon=True).start()

    def stop(self):
        self._stop = True
        self._wake.set()

    def _due(self):
        with self._lock:
            if self.publish_requested:
                return True
            if self.pending and self.last_change and time.time() - self.last_change >= self.cfg.idle_seconds:
                return True
            return False

    def _run(self):
        while not self._stop:
            self._wake.wait(1.0)
            self._wake.clear()
            try:
                self.store.scan_external()
                if self._due():
                    self.publish()
                elif (not self.pending and self.cfg.pull_seconds > 0
                      and time.time() - self.last_pull_check >= self.cfg.pull_seconds):
                    self.last_pull_check = time.time()
                    self.pull()
            except Exception as e:  # keep the loop alive whatever happens
                with self._lock:
                    self.error = str(e)
                self.log(f"publisher: {e}")
                time.sleep(5)

    def publish(self):
        """Commit what changed and push it. Safe to call any time."""
        with self._lock:
            self.publish_requested = False
            self.publishing = True
        descriptions = []
        try:
            committed = None
            with self.store.lock:
                with self._lock:
                    descriptions = list(self.pending)
                self.git("add", "-A", "--", *PUBLISH_PATHS)
                staged = self.git("diff", "--cached", "--quiet", check=False).returncode != 0
                if staged:
                    msg = self._message(descriptions)
                    self.git("commit", "-q", "-m", msg)
                    committed = self.git("rev-parse", "HEAD").stdout.strip()
                ops = self.journal.unpublished_ops()
                self.journal.mark_published([o[0] for o in ops])
                with self._lock:
                    # anything that arrived while we were committing stays pending
                    self.pending = self.pending[len(descriptions):]
            pushed = self._push() if self.cfg.push and self.has_remote() else False
            last = self.journal.get_state("last_publish") or {}
            if committed or pushed:
                last = {
                    "at": time.time(),
                    "commit": committed or last.get("commit"),
                    "message": self._message(descriptions) if committed else last.get("message"),
                    "pushed": bool(pushed) or not self.cfg.push,
                }
                self.journal.set_state("last_publish", last)
            with self._lock:
                self.error = None
            return last
        except Exception as e:
            with self._lock:
                self.error = str(e)
            raise
        finally:
            with self._lock:
                self.publishing = False

    @staticmethod
    def _collapse(descriptions):
        """Back-to-back edits of the same thing read as one line: 'Edit caption: X (5 times)'."""
        out = []
        for d in descriptions:
            if out and out[-1][0] == d:
                out[-1][1] += 1
            else:
                out.append([d, 1])
        return [d if n == 1 else f"{d} ({n} times)" for d, n in out]

    @classmethod
    def _message(cls, descriptions):
        lines = cls._collapse(descriptions)
        if not lines:
            return "Photoblog app: update"
        if len(lines) == 1:
            return lines[0]
        body = "\n".join(f"- {d}" for d in lines[:50])
        return f"Photoblog app: {len(descriptions)} changes\n\n{body}"

    def _push(self):
        branch = self.cfg.branch
        if self.unpushed() == 0:
            # nothing new locally; still make sure the remote branch exists
            r = self.git("ls-remote", "--heads", "origin", branch, check=False)
            if r.returncode == 0 and r.stdout.strip():
                return False
        for attempt in range(3):
            r = self.git("push", "origin", f"HEAD:refs/heads/{branch}", check=False, timeout=900)
            if r.returncode == 0:
                self.git("fetch", "-q", "origin", branch, check=False)
                return True
            err = (r.stderr or "").lower()
            if "rejected" in err or "fetch first" in err or "non-fast-forward" in err:
                self._rebase_onto_remote()
                continue
            raise GitError(f"push failed: {r.stderr.strip()[-300:]}")
        raise GitError("push kept being rejected")

    def _rebase_onto_remote(self):
        """Someone pushed to GitHub meanwhile (the online editor, a laptop): put our commits on top."""
        branch = self.cfg.branch
        with self.store.lock:
            self.git("fetch", "-q", "origin", branch)
            r = self.git("rebase", f"origin/{branch}", check=False)
            if r.returncode != 0:
                self.git("rebase", "--abort", check=False)
                raise GitError(
                    "GitHub has changes to the same posts that clash with the app's. "
                    "Nothing was lost: the app's changes are committed on the server, "
                    "waiting to be pushed. Resolve it in the clone on the server.")
            self.store.forget_known()
            self.store.reload_pipeline()
        if self.preview:
            self.preview.trigger()

    def pull(self):
        """Bring in commits made elsewhere, when the server has nothing of its own pending."""
        if not (self.has_remote()):
            return False
        branch = self.cfg.branch
        r = self.git("fetch", "-q", "origin", branch, check=False, timeout=900)
        if r.returncode != 0:
            return False
        with self.store.lock:
            if self.pending:
                return False
            head = self.git("rev-parse", "HEAD").stdout.strip()
            remote = self.git("rev-parse", f"origin/{branch}", check=False).stdout.strip()
            if not remote or head == remote:
                return False
            is_ff = self.git("merge-base", "--is-ancestor", head, remote, check=False).returncode == 0
            if not is_ff:
                return False  # we have unpushed commits; publish() rebases them
            self.git("merge", "-q", "--ff-only", remote)
            self.store.forget_known()
            self.store.reload_pipeline()
        self.log(f"Pulled new commits from origin/{branch}")
        if self.preview:
            self.preview.trigger()
        return True
