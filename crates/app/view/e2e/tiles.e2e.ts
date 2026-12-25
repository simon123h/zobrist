import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import {
  chooseBoardTool,
  clickSquare,
  expectBoard,
  expectMove,
  fromMiddleOfBoard,
  play,
  reload,
  startPositionWithWhiteAtBottom,
} from "./board";
import { pick } from "./file-picker";
import { documentTab } from "./library";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import {
  boardAction,
  boardMenus,
  boardMenuTitles,
  choose,
  expectTiles,
  handleOf,
  inWindow,
  listed,
  menu,
  type Rectangle,
  rectangleOf,
  type Tiles,
  tile,
  tiles,
  title,
  viewEntries,
} from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

const additions = () =>
  menu()
    .$$(
      'button[aria-checked="false"]:not([aria-label="Fold variations"]), button[aria-label="Add database"]',
    )
    .map((button) => button.getText());

const entry = (name: string) => browser.$("nav").$(`aria/${name}`);
/** A new tab stands at the right end, so the tabs of this file count from there. */
const tabFromRight = (place: number) =>
  browser.$(`header [role="tablist"] > :nth-last-child(${place}) [role="tab"]`);

/** The part of the page that the tiles stand on. It is larger than its window when the page scrolls. */
const layer = () => rectangleOf("main:not([hidden]) > div:last-child > div");

const minimums: Record<string, { width: number; height: number }> = {
  Board: { width: 230, height: 270 },
  Notation: { width: 230, height: 170 },
  Engine: { width: 270, height: 124 },
  "Evaluation graph": { width: 270, height: 136 },
  Comments: { width: 230, height: 120 },
  Database: { width: 270, height: 150 },
  "Endgame tablebase": { width: 210, height: 110 },
};
/**
 * What breaks the layout: a tile under its minimum size, or a tile that is not 6 pixels from
 * its neighbours and from the edge. Tiles that are each grown by half a gap and cover the
 * layer less half a gap at its edge, without an overlap, have exactly one gap between them.
 */
function faults(shown: Tiles, within: Rectangle) {
  const found: string[] = [];
  const grown = Object.entries(shown).map(([name, { x, y, width, height }]) => {
    const least = minimums[name.replace(/ \d+$/, "")];
    if (!least || width < least.width || height < least.height)
      found.push(`${name} is ${width} by ${height}`);
    return {
      name,
      left: x - 3,
      top: y - 3,
      right: x + width + 3,
      bottom: y + height + 3,
    };
  });
  const edge = {
    left: within.x + 3,
    top: within.y + 3,
    right: within.x + within.width - 3,
    bottom: within.y + within.height - 3,
  };
  let covered = 0;
  grown.forEach((one, place) => {
    covered += (one.right - one.left) * (one.bottom - one.top);
    if (
      one.left < edge.left ||
      one.top < edge.top ||
      one.right > edge.right ||
      one.bottom > edge.bottom
    )
      found.push(`${one.name} is less than 6 pixels from the edge`);
    for (const other of grown.slice(place + 1))
      if (
        one.left < other.right &&
        other.left < one.right &&
        one.top < other.bottom &&
        other.top < one.bottom
      )
        found.push(
          `${one.name} and ${other.name} are less than 6 pixels apart`,
        );
  });
  const whole = (edge.right - edge.left) * (edge.bottom - edge.top);
  if (covered !== whole)
    found.push(`the tiles cover ${covered} of ${whole} square pixels`);
  return found;
}
/** Waits for the glide to end, then expects this many tiles that fill the layer without a fault. */
async function expectFilledBy(count: number) {
  const found = async () => {
    const shown = await tiles();
    const names = Object.keys(shown);
    return [
      ...(names.length === count ? [] : [`the page shows ${names.join(", ")}`]),
      ...faults(shown, await layer()),
    ];
  };
  await browser
    .waitUntil(async () => (await found()).length === 0)
    .catch(() => undefined);
  expect(await found()).toEqual([]);
}

const gapBesideBoard = 'main hr[aria-orientation="vertical"]';
async function expectGrip(opacity: 0 | 1) {
  await browser.waitUntil(
    async () =>
      (await inWindow<string>(
        browser,
        'return getComputedStyle(document.querySelector(arguments[0]), "::after").opacity;',
        gapBesideBoard,
      )) === String(opacity),
    { timeoutMsg: `Expected a resize grip opacity of ${opacity}` },
  );
}

async function dragGap(distance: number) {
  const { x, y, width, height } = await rectangleOf(gapBesideBoard);
  const from = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  await browser
    .action("pointer")
    .move(from)
    .down()
    .move({ x: from.x + distance, y: from.y, duration: 100 })
    .up()
    .perform();
}
/** Puts the real pointer on the middle of an element and clicks there this many times. */
async function point(selector: string, clicks: number) {
  const place = await inWindow<string>(
    browser,
    `const { x, y, width, height } = document.querySelector(arguments[0]).getBoundingClientRect();
    return [screenX + Math.floor(x + width / 2), screenY + Math.floor(y + height / 2)].join(" ");`,
    selector,
  );
  nativePointer("move", ...place.split(" "), "click", "1", String(clicks));
}
const hover = (name: string) => point(`main section[aria-label="${name}"]`, 0);
const square = () => rectangleOf('main section[aria-label="Board"] cg-board');
const closeControl = (name: string) => tile(name).$(`aria/Close ${name}`);
const opacity = async (name: string) =>
  Number((await closeControl(name).getCSSProperty("opacity")).value);
/** How much the dots of the handle show. */
const dots = async (name: string) =>
  Number(
    await inWindow<string>(
      browser,
      `return getComputedStyle(document.querySelector(arguments[0]).parentElement, "::before").opacity;`,
      handleOf(name),
    ),
  );

