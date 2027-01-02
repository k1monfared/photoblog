# Photoblog app server. Build from this folder:  docker build -t photoblog-app .
ARG BASE=python:3.12-slim
FROM ${BASE}

RUN command -v git >/dev/null || (apt-get update \
 && apt-get install -y --no-install-recommends git \
 && rm -rf /var/lib/apt/lists/*)

# Pillow for photos; the rest is what the blog's own build.py needs for the preview
RUN pip install --no-cache-dir Pillow pillow-heif Markdown PyYAML Pygments

COPY server /app/server
COPY web /app/web

# the clone in /data/repo may be owned by another user id on the NAS
RUN git config --system --add safe.directory '*'

ENV PHOTOBLOG_DATA=/data \
    PHOTOBLOG_WEB=/app/web \
    PYTHONUNBUFFERED=1
WORKDIR /app/server
EXPOSE 8080
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10m \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/session', timeout=4)"
CMD ["python", "-m", "pbserver"]
