import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  statSync,
  utimesSync,
  watch,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import {
  drawnBoard,
  expectMove,
  play,
  showBoardTile,
  startPositionWithWhiteAtBottom,
  waitForSession,
} from "./board";
import { freePort, withDesktopApp } from "./desktop-session";
import { expectLabel, expectText } from "./expect-text";
import { pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { boardAction, tile, tiles } from "./tiles";

const target = fileURLToPath(new URL("../../../../target", import.meta.url));
const fixture = fileURLToPath(
  new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
);

const tabs = (app: WebdriverIO.Browser) =>
  app.$$('header [role="tab"][data-board-tab]');
const selected = (app: WebdriverIO.Browser) =>
  app.$('header [role="tab"][data-board-tab][aria-selected="true"]');
const comment = (app: WebdriverIO.Browser) =>
  app.$("main section[aria-label=Comments]").$("aria/Comment");
async function newBoard(app: WebdriverIO.Browser) {
  const before = await tabs(app).length;
  await app.$("header").$("aria/New board").click();
  await expect(tabs(app)).toBeElementsArrayOfSize(before + 1);
  await expect(tabs(app)[before]).toHaveAttribute("aria-selected", "true");
}

async function expectLibrary(app: WebdriverIO.Browser) {
  await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
  await expect(tabs(app)).toBeElementsArrayOfSize(0);
}

async function clickGameRow(app: WebdriverIO.Browser, white: string) {
  await expect(app.$("main:not([hidden]) table")).toBeDisplayed();
  await nativeClick(
    app,
    app.$("main:not([hidden]) table").$(`td=${white}`),
    "double",
  );
}

async function openGameTwo(
  app: WebdriverIO.Browser,
  file: string,
  openGameOne: boolean,
) {
  const files = () => app.$("nav").$("aria/Files").click();
  await files();
  await pick("File", file, app);
  if (openGameOne) {
    await clickGameRow(app, "Alpha");
    await expectText(() => selected(app), "Alpha - Beta");
    await app.$("header").$("button=clean.pgn").click();
  }
  await clickGameRow(app, "Gamma");
  await showBoardTile("Comments", app);
  await app.$("main section[aria-label=Notation]").$("button=Qh4#").click();
  await expectMove(app, "Qh4#");
}

async function addComment(app: WebdriverIO.Browser) {
  await comment(app).setValue("Final move");
  await app.$("main section[aria-label=Notation]").$("button=Qh4#").click();
  await expectLabel(() => selected(app), "Gamma - Delta, not saved");
}

async function openBoardWithVariation(app: WebdriverIO.Browser) {
  await newBoard(app);
  await play(app, "d2", "d4", "d4");
  await play(app, "d7", "d5", "d5");
  await app.keys("ArrowLeft");
  await expectMove(app, "d4");
  await play(app, "g8", "f6", "Nf6");
}

async function expectSelectedVariation(app: WebdriverIO.Browser) {
  await expectText(() => selected(app), "New game");
  await expectText(
    () =>
      app.$(
        'main section[aria-label=Notation] ol ol button[aria-current="true"]',
      ),
    "Nf6",
  );
  expect(
    await app
      .$$("main section[aria-label=Notation] div > ol > li > span > button")
      .map((button) => button.getText()),
  ).toEqual(["d4", "d5"]);
}

async function captureWindow(app: WebdriverIO.Browser, filename: string) {
  const picture = await app.saveScreenshot(`${target}/e2e/${filename}`);
  expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
    1280, 800,
  ]);
}