// The tile area of a window of 1280 by 800 pixels starts at 208, 80 and is 1072 by 720 pixels.
const wholeArea = { x: 208, y: 80, width: 1072, height: 720 };
const boardAndNotation = {
  Board: { x: 214, y: 86, width: 485, height: 708 },
  Notation: { x: 705, y: 86, width: 569, height: 708 },
};

/** A refresh keeps the tab and restores the default layout. */
async function startAgain(expected = boardAndNotation) {
  await reload();
  const restored = browser.$(
    'header [role="tablist"] > :last-child [data-board-tab]',
  );
  await restored.waitForDisplayed();
  await restored.click();
  await expectTiles(expected);
}

describe("keyboard focus in a split", () => {
  it("keeps the editor and layout when a game opens behind the focused board", async () => {
    const path = fileURLToPath(
      new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
    );
    const header = browser.$("header");
    const current = 'section[aria-label="Notation"] ol [aria-current]';
    await browser.setWindowSize(1280, 800);
    await pick("File", path);
    const list = browser.$("main[data-document]");
    const filter = list.$("aria/Search games");
    await nativeClick(browser, list.$("aria/Preview game 1"), "double");
    await choose("Layout", "Save as default layout");
    await choose("View", "Comments");
    await tile("Notation").$("button=e4").click();
    await nativeClick(browser, documentTab(browser, path), "right");
    await browser
      .$('[role="menu"][aria-label="Tab actions"]')
      .$("aria/New split view with current tab")
      .click();
    await filter.setValue("Gamma");
    await browser.keys("ArrowLeft");
    await expect(documentTab(browser, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(browser.$(current)).toHaveText("e4");
    const document = documentTab(browser, path);
    await browser.execute("arguments[0].focus()", await document.getElement());
    nativeKey("context-menu");
    const actions = browser.$('[role="menu"][aria-label="Tab actions"]');
    await expect(actions).toBeFocused();
    await browser.keys("ArrowDown");
    await expect(actions.$("aria/Separate views")).toBeFocused();
    nativeKey("enter");
    await expect(browser.$('[aria-label="Pane divider"]')).not.toExist();
    await expect(browser.$("main[data-game]")).not.toExist();
    await expect(document).toHaveAttribute("aria-selected", "true");
    await expect(filter).toHaveValue("Gamma");
    await nativeClick(browser, tabFromRight(1), "right");
    await actions.$("aria/New split view with current tab").click();
    await expect(browser.$('[aria-label="Pane divider"]')).toBeDisplayed();
    await expect(browser.$(current)).toHaveText("e4");

    const comment = tile("Comments").$("aria/Comment");
    await comment.click();
    await nativeClick(browser, list.$("aria/Preview game 2"), "middle");
    await expect(header.$$("[data-board-tab]")).toBeElementsArrayOfSize(2);
    await expect(tabFromRight(2)).toHaveAttribute("aria-selected", "true");
    await expect(comment).toBeFocused();
    // A cancelled pointerdown suppresses mousedown, but the Ctrl-click still arrives.
    await browser.execute(
      `const row = arguments[0];
       const options = { bubbles: true, cancelable: true, ctrlKey: true };
       if (row.dispatchEvent(new PointerEvent("pointerdown", options))) {
         row.dispatchEvent(new MouseEvent("mousedown", options));
       }
       row.dispatchEvent(new PointerEvent("pointerup", options));
       row.dispatchEvent(new MouseEvent("click", options));`,
      await list.$("aria/Preview game 2").getElement(),
    );
    await expect(comment).toBeFocused();
    await expect(tabFromRight(2)).toHaveAttribute("aria-selected", "true");
    await browser.keys("ArrowRight");
    await expect(browser.$(current)).toHaveText("e4");
    await choose("Layout", "Forget default layout");
    await choose("Layout", "Single view");
    await nativeClick(browser, tabFromRight(1), "right");
    await actions.$("aria/New split view with current tab").click();

    const left = browser.$('main[aria-label="Left pane"]');
    const right = browser.$('main[aria-label="Right pane"]');
    await expect(
      left.$('section[aria-label="Comments"] textarea'),
    ).toBeDisplayed();
    await right.$("button=f3").click();
    await expect(right.$('section[aria-label="Comments"]')).not.toExist();
    await browser.execute(
      "arguments[0].focus();",
      await left.$("aria/Turn the board").getElement(),
    );
    await browser.keys("ArrowRight");
    await expect(left.$(current)).toHaveText("e5");
    await expect(right.$(current)).toHaveText("f3");
    await browser.keys("F2");
    await expect(left.$('dialog input[name="White"]')).toHaveValue("Alpha");
    await left.$("dialog").$("button=Close").click();
    await browser.keys(["Control", "w"]);
    await expect(header.$$("[data-board-tab]")).toBeElementsArrayOfSize(1);
    await expect(browser.$(current)).toHaveText("f3");
    await browser.keys("ArrowRight");
    await expect(browser.$(current)).toHaveText("e5");
    await browser.keys(["Control", "w"]);
    await expect(documentTab(browser, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(filter).toHaveValue("Gamma");
    await header.$("aria/Close clean.pgn").click();
  });
});

describe("the Compare layout", () => {
  it("resizes below the board and notation by keyboard, and keeps each tab's proportions", async () => {
    await browser.setWindowSize(1280, 800);
    await browser.$("header").$("aria/New board").click();
    await browser.$('main:not([hidden]) button[aria-label="Compare"]').click();
    const original = {
      Board: { x: 54, y: 86, width: 400, height: 442 },
      Notation: { x: 460, y: 86, width: 814, height: 442 },
      Database: { x: 54, y: 534, width: 1220, height: 260 },
    };
    await expectTiles(original);
    const gap = browser.$('main hr[aria-label="Resize tile heights"]');
    await gap.click();
    await browser.keys("ArrowDown");
    const resized = {
      Board: { ...original.Board, height: 452 },
      Notation: { ...original.Notation, height: 452 },
      Database: { ...original.Database, y: 544, height: 250 },
    };
    await expectTiles(resized);
    await expect(gap).toHaveAttribute("aria-valuenow", "452");
    // The new board starts with the same tiles, so only its tab tells when it is there.
    const boards = browser.$$("header [data-board-tab]");
    const before = await boards.length;
    await browser.$("header").$("aria/New board").click();
    await expect(boards).toBeElementsArrayOfSize(before + 1);
    await expectTiles(resized);
    await choose("Layout", "Compare below board");
    await expectTiles(original);
    await tabFromRight(2).click();
    await expectTiles(resized);
    await browser
      .$('main:not([hidden]) button[aria-label="Close comparison"]')
      .click();
    await expect(tile("Database")).not.toExist();
    await expectFilledBy(2);
    await tabFromRight(1).click();
    await expectTiles(original);
    await reload();
  });
});

describe("a board tab as tiles", () => {
  before(async () => {
    await browser.setWindowSize(1280, 800);
    mkdirSync(screenshots, { recursive: true });
    await browser.$("header").$("aria/New board").click();
  });

  it("starts with the board at the left using 46 percent of the width and notation at the right", async () => {
    await expectTiles(boardAndNotation);
    await expect(tile("Board").$("cg-board")).toExist();
    await expect(boardAction("Save")).toBeDisplayed();
    await expect(
      browser.$('main [aria-label="Engine analysis"]'),
    ).not.toExist();
    await expect(browser.$("main aside")).not.toExist();
    expect(await square()).toEqual({
      x: 244.5,
      y: 228,
      width: 424,
      height: 424,
    });
  });

  it("reveals the resize grip on hover and keyboard focus without moving either tile", async () => {
    await hover("Board");
    await expectGrip(0);
    expect(
      await inWindow<boolean[]>(
        browser,
        `const gap = document.querySelector(arguments[0]);
      const { left, right, y, height } = gap.getBoundingClientRect();
      return [left - 3, left - 2, right + 1, right + 2].map(
        (x) => document.elementFromPoint(x, y + height / 2) === gap,
      );`,
        gapBesideBoard,
      ),
    ).toEqual([false, true, true, false]);
    await point(gapBesideBoard, 0);
    await expectGrip(1);
    await hover("Notation");
    await expectGrip(0);

    await browser.execute(
      "arguments[0].focus();",
      await closeControl("Notation").getElement(),
    );
    nativeKey("tab");
    await expect(browser.$(gapBesideBoard)).toBeFocused();
    await expectGrip(1);
    nativeKey("shift-tab");
    await expect(closeControl("Notation")).toBeFocused();
    await expectGrip(0);
    await expectTiles(boardAndNotation);
  });

  it("lists board and notation with check marks and the kinds to add in View", async () => {
    await title("View").click();

    expect(await listed()).toEqual(viewEntries);
    for (const name of ["Board", "Notation"]) {
      const checked = menu().$(`aria/${name}`);
      await expect(checked).toHaveAttribute("aria-checked", "true");
      await expect(checked.$("svg")).toBeDisplayed();
    }
  });

  it("puts an engine under the board with 18 percent of the height", async () => {
    await menu().$("aria/Engine").click();

    await expect(menu()).not.toExist();
    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 576 },
      Engine: { x: 214, y: 668, width: 485, height: 126 },
      Notation: boardAndNotation.Notation,
    });
  });

  it("puts one database under the notation and two side by side under it", async () => {
    await choose("View", "Add database");

    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 576 },
      Engine: { x: 214, y: 668, width: 485, height: 126 },
      Notation: { x: 705, y: 86, width: 569, height: 386 },
      Database: { x: 705, y: 478, width: 569, height: 316 },
    });

    await choose("View", "Add database");

    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 576 },
      Engine: { x: 214, y: 668, width: 485, height: 126 },
      Notation: { x: 705, y: 86, width: 569, height: 351 },
      Database: { x: 705, y: 443, width: 282, height: 351 },
      "Database 2": { x: 993, y: 443, width: 281, height: 351 },
    });
  });

  it("lays out ten tiles without an overlap, with gaps of 6 pixels and no tile under its minimum size", async () => {
    await choose("View", "Endgame tablebase");
    for (let database = 3; database <= 6; database += 1)
      await choose("View", "Add database");

    await expectFilledBy(10);
    await title("View").click();
    expect(await additions()).toEqual([
      "Evaluation graph",
      "Comments",
      "Add database",
    ]);
    await expect(menu().$$("button:disabled")).toBeElementsArrayOfSize(4);
    await expect(menu().$("aria/Comments")).toBeDisabled();
    await expect(menu().$("aria/Add database")).toBeDisabled();
    await title("View").click();
    await title("Layout").click();
    await expect(menu().$("aria/Compare below board")).toBeDisabled();
    await expect(menu().$("aria/Arrange automatically")).toBeEnabled();
    await title("Layout").click();
    expect(Object.keys(await tiles()).sort()).toEqual([
      "Board",
      "Database",
      "Database 2",
      "Database 3",
      "Database 4",
      "Database 5",
      "Database 6",
      "Endgame tablebase",
      "Engine",
      "Notation",
    ]);
    expect(await layer()).toEqual(wholeArea);
    await browser.saveScreenshot(`${screenshots}/tiles-ten.png`);

    // A full page takes no new tile. A tile that is open can still be closed from the menu.
    await title("View").click();
    for (const name of ["Comments", "Add database"])
      await expect(menu().$(`aria/${name}`)).toBeDisabled();
    for (const name of ["Board", "Notation", "Engine", "Endgame tablebase"])
      await expect(menu().$(`aria/${name}`)).toBeEnabled();
    await title("View").click();
    await expect(menu()).not.toExist();
  });

  it("shows the handle of the tile under the pointer, opens its buttons there and closes that tile", async () => {
    await hover("Board");
    await browser.waitUntil(async () => (await dots("Board")) === 1, {
      timeoutMsg: "The handle of the board does not show",
    });
    expect(await opacity("Board")).toBe(0);
    expect(await dots("Endgame tablebase")).toBe(0);

    await point(handleOf("Endgame tablebase"), 0);
    await browser.waitUntil(
      async () => (await opacity("Endgame tablebase")) === 1,
      {
        timeoutMsg: "The close control of the tablebase does not show",
      },
    );
    await browser.waitUntil(
      async () => (await dots("Endgame tablebase")) === 0,
      { timeoutMsg: "The dots show through the open buttons" },
    );
    await closeControl("Endgame tablebase").click();

    await expect(tile("Endgame tablebase")).not.toExist();
    await expectFilledBy(9);
    expect(await layer()).toEqual(wholeArea);
  });

  it("opens the buttons on the first tap of a finger and does nothing else", async () => {
    // The driver has no finger. The pointer 1 exists, so the handle can capture it.
    const tap = (selector: string) =>
      browser.execute(
        `const target = document.querySelector(arguments[0]);
        const finger = { bubbles: true, isPrimary: true, pointerId: 1, pointerType: "touch" };
        target.dispatchEvent(new PointerEvent("pointerdown", finger));
        target.dispatchEvent(new PointerEvent("pointerup", finger));
        target.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));`,
        selector,
      );
    await hover("Board");
    const engine = handleOf("Engine");
    await tap(engine);
    await browser.waitUntil(async () => (await opacity("Engine")) === 1, {
      timeoutMsg: "The buttons of the engine do not show",
    });
    await expect(browser.$('[role="menu"]')).not.toExist();

    await tap('main section[aria-label="Notation"]');
    await browser.waitUntil(async () => (await opacity("Engine")) === 0, {
      timeoutMsg: "The buttons of the engine stay",
    });

    await tap(engine);
    await tap(engine);
    await expect(browser.$('[role="menu"][aria-label="Tile"]')).toBeDisplayed();
    nativeKey("escape");
    await expect(browser.$('[role="menu"]')).not.toExist();
    await tap('main section[aria-label="Notation"]');
    await expectFilledBy(9);
  });

  it("keeps every tile at its minimum size in a small window and scrolls", async () => {
    await choose("View", "Endgame tablebase");
    await expectFilledBy(10);

    await browser.setWindowSize(900, 600);

    await browser.waitUntil(async () => (await layer()).width === 1070, {
      timeoutMsg: "The tiles do not take the width that they need",
    });
    await expectFilledBy(10);
    expect(await layer()).toEqual({ x: 208, y: 80, width: 1070, height: 528 });
    expect(
      await browser.execute(`
        const { clientWidth, clientHeight, scrollWidth, scrollHeight } =
          document.querySelector("main:not([hidden]) > div:last-child");
        return { clientWidth, clientHeight, scrollWidth, scrollHeight };
      `),
    ).toEqual({
      clientWidth: 692,
      clientHeight: 520,
      scrollWidth: 1070,
      scrollHeight: 528,
    });

    await browser.setWindowSize(1280, 800);
    await browser.waitUntil(async () => (await layer()).width === 1072, {
      timeoutMsg: "The tiles do not fill the larger window",
    });
    await expectFilledBy(10);
  });

  it("closes the board from View, so the notation fills the page, and opens it at the left again", async () => {
    await startAgain();

    await choose("View", "Board");

    await expectTiles({
      Notation: { x: 214, y: 86, width: 1060, height: 708 },
    });
    await expect(title("Add tile")).not.toExist();
    await title("View").click();
    await expect(menu().$("aria/Board")).toHaveAttribute(
      "aria-checked",
      "false",
    );

    await menu().$("aria/Board").click();

    await expectTiles(boardAndNotation);
  });

  it("resizes at the gap, which makes the layout custom, and evens out on a double click", async () => {
    await dragGap(100);

    await expectTiles({
      Board: { x: 214, y: 86, width: 585, height: 708 },
      Notation: { x: 805, y: 86, width: 469, height: 708 },
    });
    expect(await square()).toEqual({
      x: 242.5,
      y: 176,
      width: 528,
      height: 528,
    });

    await point(gapBesideBoard, 2);

    await expectTiles({
      Board: { x: 214, y: 86, width: 527, height: 708 },
      Notation: { x: 747, y: 86, width: 527, height: 708 },
    });
  });

  it("splits a tile for a new tile in the custom layout and keeps the page while Files is shown", async () => {
    await choose("View", "Engine");

    await expectTiles({
      Board: { x: 214, y: 86, width: 527, height: 519 },
      Engine: { x: 214, y: 611, width: 527, height: 183 },
      Notation: { x: 747, y: 86, width: 527, height: 708 },
    });

    await choose("View", "Endgame tablebase");

    // The tablebase takes the right half of the engine, which keeps its minimum width of 270.
    const custom = {
      Board: { x: 214, y: 86, width: 527, height: 519 },
      Engine: { x: 214, y: 611, width: 270, height: 183 },
      "Endgame tablebase": { x: 490, y: 611, width: 251, height: 183 },
      Notation: { x: 747, y: 86, width: 527, height: 708 },
    };
    await expectTiles(custom);
    await browser.saveScreenshot(`${screenshots}/tiles-custom.png`);

    await entry("Files").click();
    await expect(browser.$("main:not([hidden]) h1")).toHaveText("Files");
    await tabFromRight(1).click();

    await expectTiles(custom);
  });

  it("offers default layout actions and restores automatic sizing after a drag", async () => {
    await title("Layout").click();
    expect(await listed()).toEqual([
      "Split view",
      "---",
      "Compare below board",
      "Arrange automatically",
      "---",
      "Save as default layout",
      "Forget default layout",
    ]);
    await expect(menu().$("aria/Forget default layout")).toBeDisabled();
    for (const entry of [
      "Compare below board",
      "Arrange automatically",
      "Save as default layout",
    ]) {
      const action = menu().$(`aria/${entry}`);
      expect(await action.getComputedRole()).toBe("menuitem");
      await expect(action).not.toHaveAttribute("aria-checked");
      await expect(action).toBeEnabled();
    }
    await menu().$("aria/Arrange automatically").click();
    await expect(menu()).not.toExist();

    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 445 },
      Engine: { x: 214, y: 537, width: 485, height: 126 },
      "Endgame tablebase": { x: 214, y: 669, width: 485, height: 125 },
      Notation: { x: 705, y: 86, width: 569, height: 708 },
    });
    await choose("View", "Endgame tablebase");
    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 576 },
      Engine: { x: 214, y: 668, width: 485, height: 126 },
      Notation: boardAndNotation.Notation,
    });
  });

  it("stops a drag at the gap where the board reaches its minimum width", async () => {
    await startAgain();

    await dragGap(-600);

    await expectTiles({
      Board: { x: 214, y: 86, width: 230, height: 708 },
      Notation: { x: 450, y: 86, width: 824, height: 708 },
    });
  });

  it("can rebuild an empty workspace from View", async () => {
    await choose("View", "Board");
    await choose("View", "Notation");
    await expectTiles({});
    await title("View").click();
    expect(await additions()).toEqual([
      "Board",
      "Notation",
      "Engine",
      "Evaluation graph",
      "Comments",
      "Endgame tablebase",
      "Add database",
    ]);
    await menu().$("aria/Board").click();
    await expectFilledBy(1);
    await expect(tile("Board").$("cg-board")).toBeDisplayed();
    await choose("View", "Notation");
    await choose("Layout", "Arrange automatically");
    await expectTiles(boardAndNotation);
  });

  it("uses a saved divider for new boards and after a refresh until forgotten", async () => {
    const resized = {
      Board: { x: 214, y: 86, width: 585, height: 708 },
      Notation: { x: 805, y: 86, width: 469, height: 708 },
    };
    await dragGap(100);
    await expectTiles(resized);
    await choose("Layout", "Save as default layout");
    await choose("Layout", "Arrange automatically");
    await expectTiles(boardAndNotation);
    await browser.$("header").$("aria/New board").click();
    await expectTiles(resized);
    await tabFromRight(2).click();
    await expectTiles(boardAndNotation);
    await startAgain(resized);
    await choose("Layout", "Forget default layout");
    await expectTiles(resized);
    await startAgain();
  });
});

