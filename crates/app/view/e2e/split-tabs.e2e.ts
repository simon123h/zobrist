import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@wdio/globals";
import { play } from "./board";
import { shareApp, withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { answerNextPicker, pick } from "./file-picker";
import { replyWithPlayerGames } from "./game-export";
import { nativeKey } from "./native-key";
import { nativeClick, nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";

type App = WebdriverIO.Browser;
type Target = ReturnType<App["$"]>;

const target = fileURLToPath(new URL("../../../../target", import.meta.url));
const screenshots = `${target}/e2e/split-tabs`;

const entry = (app: App, name: string) => app.$("nav").$(`aria/${name}`);
const pageTab = (app: App, name: string) =>
  app.$(`header [role="tab"][aria-label="${name}"]`);
const boardTab = (app: App, place: number) =>
  app.$(
    `header [role="tablist"] > :nth-child(${place} of :has(> [data-board-tab])) > [data-board-tab]`,
  );
const divider = (app: App) => app.$('[aria-label="Pane divider"]');
const pane = (app: App, side: "Left" | "Right") =>
  app.$(`main[aria-label="${side} pane"]`);
/** Leaves unsent PGN text in a Files pane, which marks that pane as its own. */
async function draftPgn(files: Target, text: string) {
  await files.$("button=Open").click();
  await files.$('[role="menuitem"][aria-label="Paste PGN…"]').click();
  const draft = files.$("aria/PGN text");
  await draft.setValue(text);
  return draft;
}
const heading = (app: App) => app.$("main:not([hidden]) h1");
const hint = (app: App, side: "left" | "right") =>
  app.$(`div=Place on ${side}`);
const actions = (app: App) => app.$('[role="menu"][aria-label="Tab actions"]');
const currentMove = 'section[aria-label="Notation"] ol [aria-current]';

/** The names of the tabs in the strip. The two halves of a pair make one entry with a bar between them. */
const strip = (app: App) =>
  app.execute(`
    const entries = [];
    for (const tab of document.querySelectorAll('header [role="tablist"] > div')) {
      const name = tab.querySelector('[role="tab"]').textContent;
      if (tab.dataset.half === "right") entries.push(entries.pop() + " | " + name);
      else entries.push(name);
    }
    return entries;
  `);

/** Real pointer input reaches the window after the driver's answer, so the strip gets a moment to follow. */
async function expectStrip(app: App, expected: string[]) {
  await app
    .waitUntil(async () => isDeepStrictEqual(await strip(app), expected), {
      timeout: 3000,
    })
    .catch(() => undefined);
  expect(await strip(app)).toEqual(expected);
}

/** The place of the selected tab in the strip, counted from 0. */
const selected = (app: App) =>
  app.execute(`
    return [...document.querySelectorAll('header [role="tab"]')].findIndex(
      (tab) => tab.getAttribute("aria-selected") === "true",
    );
  `);

/** A screen point on an element, at a share of its width. */
async function pointOn(app: App, element: Target, across = 0.5) {
  const point = await app.execute(
    `
    const { x, y, width, height } = arguments[0].getBoundingClientRect();
    return [screenX + x + width * arguments[1], screenY + y + height / 2].map(Math.floor).join(" ");
  `,
    await element.getElement(),
    across,
  );
  return String(point).split(" ");
}

/** A screen point at half the height of the window, at a share of its width. */
async function pointInWindow(app: App, across: number) {
  const point = await app.execute(
    'return [screenX + innerWidth * arguments[0], screenY + innerHeight / 2].map(Math.floor).join(" ");',
    across,
  );
  return String(point).split(" ");
}

/** Presses on an element, moves to a screen point, checks with the button held, and releases. */
async function drag(
  app: App,
  from: Target,
  to: string[],
  held: () => Promise<void>,
) {
  const start = await pointOn(app, from);
  try {
    nativePointer("move", ...start, "press", "1", "move", ...to);
    await held();
  } finally {
    nativePointer("release", "1");
  }
  // A drop that must change nothing has no sign to wait for.
  await app.pause(200);
}

/** The first row of each page: the Files toolbar, the page's own row of commands, or its title. */
const firstRows = {
  Files: '[role="toolbar"][aria-label="Files"]',
  "My games": '[role="toolbar"][aria-label="My games"]',
  "Opening repertoire": "h1",
  Tactics: '[role="toolbar"][aria-label="Tactics"]',
  Events: ':has(> [aria-label="Live"])',
  Engines: "h1",
};

/** Where the first row of a page stands in it, and whether the page scrolls sideways. */
async function firstRow(app: App, page: Target, name: keyof typeof firstRows) {
  const element = await page.getElement();
  await app.waitUntil(
    () =>
      app.execute<boolean, [WebdriverIO.Element, string]>(
        "return !!arguments[0].querySelector(arguments[1]);",
        element,
        firstRows[name],
      ),
    { timeoutMsg: `Expected the first row of ${name}` },
  );
  const row: unknown = await app.execute(
    `
    const [page, selector] = arguments;
    const area = page.getBoundingClientRect();
    const row = page.querySelector(selector).getBoundingClientRect();
    return {
      top: Math.round(row.top - area.top),
      left: Math.round(row.left - area.left),
      height: Math.round(row.height),
      spansPage: Math.abs(row.width - page.clientWidth) < 1,
      scrollsSideways: page.scrollWidth > page.clientWidth,
    };
  `,
    element,
    firstRows[name],
  );
  return row as {
    top: number;
    left: number;
    height: number;
    spansPage: boolean;
    scrollsSideways: boolean;
  };
}

async function resize(app: App, width: number) {
  await app.setWindowSize(width, 800);
  await app.waitUntil(
    async () => Number(await app.execute("return innerWidth;")) === width,
    { timeoutMsg: `Expected a window ${width} pixels wide` },
  );
}

describe("split tabs and the sidebar preview", function () {
  this.timeout(120_000);
  let work: string;
  beforeEach(() => {
    mkdirSync(screenshots, { recursive: true });
    work = mkdtempSync(`${target}/e2e/split-tabs-`);
  });
  afterEach(() => removeFolder(work));
  const inApp = shareApp(async (visit) => {
    const profile = mkdtempSync(`${target}/e2e/split-tabs-`);
    try {
      await withDesktopApp(profile, visit);
    } finally {
      removeFolder(profile);
    }
  });

  it("keeps the initial Files page visible when opening a second one in the background", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      await app.execute(
        'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
        await entry(app, "Files").getElement(),
      );
      await expectStrip(app, ["Files", "Files"]);
      await expect(heading(app)).toHaveText("Files");
      await expect(app.$$("main:not([hidden])")).toBeElementsArrayOfSize(1);
    });
  });

  it("shows a first Lichess import in both My games panes", async () => {
    const profile = `${work}/io.github.echo8134.zobrist.nightly`;
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      `${profile}/accounts.json`,
      JSON.stringify({
        lichess: {
          id: "rookexample",
          username: "RookExample",
          token: "fixture-only",
        },
      }),
    );
    await replyWithPlayerGames("games");
    await withDesktopApp(work, async (app) => {
      await app.setWindowSize(1280, 800);
      await entry(app, "My games").click();
      await app.execute(
        'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
        await entry(app, "My games").getElement(),
      );
      await expectStrip(app, ["My games", "My games"]);
      await drag(
        app,
        app.$('header [role="tab"][aria-selected="false"]'),
        await pointInWindow(app, 0.8),
        () => expect(hint(app, "right")).toBeDisplayed(),
      );
      await expectStrip(app, ["My games | My games"]);
      const left = pane(app, "Left");
      await left.$("button=Import").click();
      await left
        .$('[role="menuitem"][aria-label="Import from Lichess"]')
        .click();
      // The import stands on Files, in a tab of its own.
      const files = app.$("main:not([hidden])");
      await files.$("aria/From").setValue("2026-03-01");
      await files.$("aria/To").setValue("2026-03-03");
      await files.$("button=Import games").click();
      await expect(files.$("button=Open database")).toBeDisplayed();
      await app.$('header [role="tab"][aria-label="My games"]').click();
      await expect(left.$("button=Lichess RookExample")).toBeDisplayed();
      await expect(
        pane(app, "Right").$("button=Lichess RookExample"),
      ).toBeDisplayed();
    });
  });

  it("refreshes My games while the player assigns a role in Files beside it", async () => {
    const profile = `${work}/io.github.echo8134.zobrist.nightly`;
    mkdirSync(profile, { recursive: true });
    const club = `${work}/Club.zobrist`;
    copyFileSync(
      `${target}/../crates/store/tests/fixtures/clean.zobrist`,
      club,
    );
    writeFileSync(`${profile}/databases.json`, JSON.stringify([club]));
    await withDesktopApp(work, async (app) => {
      await app.setWindowSize(1280, 800);
      await drag(
        app,
        entry(app, "My games"),
        await pointInWindow(app, 0.8),
        () => expect(hint(app, "right")).toBeDisplayed(),
      );
      await expectStrip(app, ["Files | My games"]);
      await expect(pane(app, "Right").$("p[role=status]")).toHaveText(
        expect.stringContaining("No databases here yet"),
      );
      await pane(app, "Left")
        .$('button[aria-label="Manage Club.zobrist"]')
        .click();
      await app.$('[role="menuitem"][aria-label="Use as"]').click();
      await app.$('[role="menuitemcheckbox"][aria-label="My games"]').click();
      await expect(pane(app, "Right").$("button=Club")).toBeDisplayed();
    });
  });

  it("keeps one preview for sidebar clicks until the player keeps a page or asks for a tab of its own", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      for (const name of [
        "Events",
        "Engines",
        "Opening repertoire",
        "My games",
        "Tactics",
        "Settings",
      ]) {
        await entry(app, name).click();
        await expect(heading(app)).toHaveText(name);
        if (name === "Events")
          await app.execute(
            "document.querySelector('main[data-section=\"Events\"]').dataset.visit = 'first';",
          );
      }
      await expectStrip(app, ["Settings"]);
      await expect(pageTab(app, "Settings")).toHaveAttribute(
        "title",
        "Settings · Preview",
      );
      await entry(app, "Events").click();
      // The same page shows again, not a new one, so the player's place on it is kept.
      await expect(
        app.$('main[data-section="Events"]:not([hidden])'),
      ).toHaveAttribute("data-visit", "first");

      await app.$("header").$("aria/New board").click();
      await expect(boardTab(app, 1)).toHaveAttribute("aria-selected", "true");
      await play(app, "e2", "e4", "e4");
      await expectStrip(app, ["Events", "New game"]);
      await entry(app, "Engines").click();
      await expectStrip(app, ["Engines", "New game"]);
      await app.$("header").$("aria/Close Engines").click();
      await expectStrip(app, ["New game"]);
      await expect(app.$(`main[data-game] ${currentMove}`)).toHaveText("e4");

      await entry(app, "Events").click();
      await nativeClick(app, pageTab(app, "Events"), "right");
      await actions(app).$("aria/Keep tab").click();
      await expect(pageTab(app, "Events")).toHaveAttribute("title", "Events");
      await expect(pageTab(app, "Events")).not.toHaveAttribute("data-preview");
      await entry(app, "Engines").click();
      await expectStrip(app, ["Events", "Engines", "New game"]);
      await expect(pageTab(app, "Engines")).toHaveAttribute("data-preview");
      await entry(app, "Events").click();
      await expectStrip(app, ["Events", "Engines", "New game"]);
      expect(await selected(app)).toBe(0);

      await nativeClick(app, pageTab(app, "Engines"), "double");
      await expect(pageTab(app, "Engines")).not.toHaveAttribute("data-preview");
      await entry(app, "Tactics").click();
      await expectStrip(app, ["Events", "Engines", "Tactics", "New game"]);
      await nativeClick(app, pageTab(app, "Tactics"), "right");
      await actions(app).$("aria/Keep tab").click();
      await expect(pageTab(app, "Tactics")).not.toHaveAttribute("data-preview");

      for (const name of ["Settings", "My games", "Opening repertoire"])
        await app.execute(
          'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
          await entry(app, name).getElement(),
        );
      await expectStrip(app, [
        "Events",
        "Engines",
        "Tactics",
        "Settings",
        "My games",
        "Opening repertoire",
        "New game",
      ]);
      expect(await selected(app)).toBe(2);
      await expect(pageTab(app, "Settings")).not.toHaveAttribute(
        "data-preview",
      );
      await expect(heading(app)).toHaveText("Tactics");

      await resize(app, 720);
      await boardTab(app, 1).click();
      await expect(boardTab(app, 1)).toHaveAttribute("aria-selected", "true");
      expect(
        await app.execute(
          `
          const list = document.querySelector('header [role="tablist"]');
          const strip = list.getBoundingClientRect();
          const tab = arguments[0].getBoundingClientRect();
          const plus = arguments[1].getBoundingClientRect();
          return {
            stripScrolls: list.scrollWidth > list.clientWidth,
            selectedTabShows: Math.round(tab.left) >= Math.round(strip.left) && Math.round(tab.right) <= Math.round(strip.right),
            newBoardShows: Math.round(plus.right) <= innerWidth,
            windowScrolls: document.documentElement.scrollWidth > innerWidth,
          };
        `,
          await boardTab(app, 1).getElement(),
          await app.$("header").$("aria/New board").getElement(),
        ),
      ).toEqual({
        stripScrolls: true,
        selectedTabShows: true,
        newBoardShows: true,
        windowScrolls: false,
      });
      await app.saveScreenshot(`${screenshots}/narrow-strip.png`);
    });
  });

  it("keeps the split icon fixed, pairs the requested tabs and preserves focus on separation", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      const icon = () => app.$("header").$("aria/Open in split view");
      const manage = () => app.$("header").$("aria/Manage split view");
      const x = await icon().getLocation("x");
      await icon().click();
      const picker = app.$('main[aria-label="Choose a view"]');
      await expect(picker.$("button=New board")).toBeDisplayed();
      await expect(picker.$("button=Files")).toBeDisplayed();
      await expect(picker.$("button=Events")).toBeDisplayed();
      await expectStrip(app, ["Files | Open…"]);
      expect(await manage().getLocation("x")).toBe(x);
      await app.saveScreenshot(`${screenshots}/picker.png`);
      await app.keys("Escape");
      await expectStrip(app, ["Files"]);
      await icon().click();
      await picker.$("button=New board").click();
      await expectStrip(app, ["Files | New game"]);
      await expect(app.$('header [role="tab"] svg')).not.toExist();
      await manage().click();
      await expect(actions(app).$("aria/Show stacked")).toBeDisplayed();
      await app.saveScreenshot(`${screenshots}/split-menu.png`);
      await actions(app).$("aria/Show stacked").click();
      await expect(divider(app)).toHaveAttribute(
        "aria-valuetext",
        "Top pane 50%",
      );
      const bottom = app.$('main[data-pane="bottom"]');
      await expect(bottom.$("cg-board")).toBeDisplayed();
      await manage().click();
      await actions(app).$("aria/Reverse views").click();
      await expect(app.$('main[data-pane="top"]')).toHaveAttribute(
        "data-focused",
        "true",
      );
      await app.saveScreenshot(`${screenshots}/stacked.png`);
      await manage().click();
      await actions(app).$("aria/Show side by side").click();
      await nativeClick(app, pageTab(app, "Files"), "right");
      await actions(app).$("aria/Separate views").click();
      await expectStrip(app, ["New game", "Files"]);
      expect(await selected(app)).toBe(0);
      await nativeClick(app, pageTab(app, "Files"), "right");
      await actions(app).$("aria/New split view with current tab").click();
      await expectStrip(app, ["New game | Files"]);
      await manage().click();
      await actions(app).$("aria/Close left view").click();
      await expectStrip(app, ["Files"]);
      await expect(heading(app)).toHaveText("Files");
      await expect(divider(app)).not.toExist();
    });
  });

  it("docks independent copies from the sidebar, replaces one half and opens a fresh standalone tab on plus", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      const width = await app.$("nav").getSize("width");
      await drag(app, entry(app, "Files"), await pointInWindow(app, 0.8), () =>
        expect(hint(app, "right")).toBeDisplayed(),
      );
      await expectStrip(app, ["Files | Files"]);
      expect(await app.$("nav").getSize("width")).toBe(width);
      const draft = await draftPgn(pane(app, "Left"), "1. e4 c5 *");
      await expect(pane(app, "Right").$("aria/PGN text")).not.toExist();
      await drag(app, entry(app, "Events"), await pointInWindow(app, 0.8), () =>
        expect(app.$("div=Replace right view")).toBeDisplayed(),
      );
      await expectStrip(app, ["Files | Events"]);
      await expect(draft).toHaveValue("1. e4 c5 *");
      await drag(
        app,
        entry(app, "Events"),
        await pointInWindow(app, 0.31),
        () => expect(app.$("div=Replace left view")).toBeDisplayed(),
      );
      await expectStrip(app, ["Events | Events"]);
      await drag(
        app,
        entry(app, "Files"),
        await pointOn(app, app.$("header").$("aria/New board")),
        () => expect(app.$("header").$("span=Open in new tab")).toBeDisplayed(),
      );
      await expectStrip(app, ["Events | Events", "Files"]);
      await expect(heading(app)).toHaveText("Files");
      await expect(divider(app)).not.toExist();
    });
  });

  it("opens a PGN game inside its half and returns to the selected row", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      const path = fileURLToPath(
        new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
      );
      await app.$("header").$("aria/Open in split view").click();
      await app
        .$('main[aria-label="Choose a view"]')
        .$("button=Events")
        .click();
      await expectStrip(app, ["Files | Events"]);
      await pick("File", path, app);
      const left = () => pane(app, "Left");
      await expect(left().$("table")).toBeDisplayed();
      const row = left().$("aria/Preview game 1");
      await expect(row).toBeDisplayed();
      await row.click();
      await expect(left().$('tr[aria-selected="true"]')).toBeDisplayed();
      await expect(app.$("main[data-game]")).not.toExist();
      await expect(row).toBeFocused();
      nativeKey("enter");
      await expect(
        app.$('main[data-pane="left"][data-game] cg-board'),
      ).toBeDisplayed();
      await app.saveScreenshot(`${screenshots}/game-in-files.png`);
      await expect(pane(app, "Right").$("h1")).toHaveText("Events");
      await expect(app.$$('header [role="tab"]')).toBeElementsArrayOfSize(2);
      await left().$("aria/Back to list").click();
      await expect(left().$('tr[aria-selected="true"]')).toBeDisplayed();
      await nativeClick(app, row, "double");
      await expect(
        app.$('main[data-pane="left"][data-game] cg-board'),
      ).toBeDisplayed();
      await left().$("aria/Back to list").click();
      await left().$("aria/Back").click();
      await expectStrip(app, ["Files | Events"]);
    });
  });

  it("keeps two lists of the same PGN independent while opening different games", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      const path = fileURLToPath(
        new URL("../../../cli/tests/fixtures/clean.pgn", import.meta.url),
      );
      await app.$("header").$("aria/Open in split view").click();
      await app.$('main[aria-label="Choose a view"]').$("button=Files").click();
      await expectStrip(app, ["Files | Files"]);
      await pick("File", path, app);
      const left = () => pane(app, "Left");
      const right = () => pane(app, "Right");
      await expect(left().$("table")).toBeDisplayed();
      await expect(left().$("aria/Preview game 1")).toBeDisplayed();
      await draftPgn(right(), "1. e4 c5 *");
      await right().$('button[title$="clean.pgn"]').click();
      await expectStrip(app, ["clean.pgn | clean.pgn"]);
      await left().$("aria/Preview game 1").click();
      await right().$("aria/Preview game 2").click();
      await expectText(() => left().$('tr[aria-selected="true"]'), /Alpha/);
      await expectText(() => right().$('tr[aria-selected="true"]'), /Gamma/);
      await app.execute(
        'arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));',
        await left().$("aria/Preview game 1").getElement(),
      );
      await expect(app.$$('header [role="tab"]')).toBeElementsArrayOfSize(3);
      await expect(right()).toHaveAttribute("data-focused", "true");
      await app.$('header [aria-label^="Close "][aria-label*="Alpha"]').click();
      await expectStrip(app, ["clean.pgn | clean.pgn"]);
      await nativeClick(app, right().$("aria/Preview game 2"), "middle");
      await expect(app.$$('header [role="tab"]')).toBeElementsArrayOfSize(3);
      await expect(right().$('tr[aria-selected="true"]')).toBeDisplayed();
      await boardTab(app, 1).click();
      await app.$('header [aria-label^="Close "][aria-label*="Gamma"]').click();
      await expect(right()).toHaveAttribute("data-focused", "true");
      await nativeClick(app, left().$("aria/Preview game 1"), "double");
      await expect(
        app.$('main[data-pane="left"][data-game] cg-board'),
      ).toBeDisplayed();
      await nativeClick(app, right().$("aria/Preview game 2"), "double");
      await expect(
        app.$('main[data-pane="right"][data-game] cg-board'),
      ).toBeDisplayed();
      await expect(app.$$("main[data-game] cg-board")).toBeElementsArrayOfSize(
        2,
      );
      await expect(app.$$('header [role="tab"]')).toBeElementsArrayOfSize(2);
      await app.saveScreenshot(`${screenshots}/two-games.png`);
      await right().$("aria/Back to list").click();
      await expectText(() => right().$('tr[aria-selected="true"]'), /Gamma/);
      await right().$("aria/Back").click();
      await expect(right().$("aria/PGN text")).toHaveValue("1. e4 c5 *");
      await expect(left().$("cg-board")).toBeDisplayed();
    });
  });

  it("cancels replacement even if the last edit was undone in the save dialog", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/Open in split view").click();
      await app
        .$('main[aria-label="Choose a view"]')
        .$("button=New board")
        .click();
      await expect(pane(app, "Right").$("cg-board")).toBeDisplayed();
      await app.keys("F2");
      const dialog = () => app.$("dialog:modal");
      await dialog().$("aria/White").setValue("Ada");
      await dialog().$("aria/Black").click();
      await expect(boardTab(app, 1)).toHaveAttribute(
        "aria-label",
        expect.stringContaining("not saved"),
      );
      await dialog().$("button=Close").click();
      await drag(app, entry(app, "Events"), await pointInWindow(app, 0.8), () =>
        expect(app.$("div=Replace right view")).toBeDisplayed(),
      );
      await dialog().$("button=Save…").click();
      await dialog().$("aria/White").clearValue();
      await dialog().$("aria/Black").click();
      await expect(boardTab(app, 1)).not.toHaveAttribute("aria-label");
      await dialog().$("button=Cancel").click();
      await expect(dialog()).not.toExist();
      await expectStrip(app, ["Files | New game"]);
      await expect(pane(app, "Right").$("cg-board")).toBeDisplayed();
    });
  });

  it("only replaces a new board after the player completes Save game", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      await app.$("header").$("aria/Open in split view").click();
      await app
        .$('main[aria-label="Choose a view"]')
        .$("button=New board")
        .click();
      await play(app, "e2", "e4", "e4");
      const replace = async () => {
        await drag(
          app,
          entry(app, "Events"),
          await pointInWindow(app, 0.8),
          () => expect(app.$("div=Replace right view")).toBeDisplayed(),
        );
        await app
          .$('dialog[aria-labelledby="replace-message"]')
          .$("button=Save…")
          .click();
        await expect(app.$("dialog:modal h2")).toHaveText("Save game");
      };
      await replace();
      await app.$("dialog:modal").$("button=Cancel").click();
      await expect(pane(app, "Right").$(currentMove)).toHaveText("e4");
      await replace();
      const path = `${work}/Saved.pgn`;
      await answerNextPicker("PickPgnPath", path, app);
      await app.$("dialog:modal").$("button=New PGN…").click();
      await app.$("dialog:modal").$("aria/Save").click();
      await expectStrip(app, ["Files | Events"]);
      expect(readFileSync(path, "utf8")).toContain("e4");
    });
  });

  it("shows two pairs with their own tabs and widths, and moves tabs between the halves", async () => {
    await inApp(async (app) => {
      await app.setWindowSize(1280, 800);
      await drag(
        app,
        entry(app, "Events"),
        await pointInWindow(app, 0.8),
        async () => {
          await expect(hint(app, "right")).toBeDisplayed();
          nativeKey("escape");
          await expect(hint(app, "right")).not.toExist();
        },
      );
      await expect(divider(app)).not.toExist();
      await expectStrip(app, ["Files"]);
      await expect(heading(app)).toHaveText("Files");

      await drag(app, entry(app, "Events"), await pointInWindow(app, 0.8), () =>
        expect(hint(app, "right")).toBeDisplayed(),
      );
      await expectStrip(app, ["Files | Events"]);
      await expect(pageTab(app, "Events")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(pane(app, "Left").$("h1")).toHaveText("Files");
      await expect(pane(app, "Right").$("h1")).toHaveText("Events");
      await expect(app.$("main[data-game]")).not.toExist();
      await expect(divider(app)).toHaveAttribute(
        "aria-valuetext",
        "Left pane 50%",
      );
      const narrowLeft = String(
        await app.execute(
          `
          const { x, y, width, height } = arguments[0].parentElement.getBoundingClientRect();
          return [screenX + x + width * 0.3, screenY + y + height / 2].map(Math.floor).join(" ");
        `,
          await divider(app).getElement(),
        ),
      ).split(" ");
      await drag(app, divider(app), narrowLeft, () =>
        expect(divider(app)).toHaveAttribute("aria-valuetext", "Left pane 30%"),
      );
      await app.saveScreenshot(`${screenshots}/files-and-events.png`);

      await app.$("header").$("aria/New board").click();
      await expect(boardTab(app, 1)).toHaveAttribute("aria-selected", "true");
      await play(app, "e2", "e4", "e4");
      await app.$("header").$("aria/New board").click();
      await expect(boardTab(app, 2)).toHaveAttribute("aria-selected", "true");
      await expectStrip(app, ["Files | Events", "New game", "New game"]);
      await expect(divider(app)).not.toExist();

      await drag(app, boardTab(app, 1), await pointInWindow(app, 0.8), () =>
        expect(hint(app, "right")).toBeDisplayed(),
      );
      await expectStrip(app, ["Files | Events", "New game | New game"]);
      const rightBoard = app.$('header [data-half="right"] > [data-board-tab]');
      await expect(rightBoard).toHaveAttribute("aria-selected", "true");
      await expect(rightBoard).toHaveAttribute(
        "aria-label",
        "New game, not saved",
      );
      await expect(divider(app)).toHaveAttribute(
        "aria-valuetext",
        "Left pane 50%",
      );
      await expect(app.$$("main[data-game] cg-board")).toBeElementsArrayOfSize(
        2,
      );
      await expect(pane(app, "Left").$(currentMove)).not.toExist();
      await expect(pane(app, "Right").$(currentMove)).toHaveText("e4");
      await app.saveScreenshot(`${screenshots}/two-pairs.png`);

      await nativeClick(app, pageTab(app, "Files"));
      await expect(pageTab(app, "Files")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(divider(app)).toHaveAttribute(
        "aria-valuetext",
        "Left pane 30%",
      );
      await expect(pane(app, "Left").$("h1")).toHaveText("Files");
      await expect(pane(app, "Right").$("h1")).toHaveText("Events");
      await expect(app.$("main[data-game]")).not.toExist();
      await nativeClick(app, boardTab(app, 1));
      await expect(divider(app)).toHaveAttribute(
        "aria-valuetext",
        "Left pane 50%",
      );
      await expect(pane(app, "Left")).toHaveAttribute("data-focused", "true");

      await play(app, "d2", "d4", "d4");
      await app.keys("ArrowLeft");
      await expect(pane(app, "Left").$(currentMove)).not.toExist();
      await expect(pane(app, "Right").$(currentMove)).toHaveText("e4");
      await app.keys("ArrowRight");
      await expect(pane(app, "Left").$(currentMove)).toHaveText("d4");

      await nativeClick(app, boardTab(app, 2), "right");
      expect(
        await actions(app)
          .$$('[role="menuitem"]')
          .map((item) => item.getText()),
      ).toEqual([
        "Separate views",
        "Close left view",
        "Close right view",
        "Show stacked",
        "Reverse views",
        "Send feedback",
      ]);
      await actions(app).$("aria/Reverse views").click();
      await expect(pane(app, "Left").$(currentMove)).toHaveText("e4");
      await expect(pane(app, "Right").$(currentMove)).toHaveText("d4");
      await expect(pane(app, "Right")).toHaveAttribute("data-focused", "true");

      const onLeft = await pointInWindow(app, 0.31);
      const replaceBoard = () =>
        drag(app, entry(app, "Engines"), onLeft, () =>
          expect(app.$("div=Replace left view")).toBeDisplayed(),
        );
      await replaceBoard();
      const confirmation = app.$('dialog[aria-labelledby="replace-message"]');
      expect(
        await confirmation.$$("button").map((button) => button.getText()),
      ).toEqual(["Cancel", "Discard", "Save…"]);
      await confirmation.$("button=Cancel").click();
      await expect(pane(app, "Left").$(currentMove)).toHaveText("e4");
      await expect(pane(app, "Right").$(currentMove)).toHaveText("d4");
      await replaceBoard();
      await confirmation.$("button=Discard").click();
      await expectStrip(app, ["Files | Events", "Engines | New game"]);
      await expect(pane(app, "Left").$("h1")).toHaveText("Engines");
      await expect(pane(app, "Right").$(currentMove)).toHaveText("d4");
      const closeBoard = app.$(
        'header [data-half="right"]:has(> [data-board-tab]) > [aria-label^="Close "]',
      );
      const question = app.$('dialog[aria-labelledby="close-message"]');
      await nativeClick(app, closeBoard);
      await question.$("button=Cancel").click();
      await expectStrip(app, ["Files | Events", "Engines | New game"]);
      await expect(pane(app, "Right").$(currentMove)).toHaveText("d4");
      await app.$("aria/Close right view").click();
      await question.$("button=Discard").click();
      await expectStrip(app, ["Files | Events", "Engines"]);
      await expect(divider(app)).not.toExist();
      await expect(heading(app)).toHaveText("Engines");

      // A paired tab stays with its partner. Only an explicit separation can free it.
      await drag(
        app,
        pageTab(app, "Events"),
        await pointOn(app, pageTab(app, "Engines"), 0.75),
        () => expect(app.$("header [data-drop]")).not.toExist(),
      );
      await expectStrip(app, ["Files | Events", "Engines"]);
      await nativeClick(app, pageTab(app, "Events"), "right");
      await actions(app).$("aria/Separate views").click();
      await expectStrip(app, ["Files", "Events", "Engines"]);
      await drag(
        app,
        pageTab(app, "Events"),
        await pointOn(app, pageTab(app, "Engines"), 0.75),
        () => expect(app.$('header [data-drop="right"]')).toExist(),
      );
      await expectStrip(app, ["Files", "Engines | Events"]);
      await expect(pane(app, "Right").$("h1")).toHaveText("Events");
      await expect(pageTab(app, "Events")).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await drag(
        app,
        pageTab(app, "Files"),
        await pointOn(app, app.$("header > div:first-child")),
        async () => {
          await expect(app.$("header [data-drop]")).not.toExist();
          await expect(hint(app, "left")).not.toExist();
          await expect(hint(app, "right")).not.toExist();
        },
      );
      await expectStrip(app, ["Files", "Engines | Events"]);
      await resize(app, 760);
      expect(
        await app.execute(`
          const [left, right] = ["Left", "Right"].map((side) =>
            document.querySelector('main[aria-label="' + side + ' pane"]').getBoundingClientRect(),
          );
          return {
            leftPaneShows: left.width >= 200,
            rightPaneShows: right.width >= 200,
            rightPaneEndsInWindow: Math.round(right.right) <= innerWidth,
            windowScrolls: document.documentElement.scrollWidth > innerWidth,
          };
        `),
      ).toEqual({
        leftPaneShows: true,
        rightPaneShows: true,
        rightPaneEndsInWindow: true,
        windowScrolls: false,
      });
      await app.saveScreenshot(`${screenshots}/narrow-pair.png`);
      await resize(app, 1280);

      await nativeClick(app, pageTab(app, "Events"), "right");
      await actions(app).$("aria/Separate views").click();
      await expect(divider(app)).not.toExist();
      await expectStrip(app, ["Files", "Engines", "Events"]);
      await expect(heading(app)).toHaveText("Events");
    });
  });

  it("starts every page with a row where the Files toolbar stands, at full width and in a narrow split", async () => {
    await inApp(async (app) => {
      await resize(app, 1280);
      const shown = () => app.$("main:not([hidden])");
      const atFilesToolbar = {
        top: 0,
        left: 0,
        height: 34,
        spansPage: true,
        scrollsSideways: false,
      };
      expect(await firstRow(app, shown(), "Files")).toEqual(atFilesToolbar);
      for (const name of [
        "Opening repertoire",
        "Tactics",
        "Events",
        "Engines",
        "My games",
      ] as const) {
        await entry(app, name).click();
        await expect(heading(app)).toHaveText(name);
        if (name === "Engines")
          await expect(
            shown().$('section[aria-label="Local engines"]'),
          ).toBeDisplayed();
        expect(await firstRow(app, shown(), name)).toEqual(atFilesToolbar);
        if (name === "Opening repertoire")
          await expect(
            shown().$("p*=choose White repertoire, Black repertoire or"),
          ).toBeDisplayed();
        if (name === "Tactics") {
          await expect(
            shown().$("p=Open or create a database in Files first."),
          ).toBeDisplayed();
          await expect(shown().$("button=Open")).toBeDisabled();
        }
      }

      const openAndDismissImport = async (page: Target) => {
        const importGames = page.$("button=Import");
        await importGames.click();
        const menu = page.$('[role="menu"][aria-label="Import"]');
        await expect(
          menu.$('[role="menuitem"][aria-label="Import from Lichess"]'),
        ).toBeEnabled();
        expect((await firstRow(app, page, "My games")).scrollsSideways).toBe(
          false,
        );
        await app.keys("Escape");
        await expect(menu).not.toExist();
        await expect(importGames).toBeFocused();
      };
      // An empty list does not scroll, so the test makes the page taller than the window.
      expect(
        await app.execute<number, [WebdriverIO.Element]>(
          `
          const [page] = arguments;
          page.lastElementChild.style.minHeight = "200vh";
          page.scrollTo(0, 400);
          return page.scrollTop;
        `,
          await shown().getElement(),
        ),
      ).toBe(400);
      expect(await firstRow(app, shown(), "My games")).toEqual(atFilesToolbar);
      await openAndDismissImport(shown());
      await app.execute(
        'arguments[0].lastElementChild.style.minHeight = "";',
        await shown().getElement(),
      );

      await entry(app, "Files").click();
      await expect(heading(app)).toHaveText("Files");
      const inPane = {
        top: 0,
        left: 0,
        spansPage: true,
        scrollsSideways: false,
      };
      for (const name of [
        "My games",
        "Opening repertoire",
        "Tactics",
        "Events",
        "Engines",
      ] as const) {
        await drag(app, entry(app, name), await pointInWindow(app, 0.8), () =>
          expect(
            name === "My games"
              ? hint(app, "right")
              : app.$("div=Replace right view"),
          ).toBeDisplayed(),
        );
        await app.waitUntil(
          async () => (await pane(app, "Right").$("h1").getText()) === name,
          { timeoutMsg: `Expected ${name} in the right pane` },
        );
        await resize(app, 760);
        const right = pane(app, "Right");
        // A row may wrap in a pane this narrow, so only its place is the same on every page.
        const { height, ...place } = await firstRow(app, right, name);
        expect(place).toEqual(inPane);
        expect(height).toBeGreaterThanOrEqual(34);
        if (name === "My games") {
          await openAndDismissImport(right);
          await app.saveScreenshot(`${screenshots}/narrow-rows.png`);

          const left = pane(app, "Left");
          const { height: wrapped, ...files } = await firstRow(
            app,
            left,
            "Files",
          );
          expect(files).toEqual(inPane);
          expect(wrapped).toBeGreaterThanOrEqual(34);
          const draft = await draftPgn(left, "1. e4 c5 *");
          await app.$('header button[aria-label="Application menu"]').click();
          await app
            .$('header [role="menu"][aria-label="Application menu"]')
            .$('[role^="menuitem"][aria-label="Open…"]')
            .click();
          await expect(left.$("button=Open")).toBeFocused();
          await expect(draft).toHaveValue("1. e4 c5 *");
        }
        if (name === "Events")
          for (const control of [
            'button[aria-label="Live"]',
            'button[aria-label="Past week"]',
            'input[aria-label="Event, player or opening"]',
          ])
            await expect(right.$(control)).toBeDisplayed();
        if (name === "Engines")
          await expect(right.$("aria/Add engine…")).toBeDisplayed();
        await resize(app, 1280);
      }
    });
  });
});
