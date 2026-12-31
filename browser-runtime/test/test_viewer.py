import os
import unittest
from email.message import Message
from unittest.mock import patch

from viewer_auth import AuthenticationError, ViewerAuth


class ViewerTests(unittest.TestCase):
    @patch.dict(os.environ, AGENTHUB_BROWSER_LEASE_TOKEN="fixture")
    def test_viewer_header(self):
        plugin = ViewerAuth()
        headers = Message()
        with self.assertRaises(AuthenticationError):
            plugin.authenticate(headers, None, None)
        headers["X-Browser-Viewer"] = "0" * 64
        with self.assertRaises(AuthenticationError):
            plugin.authenticate(headers, None, None)
        headers.replace_header("X-Browser-Viewer", "c68181ba1f1f10bf0ad670f0591b969d59474c008d11070b64a9862a6dd8aec0")
        plugin.authenticate(headers, None, None)
        headers["origin"] = ""
        with self.assertRaises(AuthenticationError):
            plugin.authenticate(headers, None, None)
        del headers["origin"]
        headers["x-browser-viewer"] = "duplicate"
        with self.assertRaises(AuthenticationError):
            plugin.authenticate(headers, None, None)
