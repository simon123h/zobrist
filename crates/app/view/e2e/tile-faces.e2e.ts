import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@wdio/globals";
import { chooseBoardTool, clickSquare, expectBoard } from "./board";
import { openEngines } from "./engine-session";
import { pick } from "./file-picker";
import { nativeKey } from "./native-key";
import { nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import {
  choose,
  expectTiles,
  inWindow,
  listed,
  menu,
  type Rectangle,
  rectangleOf,
  tile,
  tiles,
  title,
  viewEntries,
} from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

const afterE4 = [
  "rnbqkbnr",
  "pppppppp",
  "........",
  "........",
  "....P...",
  "........",
  "PPPP.PPP",
  "RNBQKBNR",
];
const afterE5 = [
  "rnbqkbnr",
  "pppp.ppp",
  "........",
  "....p...",
  "....P...",
  "........",
  "PPPP.PPP",
  "RNBQKBNR",
];

// With the icon bar collapsed, the tile area of a window of 1280 by 800 pixels starts at
// 48, 80 and is 1232 by 720 pixels.
const board = { x: 54, y: 86, width: 558, height: 708 };
const notation = { x: 618, y: 86, width: 656, height: 708 };
const boardOverEngine = { x: 54, y: 86, width: 558, height: 576 };
const engineUnderBoard = { x: 54, y: 668, width: 558, height: 126 };
const notationOverComments = { x: 618, y: 86, width: 656, height: 548 };
const commentsUnderNotation = { x: 618, y: 640, width: 656, height: 154 };
// The comments keep their minimum height of 120 pixels, and the notation and the databases
// share the rest of the column.
const withDatabases = {
  Notation: { x: 618, y: 86, width: 656, height: 252 },
  Comments: { x: 618, y: 344, width: 656, height: 120 },
  Database: { x: 618, y: 470, width: 325, height: 324 },
  "Database 2": { x: 949, y: 470, width: 325, height: 324 },
};
// After the drags that bring each tile to its minimum size.
const arranged = {
  Board: { x: 54, y: 86, width: 984, height: 578 },
  "Endgame tablebase": { x: 54, y: 670, width: 489, height: 124 },
  Engine: { x: 549, y: 670, width: 489, height: 124 },
  Notation: { x: 1044, y: 86, width: 230, height: 170 },
  Comments: { x: 1044, y: 262, width: 230, height: 532 },
};

describe("the faces in their tiles", function () {
  this.timeout(60_000);
  const work = mkdtempSync(join(tmpdir(), "zobrist-tile-faces-"));
  const engine = join(work, "five-lines");
  let app: WebdriverIO.Browser;
  let leave: () => void;
  let left: Promise<void>;

  const moves = () => tile("Notation", app).$("ol");
  const move = (text: string) => moves().$(`button=${text}`);
  /** The moves as the notation writes them, with the current move in brackets. */
  const written = () =>
    inWindow<string[]>(
      app,
      `return [...document.querySelectorAll('main section[aria-label="Notation"] ol button')].map(
        (move) => move.hasAttribute("aria-current") ? "[" + move.textContent + "]" : move.textContent,
      );`,
    );
  /** The notation changes when Rust has answered, so it is right only after that answer. */
  async function expectWritten(expected: string[]) {
    await app
      .waitUntil(async () => isDeepStrictEqual(await written(), expected))
      .catch(() => undefined);
    expect(await written()).toEqual(expected);
  }
  async function playOnBoard(from: string, to: string, text: string) {
    await clickSquare(from, app);
    await clickSquare(to, app);
    // The mark of the current move goes to another button, and the button that carried it
    // stays. So every look reads the notation anew.
    const marked = async () =>
      (await written()).filter((each) => each.startsWith("["));
    await app
      .waitUntil(async () => isDeepStrictEqual(await marked(), [`[${text}]`]))
      .catch(() => undefined);
    expect(await marked()).toEqual([`[${text}]`]);
  }
  const analysisLines = () =>
    tile("Engine", app)
      .$$("ol li")
      .map(async (line) => [
        await line.$("strong").getText(),
        await line.$("span").getText(),
      ]);
  const enginePid = () => Number(readFileSync(`${engine}.pid`, "utf8"));
  const commandsTo = (pid: number) =>
    readFileSync(`${engine}.${pid}.commands`, "utf8").split("\n");
  async function expectChecked(name: string, checked: boolean) {
    await title("View", app).click();
    await expect(menu(app).$(`aria/${name}`)).toHaveAttribute(
      "aria-checked",
      String(checked),
    );
    await title("View", app).click();
    await expect(menu(app)).not.toExist();
  }
  async function expectTile(name: string, expected: Rectangle) {
    await app
      .waitUntil(async () =>
        isDeepStrictEqual((await tiles(app))[name], expected),
      )
      .catch(() => undefined);
    expect((await tiles(app))[name]).toEqual(expected);
  }
  /**
   * Drags the gap at the right or the lower edge of a tile to a place in the window. The gap
   * stops where a tile reaches its minimum size.
   */
  async function dragGapAt(name: string, edge: "right" | "bottom", to: number) {
    const from = await inWindow<{ x: number; y: number }>(
      app,
      `const [name, edge] = arguments;
      const tile = document.querySelector('main section[aria-label="' + name + '"]').getBoundingClientRect();
      const orientation = edge === "right" ? "vertical" : "horizontal";
      const gap = [...document.querySelectorAll('main hr[aria-orientation="' + orientation + '"]')]
        .map((each) => each.getBoundingClientRect())
        .find((each) =>
          edge === "right"
            ? each.x === tile.right && each.y <= tile.y && each.bottom >= tile.bottom
            : each.y === tile.bottom && each.x <= tile.x && each.right >= tile.right,
        );
      return { x: Math.round(gap.x + gap.width / 2), y: Math.round(gap.y + gap.height / 2) };`,
      name,
      edge,
    );
    await app
      .action("pointer")
      .move(from)
      .down()
      .move({ ...from, [edge === "right" ? "x" : "y"]: to, duration: 100 })
      .up()
      .perform();
  }
  /**
   * What is cut off in a tile: a control or a text that comes closer than 8 pixels to a side
   * of the tile, that lies outside the tile or outside the control around it, or that a box
   * clips at a side, or a control whose middle lies under the handle. What scrolls inside
   * the tile may lie above or below the part that shows, as long as that part is high enough
   * to show it whole.
   */
  const cutOff = (name: string) =>
    inWindow<string[]>(
      app,
      `const tile = document.querySelector('main section[aria-label="' + arguments[0] + '"]');
      const box = tile.getBoundingClientRect();
      const found = new Set();
      const buttons = tile.querySelector('[aria-label="Close ' + arguments[0] + '"]').parentElement;
      const handle = buttons.firstElementChild.getBoundingClientRect();
      const scrollerOf = (element) => {
        for (let each = element; each && each !== tile; each = each.parentElement)
          if (["auto", "scroll"].includes(getComputedStyle(each).overflowY) && each.localName !== "textarea") return each;
        return null;
      };
      const check = (what, rect, element) => {
        if (rect.width === 0 || rect.height === 0) return;
        if (rect.left < box.left + 8 || rect.right > box.right - 8)
          found.add(what + " is less than 8 pixels from a side of the tile");
        const scroller = scrollerOf(element.parentElement);
        const frame = scroller ? scroller.getBoundingClientRect() : rect;
        if (frame.top < box.top || frame.bottom > box.bottom)
          found.add(what + " lies outside the tile");
        if (scroller && scroller.clientHeight < Math.floor(rect.height))
          found.add(what + " is higher than the part that scrolls");
        const middle = { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
        if (!buttons.contains(element) &&
            middle.x > handle.left && middle.x < handle.right &&
            middle.y > handle.top && middle.y < handle.bottom)
          found.add(what + " lies under the handle of the tile");
      };
      for (const control of tile.querySelectorAll("button, textarea, input, select, output, table"))
        check(control.getAttribute("aria-label") ?? control.textContent, control.getBoundingClientRect(), control);
      const texts = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
      while (texts.nextNode()) {
        const text = texts.currentNode;
        if (!text.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        const control = text.parentElement.closest("button")?.getBoundingClientRect();
        for (const rect of range.getClientRects()) {
          check('"' + text.textContent + '"', rect, text.parentElement);
          if (control && (rect.left < control.left || rect.right > control.right))
            found.add('"' + text.textContent + '" lies outside its button');
        }
      }
      for (const each of tile.querySelectorAll("*"))
        if (each.scrollWidth > each.clientWidth && getComputedStyle(each).overflowX !== "visible")
          found.add("a " + each.localName + " clips its content at a side");
      return [...found];`,
      name,
    );
  /**
   * Nothing in the tile is cut off. A picture of the window with the focus on the close
   * control of the tile, which shows the control, lets the eye check what the numbers cannot.
   */
  async function expectWhole(name: string, picture: string) {
    expect(await cutOff(name)).toEqual([]);
    await inWindow(
      app,
      `document.querySelector('main section[aria-label="' + arguments[0] + '"] [aria-label^="Close "]').focus();`,
      name,
    );
    await expect(tile(name, app).$(`aria/Close ${name}`)).toHaveStyle({
      opacity: "1",
    });
    await app.saveScreenshot(`${screenshots}/tile-minimum-${picture}.png`);
  }
  async function expectAlive(pid: number) {
    expect(() => process.kill(pid, 0)).not.toThrow();
  }
  async function expectExit(pid: number) {
    await app.waitUntil(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeoutMsg: `The engine process ${pid} still exists` },
    );
  }

  // One app with a default engine serves every check, so the checks build on each other.
  before(async () => {
    mkdirSync(screenshots, { recursive: true });
    copyFileSync(new URL("./analysis-engine.sh", import.meta.url), engine);
    chmodSync(engine, 0o700);
    await new Promise<void>((entered, failed) => {
      left = openEngines(work, async (session) => {
        app = session;
        entered();
        await new Promise<void>((done) => {
          leave = done;
        });
      });
      left.catch(failed);
    });
    await app.setWindowSize(1280, 800);
    // The control takes a click only after the page has its list of engines.
    await expect(
      app.$("main:not([hidden])").$("aria/Add engine…"),
    ).toBeEnabled();
    await pick("Engine", engine, app);
    await expect(
      app.$("main:not([hidden]) li").$("span=Default"),
    ).toBeDisplayed();
    await app.$("header").$("aria/New board").click();
  });

  after(async () => {
    leave();
    await left;
    removeFolder(work);
  });

  it("shows the start of a game in the tile Notation, and the notation follows the board", async () => {
    await expectTiles({ Board: board, Notation: notation }, app);
    expect(
      await tile("Notation", app)
        .$$("button")
        .map(
          async (button) =>
            (await button.getAttribute("aria-label")) ??
            (await button.getText()),
        ),
    ).toEqual([
      "Open game",
      "Paste PGN / FEN",
      "Board editor",
      "Move Notation",
      "Maximize Notation",
      "Close Notation",
    ]);
    expect(await written()).toEqual([]);

    await playOnBoard("e2", "e4", "e4");
    await playOnBoard("e7", "e5", "e5");

    expect(await written()).toEqual(["e4", "[e5]"]);
    await expect(moves().$("li")).toHaveText("1.e4");
  });

  it("goes to a move that is clicked in the tile, and the arrow keys walk the game from there", async () => {
    await move("e4").click();

    await expectBoard(afterE4, app);
    expect(await written()).toEqual(["[e4]", "e5"]);

    await app.keys("ArrowRight");

    await expectBoard(afterE5, app);
    expect(await written()).toEqual(["e4", "[e5]"]);
  });

  it("opens the menu of a move at the pointer and inside the window", async () => {
    // The driver sends right-button presses and releases without the browser's contextmenu event.
    const point = await inWindow<{ x: number; y: number }>(
      app,
      `const moves = document.querySelectorAll('main section[aria-label="Notation"] ol button');
      const rect = moves[moves.length - 1].getBoundingClientRect();
      const x = Math.floor(rect.x + rect.width / 2);
      const y = Math.floor(rect.y + rect.height / 2);
      document.elementFromPoint(x, y).dispatchEvent(new MouseEvent("contextmenu", {
        bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y,
      }));
      return { x, y };`,
    );

    const tools = app.$('[role="menu"][aria-label="Move tools"]');
    await expect(tools.$("aria/Delete the rest")).toBeDisplayed();
    expect(await tools.getLocation()).toEqual(point);
    const size = await tools.getSize();
    expect(point.x + size.width).toBeLessThanOrEqual(1280);
    expect(point.y + size.height).toBeLessThanOrEqual(800);
    await expect(tools.$("button:last-child")).toHaveAttribute(
      "aria-label",
      "Move times…",
    );
    await tools.$("aria/Position symbol").click();
    await expect(
      app.$('[role="menu"][aria-label="Position symbol"]'),
    ).toBeDisplayed();

    await app.keys("Escape");
    await app.keys("Escape");
    await expect(tools).not.toExist();
  });

  it("lists every kind in View: one entry with a check mark for a kind that opens once, and Add database", async () => {
    await title("View", app).click();

    expect(await listed(app)).toEqual(viewEntries);
    expect(
      await menu(app)
        .$$('[aria-checked="true"]')
        .map((entry) => entry.getText()),
    ).toEqual(["Board", "Notation"]);
    await title("View", app).click();
    await expect(menu(app)).not.toExist();
  });

  it("puts the engine under the board with 18 percent of the height, and it analyses the position", async () => {
    expect(existsSync(`${engine}.pid`)).toBe(false);
    await choose("View", "Engine", app);

    await expectTiles(
      { Board: boardOverEngine, Engine: engineUnderBoard, Notation: notation },
      app,
    );
    const analysis = tile("Engine", app).$(
      'section[aria-label="Engine analysis"]',
    );
    await expect(analysis.$("h2")).toHaveText("Engine A");
    await expect(analysis.$("header small")).toHaveText("depth 8");
    await app.waitUntil(async () => (await analysisLines()).length > 0, {
      timeoutMsg: "The engine tile shows no line of analysis",
    });
    expect(await analysisLines()).toEqual([["+0.30", "2. Nf3 Nc6"]]);
    await expectChecked("Engine", true);
    await app.saveScreenshot(`${screenshots}/tile-faces-engine.png`);
  });

  it("cancels a drag and moves the running engine above and beside a database", async () => {
    const pid = enginePid();
    const upper = { ...notation, height: 386 };
    const reference = { x: 618, y: 478, width: 656, height: 316 };
    const initial = {
      Board: boardOverEngine,
      Engine: engineUnderBoard,
      Notation: upper,
      Database: reference,
    };
    await choose("View", "Add database", app);
    await expectTiles(initial, app);
    const grip = 'main button[aria-label="Move Engine"]';
    const { x, y } = await rectangleOf(grip, app);
    const origin = await inWindow<{ x: number; y: number }>(
      app,
      "return { x: screenX, y: screenY };",
    );
    const to = (across: number, down: number) => [
      "move",
      String(Math.round(origin.x + across)),
      String(Math.round(origin.y + down)),
    ];
    // The grip captures the pointer, and only real input reaches a capture.
    // The halfway stop shows that the tile follows the held button before the pointer goes on.
    const drag = async () => {
      nativePointer(
        ...to(x + 10, y + 10),
        "press",
        "1",
        ...to((x + 10 + 946) / 2, (y + 10 + 490) / 2),
      );
      await expect(app.$('[data-moving="Engine"]')).toExist();
      nativePointer(...to(946, 490));
    };
    try {
      await drag();
      await expect(app.$('[data-side="above"][data-active]')).toBeDisplayed();
      await expectTiles(initial, app);
      await app.keys("Escape");
      await expect(app.$('[data-moving="Engine"]')).not.toExist();
    } finally {
      nativePointer("release", "1");
    }
    await expectTiles(initial, app);
    await expect(app.$('[role="menu"]')).not.toExist();

    try {
      await drag();
    } finally {
      nativePointer("release", "1");
    }
    await expectTiles(
      {
        Board: board,
        Notation: upper,
        Engine: { ...reference, height: 155 },
        Database: { ...reference, y: 639, height: 155 },
      },
      app,
    );
    await app.$(grip).click();
    await app.$('[role="menuitem"][aria-label="Move right of"]').click();
    await app.keys("ArrowUp");
    await expect(
      app.$('[role="menuitem"][aria-label="Database"]'),
    ).toBeFocused();
    // The driver's Enter does not press the focused menu entry.
    nativeKey("enter");
    const beside = {
      Board: board,
      Notation: upper,
      Database: { ...reference, width: 325 },
      Engine: { ...reference, x: 949, width: 325 },
    };
    await expectTiles(beside, app);
    await tile("Engine", app).moveTo();
    await tile("Engine", app).$("aria/Maximize Engine").click();
    await expect(app.$(grip)).not.toExist();
    await app.keys("Escape");
    await expectTiles(beside, app);

    // The lower right of the database is nearest to the edge where the engine stands already.
    const landing = '[data-moving="Engine"] [aria-hidden] > div:has(> span)';
    const under = { ...reference, y: 639, height: 155 };
    const held = await rectangleOf(grip, app);
    try {
      nativePointer(
        ...to(held.x + 10, held.y + 10),
        "press",
        "1",
        ...to(1100, 700),
      );
      await expect(app.$(landing)).toBeDisplayed();
      expect(await rectangleOf(landing, app)).toEqual(beside.Engine);
      nativePointer(...to(880, 660));
      await app.waitUntil(async () =>
        isDeepStrictEqual(await rectangleOf(landing, app), under),
      );
      await expectTiles(beside, app);
    } finally {
      nativePointer("release", "1");
    }
    await expectTiles(
      {
        Board: board,
        Notation: upper,
        Database: { ...reference, height: 155 },
        Engine: under,
      },
      app,
    );

    // Through its own tile down to the edge of the page.
    const lower = await rectangleOf(grip, app);
    const spanning = { x: 54, y: 643, width: 1220, height: 151 };
    try {
      nativePointer(
        ...to(lower.x + 10, lower.y + 10),
        "press",
        "1",
        ...to(1100, 700),
        ...to(1100, 790),
      );
      await app.waitUntil(async () =>
        isDeepStrictEqual(await rectangleOf(landing, app), spanning),
      );
    } finally {
      nativePointer("release", "1");
    }
    await expectTiles(
      {
        Board: { ...board, height: 551 },
        Notation: { ...notation, height: 300 },
        Database: { ...reference, y: 392, height: 245 },
        Engine: spanning,
      },
      app,
    );
    await expectWritten(["e4", "[e5]"]);
    await choose("Layout", "Arrange automatically", app);
    await expectTiles(initial, app);
    await tile("Database", app).moveTo();
    await tile("Database", app).$("aria/Close Database").click();
    await expectTiles(
      { Board: boardOverEngine, Engine: engineUnderBoard, Notation: notation },
      app,
    );
    expect(enginePid()).toBe(pid);
    await expectAlive(pid);
    expect(await analysisLines()).toEqual([["+0.30", "2. Nf3 Nc6"]]);
  });

  it("ends the engine process when the tile Engine is closed", async () => {
    const pid = enginePid();

    await tile("Engine", app).moveTo();
    await tile("Engine", app).$("aria/Close Engine").click();

    await expectTiles({ Board: board, Notation: notation }, app);
    await expectExit(pid);
    expect(commandsTo(pid).slice(-2)).toEqual(["quit", ""]);
    await expectChecked("Engine", false);
  });

  it("keeps the toolbar and engine tile in sync without starting analysis from the arrow", async () => {
    const start = () => app.$('main [aria-label="Start engine analysis"]');
    const stop = () => app.$('main [aria-label="Stop engine analysis"]');
    const arrow = app.$(
      'main:not([hidden]) button[aria-label="Engine options"]',
    );
    await arrow.click();
    await expect(
      app
        .$('[role="menu"][aria-label="Engine options"]')
        .$("aria/Engine settings…"),
    ).toBeEnabled();
    await app
      .$('[role="menu"][aria-label="Engine options"]')
      .$("aria/Engine settings…")
      .click();
    const settings = app.$("dialog[open]");
    await expect(settings).toBeDisplayed();
    await app.keys("ArrowLeft");
    await settings.$("aria/Close settings").click();
    expect(await written()).toEqual(["e4", "[e5]"]);
    await expect(tile("Engine", app)).not.toExist();
    await start().click();
    const analysis = tile("Engine", app);
    await expect(analysis.$("h2")).toHaveText("Engine A");
    await expect(stop()).toHaveAttribute("aria-pressed", "true");
    await expect(tile("Database", app)).not.toExist();
    const pid = enginePid();
    await stop().click();
    await expectExit(pid);
    await expect(analysis).not.toExist();
    await start().click();
    await expect(stop()).toBeEnabled();
    await analysis.$("aria/Stop engine").click();
    await expect(analysis.$("aria/Start engine")).toBeDisplayed();
    await analysis.$("aria/Start engine").click();
    await expect(stop()).toBeEnabled();
    await expect(analysis.$("h2")).toHaveText("Engine A");
    const restarted = enginePid();
    await analysis.$("aria/Stop engine").click();
    await expect(start()).toHaveAttribute("aria-pressed", "false");
    await expectExit(restarted);
    await tile("Board", app).$("aria/Maximize Board").click();
    await expect(analysis).not.toBeDisplayed();
    await start().click();
    await expect(analysis.$("aria/Stop engine")).toBeDisplayed();
    await analysis.$("aria/Close Engine").click();
    await expectTiles({ Board: board, Notation: notation }, app);
  });

  it("puts the comments directly under the notation with 22 percent of the height of both, and a comment shows in the notation", async () => {
    await choose("View", "Comments", app);

    await expectTiles(
      {
        Board: board,
        Notation: notationOverComments,
        Comments: commentsUnderNotation,
      },
      app,
    );

    await tile("Comments", app).$("aria/Comment").setValue("good move");
    await tile("Comments", app).$("aria/Good move").click();

    await expectWritten(["e4", "[e5!]"]);
    // The comment follows the move in the same step of the notation.
    await expect(moves().$("li:nth-child(2) > span + span")).toHaveText(
      "good move",
    );
  });

  it("puts two databases side by side under the block of notation and comments", async () => {
    await choose("View", "Add database", app);
    await choose("View", "Add database", app);

    await expectTiles({ Board: board, ...withDatabases }, app);
    for (const name of ["Database", "Database 2"]) {
      await expect(tile(name, app).$("p")).toBeDisplayed();
      await expect(tile(name, app).$("p")).toHaveText(
        "Add a database or import a PGN in Files.",
      );
    }
  });

  it("puts the endgame tablebase under the engine, with the content of its pane", async () => {
    await choose("View", "Engine", app);
    await choose("View", "Endgame tablebase", app);

    await expectTiles(
      {
        Board: { x: 54, y: 86, width: 558, height: 445 },
        Engine: { x: 54, y: 537, width: 558, height: 126 },
        "Endgame tablebase": { x: 54, y: 669, width: 558, height: 125 },
        ...withDatabases,
      },
      app,
    );
    const tablebase = tile("Endgame tablebase", app);
    await expect(tablebase.$("button=Ask Lichess")).toBeEnabled();
    await expect(tablebase.$("span")).toHaveText(
      "Sends each position with up to 7 pieces to the Lichess endgame tablebase until you stop it.",
    );
    await app.saveScreenshot(`${screenshots}/tile-faces-seven.png`);
  });

  it("cuts nothing off in a tile at its minimum size", async () => {
    for (const name of ["Database 2", "Database"]) {
      await tile(name, app).moveTo();
      await tile(name, app).$(`aria/Close ${name}`).click();
    }
    await expectTiles(
      {
        Board: { x: 54, y: 86, width: 558, height: 445 },
        Engine: { x: 54, y: 537, width: 558, height: 126 },
        "Endgame tablebase": { x: 54, y: 669, width: 558, height: 125 },
        Notation: notationOverComments,
        Comments: commentsUnderNotation,
      },
      app,
    );
    const leftEdge = 60;
    const rightEdge = 1270;
    const top = 90;
    const bottom = 790;

    await dragGapAt("Board", "right", leftEdge);
    await dragGapAt("Board", "bottom", bottom);
    // The gap under the board stops where the engine under it reaches its minimum height.
    await expectTile("Engine", { x: 54, y: 539, width: 270, height: 124 });
    // The line of analysis is what must fit, so the check waits for it.
    await app.waitUntil(async () => (await analysisLines()).length > 0, {
      timeoutMsg: "The smallest engine tile shows no line of analysis",
    });
    expect(await analysisLines()).toEqual([["+0.30", "2. Nf3 Nc6"]]);
    await expectWhole("Engine", "engine");

    await dragGapAt("Engine", "bottom", bottom);
    await expectTile("Endgame tablebase", {
      x: 54,
      y: 684,
      width: 270,
      height: 110,
    });
    await expectWhole("Endgame tablebase", "tablebase-low");

    // A tablebase is narrower than a board and an engine, so it reaches its minimum width
    // only beside an engine, which is higher than the minimum height of a tablebase.
    await tile("Engine", app).moveTo();
    await tile("Engine", app).$("aria/Close Engine").click();
    await dragGapAt("Board", "right", 630);
    await choose("View", "Engine", app);
    await dragGapAt("Board", "right", leftEdge);
    await dragGapAt("Board", "bottom", bottom);
    await expectTile("Endgame tablebase", {
      x: 54,
      y: 670,
      width: 210,
      height: 124,
    });
    await expectWhole("Endgame tablebase", "tablebase-narrow");

    await dragGapAt("Board", "right", rightEdge);
    await dragGapAt("Notation", "bottom", bottom);
    await expectTile("Comments", { x: 1044, y: 674, width: 230, height: 120 });
    await expectWhole("Comments", "comments");

    await dragGapAt("Notation", "bottom", top);
    await expectTiles(arranged, app);
    await expectWhole("Notation", "notation");
  });

  it("scrolls a long notation inside its tile, and the page does not scroll", async () => {
    for (let round = 2; round <= 6; round += 1) {
      await playOnBoard("g1", "f3", "Nf3");
      await playOnBoard("b8", "c6", "Nc6");
      await playOnBoard("f3", "g1", "Ng1");
      await playOnBoard("c6", "b8", "Nb8");
    }

    await expectTiles(arranged, app);
    const scroll = await inWindow<Record<string, number>>(
      app,
      `const tile = document.querySelector('main section[aria-label="Notation"]');
      const scroller = tile.querySelector("ol").parentElement;
      const area = document.querySelector("main:not([hidden]) > div:last-child");
      scroller.scrollTop = scroller.scrollHeight;
      const last = [...tile.querySelectorAll("ol button")].at(-1).getBoundingClientRect();
      return {
        notationScrolls: scroller.scrollHeight - scroller.clientHeight > 0 ? 1 : 0,
        notationScrolledTo: scroller.scrollTop > 0 ? 1 : 0,
        lastMoveBelowTile: Math.max(0, last.bottom - tile.getBoundingClientRect().bottom),
        pageScrollsBy: area.scrollHeight - area.clientHeight + document.documentElement.scrollHeight - innerHeight,
      };`,
    );
    expect(scroll).toEqual({
      notationScrolls: 1,
      notationScrolledTo: 1,
      lastMoveBelowTile: 0,
      pageScrollsBy: 0,
    });
    expect(await cutOff("Notation")).toEqual([]);
    await app.saveScreenshot(`${screenshots}/tile-faces-long-notation.png`);
  });

  it("copies the tiles to a second board and analyses its position only after Start", async () => {
    await app.$("header").$("aria/New board").click();

    // The first tab shows the same tiles, so the empty notation is what tells the new tab.
    await expectWritten([]);
    await expectTiles(arranged, app);
    const start = tile("Engine", app).$("aria/Start engine");
    await expect(start).toBeEnabled();
    expect(await analysisLines()).toEqual([]);
    await start.click();
    await app.waitUntil(async () => (await analysisLines()).length === 2, {
      timeoutMsg: "The engine tile of the second tab shows no analysis",
    });
    expect(await analysisLines()).toEqual([
      ["+0.34", "1. e4 e5"],
      ["+0.12", "1. d4 d5"],
    ]);
  });

  it("shows the board and the set-up panel during Set up position, and the engine goes on afterwards without a new start", async () => {
    const pid = enginePid();

    await chooseBoardTool("Edit", "Set up position…", app);

    await expect(app.$("main aside").$("aria/FEN")).toBeDisplayed();
    await expect(
      app.$(
        "main:not([hidden]) > div > div > cg-board, main[data-game] cg-board",
      ),
    ).toBeDisplayed();
    expect(await tiles(app)).toEqual({});
    await expect(
      app.$('main aside section[aria-label="Engine analysis"]'),
    ).not.toExist();

    await app.$("main aside").$("aria/Cancel").click();

    await expectTiles(arranged, app);
    await app.waitUntil(async () => (await analysisLines()).length === 2, {
      timeoutMsg: "The engine tile shows no analysis after the mode",
    });
    expect(enginePid()).toBe(pid);
    await expectAlive(pid);
    expect(commandsTo(pid).filter((line) => line === "uci")).toHaveLength(1);
    expect(commandsTo(pid)).not.toContain("quit");
  });

  it("returns to the same moves and custom tiles with the engine waiting for Start", async () => {
    await app
      .$('header [role="tablist"] > :nth-last-child(2) [role="tab"]')
      .click();
    await expect(moves().$("[aria-current]")).toHaveText("Nb8");

    await expectTiles(arranged, app);
    await expect(tile("Comments", app).$("aria/Comment")).toBeDisplayed();
    await expect(tile("Engine", app).$("aria/Start engine")).toBeEnabled();
    expect(await analysisLines()).toEqual([]);
    await title("View", app).click();
    expect(await listed(app)).toEqual(viewEntries);
    expect(
      await menu(app)
        .$$('[aria-checked="true"]')
        .map((entry) => entry.getText()),
    ).toEqual(["Board", "Notation", "Engine", "Comments", "Endgame tablebase"]);
    await title("View", app).click();
    await expect(menu(app)).not.toExist();
  });
});
