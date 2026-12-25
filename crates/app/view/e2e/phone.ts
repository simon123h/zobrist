// Installs the Android app in the running emulator and plays through its first use in airplane mode.
// Usage: node e2e/phone.ts APK FOLDER. The folder takes the screenshots.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const [apk, folder] = process.argv.slice(2);
if (!apk || !folder) throw new Error("Usage: node e2e/phone.ts APK FOLDER");
mkdirSync(folder, { recursive: true });
const app = "io.github.echo8134.zobrist.nightly";
const adb = (...words: string[]) =>
  execFileSync("adb", words, { encoding: "utf8", maxBuffer: 1 << 26 }).trim();

function photograph(name: string) {
  const picture = execFileSync("adb", ["exec-out", "screencap", "-p"], {
    maxBuffer: 1 << 26,
  });
  writeFileSync(join(folder as string, `${name}.png`), picture);
}

/** Never hides the failure itself, because an emulator that hangs gives no picture. */
function photographFailure() {
  try {
    photograph("failure");
  } catch (error) {
    console.error(`There is no picture of the failure. ${String(error)}`);
  }
}

/** Reads the whole page of the app once it is open. */
let pageText: (() => Promise<string>) | undefined;

async function until<T>(
  what: string,
  read: () => Promise<T | undefined | false>,
): Promise<T> {
  let problem: unknown;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const value = await read();
      if (value) return value;
    } catch (error) {
      problem = error;
    }
    await sleep(500);
  }
  photographFailure();
  const text = await Promise.race([
    pageText?.().catch(String),
    sleep(5000, "no answer"),
  ]);
  console.error(`The page says:\n${text}`);
  throw new Error(`Waited in vain: ${what}`, { cause: problem });
}

/** Taps a text or a described control outside the page of the app, if the screen shows it. */
function tapOutside(label: string) {
  adb("shell", "uiautomator", "dump", "/sdcard/screen.xml");
  const screen = adb("shell", "cat", "/sdcard/screen.xml");
  for (const [node] of screen.matchAll(/<node [^>]*>/g)) {
    if (!node.includes(`text="${label}"`) && !node.includes(`desc="${label}"`))
      continue;
    const edges = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node);
    if (!edges) continue;
    const [left = 0, top = 0, right = 0, bottom = 0] = edges
      .slice(1)
      .map(Number);
    const middle = [(left + right) / 2, (top + bottom) / 2];
    adb("shell", "input", "tap", ...middle.map((at) => `${Math.round(at)}`));
    return true;
  }
  return false;
}

/** Chooses a file of the folder Downloads in the picker of the system. */
async function choose(file: string) {
  await until(`${file} in the picker`, async () => {
    if (tapOutside(file)) return true;
    // The picker starts with recent files, which do not hold every new one.
    if (!tapOutside("Downloads")) tapOutside("Show roots");
    return false;
  });
}

/** The part of the system or of an app that has the screen. */
const front = () =>
  adb("shell", "dumpsys activity activities | grep -i resumedactivity");

/** Leaves the picker of the system without a choice. */
async function closePicker() {
  const open = () => /documentsui/i.test(front());
  await until("the picker", async () => open());
  await until("the app after the picker", async () => {
    if (!open()) return true;
    // The first press can close no more than the keyboard.
    adb("shell", "input", "keyevent", "KEYCODE_BACK");
    // A picker that closes slowly is still in front, and another press would reach the app.
    for (let wait = 0; wait < 10 && open(); wait += 1) await sleep(500);
    return !open();
  });
}