const board = () => browser.$("main[data-game] cg-board");
// The board works out the square under the pointer once per frame, so the pointer rests
// before the button goes up.
const oneFrame = 100;
/** Drags with the left button from the middle of one square to the middle of another. */
async function dragPiece(from: string, to: string) {
  await browser
    .action("pointer")
    .move({ origin: board(), ...(await fromMiddleOfBoard(from)) })
    .down()
    .move({
      origin: board(),
      ...(await fromMiddleOfBoard(to)),
      duration: oneFrame,
    })
    .pause(oneFrame)
    .up()
    .perform();
}
/**
 * The squares that carry a mark of the board, with White at the bottom. A mark counts only
 * while it is drawn, because the board component keeps the element of a mark that is gone.
 */
const marked = (mark: "last-move" | "selected" | "move-dest") =>
  inWindow<string[]>(
    browser,
    `const board = document.querySelector("main[data-game] cg-board").getBoundingClientRect();
    return [...document.querySelectorAll("main[data-game] cg-board square." + arguments[0])]
      .map((mark) => mark.getBoundingClientRect())
      .filter(({ width }) => width > 0)
      .map(({ x, y }) => {
        const file = Math.round((x - board.x) / (board.width / 8));
        const rank = 8 - Math.round((y - board.y) / (board.height / 8));
        return "abcdefgh".charAt(file) + rank;
      })
      .sort();`,
    mark,
  );
