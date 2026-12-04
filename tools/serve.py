#!/usr/bin/env python3
"""Local dev server for the demo: like `python3 -m http.server`, but sends Cache-Control: no-cache so
the browser revalidates every file (plain http.server sends no cache headers, and browsers then reuse
stale JS modules / data for hours after an edit).

    python3 tools/serve.py [port]        # from the demo root; default 8123, binds 127.0.0.1
"""
import email.utils
import functools
import gzip
import http.server
import io
import sys
from pathlib import Path


GZIP_EXT = {".json", ".js", ".mjs", ".css", ".html", ".svg"}
_gz_cache: dict = {}


class NoCache(http.server.SimpleHTTPRequestHandler):
    """no-cache everywhere; text assets gzip-compressed (as static hosts such as GitHub Pages do)."""

    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def send_head(self):
        path = Path(self.translate_path(self.path))
        if (path.suffix.lower() in GZIP_EXT and path.is_file()
                and "gzip" in self.headers.get("Accept-Encoding", "")):
            st = path.stat()
            ims = self.headers.get("If-Modified-Since")
            if ims and email.utils.parsedate_to_datetime(ims).timestamp() >= int(st.st_mtime):
                self.send_response(304)
                self.end_headers()
                return None
            key = (str(path), st.st_mtime_ns)
            body = _gz_cache.get(key)
            if body is None:
                body = gzip.compress(path.read_bytes(), 6)
                _gz_cache[key] = body
            self.send_response(200)
            self.send_header("Content-Type", self.guess_type(str(path)))
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Last-Modified", self.date_time_string(st.st_mtime))
            self.end_headers()
            return io.BytesIO(body)
        return super().send_head()


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8123
    root = Path(__file__).resolve().parents[1]
    handler = functools.partial(NoCache, directory=str(root))
    with http.server.ThreadingHTTPServer(("127.0.0.1", port), handler) as httpd:
        print(f"serving {root} at http://localhost:{port}/ (no-cache)")
        httpd.serve_forever()
