import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { chooseBoardTool, clickSquare, showBoardTile } from "./board";
import { withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { pick } from "./file-picker";
import { documentTab } from "./library";
import { expectRecent } from "./recent-files";
import { temporaryFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const game = '[White "Ada"]\n[Black "Bo"]\n[Result "1-0"]\n\n1. e4 1-0\n';

async function drop(
  app: WebdriverIO.Browser,
  paths: string[],
  refused = false,
) {
  await app.execute(
    'window.dispatchEvent(new CustomEvent("zobrist-file-drop", { detail: { paths: arguments[0] } }));',
    paths,
  );
  const path = paths[0] ?? "";
  if (!refused) {
    await expect(documentTab(app, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
  }
  await expect(app.$("main:not([hidden]) h1")).toHaveText(
    refused ? "Files" : basename(path),
  );
}

describe("dropping files on the window", () => {
  it("opens a PGN from the board or Files and explains each refused drop", async () => {
    using work = temporaryFolder();
    const club = join(work.path, "Club", "Final.PGN");
    const league = join(work.path, "League.pgn");
    const first = join(work.path, "A.pgn");
    const second = join(work.path, "B.pgn");
    const notes = join(work.path, "notes.txt");
    const archive = join(work.path, "Archive.pgn");
    const missing = join(work.path, "Missing.pgn");
    mkdirSync(join(work.path, "Club"));
    mkdirSync(archive);
    for (const path of [
      club,
      first,
      second,
      notes,
      join(archive, "game.pgn"),
      missing,
    ]) {
      writeFileSync(path, game);
    }
    writeFileSync(
      league,
      '[White "Lea"]\n[Black "Ivo"]\n[Result "0-1"]\n\n1. d4 0-1\n',
    );
    unlinkSync(missing);

    await withDesktopApp(join(work.path, "data"), async (app) => {
      const selection = () =>
        app.$('main:not([hidden]) section[aria-label="Selection"]');
      const collection = () =>
        app.$('main:not([hidden]) section[aria-label="Files and folders"]');
      const status = () => collection().$('[role="status"]');
      const tab = () => app.$('header [role="tab"][data-board-tab]');
      const move = () =>
        app.$(
          'main:not([hidden]) section[aria-label=Notation] ol [aria-current="true"]',
        );
      const showFiles = () => app.$("nav").$("aria/Files").click();

      async function expectSelection(
        path: string,
        white: string,
        black: string,
        result: string,
      ) {
        await expect(documentTab(app, path)).toHaveAttribute(
          "aria-selected",
          "true",
        );
        await expect(selection().$("h1")).toHaveText(basename(path));
        await expect(selection().$(`p=${path}`)).toBeDisplayed();
        await expect(selection().$$("tbody tr")).toBeElementsArrayOfSize(1);
        expect(
          await selection()
            .$$("tbody td")
            .map((cell) => cell.getText()),
        ).toEqual(["1", white, black, result, "?", "?"]);
      }

      async function expectBothFiles() {
        await expect(
          collection().$$("ul button[title]"),
        ).toBeElementsArrayOfSize(2);
        for (const path of [club, league]) {
          await expect(
            collection().$(`button[title="${path}"] span:first-of-type`),
          ).toHaveText(basename(path));
        }
      }

      await app.$("header").$("aria/New board").click();
      await showBoardTile("Comments", app);
      const board = app.$("main[data-game]:not([hidden]) cg-board");
      await expect(board).toBeDisplayed();
      await clickSquare("e2", app);
      await clickSquare("e4", app);
      await expectText(() => move(), "e4");
      await expect(tab()).toHaveAttribute("aria-label", "New game, not saved");
      const comment = () =>
        app
          .$("main:not([hidden]) section[aria-label=Comments]")
          .$("aria/Comment");
      await comment().setValue("Take the centre");
      await expect(comment()).toBeFocused();
      await drop(app, [club]);
      await expectSelection(club, "Ada", "Bo", "1-0");
      mkdirSync(screenshots, { recursive: true });
      const picture = await app.saveScreenshot(
        join(screenshots, "drop-pgn.png"),
      );
      expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);
      await tab().click();
      await expectText(() => move(), "e4");
      await expect(
        app
          .$("main:not([hidden]) section[aria-label=Notation] ol")
          .$("span=Take the centre"),
      ).toBeDisplayed();
      await expect(comment()).toHaveValue("Take the centre");
      await expect(tab()).toHaveAttribute("aria-label", "New game, not saved");

      await showFiles();
      await pick("File", league, app);
      await expectSelection(league, "Lea", "Ivo", "0-1");
      await showFiles();
      await drop(app, [club]);
      await expectSelection(club, "Ada", "Bo", "1-0");
      await showFiles();
      await expectBothFiles();
      await expectRecent(app, [club, league]);

      for (const { paths, message } of [
        { paths: [first, second], message: "Drop one PGN file at a time." },
        { paths: [first, notes], message: "Drop one PGN file at a time." },
        { paths: [notes], message: "Drop a file with the .pgn extension." },
      ]) {
        await drop(app, paths, true);
        await expect(status()).toHaveText(message);
        await expectBothFiles();
        await documentTab(app, club).click();
        await expectSelection(club, "Ada", "Bo", "1-0");
        await showFiles();
        await expectRecent(app, [club, league]);
      }

      await drop(app, [missing], true);
      await expect(status()).toHaveText(
        "This file cannot be opened. No such file or directory (os error 2)",
      );
      await expectBothFiles();
      await showFiles();
      await expectRecent(app, [club, league]);
      await drop(app, [league]);
      await expectSelection(league, "Lea", "Ivo", "0-1");
      await showFiles();
      await expect(status()).not.toExist();
      await expectRecent(app, [league, club]);

      // A folder opens too, even one with the name of a PGN file.
      await drop(app, [archive]);
      await expect(
        selection().$(`button[title="${join(archive, "game.pgn")}"]`),
      ).toBeDisplayed();
      await showFiles();
      await expect(
        collection().$(`button[title="${archive}"]`),
      ).toBeDisplayed();
      await expect(status()).not.toExist();
    });
  }).timeout(90_000);

  it("keeps the player name being edited when a PGN is dropped", async () => {
    using work = temporaryFolder();
    const club = join(work.path, "Club.pgn");
    writeFileSync(club, game);
    await withDesktopApp(join(work.path, "data"), async (app) => {
      await app.$("header").$("aria/New board").click();
      await chooseBoardTool("Game", "Edit game data…", app);
      const form = () => app.$("dialog:modal form");
      await form().$("aria/Black").setValue("Bo");
      await form().$("aria/White").setValue("Ada");
      await expect(form().$("aria/White")).toBeFocused();
      await drop(app, [club]);
      await app.$('header [role="tab"][data-board-tab]').click();
      await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
        "Ada - Bo",
      );
      await expect(form()).not.toExist();
      await chooseBoardTool("Game", "Edit game data…", app);
      await expect(form().$("aria/White")).toHaveValue("Ada");
    });
  });

  it("keeps opening the selected file when a drop is refused", async () => {
    using work = temporaryFolder();
    const club = join(work.path, "Club.pgn");
    const league = join(work.path, "League.pgn");
    writeFileSync(club, game);
    writeFileSync(league, "");
    await withDesktopApp(join(work.path, "data"), async (app) => {
      for (const path of [club, league]) {
        await drop(app, [path]);
        await expect(
          app.$('main:not([hidden]) section[aria-label="Selection"] h1'),
        ).toHaveText(basename(path));
      }
      await app.$("nav").$("aria/Files").click();
      const clubEntry = await app
        .$('section[aria-label="Files and folders"]')
        .$(`button[title="${club}"]`);
      // Deliver both actions in one turn, before the window can receive the read's answer.
      await app.execute(
        `
        arguments[0].click();
        window.dispatchEvent(new CustomEvent("zobrist-file-drop", {detail: {paths: arguments[1]}}));
      `,
        clubEntry,
        [club, league],
      );
      await expect(
        app.$(
          'main:not([hidden]) section[aria-label="Files and folders"] [role="status"]',
        ),
      ).toHaveText("Drop one PGN file at a time.");
      await documentTab(app, club).click();
      const selection = app.$(
        'main:not([hidden]) section[aria-label="Selection"]',
      );
      await expect(selection.$("h1")).toHaveText("Club.pgn");
      await expect(selection.$("td=Ada")).toBeDisplayed();
      await app.$("nav").$("aria/Files").click();
      await expectRecent(app, [club, league]);
    });
  });
});
