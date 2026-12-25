import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import {
  clickSquare,
  expectMove,
  fromMiddleOfBoard,
  rightClick,
  showBoardTile,
} from "./board";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

const board = () => browser.$("main[data-game] cg-board");
const tab = (positionFromLeft: number) =>
  browser.$(
    `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab])) [role="tab"]`,
  );
/** The whole text of each move in the notation, with its number where it has one. */
async function writtenMoves() {
  // The test code has no types of the window, so the script is a string and its result has no type.
  const moves: unknown = await browser.execute(`
    return [...document.querySelectorAll("main section[aria-label=Notation] ol li")].map((move) => move.textContent);
  `);
  return moves as string[];
}

async function playMove(from: string, to: string) {
  const movesBefore = (await writtenMoves()).length;
  await clickSquare(from);
  await clickSquare(to);
  await browser.waitUntil(
    async () => (await writtenMoves()).length === movesBefore + 1,
  );
}

// The board works out the square under the mouse once per frame, so the mouse rests before
// the button goes up.
const oneFrame = 100;

async function markSquare(square: string) {
  await drawWithKeys({ shift: true, alt: false }, square, square, 0);
}

async function drawWithRightButton(from: string, to: string) {
  const drawing = browser
    .action("pointer")
    .move({ origin: board(), ...(await fromMiddleOfBoard(from)) })
    .down({ button: 2 })
    .move({
      origin: board(),
      ...(await fromMiddleOfBoard(to)),
      duration: oneFrame,
    });
  await drawing.pause(oneFrame).up({ button: 2 }).perform();
}

/**
 * Draws with Shift or Alt held. The driver of the test makes mouse events that carry no key,
 * so these mouse events go to the board from here.
 */
async function drawWithKeys(
  keys: { shift: boolean; alt: boolean },
  from: string,
  to: string,
  button: 0 | 2 = 2,
  beforeRelease?: () => Promise<void>,
) {
  const send = (event: string, square: string) =>
    browser.execute(`
      const board = document.querySelector("main[data-game] cg-board");
      const { x, y, width } = board.getBoundingClientRect();
      const square = "${square}";
      board.dispatchEvent(new MouseEvent("${event}", {
        bubbles: true, cancelable: true, view: window, button: ${button}, buttons: ${button === 2 ? 2 : 1},
        shiftKey: ${keys.shift}, altKey: ${keys.alt},
        clientX: x + ("abcdefgh".indexOf(square[0]) + 0.5) * (width / 8),
        clientY: y + (8 - Number(square[1]) + 0.5) * (width / 8),
      }));
    `);
  await send("mousedown", from);
  await send("mousemove", to);
  await browser.pause(oneFrame);
  await beforeRelease?.();
  await send("mouseup", to);
}

/** The shapes that the board draws, each as its color and its squares, in the order of the text. */
const shapes = () =>
  browser.execute(`
    const colors = { "#15781B": "green", "#882020": "red", "#003088": "blue", "#e68f00": "yellow" };
    const square = (x, y) =>
      "abcdefgh"[Math.round(Number(x) + 3.5)] + (Math.round(3.5 - Number(y)) + 1);
    const read = (shape, name) => shape.getAttribute(name);
    return [...document.querySelectorAll("main svg.cg-shapes > g > g")]
      .map((drawn) => {
        const arrow = drawn.querySelector("line");
        if (arrow !== null) {
          const from = square(read(arrow, "x1"), read(arrow, "y1"));
          const to = square(read(arrow, "x2"), read(arrow, "y2"));
          return colors[read(arrow, "stroke")] + " " + from + "-" + to;
        }
        const circle = drawn.querySelector("circle");
        return colors[read(circle, "stroke")] + " " + square(read(circle, "cx"), read(circle, "cy"));
      })
      .sort();
  `);

async function expectShapes(expected: string[]) {
  const giveUpAt = Date.now() + 3000;
  while (
    !isDeepStrictEqual(await shapes(), expected) &&
    Date.now() < giveUpAt
  ) {
    await browser.pause(50);
  }
  expect(await shapes()).toEqual(expected);
}

