# zobrist

A chess database for my own games, written in Rust. A personal, for-fun project.

## Install

Download the file for your system from the [latest release](https://github.com/echo8134/zobrist/releases/latest).

- **Windows:** open the file that ends in `-setup.exe`. The app is not signed, so Windows shows a warning. Click "More info" and then "Run anyway".
- **Mac:** open the `.dmg` and drag the app into Applications. It works on Apple Silicon and Intel. The app is not notarized, so macOS refuses to open it the first time. Then go to System Settings, Privacy & Security, and click "Open Anyway".
- **Linux:** allow the `.AppImage` to run as a program, for example with `chmod +x`, and open it.

## Build the desktop app

Install Rust with [rustup](https://rustup.rs), [pnpm](https://pnpm.io) and the version of Node.js that `crates/app/view/package.json` names under `engines`. On Debian and Ubuntu, also install the packages `libwebkit2gtk-4.1-dev` and `libdbus-1-dev`. Then run this in a clone of the repository:

```sh
pnpm --dir crates/app/view install --frozen-lockfile
node ops/desktop.mjs personal
```

The last line of the output says where the program is.

## Name

After [Zobrist hashing](https://chessprogramming.org/Zobrist_Hashing), the trick chess programs use to give every position a number.

## License

GPL-3.0-or-later, see `LICENSE`.