/** Opens the app and connects to its page through the developer tools of the WebView. */
async function open() {
  adb("shell", "am", "start", "-W", "-n", `${app}/.MainActivity`);
  const address = await until("the page of the app", async () => {
    const process = adb("shell", "pidof", app);
    adb(
      "forward",
      "tcp:9333",
      `localabstract:webview_devtools_remote_${process}`,
    );
    const pages = (await (
      await fetch("http://localhost:9333/json")
    ).json()) as { url: string; webSocketDebuggerUrl: string }[];
    return pages.find(({ url }) => url.endsWith("/phone.html"))
      ?.webSocketDebuggerUrl;
  });
  const socket = new WebSocket(address);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let last = 0;
  const waiting = new Map<
    number,
    { resolve: (result: unknown) => void; reject: (reason: Error) => void }
  >();
  let gone: Error | undefined;
  // Nobody answers what was asked before, and Node would end without a word.
  socket.onclose = ({ code, reason }) => {
    gone = new Error(`The page of the app is gone: ${code} ${reason}`);
    photographFailure();
    for (const { reject } of waiting.values()) reject(gone);
    waiting.clear();
  };
  socket.onmessage = ({ data }) => {
    const { id, result } = JSON.parse(String(data));
    waiting.get(id)?.resolve(result);
    waiting.delete(id);
  };
  const send = (method: string, params: object) => {
    if (gone) return Promise.reject(gone);
    last += 1;
    const id = last;
    socket.send(JSON.stringify({ id, method, params }));
    return new Promise<unknown>((resolve, reject) =>
      waiting.set(id, { resolve, reject }),
    );
  };
  const read = async <T>(expression: string) => {
    const answer = (await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
    })) as { result: { value: T } };
    return answer.result.value;
  };
  pageText = () => read<string>("document.body.innerText");
  const touch = async (x: number, y: number) => {
    await send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x, y }],
    });
    await send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await sleep(300);
  };
  const box = (selector: string) =>
    until(`${selector} on the screen`, () =>
      read<{ x: number; y: number; width: number; height: number } | undefined>(
        `document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect().toJSON()`,
      ),
    );
  return {
    count: (selector: string) =>
      read<number>(
        `document.querySelectorAll(${JSON.stringify(selector)}).length`,
      ),
    text: (selector: string) =>
      read<string>(
        `document.querySelector(${JSON.stringify(selector)})?.innerText ?? ""`,
      ),
    press: async (name: string) => {
      const { x, y, width, height } = await box(`button[aria-label="${name}"]`);
      await touch(x + width / 2, y + height / 2);
    },
    /** Touches the button with this text in its first line, or else the first that holds it. */
    pressText: async (text: string) => {
      const { x, y } = await until(`${text} on the page`, () =>
        read<{ x: number; y: number } | undefined>(`(() => {
          const text = ${JSON.stringify(text)};
          const buttons = [...document.querySelectorAll("button:enabled")]
            .filter((button) => button.checkVisibility());
          const found =
            buttons.find(({ innerText }) => innerText.trim().split("\\n")[0].trim() === text) ??
            buttons.find(({ innerText }) => innerText.includes(text));
          found?.scrollIntoView({ block: "nearest" });
          const box = found?.getBoundingClientRect();
          return box && { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        })()`),
      );
      await touch(x, y);
    },
    /** Touches a field and types into it. */
    type: async (name: string, text: string) => {
      const { x, y, width, height } = await box(`input[aria-label="${name}"]`);
      await touch(x + width / 2, y + height / 2);
      await send("Input.insertText", { text });
    },
    play: async (from: string, to: string) => {
      const { x, y, width } = await box("cg-board");
      for (const square of [from, to]) {
        const column = square.charCodeAt(0) - "a".charCodeAt(0);
        const row = 8 - Number(square[1]);
        await touch(
          x + ((column + 0.5) * width) / 8,
          y + ((row + 0.5) * width) / 8,
        );
      }
    },
    close: () => {
      socket.onclose = null;
      socket.close();
    },
  };
}

adb("shell", "cmd", "connectivity", "airplane-mode", "enable");
assert.equal(
  adb("shell", "settings", "get", "global", "airplane_mode_on"),
  "1",
);
adb("install", "-r", apk);

let page = await open();
const engine = 'section[aria-label="Engine analysis"]';
const notation = 'section[aria-label="Notation"]';
await until(
  "a board with 32 pieces",
  async () => (await page.count("cg-board piece")) === 32,
);
photograph("1-start");

await page.play("e2", "e4");
await until("1.e4 in the notation", async () =>
  (await page.text(notation)).includes("e4"),
);
const before = await page.text(notation);
await page.play("e7", "e4");
await sleep(1000);
assert.equal(await page.text(notation), before, "e7-e4 was refused");
console.log("Played e2-e4. Refused e7-e4.");

const depth = async () =>
  Number(/depth (\d+)/.exec(await page.text(engine))?.[1] ?? 0);
