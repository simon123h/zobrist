import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import { nativePointer } from "./native-pointer";
import { tile, title } from "./tiles";

export const drawnBoard = (app: WebdriverIO.Browser = browser) =>
  app.execute(`
    const board = document.querySelector("main[data-game] cg-board").getBoundingClientRect();
    const letters = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
    const rows = Array.from({ length: 8 }, () => Array(8).fill("."));
    for (const piece of document.querySelectorAll("main[data-game] cg-board piece")) {
      const { x, y } = piece.getBoundingClientRect();
      const letter = letters[piece.classList[1]];
      const row = Math.round((y - board.y) / (board.height / 8));
      const column = Math.round((x - board.x) / (board.width / 8));
      rows[row][column] = piece.classList[0] === "white" ? letter.toUpperCase() : letter;
    }
    return rows.map((row) => row.join(""));
  `);
export async function expectBoard(
  rows: string[],
  app: WebdriverIO.Browser = browser,
) {
  await app.waitUntil(
    async () => isDeepStrictEqual(await drawnBoard(app), rows),
    {
      timeoutMsg: `Expected board ranks ${rows.join("/")}`,
    },
  );
}

export const startPositionWithWhiteAtBottom = [
  "rnbqkbnr",
  "pppppppp",
  "........",
  "........",
  "........",
  "........",
  "PPPPPPPP",
  "RNBQKBNR",
];

export const expectMove = (app: WebdriverIO.Browser, move: string) =>
  expect(
    app.$('main section[aria-label="Notation"] ol').$(`button=${move}`),
  ).toHaveAttribute("aria-current", "true");

/** WebDriver expects integer offsets, even for tiles with an odd number of pixels per square. */
export async function fromMiddleOfBoard(
  square: string,
  app: WebdriverIO.Browser = browser,
  bottom: "white" | "black" = "white",
) {
  const width = await app.$("main[data-game] cg-board").getSize("width");
  const side = width / (bottom === "white" ? 8 : -8);
  return {
    x: Math.round(("abcdefgh".indexOf(square.charAt(0)) - 3.5) * side),
    y: Math.round((4.5 - Number(square.charAt(1))) * side),
  };
}

/** The driver answers a refresh while the old page still takes clicks, so wait for the new page. */
export async function reload(app: WebdriverIO.Browser = browser) {
  await app.execute(
    'document.documentElement.setAttribute("data-reloading", "")',
  );
  await app.refresh();
  await app.$("html:not([data-reloading]) nav").waitForDisplayed();
}

/** `click()` with an offset takes 100 ms to move the pointer. */
export async function clickAt(
  element: ReturnType<typeof browser.$>,
  offset: { x: number; y: number },
  app: WebdriverIO.Browser = browser,
) {
  await app
    .action("pointer")
    .move({ origin: element, ...offset, duration: 0 })
    .down()
    .up()
    .perform();
}

export async function clickSquare(
  square: string,
  app: WebdriverIO.Browser = browser,
) {
  await clickAt(
    app.$("main[data-game] cg-board"),
    await fromMiddleOfBoard(square, app),
    app,
  );
}

export async function play(
  app: WebdriverIO.Browser,
  from: string,
  to: string,
  move: string,
) {
  await clickSquare(from, app);
  await clickSquare(to, app);
  await expectMove(app, move);
}

/** Plays a move on the board of an exercise, which stands with this side at the bottom. */
export async function playExercise(
  app: WebdriverIO.Browser,
  bottom: "white" | "black",
  ...squares: [string, string]
) {
  const board = app.$("main:not([hidden]) cg-board");
  const side = (await board.getSize("width")) / (bottom === "white" ? 8 : -8);
  for (const square of squares)
    await clickAt(
      board,
      {
        x: Math.round(("abcdefgh".indexOf(square.charAt(0)) - 3.5) * side),
        y: Math.round((4.5 - Number(square.charAt(1))) * side),
      },
      app,
    );
}

export async function rightClick(
  target: ReturnType<typeof browser.$>,
  offset = { x: 0, y: 0 },
) {
  const point = await browser.execute(
    `
    const rect = arguments[0].getBoundingClientRect();
    const x = Math.floor(rect.x + rect.width / 2 + arguments[1].x);
    const y = Math.floor(rect.y + rect.height / 2 + arguments[1].y);
    window.lastRightClick = null;
    window.addEventListener("contextmenu", event => { window.lastRightClick = event; }, { capture: true, once: true });
    return [screenX + x, screenY + y].join(" ");
  `,
    await target.getElement(),
    offset,
  );
  nativePointer("move", ...String(point).split(" "), "click", "3", "1");
  await browser.waitUntil(() =>
    browser.execute("return window.lastRightClick?.isTrusted === true"),
  );
}

export async function waitForSession(
  app: WebdriverIO.Browser,
  path: string,
  expected: { boards: unknown[]; selected: number | null },
) {
  await app.waitUntil(
    () =>
      existsSync(path) &&
      isDeepStrictEqual(JSON.parse(readFileSync(path, "utf8")), expected),
    {
      timeoutMsg: `The board session did not reach ${JSON.stringify(expected)}`,
    },
  );
}

type BoardMenu = "Game" | "Edit" | "View" | "Analysis" | "Training";

export async function boardMenuEntry(
  menu: BoardMenu,
  name: string,
  app: WebdriverIO.Browser = browser,
) {
  const button = title(menu, app);
  if ((await button.getAttribute("aria-expanded")) !== "true")
    await button.click();
  return app
    .$('[role="menu"]')
    .$(`[role^="menuitem"][aria-label="${name}"]`)
    .getElement();
}

export async function chooseBoardTool(
  menu: BoardMenu,
  name: string,
  app: WebdriverIO.Browser = browser,
) {
  await (await boardMenuEntry(menu, name, app)).click();
}

export async function showBoardTile(
  name: "Engine" | "Comments" | "Endgame tablebase",
  app: WebdriverIO.Browser = browser,
) {
  const entry = await boardMenuEntry("View", name, app);
  if ((await entry.getAttribute("aria-checked")) === "true")
    await app.keys("Escape");
  else await entry.click();
  await expect(tile(name, app)).toBeDisplayed();
}
