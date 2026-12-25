"""Take placeholders the whole way from the list to a checked file, as an app does.

Needs `cargo build -p zobrist-server -p zobrist-store --bin zobrist-server --example operations`.
"""

import hashlib
import json
import shutil
import sys
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

sys.path.insert(0, str(Path(__file__).parent))
sys.dont_write_bytecode = True
from placeholders import cloud, make, store, versions  # noqa: E402


# The proxy of the system can't reach servers on this machine.
OPENER = build_opener(ProxyHandler({}))


def fetch(address, headers=None):
    return closing(OPENER.open(Request(address, headers=headers or {}), timeout=20))


class Placeholders(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.bucket = Path(temporary.name) / "bucket"
        make(self.bucket, 40)

    def start(self):
        running = cloud(self.bucket)
        self.origin, self.code, self.storage = running.__enter__()
        self.addCleanup(running.__exit__, None, None, None)

    def ask(self, path):
        with fetch(self.origin + path, {"Authorization": f"Bearer {self.code}"}) as answer:
            return json.load(answer)

    def describe(self, collection="placeholder", query=""):
        return self.ask(f"/api/collections/{collection}/download{query}")

    def assert_refused(self, status, action, *arguments):
        with self.assertRaises(HTTPError) as refused:
            action(*arguments)
        with refused.exception as answer:
            self.assertEqual(answer.code, status)

    def download(self, offer, start=0, end=None):
        headers = {"Range": f"bytes={start}-"} if start else {}
        with fetch(offer["url"], headers) as answer:
            self.assertEqual(answer.status, 206 if start else 200)
            if start:
                size = offer["bytes"]
                self.assertEqual(answer.headers["Content-Range"], f"bytes {start}-{size - 1}/{size}")
            return answer.read(end)

    def test_the_list_leads_to_a_database_that_matches_its_description(self):
        self.start()
        self.assertEqual(self.ask("/api/me")["collections"], [
            {"id": "placeholder", "name": "Placeholder"},
            {"id": "placeholder-damaged", "name": "Placeholder with a damaged file"},
            {"id": "placeholder-too-large", "name": "Placeholder too large for any disk"}])
        offer = self.describe()
        content = self.download(offer)
        self.assertEqual(len(content), offer["bytes"])
        self.assertEqual(hashlib.sha256(content).hexdigest(), offer["sha256"])
        self.assertEqual(content[:8], b"ZOBRIST\0")
        self.assertEqual(int.from_bytes(content[8:12], "little"), offer["formatVersion"])
        self.assertEqual(offer["games"], 40)
        self.assertTrue(offer["notice"].startswith("Placeholder\nInvented games"))
        # The server searches the same file, so it is sound and holds as many games.
        self.assertEqual(self.ask("/api/collections/placeholder/position")["total"], 40)

    def test_a_paused_download_goes_on_although_a_new_version_appeared(self):
        self.start()
        offer = self.describe()
        half = offer["bytes"] // 2
        begun = self.download(offer, end=half)
        self.assertEqual(len(begun), half)

        make(self.bucket, 40)
        newer = self.describe()
        self.assertNotEqual(newer["sha256"], offer["sha256"])
        self.assertEqual(newer["games"], 45)
        self.assertEqual(hashlib.sha256(self.download(newer)).hexdigest(), newer["sha256"])

        same = self.describe(query="?sha256=" + offer["sha256"])
        self.assertEqual(same["games"], 40)
        content = begun + self.download(same, start=half)
        self.assertEqual(hashlib.sha256(content).hexdigest(), offer["sha256"])

    def test_a_list_that_is_replaced_meanwhile_arrives_whole(self):
        self.start()
        longer = json.dumps(100 * versions(self.bucket, "placeholder")).encode()
        shorter = (self.bucket / "placeholder.json").read_bytes()
        ended = threading.Event()

        def replace():
            while not ended.is_set():
                store(self.bucket, "placeholder.json", longer)
                store(self.bucket, "placeholder.json", shorter)

        replacing = threading.Thread(target=replace)
        replacing.start()
        try:
            for _ in range(200):
                self.assertEqual(self.describe()["games"], 40)
        finally:
            ended.set()
            replacing.join()

    def test_a_damaged_file_has_its_size_but_not_its_hash(self):
        self.start()
        offer = self.describe("placeholder-damaged")
        content = self.download(offer)
        self.assertEqual(len(content), offer["bytes"])
        self.assertNotEqual(hashlib.sha256(content).hexdigest(), offer["sha256"])

    def test_no_disk_has_room_for_the_largest_placeholder(self):
        self.start()
        self.assertGreater(self.describe("placeholder-too-large")["bytes"],
                           shutil.disk_usage(self.bucket).free)

    def test_an_expired_link_ends_and_a_new_one_goes_on(self):
        self.start()
        offer = self.describe()
        ended = {**offer, "url": offer["url"].replace("X-Amz-Expires=3600", "X-Amz-Expires=0")}
        self.assert_refused(403, self.download, ended)
        self.assertEqual(len(self.download(self.describe(), start=1000)), offer["bytes"] - 1000)

    def test_a_stopped_storage_and_a_withdrawn_file_differ(self):
        self.start()
        (self.bucket / "placeholder.json").write_text("[]")
        self.assert_refused(404, self.describe)
        self.storage.shutdown()
        self.storage.server_close()
        self.assert_refused(502, self.describe)
        self.assertEqual(self.ask("/api/collections/placeholder/position")["total"], 40)


if __name__ == "__main__":
    unittest.main()
