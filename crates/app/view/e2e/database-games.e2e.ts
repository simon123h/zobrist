import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@wdio/globals";
import { chooseBoardTool, play } from "./board";
import {
  expectNumbers,
  importFixture,
  root,
  shareCollections,
  table,
} from "./collection-games";
import { visitPage } from "./desktop-session";
import { expectText } from "./expect-text";
import { answerNextPicker, importPgn, pick } from "./file-picker";
import {
  allCollections,
  closeUses,
  documentTab,
  expectCollectionsReady,
  expectFilePickerReady,
  expectSelectedCollection,
  listCollections,
} from "./library";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { boardAction, tile } from "./tiles";

function field(app: WebdriverIO.Browser, label: string) {
  return app.$(
    `//main[not(@hidden)]//label[normalize-space(text())="${label}"]/*[self::input or self::select]`,
  );
}

const filterButton = (app: WebdriverIO.Browser) =>
  app.$("main:not([hidden])").$("button*=Filter");

async function showFilters(app: WebdriverIO.Browser) {
  await filterButton(app).click();
  await expect(field(app, "Player")).toBeFocused();
}

const showGames = (app: WebdriverIO.Browser) =>
  app.$('dialog:modal button[type="submit"][form]');

async function applyFilters(app: WebdriverIO.Browser, games: string) {
  await expect(showGames(app)).toHaveText(games);
  await showGames(app).click();
  await expect(app.$("dialog:modal")).not.toExist();
}

const searchesAndFilters = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) fieldset[aria-label="Searches and filters"]');

