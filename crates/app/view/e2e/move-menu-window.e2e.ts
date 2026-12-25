import { browser, expect } from "@wdio/globals";
import {
  chooseBoardTool,
  clickAt,
  expectMove,
  play,
  rightClick,
} from "./board";
import { nativeKey } from "./native-key";
import { boardAction, choose, tile } from "./tiles";

const move = (text: string) =>
  browser.$("main section[aria-label=Notation] ol").$(`button=${text}`);
const menu = () => browser.$('[role="menu"][aria-label="Move tools"]');

const nativeMenuPrevented = () =>
  browser.execute("return window.lastRightClick.defaultPrevented");

describe("the move menu in the desktop window", () => {
  beforeEach(async () => {
    await browser.switchToWindow("main");
    await browser.$("header").$("aria/New board").click();
    await play(browser, "e2", "e4", "e4");
    await play(browser, "e7", "e5", "e5");
  });

  afterEach(() => nativeKey("escape"));

  it("replaces the move menu with the square or tile menu without drawing or opening the native menu", async () => {
    await rightClick(move("e5"));
    await expect(menu()).toBeDisplayed();
    await rightClick(move("e4"));
    await expectMove(browser, "e5");
    await expect(menu()).toBeDisplayed();

    await rightClick(browser.$("main[data-game] cg-board"));
    await expect(menu()).not.toExist();
    const squareMenu = browser.$('[role="menu"][aria-label="Board tools"]');
    await expect(squareMenu).toBeFocused();
    expect(await nativeMenuPrevented()).toBe(true);
    nativeKey("escape");
    await expect(squareMenu).not.toExist();
    await chooseBoardTool("Edit", "Copy PGN");
    await expect(browser.$("main output")).toHaveText("Copied PGN");
    await expect(
      browser.$$("main svg.cg-shapes circle"),
    ).toBeElementsArrayOfSize(0);
    await expectMove(browser, "e5");

    await rightClick(move("e4"));
    await expect(menu()).toBeDisplayed();
    await rightClick(
      browser.$("main section[aria-label=Notation] div:has(> ol)"),
    );
    await expect(menu()).not.toExist();
    expect(await nativeMenuPrevented()).toBe(true);
    await expect(browser.$('[role="menu"][aria-label="Tile"]')).toBeFocused();
    await expectMove(browser, "e5");
  });

  it("focuses the current move after Undo closes the move menu", async () => {
    await rightClick(move("e5"));
    await expect(menu()).toBeDisplayed();
    await browser.keys(["Control", "z"]);
    await expectMove(browser, "e4");
    await expect(menu()).not.toExist();
    expect(
      await browser.execute(`
      const focused = document.activeElement;
      return focused.tagName === "BUTTON" ? focused.textContent : focused.localName;
    `),
    ).toBe("e4");
  });

  it("gives the keys to the board after a move on it, not to the button pressed before", async () => {
    const tabs = await browser.$$("header [data-board-tab]").length;
    const entry = (name: string) =>
      browser.$(`[role^="menuitem"][aria-label="${name}"]`);

    await browser.keys("!");
    await expect(entry("! Good move")).toBeFocused();
    nativeKey("escape");
    await expect(menu()).not.toExist();

    await boardAction("Undo").click();
    await play(browser, "c7", "c5", "c5");
    await browser.keys("?");
    await expect(entry("? Mistake")).toBeFocused();
    nativeKey("escape");
    await expect(menu()).not.toExist();

    await browser.$("header").$("aria/New board").click();
    await play(browser, "d2", "d4", "d4");
    nativeKey("enter");
    await browser.keys(["Control", "a"]);
    await expect(
      browser.$('textarea[aria-label="Comment after 1. d4"]'),
    ).toBeFocused();
    await expect(browser.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
      tabs + 1,
    );
  });

  it("opens the app menu and suppresses the native menu on a real right-click", async () => {
    await rightClick(move("e4"));
    await expect(menu()).toBeDisplayed();
    await expectMove(browser, "e5");
    await expect(menu().$("aria/Close tile")).not.toExist();
    expect(await nativeMenuPrevented()).toBe(true);
  });

  it("keeps the first menu inside the window when the move is near the right edge", async () => {
    await play(browser, "g1", "f3", "Nf3");
    await play(browser, "b8", "c6", "Nc6");
    await play(browser, "f1", "b5", "Bb5");
    await play(browser, "a7", "a6", "a6");
    const gap = browser.$('main hr[aria-label="Resize tile widths"]');
    await gap.click();
    await browser.keys("End");
    await expect(tile("Notation")).toHaveSize({ width: 230, height: 708 });
    await rightClick(move("Nf3"));
    await expect(menu()).toBeDisplayed();
    expect(
      await browser.execute(
        `
      const rect = arguments[0].getBoundingClientRect();
      return {
        wouldOverflowAtPointer: window.lastRightClick.clientX + rect.width > innerWidth,
        inside: rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight,
      };
    `,
        await menu().getElement(),
      ),
    ).toEqual({ wouldOverflowAtPointer: true, inside: true });
    nativeKey("escape");
    await expect(menu()).not.toExist();
    await choose("Layout", "Arrange automatically");
  });

  it("keeps a selected knight when the board menu is dismissed and replaces a move menu on another right click", async () => {
    const board = tile("Board").$("cg-board");
    const side = (await board.getSize("width")) / 8;
    await clickAt(board, {
      x: Math.round(2.5 * side),
      y: Math.round(3.5 * side),
    });
    await rightClick(board);
    const squareMenu = browser.$('[role="menu"][aria-label="Board tools"]');
    await expect(squareMenu.$("button:last-child")).toHaveText(
      "Board appearance…",
    );
    nativeKey("escape");
    await expect(squareMenu).not.toExist();
    await clickAt(board, {
      x: Math.round(1.5 * side),
      y: Math.round(1.5 * side),
    });
    await expectMove(browser, "Nf3");
    await rightClick(tile("Notation").$("button=e4"));
    await expect(menu()).toBeDisplayed();
    await rightClick(board);
    await expect(menu()).not.toExist();
    expect(await squareMenu.$$("button").map((item) => item.getText())).toEqual(
      ["Flip board", "Board appearance…"],
    );
    await expect(
      browser.$$("main svg.cg-shapes circle"),
    ).toBeElementsArrayOfSize(0);
    await expectMove(browser, "Nf3");
  });

  it("closes the board with its button and reopens it at the same move", async () => {
    await tile("Board").moveTo();
    await tile("Board").$("aria/Close Board").click();
    await expect(tile("Board")).not.toExist();
    await expectMove(browser, "e5");

    await choose("View", "Board");
    await expect(tile("Board").$("cg-board")).toBeDisplayed();
    await expectMove(browser, "e5");
    await expect(tile("Board").$("square.last-move")).toExist();
  });

  it("offers only moves on a tile background, and the close button takes Enter", async () => {
    const background = () => tile("Notation").$("div:has(> ol)");
    const tileMenu = browser.$('[role="menu"][aria-label="Tile"]');
    await rightClick(background());
    await expect(tileMenu).toBeDisplayed();
    expect(await nativeMenuPrevented()).toBe(true);
    expect(await tileMenu.$$("button").map((item) => item.getText())).toEqual([
      "Move left of",
      "Move above",
      "Move below",
    ]);
    nativeKey("escape");
    await expect(tileMenu).not.toExist();

    await browser.execute(
      `document.querySelector('main:not([hidden]) button[aria-label="Maximize Board"]').focus();`,
    );
    nativeKey("tab");
    await expect(tile("Board").$("aria/Close Board")).toBeFocused();
    nativeKey("enter");
    await expect(tile("Board")).not.toExist();
    await expect(tile("Notation")).toBeDisplayed();

    // A tile that has the page to itself has no place to move to.
    await rightClick(background());
    expect(await nativeMenuPrevented()).toBe(true);
    await expect(tileMenu).not.toExist();
    await choose("View", "Board");
    await expect(tile("Board").$("cg-board")).toBeDisplayed();
    await expect(tileMenu).not.toExist();
  });
});