describe("the shapes on the board", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    mkdirSync(screenshots, { recursive: true });
    await browser.$("header").$("aria/New board").click();
    await expect(board()).toExist();
    await playMove("e2", "e4");
  });

  it("draws with right drag and Shift-click, and flips from a marked square without changing the drawing", async () => {
    await expectShapes([]);

    await drawWithRightButton("g1", "f3");
    await expectShapes(["green g1-f3"]);

    await markSquare("d4");
    await expectShapes(["green d4", "green g1-f3"]);
    await rightClick(board(), await fromMiddleOfBoard("d4"));
    const menu = browser.$('[role="menu"][aria-label="Board tools"]');
    expect(await menu.$$("button").map((item) => item.getText())).toEqual([
      "Flip board",
      "Board appearance…",
      "Clear drawings",
    ]);
    await menu.$("button=Flip board").click();
    await expect(menu).not.toExist();
    await expect(browser.$("main .orientation-black cg-board")).toBeDisplayed();
    await rightClick(board());
    await menu.$("button=Flip board").click();
    await expect(browser.$("main .orientation-white cg-board")).toBeDisplayed();
    await expectShapes(["green d4", "green g1-f3"]);
    await markSquare("d4");
    await expectShapes(["green g1-f3"]);
    await markSquare("d4");
    await expectShapes(["green d4", "green g1-f3"]);
  });

  it("draws in red with Shift, in blue with Alt, and in yellow with both", async () => {
    await drawWithKeys({ shift: true, alt: false }, "a3", "a3");
    await expectShapes(["green d4", "green g1-f3", "red a3"]);
    await expect(
      browser.$('[role="menu"][aria-label="Board tools"]'),
    ).not.toExist();
    await drawWithKeys({ shift: true, alt: false }, "a3", "a3");
    await expectShapes(["green d4", "green g1-f3"]);
    await drawWithKeys({ shift: true, alt: false }, "d1", "h5");
    await expectShapes(["green d4", "green g1-f3", "red d1-h5"]);

    const picture = await browser.saveScreenshot(`${screenshots}/shapes.png`);
    // A PNG file holds its width and its height at these two places.
    expect({
      width: picture.readUInt32BE(16),
      height: picture.readUInt32BE(20),
    }).toEqual({ width: 1280, height: 800 });

    await drawWithKeys({ shift: false, alt: true }, "b1", "c3");
    await drawWithKeys({ shift: true, alt: true }, "a2", "a4");
    await expectShapes([
      "blue b1-c3",
      "green d4",
      "green g1-f3",
      "red d1-h5",
      "yellow a2-a4",
    ]);
  });

  it("writes no text for the shapes into the notation", async () => {
    expect(await writtenMoves()).toEqual(["1.e4"]);
  });

  it("keeps drawings on piece clicks and can clear and restore all of them at once", async () => {
    const drawings = [
      "blue b1-c3",
      "green d4",
      "green g1-f3",
      "red d1-h5",
      "yellow a2-a4",
    ];
    await clickSquare("e4");
    await expectShapes(drawings);
    await clickSquare("e7");
    await expectShapes(drawings);

    const menu = browser.$('[role="menu"][aria-label="Board tools"]');
    await rightClick(board());
    await menu.$("button=Clear drawings").click();
    await expectShapes([]);
    await rightClick(board());
    expect(await menu.$$("button").map((item) => item.getText())).toEqual([
      "Flip board",
      "Board appearance…",
    ]);
    await browser.keys("Escape");
    await browser.keys(["Control", "z"]);
    await expectShapes(drawings);
  });

  it("draws the shapes of the picture that Rust answered when the tab is shown again", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(2)).toHaveAttribute("aria-selected", "true");
    await expectShapes([]);

    await tab(1).click();
    await expectShapes([
      "blue b1-c3",
      "green d4",
      "green g1-f3",
      "red d1-h5",
      "yellow a2-a4",
    ]);
  });

  it("takes a shape away when it is drawn again, and all with a left click on an empty square", async () => {
    await drawWithRightButton("g1", "f3");
    await expectShapes(["blue b1-c3", "green d4", "red d1-h5", "yellow a2-a4"]);

    await clickSquare("e5");
    await expectShapes([]);
  });

  it("shows no shape at the place behind a move", async () => {
    await markSquare("d4");
    await expectShapes(["green d4"]);

    await playMove("e7", "e5");
    await expectShapes([]);
    expect(await writtenMoves()).toEqual(["1.e4", "e5"]);
  });

  it("shows the shapes of a place again when the game goes back to it", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(3)).toHaveAttribute("aria-selected", "true");
    await playMove("e2", "e4");
    await drawWithRightButton("g1", "f3");
    await expectShapes(["green g1-f3"]);
    await playMove("e7", "e5");
    await expectShapes([]);

    await browser.keys("ArrowLeft");

    await expectShapes(["green g1-f3"]);
  });

  it("brings the shapes back with Ctrl+Z after a click took them away", async () => {
    await clickSquare("e5");
    await expectShapes([]);

    await browser.keys(["Control", "z"]);

    await expectShapes(["green g1-f3"]);
  });

  it("cancels a drawing when the position changes before release", async () => {
    await drawWithKeys(
      { shift: false, alt: false },
      "e7",
      "e5",
      2,
      async () => {
        await browser.keys("ArrowRight");
        await expectMove(browser, "e5");
      },
    );
    await browser.keys("ArrowLeft");
    await expectMove(browser, "e4");
    await expectShapes(["green g1-f3"]);
    await browser.keys("ArrowRight");
    await expectMove(browser, "e5");
    await expectShapes([]);
    await browser.keys("ArrowLeft");
    await expectMove(browser, "e4");
  });

  it("keeps the shapes of a move beside a comment, and the notation shows the comment only", async () => {
    await showBoardTile("Comments");
    const commentField = browser
      .$("main section[aria-label=Comments]")
      .$("aria/Comment");
    await commentField.click();
    await commentField.setValue("Develops the knight");
    await browser.keys(["Control", "Enter"]);

    await browser.waitUntil(async () => (await writtenMoves())[1] === "1...e5");
    expect(await writtenMoves()).toEqual(["1.e4Develops the knight", "1...e5"]);
    await expectShapes(["green g1-f3"]);
  });

  it("keeps a stroke that began before Rust answered the stroke before it", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(tab(4)).toHaveAttribute("aria-selected", "true");
    await expectShapes([]);
    // Rust answers the next drawing at once. The view gets that answer when the test lets it go.
    await browser.execute(`
      const original = window.fetch;
      const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
      delete window.releaseShapes;
      window.fetch = async function(input, options) {
        if (String(input) === endpoint && typeof options?.body === "string" &&
            JSON.parse(options.body).request.type === "SetShapes") {
          window.fetch = original;
          const response = await original.call(window, input, options);
          await new Promise(resolve => { window.releaseShapes = resolve; });
          return response;
        }
        return original.call(window, input, options);
      };
    `);

    await drawWithKeys({ shift: false, alt: true }, "b1", "c3");
    await drawWithKeys({ shift: true, alt: true }, "a2", "a4", 2, async () => {
      await browser.waitUntil(() =>
        browser.execute<boolean, []>("return !!window.releaseShapes"),
      );
      // The tab names the game as not saved in the same render that gives the board the answer.
      expect(await tab(4).getAttribute("aria-label")).toBeNull();
      await browser.execute("window.releaseShapes()");
      await expect(tab(4)).toHaveAttribute("aria-label", "New game, not saved");
    });
    await expectShapes(["blue b1-c3", "yellow a2-a4"]);

    await playMove("e2", "e4");
    await expectShapes([]);
    await browser.keys("ArrowLeft");
    await expectShapes(["blue b1-c3", "yellow a2-a4"]);
  });
});
