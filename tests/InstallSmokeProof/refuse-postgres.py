"""A registry that refuses PostgreSQL as Docker Hub does at its limit, and sends every other request to a real mirror.

Only PostgreSQL, because k3s takes its own images from Docker Hub too: with all of them refused no pod would start,
and the proof would not show the failure that happened (#1157).
"""
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

mirror = sys.argv[1]


class Registry(BaseHTTPRequestHandler):
    def do_GET(self):
        refused = self.path.startswith("/v2/library/postgres/")
        self.send_response(429 if refused else 307)
        if not refused:
            self.send_header("Location", mirror + self.path)
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_HEAD = do_GET


ThreadingHTTPServer(("127.0.0.1", 5999), Registry).serve_forever()
