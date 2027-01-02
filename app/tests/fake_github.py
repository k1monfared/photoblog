"""A stand-in for the parts of the GitHub API the phone app uses, backed by a real bare git repo.

    python fake_github.py BARE_REPO PORT [OWNER/REPO]

Every write becomes real git objects (hash-object, a temporary index, write-tree,
commit-tree, update-ref), so a test can check the result with plain git. Also
serves raw files at /raw/OWNER/REPO/REF/PATH like raw.githubusercontent.com.
"""

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlparse

REPO = sys.argv[1]
PORT = int(sys.argv[2])
FULL = sys.argv[3] if len(sys.argv) > 3 else "k1monfared/photoblog"
LOCK = threading.Lock()


def git(*args, inp=None, env=None):
    e = dict(os.environ, GIT_AUTHOR_NAME="Phone", GIT_AUTHOR_EMAIL="phone@x",
             GIT_COMMITTER_NAME="Phone", GIT_COMMITTER_EMAIL="phone@x", **(env or {}))
    r = subprocess.run(["git", "--git-dir", REPO, *args], input=inp, capture_output=True, env=e)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.decode())
    return r.stdout


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def send(self, code, obj, raw=None, ctype="application/json"):
        body = raw if raw is not None else json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, Accept")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.send(204, None, raw=b"")

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        return json.loads(self.rfile.read(n) or b"{}")

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_PATCH(self):
        self.route("PATCH")

    def route(self, method):
        u = urlparse(self.path)
        path = unquote(u.path)
        try:
            m = re.fullmatch(r"/raw/" + re.escape(FULL) + r"/([^/]+)/(.+)", path)
            if m and method == "GET":
                data = git("show", f"{m.group(1)}:{m.group(2)}")
                return self.send(200, None, raw=data, ctype="image/jpeg")
            if self.headers.get("Authorization") != "Bearer test-token":
                return self.send(401, {"message": "Bad credentials"})
            base = f"/repos/{FULL}"
            if path == base:
                return self.send(200, {"full_name": FULL, "permissions": {"push": True}, "default_branch": "main"})
            m = re.fullmatch(base + r"/git/ref/heads/(.+)", path)
            if m and method == "GET":
                sha = git("rev-parse", f"refs/heads/{m.group(1)}").decode().strip()
                return self.send(200, {"object": {"sha": sha, "type": "commit"}})
            m = re.fullmatch(base + r"/git/commits/([0-9a-f]{40})", path)
            if m and method == "GET":
                tree = git("rev-parse", f"{m.group(1)}^{{tree}}").decode().strip()
                return self.send(200, {"sha": m.group(1), "tree": {"sha": tree}})
            m = re.fullmatch(base + r"/git/trees/([0-9a-f]{40})", path)
            if m and method == "GET":
                out = git("ls-tree", "-r", "-z", m.group(1)).decode()
                entries = []
                for line in filter(None, out.split("\0")):
                    meta, p = line.split("\t", 1)
                    mode, typ, sha = meta.split()
                    entries.append({"path": p, "mode": mode, "type": typ, "sha": sha})
                return self.send(200, {"sha": m.group(1), "tree": entries, "truncated": False})
            m = re.fullmatch(base + r"/git/blobs/([0-9a-f]{40})", path)
            if m and method == "GET":
                data = git("cat-file", "blob", m.group(1))
                return self.send(200, {"sha": m.group(1), "content": base64.b64encode(data).decode(), "encoding": "base64"})
            if path == base + "/git/blobs" and method == "POST":
                b = self.body()
                data = base64.b64decode(b["content"]) if b.get("encoding") == "base64" else b["content"].encode()
                sha = git("hash-object", "-w", "--stdin", inp=data).decode().strip()
                return self.send(201, {"sha": sha})
            if path == base + "/git/trees" and method == "POST":
                b = self.body()
                with tempfile.TemporaryDirectory() as d:
                    env = {"GIT_INDEX_FILE": os.path.join(d, "index")}
                    git("read-tree", b["base_tree"], env=env)
                    for e in b["tree"]:
                        if e.get("sha") is None:
                            git("update-index", "--index-info", inp=f"0 {'0' * 40}\t{e['path']}\n".encode(), env=env)
                        else:
                            git("update-index", "--add", "--cacheinfo", f"{e['mode']},{e['sha']},{e['path']}", env=env)
                    sha = git("write-tree", env=env).decode().strip()
                return self.send(201, {"sha": sha})
            if path == base + "/git/commits" and method == "POST":
                b = self.body()
                args = ["commit-tree", b["tree"]]
                for p in b.get("parents", []):
                    args += ["-p", p]
                sha = git(*args, inp=b["message"].encode()).decode().strip()
                return self.send(201, {"sha": sha})
            m = re.fullmatch(base + r"/git/refs/heads/(.+)", path)
            if m and method == "PATCH":
                b = self.body()
                with LOCK:
                    ref = f"refs/heads/{m.group(1)}"
                    cur = git("rev-parse", ref).decode().strip()
                    is_ff = subprocess.run(["git", "--git-dir", REPO, "merge-base", "--is-ancestor", cur, b["sha"]]).returncode == 0
                    if not is_ff and not b.get("force"):
                        return self.send(422, {"message": "Update is not a fast forward"})
                    git("update-ref", ref, b["sha"], cur)
                return self.send(200, {"object": {"sha": b["sha"]}})
            if path == base + "/commits" and method == "GET":
                q = dict(x.split("=", 1) for x in u.query.split("&") if "=" in x)
                out = git("log", "-20", "--format=%H%x00%B%x01", f"refs/heads/{unquote(q.get('sha', 'main'))}").decode()
                items = []
                for chunk in filter(None, out.split("\x01")):
                    sha, msg = chunk.strip("\n").split("\0", 1)
                    items.append({"sha": sha, "commit": {"message": msg}})
                return self.send(200, items)
            return self.send(404, {"message": f"Not Found: {method} {path}"})
        except Exception as e:
            print(f"500 on {method} {path}: {e}", file=sys.stderr, flush=True)
            return self.send(500, {"message": str(e)})


ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
