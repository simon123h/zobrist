import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { expectMove, play } from "./board";
import { importFixture, shareCollections } from "./collection-games";
import { visitPage } from "./desktop-session";
import { expectText } from "./expect-text";
import { answerNextPicker, importPgn, pick } from "./file-picker";
import {
  allCollections,
  documentTab,
  expectCollectionsReady,
  expectFilePickerReady,
  expectSelectedCollection,
  useOnlyAs,
} from "./library";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import {
  boardAction,
  choose,
  inWindow,
  type Rectangle,
  tile,
  tiles,
} from "./tiles";

/** Rates 1. e4 best and 1. e3 as dubious. */
const engine = `#!/bin/sh
echo $$ > "$0.pid"
while read -r command; do
  case "$command" in
    uci) echo 'option name MultiPV type spin default 1 min 1 max 256'; echo uciok ;;
    isready) echo readyok ;;
    go*) echo 'info depth 9 multipv 1 score cp 30 pv e2e4'
      echo 'info depth 9 multipv 2 score cp -50 pv e2e3'
      echo 'bestmove e2e4' ;;
    quit) rm "$0.pid"; exit ;;
  esac
done
`;

describe("the board's position in a collection", () => {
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

  async function useAs(app: WebdriverIO.Browser, role: string) {
    await allCollections(app);
    await useOnlyAs(app, "Browse.zobrist", role);
    await expect(app.$(`section[aria-label="${role}"]`)).toBeDisplayed();
  }

  /** Where the middle of each square is on the screen. */
  async function places(app: WebdriverIO.Browser, squares: string[]) {
    const points = String(
      await app.execute(
        `
      const board = document.querySelector("main[data-game] cg-board").getBoundingClientRect();
      return arguments[0].map(square => [
        screenX + Math.floor(board.x + ("abcdefgh".indexOf(square[0]) + 0.5) * board.width / 8),
        screenY + Math.floor(board.y + (8.5 - Number(square[1])) * board.height / 8)
      ].join(" ")).join(",");
    `,
        squares,
      ),
    );
    return points.split(",").map((point) => point.split(" "));
  }

  async function pointAt(app: WebdriverIO.Browser, square: string) {
    const [place = []] = await places(app, [square]);
    nativePointer("move", ...place);
  }

  /** Presses the button on the first square, checks each other square under the pointer and releases it on the last. */
  async function dragThrough(
    app: WebdriverIO.Browser,
    squares: [string, ...string[]],
    check: (square: string) => Promise<unknown>,
    button = "1",
  ) {
    const points = await places(app, squares);
    nativePointer("move", ...(points[0] ?? []), "press", button);
    try {
      for (const [index, square] of squares.entries()) {
        if (index === 0) continue;
        nativePointer("move", ...(points[index] ?? []));
        await check(square);
      }
    } finally {
      nativePointer("release", button);
    }
  }

  /** Waits until exactly these squares have these marks, each written like "e4 best repertoire". */
  const marked = (app: WebdriverIO.Browser, ...expected: string[]) =>
    app.waitUntil(
      async () =>
        String(
          await app.execute(`
            return Array.from(document.querySelectorAll("main[data-game] [data-marked-square]"))
              .map(square => [square.dataset.markedSquare, ...Array.from(square.children)
                .map(mark => mark.dataset.mark)].join(" "))
              .sort().join();
          `),
        ) === expected.join(),
      { timeoutMsg: `Expected the marks ${expected.join() || "to go"}` },
    );

  it("lists the assigned repertoire and marks only the matching destination while pointing and dragging", async () => {
    await onCollection(async (app) => {
      await useAs(app, "White repertoire");
      await app.$("nav").$("aria/Opening repertoire").click();
      const page = app.$('main[data-section="Opening repertoire"]');
      await expectCollectionsReady(app);
      await page
        .$('section[aria-label="White repertoire"]')
        .$("aria/Browse.zobrist")
        .click();
      await expectSelectedCollection(app, browse);
      await app.$("header").$("aria/New board").click();
      const toggle = app.$('button[aria-label="Repertoire moves"]');
      await expect(toggle).toHaveAttribute("aria-pressed", "true");
      await marked(app);
      await pointAt(app, "e2");
      await marked(app, "e4 repertoire");
      await pointAt(app, "e5");
      await marked(app);
      await dragThrough(app, ["e2", "e4", "e3", "e4"], () =>
        marked(app, "e4 repertoire"),
      );
      await expectMove(app, "e4");
      await marked(app);
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-pressed", "false");
      await app.keys("ArrowLeft");
      await pointAt(app, "d2");
      await pointAt(app, "e2");
      await marked(app);
    });
  });

  it("gives hints for both sides from one repertoire for both colors", async () => {
    const role = "Repertoire for both colours";
    await onCollection(async (app) => {
      await useAs(app, role);
      await app.$("nav").$("aria/Opening repertoire").click();
      const page = app.$('main[data-section="Opening repertoire"]');
      await expect(
        page.$(`section[aria-label="${role}"]`).$("aria/Browse.zobrist"),
      ).toBeDisplayed();
      await expect(page.$("p*=Use as")).not.toExist();
      await app.$("header").$("aria/New board").click();
      await expect(
        app.$('button[aria-label="Repertoire moves"]'),
      ).toHaveAttribute("aria-pressed", "true");
      const hinted = (square: string) => marked(app, `${square} repertoire`);
      await dragThrough(app, ["e2", "e4"], hinted);
      await expectMove(app, "e4");
      await dragThrough(app, ["e7", "e5"], hinted);
      await expectMove(app, "e5");
    });
    await visitPage(directory, "Files", async (app) => {
      await expect(
        app.$(`section[aria-label="${role}"]`).$("aria/Browse.zobrist"),
      ).toBeDisplayed();
    });
  });

  it("marks the repertoire by the settings or by the choice of a board, never in the game", async () => {
    /** Holds the pieces one after the other and puts each back on its square. */
    const shown = async (
      app: WebdriverIO.Browser,
      squares: Record<string, string[]>,
    ) => {
      for (const [from, targets] of Object.entries(squares))
        await dragThrough(app, [from, "e5", from], () =>
          marked(app, ...targets.map((square) => `${square} repertoire`)),
        );
    };
    const openings = { c2: ["c4"], e2: ["e4"], g1: ["f3"], h2: [] };
    const replies = { a7: [], d7: ["d5"], g8: ["f6"] };
    const none = { c2: [], e2: [], g1: [], h2: [] };
    const toggle = (app: WebdriverIO.Browser) =>
      app.$('button[aria-label="Repertoire moves"]');
    const newBoard = (app: WebdriverIO.Browser) =>
      app.$("header").$("aria/New board").click();
    const setting = async (app: WebdriverIO.Browser) => {
      await app.$("nav").$("aria/Settings").click();
      return app.$(
        '//main//label[normalize-space(text())="Highlight repertoire moves"]/input',
      );
    };
    await onCollection(async (app) => {
      await useAs(app, "Repertoire for both colours");
      await newBoard(app);
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "true");
      await shown(app, openings);
      await play(app, "d2", "d4", "d4");
      await shown(app, replies);
      // The board draws once per frame, so the arrow has to show before the button goes up.
      const drawn = () => app.$('[cgHash*=",h2,h4,green"]').waitForExist();
      await dragThrough(app, ["h2", "h4"], drawn, "3");
      const pgn = async () =>
        String(
          await app.execute(`
            const game = Number(document.querySelector("main[data-game]").dataset.game);
            return window.__TAURI_INTERNALS__.invoke("answer", {request:{type:"GamePgn", game}})
              .then(({ text }) => text);
          `),
        );
      await app.waitUntil(async () => (await pgn()).includes("%cal"));
      expect(await pgn()).toContain("1. d4 {[%cal Gh2h4]} *");
      await shown(app, replies);
      await play(app, "a7", "a6", "a6");
      await shown(app, { c2: [], g1: [] });
      await app.keys("ArrowLeft");
      await shown(app, replies);
      await toggle(app).click();
      await shown(app, { a7: [], d7: [], g8: [] });

      const highlight = await setting(app);
      await expect(highlight).toBeChecked();
      await highlight.click();
      await expect(highlight).not.toBeChecked();
      await newBoard(app);
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
      await shown(app, none);
      await toggle(app).click();
      await shown(app, openings);
    });
    await visitPage(directory, "Files", async (app) => {
      await expect(await setting(app)).not.toBeChecked();
      await newBoard(app);
      await expect(toggle(app)).toHaveAttribute("aria-pressed", "false");
      await shown(app, none);
    });
  });

  it("frames the squares of a held piece by the engine and by the repertoire", async () => {
    const profile = join(
      directory,
      "data",
      "io.github.echo8134.zobrist.nightly",
    );
    const program = join(directory, "Tester");
    writeFileSync(program, engine, { mode: 0o700 });
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, "engines.json"), JSON.stringify([program]));
    await onCollection(async (app) => {
      const toggle = async (name: string) => {
        await app.$("nav").$("aria/Settings").click();
        await app
          .$(`//main//label[normalize-space(text())="${name}"]/input`)
          .click();
      };
      const liveAnalysis = "Colour the squares of a held piece";
      await useAs(app, "White repertoire");
      await app.$("header").$("aria/New board").click();
      await expect(app.$('button[aria-label="Repertoire moves"]')).toExist();
      await pointAt(app, "e2");
      await marked(app, "e4 repertoire");
      await dragThrough(app, ["e2", "e3", "e2"], () =>
        marked(app, "e3 dubious", "e4 repertoire"),
      );
      await toggle("Rate repertoire moves too");
      await app.$("header [role=tab][data-board-tab]").click();
      await dragThrough(app, ["e2", "e3", "e4"], () =>
        marked(app, "e3 dubious", "e4 best repertoire"),
      );
      await expectMove(app, "e4");
      await marked(app);
      expect(existsSync(`${program}.pid`)).toBe(true);
      await toggle(liveAnalysis);
      await app.waitUntil(() => !existsSync(`${program}.pid`), {
        timeoutMsg: "Expected the engine to end with the setting",
      });
    });
  });

  it("follows a variation while the database is open and stops at close, even during the fade", async () => {
    const source = join(directory, "Lines.pgn");
    writeFileSync(
      source,
      `[Event "Line A"]
[White "Alice"]
[Black "Alex"]
[Result "*"]

1. Nf3 Nf6 2. g3 g6 3. Bg2 *

[Event "Line B"]
[White "Betty"]
[Black "Ben"]
[Result "*"]

1. g3 Nf6 2. Nf3 g6 3. d4 *

[Event "Variation only"]
[White "Cara"]
[Black "Carl"]
[Result "*"]

1. e4 (1. Nf3 Nf6 2. g3 g6 3. c4) e5 *
`,
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      await app.$("header").$("aria/New board").click();
      await app.execute(`
        const original = window.fetch;
        const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
        window.lookups = 0;
        window.fetch = async function(input, options) {
          const response = original.call(window, input, options);
          if (String(input) === endpoint && typeof options?.body === "string" &&
              JSON.parse(options.body).request?.type === "SearchDatabasePosition") {
            window.lookups++;
            if (window.hold) {
              window.hold = false;
              await new Promise(resolve => { window.release = resolve; });
            }
          }
          return response;
        };
      `);
      const count = () => app.execute("return window.lookups");
      await play(app, "e2", "e4", "e4");
      await app.keys("ArrowLeft");
      await expect(
        app.$('main:not([hidden]) ol [aria-current="true"]'),
      ).not.toExist();
      await play(app, "g1", "f3", "Nf3");
      await play(app, "g8", "f6", "Nf6");
      await play(app, "g2", "g3", "g3");
      await play(app, "g7", "g6", "g6");
      await expectText(
        () => app.$('main:not([hidden]) ol ol button[aria-current="true"]'),
        "g6",
      );
      expect(await count()).toBe(0);

      await choose("View", "Add database", app);
      const pane = () => tile("Database", app);
      await expect(pane().$("caption")).toHaveText(/2 games with a next move/);
      await expect(pane().$("aria/Games after Bg2")).toHaveText("1");
      await expect(pane().$("aria/Games after d4")).toHaveText("1");
      await expect(
        pane().$$('table[aria-label="Moves played"] tbody tr'),
      ).toBeElementsArrayOfSize(2);
      const previewed = () => pane().$('table[aria-label="Matching games"]');
      await expect(previewed().$$("tbody tr")).toBeElementsArrayOfSize(2);
      const handlesArrows = await app.execute(
        `const select = arguments[0];
         select.focus();
         return select.dispatchEvent(new KeyboardEvent("keydown", {
           key: "ArrowLeft", cancelable: true, bubbles: true
         }));`,
        await pane().$("select").getElement(),
      );
      expect(handlesArrows).toBe(true);
      await play(app, "c2", "c4", "c4");
      await expect(pane().$("p")).toHaveText("No games match this position.");
      await expect(pane().$("tbody")).not.toExist();
      await app.keys("ArrowLeft");
      await expect(pane().$("aria/Games after d4")).toHaveText("1");
      // Pause any exit animation so a slow runner cannot miss searches during the fade.
      await app.execute(`
        window.hold = true;
        const style = document.createElement("style");
        style.textContent = "section[inert] { animation-play-state: paused !important }";
        document.head.append(style);
      `);
      await app.keys("ArrowLeft");
      await expectMove(app, "g3");
      await app.waitUntil(() => app.execute("return !!window.release"));
      await expect(previewed()).not.toExist();
      const before = await count();
      await pane().moveTo();
      await pane().$("aria/Close Database").click();
      await expect(pane()).not.toExist();
      await app.execute("window.release()");
      await app.keys("ArrowRight");
      await expectMove(app, "g6");
      await app.keys("ArrowLeft");
      await expectMove(app, "g3");
      await app.execute(
        'for (const animation of document.querySelector("section[inert]")?.getAnimations() ?? []) animation.finish()',
      );
      await expect(app.$("main:not([hidden]) section[inert]")).not.toExist();
      await app.keys("ArrowRight");
      await expectMove(app, "g6");
      await app.keys("ArrowLeft");
      await expectMove(app, "g3");
      expect(await count()).toBe(before);
      await choose("View", "Add database", app);
      await expect(pane().$("aria/Games after g6")).toHaveText("2");

      await app.keys("ArrowRight");
      await pane().$("aria/Games after d4").click();
      await expect(pane()).toHaveText(/d4 · 1 game/);
      await expect(pane().$$("tbody tr")).toBeElementsArrayOfSize(1);
      const match = pane().$('button[aria-label="Select Betty – Ben"]');
      await expect(match).toBeDisplayed();
      await expectMove(app, "g6");

      const boards = () => app.$$("header [data-board-tab]");
      await expect(boards()).toBeElementsArrayOfSize(1);
      await nativeClick(app, match, "double");
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expectText(
        () => app.$('header [data-board-tab][aria-selected="true"]'),
        "Betty - Ben",
      );
      const current = () =>
        app.$('main:not([hidden]) ol button[aria-current="true"]');
      await expectText(() => current(), "g6");
      await app.keys("ArrowRight");
      await expectText(() => current(), "d4");
    });
  });

  it("inserts the previewed moves of a transposed game as one line and leaves the collection as it was", async () => {
    const source = join(directory, "Lines.pgn");
    const study = join(directory, "Study.pgn");
    writeFileSync(
      source,
      `[Event "Line A"]
[White "Alice"]
[Black "Alex"]
[Result "*"]

1. e4 e5 *

[Event "Line B"]
[White "Betty"]
[Black "Ben"]
[Result "*"]

1. g3 Nf6 2. Nf3 g6 3. d4 d5 4. Bg2 Bg7 *
`,
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, browse);
      await expectSelectedCollection(app, browse);
      const original = readFileSync(browse);
      await app.$("header").$("aria/New board").click();
      await play(app, "g1", "f3", "Nf3");
      await play(app, "g8", "f6", "Nf6");
      await play(app, "g2", "g3", "g3");
      await play(app, "g7", "g6", "g6");
      await play(app, "f1", "g2", "Bg2");
      await app.keys("ArrowLeft");
      await expectMove(app, "g6");
      await choose("View", "Add database", app);

      const pane = () => tile("Database", app);
      const preview = () => pane().$('aside[aria-label="Game preview"]');
      const step = () => preview().$('button[aria-current="true"]');
      const shown = (label: string) =>
        preview().$('nav[aria-label="Game notation"]').$(`button=${label}`);
      const insert = () => preview().$("button=Insert");
      const notation = () => tile("Notation", app);
      const current = () => notation().$('ol button[aria-current="true"]');
      const mainLine = "ol:not(ol ol) > li > span > button";
      const sideLine = "ol ol > li > span > button";
      const moves = (line: string) =>
        notation()
          .$$(line)
          .map((move) => move.getText());
      const boards = () => app.$$('header [role="tab"][data-board-tab]');
      async function previewTransposition() {
        // The tile keeps the Games tab after the board has walked.
        await pane().$('button[aria-label="Moves"]').click();
        await pane().$("aria/Games after d4").click();
        await expect(pane()).toHaveText(/d4 · 1 game/);
        await pane().$('button[aria-label="Preview Betty – Ben"]').click();
        await expectText(() => step(), "g6");
      }

      await previewTransposition();
      await expect(insert()).toBeDisabled();
      await shown("Nf3").click();
      await expectText(() => step(), "Nf3");
      await expect(insert()).toBeDisabled();
      await shown("Bg2").click();
      await expectText(() => step(), "Bg2");
      await expect(insert()).toBeEnabled();

      // Deliver the click only after the board has walked away from the searched position.
      await app.execute(`
        const original = window.fetch;
        const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
        window.fetch = function(input, options) {
          if (String(input) === endpoint && typeof options?.body === "string" &&
              JSON.parse(options.body).request?.type === "AddDatabaseVariation") {
            window.fetch = original;
            return new Promise((resolve, reject) => {
              window.releaseInsertion = async () => {
                try {
                  const response = await original.call(window, input, options);
                  const answer = await response.clone().json();
                  resolve(response);
                  return answer.answer.type;
                } catch (error) { reject(error); throw error; }
              };
            });
          }
          return original.call(window, input, options);
        };`);
      await insert().click();
      await app.waitUntil(async () =>
        Boolean(
          await app.execute("return window.releaseInsertion !== undefined"),
        ),
      );
      await notation().$("ol").$("button=g3").click();
      await expectText(() => current(), "g3");
      expect(await app.execute("return window.releaseInsertion()")).toBe(
        "Refused",
      );
      await expect(notation().$("ol ol")).not.toExist();
      await notation().$("ol").$("button=g6").click();
      await expectMove(app, "g6");
      await expectText(() => current(), "g6");

      await previewTransposition();
      await shown("Bg2").click();
      await expectText(() => step(), "Bg2");
      await insert().click();
      await expect(notation().$$(sideLine)).toBeElementsArrayOfSize(3);
      expect(await moves(sideLine)).toEqual(["d4", "d5", "Bg2"]);
      expect(await moves(mainLine)).toEqual(["Nf3", "Nf6", "g3", "g6", "Bg2"]);
      await expectText(() => current(), "g6");
      await insert().click();
      await expect(preview().$('[role="status"]')).toHaveText(
        "Already in notation.",
      );
      expect(await moves(sideLine)).toEqual(["d4", "d5", "Bg2"]);
      expect(readFileSync(browse)).toEqual(original);

      await expect(boards()).toBeElementsArrayOfSize(1);
      await nativeClick(
        app,
        pane().$('button[aria-label="Select Betty – Ben"]'),
        "double",
      );
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expectText(
        () =>
          app.$('header [role="tab"][data-board-tab][aria-selected="true"]'),
        "Betty - Ben",
      );
      await expectText(() => current(), "g6");
      await app
        .$('header [role="tab"][data-board-tab][aria-selected="false"]')
        .click();
      await expectText(() => current(), "g6");

      await boardAction("Undo", app).click();
      await expect(notation().$("ol ol")).not.toExist();
      expect(await moves(mainLine)).toEqual(["Nf3", "Nf6", "g3", "g6", "Bg2"]);
      await expectText(() => current(), "g6");
      await boardAction("Redo", app).click();
      await expect(notation().$$(sideLine)).toBeElementsArrayOfSize(3);

      await boardAction("Save", app).click();
      const dialog = app.$("dialog:modal");
      await expect(dialog.$("h2")).toHaveText("Save game");
      await answerNextPicker("PickPgnPath", study, app);
      await dialog.$("button=New PGN…").click();
      await expect(dialog.$("aria/Save")).toBeEnabled();
      await dialog.$("aria/Save").click();
      await expect(dialog).not.toExist();
      expect(readFileSync(study, "utf8")).toContain(
        "1. Nf3 Nf6 2. g3 g6 3. Bg2 (3. d4 d5 4. Bg2) *",
      );

      await app
        .$(
          'header [role="tablist"] > :nth-child(1 of :has(> [data-board-tab])) > [aria-label^="Close "]',
        )
        .click();
      await expect(boards()).toBeElementsArrayOfSize(1);
      await pick("File", study, app);
      await expect(documentTab(app, study)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await nativeClick(
        app,
        app.$("main:not([hidden]) table tbody tr"),
        "double",
      );
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expect(notation().$$(sideLine)).toBeElementsArrayOfSize(3);
      expect(await moves(sideLine)).toEqual(["d4", "d5", "Bg2"]);
      expect(await moves(mainLine)).toEqual(["Nf3", "Nf6", "g3", "g6", "Bg2"]);
      expect(readFileSync(browse)).toEqual(original);
    });
  }).timeout(60_000);

  it("follows the board and distinguishes final positions, no matches and unreadable collections", async () => {
    await onSharedCollection(async (app, browse) => {
      await app.$("header").$("aria/New board").click();
      await choose("View", "Add database", app);
      const pane = tile("Database", app).$('section[aria-label="Databases"]');
      await expect(pane.$("aria/Games after c4")).toBeDisplayed();
      await play(app, "e2", "e4", "e4");
      await expect(pane.$("aria/Games after e5")).toBeDisplayed();
      await expect(
        pane.$$('table[aria-label="Moves played"] tbody tr'),
      ).toBeElementsArrayOfSize(1);
      await play(app, "e7", "e5", "e5");
      await expect(pane.$("p")).toHaveText("All matching games end here.");
      await pane.$("button=Games").click();
      await expect(pane.$("span=Ada - Ben")).toBeDisplayed();
      await play(app, "g1", "f3", "Nf3");
      await expect(pane.$("p")).toHaveText("No games match this position.");
      const moved = join(directory, "Moved.zobrist");
      renameSync(browse, moved);
      await app.keys("ArrowLeft");
      await expect(pane.$('[role="alert"]')).toHaveText(/File unavailable/);
      renameSync(moved, browse);
      await pane.$("button=Retry").click();
      await expect(pane.$("span=Ada - Ben")).toBeDisplayed();
    });
  });

  it("opens a matching game from below the moves without another lookup", async () => {
    await onSharedCollection(async (app, _browse) => {
      await app.$("header").$("aria/New board").click();
      await choose("View", "Add database", app);
      const pane = () => tile("Database", app);
      const games = () => pane().$('table[aria-label="Matching games"]');
      await expect(pane().$("aria/Games after c4")).toBeDisplayed();
      await expect(games().$$("tbody tr")).toBeElementsArrayOfSize(4);
      await app.execute(`
        const original = window.fetch;
        window.lookups = 0;
        window.fetch = function(input, options) {
          if (typeof options?.body === "string" &&
              options.body.includes("SearchDatabasePosition")) window.lookups++;
          return original.call(window, input, options);
        };
      `);
      const count = () => app.execute("return window.lookups");
      const boards = () => app.$$("header [data-board-tab]");
      const opened = () =>
        app.$('header [data-board-tab][aria-selected="true"]');
      const current = () =>
        app.$('main:not([hidden]) ol button[aria-current="true"]');
      const match = () => games().$('button[aria-label="Select Ada – Ben"]');

      await play(app, "e2", "e4", "e4");
      await expect(pane().$("aria/Games after e5")).toBeDisplayed();
      await expect(games()).toHaveText(/Ada[\s\S]*1-0[\s\S]*2024/);
      expect(await count()).toBe(1);
      await play(app, "e7", "e5", "e5");
      await expect(pane().$("p")).toHaveText("All matching games end here.");
      await expect(match()).toBeDisplayed();
      expect(await count()).toBe(2);

      await nativeClick(app, match(), "double");
      await expect(boards()).toBeElementsArrayOfSize(2);
      await expectText(() => opened(), "Ada - Ben");
      await expectText(() => current(), "e5");

      await app.$('header [data-board-tab][aria-selected="false"]').click();
      await app.keys("ArrowLeft");
      await expectText(() => current(), "e4");
      await expect(pane().$("aria/Games after e5")).toBeDisplayed();
      await nativeClick(app, match(), "double");
      await expect(boards()).toBeElementsArrayOfSize(3);
      await expectText(() => opened(), "Ada - Ben");
      await expectText(() => current(), "e4");
    });
  });

  it("cites and inserts a matching game from the list beside the board", async () => {
    await onSharedCollection(async (app, _browse) => {
      await app.$("header").$("aria/New board").click();
      await choose("View", "Add database", app);
      const pane = () => tile("Database", app);
      const act = async (name: string) => {
        await nativeClick(
          app,
          pane()
            .$('table[aria-label="Matching games"]')
            .$('button[aria-label="Select Ada – Ben"]'),
          "right",
        );
        await app
          .$('[role="menu"][aria-label="Game actions"]')
          .$(`[role="menuitem"][aria-label="${name}"]`)
          .click();
      };
      await act("Cite in New game");
      const cited = pane().$(
        "p=Cited at the start. Reference Games has a copy.",
      );
      await expect(cited).toBeDisplayed();
      // The line is as high as its text and leaves the rest of the tile to the games.
      const spare = await app.execute(
        `const text = document.createRange();
        text.selectNodeContents(arguments[0]);
        const { paddingTop, paddingBottom } = getComputedStyle(arguments[0]);
        return arguments[0].clientHeight - parseFloat(paddingTop) - parseFloat(paddingBottom) - text.getBoundingClientRect().height;`,
        await cited.getElement(),
      );
      expect(Number(spare)).toBeLessThan(10);
      await expect(
        tile("Notation", app).$("button*=Ada – Ben"),
      ).toBeDisplayed();
      await act("Insert into New game");
      await expect(tile("Notation", app).$("button=e4")).toBeDisplayed();
      await act("Insert into New game");
      await expect(
        pane().$("p=New game already has all moves of this game"),
      ).toBeDisplayed();
    });
  });

  it("keeps a whole game in view below many moves and reaches it by keyboard", async () => {
    const source = join(directory, "First moves.pgn");
    const first =
      "a3 a4 b3 b4 c3 c4 d3 d4 e3 e4 f3 f4 g3 g4 h3 h4 Na3 Nc3 Nf3 Nh3";
    writeFileSync(
      source,
      first
        .split(" ")
        .map(
          (move, index) =>
            `[White "Ada ${index + 1}"]\n[Black "Ben"]\n[Result "*"]\n\n1. ${move} *\n\n`,
        )
        .join(""),
    );
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, browse);
      await app.$("header").$("aria/New board").click();
      await choose("View", "Add database", app);
      const pane = tile("Database", app);
      await expect(
        pane.$$('table[aria-label="Moves played"] tbody tr'),
      ).toBeElementsArrayOfSize(20);
      const games = pane.$('table[aria-label="Matching games"]');
      await expect(games.$$("tbody tr")).toBeElementsArrayOfSize(20);
      await expect(pane.$("span=20 games")).toBeDisplayed();
      for (const [width, height] of [
        [1280, 800],
        [640, 720],
      ] as const) {
        await app.setWindowSize(width, height);
        // Nothing has scrolled yet, so the row must fit inside every box that clips it.
        await app.waitUntil(
          async () =>
            app.execute<boolean, [WebdriverIO.Element]>(
              `const row = arguments[0].getBoundingClientRect();
               for (let box = arguments[0].parentElement; box; box = box.parentElement) {
                 if (getComputedStyle(box).overflowY === "visible") continue;
                 const edge = box.getBoundingClientRect();
                 if (row.top < edge.top - 1 || row.bottom > edge.bottom + 1) return false;
               }
               return row.height > 0 && row.bottom <= innerHeight + 1;`,
              await games.$("tbody tr").getElement(),
            ),
          { timeoutMsg: `Expected a whole game at ${width} × ${height}` },
        );
      }
      await games.$('button[aria-label="Select Ada 1 – Ben"]').click();
      await app.keys("ArrowDown");
      await expectText(() => games.$('tr[aria-selected="true"]'), /Ada 2/);
      await app.keys("Enter");
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
      await expectText(
        () => app.$('header [data-board-tab][aria-selected="true"]'),
        "Ada 2 - Ben",
      );
    });
  });

  it("puts the games beside the moves in a wide, low tile and keeps the border that the player drags", async () => {
    const border = 'hr[aria-label="Resize moves and games"]';
    type Box = Rectangle & Record<"left" | "top" | "right" | "bottom", number>;
    const layout = (tree: unknown) =>
      JSON.stringify({
        layout: "Custom",
        tiles: ["Board", "Notation", "Database"].map((name) => ({
          name,
          kind: name,
        })),
        tree,
      });
    const belowTheBoard = layout({
      direction: "column",
      parts: [
        {
          share: 0.6,
          tree: {
            direction: "row",
            parts: [
              { share: 0.5, tree: "Board" },
              { share: 0.5, tree: "Notation" },
            ],
          },
        },
        { share: 0.4, tree: "Database" },
      ],
    });
    const besideTheBoard = layout({
      direction: "row",
      parts: [
        { share: 0.4, tree: "Board" },
        { share: 0.3, tree: "Notation" },
        { share: 0.3, tree: "Database" },
      ],
    });
    /** Opens a board with the layout and waits until its database tile shows games. */
    async function openBoard(app: WebdriverIO.Browser, saved: string) {
      await app.execute(
        'localStorage.setItem("zobrist.nightly.defaultLayout.v1", arguments[0]);',
        saved,
      );
      const tabs = () => app.$$("header [data-board-tab]");
      const open = await tabs().length;
      await app.$("header").$("aria/New board").click();
      // Until the new tab is there, the lookup below finds the list of the board before it.
      await expect(tabs()).toBeElementsArrayOfSize(open + 1);
      await expect(
        tile("Database", app).$('table[aria-label="Matching games"]'),
      ).toBeDisplayed();
    }
    const boxes = (app: WebdriverIO.Browser) =>
      inWindow<Record<"moves" | "line" | "games", Box>>(
        app,
        `const line = document.querySelector('main:not([hidden]) ' + arguments[0]);
        return Object.fromEntries([
          ["moves", line.previousElementSibling], ["line", line], ["games", line.nextElementSibling],
        ].map(([name, element]) => [name, element.getBoundingClientRect().toJSON()]));`,
        border,
      );
    async function drag(app: WebdriverIO.Browser, x: number, y: number) {
      const { line } = await boxes(app);
      const [left, top] = String(
        await app.execute('return screenX + " " + screenY;'),
      )
        .split(" ")
        .map(Number);
      const from = [
        (left ?? 0) + line.x + line.width / 2,
        (top ?? 0) + line.y + line.height / 2,
      ].map(Math.round);
      nativePointer("move", ...from.map(String), "press", "1");
      nativePointer(
        "move",
        String((from[0] ?? 0) + x),
        String((from[1] ?? 0) + y),
        "release",
        "1",
      );
    }
    await onCollection(async (app) => {
      await app.setWindowSize(1280, 800);
      await openBoard(app, belowTheBoard);
      const wide = await boxes(app);
      expect(wide.games.left).toBeGreaterThanOrEqual(wide.moves.right);
      expect(wide.games.top).toBe(wide.moves.top);
      expect(wide.games.height).toBe(wide.moves.height);
      await drag(app, -120, 0);
      await app.waitUntil(async () => {
        const { games } = await boxes(app);
        return Math.abs(games.width - wide.games.width - 120) < 12;
      });
      await expect(tile("Database", app).$(border)).toHaveAttribute(
        "aria-valuenow",
        "32",
      );

      await openBoard(app, besideTheBoard);
      const narrow = await boxes(app);
      expect(narrow.games.top).toBeGreaterThanOrEqual(narrow.moves.bottom);
      expect(narrow.games.left).toBe(narrow.moves.left);
      await drag(app, 0, 100);
      await app.waitUntil(
        async () => (await boxes(app)).moves.height > narrow.moves.height + 50,
      );
      await nativeClick(app, tile("Database", app).$(border), "double");
      await app.waitUntil(
        async () => (await boxes(app)).moves.height === narrow.moves.height,
      );
    });
    await visitPage(directory, "Files", async (app) => {
      await app.setWindowSize(1280, 800);
      await openBoard(app, belowTheBoard);
      const line = tile("Database", app).$(border);
      await expect(line).toHaveAttribute("aria-valuenow", "32");
      await app.execute("arguments[0].focus();", await line.getElement());
      nativeKey("home");
      await expect(line).toHaveAttribute("aria-valuenow", "20");
      nativeKey("right");
      await expect(line).toHaveAttribute("aria-valuenow", "22");
    });
  }).timeout(60000);

  it("offers a named database and a separate comparison beside the engine", async () => {
    await onSharedCollection(async (app, browse) => {
      await app.$("header").$("aria/New board").click();
      const tools = app.$(
        'main:not([hidden]) button[aria-label="Database options"]',
      );
      const compare = app.$('main:not([hidden]) button[aria-label="Compare"]');
      await expect(compare).toHaveText("");
      await expect(compare.$("svg")).toBeDisplayed();
      expect(
        await app.execute(`
        const row = document.querySelector("main:not([hidden]) output").parentElement;
        return [...row.querySelectorAll("button")].sort((a,b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map(button => button.getAttribute("aria-label"));
      `),
      ).toEqual([
        "Game",
        "Edit",
        "View",
        "Layout",
        "Analysis",
        "Training",
        "Save",
        "Undo",
        "Redo",
        "Start engine analysis",
        "Engine options",
        "Compare",
        "Database options",
        "Zobrist Cloud",
        "Cloud options",
        "Repertoire moves",
      ]);
      await tools.click();
      const menu = app.$('[role="menu"][aria-label="Database options"]');
      await expect(menu.$("button=Browse")).toBeEnabled();
      await expect(
        app.$('section[aria-label="Database comparison"]'),
      ).not.toExist();
      await menu.$("button=Browse").click();
      const reference = app.$('select[aria-label="Reference database"]');
      await expect(reference).toHaveValue(browse);
      await tools.click();
      await menu.$("button=Choose comparison sources…").click();
      await expect(
        app.$('fieldset[aria-label="Choose comparison sources"]'),
      ).toBeDisplayed();
      await app.keys("Escape");
      await app
        .$('main:not([hidden]) button[aria-label="Close comparison"]')
        .click();
      await expect(
        app.$('section[aria-label="Database comparison"]'),
      ).not.toExist();
      await expect(reference).toHaveValue(browse);
      await expect(
        app.$('section[aria-label="Engine analysis"]'),
      ).not.toExist();
    });
  });

  it("uses the same frequency scale for 100 and 99 games at the minimum tile width", async () => {
    const source = join(directory, "Close counts.pgn");
    const games = (move: string) => `[Result "*"]\n\n1. ${move} *\n\n`;
    writeFileSync(source, games("e4").repeat(100) + games("d4").repeat(99));
    await visitPage(directory, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, browse);
      await app.$("header").$("aria/New board").click();
      await choose("View", "Add database", app);
      const database = tile("Database", app);
      await expect(database.$("caption")).toHaveText(
        /199 games with a next move/,
      );
      const { Board } = await tiles(app);
      if (!Board) throw new Error("Missing board tile");
      const y = Board.y + 40;
      await app
        .action("pointer")
        .move({ x: Board.x + Board.width + 3, y })
        .down()
        .move({ x: 1200, y, duration: 100 })
        .up()
        .perform();
      await app.waitUntil(async () => {
        const { Database } = await tiles(app);
        return Database?.width === 270;
      });
      const bars = await inWindow<
        { count: string; track: number; filled: number }[]
      >(
        app,
        `return Array.from(document.querySelectorAll('table[aria-label="Moves played"] tbody td:nth-child(2)'), cell => {
          const track = cell.querySelector('span[aria-hidden]');
          return {
            count: cell.textContent.trim(),
            track: track.getBoundingClientRect().width,
            filled: track.firstElementChild.getBoundingClientRect().width,
          };
        })`,
      );
      expect(bars.map(({ count }) => count)).toEqual(["100", "99"]);
      const [larger, smaller] = bars;
      if (!larger || !smaller) throw new Error("Missing frequency bars");
      expect(larger.track).toBe(smaller.track);
      expect(larger.filled).toBeGreaterThan(smaller.filled);
      expect(smaller.filled).toBeGreaterThan(0);
    });
  });
});
