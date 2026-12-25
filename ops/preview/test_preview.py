"""Exercise the built CLI, web server and offline snapshot commands on loopback."""

import hashlib
import http.client
import json
import os
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from contextlib import contextmanager
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
BUILD = Path(os.environ.get("CARGO_TARGET_DIR", ROOT / "target")).resolve() / "debug"
WEB = ROOT / "target" / "web"
SNAPSHOT = Path(__file__).with_name("snapshot.py")
INITIALIZE = Path(__file__).with_name("init_library.py")
CATALOG = Path(__file__).with_name("library.json")
HOST = "127.0.0.1"


def binary(name):
    return BUILD / (name + ".exe" if os.name == "nt" else name)


def request(port, path, code=None, method="GET", body=None):
    connection = http.client.HTTPConnection(HOST, port, timeout=5)
    headers = {"Authorization": f"Bearer {code}"} if code else {}
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body)
    try:
        connection.request(method, path, body, headers)
        response = connection.getresponse()
        return response.status, response.headers, response.read()
    finally:
        connection.close()


def grant(name, code, collections):
    return {"id": name, "name": name, "collections": collections,
            "codeSha256": hashlib.sha256(code.encode()).hexdigest()}


def profile(name, collections):
    return {"id": name, "name": name, "state": "active", "storageBytes": 1024**3,
            "usedBytes": 0, "administrator": False, "collections": collections}


def contents(directory):
    return {path.relative_to(directory).as_posix(): path.is_file() and path.read_bytes()
            for path in directory.rglob("*")}


