import hashlib
import hmac
import os
import sys

# Only the supervisor needs the browser lease. The display processes get its viewer token.
if __name__ == "__main__":
    lease = sys.stdin.buffer.read()
    if not lease:
        raise SystemExit("Browser lease required")
    key = hashlib.sha256(lease).digest()
    print(hmac.digest(key, b"browser-viewer-v1", "sha256").hex())
    raise SystemExit(0)


from websockify.auth_plugins import AuthenticationError, BasePlugin


class ViewerAuth(BasePlugin):
    def __init__(self, src=None):
        token = os.environ.get("AGENTHUB_BROWSER_VIEWER_TOKEN")
        if not token or len(token) != 64:
            raise RuntimeError("Browser viewer token required")
        self.expected = token.encode()

    def authenticate(self, headers, target_host, target_port):
        values = headers.get_all("X-Browser-Viewer", [])
        if ("Origin" in headers or len(values) != 1
                or not hmac.compare_digest(self.expected, values[0].encode())):
            raise AuthenticationError(response_msg="Forbidden")