describe("boards after quitting and starting zobrist", function () {
  this.timeout(120_000);
  let work: string;
  let file: string;
  beforeEach(() => {
    mkdirSync(`${target}/e2e`, { recursive: true });
    work = mkdtempSync(`${target}/e2e/boards-`);
    file = `${work}/clean.pgn`;
    copyFileSync(fixture, file);
  });
  afterEach(() => removeFolder(work));

  it("places a page on either side of a restored board without losing a move", async () => {
    await withDesktopApp(work, async (app) => {
      await newBoard(app);
      await play(app, "e2", "e4", "e4");
    });
    await withDesktopApp(work, async (app) => {
      await expectMove(app, "e4");
      const open = () => app.$$('header [role="tab"]');
      await expect(open()).toBeElementsArrayOfSize(1);
      const divider = () => app.$('[aria-label="Pane divider"]');
      const board = app.$("header [data-board-tab]");
      await app.$("main[data-game]").$("button=Layout").click();
      await expect(
        app.$('main [role="menu"]').$("aria/Split view"),
      ).toBeEnabled();
      await app.keys("Escape");
      for (const [name, side] of [
        ["Files", "left"],
        ["Engines", "right"],
      ] as const) {
        await app.$("nav").$(`aria/${name}`).click();
        const section = app.$(`header [role="tab"][aria-label="${name}"]`);
        await expect(section).toHaveAttribute("aria-selected", "true");
        // Files became a half of a pair, so it stays when Engines takes the preview.
        const count = side === "left" ? 2 : 3;
        await expect(open()).toBeElementsArrayOfSize(count);
        await board.click();
        const points = String(
          await app.execute(
            `
          const {x,y,width,height} = arguments[0].getBoundingClientRect();
          return [screenX+x+width/2,screenY+y+height/2,
            screenX+innerWidth*arguments[1],screenY+innerHeight/2].map(Math.floor).join(" ");
        `,
            await section.getElement(),
            side === "left" ? 0.3 : 0.8,
          ),
        ).split(" ");
        for (const cancel of [true, false]) {
          const preview = app.$(`div=Place on ${side}`);
          try {
            nativePointer(
              "move",
              ...points.slice(0, 2),
              "press",
              "1",
              "move",
              ...points.slice(2),
            );
            await expect(preview).toBeDisplayed();
            if (cancel) {
              nativeKey("escape");
              await expect(preview).not.toExist();
            }
          } finally {
            nativePointer("release", "1");
          }
          if (cancel) {
            await expect(divider()).not.toExist();
            await expect(section).toHaveAttribute("aria-selected", "false");
          }
        }
        await expect(
          app.$$('[aria-label="Pane divider"]'),
        ).toBeElementsArrayOfSize(1);
        await expect(
          app.$(
            side === "left"
              ? 'main[data-game][aria-label="Right pane"]'
              : 'main[data-game][aria-label="Left pane"]',
          ),
        ).toBeDisplayed();
        await expect(app.$("main[data-section]:not([hidden]) h1")).toHaveText(
          name,
        );
        await expect(open()).toBeElementsArrayOfSize(count);
        await expect(tabs(app)).toBeElementsArrayOfSize(1);
        await expectMove(app, "e4");
        const actions = app.$('[role="menu"][aria-label="Tab actions"]');
        await expect(section).toHaveAttribute("aria-selected", "true");
        await nativeClick(app, section, "right");
        await actions.$("aria/Separate views").click();
        await expect(divider()).not.toExist();
        await expect(section).toHaveAttribute("aria-selected", "true");
        await nativeClick(app, board, "right");
        await actions.$("aria/New split view with current tab").click();
        await expect(divider()).toBeDisplayed();
        await board.click();
        await nativeClick(app, board, "right");
        await actions.$("aria/Separate views").click();
        await expect(divider()).not.toExist();
        await expect(open()).toBeElementsArrayOfSize(count);
        await expectMove(app, "e4");
      }
    });
  });

  it("keeps one running copy per data directory and restores its board after quitting", async () => {
    const directory = `${work}/io.github.echo8134.zobrist.nightly`;
    await withDesktopApp(work, async (app) => {
      await expectLibrary(app);
      await newBoard(app);
      await play(app, "e2", "e4", "e4");

      const session = `${directory}/boards.json`;
      await waitForSession(app, session, {
        boards: [{ game: "1. e4 *\n", place: [0], origin: null }],
        selected: 0,
      });
      const settled = readFileSync(session);
      // Recovery would move this file if another window tried to restore the session.
      writeFileSync(session, '{"boards":[');
      writeFileSync(`${directory}/files.json`, "[]");
      const entries = readdirSync(directory).sort();
      for (const display of [{}, { DISPLAY: "", WAYLAND_DISPLAY: "" }]) {
        const second = spawnSync(`${target}/debug/zobrist-app`, {
          env: {
            ...process.env,
            ZOBRIST_TEST_PROFILE_ROOT: work,
            XDG_DATA_HOME: work,
            XDG_CACHE_HOME: `${work}/cache`,
            ...display,
            TAURI_WEBDRIVER_PORT: String(await freePort()),
          },
          encoding: "utf8",
          timeout: 10_000,
          killSignal: "SIGKILL",
        });
        expect({ status: second.status, signal: second.signal }).toEqual({
          status: 1,
          signal: null,
        });
        expect(second.stderr).toBe("zobrist is already running.\n");
      }
      expect(readdirSync(directory).sort()).toEqual(entries);
      expect(readFileSync(`${directory}/boards.json`, "utf8")).toBe(
        '{"boards":[',
      );
      writeFileSync(session, settled);
      expect(readFileSync(`${directory}/files.json`, "utf8")).toBe("[]");
      expect(readFileSync(`${directory}/app.lock`)).toHaveLength(0);
      await withDesktopApp(`${work}/other`, expectLibrary);
      await expectMove(app, "e4");
      await captureWindow(app, "one-running-copy.png");
    });
    await withDesktopApp(
      work,
      async (app) => {
        await expect(tabs(app)).toBeElementsArrayOfSize(1);
        await expectText(() => selected(app), "New game");
        await expectMove(app, "e4");
        await expect(
          app.$('main hr[aria-label="Resize tile widths"]'),
        ).toHaveAttribute("aria-valuenow", "558");
        expect(Object.keys(await tiles(app))).toEqual(["Board", "Notation"]);
        await expect(tile("Board", app).$("cg-board")).toBeDisplayed();
        await expect(tile("Notation", app).$("ol [aria-current]")).toHaveText(
          "e4",
        );
      },
      {},
      "terminate process",
    );
    await withDesktopApp(work, async (app) => {
      await expect(app.$("header").$("aria/New board")).toBeDisplayed();
    });
  });

  it("opens the Library or the readable board and tells the player where the original session is kept", async () => {
    const directory = `${work}/io.github.echo8134.zobrist.nightly`;
    mkdirSync(directory);
    const session = `${directory}/boards.json`;
    const truncated = '{"boards":[';
    writeFileSync(session, truncated);
    const firstBackup = `${directory}/boards-recovery-1.json`;
    await withDesktopApp(work, async (app) => {
      await expectLibrary(app);
      await expect(app.$('[role="alert"]')).toHaveText(
        `Could not read the board session. The original file was kept at ${firstBackup}. Your PGN files are untouched. You can open a board and keep playing.`,
      );
      await newBoard(app);
      await expectText(() => selected(app), "New game");
    });
    expect(readFileSync(firstBackup, "utf8")).toBe(truncated);

    const mixed = JSON.stringify({
      boards: [
        { game: "1. e4 e5 2. e5 *\n", place: [], origin: null },
        { game: "1. d4 *\n", place: [0], origin: null },
        { game: "*\n", place: [0], origin: null },
      ],
      selected: 1,
    });
    writeFileSync(session, mixed);
    const secondBackup = `${directory}/boards-recovery-2.json`;
    await withDesktopApp(work, async (app) => {
      await expect(tabs(app)).toBeElementsArrayOfSize(1);
      await expectMove(app, "d4");
      await expect(app.$('[role="alert"]')).toHaveText(
        `2 boards could not be reopened. The original file was kept at ${secondBackup}. Your PGN files are untouched. You can open a board and keep playing.`,
      );
    });
    expect(readFileSync(firstBackup, "utf8")).toBe(truncated);
    expect(readFileSync(secondBackup, "utf8")).toBe(mixed);
  });

  it("restores settled games, the selected tab and a closed session after termination", async () => {
    const session = `${work}/io.github.echo8134.zobrist.nightly/boards.json`;
    const original = readFileSync(fixture);
    const held = original.subarray(original.lastIndexOf("[Event ")).toString();
    const boards = [
      {
        game: held.replace("Qh4# 0-1", "Qh4# {Final move} 0-1"),
        place: [0, 0, 0, 0],
        origin: { path: file, number: 2, held },
      },
      { game: "1. d4 d5 (1... Nf6) *\n", place: [0, 1], origin: null },
    ];
    await withDesktopApp(
      work,
      async (app) => {
        await openGameTwo(app, file, false);
        await waitForSession(app, session, {
          boards: [
            {
              game: held,
              place: [0, 0, 0, 0],
              origin: { path: file, number: 2, held },
            },
          ],
          selected: 0,
        });
        utimesSync(session, 1000, 1000);
        await comment(app).setValue("Final move");
        // Leave the field focused through two quiet periods to catch writes from typing.
        await app.pause(1000);
        expect(statSync(session).mtimeMs).toBe(1_000_000);
        await expect(selected(app).$("span:empty")).not.toExist();
        await app
          .$("main section[aria-label=Notation]")
          .$("button=Qh4#")
          .click();
        await expectLabel(() => selected(app), "Gamma - Delta, not saved");
        await openBoardWithVariation(app);
        await waitForSession(app, session, { boards, selected: 1 });
        // A normal quit would apply this draft when the comment field loses focus.
        await comment(app).setValue("Still typing");
        await expect(comment(app)).toBeFocused();
      },
      {},
      "terminate process",
    );

    await withDesktopApp(
      work,
      async (app) => {
        await expect(tabs(app)).toBeElementsArrayOfSize(2);
        expect(
          await tabs(app).map((tab) => tab.getAttribute("aria-label")),
        ).toEqual(["Gamma - Delta, not saved", "New game, not saved"]);
        await expectSelectedVariation(app);
        await showBoardTile("Comments", app);
        await expect(comment(app)).toHaveValue("");
        await captureWindow(app, "boards-after-crash.png");
        await app.$("header").$("button=Gamma - Delta").click();
        await showBoardTile("Comments", app);
        await expectMove(app, "Qh4#");
        await expect(comment(app)).toHaveValue("Final move");
        expect(readFileSync(file)).toEqual(original);
        await waitForSession(app, session, { boards, selected: 0 });
      },
      {},
      "terminate process",
    );

    await withDesktopApp(
      work,
      async (app) => {
        await expectText(() => selected(app), "Gamma - Delta");
        const header = app.$("header");
        for (const name of ["New game", "Gamma - Delta"]) {
          await header.$(`aria/Close ${name}`).click();
          await app
            .$('dialog[aria-labelledby="close-message"]')
            .$("button=Discard")
            .click();
        }
        await expectLibrary(app);
        await waitForSession(app, session, { boards: [], selected: null });
      },
      {},
      "terminate process",
    );

    await withDesktopApp(work, expectLibrary);
  });

  it("publishes one session for an applied comment and two moves on a controlled clock", async () => {
    const directory = `${work}/io.github.echo8134.zobrist.nightly`;
    mkdirSync(directory);
    const path = `${directory}/boards.json`;
    const held = "1. e4 e5 2. Nf3 *\n";
    writeFileSync(file, held);
    const origin = { path: file, number: 1, held };
    writeFileSync(
      path,
      JSON.stringify({
        boards: [{ game: held, place: [0], origin }],
        selected: 0,
      }),
    );
    const writes: unknown[] = [];
    const watcher = watch(directory, (event, name) => {
      if (event === "rename" && name === "boards.json")
        writes.push(JSON.parse(readFileSync(path, "utf8")));
    });
    try {
      await withDesktopApp(
        work,
        async (app) => {
          await expectMove(app, "e4");
          await showBoardTile("Comments", app);
          // The embedded driver has no BiDi clock command. Install WebdriverIO's bundled clock in this window.
          const webdriver = createRequire(
            import.meta.resolve("@wdio/globals"),
          ).resolve("webdriverio");
          const timers = readFileSync(
            resolve(dirname(webdriver), "../third_party/fake-timers.js"),
            "utf8",
          );
          await app.execute(
            timers +
              "\nFakeTimers(); window.boardClock = window.__wdio_sinon.install({ toFake: ['setTimeout', 'clearTimeout'] });",
          );
          const advance = (milliseconds: number) =>
            app
              .executeAsync(
                "const done = arguments[1]; window.boardClock.tickAsync(arguments[0]).then(() => done(true), error => done(String(error)));",
                milliseconds,
              )
              .then((result) => expect(result).toBe(true));

          await advance(1000);
          expect(writes).toEqual([]);
          await comment(app).setValue("Final move");
          await advance(1000);
          expect(writes).toEqual([]);

          await app.execute("document.activeElement.blur()");
          await expectLabel(() => selected(app), "New game, not saved");
          for (const move of ["e5", "Nf3"]) {
            await app
              .$("main section[aria-label=Notation] ol")
              .$(`button=${move}`)
              .click();
            await expectMove(app, move);
          }
          expect(writes).toEqual([]);
          await advance(1000);
          await app.waitUntil(() => writes.length > 0);
          const saved = {
            boards: [
              {
                game: "1. e4 {Final move} 1... e5 2. Nf3 *\n",
                place: [0, 0, 0],
                origin,
              },
            ],
            selected: 0,
          };
          expect(writes).toEqual([saved]);
          await advance(1000);
          await app
            .$("main section[aria-label=Notation] ol")
            .$("button=Nf3")
            .click();
          await advance(1000);
          expect(writes).toEqual([saved]);
        },
        {},
        "terminate process",
      );
    } finally {
      watcher.close();
    }
  });

  it("reopens the recovered board after an immediate termination", async () => {
    const directory = `${work}/io.github.echo8134.zobrist.nightly`;
    mkdirSync(directory);
    const original = JSON.stringify({
      boards: [
        { game: "1. d4 *\n", place: [0], origin: null },
        { game: "1. e4 e5 2. e5 *\n", place: [], origin: null },
      ],
      selected: 0,
    });
    writeFileSync(`${directory}/boards.json`, original);
    const backup = `${directory}/boards-recovery-1.json`;
    await withDesktopApp(
      work,
      async (app) => {
        await expectMove(app, "d4");
        await expect(app.$('[role="alert"]')).toHaveText(
          `1 board could not be reopened. The original file was kept at ${backup}. Your PGN files are untouched. You can open a board and keep playing.`,
        );
        expect(
          JSON.parse(readFileSync(`${directory}/boards.json`, "utf8")),
        ).toEqual({
          boards: [{ game: "1. d4 *\n", place: [0], origin: null }],
          selected: 0,
        });
      },
      {},
      "terminate process",
    );

    await withDesktopApp(work, async (app) => {
      await expect(tabs(app)).toBeElementsArrayOfSize(1);
      await expectMove(app, "d4");
      await expect(app.$('[role="alert"]')).not.toExist();
    });
    expect(readFileSync(backup, "utf8")).toBe(original);
  });

  it("restores all three boards, saves game two in place and remembers the last closed tab", async () => {
    await withDesktopApp(work, async (app) => {
      await expectLibrary(app);
      await openGameTwo(app, file, true);
      await addComment(app);
      await openBoardWithVariation(app);
    });

    const original = readFileSync(fixture);
    await withDesktopApp(work, async (app) => {
      await expect(tabs(app)).toBeElementsArrayOfSize(3);
      expect(await tabs(app).map((tab) => tab.getText())).toEqual([
        "Alpha - Beta",
        "Gamma - Delta",
        "New game",
      ]);
      expect(await tabs(app).map((tab) => tab.$$("span:empty").length)).toEqual(
        [0, 1, 1],
      );
      await expectSelectedVariation(app);
      expect(readFileSync(file)).toEqual(original);
      await captureWindow(app, "restored-boards.png");

      await app.$("header").$("button=Gamma - Delta").click();
      await showBoardTile("Comments", app);
      await expectMove(app, "Qh4#");
      await expect(comment(app)).toHaveValue("Final move");
      await boardAction("Save", app).click();
      await expect(selected(app).$("span:empty")).not.toExist();
      expect(readFileSync(file)).toEqual(
        Buffer.from(
          original.toString().replace("Qh4# 0-1", "Qh4# {Final move} 0-1"),
        ),
      );
      await app.$("nav").$("aria/Files").click();
      await app.$("main:not([hidden])").$("button=clean.pgn").click();
      await clickGameRow(app, "Gamma");
      await expectText(() => selected(app), "Gamma - Delta");
      await expect(tabs(app)).toBeElementsArrayOfSize(3);

      const header = app.$("header");
      await header.$("aria/Close New game").click();
      await app
        .$('dialog[aria-labelledby="close-message"]')
        .$("button=Discard")
        .click();
      await header.$("aria/Close Gamma - Delta").click();
      await header.$("aria/Close Alpha - Beta").click();
      await expect(tabs(app)).toBeElementsArrayOfSize(0);
    });

    await withDesktopApp(work, expectLibrary);
    await withDesktopApp(work, async (app) => {
      await expectLibrary(app);
      await newBoard(app);
      await expectText(() => selected(app), "New game");
    });
    await withDesktopApp(work, async (app) => {
      await expect(tabs(app)).toBeElementsArrayOfSize(1);
      await expectText(() => selected(app), "New game");
      await expect(selected(app).$("span:empty")).not.toExist();
      expect(await drawnBoard(app)).toEqual(startPositionWithWhiteAtBottom);
    });
  });

  it("keeps the unsaved comment and an outside edit to game two", async () => {
    await withDesktopApp(work, async (app) => {
      await expectLibrary(app);
      const blocked = `${work}/io.github.echo8134.zobrist.nightly/boards.json`;
      mkdirSync(blocked);
      await openGameTwo(app, file, false);
      await expect(app.$('[role="alert"]')).toHaveText(
        expect.stringContaining(
          "Could not save your latest board changes for restart.",
        ),
      );
      expect(await app.closeWindow()).toEqual(["main"]);
      await expect(app.$('[role="alert"]')).toHaveText(
        expect.stringContaining("Could not save your boards before quitting."),
      );
      await addComment(app);
      rmdirSync(blocked);
    });
    const outside = readFileSync(fixture, "utf8").replace(
      '[White "Gamma"]',
      '[White "Outside"]',
    );
    writeFileSync(file, outside);
    await withDesktopApp(work, async (app) => {
      await expectText(() => selected(app), "Gamma - Delta");
      await boardAction("Save", app).click();
      await expect(app.$('main:not([hidden]) > [role="alert"]')).toHaveText(
        "The file changed since this game was opened. Save it as a new game.",
      );
      expect(readFileSync(file, "utf8")).toBe(outside);
      await expectMove(app, "Qh4#");
      await showBoardTile("Comments", app);
      await expect(comment(app)).toHaveValue("Final move");
      await expect(selected(app).$("span:empty")).toExist();
    });
  });
});