/**
 * Clicks a piece of the side to move. The side changes only with the answer of Rust, so the
 * click is tried until the board shows where the piece may go.
 */
async function select(square: string, targets: string[]) {
  const chosen = async () =>
    isDeepStrictEqual(await marked("move-dest"), targets);
  await browser.waitUntil(
    async () => {
      if (await chosen()) return true;
      await clickSquare(square);
      // A second click gives the square back, so the marks of this one get time to show.
      return browser
        .waitUntil(chosen, { timeout: 1000, interval: 20 })
        .catch(() => false);
    },
    {
      timeoutMsg: `The board does not show ${targets.join()} for ${square}`,
    },
  );
}
async function expectRectangle(selector: string, expected: Rectangle) {
  await browser
    .waitUntil(async () =>
      isDeepStrictEqual(await rectangleOf(selector), expected),
    )
    .catch(() => undefined);
  expect(await rectangleOf(selector)).toEqual(expected);
}
type BoardNote = { y: number; width: number; height: number };
/**
 * Notes where the board stands now and then in every frame, until the test takes the notes.
 * The first note is taken at once, so it is the place before the click. A glide can have run
 * for a moment when its first frame comes, so in that frame the glides of the tiles go back
 * to their start for one more note. That note tells a jump at the start of the glide.
 */
