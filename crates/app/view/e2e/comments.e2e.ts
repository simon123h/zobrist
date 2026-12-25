import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import { clickSquare, showBoardTile } from "./board";
import { expectTiles } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

const board = () => browser.$("main[data-game] cg-board");
const inComments = (name: string) =>
  browser.$("main section[aria-label=Comments]").$(`aria/${name}`);
const commentField = () => inComments("Comment");
const symbolButtons =
  "main section[aria-label=Comments] textarea ~ div button[aria-pressed]";

async function playMoves(moves: string) {
  const writtenMoves = () =>
    browser.$$("main section[aria-label=Notation] ol li").length;
  let expectedMoves = await writtenMoves();
  for (const move of moves.split(" ")) {
    await clickSquare(move.slice(0, 2));
    await clickSquare(move.slice(2));
    expectedMoves += 1;
    await browser.waitUntil(
      async () => (await writtenMoves()) === expectedMoves,
      { interval: 10, timeoutMsg: `the notation did not get the move ${move}` },
    );
  }
}

const seen = () =>
  browser.execute(`
    const texts = document.createTreeWalker(document.querySelector("main section[aria-label=Notation] ol"), NodeFilter.SHOW_TEXT);
    const parts = [];
    while (texts.nextNode()) {
      const text = texts.currentNode.textContent;
      const isCurrent = texts.currentNode.parentElement.hasAttribute("aria-current");
      parts.push(isCurrent ? "[" + text + "]" : text);
    }
    const symbolButtons = [...document.querySelectorAll("${symbolButtons}")];
    return {
      notation: parts.join(" ").replaceAll("( ", "(").replaceAll(" )", ")"),
      field: document.querySelector("main section[aria-label=Comments] textarea").value,
      setSymbols: symbolButtons
        .filter((button) => button.getAttribute("aria-pressed") === "true")
        .map((button) => button.textContent),
      dimSymbols: symbolButtons.filter((button) => button.disabled).length,
    };
  `);

async function expectSoon(read: () => Promise<unknown>, expected: unknown) {
  const giveUpAt = Date.now() + 3000;
  while (!isDeepStrictEqual(await read(), expected) && Date.now() < giveUpAt) {
    await browser.pause(50);
  }
  expect(await read()).toEqual(expected);
}

