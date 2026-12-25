import { mkdtempSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import {
  chooseBoardTool,
  expectBoard,
  expectMove,
  play,
  showBoardTile,
  startPositionWithWhiteAtBottom,
} from "./board";
import { shareApp, visitPage } from "./desktop-session";
import { pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import {
  boardMenus,
  boardMenuTitles,
  expectTiles,
  tile,
  viewEntries,
} from "./tiles";

const menu = (app: WebdriverIO.Browser) => app.$('main [role="menu"]');
async function pairBoards(app: WebdriverIO.Browser) {
  await nativeClick(
    app,
    app.$('header [data-board-tab][aria-selected="false"]'),
    "right",
  );
  await app
    .$('[role="menu"][aria-label="Tab actions"]')
    .$("aria/New split view with current tab")
    .click();
}
const entries = (app: WebdriverIO.Browser) =>
  menu(app)
    .$$('[role="menuitem"], [role="menuitemcheckbox"], hr')
    .map(async (entry) =>
      (await entry.getTagName()) === "hr"
        ? "---"
        : (await entry.getText()).replace(/\s+/g, " "),
    );

const fixture = fileURLToPath(
  new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
);

describe("the board menus", () => {
  const inApp = shareApp(async (visit) => {
    const work = mkdtempSync(
      fileURLToPath(
        new URL("../../../../target/board-menus-", import.meta.url),
      ),
    );
    try {
      await visitPage(work, "Files", async (app, window) => {
        await expect(
          app.$("main:not([hidden])").$("h2=Open a file to get started"),
        ).toBeDisplayed();
        await pick("File", fixture, app);
        await expect(
          app.$('main:not([hidden]) section[aria-label="Selection"] h1'),
        ).toHaveText("clean.pgn");
        await expect(
          app.$("main:not([hidden])").$("button=Game"),
        ).not.toExist();
        await visit(app, window);
      });
    } finally {
      removeFolder(work);
    }
  });

  function onNewBoard(
    description: string,
    check: (app: WebdriverIO.Browser) => Promise<void>,
  ) {
    it(description, () =>
      inApp(async (app) => {
        await app.$("header").$("aria/New board").click();
        await expect(app.$("main[data-game] cg-board")).toBeDisplayed();
        await check(app);
      }),
    );
  }

  onNewBoard(
    "keeps two games independent while splitting, resizing and returning to tabs",
    async (app) => {
      await play(app, "e2", "e4", "e4");
      await app.$("header").$("aria/New board").click();
      await expect(
        app.$$("header [role=tab][data-board-tab]"),
      ).toBeElementsArrayOfSize(2);
      await play(app, "d2", "d4", "d4");
      await expect(app.$("header").$("button=Split view")).not.toExist();
      await app.$("main:not([hidden])").$("button=Layout").click();
      await app.keys("ArrowDown");
      await expect(menu(app).$("aria/Split view")).toBeFocused();
      nativeKey("enter");
      await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();
      await expect(app.$('main[aria-label="Choose a view"]')).toBeDisplayed();
      await app.keys("Escape");
      await pairBoards(app);
      await app.$("nav").$("aria/Events").click();
      await expect(app.$$("main:not([hidden])")).toBeElementsArrayOfSize(1);
      const events = app.$('main[data-section="Events"]:not([hidden])');
      await expect(events.$("h1")).toHaveText("Events");
      await expect(app.$("main[data-game]")).not.toExist();
      await expect(app.$('[aria-label="Pane divider"]')).not.toExist();
      expect(
        await app.execute(
          `
        const section = arguments[0];
        const page = section.getBoundingClientRect();
        const workspace = section.parentElement.getBoundingClientRect();
        return [page.x - workspace.x, page.y - workspace.y, page.width - workspace.width, page.height - workspace.height];
      `,
          await events.getElement(),
        ),
      ).toEqual([0, 0, 0, 0]);
      await app.$('header [data-half="right"] [data-board-tab]').click();
      await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();

      const left = app.$('main[aria-label="Left pane"]');
      const right = app.$('main[aria-label="Right pane"]');
      const current = 'section[aria-label="Notation"] ol [aria-current]';
      await expect(left.$(current)).toHaveText("e4");
      await expect(right.$(current)).toHaveText("d4");
      await expect(app.$$("main[data-game] cg-board")).toBeElementsArrayOfSize(
        2,
      );
      await expect(app.$('main section[aria-label="Database"]')).not.toExist();
      await expect(app.$('main section[aria-label="Engine"]')).not.toExist();

      await app.keys("ArrowLeft");
      await expect(right.$(current)).not.toExist();
      await expect(left.$(current)).toHaveText("e4");
      await left.$("aria/Starting position").click();
      await expect(left.$(current)).not.toExist();
      await app.keys("ArrowRight");
      await expect(left.$(current)).toHaveText("e4");
      await expect(right.$(current)).not.toExist();

      const width = await left.getSize("width");
      await app.execute(
        "document.querySelector('input[aria-label=\"Pane divider\"]').focus()",
      );
      nativeKey("right");
      await app.waitUntil(async () => (await left.getSize("width")) > width);
      await expect(right.$(current)).not.toExist();
      await right.$("aria/Next move").click();
      await expect(right.$(current)).toHaveText("d4");
      await expect(right).toHaveAttribute("data-focused", "true");
      await left.$("button=Layout").click();
      await left.$('[role="menu"]').$("aria/Single view").click();
      await expect(app.$$("main[data-game] cg-board")).toBeElementsArrayOfSize(
        1,
      );
      await expect(app.$(current)).toHaveText("e4");
      await pairBoards(app);
      await expect(left).toHaveAttribute("data-focused", "true");
      await right.$("button=Layout").click();
      await right.$('[role="menu"]').$("aria/Single view").click();
      await expect(app.$$("main[data-game] cg-board")).toBeElementsArrayOfSize(
        1,
      );
      await expect(app.$(current)).toHaveText("d4");
      await app
        .$('header [role=tab][data-board-tab][aria-selected="false"]')
        .click();
      await expect(app.$(current)).toHaveText("e4");
    },
  );

  onNewBoard(
    "adds and closes tiles only on the selected half of a split",
    async (app) => {
      await app.$("header").$("aria/New board").click();
      await pairBoards(app);
      const left = app.$('main[aria-label="Left pane"]');
      const right = app.$('main[aria-label="Right pane"]');
      for (const board of [left, right]) {
        await expect(board.$('section[aria-label="Database"]')).not.toExist();
        await board.$("button=Layout").click();
        await board.$('[role="menu"]').$("aria/Compare below board").click();
        await expect(board.$('section[aria-label="Database"]')).toBeDisplayed();
        await expect(board.$('button[aria-label="Add tile"]')).not.toExist();
        await expect(board.$("button=View")).toBeDisplayed();
      }
      await left.$("button=View").click();
      await left.$('[role="menu"]').$("aria/Add database").click();
      await expect(left.$('section[aria-label="Database 2"]')).toBeDisplayed();
      await expect(right.$('section[aria-label="Database 2"]')).not.toExist();
      await right.$("button=View").click();
      await right.$('[role="menu"]').$("aria/Comments").click();
      await expect(
        right.$('section[aria-label="Comments"] textarea'),
      ).toBeDisplayed();
      await expect(left.$('section[aria-label="Comments"]')).not.toExist();
      await right.$('button[aria-label="Close comparison"]').click();
      await expect(right.$('section[aria-label="Database"]')).not.toExist();
      await expect(left.$('section[aria-label="Database"]')).toBeDisplayed();
      await expect(left.$('section[aria-label="Database 2"]')).toBeDisplayed();

      await right.$("button=Layout").click();
      await right.$('[role="menu"]').$("aria/Single view").click();
      await expect(app.$$("main:not([hidden])")).toBeElementsArrayOfSize(1);
      await pairBoards(app);
      await expect(left.$('section[aria-label="Database 2"]')).toBeDisplayed();
      await expect(left.$('section[aria-label="Comments"]')).not.toExist();
      await expect(
        right.$('section[aria-label="Comments"] textarea'),
      ).toBeDisplayed();
      await expect(right.$('section[aria-label="Database"]')).not.toExist();
    },
  );

  onNewBoard(
    "chooses a reply at a fork and keeps the normal next move on the current line",
    async (app) => {
      await chooseBoardTool("Edit", "Paste PGN…", app);
      await app
        .$("aria/PGN text")
        .setValue(
          "1. e4 e5 (1... c5 2. Nf3 (2. Nc3 Nc6) 2... d6) (1... c6) 2. Nf3 *",
        );
      await app.$("aria/Open as new game").click();

      const pick = () => tile("Board", app).$("aria/Choose continuation");
      await nativeClick(app, tile("Notation", app).$("button=e4"));
      // The real key opens the replies of the move that is current when it arrives.
      await expectMove(app, "e4");
      nativeKey("down");
      expect(await entries(app)).toEqual(["1... e5", "1... c5", "1... c6"]);
      await app.keys("Escape");
      await expectMove(app, "e4");
      await pick().click();
      nativeKey("down");
      await expect(menu(app).$("aria/1... c5")).toBeFocused();
      nativeKey("enter");
      await expectMove(app, "c5");
      await pick().click();
      await menu(app).$("button=2. Nc3").click();
      await expectMove(app, "Nc3");
      await expect(pick()).not.toExist();
      await nativeClick(app, tile("Board", app).$("aria/Next move"));
      await expectMove(app, "Nc6");
    },
  );

  onNewBoard(
    "opens engine and database tiles separately and walks the current game without editing it",
    async (app) => {
      const control = (name: string) =>
        app.$(`main:not([hidden]) button[aria-label="${name}"]`);
      await expect(control("Previous move")).toBeDisabled();
      await expect(control("Next move")).toBeDisabled();
      await expect(app.$("main fieldset")).not.toExist();
      await play(app, "e2", "e4", "e4");
      await play(app, "e7", "e5", "e5");
      await expect(control("Analysis layout")).not.toExist();
      await control("Start engine analysis").click();
      await expect(tile("Engine", app)).toBeDisplayed();
      await expect(tile("Database", app)).not.toExist();
      await control("Compare").click();
      for (const name of ["Board", "Notation", "Engine", "Database"]) {
        await expect(
          app.$(`main section[aria-label="${name}"]`),
        ).toBeDisplayed();
      }

      await expectMove(app, "e5");
      await expect(control("End of line")).toBeDisabled();
      await control("Previous move").waitForStable();
      await nativeClick(app, control("Previous move"));
      await expectMove(app, "e4");
      await expect(app.$('[aria-label="Black to move"]')).toBeDisplayed();
      await control("Starting position").click();
      await expectBoard(startPositionWithWhiteAtBottom, app);
      await expect(control("Previous move")).toBeDisabled();
      await nativeClick(app, control("Next move"));
      await expectMove(app, "e4");
      await control("End of line").click();
      await expectMove(app, "e5");
      await expect(app.$('[aria-label="White to move"]')).toBeDisplayed();
      await expect(tile("Notation", app).$$("ol li")).toBeElementsArrayOfSize(
        2,
      );
    },
  );

  onNewBoard(
    "opens an empty Database tile below the notation from View",
    async (app) => {
      await app.$("main:not([hidden])").$("button=View").click();
      expect(await entries(app)).toEqual(viewEntries);
      const databases = menu(app).$("aria/Add database");
      expect(await databases.getComputedRole()).toBe("menuitem");
      await expect(databases).not.toHaveAttribute("aria-checked");
      await expect(databases.$("svg")).not.toExist();
      await expect(tile("Database", app)).not.toExist();

      await databases.click();
      await expectTiles(
        {
          Board: { x: 214, y: 86, width: 485, height: 708 },
          Notation: { x: 705, y: 86, width: 569, height: 386 },
          Database: { x: 705, y: 478, width: 569, height: 316 },
        },
        app,
      );
      const pane = tile("Database", app);
      await expect(pane.$('section[aria-label="Databases"]')).toBeDisplayed();
      const heading = pane.$('section[aria-label="Databases"] > div');
      await expect(heading).toHaveText("Database");
      await expect(pane.$("select")).not.toExist();
      const grip = pane.$("aria/Move Database");
      const maximize = pane.$("aria/Maximize Database");
      const close = pane.$("aria/Close Database");
      await app.$("header").$("aria/New board").moveTo();
      const bounds = await heading.getSize();
      expect(bounds.width).toBe(569);
      const expectControls = async (
        opacity: 0 | 1,
        events: "none" | "auto",
      ) => {
        for (const control of [maximize, close])
          await app.waitUntil(
            async () =>
              Number((await control.getCSSProperty("opacity")).value) ===
                opacity &&
              (await control.getCSSProperty("pointer-events")).value === events,
          );
      };
      await expectControls(0, "none");
      const center = await app.execute(
        `const rect = arguments[0].getBoundingClientRect();
         return [screenX + Math.floor(rect.x + rect.width / 2),
           screenY + Math.floor(rect.y + rect.height / 2)].join(" ");`,
        await grip.getElement(),
      );
      nativePointer("move", ...String(center).split(" "));
      await expectControls(1, "auto");
      expect(await heading.getSize()).toEqual(bounds);
      await app.$("header").$("aria/New board").moveTo();
      await app.execute("arguments[0].focus()", await grip.getElement());
      nativeKey("tab");
      await expect(maximize).toBeFocused();
      await expectControls(1, "auto");
      expect(await heading.getSize()).toEqual(bounds);
      await expect(pane.$("p")).toBeDisplayed();
      await expect(pane.$("p")).toHaveText(
        "Add a database or import a PGN in Files.",
      );
    },
  );

  onNewBoard(
    "shows Databases on a second board, restores it after set-up and opens its collections page",
    async (app) => {
      const pane = () =>
        app.$(
          'main:not([hidden]) section[aria-label="Database"] section[aria-label="Databases"]',
        );
      await chooseBoardTool("View", "Add database", app);
      await expect(pane()).toBeDisplayed();
      await app.$("header").$("aria/New board").click();
      const tabs = app.$$("header [role=tab][data-board-tab]");
      await expect(tabs).toBeElementsArrayOfSize(2);
      await expect(tabs[1]).toHaveAttribute("aria-selected", "true");
      await expect(pane()).toBeDisplayed();

      await chooseBoardTool("Edit", "Set up position…", app);
      await expect(app.$("main:not([hidden])").$("aria/FEN")).toBeDisplayed();
      await expect(pane()).not.toExist();
      await app.$("main:not([hidden])").$("button=Cancel").click();
      await expect(pane()).toBeDisplayed();

      await tile("Database", app).moveTo();
      await tile("Database", app).$("aria/Close Database").click();
      await expect(menu(app)).not.toExist();
      await expect(pane()).not.toExist();
      await app.$("nav").$("aria/Files").click();
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
      await expect(
        app
          .$('main:not([hidden]) section[aria-label="PGN files"]')
          .$("button=clean.pgn"),
      ).toBeDisplayed();
    },
  );

  onNewBoard(
    "checks the visible tiles in View and opens the engine below the board",
    async (app) => {
      const view = app.$("main:not([hidden])").$("button=View");
      await view.click();
      expect(await entries(app)).toEqual(viewEntries);
      expect(await menu(app).$("aria/Turn the board").getComputedRole()).toBe(
        "menuitem",
      );
      const nameOffset = await app.execute(`
        const left = (label) => {
          const entry = document.querySelector('[role="menu"] [aria-label="' + label + '"]');
          const name = document.createRange();
          name.selectNodeContents(document.createTreeWalker(entry, NodeFilter.SHOW_TEXT).nextNode());
          return name.getBoundingClientRect().left;
        };
        return left("Engine") - left("Turn the board");
      `);
      expect(nameOffset).toBe(0);
      for (const [name, checked] of [
        ["Board", true],
        ["Notation", true],
        ["Engine", false],
        ["Evaluation graph", false],
        ["Comments", false],
        ["Endgame tablebase", false],
      ] as const) {
        const entry = menu(app).$(`aria/${name}`);
        expect(await entry.getComputedRole()).toBe("menuitemcheckbox");
        await expect(entry).toHaveAttribute("aria-checked", String(checked));
        if (checked) await expect(entry.$("svg")).toBeDisplayed();
        else await expect(entry.$("svg")).not.toExist();
      }

      await menu(app).$("aria/Engine").click();
      const engine = tile("Engine", app).$(
        'section[aria-label="Engine analysis"]',
      );
      await expect(engine).toBeDisplayed();
      await expect(menu(app)).not.toExist();
      await expectTiles(
        {
          Board: { x: 214, y: 86, width: 485, height: 576 },
          Engine: { x: 214, y: 668, width: 485, height: 126 },
          Notation: { x: 705, y: 86, width: 569, height: 708 },
        },
        app,
      );
      await view.click();
      const engines = menu(app).$("aria/Engine");
      await expect(engines).toHaveAttribute("aria-checked", "true");
      await expect(engines.$("svg")).toBeDisplayed();
    },
  );

  onNewBoard(
    "lists the Edit tools in order and opens View when the pointer reaches it",
    async (app) => {
      const edit = app.$("main:not([hidden])").$("button=Edit");
      const view = app.$("main:not([hidden])").$("button=View");
      await expect(edit).toBeDisplayed();
      await edit.click();
      expect(await entries(app)).toEqual([
        "Undo Ctrl+Z",
        "Redo Ctrl+Y",
        "---",
        "Copy FEN",
        "Copy PGN",
        "Paste PGN…",
        "---",
        "Set up position…",
        "---",
        "Promote variation",
        "Delete variation",
        "Delete the rest",
      ]);

      await view.moveTo();
      await expect(edit).toHaveAttribute("aria-expanded", "false");
      await expect(view).toHaveAttribute("aria-expanded", "true");
      await expect(app.$$('main [role="menu"]')).toBeElementsArrayOfSize(1);
      expect(await entries(app)).toEqual(viewEntries);
    },
  );

  onNewBoard(
    "places the board menus above the tiles and move navigation directly below the squares",
    async (app) => {
      expect(await boardMenuTitles(app)).toEqual(boardMenus);
      expect(
        await app.execute(`
      const row = document.querySelector("main output").parentElement.getBoundingClientRect();
      const board = document.querySelector("cg-board").getBoundingClientRect();
      const notation = document.querySelector('main section[aria-label="Notation"]').getBoundingClientRect();
      const controls = document.querySelector('main nav[aria-label="Move navigation"]');
      const bottom = controls.parentElement;
      const below = [...document.querySelectorAll("main:not([hidden]) *")].filter(element => {
        const rect = element.getBoundingClientRect();
        return rect.width && rect.height && rect.right <= notation.left && rect.top >= board.bottom && !bottom.contains(element);
      });
      return [row.bottom <= board.top, row.bottom + 6 === notation.top, row.left <= board.left,
        row.right - 6 === notation.right, below.length, bottom.getBoundingClientRect().top === board.bottom,
        bottom.children.length, bottom.firstElementChild.textContent, [...controls.children].map(c => c.getAttribute('aria-label'))];
    `),
      ).toEqual([
        true,
        true,
        true,
        true,
        0,
        true,
        2,
        "White",
        [
          "Turn the board",
          "Starting position",
          "Previous move",
          "Next move",
          "End of line",
        ],
      ]);
      await expect(
        tile("Notation", app).$("aria/Show the game data"),
      ).not.toExist();
    },
  );

  onNewBoard(
    "lists the Game entries, dims both saves and closes on a second or outside click",
    async (app) => {
      const game = app.$("main:not([hidden])").$("button=Game");
      await game.click();
      expect(await entries(app)).toEqual([
        "New game",
        "---",
        "Save Ctrl+S",
        "Save as new game",
        "---",
        "Edit game data… F2",
      ]);
      await expect(menu(app).$("aria/Save")).toBeDisabled();
      await expect(menu(app).$("aria/Save as new game")).toBeDisabled();
      await game.click();
      await expect(menu(app)).not.toExist();
      await game.click();
      await app.$("main[data-game] cg-board").click();
      await expect(menu(app)).not.toExist();
    },
  );

  onNewBoard(
    "copies the starting FEN and shows confirmation at the right of the row",
    async (app) => {
      await chooseBoardTool("Edit", "Copy FEN", app);
      await expect(menu(app)).not.toExist();
      const status = app.$("main output");
      await expect(status).toHaveText("Copied FEN");
      expect(
        await app.execute(`
        const status = document.querySelector("main output").getBoundingClientRect();
        return status.right;
      `),
      ).toEqual(1280 - 8);
      await chooseBoardTool("Edit", "Paste PGN…", app);
      const text = app.$("main:not([hidden])").$("aria/PGN text");
      await text.click();
      nativeKey("paste");
      await expect(text).toHaveValue(
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      );
      await expect(status).toHaveText("");
    },
  );

  onNewBoard("takes back e2-e4 from Edit", async (app) => {
    await play(app, "e2", "e4", "e4");
    await chooseBoardTool("Edit", "Undo", app);
    await expect(tile("Notation", app).$$("ol li")).toBeElementsArrayOfSize(0);
    await expectBoard(startPositionWithWhiteAtBottom, app);
  });

  onNewBoard(
    "turns the board from View and turns it back from the corner icon",
    async (app) => {
      await chooseBoardTool("View", "Turn the board", app);
      await expectBoard(
        [
          "RNBKQBNR",
          "PPPPPPPP",
          "........",
          "........",
          "........",
          "........",
          "pppppppp",
          "rnbkqbnr",
        ],
        app,
      );
      await app.$("main:not([hidden])").$("aria/Turn the board").click();
      await expectBoard(startPositionWithWhiteAtBottom, app);
    },
  );

  onNewBoard(
    "keeps only Turn the board enabled during set-up and while pasting PGN",
    async (app) => {
      for (const [action, field] of [
        ["Set up position…", "FEN"],
        ["Paste PGN…", "PGN text"],
      ] as const) {
        await chooseBoardTool("Edit", action, app);
        await expect(
          app.$("main:not([hidden])").$(`aria/${field}`),
        ).toBeDisplayed();
        for (const [name, count] of [
          ["Game", 4],
          ["Edit", 9],
        ] as const) {
          await app.$("main:not([hidden])").$(`button=${name}`).click();
          await expect(menu(app).$$("button:disabled")).toBeElementsArrayOfSize(
            count,
          );
          await expect(menu(app).$$("button:enabled")).toBeElementsArrayOfSize(
            0,
          );
          await app.keys("Escape");
        }
        await app.$("main:not([hidden])").$("button=View").click();
        expect(await entries(app)).toEqual(viewEntries);
        for (const name of [
          "Board appearance…",
          "Fold variations",
          "Board",
          "Notation",
          "Engine",
          "Evaluation graph",
          "Comments",
          "Endgame tablebase",
          "Add database",
        ]) {
          await expect(menu(app).$(`aria/${name}`)).toBeDisabled();
        }
        await expect(menu(app).$("aria/Turn the board")).toBeEnabled();
        await chooseBoardTool("View", "Turn the board", app);
        await expect(app.$("main .cg-wrap")).toHaveElementClass(
          action === "Set up position…"
            ? "orientation-black"
            : "orientation-white",
        );
        await app.$("main:not([hidden])").$("button=Cancel").click();
      }
    },
  );

  onNewBoard("opens the Game data dialog for the played game", async (app) => {
    await play(app, "e2", "e4", "e4");
    await chooseBoardTool("Game", "Edit game data…", app);
    const dialog = app.$("dialog:modal");
    await expect(dialog.$("h2")).toHaveText("Game data");
    expect(await dialog.$$("button").map((button) => button.getText())).toEqual(
      ["Close"],
    );
    await dialog.$("button=Close").click();
  });

  onNewBoard(
    "skips disabled entries with the arrow keys, copies PGN on Enter and closes on Escape",
    async (app) => {
      await app.$("main:not([hidden])").$("button=Edit").click();
      await app.keys("ArrowDown");
      await expect(menu(app).$("aria/Copy FEN")).toBeFocused();
      await app.keys("ArrowDown");
      await expect(menu(app).$("aria/Copy PGN")).toBeFocused();
      nativeKey("enter");
      await expect(app.$("main output")).toHaveText("Copied PGN");
      await app.$("main:not([hidden])").$("button=Edit").click();
      await app.keys("Escape");
      await expect(menu(app)).not.toExist();
    },
  );

  onNewBoard(
    "closes Edit on Escape after Ctrl+Z disables the focused Undo entry",
    async (app) => {
      await play(app, "e2", "e4", "e4");
      const edit = app.$("main:not([hidden])").$("button=Edit");
      await edit.click();
      await app.keys("ArrowDown");
      const undo = menu(app).$("aria/Undo");
      await expect(undo).toBeFocused();
      await app.keys(["Control", "z"]);
      await expect(undo).toBeDisabled();
      await expect(tile("Notation", app).$$("ol li")).toBeElementsArrayOfSize(
        0,
      );
      nativeKey("escape");
      await expect(edit).toHaveAttribute("aria-expanded", "false");
    },
  );

  onNewBoard(
    "closes Edit on Escape after Shift+Tab focuses its title",
    async (app) => {
      const edit = app.$("main:not([hidden])").$("button=Edit");
      await edit.click();
      nativeKey("shift-tab");
      await expect(edit).toBeFocused();
      await expect(edit).toHaveAttribute("aria-expanded", "true");
      nativeKey("escape");
      await expect(edit).toHaveAttribute("aria-expanded", "false");
    },
  );

  for (const key of ["ArrowLeft", "ArrowRight", "Home", "End"]) {
    onNewBoard(
      `keeps the e5 position when pressing ${key} in Edit`,
      async (app) => {
        await play(app, "e2", "e4", "e4");
        await play(app, "e7", "e5", "e5");
        await play(app, "g1", "f3", "Nf3");
        const notation = tile("Notation", app).$("ol");
        await notation.$("button=e5").click();
        await expect(notation.$("button=e5")).toHaveAttribute(
          "aria-current",
          "true",
        );
        const edit = app.$("main:not([hidden])").$("button=Edit");
        await edit.click();
        await app.keys("ArrowDown");
        await expect(menu(app).$("aria/Undo")).toBeFocused();
        await app.keys(key);
        await expect(edit).toHaveAttribute("aria-expanded", "true");
        expect(
          await notation
            .$$('[aria-current="true"]')
            .map((move) => move.getText()),
        ).toEqual(["e5"]);
      },
    );
  }

  onNewBoard(
    "starts with notation and copies added comments and the tablebase to a new board",
    async (app) => {
      await expect(tile("Notation", app).$("ol")).toExist();
      for (const name of ["Comments", "Engine", "Endgame tablebase"])
        await expect(tile(name, app)).not.toExist();
      await showBoardTile("Comments", app);
      await showBoardTile("Endgame tablebase", app);
      const arrangement = {
        Board: { x: 214, y: 86, width: 485, height: 576 },
        "Endgame tablebase": { x: 214, y: 668, width: 485, height: 126 },
        Notation: { x: 705, y: 86, width: 569, height: 548 },
        Comments: { x: 705, y: 640, width: 569, height: 154 },
      };
      await expectTiles(arrangement, app);
      await app.$("header").$("aria/New board").click();
      await expect(
        app.$$("header [role=tab][data-board-tab]"),
      ).toBeElementsArrayOfSize(2);
      await expect(
        app.$$("header [role=tab][data-board-tab]")[1],
      ).toHaveAttribute("aria-selected", "true");
      await expectTiles(arrangement, app);
      await expect(tile("Comments", app).$("aria/Comment")).toBeDisplayed();
      await expect(
        tile("Endgame tablebase", app).$(
          'section[aria-label="Lichess endgame tablebase"]',
        ),
      ).toBeDisplayed();
    },
  );

  onNewBoard(
    "lets notation fill its side and restores comments with the keyboard",
    async (app) => {
      await showBoardTile("Comments", app);
      await showBoardTile("Endgame tablebase", app);
      await chooseBoardTool("View", "Comments", app);
      await chooseBoardTool("View", "Endgame tablebase", app);
      await expectTiles(
        {
          Board: { x: 214, y: 86, width: 485, height: 708 },
          Notation: { x: 705, y: 86, width: 569, height: 708 },
        },
        app,
      );
      expect(
        await app.execute(`
        const notation = document.querySelector('main section[aria-label="Notation"]');
        return notation.getBoundingClientRect().bottom - notation.querySelector("ol").parentElement.getBoundingClientRect().bottom;
      `),
      ).toBe(6);
      await app.$("main:not([hidden])").$("button=View").click();
      for (const name of [
        "Turn the board",
        "Board appearance…",
        "Board",
        "Notation",
        "Engine",
        "Evaluation graph",
        "Comments",
      ]) {
        await app.keys("ArrowDown");
        await expect(menu(app).$(`aria/${name}`)).toBeFocused();
      }
      nativeKey("enter");
      await expect(tile("Comments", app).$("aria/Comment")).toBeDisplayed();
      await expect(menu(app)).not.toExist();
    },
  );

  onNewBoard("opens another board from Game", async (app) => {
    const tabs = app.$$("header [role=tab][data-board-tab]");
    const count = await tabs.length;
    await chooseBoardTool("Game", "New game", app);
    await expect(tabs).toBeElementsArrayOfSize(count + 1);
    await expectBoard(startPositionWithWhiteAtBottom, app);
  });
});
