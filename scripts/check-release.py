#!/usr/bin/env python3
"""Starts the app from a release file, updates it and checks that it kept what the player had.

Usage: scripts/check-release.py CONFIG FILE PICTURE, on the system that FILE is for. CONFIG is the
Tauri configuration that names the app. The script writes a screenshot of the started app to
PICTURE. The app writes boards.json only when its page has loaded, asked Rust for the boards and
answered the request to close, so the file shows that both halves of the app work. Then the script
gives the app connections, settings, a game and a database, installs FILE again like an update and
starts the app once more. The picture shows this second start. Use it on a CI runner alone, because
it installs the app and needs an empty profile. Linux needs a display with a window manager, wmctrl
and ImageMagick.
"""

import json
import os
import pathlib
import platform
import shutil
import subprocess
import sys
import time

CONFIG = json.loads(pathlib.Path(sys.argv[1]).read_text())
NAME = CONFIG["productName"]
PROGRAM = CONFIG.get("mainBinaryName", "zobrist-app")
START_SECONDS = 30
CLOSE_SECONDS = 30
DATABASE = pathlib.Path(__file__).parents[1] / "crates/store/tests/fixtures/version-2.zobrist"
# What version 0.5.0 wrote for a player, with a made-up grant.
PLAYER = {
    "accounts.json": {"lichess": {"id": "rookexample", "username": "RookExample",
                                  "token": "fixture-only-grant", "studyRead": True}},
    "chess-com.json": {"username": "knightsample"},
    "settings.json": {"pieceSet": "chessnut", "boardPalette": "green", "showCoordinates": True,
                      "pieceSize": 100, "highlightRepertoire": False},
    "boards.json": {"boards": [{"game": "1. e4 *\n", "place": [0], "origin": None}],
                    "selected": 0},
}


def run(*command):
    subprocess.run(command, check=True)


def powershell(script):
    run("powershell", "-NoProfile", "-Command", f"$ErrorActionPreference = 'Stop'; {script}")


def linux(file, picture):
    file.chmod(0o755)
    # The runner has no FUSE to mount the file.
    app = subprocess.Popen([file, "--appimage-extract-and-run"])
    yield app
    run("import", "-window", "root", picture)
    run("wmctrl", "-F", "-c", NAME)


def mac(file, picture):
    volume = pathlib.Path("/tmp/zobrist-release")
    run("hdiutil", "attach", file, "-nobrowse", "-mountpoint", volume)
    bundle = pathlib.Path("/Applications", f"{NAME}.app")
    if bundle.exists():
        shutil.rmtree(bundle)
    run("cp", "-R", volume / bundle.name, bundle)
    run("hdiutil", "detach", volume)
    run("codesign", "--verify", "--deep", "--strict", bundle)
    # Without -W, open returns before the app ends.
    app = subprocess.Popen(["open", "-W", bundle])
    yield app
    run("screencapture", "-x", picture)
    run("osascript", "-e", f'tell application "{NAME}" to activate',
        "-e", 'tell application "System Events" to keystroke "q" using command down')


def windows(file, picture):
    folder = pathlib.Path(os.environ["LOCALAPPDATA"], NAME)
    program = folder / f"{PROGRAM}.exe"
    # The installer recommends this step to a player who has an earlier version. With _? the
    # uninstaller runs in place, so it has ended when the command returns.
    if program.exists():
        run(folder / "uninstall.exe", "/S", f"_?={folder}")
    run(file, "/S")
    app = subprocess.Popen([program])
    yield app
    powershell(
        "Add-Type -AssemblyName System.Windows.Forms, System.Drawing;"
        "$area = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;"
        "$image = New-Object System.Drawing.Bitmap $area.Width, $area.Height;"
        "$canvas = [System.Drawing.Graphics]::FromImage($image);"
        "$canvas.CopyFromScreen($area.Location, [System.Drawing.Point]::Empty, $area.Size);"
        f"$image.Save('{picture}')"
    )
    powershell(f"if (-not (Get-Process -Id {app.pid}).CloseMainWindow()) {{ throw 'No window' }}")


def start_and_close(start, file, picture):
    steps = start(file, picture)
    app = next(steps)
    time.sleep(START_SECONDS)
    if app.poll() is not None:
        sys.exit(f"check-release: the app ended by itself with {app.returncode}")
    for _ in steps:
        pass
    status = app.wait(CLOSE_SECONDS)
    if status != 0:
        sys.exit(f"check-release: the app ended with {status}")


def main():
    file, picture = (pathlib.Path(argument).resolve() for argument in sys.argv[2:])
    start, data = {
        "Linux": (linux, pathlib.Path.home() / ".local/share"),
        "Darwin": (mac, pathlib.Path.home() / "Library/Application Support"),
        "Windows": (windows, pathlib.Path(os.environ.get("LOCALAPPDATA", ""))),
    }[platform.system()]
    profile = data / CONFIG["identifier"]
    boards = profile / "boards.json"
    if boards.exists():
        sys.exit(f"check-release: {boards} exists already, so this is not an empty profile")

    start_and_close(start, file, picture)
    if not boards.exists():
        sys.exit(f"check-release: the app closed without writing {boards}")
    print("check-release: the app started, showed its page and closed")

    database = profile / "Club.zobrist"
    shutil.copyfile(DATABASE, database)
    player = PLAYER | {"databases.json": [str(database)]}
    for name, content in player.items():
        (profile / name).write_text(json.dumps(content))
    start_and_close(start, file, picture)
    # The app writes its open boards at every close, so the game is there only if the app read it.
    for name, content in player.items():
        found = json.loads((profile / name).read_text())
        # The page that shows at the end decides which board is selected, if any.
        if name == "boards.json":
            found["selected"] = content["selected"]
        if found != content:
            sys.exit(f"check-release: the update changed {name} to {found}")
    if not database.exists():
        sys.exit("check-release: the update removed the database")
    print("check-release: the update kept the connections, the settings, the game and the database")


main()
