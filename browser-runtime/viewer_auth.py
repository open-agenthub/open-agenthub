import hashlib
import hmac
import os

from websockify.auth_plugins import AuthenticationError, BasePlugin


class ViewerAuth(BasePlugin):
    def __init__(self, src=None):
        lease = os.environ.get("AGENTHUB_BROWSER_LEASE_TOKEN")
        if not lease:
            raise RuntimeError("Browser lease required")
        key = hashlib.sha256(lease.encode()).digest()
        self.expected = hmac.digest(key, b"browser-viewer-v1", "sha256").hex().encode()

    def authenticate(self, headers, target_host, target_port):
        values = headers.get_all("X-Browser-Viewer", [])
        if ("Origin" in headers or len(values) != 1
                or not hmac.compare_digest(self.expected, values[0].encode())):
            raise AuthenticationError(response_msg="Forbidden")
