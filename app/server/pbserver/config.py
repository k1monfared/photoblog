"""Settings, all read from environment variables (see app/README.md)."""

import os
from dataclasses import dataclass
from pathlib import Path


def _bool(name, default):
    v = os.environ.get(name)
    if v is None or v == "":
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


@dataclass
class Config:
    repo_dir: Path          # git clone of the photoblog repo; its files are the post store
    data_dir: Path          # app state: journal database, caches
    originals_dir: Path     # full-size originals as uploaded from the phone (never pushed)
    remote_url: str         # clone from here if repo_dir is missing; push here
    branch: str             # branch the server commits to and pushes
    push: bool              # False = commit locally only (handy for testing)
    github_token: str       # token used for https pushes to github.com
    idle_seconds: float     # publish this long after the last change
    pull_seconds: float     # how often to look for commits made elsewhere
    clone_depth: int        # 0 = full clone
    app_token: str          # optional passcode for the app
    host: str
    port: int
    author_name: str
    author_email: str
    web_dir: Path           # the PWA's static files
    preview: bool           # build and serve a private preview of the site
    site_url: str           # the public blog, linked from the app

    @classmethod
    def from_env(cls):
        here = Path(__file__).resolve().parent
        data_dir = Path(os.environ.get("PHOTOBLOG_DATA", "/data"))
        return cls(
            repo_dir=Path(os.environ.get("PHOTOBLOG_REPO", str(data_dir / "repo"))),
            data_dir=data_dir,
            originals_dir=Path(os.environ.get("PHOTOBLOG_ORIGINALS", str(data_dir / "originals"))),
            remote_url=os.environ.get("PHOTOBLOG_REMOTE", ""),
            branch=os.environ.get("PHOTOBLOG_BRANCH", "main"),
            push=_bool("PHOTOBLOG_PUSH", True),
            github_token=os.environ.get("GITHUB_TOKEN", ""),
            idle_seconds=float(os.environ.get("PHOTOBLOG_IDLE_SECONDS", "60")),
            pull_seconds=float(os.environ.get("PHOTOBLOG_PULL_SECONDS", "300")),
            clone_depth=int(os.environ.get("PHOTOBLOG_CLONE_DEPTH", "0")),
            app_token=os.environ.get("PHOTOBLOG_APP_TOKEN", ""),
            host=os.environ.get("PHOTOBLOG_HOST", "0.0.0.0"),
            port=int(os.environ.get("PHOTOBLOG_PORT", "8080")),
            author_name=os.environ.get("PHOTOBLOG_GIT_NAME", "Photoblog app"),
            author_email=os.environ.get("PHOTOBLOG_GIT_EMAIL", "photoblog-app@localhost"),
            web_dir=Path(os.environ.get("PHOTOBLOG_WEB", str(here.parent.parent / "web"))),
            preview=_bool("PHOTOBLOG_PREVIEW", True),
            site_url=os.environ.get("PHOTOBLOG_SITE_URL", "https://k1monfared.github.io/photoblog/"),
        )
