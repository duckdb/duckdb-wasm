#!/usr/bin/env python3
"""Serve shell/index.html with the DuckDB-Wasm build of this checkout on 127.0.0.1.

Every response makes the page cross-origin isolated, which the wasm_threads bundle needs, and turns the HTTP
cache off, so a rebuild or an edit of the page shows after a reload.
"""

import argparse
import webbrowser
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PAGE = ROOT / "shell"
ROUTES = {
    "shell-mini": ROOT / "packages/duckdb-wasm-shell-mini/src",
    "bundle": ROOT / "build/shell",
    "dist": ROOT / "packages/duckdb-wasm/dist",
    "extension_repository": ROOT / "build/extension_repository",
}


class Handler(SimpleHTTPRequestHandler):
    extensions_map = {
        **SimpleHTTPRequestHandler.extensions_map,
        ".wasm": "application/wasm",
        ".js": "text/javascript",
        ".mjs": "text/javascript",
    }

    def translate_path(self, path):
        first, _, rest = path.lstrip("/").partition("/")
        if first in ROUTES:
            self.directory, path = str(ROUTES[first]), "/" + rest
        else:
            self.directory = str(PAGE)
        return super().translate_path(path)

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8081, help="0 takes a free port (default: 8081)")
    parser.add_argument("--open", metavar="PATH", help="open this path of the site in the browser")
    args = parser.parse_args()

    for name in ("build/shell/duckdb-browser.mjs", "packages/duckdb-wasm/dist/duckdb-base.wasm"):
        if not (ROOT / name).exists():
            print(f"Missing {name}: run `make shell_build` first")
    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    url = f"http://127.0.0.1:{server.server_address[1]}"
    print(f"Serving the SQL shell at {url}/?local-extensions", flush=True)
    if args.open:
        webbrowser.open(url + args.open)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
