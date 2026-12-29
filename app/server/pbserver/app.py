"""HTTP server: the phone app's API, its static files, photos and the private preview.

Run with:  python -m pbserver   (from app/server, settings from environment)
"""

import hashlib
import hmac
import json
import mimetypes
import os
import re
import sys
import threading
import time
import traceback
from http.cookies import SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from PIL import Image, ImageOps

from .config import Config
from .journal import Journal
from .preview import Preview
from .publisher import PUBLISH_PATHS, Publisher
from .store import OpError, Store

MEDIA_WIDTHS = (240, 480, 960)
MAX_UPLOAD = 200 * 1024 * 1024
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")


def log(msg):
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


class App:
    def __init__(self, cfg):
        self.cfg = cfg
        cfg.data_dir.mkdir(parents=True, exist_ok=True)
        cfg.originals_dir.mkdir(parents=True, exist_ok=True)
        self.cache_dir = cfg.data_dir / "cache"
        self.journal = Journal(cfg.data_dir / "journal.sqlite")
        self.publisher = Publisher(cfg, None, self.journal, log=log)
        self.publisher.ensure_repo()
        self.preview = Preview(cfg.repo_dir, enabled=cfg.preview, log=log)
        self.store = Store(cfg.repo_dir, cfg.originals_dir, self.journal,
                           on_change=lambda d: self.publisher.notify(d))
        self.publisher.store = self.store
        self.publisher.preview = self.preview
        self.session_value = (hashlib.sha256(("pb:" + cfg.app_token).encode()).hexdigest()
                              if cfg.app_token else "")

    def start(self):
        # anything left uncommitted or unpushed by a previous run goes out first
        dirty = self.publisher.git("status", "--porcelain", "--", *PUBLISH_PATHS, check=False).stdout.strip()
        if dirty:
            self.publisher.notify("Changes saved before the server restarted")
        if self.publisher.unpushed():
            self.publisher.request_publish()
        self.preview.start()
        self.publisher.start()

    def status(self):
        s = self.publisher.status()
        s["preview"] = self.preview.status()
        return s