describe("the comments and the symbols of a game", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    mkdirSync(screenshots, { recursive: true });
    await browser.$("header").$("aria/New board").click();
    await showBoardTile("Comments");
    await expect(board()).toExist();
    await playMoves("e2e4 e7e5");
  });

  it("names the field and the fourteen symbol buttons", async () => {
    expect(await commentField().getTagName()).toBe("textarea");
    expect(
      await browser
        .$$(symbolButtons)
        .map(async (button) => [
          await button.getText(),
          await button.getComputedLabel(),
        ]),
    ).toEqual([
      ["!", "Good move"],
      ["?", "Mistake"],
      ["!!", "Brilliant move"],
      ["??", "Blunder"],
      ["!?", "Interesting move"],
      ["?!", "Dubious move"],
      ["=", "Equal position"],
      ["∞", "Unclear position"],
      ["⩲", "White is slightly better"],
      ["⩱", "Black is slightly better"],
      ["±", "White is better"],
      ["∓", "Black is better"],
      ["+-", "White is winning"],
      ["-+", "Black is winning"],
    ]);
  });

  it("writes the comment of the field behind the current move when the field loses the focus", async () => {
    await commentField().click();
    await commentField().setValue("Open game");
    await clickSquare("a4");

    await expectSoon(seen, {
      notation: "1. e4 [e5] Open game",
      field: "Open game",
      setSymbols: [],
      dimSymbols: 0,
    });
    expect(
      await browser.execute(
        `return getComputedStyle([...document.querySelectorAll("main section[aria-label=Notation] ol li > span")].find((written) => written.textContent === "Open game")).color`,
      ),
    ).toBe("rgb(158, 201, 187)");
  });

  it("shows the comment of the current place in the field and takes a comment with Ctrl+Enter", async () => {
    await browser
      .$("main section[aria-label=Notation] ol")
      .$("button=e4")
      .click();
    await expectSoon(seen, {
      notation: "1. [e4] e5 Open game",
      field: "",
      setSymbols: [],
      dimSymbols: 0,
    });

    await commentField().click();
    await commentField().setValue("Best by test");
    await browser.keys(["Control", "Enter"]);

    await expectSoon(seen, {
      notation: "1. [e4] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("shows the comment of the picture again when Rust refuses the text of the field", async () => {
    await commentField().setValue("Best } by test");
    await browser.keys(["Control", "Enter"]);

    await expectSoon(seen, {
      notation: "1. [e4] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("keeps what the player types while Rust answers the comment before", async () => {
    // The text grows in the same moment in which Ctrl+Enter sends it, before Rust can answer.
    await browser.execute(`
      const field = document.querySelector("main section[aria-label=Comments] textarea");
      field.value = "Best by test,";
      field.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      field.value = "Best by test, and more";
    `);

    await expectSoon(seen, {
      notation: "1. [e4] Best by test, 1... e5 Open game",
      field: "Best by test, and more",
      setSymbols: [],
      dimSymbols: 0,
    });

    await commentField().setValue("Best by test");
    await browser.keys(["Control", "Enter"]);

    await expectSoon(seen, {
      notation: "1. [e4] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("leaves the left arrow to the field while the field has the focus", async () => {
    await browser.execute(`
      window.arrowWasLeftToTheField = undefined;
      document.addEventListener(
        "keydown",
        (event) => { window.arrowWasLeftToTheField = !event.defaultPrevented; },
        { once: true },
      );
    `);

    await browser.keys("ArrowLeft");

    expect(await browser.execute("return window.arrowWasLeftToTheField")).toBe(
      true,
    );
    expect(await seen()).toEqual({
      notation: "1. [e4] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("sets a symbol of the move with a click and takes it away with a second click", async () => {
    await inComments("Good move").click();
    await expectSoon(seen, {
      notation: "1. [e4!] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: ["!"],
      dimSymbols: 0,
    });

    await inComments("Blunder").click();
    await expectSoon(seen, {
      notation: "1. [e4??] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: ["??"],
      dimSymbols: 0,
    });

    await inComments("Blunder").click();
    await expectSoon(seen, {
      notation: "1. [e4] Best by test 1... e5 Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("sets a symbol of the move and a symbol of the position at one move", async () => {
    await browser
      .$("main section[aria-label=Notation] ol")
      .$("button=e5")
      .click();
    await inComments("Dubious move").click();
    await inComments("White is slightly better").click();

    await expectSoon(seen, {
      notation: "1. e4 Best by test 1... [e5?! ⩲] Open game",
      field: "Open game",
      setSymbols: ["?!", "⩲"],
      dimSymbols: 0,
    });
    await expect(
      browser.$$("main[data-game] cg-board piece.anim"),
    ).toBeElementsArrayOfSize(0);
    const picture = await browser.saveScreenshot(`${screenshots}/comments.png`);
    // A PNG file holds its width and its height at these two places.
    expect({
      width: picture.readUInt32BE(16),
      height: picture.readUInt32BE(20),
    }).toEqual({ width: 1280, height: 800 });

    await browser
      .$("main section[aria-label=Notation] ol")
      .$("button=e4")
      .click();

    await expectSoon(seen, {
      notation: "1. [e4] Best by test 1... e5?! ⩲ Open game",
      field: "Best by test",
      setSymbols: [],
      dimSymbols: 0,
    });
  });

  it("dims the symbol buttons at the start and writes the comment of the start before the first move", async () => {
    await browser.keys("Home");
    await expectSoon(seen, {
      notation: "1. e4 Best by test 1... e5?! ⩲ Open game",
      field: "",
      setSymbols: [],
      dimSymbols: 14,
    });

    await commentField().click();
    await commentField().setValue("A short game");
    await browser.keys(["Control", "Enter"]);

    await expectSoon(seen, {
      notation: "A short game 1. e4 Best by test 1... e5?! ⩲ Open game",
      field: "A short game",
      setSymbols: [],
      dimSymbols: 14,
    });
  });

  it("takes a comment away when the field is empty, and Ctrl+Z brings it back", async () => {
    await browser
      .$("main section[aria-label=Notation] ol")
      .$("button=e5?! ⩲")
      .click();
    await expectSoon(seen, {
      notation: "A short game 1. e4 Best by test 1... [e5?! ⩲] Open game",
      field: "Open game",
      setSymbols: ["?!", "⩲"],
      dimSymbols: 0,
    });

    await commentField().click();
    await commentField().clearValue();
    await browser.keys(["Control", "Enter"]);

    await expectSoon(seen, {
      notation: "A short game 1. e4 Best by test 1... [e5?! ⩲]",
      field: "",
      setSymbols: ["?!", "⩲"],
      dimSymbols: 0,
    });

    await clickSquare("a4");
    await browser.keys(["Control", "z"]);

    await expectSoon(seen, {
      notation: "A short game 1. e4 Best by test 1... [e5?! ⩲] Open game",
      field: "Open game",
      setSymbols: ["?!", "⩲"],
      dimSymbols: 0,
    });
  });

  it("keeps the comment field and symbol rows below notation while the tablebase opens under the board", async () => {
    await showBoardTile("Endgame tablebase");
    await expectTiles({
      Board: { x: 214, y: 86, width: 485, height: 576 },
      "Endgame tablebase": { x: 214, y: 668, width: 485, height: 126 },
      Notation: { x: 705, y: 86, width: 569, height: 548 },
      Comments: { x: 705, y: 640, width: 569, height: 154 },
    });
    await expect(commentField()).toHaveSize({
      width: 569 - 8 - 8,
      height: 70,
    });
    expect(await commentField().getLocation()).toEqual({ x: 713, y: 648 });
    expect(
      await browser.$('[aria-label="Move Comments"]').getLocation("x"),
    ).toBe(705 + 267);
    const goodMove = inComments("Good move");
    expect(await goodMove.getSize()).toEqual({ width: 28, height: 28 });
    expect(await goodMove.getLocation()).toEqual({ x: 713, y: 724 });
    expect(await inComments("Mistake").getLocation("x")).toBe(713 + 28 + 2);
    expect(await inComments("Equal position").getLocation()).toEqual({
      x: 713,
      y: 758,
    });
  });
});