await page.press("Start engine");
assert.match(await page.text(engine), /Stockfish 19/);
const first = await until("a depth", depth);
const second = await until("a greater depth", async () => {
  const now = await depth();
  return now > first && now;
});
console.log(`Stockfish 19 went from depth ${first} to depth ${second}.`);
photograph("2-engine");

// There is room for one Stockfish, so its settings must not need a second one.
await page.press("Settings for Stockfish 19");
await until("the settings while the engine runs", async () =>
  /Threads/.test(await page.text("dialog[open]")),
);
photograph("3-settings");
await page.press("Close settings");
await until(
  "the board without the settings over it",
  async () => (await page.count("dialog[open]")) === 0,
);

await page.play("e7", "e5");
await until("1...e5 in the notation", async () =>
  (await page.text(notation)).includes("e5"),
);
await until("a line for White after 1...e5", async () =>
  /^2\. /m.test(
    (await page.text(`${engine} ol`)).replace(/^[+\-#\d.]+\s+(?=\d+\.)/gm, ""),
  ),
);
photograph("4-after-e5");
await page.press("Stop engine");
await until(
  "the button that starts the engine",
  async () => (await page.count('button[aria-label="Start engine"]')) === 1,
);
await page.press("Start engine");
await until("a depth after the second start", depth);
await page.press("Stop engine");
page.close();

adb("shell", "am", "force-stop", app);
page = await open();
await until("the game after a restart", async () =>
  (await page.text(notation)).includes("e5"),
);
assert.equal(await page.count('[role="alert"]'), 0);
photograph("5-restarted");
console.log("The game was there after a restart.");

const files = mkdtempSync(join(tmpdir(), "zobrist-phone-"));
const club = `[Event "Club"]
[White "Ada Example"]
[Black "Ben Sample"]
[Result "1-0"]

1. d4 d5 2. c4 1-0

[Event "Club"]
[White "Cleo Test"]
[Black "Ada Example"]
[Result "0-1"]

1. c4 e5 0-1

[Event "Club"]
[White "Ben Sample"]
[Black "Cleo Test"]
[Result "*"]

1. Nf3 *
`;
for (const [name, text] of [
  ["club.pgn", club],
  ["notes.txt", "This is no game."],
] as const) {
  writeFileSync(join(files, name), text);
  adb("push", join(files, name), `/sdcard/Download/${name}`);
}
for (const round of ["round1.pgn", "round2.pgn"])
  writeFileSync(join(files, round), `[Event "${round}"]\n\n1. b3 *\n`);
execFileSync("zip", ["league.zip", "round1.pgn", "round2.pgn"], { cwd: files });
adb("push", join(files, "league.zip"), "/sdcard/Download/league.zip");
const list = 'section[aria-label="Databases"]';
const found = 'section[aria-label="club"]';
const says = (what: string, selector: string, text: RegExp) =>
  until(what, async () => text.test(await page.text(selector)));

await page.press("Databases");
await says("the empty list", list, /There are no databases yet/);
photograph("6-no-databases");
await page.press("Import PGN");
await choose("notes.txt");
await says("the refusal", list, /Choose a \.pgn, \.zip or \.pgn\.zst file/);
await page.press("Import PGN");
await closePicker();
await until("the list after the closed picker", async () =>
  page.count('button[aria-label="Import PGN"]:enabled'),
);
assert.equal(await page.count('[role="alert"]'), 0);
for (const name of ["club", "club 2"]) {
  await page.press("Import PGN");
  await choose("club.pgn");
  await says("an import", list, new RegExp(`Imported 3 games into ${name}\\.`));
}
await page.press("Import PGN");
await choose("league.zip");
await page.pressText("round2.pgn");
await says("a PGN of the ZIP", list, /Imported 1 game into league\./);
photograph("7-imported");
await page.pressText("club");
await says("three games", found, /Ada.*Cleo.*Ben/s);
await page.type("Find a player", "Ada");
await until(
  "the two games of Ada",
  async () => (await page.count(`${found} li`)) === 2,
);
photograph("8-games");
await page.pressText("Cleo Test");
// The game of the first part has moves, so the app asks before it deletes them.
await page.pressText("Open game");
await says("the game on the board", notation, /c4.*e5/s);
assert.equal(await page.count(list), 0);
photograph("9-opened");
page.close();

adb("shell", "am", "force-stop", app);
page = await open();
await says("the opened game after a restart", notation, /c4.*e5/s);
await page.press("Databases");
await says(
  "both databases",
  list,
  /club 2\s+3 games\s+club\s+3 games\s+league\s+1 game/,
);
await page.pressText("club");
await says("the games after a restart", found, /Ada/);
adb("shell", "input", "keyevent", "KEYCODE_BACK");
await says("the list after the back key", list, /club 2/);
await page.press("Back");

const search = 'section[aria-label="Position search"]';
await page.press("New game");
await says("the start position", notation, /Play a move/);
await page.press("Start engine");
await until("a depth before the search", depth);
await page.pressText("Position search");
await says("the moves of three games", search, /3 games with a next move/);
photograph("10-search");
await page.pressText("d4");
await until(
  "one game with d4",
  async () => (await page.count(`${search} li`)) === 1,
);
await page.pressText("Notation");
await until(
  "the engine that ran on",
  async () => (await page.count('button[aria-label="Stop engine"]')) === 1,
);
await page.press("Stop engine");
await page.pressText("Position search");
await page.pressText("Ada Example");
await page.pressText("Open game");
await says("the whole found game", notation, /d4.*d5.*c4/s);
await page.play("a7", "a6");
await page.pressText("Position search");
await says("no games", search, /No game reaches this position/);
photograph("11-none");

await page.press("Databases");
await page.pressText("club");
const exportable = async () =>
  (await page.count('button[aria-label="Save as PGN"]:enabled')) === 1;
await page.press("Save as PGN");
await closePicker();
await until("the games after the closed picker", exportable);
assert.doesNotMatch(await page.text(found), /Saved/);
assert.equal(await page.count('[role="alert"]'), 0);
// The pushed file has the suggested name, and the picker would choose another one.
adb("shell", "rm", "/sdcard/Download/club.pgn");
await page.press("Save as PGN");
await until(
  "the button of the picker",
  async () => tapOutside("Save") || tapOutside("SAVE"),
);
await says("the saved file", found, /Saved 3 games as PGN\./);
photograph("12-saved");
const saved = adb("shell", "cat", "/sdcard/Download/club.pgn");
assert.equal(saved.match(/^\[Event "Club"\]$/gm)?.length, 3);
assert.match(saved, /1\. d4 d5 2\. c4 1-0/);
await page.press("Share");
await until("the apps that take a file", async () =>
  /ChooserActivity/.test(front()),
);
photograph("13-share");
adb("shell", "input", "keyevent", "KEYCODE_BACK");
await until("the games after the closed list of apps", exportable);
page.close();

/** Opens a file of the folder Downloads in the file manager, as a player does. */
const openFromFiles = async (file: string) => {
  adb("shell", "am", "start", "-a", "android.intent.action.VIEW_DOWNLOADS");
  await until(`${file} in the file manager`, async () => tapOutside(file));
  await until("Zobrist in front", async () => front().includes(app));
};
adb("shell", "am", "force-stop", app);
await openFromFiles("club.pgn");
page = await open();
await says("a file for the closed app", list, /Imported 3 games into club 3\./);
photograph("14-received");
await page.press("Back");
await openFromFiles("club.pgn");
await says("a file for the open app", list, /Imported 3 games into club 4\./);
assert.match(await page.text(notation), /d4.*d5.*c4/s);
page.close();

adb("shell", "am", "force-stop", app);
page = await open();
await until(
  "a board after the last restart",
  async () => (await page.count("cg-board piece")) > 0,
);
await page.press("Databases");
await says("four databases", list, /club 4/);
assert.doesNotMatch(await page.text(list), /Imported|Importing|club 5/);
page.close();
const kept = adb("shell", "run-as", app, "find", ".", "-type", "f");
assert.deepEqual(
  kept
    .split("\n")
    .filter((path) => /\.zobrist$|\.pgn$/.test(path))
    .sort(),
  [
    "./Zobrist/Databases/club 2.zobrist",
    "./Zobrist/Databases/club 3.zobrist",
    "./Zobrist/Databases/club 4.zobrist",
    "./Zobrist/Databases/club.zobrist",
    "./Zobrist/Databases/league.zobrist",
  ],
);
console.log("The databases were there after a restart, without a copy.");