def make_handler(app):
    cfg = app.cfg

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        server_version = "photoblog-app"

        def log_message(self, fmt, *args):  # quieter: only errors and changes are logged
            pass

        # ---------- responses ----------

        def _send(self, code, body=b"", ctype="application/json", headers=None):
            if isinstance(body, (dict, list)):
                body = json.dumps(body, ensure_ascii=False).encode()
            elif isinstance(body, str):
                body = body.encode()
            self.send_response(code)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _json(self, code, obj, headers=None):
            h = {"Cache-Control": "no-store"}
            h.update(headers or {})
            self._send(code, obj, "application/json; charset=utf-8", h)

        def _file(self, path, cache="no-cache"):
            try:
                st = path.stat()
            except FileNotFoundError:
                return self._json(404, {"error": "not found"})
            etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            ctype = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype += "; charset=utf-8"
            self._send(200, path.read_bytes(), ctype, {"Cache-Control": cache, "ETag": etag})

        def _body_json(self):
            n = int(self.headers.get("Content-Length") or 0)
            if n > 5 * 1024 * 1024:
                raise OpError("request too large")
            raw = self.rfile.read(n) if n else b"{}"
            try:
                return json.loads(raw or b"{}")
            except ValueError:
                raise OpError("request is not JSON")

        # ---------- auth ----------

        def _authed(self):
            if not cfg.app_token:
                return True
            auth = self.headers.get("Authorization", "")
            if auth.startswith("Bearer ") and hmac.compare_digest(auth[7:], cfg.app_token):
                return True
            cookie = SimpleCookie(self.headers.get("Cookie", ""))
            got = cookie.get("pb_session")
            return bool(got and hmac.compare_digest(got.value, app.session_value))

        # ---------- routing ----------

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            self._route("GET")

        def do_POST(self):
            self._route("POST")

        def do_PUT(self):
            self._route("PUT")

        def _route(self, method):
            url = urlparse(self.path)
            path = unquote(url.path)
            query = parse_qs(url.query)
            try:
                if path.startswith("/api/"):
                    return self._api(method, path[5:], query)
                if not self._authed() and (path.startswith("/media/") or path.startswith("/photoblog")):
                    return self._json(401, {"error": "passcode needed"})
                if path.startswith("/media/"):
                    return self._media(path[7:], query)
                if path == "/photoblog":
                    return self._send(301, b"", "text/plain", {"Location": "/photoblog/"})
                if path.startswith("/photoblog/"):
                    return self._preview(path[len("/photoblog/"):])
                return self._static(path)
            except OpError as e:
                return self._json(422, {"error": str(e)})
            except BrokenPipeError:
                return
            except Exception as e:
                log(f"error on {method} {path}: {e}\n{traceback.format_exc()}")
                return self._json(500, {"error": f"server error: {e}"})

        def _static(self, path):
            if path in ("", "/"):
                path = "/index.html"
            target = (cfg.web_dir / path.lstrip("/")).resolve()
            if not target.is_relative_to(cfg.web_dir.resolve()) or not target.is_file():
                # single page app: unknown paths get the shell
                target = cfg.web_dir / "index.html"
            self._file(target, "no-cache")

        def _preview(self, rel):
            site = (cfg.repo_dir / "_site").resolve()
            target = (site / rel).resolve()
            if not target.is_relative_to(site):
                return self._json(404, {"error": "not found"})
            if target.is_dir():
                if not rel.endswith("/") and rel:
                    return self._send(301, b"", "text/plain", {"Location": f"/photoblog/{rel}/"})
                target = target / "index.html"
            if not target.exists():
                st = app.preview.status()
                msg = "The preview is still being built. Try again in a few seconds." \
                    if st["building"] or not st["built_at"] else "Not in the preview."
                return self._send(404, f"<p style='font:16px sans-serif;padding:2em'>{msg}</p>",
                                  "text/html; charset=utf-8")
            self._file(target, "no-cache")

        def _media(self, rel, query):
            # only the blog's images
            if not rel.startswith("files/"):
                return self._json(404, {"error": "not found"})
            repo = cfg.repo_dir.resolve()
            src = (repo / rel).resolve()
            if not src.is_relative_to(repo / "files") or not src.is_file():
                return self._json(404, {"error": "not found"})
            try:
                w = int((query.get("w") or ["0"])[0])
            except ValueError:
                w = 0
            w = next((x for x in MEDIA_WIDTHS if x >= w), 0) if w else 0
            if not w:
                return self._file(src, "private, max-age=86400")
            st = src.stat()
            out = app.cache_dir / f"w{w}" / rel
            out = out.with_name(f"{out.stem}.{st.st_mtime_ns:x}.jpg")
            if not out.exists():
                out.parent.mkdir(parents=True, exist_ok=True)
                with Image.open(src) as im:
                    im = ImageOps.exif_transpose(im)
                    im.thumbnail((w, w * 4))
                    tmp = out.with_name(out.name + f".{threading.get_ident()}.tmp")
                    im.convert("RGB").save(tmp, "JPEG", quality=80, optimize=True)
                    os.replace(tmp, out)
            self._file(out, "private, max-age=86400")

        # ---------- API ----------

        def _api(self, method, route, query):
            if route == "session" and method == "GET":
                return self._json(200, {"auth_required": bool(cfg.app_token), "ok": self._authed()})
            if route == "login" and method == "POST":
                body = self._body_json()
                if cfg.app_token and not hmac.compare_digest(str(body.get("passcode", "")), cfg.app_token):
                    time.sleep(1)
                    return self._json(403, {"error": "wrong passcode"})
                cookie = (f"pb_session={app.session_value}; Path=/; HttpOnly; SameSite=Strict; "
                          f"Max-Age={400 * 86400}")
                return self._json(200, {"ok": True}, {"Set-Cookie": cookie})
            if not self._authed():
                return self._json(401, {"error": "passcode needed"})

            if route == "posts" and method == "GET":
                posts = app.store.list_posts()
                return self._json(200, {"posts": posts})
            m = re.fullmatch(r"posts/(.+)", route)
            if m and method == "GET":
                return self._json(200, {"post": app.store.get_post(m.group(1))})
            m = re.fullmatch(r"uploads/([A-Za-z0-9_-]{8,64})", route)
            if m and method == "GET":
                up = app.journal.get_upload(m.group(1))
                if up and Path(up["path"]).exists():
                    return self._json(200, {"exists": True, "size": up["size"]})
                return self._json(200, {"exists": False})
            if m and method == "PUT":
                n = int(self.headers.get("Content-Length") or -1)
                if n <= 0 or n > MAX_UPLOAD:
                    raise OpError("upload needs a size up to 200 MB")
                name = unquote(self.headers.get("X-Filename") or "photo.jpg")
                up = app.store.save_upload(m.group(1), name, self.rfile, n)
                return self._json(200, {"size": up["size"]})
            if route == "ops" and method == "POST":
                body = self._body_json()
                op = body.get("op") or body
                result = app.store.apply(op)
                return self._json(200, result)
            if route == "status" and method == "GET":
                return self._json(200, app.status())
            if route == "publish" and method == "POST":
                app.publisher.request_publish()
                return self._json(200, app.status())
            return self._json(404, {"error": "no such API"})

    return Handler


class Server(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        # phones drop connections all the time (screen off, network change); not worth a traceback
        exc = sys.exc_info()[1]
        if isinstance(exc, (ConnectionError, TimeoutError)):
            return
        super().handle_error(request, client_address)


def main():
    cfg = Config.from_env()
    app = App(cfg)
    app.start()
    server = Server((cfg.host, cfg.port), make_handler(app))
    log(f"Photoblog app on http://{cfg.host}:{cfg.port}  (repo {cfg.repo_dir}, branch {cfg.branch}, "
        f"push {'on' if cfg.push else 'off'}, publish after {cfg.idle_seconds:g}s idle)")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
