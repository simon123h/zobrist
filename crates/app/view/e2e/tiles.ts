import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";

export type Rectangle = { x: number; y: number; width: number; height: number };
export type Tiles = Record<string, Rectangle>;

// A face can be a section with a name of its own, so a tile is a section of the layer itself.
const tileSections = "main:not([hidden]) > div > div > section[aria-label]";

export const tile = (name: string, app: WebdriverIO.Browser = browser) =>
  app.$(`main:not([hidden]) > div > div > section[aria-label="${name}"]`);
/** The first button of a tile. It is the handle at the top edge until the pointer is on it. */
export const handleOf = (name: string) =>
  `main:not([hidden]) > div > div > section[aria-label="${name}"] > div:last-child > button:first-child`;
export const title = (name: string, app: WebdriverIO.Browser = browser) =>
  app.$(
    `main:not([hidden]) button[aria-haspopup="menu"][aria-label="${name}"]`,
  );
export const boardMenuTitles = (app: WebdriverIO.Browser = browser) =>
  app
    .$$('main:not([hidden]) > div:has(> output) button[aria-haspopup="menu"]')
    .map(async (button) => {
      const label = await button.getAttribute("aria-label");
      return label?.endsWith(" options") ? label : button.getText();
    });
/** Save, Undo or Redo in the bar above the tiles. */
export const boardAction = (
  name: "Save" | "Undo" | "Redo",
  app: WebdriverIO.Browser = browser,
) =>
  app.$(`main:not([hidden]) > div:has(> output) button[aria-label="${name}"]`);
export const boardMenus = [
  "Game",
  "Edit",
  "View",
  "Layout",
  "Analysis",
  "Training",
  "Engine options",
  "Database options",
  "Cloud options",
];
export const menu = (app: WebdriverIO.Browser = browser) =>
  app.$('main [role="menu"]');
export const viewEntries = [
  "Turn the board",
  "Board appearance…",
  "Fold variations",
  "---",
  "Board",
  "Notation",
  "Engine",
  "Evaluation graph",
  "Comments",
  "Endgame tablebase",
  "---",
  "Add database",
];

export async function choose(
  menuName: string,
  entryName: string,
  app: WebdriverIO.Browser = browser,
) {
  await title(menuName, app).click();
  await menu(app).$(`aria/${entryName}`).click();
  await expect(menu(app)).not.toExist();
}

/** The entries of the open menu, with `---` for a separator. */
export const listed = (app: WebdriverIO.Browser = browser) =>
  menu(app)
    .$$('[role="menuitem"], [role="menuitemcheckbox"], hr')
    .map(async (each) =>
      (await each.getTagName()) === "hr" ? "---" : each.getText(),
    );

// The test code has no types of the window, so a script is a string and its answer has no type.
export async function inWindow<Answer>(
  app: WebdriverIO.Browser,
  script: string,
  ...values: string[]
) {
  const answer: unknown = await app.execute(script, ...values);
  return answer as Answer;
}

/** The tiles that the page shows. A tile that a mode hides has no box and does not count. */
export const tiles = (app: WebdriverIO.Browser = browser) =>
  inWindow<Tiles>(
    app,
    `return Object.fromEntries(
      [...document.querySelectorAll(arguments[0])].flatMap((tile) => {
        const { x, y, width, height } = tile.getBoundingClientRect();
        return width > 0
          ? [[tile.getAttribute("aria-label"), { x, y, width, height }]]
          : [];
      }),
    );`,
    tileSections,
  );
/** A tile glides to its place, so the rectangles are right only after the glide. */
export async function expectTiles(
  expected: Tiles,
  app: WebdriverIO.Browser = browser,
) {
  await app
    .waitUntil(async () => isDeepStrictEqual(await tiles(app), expected))
    .catch(() => undefined);
  expect(await tiles(app)).toEqual(expected);
}

export const rectangleOf = (
  selector: string,
  app: WebdriverIO.Browser = browser,
) =>
  inWindow<Rectangle>(
    app,
    `const { x, y, width, height } = document.querySelector(arguments[0]).getBoundingClientRect();
    return { x, y, width, height };`,
    selector,
  );
