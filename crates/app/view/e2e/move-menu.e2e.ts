import { browser, expect } from "@wdio/globals";
import { chooseBoardTool, expectBoard, expectMove, play } from "./board";
import { nativeKey } from "./native-key";

const move = (text: string) =>
  browser.$("main section[aria-label=Notation] ol").$(`button=${text}`);
const menu = () => browser.$('[role="menu"]');
const entry = (name: string) =>
  browser.$(`[role^="menuitem"][aria-label="${name}"]`);

async function rightClick(text: string) {
  // The driver sends right-button presses and releases without the browser's contextmenu event.
  return browser.execute(
    `
    const rect = arguments[0].getBoundingClientRect();
    const x = Math.floor(rect.x + rect.width / 2);
    const y = Math.floor(rect.y + rect.height / 2);
    const event = new MouseEvent("contextmenu", {
      bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y,
    });
    document.elementFromPoint(x, y).dispatchEvent(event);
    return { point: { x, y }, prevented: event.defaultPrevented };
  `,
    await move(text).getElement(),
  );
}

describe("the menu on a move in the notation", () => {
  before(async () => {
    await browser.switchToWindow("main");
    await browser.$("header").$("aria/New board").click();
    await play(browser, "e2", "e4", "e4");
    await play(browser, "e7", "e5", "e5");
    await play(browser, "g1", "f3", "Nf3");
  });

  it("shows the tools for e5 at the pointer while keeping Nf3 selected", async () => {
    const click = await rightClick("e5");
    await expect(menu()).toBeDisplayed();
    await expectMove(browser, "Nf3");
    await expectBoard([
      "rnbqkbnr",
      "pppp.ppp",
      "........",
      "....p...",
      "....P...",
      ".....N..",
      "PPPP.PPP",
      "RNBQKB.R",
    ]);
    expect(click).toEqual({
      point: await menu().getLocation(),
      prevented: true,
    });
    expect(
      await menu()
        .$$("button, hr")
        .map(async (item) =>
          (await item.getTagName()) === "hr"
            ? "separator"
            : [await item.getComputedLabel(), await item.isEnabled()],
        ),
    ).toEqual([
      ["Promote variation", false],
      ["Delete variation", false],
      ["Delete the rest", true],
      "separator",
      ["Move symbol", true],
      ["Position symbol", true],
      "separator",
      ["Comment before", true],
      ["Comment after", true],
      "separator",
      ["Move times…", true],
    ]);
    await expect(entry("Comment before").$("span")).toHaveText("Shift+C");
    await expect(entry("Comment after").$("span")).toHaveText("C");
  });

  it("keeps the active move and the draft while maximizing the notation", async () => {
    await entry("Comment after").click();
    const editor = browser.$('textarea[aria-label="Comment after 1... e5"]');
    await expect(editor).toBeFocused();
    await editor.setValue("Hold the centre.");
    await browser.$("aria/Maximize Notation").click();
    await expect(browser.$("main[data-game] cg-board")).not.toBeDisplayed();
    await expect(editor).toHaveValue("Hold the centre.");
    await browser.$("aria/Restore Notation").click();
    await expect(browser.$("main[data-game] cg-board")).toBeDisplayed();
    await browser.$("aria/Save comment").click();
    await expect(editor).not.toExist();
    await expectMove(browser, "Nf3");
    await rightClick("e5");
    await entry("Edit comment after").click();
    await expect(editor).toHaveValue("Hold the centre.");
    await editor.setValue("A discarded change");
    await browser.keys("Escape");
    await expect(editor).not.toExist();
    await expectMove(browser, "Nf3");
    await rightClick("e5");
    await entry("Edit comment after").click();
    await expect(editor).toHaveValue("Hold the centre.");
    await editor.clearValue();
    await browser.$("aria/Save comment").click();
    await expect(editor).not.toExist();
    await rightClick("e5");
    await expect(entry("Comment after")).toBeEnabled();
  });

  it("deletes only the moves after e5", async () => {
    await entry("Delete the rest").click();
    await expect(
      browser.$$("main section[aria-label=Notation] ol button"),
    ).toBeElementsArrayOfSize(2);
    expect(
      await browser
        .$$("main section[aria-label=Notation] ol button")
        .map((button) => button.getText()),
    ).toEqual(["e4", "e5"]);
    await expectMove(browser, "e5");
    await expect(move("e5")).toBeFocused();
    await expect(menu()).not.toExist();
  });

  it("opens all six move symbols on hover and puts Good move on e4", async () => {
    await rightClick("e4");
    await expect(entry("Move symbol")).toBeDisplayed();
    await entry("Move symbol").moveTo();
    const symbols = browser.$$('[role="menuitemcheckbox"]');
    await expect(symbols).toBeElementsArrayOfSize(6);
    expect(
      await symbols.map(async (symbol) => [
        await symbol.getText(),
        await symbol.getAttribute("aria-checked"),
      ]),
    ).toEqual([
      ["! Good move", "false"],
      ["? Mistake", "false"],
      ["!! Brilliant move", "false"],
      ["?? Blunder", "false"],
      ["!? Interesting move", "false"],
      ["?! Dubious move", "false"],
    ]);
    await entry("! Good move").click();
    await expect(move("e4!")).toBeDisplayed();
    await expectMove(browser, "e5");
    await expect(menu()).not.toExist();
  });

  it("shows the signs and starts every name of the menu in one column", async () => {
    await rightClick("e4!");
    await expect(menu()).toBeDisplayed();
    expect(await entry("Move symbol").getText()).toMatch(/^!, \?, …\s*!$/);
    expect(await entry("Position symbol").getText()).toMatch(/^\+-, =, …\s*=$/);
    const starts: unknown = await browser.execute(`
      return [...document.querySelectorAll('[role="menu"] button')].map((button) => {
        const name = document.createRange();
        name.selectNodeContents([...button.childNodes].find((node) => node.nodeType === Node.TEXT_NODE));
        return name.getBoundingClientRect().left - button.getBoundingClientRect().left;
      });
    `);
    expect(new Set(starts as number[]).size).toBe(1);
    await browser.keys("Escape");
    await expect(menu()).not.toExist();
  });

  it("shows a check beside Good move and removes it on a second click", async () => {
    await rightClick("e4!");
    await entry("Move symbol").click();
    const good = entry("! Good move");
    await expect(good).toHaveAttribute("aria-checked", "true");
    await expect(good.$("svg")).toBeDisplayed();
    await good.click();
    await expect(move("e4")).toBeDisplayed();
    await expectMove(browser, "e5");
    await expect(menu()).not.toExist();
  });

  it("lists all eight position symbols and sets White is better on e5", async () => {
    await rightClick("e5");
    await entry("Position symbol").click();
    const positions = browser.$('[role="menu"][aria-label="Position symbol"]');
    expect(
      await positions
        .$$('[role="menuitemcheckbox"]')
        .map((item) => item.getText()),
    ).toEqual([
      "= Equal position",
      "∞ Unclear position",
      "⩲ White is slightly better",
      "⩱ Black is slightly better",
      "± White is better",
      "∓ Black is better",
      "+- White is winning",
      "-+ Black is winning",
    ]);
    expect(
      await browser.execute(`
      const [first, second] = [...document.querySelectorAll('[role="menu"]')].map(menu => menu.getBoundingClientRect());
      return (second.right === first.left || second.left === first.right)
        && second.left >= 0 && second.right <= innerWidth && second.top >= 0 && second.bottom <= innerHeight;
    `),
    ).toBe(true);
    await entry("± White is better").click();
    await expectMove(browser, "e5 ±");
    await expect(menu()).not.toExist();
  });

  it("opens the symbols at the current move with their keys and writes comments with Ctrl+A", async () => {
    await expectMove(browser, "e5 ±");
    await browser.keys("=");
    await expect(entry("= Equal position")).toBeFocused();
    await expect(entry("± White is better")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await browser.keys("Escape");
    await expect(menu()).not.toExist();
    await browser.keys("!");
    await expect(entry("! Good move")).toBeFocused();
    await browser.keys(["ArrowDown", "ArrowDown"]);
    nativeKey("enter");
    await expectMove(browser, "e5!! ±");
    await browser.keys("?");
    await expect(entry("? Mistake")).toBeFocused();
    await entry("!! Brilliant move").click();
    await expectMove(browser, "e5 ±");
    for (const [keys, side] of [
      [["Control", "a"], "after"],
      [["Control", "Shift", "a"], "before"],
    ] as const) {
      await browser.keys([...keys]);
      const editor = browser.$(
        `textarea[aria-label="Comment ${side} 1... e5"]`,
      );
      await expect(editor).toBeFocused();
      await browser.keys("Escape");
      await expect(editor).not.toExist();
    }
    expect(await browser.execute("return String(getSelection())")).toBe("");
  });

  it("promotes c5 without leaving the selected e5 position", async () => {
    await move("e4").click();
    await expectMove(browser, "e4");
    await play(browser, "c7", "c5", "c5");
    await move("e5 ±").click();
    await expectMove(browser, "e5 ±");
    await rightClick("c5");
    await expect(entry("Promote variation")).toBeEnabled();
    await expect(entry("Delete variation")).toBeEnabled();
    await expectMove(browser, "e5 ±");
    await entry("Promote variation").click();
    await expect(
      browser.$("main section[aria-label=Notation] ol ol").$("button=e5 ±"),
    ).toBeDisplayed();
    expect(
      await browser
        .$("main section[aria-label=Notation] ol")
        .$$(":scope > li > span > button")
        .map((button) => button.getText()),
    ).toEqual(["e4", "c5"]);
    await expectMove(browser, "e5 ±");
    await expectBoard([
      "rnbqkbnr",
      "pppp.ppp",
      "........",
      "....p...",
      "....P...",
      "........",
      "PPPP.PPP",
      "RNBQKBNR",
    ]);
    await expect(move("e5 ±")).toBeFocused();
    await expect(menu()).not.toExist();
  });

  it("deletes the e5 variation and keeps e4 and c5", async () => {
    await rightClick("e5 ±");
    await entry("Delete variation").click();
    await expect(
      browser.$$("main section[aria-label=Notation] ol button"),
    ).toBeElementsArrayOfSize(2);
    expect(
      await browser
        .$$("main section[aria-label=Notation] ol button")
        .map((button) => button.getText()),
    ).toEqual(["e4", "c5"]);
    await expectMove(browser, "e4");
    await expect(move("e4")).toBeFocused();
    await expect(menu()).not.toExist();
  });

  it("walks both menus with the keyboard and returns focus to c5", async () => {
    await move("c5").click();
    await expectMove(browser, "c5");
    await rightClick("c5");
    await expectMove(browser, "c5");
    const parent = entry("Move symbol");
    await expect(parent).toBeDisplayed();
    const first = entry("! Good move");
    await browser.keys("ArrowDown");
    await expect(parent).toBeFocused();
    await browser.keys("ArrowRight");
    await expect(first).toBeFocused();
    await browser.keys("ArrowUp");
    await expect(entry("?! Dubious move")).toBeFocused();
    await browser.keys("ArrowLeft");
    await expect(parent).toBeFocused();
    await expect(first).not.toExist();
    nativeKey("enter");
    await expect(entry("! Good move")).toBeFocused();
    await browser.keys("Home");
    await browser.keys("Escape");
    await expect(parent).toBeFocused();
    await browser.keys("Escape");
    await expect(move("c5")).toBeFocused();
    await expect(menu()).not.toExist();
    // Copy PGN waits for pending board requests, including a navigation key that leaked through.
    await chooseBoardTool("Edit", "Copy PGN");
    await expect(browser.$("main output")).toHaveText("Copied PGN");
    await expectMove(browser, "c5");
  });

  it("dismisses the menu from empty notation and keeps the game as it was", async () => {
    await rightClick("e4");
    await expectMove(browser, "c5");
    await expect(entry("Move symbol")).toBeDisplayed();
    await browser.keys("End");
    const empty = browser.$("main section[aria-label=Notation] div:has(> ol)");
    await empty.click({
      y: Math.floor((await empty.getSize("height")) / 2) - 4,
    });
    await expect(move("e4")).toBeFocused();
    await expect(menu()).not.toExist();
    await expect(browser.$("main output")).toHaveText("");
    await chooseBoardTool("Edit", "Copy PGN");
    await expect(browser.$("main output")).toHaveText("Copied PGN");
    await expectMove(browser, "c5");
    expect(
      await browser
        .$$("main section[aria-label=Notation] ol button")
        .map((button) => button.getText()),
    ).toEqual(["e4", "c5"]);
  });

  it("uses a click on another move to dismiss the open menu", async () => {
    await rightClick("c5");
    await expect(entry("Move symbol")).toBeDisplayed();
    await expectMove(browser, "c5");
    await move("e4").click({ button: "left" });
    await expect(menu()).not.toExist();
    await expect(move("c5")).toBeFocused();
    await expect(browser.$("main output")).toHaveText("");
    await chooseBoardTool("Edit", "Copy PGN");
    await expect(browser.$("main output")).toHaveText("Copied PGN");
    await expectMove(browser, "c5");
  });

  it("chooses a symbol and a variation tool with Enter", async () => {
    await rightClick("e4");
    await entry("Move symbol").click();
    await expect(entry("! Good move")).toBeFocused();
    nativeKey("enter");
    await expect(move("e4!")).toBeDisplayed();
    await expectMove(browser, "c5");
    await expect(menu()).not.toExist();
    await rightClick("e4!");
    await expect(entry("Delete the rest")).toBeDisplayed();
    await browser.keys("ArrowDown");
    await expect(entry("Delete the rest")).toBeFocused();
    nativeKey("enter");
    await expect(
      browser.$$("main section[aria-label=Notation] ol button"),
    ).toBeElementsArrayOfSize(1);
    await expectMove(browser, "e4!");
    await expect(menu()).not.toExist();
  });
});