describe("games in a collection", () => {
  let directory: string;
  let browse: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "zobrist-games-"));
    browse = join(directory, "Browse.zobrist");
  });
  afterEach(() => removeFolder(directory));

  const onCollection = (check: (app: WebdriverIO.Browser) => Promise<void>) =>
    importFixture(directory, browse, check);
  const onSharedCollection = shareCollections(false);
  // Two tests add long lists, which the others must not find in Files.
  const besideLists = shareCollections(false);

  it("highlights the whole collection row without opening it", async () => {
    await onSharedCollection(async (app, browse) => {
      await allCollections(app);
      const row = app.$('section[aria-label="General"] li');
      await expect(row.$$("button")).toBeElementsArrayOfSize(3);
      for (const button of await row.$$("button")) {
        const point = await app.execute(
          `const { x, y, width, height } = arguments[0].getBoundingClientRect();
           return [screenX + Math.floor(x + width / 2), screenY + Math.floor(y + height / 2)].join(" ");`,
          button,
        );
        nativePointer("move", ...String(point).split(" "));
        await app.waitUntil(() =>
          app.execute<boolean, [WebdriverIO.Element]>(
            'return arguments[0].matches(":hover")',
            button,
          ),
        );
        expect((await row.getCSSProperty("background-color")).parsed.hex).toBe(
          "#203e38",
        );
        expect(
          await app.execute(
            "return getComputedStyle(arguments[0]).backgroundColor",
            button,
          ),
        ).toBe("rgba(0, 0, 0, 0)");
      }
      await expect(documentTab(app, browse)).toHaveAttribute(
        "aria-selected",
        "false",
      );
      await expect(row.$("aria/Favourite Browse.zobrist")).toHaveAttribute(
        "aria-pressed",
        "false",
      );
      await expect(row.$("aria/Manage Browse.zobrist")).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    });
  });

  it("saves a game back into its place in the database and asks only for a new one", async () => {
    await onCollection(async (app) => {
      const tabs = () => app.$$('header [role="tab"][data-board-tab]');
      const shown = () =>
        app.$('header [role="tab"][data-board-tab][aria-selected="true"]');
      const dot = () => shown().$("span:empty");
      const cell = (row: number, column: number) =>
        app.$(`${table} tbody tr:nth-child(${row}) td:nth-child(${column})`);
      const openRow = async (row: number) => {
        const open = await tabs().length;
        await documentTab(app, browse).click();
        await nativeClick(app, cell(row, 2), "double");
        await expect(tabs()).toBeElementsArrayOfSize(open + 1);
        await expect(shown()).toExist();
      };
      const dialog = () => app.$("dialog:modal");
      const rename = async (white: string) => {
        await chooseBoardTool("Game", "Edit game data…", app);
        await dialog().$("aria/White").setValue(white);
        await dialog().$("button=Close").click();
        await expect(dialog()).not.toExist();
        await expect(dot()).toExist();
      };
      const notSaved = () => app.$('main:not([hidden]) > [role="alert"]');

      // Two boards with the same game.
      await openRow(2);
      await openRow(2);
      await expect(boardAction("Save", app)).toBeDisabled();
      await rename("Renamed");
      await app.keys(["Control", "s"]);
      await expect(dot()).not.toExist();
      await expect(dialog()).not.toExist();
      await expect(notSaved()).not.toExist();
      await expect(boardAction("Save", app)).toBeDisabled();
      await documentTab(app, browse).click();
      await expect(cell(2, 2)).toHaveText("Renamed");
      await expectNumbers(app, [1, 2, 3, 4]);

      // The other board still has the game as it was before.
      const saved = readFileSync(browse);
      await app.$('header [role="tab"][data-board-tab]').click();
      await rename("Too late");
      await boardAction("Save", app).click();
      await expect(notSaved()).toHaveText(
        "The file changed since this game was opened. Save it as a new game.",
      );
      await expect(dot()).toExist();
      expect(readFileSync(browse)).toEqual(saved);

      const copy = join(directory, "copy.pgn");
      await chooseBoardTool("Game", "Save as new game", app);
      await expect(dialog().$("h2")).toHaveText("Save game");
      await answerNextPicker("PickPgnPath", copy, app);
      await dialog().$("button=New PGN…").click();
      await dialog().$("aria/Save").click();
      await expect(dialog()).not.toExist();
      expect(readFileSync(copy, "utf8")).toContain('[White "Too late"]');
      expect(readFileSync(browse)).toEqual(saved);

      // Save in the question before a board closes needs no destination either.
      await openRow(3);
      await rename("Closed");
      await shown().$("..").$('[aria-label^="Close "]').click();
      await dialog().$("button=Save").click();
      await expect(tabs()).toBeElementsArrayOfSize(2);
      await expect(dialog()).not.toExist();
      await documentTab(app, browse).click();
      await expect(cell(3, 2)).toHaveText("Closed");
      await expectNumbers(app, [1, 2, 3, 4]);
    });
  }).timeout(60_000);

  it("puts a starred database first in its group and remembers it after quitting", async () => {
    const profile = join(
      directory,
      "data",
      "io.github.echo8134.zobrist.nightly",
    );
    mkdirSync(profile, { recursive: true });
    const names = ["Club", "League", "Open"];
    const paths = names.map((name) => join(directory, `${name}.zobrist`));
    for (const path of paths)
      writeFileSync(
        path,
        readFileSync(join(root, "crates/store/tests/fixtures/clean.zobrist")),
      );
    writeFileSync(join(profile, "databases.json"), JSON.stringify(paths));
    const listed = (app: WebdriverIO.Browser) =>
      app.execute(
        `return Array.from(document.querySelectorAll('section[aria-label="General"] li > button:first-child span'), (name) => name.textContent);`,
      );
    const expectListed = (app: WebdriverIO.Browser, expected: string[]) =>
      app.waitUntil(
        async () => String(await listed(app)) === String(expected),
        { timeoutMsg: `Expected the databases ${expected}` },
      );
    await visitPage(directory, "Files", async (app) => {
      await expectListed(app, ["Club", "League", "Open"]);
      await app.$("aria/Favourite Open.zobrist").click();
      await expectListed(app, ["Open", "Club", "League"]);
    });
    await visitPage(directory, "Files", async (app) => {
      await expectListed(app, ["Open", "Club", "League"]);
      const star = app.$("aria/Favourite Open.zobrist");
      await expect(star).toHaveAttribute("aria-pressed", "true");
      await star.click();
      await expectListed(app, ["Club", "League", "Open"]);
    });
  });

  it("reveals the chosen collection from either menu without opening it", async () => {
    const profile = join(
      directory,
      "data",
      "io.github.echo8134.zobrist.nightly",
    );
    mkdirSync(profile, { recursive: true });
    const first = join(directory, "First & second");
    const second = join(directory, "Other, folder");
    function create(folder: string) {
      mkdirSync(folder);
      const path = join(folder, "Club.zobrist");
      writeFileSync(
        path,
        readFileSync(join(root, "crates/store/tests/fixtures/clean.zobrist")),
      );
      return path;
    }
    const paths = [create(first), create(second)] as const;
    writeFileSync(join(profile, "databases.json"), JSON.stringify(paths));
    const { PATH } = process.env;
    const opener = join(directory, "xdg-open");
    const log = join(directory, "locations");
    writeFileSync(log, "");
    writeFileSync(opener, '#!/bin/sh\nprintf "%s\\n" "$@" >> "$LOCATIONS"\n', {
      mode: 0o700,
    });
    await visitPage(
      directory,
      "Files",
      async (app) => {
        const firstRow = app.$('section[aria-label="General"] li:first-child');
        const secondRow = app.$(
          'section[aria-label="General"] li:nth-child(2)',
        );
        await expect(
          app.$$('section[aria-label="General"] li'),
        ).toBeElementsArrayOfSize(2);
        for (const [row, path] of [
          [firstRow, paths[0]],
          [secondRow, paths[1]],
        ] as const) {
          for (const action of ["Favourite", "Manage"])
            await expect(row.$(`aria/${action} Club.zobrist`)).toHaveAttribute(
              "aria-description",
              path,
            );
        }
        const reveal = () =>
          app
            .$('[role="menu"][aria-label="Manage database"]')
            .$("button=Show in file manager");
        const locations = () => readFileSync(log, "utf8");
        await expect(firstRow.$("small")).toHaveText(paths[0]);
        await expect(secondRow.$("small")).toHaveText(paths[1]);
        await nativeClick(app, secondRow.$("aria/Club.zobrist"), "right");
        await nativeClick(app, reveal());
        await app.waitUntil(() => locations() === `${second}\n`);
        await firstRow.$("aria/Manage Club.zobrist").click();
        await nativeClick(app, reveal());
        await app.waitUntil(() => locations() === `${second}\n${first}\n`);
        await expect(firstRow.$("aria/Manage Club.zobrist")).toBeFocused();
        renameSync(paths[0], browse);
        await firstRow.$("aria/Manage Club.zobrist").click();
        await nativeClick(app, reveal());
        await expect(app.$('main:not([hidden]) span[role="alert"]')).toHaveText(
          "File unavailable. Check whether it was moved or deleted.",
        );
        expect(locations()).toBe(`${second}\n${first}\n`);
        await expect(app.$$('header [role="tab"]')).toBeElementsArrayOfSize(1);
      },
      { PATH: `${directory}:${PATH}`, LOCATIONS: log },
    );
  });

  it("opens a collection from its role and restores its saved filters and sort after quitting", async () => {
    await onCollection(async (app) => {
      await listCollections(app);
      const general = app.$('section[aria-label="General"]');
      const entry = general.$("aria/Browse.zobrist");
      expect(await entry.getAttribute("title")).toBeNull();
      await expect(entry).toHaveAttribute("aria-description", browse);
      await general.$("aria/Manage Browse.zobrist").click();
      await app
        .$('[role="menu"][aria-label="Manage database"]')
        .$("aria/Use as")
        .click();
      const roles = app.$('[role="menu"][aria-label="Use as"]');
      await expect(roles.$("aria/General")).toHaveAttribute(
        "aria-checked",
        "true",
      );
      const white = roles.$(
        '[role="menuitemcheckbox"][aria-label="White repertoire"]',
      );
      await expect(white).toHaveAttribute("aria-checked", "false");
      await white.click();
      await expect(white).toHaveAttribute("aria-checked", "true");
      await closeUses(app);
      const group = app.$('section[aria-label="White repertoire"]');
      await expect(group.$("h2 span")).toHaveText("1");
      await expect(general).not.toExist();
      await group.$("aria/Browse.zobrist").click();
      await expectSelectedCollection(app, browse);
      await showFilters(app);
      await field(app, "White").setValue("Ada");
      await applyFilters(app, "Show 2 games");
      await expectNumbers(app, [1, 4]);
      const byBlack = app.$(table).$("aria/Black");
      await byBlack.click();
      await expect(app.$(table)).toHaveAttribute("aria-busy", "false");
      await expect(
        app.$(`${table} th[aria-sort="ascending"] button`),
      ).toHaveAttribute("aria-label", "Black");
      await byBlack.click();
      await expectNumbers(app, [4, 1]);
      await showFilters(app);
      const dialog = app.$("dialog:modal");
      await dialog.$("button=Save search…").click();
      await expect(field(app, "Search name")).toBeFocused();
      await field(app, "Search name").setValue("Ada as White");
      // The filters stay editable beside the name.
      await field(app, "Black").click();
      await app.keys("Dan");
      await expect(field(app, "Black")).toHaveValue("Dan");
      await expect(field(app, "Search name")).toHaveValue("Ada as White");
      await field(app, "Black").click();
      await app.keys(["Backspace", "Backspace", "Backspace"]);
      await expect(field(app, "Black")).toHaveValue("");
      await dialog.$("button=Save filters and sort").click();
      await expect(dialog.$("button=Ada as White")).toBeDisplayed();
      await dialog.$("button=Cancel").click();
      await app.$("main:not([hidden])").$("aria/Clear filters").click();
      await expectNumbers(app, [4, 3, 1, 2]);
    });
    await visitPage(directory, "Files", async (app) => {
      const group = app.$('section[aria-label="White repertoire"]');
      await expect(group.$("aria/Browse.zobrist")).toBeEnabled();
      await group.$("aria/Browse.zobrist").click();
      await expectNumbers(app, [1, 2, 3, 4]);
      await searchesAndFilters(app).$("button=Ada as White").click();
      await expect(
        searchesAndFilters(app).$("aria/Remove filter White: Ada"),
      ).toBeDisplayed();
      await expect(app.$(table)).toHaveAttribute("aria-busy", "false");
      await expect(
        app.$(`${table} th[aria-sort="descending"] button`),
      ).toHaveAttribute("aria-label", "Black");
      await expectNumbers(app, [4, 1]);
      await showFilters(app);
      await expect(field(app, "White")).toHaveValue("Ada");
      await expect(field(app, "Black")).toHaveValue("");
      await app.$("aria/Remove saved search Ada as White").click();
      await expect(
        app.$("main:not([hidden])").$("button=Ada as White"),
      ).not.toExist();
      await app.keys("Escape");
      await expectNumbers(app, [4, 1]);
    });
  }).timeout(60_000);

  it("previews comments and variations without editing a board and opens the game in the filtered sequence", async () => {
    await onSharedCollection(async (app, browse) => {
      const original = readFileSync(browse);
      await app.$("header").$("aria/New board").click();
      await play(app, "e2", "e4", "e4");
      await documentTab(app, browse).click();
      await expectSelectedCollection(app, browse);
      await showFilters(app);
      await field(app, "Event").setValue("Harbor");
      await applyFilters(app, "Show 2 games");
      await expectNumbers(app, [1, 2]);
      await app.$(table).$("aria/Preview game 2").click();
      const preview = app.$(
        'main:not([hidden]) aside[aria-label="Game preview"]',
      );
      await expect(app.$("dialog[open]")).not.toExist();
      await expect(app.$(table)).toBeDisplayed();
      await expect(preview.$("h2")).toHaveText("Cora – Ada");
      await expect(preview.$("cg-board")).toBeDisplayed();
      const text = preview.$('nav[aria-label="Game notation"]');
      const current = () => text.$('button[aria-current="true"]');
      const move = (san: string) => text.$(`button=${san}`);
      // The board draws a frame after the notation.
      const expectBlackPiece = (role: string, square: string) =>
        app.waitUntil(
          async () =>
            app.execute<boolean, [WebdriverIO.Element, string, string]>(
              `return [...arguments[0].querySelectorAll("cg-board piece.black." + arguments[1])]
                 .some((piece) => piece.cgKey === arguments[2]);`,
              await preview.getElement(),
              role,
              square,
            ),
          { timeoutMsg: `Expected a black ${role} on ${square}` },
        );
      await expect(move("d4")).toBeDisplayed();
      await expect(current()).not.toExist();
      expect(await text.$$("button").map((button) => button.getText())).toEqual(
        ["d4", "d5", "Nf6", "c4"],
      );
      await expect(text.$('[role="note"]')).toHaveText("Main reply.");
      await expect(text).toHaveText(/0–1$/);
      await expect(preview.$("button*=Start")).not.toExist();
      await expect(preview.$("button*=Open")).not.toExist();
      await move("Nf6").click();
      await expectText(() => current(), "Nf6");
      await expectBlackPiece("knight", "f6");
      await app.keys("End");
      await expectText(() => current(), "Nf6");
      await app.keys("ArrowLeft");
      await expectText(() => current(), "d4");
      await app.keys("ArrowRight");
      await expectText(() => current(), "d5");
      await expectBlackPiece("pawn", "d5");
      await expectBlackPiece("knight", "g8");
      await app.keys("End");
      await expectText(() => current(), "c4");
      await app.keys("Home");
      await expect(current()).not.toExist();
      nativeKey("tab");
      await app.waitUntil(() => move("Nf6").isFocused());
      nativeKey("enter");
      await expectText(() => current(), "Nf6");
      await expectBlackPiece("knight", "f6");
      await expect(
        app.$$('header [role="tab"][data-board-tab]'),
      ).toBeElementsArrayOfSize(1);
      await app.$(table).$("aria/Preview game 2").click();
      await app.keys("Enter");
      await expect(preview).not.toExist();
      await expect(
        app.$$('header [role="tab"][data-board-tab]'),
      ).toBeElementsArrayOfSize(2);
      await expectText(
        () =>
          app.$('header [role="tab"][data-board-tab][aria-selected="true"]'),
        "Cora - Ada",
      );
      const active = () =>
        tile("Notation", app).$('ol button[aria-current="true"]');
      await expect(active()).not.toExist();
      await expect(app.$("aria/Previous game")).toBeEnabled();
      await expect(app.$("aria/Next game")).toBeDisabled();
      await app
        .$('header [role="tab"][data-board-tab][aria-selected="false"]')
        .click();
      await expectText(() => active(), "e4");
      expect(readFileSync(browse)).toEqual(original);
    });
  });

  it("marks the last move and shows the drawings of the annotations on the framed preview board", async () => {
    const pgn = join(directory, "Drawings.pgn");
    writeFileSync(
      pgn,
      '[White "Ada"]\n[Black "Ben"]\n\n{[%csl Gd5]} 1. e4 {[%cal Gd2d4][%csl Re5]} e5 *\n',
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, pgn, browse);
      await app.$("main:not([hidden])").$("button=Browse.zobrist").click();
      await expectNumbers(app, [1]);
      await app.$(table).$("aria/Preview game 1").click();
      const preview = app.$(
        'main:not([hidden]) aside[aria-label="Game preview"]',
      );
      await expect(preview.$("cg-board")).toBeDisplayed();
      const board = preview.$('section[aria-label="Preview board"]');
      const expectMarked = (lastMove: string[], drawings: string[]) =>
        app.waitUntil(
          async () =>
            isDeepStrictEqual(
              await app.execute<string[][], [WebdriverIO.Element]>(
                `const board = arguments[0];
                 return [
                   [...board.querySelectorAll("square.last-move")].map((square) => square.cgKey).sort(),
                   [...board.querySelectorAll(".cg-shapes g > g")].map((shape) => shape.firstElementChild.tagName).sort(),
                 ];`,
                await board.getElement(),
              ),
              [lastMove, drawings],
            ),
          { timeoutMsg: `Expected ${lastMove} and ${drawings} on the board` },
        );
      await expectMarked([], ["circle"]);
      const move = (san: string) =>
        preview.$('nav[aria-label="Game notation"]').$(`button=${san}`);
      await move("e4").click();
      await expectMarked(["e2", "e4"], ["circle", "line"]);
      await move("e5").click();
      await expectMarked(["e5", "e7"], []);
      const squares = await preview.$("cg-board").getLocation();
      const { width, height } = await preview.$("cg-board").getSize();
      expect(height).toBe(width);
      expect(await board.$("coords.ranks").getLocation("x")).toBeLessThan(
        squares.x,
      );
      expect(
        await board.$("coords.files").getLocation("y"),
      ).toBeGreaterThanOrEqual(squares.y + height);

      // The board that Zobrist draws itself shows the same.
      await app.$("nav").$("aria/Settings").click();
      const tryNewBoard = app.$(
        '//main[not(@hidden)]//label[normalize-space()="Try the new board"]/input',
      );
      await tryNewBoard.click();
      await app.$("header").$("aria/Browse").click();
      const field = preview.$("[data-chessboard=white]");
      await expect(field).toBeDisplayed();
      const expectDrawn = (lastMove: string[], drawings: string[]) =>
        app.waitUntil(
          async () =>
            isDeepStrictEqual(
              await app.execute<string[][], [WebdriverIO.Element]>(
                `const read = (attribute) => [...arguments[0].querySelectorAll("[data-" + attribute + "]")];
                 return [
                   read("mark").map((mark) => mark.dataset.square).sort(),
                   read("drawing").map((drawing) => drawing.dataset.drawing).sort(),
                 ];`,
                await field.getElement(),
              ),
              [lastMove, drawings],
            ),
          { timeoutMsg: `Expected ${lastMove} and ${drawings} on the board` },
        );
      await expectDrawn(["e5", "e7"], []);
      await move("e4").click();
      await expectDrawn(["e2", "e4"], ["green d2-d4", "red e5"]);
      const place = await field.getLocation();
      const size = await field.getSize();
      expect(size.width % 8).toBe(0);
      expect(size.height).toBe(size.width);
      expect(
        await field.$("[data-coordinates=ranks]").getLocation("x"),
      ).toBeLessThan(place.x);
      expect(
        await field.$("[data-coordinates=files]").getLocation("y"),
      ).toBeGreaterThanOrEqual(place.y + size.height);
    });
  });

  it("browses and selects rows without opening a board or moving the preview to the front", async () => {
    await onSharedCollection(async (app, _browse) => {
      const title = app.$(
        'main:not([hidden]) aside[aria-label="Game preview"] h2',
      );
      const rows = () => app.$$(`${table} tbody tr[aria-selected="true"]`);
      const eventCell = app.$(`${table} tbody tr td:last-child`);
      const origin = await eventCell.getLocation();
      await eventCell.click();
      await expect(title).toHaveText("Ada – Ben");
      expect(await eventCell.getLocation()).toEqual(origin);
      await app.keys("ArrowDown");
      await expect(title).toHaveText("Cora – Ada");
      await expect(rows()).toBeElementsArrayOfSize(1);
      await app.execute(
        `document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("click", {bubbles:true, shiftKey:true}))`,
        `${table} tbody tr:nth-child(4)`,
      );
      await expect(rows()).toBeElementsArrayOfSize(3);
      await app.execute(
        `document.querySelector(arguments[0]).dispatchEvent(new MouseEvent("click", {bubbles:true, ctrlKey:true}))`,
        `${table} tbody tr:nth-child(3)`,
      );
      await expect(rows()).toBeElementsArrayOfSize(2);
      const actions = app.$("main:not([hidden])").$("button=Actions");
      await actions.click();
      const actionMenu = app.$('[role="menu"][aria-label="Actions"]');
      await expect(actionMenu.$("aria/Copy selected rows")).toBeEnabled();
      await app.keys("Escape");
      await expect(actionMenu).not.toExist();
      await expect(actions).toBeFocused();
      await expect(app.$("dialog[open]")).not.toExist();
      await expect(app.$("header [data-board-tab]")).not.toExist();
      await app.$("aria/Close preview").click();
      await expect(title).not.toExist();
      await expect(rows()).toBeElementsArrayOfSize(2);
      const toggle = app.$("aria/Show preview");
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await toggle.click();
      await expect(title).toExist();
      const end = () => app.$("aria/End of line (End)");
      await expect(end()).toBeEnabled();
      // Only a real click moves the focus into the preview, where the arrow keys are read.
      await nativeClick(app, end());
      // Real input arrives after the call returns. The button is disabled once the last position shows.
      await expect(end()).toBeDisabled();
      const line =
        'main:not([hidden]) aside[aria-label="Game preview"] nav[aria-label="Game notation"]';
      // A kept element stays the same move button, so every check looks the current step up again.
      const step = () => app.$(`${line} button[aria-current="true"]`);
      await expectText(() => step(), "c4");
      await app.keys("ArrowLeft");
      await expect(step()).not.toExist();
      await app.keys("ArrowRight");
      await expectText(() => step(), "c4");
    });
  });

  it("chooses columns in a menu at the cursor that stays open and inside the window", async () => {
    await onSharedCollection(async (app) => {
      const menu = () => app.$('[role="menu"][aria-label="Game columns"]');
      const item = (name: string) =>
        menu().$(`[role="menuitemcheckbox"][aria-label="${name}"]`);
      const expectHeadings = (expected: string[]) =>
        app.waitUntil(async () =>
          isDeepStrictEqual(
            await app.execute<string[], [string]>(
              `return Array.from(document.querySelectorAll(arguments[0]), cell => cell.textContent)`,
              `${table} thead th`,
            ),
            expected,
          ),
        );
      const corners = async () => {
        const measured = await app.execute(
          `const { left, top, right, bottom } = document.querySelector(arguments[0]).getBoundingClientRect();
           return [window.lastRightClick.clientX, window.lastRightClick.clientY, left, top, innerWidth - right, innerHeight - bottom].map(Math.round).join(" ");`,
          '[role="menu"][aria-label="Game columns"]',
        );
        return String(measured).split(" ").map(Number);
      };
      const rightClick = async (heading: string) => {
        await app.execute(
          `window.addEventListener("contextmenu", event => { window.lastRightClick = event; }, { capture: true, once: true });`,
        );
        await nativeClick(app, app.$(table).$(`aria/${heading}`), "right");
        await expect(menu()).toBeDisplayed();
      };

      await rightClick("White");
      const [x, y, left, top] = await corners();
      expect([left, top]).toEqual([x, y]);
      expect(
        await menu()
          .$$("button")
          .map((entry) => entry.getAttribute("aria-label")),
      ).toEqual([
        "#",
        "White",
        "Black",
        "Result",
        "Date",
        "Event",
        "ECO",
        "White Elo",
        "Black Elo",
      ]);
      await expect(item("#")).toBeDisabled();
      await nativeClick(app, item("White"));
      await expect(item("White")).toHaveAttribute("aria-checked", "false");
      await nativeClick(app, item("ECO"));
      await expect(item("ECO")).toHaveAttribute("aria-checked", "true");
      await expectHeadings(["#▴", "Black", "Result", "Date", "Event", "ECO"]);
      await app.keys("Escape");
      await expect(menu()).not.toExist();
      await expect(app.$("aria/Choose game columns")).toBeFocused();

      await app.setWindowSize(1280, 300);
      await rightClick("Date");
      const [, cursor = 0, ...edges] = await corners();
      expect(Math.min(...edges)).toBeGreaterThanOrEqual(0);
      expect(edges[1]).toBeLessThan(cursor);
      await app.keys("Escape");
      await app.setWindowSize(1280, 720);

      await nativeClick(app, app.$("aria/Choose game columns"));
      await nativeClick(app, item("White"));
      await nativeClick(app, item("ECO"));
      await expectHeadings(["#▴", "White", "Black", "Result", "Date", "Event"]);
      await nativeClick(app, app.$(table).$("aria/Preview game 2"));
      await expect(menu()).not.toExist();
    });
  });

  it("copies, exports and trains with only the selected games in the order of the list", async () => {
    const second = `[Event "Harbor Open"]
[Date "2025.03.02"]
[White "Cora"]
[Black "Ada"]
[Result "0-1"]
[Annotator "Dan"]

1. d4 d5 {Main reply.} (1... Nf6 $1 {Knight out.}) 2. c4 0-1
`;
    const third = `[White "Ben"]
[Black "Cora"]
[Result "1/2-1/2"]

1. Nf3 Nf6 1/2-1/2
`;
    const fifth = `[White "Eve"]
[Black "Finn"]
[Result "*"]

1. f4 *
`;
    const source = join(directory, "Five.pgn");
    writeFileSync(
      source,
      [
        '[White "Ada"]\n[Black "Ben"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n',
        second,
        third,
        '[White "Ada"]\n[Black "Dan"]\n[Result "*"]\n\n1. c4 *\n',
        fifth,
      ].join("\n"),
    );
    const exported = join(directory, "Two.pgn");
    const drill = join(directory, "Drill.zobrist");

    async function expectAnnotatedGame(app: WebdriverIO.Browser) {
      const notation = tile("Notation", app);
      await expect(notation.$("span=Main reply.")).toBeDisplayed();
      await expect(notation.$("ol ol button")).toHaveText(/^Nf6/);
      await expect(notation.$("span=Knight out.")).toBeDisplayed();
    }

    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      const original = readFileSync(browse);
      await app.$(table).$("aria/Number").click();
      await expectNumbers(app, [5, 4, 3, 2, 1]);

      const game = (number: number) =>
        app.$(table).$(`aria/Preview game ${number}`);
      async function click(
        number: number,
        keys: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
      ) {
        await app.execute(
          `arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...arguments[1] }));`,
          await game(number).getElement(),
          keys,
        );
      }
      async function expectSelected(numbers: number[]) {
        await app.waitUntil(
          async () => {
            const actual = await app.execute<number[], [string]>(
              `return Array.from(document.querySelectorAll(arguments[0]), cell => Number(cell.textContent))`,
              `${table} tbody tr[aria-selected="true"] td:first-child`,
            );
            return isDeepStrictEqual(actual, numbers);
          },
          { timeoutMsg: `Expected the selection ${numbers.join(", ")}` },
        );
      }
      const menu = () => app.$('[role="menu"][aria-label="Game actions"]');
      async function openMenu(number: number, action: string) {
        await nativeClick(app, game(number), "right");
        await expect(menu()).toBeFocused();
        const entry = menu().$(`[role="menuitem"][aria-label="${action}"]`);
        await expect(entry).toBeEnabled();
        return entry;
      }
      // Only real input may write to the clipboard.
      async function act(
        number: number,
        action: string,
        confirmation?: string,
      ) {
        const entry = await openMenu(number, action);
        await app.execute("arguments[0].focus()", entry);
        await expect(entry).toBeFocused();
        nativeKey("enter");
        await expect(menu()).not.toExist();
        if (confirmation) {
          const status = app.$('main:not([hidden]) span[role="status"]');
          await expect(status).toHaveText(confirmation);
          await expect(status).toBeDisplayed();
        }
      }
      async function expectClipboard(text: string) {
        await app.$("header").$("aria/New board").click();
        await chooseBoardTool("Edit", "Paste PGN…", app);
        const main = app.$("main:not([hidden])");
        const field = main.$("aria/PGN text");
        await field.click();
        await expect(field).toBeFocused();
        nativeKey("paste");
        await app.waitUntil(async () => (await field.getValue()) === text, {
          timeoutMsg: `Expected the clipboard to hold ${text}`,
        });
        await main.$("button=Cancel").click();
        await documentTab(app, browse).click();
        await expectSelectedCollection(app, browse);
      }

      await click(4);
      await click(2, { shiftKey: true });
      await expectSelected([4, 3, 2]);
      await click(2);
      await click(5, { metaKey: true });
      await expectSelected([5, 2]);
      await click(5, { ctrlKey: true });
      await expectSelected([2]);
      await click(5, { ctrlKey: true });
      await expectSelected([5, 2]);

      await openMenu(2, "Copy selected games");
      await expectSelected([5, 2]);
      nativeKey("escape");
      await expect(menu()).not.toExist();

      await act(3, "Copy game", "Copied 1 game");
      await expectSelected([5, 2]);
      await expectClipboard(third);
      await act(2, "Copy selected games", "Copied 2 games");
      await expectClipboard(`${fifth}\n${second}`);
      await act(2, "Copy selected rows", "Copied 2 rows");
      await expectClipboard(
        "5\tEve\tFinn\t*\t?\t?\n2\tCora\tAda\t0-1\t2025.03.02\tHarbor Open",
      );
      await expectSelected([5, 2]);

      const files = () => readdirSync(directory).sort();
      const before = files();
      const alert = () => app.$('main:not([hidden]) p[role="alert"]');
      for (const [picker, action, destination] of [
        ["PickPgnPath", "Export selected games…", exported],
        ["PickNewDatabasePath", "Train with selected games…", drill],
      ] as const) {
        await answerNextPicker(picker, null, app);
        await act(2, action);
        await app.waitUntil(() =>
          app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
        );
        await expectSelected([5, 2]);
        await expect(alert()).not.toExist();
        expect(existsSync(destination)).toBe(false);
      }
      expect(files()).toEqual(before);

      for (const [picker, action, destination] of [
        ["PickPgnPath", "Export selected games…", exported],
        ["PickNewDatabasePath", "Train with selected games…", drill],
      ] as const) {
        writeFileSync(destination, "mine");
        await answerNextPicker(picker, destination, app);
        await act(2, action);
        await expect(alert()).toHaveText(
          `A file already exists at ${destination}. Choose a new file.`,
        );
        expect(readFileSync(destination, "utf8")).toBe("mine");
        rmSync(destination);
        await answerNextPicker(picker, destination, app);
        await act(2, action);
        await app.waitUntil(() => existsSync(destination));
        await expect(alert()).not.toExist();
      }
      expect(readFileSync(exported, "utf8")).toBe(`${fifth}\n${second}`);
      expect(files()).toEqual([...before, "Drill.zobrist", "Two.pgn"].sort());
      expect(readFileSync(browse)).toEqual(original);

      await pick("File", exported, app);
      await expect(documentTab(app, exported)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const pgn = app.$('main:not([hidden]) table[aria-label="PGN games"]');
      await expect(pgn.$$("tbody tr")).toBeElementsArrayOfSize(2);
      await expect(pgn.$("tbody tr:first-child")).toHaveText(/Eve/);
      await expect(pgn.$("tbody tr:last-child")).toHaveText(/Cora/);
      await nativeClick(app, pgn.$("aria/Preview game 2"), "double");
      await expectAnnotatedGame(app);

      await allCollections(app);
      await expect(
        app.$('section[aria-label="Training"]').$("aria/Drill.zobrist"),
      ).toBeEnabled();
    });

    await visitPage(directory, "Files", async (app) => {
      await allCollections(app);
      await app
        .$('section[aria-label="Training"]')
        .$("aria/Drill.zobrist")
        .click();
      await expectSelectedCollection(app, drill);
      await expectNumbers(app, [1, 2]);
      const white = app.$$(`${table} tbody td:nth-child(2)`);
      expect(await white.map((cell) => cell.getText())).toEqual([
        "Eve",
        "Cora",
      ]);
      await nativeClick(app, app.$(table).$("aria/Preview game 2"), "double");
      await expectAnnotatedGame(app);
      await allCollections(app);
      await app
        .$('section[aria-label="General"]')
        .$("aria/Browse.zobrist")
        .click();
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 2, 3, 4, 5]);
    });
  }).timeout(90_000);

  it("cites a game on the open board and keeps a copy in Reference Games", async () => {
    const source = join(directory, "Cited.pgn");
    writeFileSync(
      source,
      `[Event "Harbor Open"]
[Date "1990.05.01"]
[Round "3"]
[White "Ada"]
[Black "Ben"]
[Result "1-0"]

1. e4 e5 2. Nf3 1-0
`,
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await app.$("header").$("aria/New board").click();
      await play(app, "e2", "e4", "e4");
      await app.$("nav").$("button=Files").click();
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1]);

      const cite = async () => {
        await nativeClick(app, app.$(table).$("aria/Preview game 1"), "right");
        await app
          .$('[role="menu"][aria-label="Game actions"]')
          .$('[role="menuitem"][aria-label="Cite in New game"]')
          .click();
      };
      const status = app.$('main:not([hidden]) span[role="status"]');
      await cite();
      await expect(status).toHaveText(
        "Cited after 1. e4. Reference Games has a copy.",
      );
      await cite();
      await expect(status).toHaveText("Already cited after 1. e4");

      await app.$("header [data-board-tab]").click();
      const notation = () => tile("Notation", app);
      const citation = () =>
        notation().$("button=Ada – Ben, Harbor Open 1990 (3), 1-0");
      await expect(citation()).toBeDisplayed();
      await citation().click();
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
      await expect(notation().$("h2=Ada – Ben")).toBeDisplayed();
      await expect(notation().$("button=Nf3")).toBeDisplayed();
      await app.$("header [data-board-tab]").click();
      await boardAction("Undo", app).click();
      await expect(citation()).not.toExist();

      await app.$("nav").$("button=Files").click();
      await expectCollectionsReady(app);
      await app.$("main:not([hidden])").$("button*=Reference Games").click();
      await expectNumbers(app, [1]);
    });
  });

  it("keeps the citations of two games of a match apart", async () => {
    const source = join(directory, "Match.pgn");
    const played = (day: string, moves: string) => `[Event "Harbor Match"]
[Date "1990.05.${day}"]
[Round "?"]
[White "Ada"]
[Black "Ben"]
[Result "1-0"]

${moves} 1-0
`;
    writeFileSync(
      source,
      [
        played("01", "1. e4 e5"),
        played("02", "1. e4 c5"),
        played("02", "1. e4 d5"),
      ].join("\n"),
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      const boards = () => app.$$("header [data-board-tab]");
      await app.$("header").$("aria/New board").click();
      // The new tab comes to the front late, and would cover the import.
      await expect(boards()).toBeElementsArrayOfSize(1);
      await app.$("nav").$("button=Files").click();
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 2, 3]);
      const status = app.$('main:not([hidden]) span[role="status"]');
      const cited = "Cited at the start. Reference Games has a copy.";
      for (const [number, text] of [
        [1, cited],
        [3, cited],
        [2, "Already cited at the start"],
      ] as const) {
        await nativeClick(
          app,
          app.$(table).$(`aria/Preview game ${number}`),
          "right",
        );
        await app
          .$('[role="menu"][aria-label="Game actions"]')
          .$('[role="menuitem"][aria-label="Cite in New game"]')
          .click();
        await expect(status).toHaveText(text);
      }

      const notation = () => tile("Notation", app);
      const citation = (day: string) =>
        notation().$(`button=Ada – Ben, Harbor Match, 1990.05.${day}, 1-0`);
      await boards()[0]?.click();
      await citation("01").click();
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expect(notation().$("button=e5")).toBeDisplayed();

      // Two games of one day share their citation, so its link opens both.
      await boards()[0]?.click();
      await citation("02").click();
      await expect(boards()).toBeElementsArrayOfSize(4);
      await expect(notation().$("button=d5")).toBeDisplayed();
      await boards()[3]?.click();
      await expect(notation().$("button=c5")).toBeDisplayed();
    });
  });

  it("inserts a whole game into the open board that the player chooses", async () => {
    const source = join(directory, "Model.pgn");
    writeFileSync(
      source,
      `[Event "Harbor Open"]
[Date "1990.05.01"]
[White "Ada"]
[Black "Ben"]
[Result "1-0"]

1. e4 e5 {Solid.} 2. Nf3 1-0

[White "Cora"]
[Black "Dan"]
[SetUp "1"]
[FEN "4k3/8/8/8/8/8/4P3/4K3 w - - 0 1"]
[Result "*"]

1. e4 *
`,
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await app.$("header").$("aria/New board").click();
      await play(app, "e2", "e4", "e4");
      await play(app, "c7", "c5", "c5");
      await app.$("nav").$("button=Files").click();
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 2]);

      const entry = (name: string, menu = "Game actions") =>
        app
          .$(`[role="menu"][aria-label="${menu}"]`)
          .$(`[role="menuitem"][aria-label="${name}"]`);
      const openMenu = (number: number) =>
        nativeClick(
          app,
          app.$(table).$(`aria/Preview game ${number}`),
          "right",
        );
      const status = app.$('main:not([hidden]) span[role="status"]');
      await openMenu(1);
      await entry("Insert into New game").click();
      await expect(status).toHaveText("Inserted after 1. e4");
      await expectSelectedCollection(app, browse);
      await openMenu(1);
      await entry("Insert into New game").click();
      await expect(status).toHaveText(
        "New game already has all moves of this game",
      );
      await openMenu(2);
      await entry("Insert into New game").click();
      await expect(app.$('main:not([hidden]) p[role="alert"]')).toHaveText(
        "This game starts from another position and never reaches the one on the board.",
      );

      const board = (index: number) =>
        app.$$("header [data-board-tab]")[index]?.click();
      await board(0);
      const notation = () => tile("Notation", app);
      const citation = () =>
        notation().$("span=Ada – Ben, Harbor Open, 1990.05.01, 1-0");
      await expect(notation().$("ol ol button")).toHaveText(/^e5/);
      await expect(citation()).toBeDisplayed();
      await boardAction("Undo", app).click();
      await expect(notation().$("ol ol")).not.toExist();
      await expect(citation()).not.toExist();

      await app.$("header").$("aria/New board").click();
      // The new tab comes to the front late, and would cover the games again.
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
      await documentTab(app, browse).click();
      await expectNumbers(app, [1, 2]);
      await openMenu(1);
      await nativeClick(app, entry("Insert into"));
      await entry("New game (2)", "Insert into").click();
      await expect(status).toHaveText("Inserted at the start");
      await board(1);
      await expect(citation()).toBeDisplayed();
      await expect(notation().$("ol ol")).not.toExist();
    });
  }).timeout(60_000);

  it("opens separate games in the background without losing the filtered list", async () => {
    await onSharedCollection(async (app, browse) => {
      await showFilters(app);
      await field(app, "Event").setValue("Harbor");
      await applyFilters(app, "Show 2 games");
      await expectNumbers(app, [1, 2]);
      const boards = () => app.$$("header [data-board-tab]");
      await nativeClick(app, app.$(table).$("aria/Preview game 1"), "middle");
      await expect(boards()).toBeElementsArrayOfSize(1);
      await expectSelectedCollection(app, browse);
      await nativeClick(app, app.$(table).$("aria/Preview game 2"), "right");
      const menu = app.$('[role="menu"][aria-label="Game actions"]');
      await expect(menu.$("button=Open in new tab")).toBeEnabled();
      await menu.$("button=Open in background tab").click();
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 2]);
      expect(await boards().map((tab) => tab.getText())).toEqual([
        "Ada - Ben",
        "Cora - Ada",
      ]);
      await app.$("header").$("aria/Cora - Ada").click();
      await expect(app.$("main[data-game] cg-board")).toBeDisplayed();
      await documentTab(app, browse).click();
      await expect(
        searchesAndFilters(app).$("aria/Remove filter Event: Harbor"),
      ).toBeDisplayed();
      await expectNumbers(app, [1, 2]);
    });
  });

  it("keeps the bar in one row, counts the active filters behind it and acts on the selected games", async () => {
    await onSharedCollection(async (app, _browse) => {
      const bar = app.$('main:not([hidden]) [role="toolbar"]');
      const actions = bar.$("button=Actions");
      await expect(actions).toBeDisabled();
      expect(await bar.getSize("height")).toBe(34);
      await expect(searchesAndFilters(app)).not.toExist();

      await showFilters(app);
      await app.keys("Ada");
      await app.$("dialog:modal").$("button=0-1").click();
      await expect(showGames(app)).toHaveText("Show 1 game");
      await expectNumbers(app, [1, 2, 3, 4]);
      await app.keys("Escape");
      await expect(field(app, "Player")).not.toExist();
      await expect(filterButton(app)).toBeFocused();
      await expect(searchesAndFilters(app)).not.toExist();

      await showFilters(app);
      await app.keys("Ada");
      await app.$("dialog:modal").$("button=0-1").click();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [2]);
      expect(await bar.getSize("height")).toBe(34);
      await expect(filterButton(app).$("span")).toHaveText("2");
      await nativeClick(
        app,
        searchesAndFilters(app).$("aria/Remove filter 0-1"),
      );
      await expectNumbers(app, [1, 2, 4]);
      await expect(filterButton(app).$("span")).toHaveText("1");
      // Only real input leaves the focus where the click handler put it.
      await nativeClick(app, bar.$("aria/Clear filters"));
      await expectNumbers(app, [1, 2, 3, 4]);
      await expect(filterButton(app).$("span")).not.toExist();
      await expect(filterButton(app)).toBeFocused();
      await expect(bar.$("aria/Clear filters")).not.toExist();

      await nativeClick(app, app.$(table).$("aria/Preview game 1"));
      // The key must not overtake the click.
      await expect(bar.$('span[role="status"]')).toHaveText("1 selected");
      await app.keys(["Shift", "ArrowDown"]);
      await expect(bar.$('span[role="status"]')).toHaveText("2 selected");
      await nativeClick(app, actions);
      const menu = app.$('[role="menu"][aria-label="Actions"]');
      await expect(menu).toBeFocused();
      expect(
        await menu
          .$$("button")
          .map((entry) => entry.getAttribute("aria-label")),
      ).toEqual([
        "Copy selected games",
        "Export selected games…",
        "Print selected games…",
        "Train with selected games…",
        "Analyse selected games…",
        "Copy selected rows",
      ]);
      await menu.$("aria/Print selected games…").click();
      const print = app.$("dialog:modal");
      await expect(print.$("h2")).toHaveText("Print 2 games");
      await app.keys("Escape");
      await expect(print).not.toExist();

      await app.setWindowSize(420, 720);
      for (const control of await bar.$$("button")) {
        const inside = await app.execute<boolean, [WebdriverIO.Element]>(
          `const { left, right } = arguments[0].getBoundingClientRect();
           const page = arguments[0].closest("main").getBoundingClientRect();
           return left >= page.left && right <= page.right;`,
          control,
        );
        expect(inside).toBe(true);
      }
      await app.setWindowSize(1280, 800);
    });
  });

  it("lists players and tournaments behind the filters and shows the games of a chosen one", async () => {
    await onSharedCollection(async (app, _browse) => {
      const main = app.$("main:not([hidden])");
      const view = (name: string) =>
        main.$('fieldset[aria-label="View"]').$(`button=${name}`);
      const expectRows = (list: string, rows: string[][]) =>
        app.waitUntil(
          async () =>
            isDeepStrictEqual(
              await app.execute<string[][], [string]>(
                `return Array.from(document.querySelectorAll(arguments[0]), row => Array.from(row.cells, cell => cell.textContent))`,
                `main:not([hidden]) table[aria-label="${list}"]:not([aria-busy="true"]) tbody tr`,
              ),
              rows,
            ),
          { timeoutMsg: `Expected ${list} ${JSON.stringify(rows)}` },
        );
      const choose = (list: string, name: string) =>
        nativeClick(
          app,
          main.$(`table[aria-label="${list}"]`).$(`button=${name}`),
        );
      const ada = ["Ada", "3", "100%", "–", "2024–2025"];
      const ben = ["Ben", "2", "25%", "–", "2024–2025"];
      const cora = ["Cora", "2", "25%", "–", "2025"];
      const dan = ["Dan", "1", "–", "–", "–"];

      await view("Players").click();
      await expectRows("Players", [ada, ben, cora, dan]);
      expect(await main.$('[role="toolbar"]').getSize("height")).toBe(34);
      await expect(main.$("button=Actions")).not.toExist();
      await main.$('table[aria-label="Players"]').$("button=Player").click();
      await main.$('table[aria-label="Players"]').$("button=Player").click();
      await expectRows("Players", [dan, cora, ben, ada]);
      await main.$("aria/Find players").setValue("AD");
      await expectRows("Players", [ada]);
      await main.$("aria/Find players").setValue("nobody");
      await expect(main.$("p*=No matching players")).toBeDisplayed();
      await main.$("aria/Find players").setValue("ada");
      await expectRows("Players", [ada]);

      await choose("Players", "Ada");
      await expectNumbers(app, [1, 2, 4]);
      await expect(view("Games")).toBeFocused();
      await expect(
        searchesAndFilters(app).$("aria/Remove filter Player is Ada"),
      ).toBeDisplayed();

      // The lists count only the games that the filters leave.
      await view("Players").click();
      await expectRows("Players", [
        ada,
        ["Ben", "1", "0%", "–", "2024"],
        ["Cora", "1", "0%", "–", "2025"],
        dan,
      ]);
      await choose("Players", "Cora");
      await expectNumbers(app, [2]);
      await view("Tournaments").click();
      await expectRows("Tournaments", [
        ["Harbor Open", "1", "0%", "–", "2025"],
      ]);

      await showFilters(app);
      const chosen = app.$('dialog:modal fieldset[aria-label="Chosen names"]');
      await chosen.$("aria/Remove filter Player is Cora").click();
      await applyFilters(app, "Show 3 games");
      await expectRows("Tournaments", [
        ["Harbor Open", "2", "50%", "–", "2024–2025"],
        ["Spring Cup", "1", "–", "–", "–"],
      ]);
      await main.$("aria/Clear filters").click();
      await expectRows("Tournaments", [
        ["Harbor Open", "2", "50%", "–", "2024–2025"],
        ["Spring Cup", "2", "50%", "–", "2025"],
      ]);
      await choose("Tournaments", "Spring Cup");
      await expectNumbers(app, [3, 4]);
      await main.$("aria/Clear filters").click();
      await expectNumbers(app, [1, 2, 3, 4]);
    });
  });

  it("sorts by White in both directions, keeping equal names in game order", async () => {
    await onSharedCollection(async (app, _browse) => {
      const white = app.$(table).$("button=White");
      await white.click();
      await expectNumbers(app, [1, 4, 3, 2]);
      await white.click();
      await expectNumbers(app, [2, 3, 1, 4]);
    });
  });

  it("combines filters, clears an empty result and finds an unfinished game", async () => {
    await onSharedCollection(async (app, _browse) => {
      const dialog = app.$("dialog:modal");
      await showFilters(app);
      await field(app, "Player").setValue("ADa");
      await expect(showGames(app)).toHaveText("Show 3 games");
      await field(app, "Event").setValue("arbor");
      await expect(showGames(app)).toHaveText("Show 2 games");
      await dialog.$("aria/From year").setValue("2026");
      await dialog.$("aria/Through year").setValue("2025");
      await expect(dialog.$('[role="alert"]')).toHaveText(
        "The first year must not be later than the last year.",
      );
      await expect(showGames(app)).toBeDisabled();
      await dialog.$("aria/From year").setValue("2025");
      await expect(dialog.$('[role="alert"]')).not.toExist();
      await dialog.$("button=0-1").click();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [2]);
      const cells = app.$$(`${table} tbody td`);
      expect(await cells.map((cell) => cell.getText())).toEqual([
        "2",
        "Cora",
        "Ada",
        "0-1",
        "2025.03.02",
        "Harbor Open",
      ]);
      const picture = await app.saveScreenshot(
        join(root, "target/e2e/database-games.png"),
      );
      expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);

      await showFilters(app);
      await expect(dialog.$("aria/Through year")).toHaveValue("2025");
      await dialog.$("button=0-1").click();
      await dialog.$("button=1-0").click();
      await applyFilters(app, "Show 0 games");
      await expect(
        app.$('//main[not(@hidden)]//*[text()="No matching games"]'),
      ).toBeDisplayed();
      await app.$("main:not([hidden])").$("aria/Clear filters").click();
      await expectNumbers(app, [1, 2, 3, 4]);
      await showFilters(app);
      await dialog.$("button=Unfinished").click();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [4]);
      await expect(app.$(`${table} tbody td:nth-child(5)`)).toHaveText("?");
    });
  });

  it("finds games by their annotations together with the other filters", async () => {
    await onSharedCollection(async (app) => {
      const dialog = app.$("dialog:modal");
      const page = (name: string) => dialog.$(`[role="tab"]*=${name}`);
      await showFilters(app);
      await page("Game").click();
      await app.keys("ArrowRight");
      await expect(page("Annotations")).toBeFocused();
      await expect(field(app, "Player")).not.toBeDisplayed();
      await dialog.$("button=Variations").click();
      await dialog.$("button=Comments").click();
      await expect(showGames(app)).toHaveText("Show 1 game");
      await expect(page("Annotations")).toHaveAttribute(
        "title",
        "Has active filters",
      );
      await expect(page("Game")).not.toHaveAttribute("title");
      await dialog.$('button[aria-label="?? Blunder"]').click();
      await expect(showGames(app)).toHaveText("Show 0 games");
      await dialog.$('button[aria-label="?? Blunder"]').click();
      await field(app, "Text in a comment").setValue("main REPLY");
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [2]);
      const active = searchesAndFilters(app);
      await expect(
        active.$("aria/Remove filter Comment: main REPLY"),
      ).toBeDisplayed();
      await active.$("aria/Remove filter With comments").click();
      await expect(active.$("aria/Remove filter With comments")).not.toExist();
      await expect(
        active.$("aria/Remove filter With variations"),
      ).toBeDisplayed();
      await app.$("main:not([hidden])").$("aria/Clear filters").click();
      await expectNumbers(app, [1, 2, 3, 4]);
    });
  });

  it("finds games by their material and refuses counts that it cannot read", async () => {
    await onSharedCollection(async (app) => {
      const dialog = app.$("dialog:modal");
      await showFilters(app);
      await dialog.$('[role="tab"]*=Material').click();
      await dialog.$("button=Rook ending").click();
      await expect(dialog.$("aria/White rooks")).toHaveValue("1");
      await expect(showGames(app)).toHaveText("Show 0 games");
      await dialog.$("button=Rook ending").click();
      await expect(dialog.$("aria/White rooks")).toHaveValue("");
      await expect(showGames(app)).toHaveText("Show 4 games");
      await dialog.$("aria/Black pawns").setValue("9-8");
      await expect(dialog.$('[role="alert"]')).toHaveText(
        "Enter pieces as a number such as 1, 1-2 or 3+.",
      );
      await expect(showGames(app)).toBeDisabled();
      await dialog.$("aria/Black pawns").setValue("8");
      await field(app, "Stays for at least … moves").setValue("1");
      await applyFilters(app, "Show 3 games");
      await expectNumbers(app, [1, 2, 3]);
      await searchesAndFilters(app)
        .$("aria/Remove filter Material any against P8, for 1 move")
        .click();
      await expectNumbers(app, [1, 2, 3, 4]);
    });
  });

  it("finds games by pieces that the player puts on a board", async () => {
    await onSharedCollection(async (app) => {
      const dialog = app.$("dialog:modal");
      const square = (name: string) => dialog.$(`button[aria-label="${name}"]`);
      // The page for material has a box of the same name.
      const reversed = () =>
        dialog
          .$('[role="tabpanel"]:not([inert])')
          .$("label=Colours reversed too");
      await showFilters(app);
      await dialog.$('[role="tab"]*=Position').click();
      await square("d4").click();
      await expect(field(app, "FEN")).toHaveValue("8/8/8/8/3P4/8/8/8");
      await expect(showGames(app)).toHaveText("Show 1 game");
      await reversed().click();
      await expect(showGames(app)).toHaveText("Show 1 game");
      await square("d4, white pawn").click();
      await expect(field(app, "FEN")).toHaveValue("");
      await expect(showGames(app)).toHaveText("Show 4 games");
      await square("d4").click();
      await app.keys("ArrowUp");
      await expect(square("d5")).toBeFocused();
      await square("black pawn").click();
      await square("d4, white pawn").click();
      await square("Eraser").click();
      await square("d4, black pawn").click();
      await square("white knight").click();
      await square("f3").click();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [3]);
      const active = searchesAndFilters(app);
      await expect(
        active.$("aria/Remove filter Position White Nf3, or reversed"),
      ).toBeDisplayed();
      await showFilters(app);
      await dialog.$('[role="tab"]*=Position').click();
      await field(app, "FEN").setValue("8/8/x");
      await expect(dialog.$('[role="alert"]')).toHaveText(
        "Enter the pieces as in a FEN, or put them on the board.",
      );
      await expect(showGames(app)).toBeDisabled();
      await field(app, "FEN").setValue(
        "rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2",
      );
      await reversed().click();
      await dialog.$("label=No other pieces").click();
      await expect(square("e5, black pawn")).toBeDisplayed();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [1]);
      await active
        .$("aria/Remove filter Position with 32 pieces, no others")
        .click();
      await expectNumbers(app, [1, 2, 3, 4]);
    });
  });

  it("opens the filtered game's main line, comment and variation and preserves its collection", async () => {
    await onSharedCollection(async (app, browse) => {
      const original = readFileSync(browse);
      await showFilters(app);
      await app.$("dialog:modal").$("button=0-1").click();
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [2]);
      await nativeClick(app, app.$(`${table} tbody td:nth-child(2)`), "double");
      await expectText(
        () =>
          app.$('header [role="tab"][data-board-tab][aria-selected="true"]'),
        "Cora - Ada",
      );
      await expect(app.$("main[data-game] cg-board")).toBeDisplayed();
      await expect(app.$("aria/Previous game")).toBeDisabled();
      await expect(app.$("aria/Next game")).toBeDisabled();
      const notation = tile("Notation", app);
      const line = notation.$$("ol:not(ol ol) > li > span > button");
      expect(await line.map((move) => move.getText())).toEqual([
        "d4",
        "d5",
        "c4",
      ]);
      await expect(notation.$("span=Main reply.")).toBeDisplayed();
      const variation = notation.$("ol ol");
      await expect(variation.$("li > span > span")).toHaveText("1...");
      await expect(variation.$("button")).toHaveText("Nf6");
      await app.$("header").$("aria/Close Cora - Ada").click();
      await expect(app.$("header [data-board-tab]")).not.toExist();
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [2]);
      expect(readFileSync(browse)).toEqual(original);
    });
  });

  it("walks across the page boundary in the sorted results without growing the tab strip", async () => {
    await besideLists(async (app, _browse) => {
      const source = join(directory, "Sequence.pgn");
      writeFileSync(
        source,
        Array.from(
          { length: 101 },
          (_, index) =>
            `[White "Player ${String(101 - index).padStart(3, "0")}"]\n[Black "Guest"]\n\n1. e4 *\n`,
        ).join("\n"),
      );
      await importPgn(app, source, join(directory, "Sequence.zobrist"));
      await app.$(table).$("button=White").click();
      await expectNumbers(
        app,
        Array.from({ length: 100 }, (_, index) => 101 - index),
      );
      await app.$(table).$("aria/Preview game 2").click();
      await expect(
        app.$('main:not([hidden]) aside[aria-label="Game preview"] h2'),
      ).toHaveText("Player 100 – Guest");
      nativeKey("enter");
      const title = () =>
        app.$('header [role="tab"][data-board-tab][aria-selected="true"]');
      await expectText(() => title(), "Player 100 - Guest");
      const tabs = await app.$$('header [role="tab"][data-board-tab]').length;
      // An aria/ lookup over the whole window compares every element with every other one. Beside two lists of 100 games that takes seconds.
      await app.$('button[aria-label="Next game"]').click();
      await expectText(() => title(), "Player 101 - Guest");
      await expect(app.$('button[aria-label="Next game"]')).toBeDisabled();
      await app.$('button[aria-label="Previous game"]').click();
      await expectText(() => title(), "Player 100 - Guest");
      await expect(
        app.$$('header [role="tab"][data-board-tab]'),
      ).toBeElementsArrayOfSize(tabs);
    });
  });

  it("pages through 101 games, finds game 101 from the first page and switches collections", async () => {
    await besideLists(async (app, browse) => {
      const source = join(directory, "League.pgn");
      const game = (white: string) =>
        `[White "${white}"]\n[Result "*"]\n\n1. e4 *\n\n`;
      writeFileSync(source, game("Ada").repeat(100) + game("Vega"));
      const league = join(directory, "League.zobrist");
      await importPgn(app, source, league);
      const firstPage = Array.from({ length: 100 }, (_, index) => index + 1);
      await expectNumbers(app, firstPage);
      const scroll = () =>
        app.execute<number, [string]>(
          "return document.querySelector(arguments[0]).parentElement.scrollTop",
          table,
        );
      await app.$(table).$("aria/Preview game 75").scrollIntoView();
      const offset = await scroll();
      expect(offset).toBeGreaterThan(0);
      await documentTab(app, browse).click();
      await expectNumbers(app, [1, 2, 3, 4]);
      await documentTab(app, league).click();
      await expectNumbers(app, firstPage);
      expect(await scroll()).toBe(offset);
      await app.$("main:not([hidden])").$("aria/Next page").click();
      await expectNumbers(app, [101]);
      await documentTab(app, browse).click();
      await expectNumbers(app, [1, 2, 3, 4]);
      await app.$(table).$("button=White").click();
      await expectNumbers(app, [1, 4, 3, 2]);
      await documentTab(app, league).click();
      await expectNumbers(app, [101]);
      await app.$("main:not([hidden])").$("aria/Previous page").click();
      await expectNumbers(app, firstPage);
      await showFilters(app);
      await field(app, "Player").setValue("Vega");
      await applyFilters(app, "Show 1 game");
      await expectNumbers(app, [101]);
      await allCollections(app);
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Browse.zobrist")
        .click();
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 4, 3, 2]);
      await documentTab(app, league).click();
      await expect(
        searchesAndFilters(app).$("aria/Remove filter Player: Vega"),
      ).toBeDisplayed();
      await expectNumbers(app, [101]);
    });
  });
});