const noteBoardFrames = () =>
  browser.execute(`
    window.boardFrames = [];
    window.boardAtGlideStart = undefined;
    const note = () => {
      const board = document.querySelector("main[data-game] cg-board");
      if (!board || !window.boardFrames) return;
      const place = () => {
        const { y, width, height } = board.getBoundingClientRect();
        return { y, width, height };
      };
      const glides = document.getAnimations().filter((each) =>
        ["left", "top", "width", "height"].includes(each.transitionProperty),
      );
      if (glides.length > 0 && !window.boardAtGlideStart) {
        const times = glides.map((each) => each.currentTime);
        for (const each of glides) each.currentTime = 0;
        window.boardAtGlideStart = place();
        glides.forEach((each, index) => {
          each.currentTime = times[index];
        });
      }
      window.boardFrames.push(place());
      requestAnimationFrame(note);
    };
    note();
  `);
const boardFrames = () =>
  inWindow<{ frames: BoardNote[]; glideStart: BoardNote | null }>(
    browser,
    `
    const frames = window.boardFrames;
    window.boardFrames = undefined;
    return { frames, glideStart: window.boardAtGlideStart ?? null };
  `,
  );
const boardTile = 'main section[aria-label="Board"]';
/** How far a control of a tile shows: 0 is hidden and 1 is shown. */
const shows = async (control: ReturnType<typeof tile>) =>
  Number((await control.getCSSProperty("opacity")).value);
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
const afterNf3 = [
  "rnbqkbnr",
  "pppp.ppp",
  "........",
  "....p...",
  "....P...",
  ".....N..",
  "PPPP.PPP",
  "RNBQKB.R",
];
// After 1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. h7 a5 5. hxg8=N.
const afterPromotion = [
  "rnbqkbNr",
  ".ppppp..",
  "........",
  "p.......",
  "........",
  "........",
  "PPPPPPP.",
  "RNBQKBNR",
];
const afterPromotionWithBlackAtBottom = [
  "RNBKQBNR",
  ".PPPPPPP",
  "........",
  "........",
  ".......p",
  "........",
  "..ppppp.",
  "rNbkqbnr",
];
// After a drag of the gap by 200 pixels to the left and an engine under the board.
const withEngine = {
  Board: { x: 54, y: 86, width: 358, height: 519 },
  Engine: { x: 54, y: 611, width: 358, height: 183 },
  Notation: { x: 418, y: 86, width: 856, height: 708 },
};

