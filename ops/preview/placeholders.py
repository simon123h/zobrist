"""Try downloads for offline use without real databases: small ones with invented games.

placeholders.py make DIRECTORY [--games N]
    Adds one version of each placeholder below to DIRECTORY, a bucket as README.md describes it.
    The databases always have the current file format. Run it again for a newer version, also
    while `serve` or `try` runs. Needs `cargo build -p zobrist-store --example operations`.
placeholders.py serve DIRECTORY [--port P] [--bytes-per-second N]
    Stands in for the storage service. Like a real one it refuses a link that has expired, but it
    does not check the signature.
placeholders.py try DIRECTORY [--port P] [--bytes-per-second N]
    Also starts the web server in front of it, prints its address and an access code as one line
    of JSON and stops with it. Needs `cargo build -p zobrist-server`.
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import socket
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit


ROOT = Path(__file__).resolve().parents[2]
BUILD = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve() / "debug"
HOST = "127.0.0.1"
BUCKET = "placeholders"
NAMES = {
    "placeholder": "Placeholder",
    "placeholder-damaged": "Placeholder with a damaged file",
    "placeholder-too-large": "Placeholder too large for any disk",
}
TOO_LARGE = 10**15
NOTICE = ("Placeholder\nInvented games with random moves, made to test downloads.\n"
          "Nobody played them, and anyone may use them.\n")


def program(name):
    return BUILD / (name + ".exe" if os.name == "nt" else name)


def versions(directory, collection):
    path = directory / (collection + ".json")
    return json.loads(path.read_bytes()) if path.exists() else []


def store(directory, name, content):
    """Whoever reads the file meanwhile gets the old or the new content and never a part."""
    unfinished = directory / (name + ".unfinished")
    unfinished.write_bytes(content)
    unfinished.replace(directory / name)


def make(directory, games):
    directory.mkdir(parents=True, exist_ok=True)
    # Like a real collection, each version has some more games than the one before.
    games += len(versions(directory, "placeholder")) * (games // 10 + 1)
    with tempfile.TemporaryDirectory() as temporary:
        database = Path(temporary) / "placeholder.zobrist"
        subprocess.run([program("examples/operations"), "database", database, str(games)],
                       check=True)
        content = database.read_bytes()
    sha256 = hashlib.sha256(content).hexdigest()
    damaged = bytearray(content)
    damaged[len(damaged) // 2] ^= 1
    # This name is the hash of something else, as when a file was damaged after its upload.
    misnamed = hashlib.sha256(sha256.encode()).hexdigest()
    store(directory, sha256, content)
    store(directory, misnamed, damaged)
    for collection, name, size in (("placeholder", sha256, len(content)),
                                   ("placeholder-damaged", misnamed, len(content)),
                                   ("placeholder-too-large", sha256, TOO_LARGE)):
        entry = {"sha256": name, "date": datetime.now(timezone.utc).strftime("%Y-%m-%d"),
                 "bytes": size, "formatVersion": int.from_bytes(content[8:12], "little"),
                 "games": games, "notice": NOTICE}
        listed = json.dumps([entry, *versions(directory, collection)], indent=2)
        store(directory, collection + ".json", listed.encode())


class Storage(BaseHTTPRequestHandler):
    def do_GET(self):
        address = urlsplit(self.path)
        try:
            query = parse_qs(address.query)
            signed = datetime.strptime(query["X-Amz-Date"][0], "%Y%m%dT%H%M%S%z")
            end = signed + timedelta(seconds=int(query["X-Amz-Expires"][0]))
        except (KeyError, ValueError):
            return self.send_error(403)
        if datetime.now(timezone.utc) >= end:
            return self.send_error(403)
        name = re.fullmatch(f"/{BUCKET}/([a-z-]+\\.json|[0-9a-f]{{64}})", address.path)
        path = name and self.server.directory / name[1]
        if not path or not path.is_file():
            return self.send_error(404)
        with path.open("rb") as file:
            self.send_file(file)

    def send_file(self, file):
        # The name may belong to a newer file by now.
        size = os.fstat(file.fileno()).st_size
        wanted = re.fullmatch(r"bytes=([0-9]+)-([0-9]*)", self.headers.get("Range", ""))
        first, last = 0, size - 1
        if wanted:
            first, last = int(wanted[1]), min(int(wanted[2] or last), last)
            if first > last:
                return self.send_error(416)
            self.send_response(206)
            self.send_header("Content-Range", f"bytes {first}-{last}/{size}")
        else:
            self.send_response(200)
        self.send_header("Content-Length", str(last - first + 1))
        self.end_headers()
        file.seek(first)
        left = last - first + 1
        speed = self.server.bytes_per_second
        while left > 0:
            part = file.read(min(left, max(1, speed // 10) if speed else 1024 * 1024))
            try:
                self.wfile.write(part)
            except ConnectionError:
                return  # The player has paused.
            left -= len(part)
            if speed:
                time.sleep(len(part) / speed)

    def log_message(self, *_):
        """Links hold their own permission, so they stay out of the log."""


def storage(directory, port, bytes_per_second=None):
    server = ThreadingHTTPServer((HOST, port), Storage)
    server.directory = directory
    server.bytes_per_second = bytes_per_second
    return server


def free_port():
    with socket.socket() as reservation:
        reservation.bind((HOST, 0))
        return reservation.getsockname()[1]


@contextmanager
def cloud(directory, port=0, bytes_per_second=None):
    """Runs a web server that offers the placeholders and yields its origin, an access code and
    the storage behind it. The code opens all of them."""
    newest = versions(directory, "placeholder")[0]["sha256"]
    code = secrets.token_hex(32)
    port = port or free_port()
    with (tempfile.TemporaryDirectory() as temporary,
          storage(directory, 0, bytes_per_second) as files):
        threading.Thread(target=files.serve_forever, daemon=True).start()
        config = Path(temporary) / "preview.json"
        config.write_text(json.dumps({
            "collections": [{"id": collection, "name": name, "path": str((directory / newest).resolve())}
                            for collection, name in NAMES.items()],
            "users": [{"id": "player", "name": "Player", "collections": list(NAMES),
                       "codeSha256": hashlib.sha256(code.encode()).hexdigest()}]}))
        config.with_name("preview.json.downloads").write_text(json.dumps({
            "endpoint": f"http://{HOST}:{files.server_port}", "region": "none", "bucket": BUCKET,
            "keyId": "placeholder", "key": "placeholder"}))
        command = [program("zobrist-server"), "--config", config, "--port", str(port)]
        with subprocess.Popen(command, stdout=subprocess.DEVNULL) as server:
            try:
                wait_for(server, port)
                yield f"http://{HOST}:{port}", code, files
            finally:
                server.terminate()
                files.shutdown()


def wait_for(server, port):
    for _ in range(200):
        if server.poll() is not None:
            break
        try:
            socket.create_connection((HOST, port), timeout=1).close()
            return
        except OSError:
            time.sleep(0.05)
    raise RuntimeError("The web server did not start")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("action", choices=["make", "serve", "try"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--games", type=int, default=1000, help="in the first version")
    parser.add_argument("--port", type=int, default=0, help="by default a free one")
    parser.add_argument("--bytes-per-second", type=int, help="for each download, to have time to pause")
    arguments = parser.parse_args()
    try:
        if arguments.action == "make":
            make(arguments.directory, arguments.games)
        elif arguments.action == "serve":
            with storage(arguments.directory, arguments.port, arguments.bytes_per_second) as files:
                print(json.dumps({"endpoint": f"http://{HOST}:{files.server_port}", "bucket": BUCKET}),
                      flush=True)
                files.serve_forever()
        else:
            with cloud(arguments.directory, arguments.port, arguments.bytes_per_second) as running:
                origin, code, _ = running
                print(json.dumps({"origin": origin, "code": code}), flush=True)
                threading.Event().wait()
    except KeyboardInterrupt:
        pass