@contextmanager
def serve(state):
    with socket.socket() as reservation:
        reservation.bind((HOST, 0))
        port = reservation.getsockname()[1]
    if port == 8134:
        raise RuntimeError("Reserved staging port")
    environment = os.environ.copy()
    environment.pop("ZOBRIST_SENTRY_WEB_DSN", None)
    environment.pop("ZOBRIST_SENTRY_SERVER_DSN", None)
    command = [binary("zobrist-server"), "--config", state / "preview.json",
               "--port", str(port), "--web", WEB]
    with subprocess.Popen(command, env=environment, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as server:
        try:
            for _ in range(100):
                if server.poll() is not None:
                    raise RuntimeError("Preview exited during startup")
                try:
                    status, _, page = request(port, "/")
                except ConnectionRefusedError:
                    time.sleep(0.05)
                    continue
                if status != 200 or page != (WEB / "web.html").read_bytes():
                    raise RuntimeError("Unexpected web entry")
                yield port
                return
            raise RuntimeError("Preview did not start")
        finally:
            if server.poll() is None:
                server.terminate()


class Preview(unittest.TestCase):
    def snapshot(self, action, source, destination, success=True):
        result = subprocess.run([sys.executable, "-I", SNAPSHOT, action, source, destination],
                                capture_output=True, timeout=20)
        self.assertEqual(result.returncode, 0 if success else 1)

    def test_move(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        state = root / "state"
        backup = root / "backup"
        restored = root / "restored"
        (state / "references").mkdir(parents=True)
        (state / "preview.json.analyses").mkdir()
        settings = {"collections": [], "users": []}
        for name, move in (("shared", "e4"), ("limited", "d4")):
            path = f"references/{name}.zobrist"
            pgn = root / "sample.pgn"
            pgn.write_text(f'[Result "*"]\n\n1. {move} *\n', encoding="ascii")
            subprocess.run([binary("zobrist"), "database", "create", pgn, state / path],
                           check=True, capture_output=True, timeout=20)
            settings["collections"].append({"id": name, "name": name, "path": path})
        first, second = secrets.token_hex(32), secrets.token_hex(32)
        for name, code, grants in (("first", first, ["shared", "limited"]),
                                   ("second", second, ["shared"])):
            settings["users"].append(grant(name, code, grants))
        config = state / "preview.json"
        config.write_text(json.dumps(settings), encoding="utf-8")
        analyses = "/api/analyses"
        original = {"title": "First", "pgn": "1. e4 *"}
        change = {"title": "Next", "pgn": "1. d4 *", "version": 1}
        with serve(state) as port:
            self.assertEqual(request(port, "/api/me")[0], 401)
            self.assertFalse(json.loads(request(port, "/auth/session")[2])["google"])
            status, headers, account = request(port, "/api/me", first)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(account), profile("first", [
                {"id": "shared", "name": "shared"}, {"id": "limited", "name": "limited"}]))
            self.assertNotIn("x-zobrist-web-errors", headers)
            status, _, created = request(port, analyses, first, "POST", original)
            self.assertEqual(status, 200)
            item = analyses + "/" + json.loads(created)["id"]
            self.assertEqual(request(port, item, first, "PUT", change)[0], 200)

        self.snapshot("save", state, backup)
        self.snapshot("save", state, backup, success=False)
        self.snapshot("restore", backup, state, success=False)
        self.snapshot("restore", backup, restored)
        state.rename(root / "offline")
        with serve(restored) as port:
            for code in (first, second):
                response = request(port, "/api/collections/shared/position", code)
                self.assertEqual(json.loads(response[2])["moves"][0]["san"], "e4")
            game = "/api/collections/limited/games/1"
            self.assertEqual(request(port, game, first)[0], 200)
            self.assertEqual(request(port, game, second)[0], 404)
            self.assertEqual(request(port, item, second)[0], 404)
            self.assertEqual(request(port, item + "/versions/1", first)[2], created)
            latest = json.loads(request(port, item, first)[2])
            self.assertEqual((latest["version"], latest["pgn"]), (2, "1. d4 *"))
            self.assertEqual(request(port, item, first, "PUT", change)[0], 409)
            original["version"] = 2
            updated = request(port, item, first, "PUT", original)
            self.assertEqual(json.loads(updated[2])["version"], 3)

        with (backup / "preview.tar").open("ab") as archive:
            archive.write(b"damage")
        self.snapshot("restore", backup, root / "invalid", success=False)
        self.assertFalse((root / "invalid").exists())
        settings["collections"][0]["path"] = "../outside.zobrist"
        (restored / "preview.json").write_text(json.dumps(settings), encoding="utf-8")
        self.snapshot("save", restored, root / "incomplete", success=False)

    def initialize(self, destination, *options, success=True, environment=None):
        result = subprocess.run([sys.executable, "-I", INITIALIZE, *options, destination],
                                capture_output=True, timeout=120, env=environment)
        self.assertEqual(result.returncode, 0 if success else 1)

    def test_library(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        state = root / "library"
        trial = root / "trial"
        catalog = json.loads(CATALOG.read_bytes())
        self.assertEqual(catalog["users"], [])
        self.assertEqual([(entry["id"], entry["name"]) for entry in catalog["collections"]], [
            ("archive", "All Games"), ("correspondence", "Correspondence Games"),
            ("engine", "Engine Games"), ("club", "Club & Amateur Games"),
            ("rating-gap", "Rating Disparity")])
        described = [{"id": entry["id"], "name": entry["name"], "description": entry["description"]}
                     for entry in catalog["collections"]]

        self.initialize(state)
        created = contents(state)
        self.assertEqual(sorted(created), [
            "preview.json", "preview.json.analyses", "references",
            "references/archive.zobrist", "references/club.zobrist",
            "references/correspondence.zobrist", "references/engine.zobrist",
            "references/rating-gap.zobrist"])
        self.assertEqual(json.loads(created["preview.json"]), catalog)
        for entry in catalog["collections"]:
            report = subprocess.run([binary("zobrist"), "database", "info", state / entry["path"]],
                                    check=True, capture_output=True, timeout=20)
            self.assertEqual(report.stdout.strip(), b"games: 0")
        self.initialize(state, success=False)
        self.assertEqual(contents(state), created)
        with serve(state) as port:
            for path in ("/api/me", "/api/collections/club/position",
                         "/api/collections/club/games/1"):
                self.assertEqual(request(port, path)[0], 401)
                self.assertEqual(request(port, path, secrets.token_hex(32))[0], 401)

        shutil.copytree(state, trial)
        everything, club = secrets.token_hex(32), secrets.token_hex(32)
        users = [grant("everything", everything, [entry["id"] for entry in described]),
                 grant("club", club, ["club"])]
        (trial / "preview.json").write_text(json.dumps({**catalog, "users": users}),
                                            encoding="utf-8")

        def check_access(port):
            self.assertEqual(json.loads(request(port, "/api/me", everything)[2]),
                             profile("everything", described))
            self.assertEqual(json.loads(request(port, "/api/me", club)[2]),
                             profile("club", [described[3]]))
            for code, granted in ((everything, described), (club, [described[3]])):
                for entry in granted:
                    position = f"/api/collections/{entry['id']}/position"
                    status, _, matches = request(port, position, code)
                    self.assertEqual(status, 200)
                    matches = json.loads(matches)
                    self.assertEqual((matches["moves"], matches["games"], matches["total"]),
                                     ([], [], 0))
            for path in ("position", "games/1"):
                denied = "/api/collections/rating-gap/" + path
                self.assertEqual(request(port, denied, club)[0], 404)

        with serve(trial) as port:
            check_access(port)
        self.snapshot("save", trial, root / "backup")
        self.snapshot("restore", root / "backup", root / "restored")
        trial.rename(root / "offline")
        with serve(root / "restored") as port:
            check_access(port)

    def test_catalog(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        parent = root / "parent"
        parent.mkdir()
        entry = json.loads(CATALOG.read_bytes())["collections"][0]
        other = {**entry, "id": "other", "path": "references/other.zobrist"}
        code = secrets.token_hex(32)

        def library(*collections):
            return {"collections": list(collections), "users": []}

        rejected = {
            "duplicate ID": library(entry, {**other, "id": "archive"}),
            "duplicate path": library(entry, {**other, "path": entry["path"]}),
            "parent path": library({**entry, "path": "../escape.zobrist"}),
            "hidden parent path": library({**entry, "path": "references/../../escape.zobrist"}),
            "absolute path": library({**entry, "path": str(parent / "escape.zobrist")}),
            "nested path": library({**entry, "path": "references/nested/escape.zobrist"}),
            "path as ID": library({**entry, "id": "../escape"}),
            "missing name": library({"id": "archive", "path": entry["path"]}),
            "unknown member": library({**entry, "grants": ["club"]}),
            "default grant": {**library(entry), "users": [grant("club", code, ["archive"])]},
        }
        for reason, settings in rejected.items():
            with self.subTest(reason):
                (root / "catalog.json").write_text(json.dumps(settings), encoding="utf-8")
                self.initialize(parent / "library", "--catalog", root / "catalog.json",
                                success=False)
                self.assertEqual(list(parent.iterdir()), [])
        (root / "catalog.json").write_text(json.dumps(library(other)), encoding="utf-8")
        self.initialize(parent / "library", "--catalog", root / "catalog.json", success=False,
                        environment={**os.environ, "CARGO_TARGET_DIR": str(root / "missing")})
        self.assertEqual(list(parent.iterdir()), [])
        self.initialize(parent / "library", "--catalog", root / "catalog.json")
        self.assertEqual(sorted(contents(parent)), [
            "library", "library/preview.json", "library/preview.json.analyses",
            "library/references", "library/references/other.zobrist"])


if __name__ == "__main__":
    unittest.main()