describe("the board in its tile", () => {
  before(async () => {
    await browser.setWindowSize(1280, 800);
    // A refresh opens the icon bar and restores the default tiles.
    await reload();
    await browser.$("header").$("aria/Collapse the icon bar").click();
    await browser.$("header").$("aria/New board").click();
    await expect(board()).toBeDisplayed();
  });

  it("keeps tiles on the board page and distinguishes open tiles from additions under View", async () => {
    expect(
      await browser
        .$$('nav[aria-label="Pages"] button')
        .map((button) => button.getComputedLabel()),
    ).toEqual([
      "Files",
      "Events",
      "Engines",
      "Opening repertoire",
      "My games",
      "Tactics",
      "Feedback",
      "Assistant",
      "User",
      "Settings",
    ]);

    await title("View").click();
    expect(await listed()).toEqual(viewEntries);
    expect(await additions()).toEqual([
      "Engine",
      "Evaluation graph",
      "Comments",
      "Endgame tablebase",
      "Add database",
    ]);
    await menu().$("aria/Comments").click();
    await expect(tile("Comments").$("aria/Comment")).toBeDisplayed();
    await title("View").click();
    expect(await additions()).toEqual([
      "Engine",
      "Evaluation graph",
      "Endgame tablebase",
      "Add database",
    ]);
    await title("View").click();
    await choose("View", "Comments");
    await expect(tile("Comments")).not.toExist();
  });

  it("shows Board and Notation with the start position and no layout readout", async () => {
    await expectTiles({
      Board: { x: 54, y: 86, width: 558, height: 708 },
      Notation: { x: 618, y: 86, width: 656, height: 708 },
    });
    expect(await boardMenuTitles()).toEqual(boardMenus);
    await expect(
      browser.$$("main:not([hidden]) > div:first-child output"),
    ).toBeElementsArrayOfSize(1);
    await expect(browser.$("main output")).toHaveText("");
    await expect(
      browser.$('main [aria-label="Analysis layout"]'),
    ).not.toExist();
    await expectBoard(startPositionWithWhiteAtBottom);
    expect(await rectangleOf("main[data-game] cg-board")).toEqual({
      x: 85,
      y: 192,
      width: 496,
      height: 496,
    });
    await expect(tile("Board").$("cg-board")).toExist();
    await expect(boardAction("Save")).toBeDisplayed();
    await expect(browser.$("main aside")).not.toExist();
  });

  it("plays a dragged pawn on the board in the tile, and the arrow keys walk the game", async () => {
    await dragPiece("e2", "e4");

    await expectBoard(afterE4);
    // The pawn stands over e4 before the drop too, and the marks come with the next frame.
    await browser.waitUntil(
      async () => isDeepStrictEqual(await marked("last-move"), ["e2", "e4"]),
      { timeoutMsg: "Expected the marks of the last move on e2 and e4" },
    );
    await expect(tile("Board").$("square.last-move")).toExist();
    // The board draws a move at once. A key walks the game only from the answer of Rust,
    // which also marks the tab.
    await expect(tabFromRight(1)).toHaveAttribute(
      "aria-label",
      "New game, not saved",
    );

    await browser.keys("ArrowLeft");
    await expectBoard(startPositionWithWhiteAtBottom);

    await browser.keys("ArrowRight");
    await expectBoard(afterE4);
  });

  it("gives the board the size of its tile during a drag at the gap, and two clicks play a move afterwards", async () => {
    const { x, y, width, height } = await rectangleOf(gapBesideBoard);
    const from = {
      x: Math.round(x + width / 2),
      y: Math.round(y + height / 2),
    };
    const pointer = () => browser.action("pointer", { id: "gap" });
    await pointer()
      .move(from)
      .down()
      .move({ x: from.x - 100, y: from.y, duration: 100 })
      .perform(true);

    // The button is still down.
    await expectTiles({
      Board: { x: 54, y: 86, width: 458, height: 708 },
      Notation: { x: 518, y: 86, width: 756, height: 708 },
    });
    await expectRectangle("main[data-game] cg-board", {
      x: 83,
      y: 240,
      width: 400,
      height: 400,
    });

    await pointer()
      .move({ x: from.x - 200, y: from.y, duration: 100 })
      .up()
      .perform();

    await expectTiles({
      Board: { x: 54, y: 86, width: 358, height: 708 },
      Notation: { x: 418, y: 86, width: 856, height: 708 },
    });
    // The tile leaves 302 by 652 pixels inside its margins of 28. The board takes 296 of
    // them, which is 8 times 37, and stands in the middle of the tile at 233, 440.
    await expectRectangle("main[data-game] cg-board", {
      x: 85,
      y: 292,
      width: 296,
      height: 296,
    });

    await select("e7", ["e5", "e6"]);
    await clickSquare("e5");

    await expectBoard(afterE5);
  });

  it("keeps the board square while a new tile glides in, and a dragged piece lands on its square afterwards", async () => {
    await noteBoardFrames();

    await choose("View", "Engine");

    await expectTiles(withEngine);
    const { frames, glideStart } = await boardFrames();
    expect(
      frames.filter(({ width, height }) => width !== 296 || height !== 296),
    ).toEqual([]);
    // The board keeps its size and goes up with the middle of its tile, frame by frame.
    expect(frames.at(0)?.y).toBe(292);
    expect(glideStart).toEqual({ y: 292, width: 296, height: 296 });
    expect(frames.at(-1)?.y).toBe(197.5);
    expect(frames.some((frame) => frame.y < 292 && frame.y > 197.5)).toBe(true);

    await select("g1", ["e2", "f3", "h3"]);
    await dragPiece("g1", "f3");

    await expectBoard(afterNf3);
  });

  it("keeps Turn the board beside move navigation, and it turns the board as View does", async () => {
    const turn = tile("Board").$("aria/Turn the board");
    const newBoard = 'header button[aria-label="New board"]';
    await point(newBoard, 0);
    await browser.execute(
      "arguments[0].focus()",
      await browser.$(newBoard).getElement(),
    );
    const idle = await square();
    await hover("Board");
    expect(await square()).toEqual(idle);
    await point(newBoard, 0);
    await browser.execute("arguments[0].focus()", await turn.getElement());
    await expect(turn).toBeFocused();
    expect(await square()).toEqual(idle);
    await hover("Notation");
    await expect(turn).toBeDisplayed();
    await expect(
      tile("Board").$('nav[aria-label="Move navigation"] > button:first-child'),
    ).toHaveAttribute("aria-label", "Turn the board");

    await point(handleOf("Board"), 0);

    await browser.waitUntil(
      async () => (await shows(closeControl("Board"))) === 1,
      {
        timeoutMsg: "The close control of the board tile does not show",
      },
    );
    const bottom = await rectangleOf(`${boardTile} cg-board`);
    const flip = await rectangleOf(
      `${boardTile} button[aria-label="Turn the board"]`,
    );
    expect(flip.y).toBeGreaterThanOrEqual(bottom.y + bottom.height);
    expect(flip.x + flip.width).toBeLessThanOrEqual(bottom.x + bottom.width);
    expect(
      await rectangleOf(`${boardTile} button[aria-label="Close Board"]`),
    ).toEqual({ x: 280, y: 86, width: 26, height: 26 });
    await browser.saveScreenshot(`${screenshots}/tiles-board.png`);

    await turn.click();

    await expectBoard([
      "R.BKQBNR",
      "PPP.PPPP",
      "..N.....",
      "...P....",
      "...p....",
      "........",
      "ppp.pppp",
      "rnbkqbnr",
    ]);

    await choose("View", "Turn the board");

    await expectBoard(afterNf3);
  });

  it("shows a second board tab as the same tiles with its own game", async () => {
    await browser.$("header").$("aria/New board").click();

    await expectBoard(startPositionWithWhiteAtBottom);
    await expect(tabFromRight(1)).toHaveAttribute("aria-selected", "true");
    await expectTiles(withEngine);

    await tabFromRight(2).click();

    await expectBoard(afterNf3);
    await expectTiles(withEngine);
  });

  it("asks for the piece of a promotion over the board in the tile", async () => {
    await tabFromRight(1).click();
    await expectBoard(startPositionWithWhiteAtBottom);
    await expectTiles(withEngine);
    for (const [from, to, move] of [
      ["h2", "h4", "h4"],
      ["g7", "g5", "g5"],
      ["h4", "g5", "hxg5"],
      ["h7", "h6", "h6"],
      ["g5", "h6", "gxh6"],
      ["a7", "a6", "a6"],
      ["h6", "h7", "h7"],
      ["a6", "a5", "a5"],
    ] as const)
      await play(browser, from, to, move);
    await expectTiles(withEngine);

    await dragPiece("h7", "g8");

    const chooser = tile("Board").$("fieldset");
    await expect(chooser).toBeDisplayed();
    // The choice starts on g8, the seventh of the files of 37 pixels.
    expect(await rectangleOf(`${boardTile} fieldset`)).toEqual({
      x: 85 + 6 * 37,
      y: 197.5,
      width: 37,
      height: 4 * 37,
    });

    await chooser.$("aria/Knight").click();

    await expect(chooser).not.toExist();
    await expectBoard(afterPromotion);
  });

  for (const [tool, field] of [
    ["Set up position…", "FEN"],
    ["Paste PGN…", "PGN text"],
  ] as const)
    it(`shows the board and panel during ${tool}, and the tiles are back afterwards`, async () => {
      await chooseBoardTool("Edit", tool);

      await expect(browser.$("main aside").$(`aria/${field}`)).toBeDisplayed();
      expect(await tiles()).toEqual({});
      expect(await boardMenuTitles()).toEqual(["Game", "Edit", "View"]);
      await title("View").click();
      expect(await listed()).toEqual(viewEntries);
      await expect(menu().$$("button:enabled")).toBeElementsArrayOfSize(1);
      await expect(menu().$("aria/Turn the board")).toBeEnabled();
      for (const name of ["Board", "Notation", "Engine"]) {
        const entry = menu().$(`aria/${name}`);
        await expect(entry).toHaveAttribute("aria-checked", "true");
        await expect(entry).toBeDisabled();
      }
      await title("View").click();

      await browser.$("main aside").$("aria/Cancel").click();

      await expectTiles(withEngine);
      await expectBoard(afterPromotion);
    });

  it("keeps all tile sizes while choosing a PGN destination", async () => {
    await chooseBoardTool("Game", "Save");

    await expect(browser.$("dialog:modal form").$("aria/Save")).toBeDisabled();
    expect(await tiles()).toEqual(withEngine);
    await browser.$("dialog:modal form").$("button=Cancel").click();
    await expect(browser.$("dialog:modal")).not.toExist();
    await select("a5", ["a4"]);
    await clickSquare("a4");
    // The tests after this one step back from this move.
    await expectMove(browser, "a4");

    await expect(browser.$('main [role="alert"]')).not.toExist();
    await expectTiles(withEngine);
  });

  it("opens the form with the game data over the tiles", async () => {
    await chooseBoardTool("Game", "Edit game data…");

    await expect(browser.$("dialog:modal form")).toBeDisplayed();
    expect(await tiles()).toEqual(withEngine);

    await browser.$("dialog:modal form").$("button=Close").click();
    await expect(browser.$("dialog:modal")).not.toExist();
  });

  it("keeps the game while the tile Board is closed, and the keys still walk it", async () => {
    await point(handleOf("Board"), 0);
    await browser.waitUntil(
      async () => (await shows(closeControl("Board"))) === 1,
      { timeoutMsg: "The close control of the board does not show" },
    );
    await closeControl("Board").click();

    await expect(board()).not.toExist();
    await expectFilledBy(2);

    await browser.keys("ArrowLeft");
    await choose("View", "Board");

    // The board is a column at the left edge again. The engine keeps its minimum width.
    await expectTiles({
      Board: { x: 54, y: 86, width: 456, height: 708 },
      Engine: { x: 516, y: 86, width: 270, height: 708 },
      Notation: { x: 792, y: 86, width: 482, height: 708 },
    });
    await expect(tile("Board").$("cg-board")).toExist();
    await expectBoard(afterPromotion);
    // The board measures itself while its tile fades in, and it has the size of the tile.
    await expectRectangle("main[data-game] cg-board", {
      x: 82,
      y: 240,
      width: 400,
      height: 400,
    });
  });

  it("keeps the board square at every size while the tiles glide to the automatic layout", async () => {
    await noteBoardFrames();

    await choose("Layout", "Arrange automatically");

    await expectTiles({
      Board: { x: 54, y: 86, width: 558, height: 576 },
      Engine: { x: 54, y: 668, width: 558, height: 126 },
      Notation: { x: 618, y: 86, width: 656, height: 708 },
    });
    const { frames, glideStart } = await boardFrames();
    expect(
      frames.filter(({ width, height }) => width !== height || width % 8 !== 0),
    ).toEqual([]);
    expect(frames.at(0)?.width).toBe(400);
    expect(glideStart).toEqual({ y: 240, width: 400, height: 400 });
    expect(frames.at(-1)?.width).toBe(496);
    expect(frames.some((frame) => frame.width > 400 && frame.width < 496)).toBe(
      true,
    );
  });

  it("keeps the position and side after closing and reopening the board", async () => {
    await tile("Board").$("aria/Turn the board").click();
    await expectBoard(afterPromotionWithBlackAtBottom);
    await choose("View", "Board");
    await expect(tile("Board")).not.toExist();
    await expectFilledBy(2);
    await title("View").click();
    expect(await additions()).toEqual([
      "Board",
      "Evaluation graph",
      "Comments",
      "Endgame tablebase",
      "Add database",
    ]);
    await menu().$("aria/Board").click();
    await expect(menu()).not.toExist();
    await expectTiles({
      Board: { x: 54, y: 86, width: 558, height: 576 },
      Engine: { x: 54, y: 668, width: 558, height: 126 },
      Notation: { x: 618, y: 86, width: 656, height: 708 },
    });
    await expectBoard(afterPromotionWithBlackAtBottom);
    expect(await boardMenuTitles()).toEqual(boardMenus);
    expect(await rectangleOf("main[data-game] cg-board")).toEqual({
      x: 85,
      y: 126,
      width: 496,
      height: 496,
    });
    await title("View").click();
    await expect(menu().$("aria/Board")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await title("View").click();
    await expect(menu()).not.toExist();
  });
});
