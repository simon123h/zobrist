import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browser, expect } from "@wdio/globals";
import { startOver, withDesktopApp } from "./desktop-session";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { temporaryFolder } from "./remove-folder";
import { inWindow } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

type Box = { left: number; top: number; right: number; bottom: number };
type Shown = { title: string; position: string; card: Box; lit: Box };

const menuButton = () =>
  browser.$('header button[aria-label="Application menu"]');
const choice = () =>
  browser.$('//dialog[.//h2[normalize-space(.)="Guided tour"]]');
const dialogs = () => browser.$$("dialog[open]");
const boardTabs = () => browser.$$("header [role=tab][data-board-tab]");

async function openChoice() {
  await menuButton().click();
  // The driver's own click would leave the focus on the entry.
  await nativeClick(
    browser,
    browser.$('[role="menuitem"][aria-label="Guided tour"]'),
  );
  await expect(choice()).toBeDisplayed();
}

/** Waits for a step that lights a part of the window. Its card is whole, and beside it where there is room. */
async function readStep(position: string, room = true) {
  let shown: Shown | null = null;
  await browser.waitUntil(
    async () => {
      shown = await inWindow<Shown | null>(
        browser,
        `const dialog = document.querySelector('dialog[data-lit="${Number.parseInt(position, 10)}"]');
         // The light and the card glide to their place.
         if (!dialog || dialog.getAnimations({ subtree: true }).length) return null;
         const box = (element) => {
           const { left, top, right, bottom } = element.getBoundingClientRect();
           return { left, top, right, bottom };
         };
         const [spot, card] = dialog.children;
         return {
           title: dialog.querySelector("h2").textContent,
           position: dialog.querySelector("span").textContent,
           card: box(card),
           lit: box(spot),
         };`,
      );
      return shown !== null;
    },
    { timeoutMsg: `Expected step ${position} with a lit part of the window` },
  );
  const { card, lit, ...step } = shown as unknown as Shown;
  const { width, height } = await inWindow<{ width: number; height: number }>(
    browser,
    "return { width: innerWidth, height: innerHeight };",
  );
  expect({
    position: step.position,
    whole:
      card.left >= 0 &&
      card.top >= 0 &&
      card.right <= width &&
      card.bottom <= height,
    beside:
      !room ||
      card.left >= lit.right ||
      card.right <= lit.left ||
      card.top >= lit.bottom ||
      card.bottom <= lit.top,
  }).toEqual({ position, whole: true, beside: true });
  return step.title;
}

describe("the guided tour", () => {
  beforeEach(async () => {
    await browser.setWindowSize(1280, 800);
    await startOver(browser);
  });
  after(() => browser.setWindowSize(1280, 800));

  it("shows every step of the basics on the real page and leaves no game behind", async () => {
    mkdirSync(screenshots, { recursive: true });
    await openChoice();
    await expect(choice().$("span=11 steps")).toBeDisplayed();
    await browser.saveScreenshot(join(screenshots, "tour-choice.png"));
    await choice().$("button=Start the tour").click();
    const titles = [
      "Files is where you start",
      "The other pages",
      "Your repertoire on the board",
      "Play through a game",
      "Moves, variations and comments",
      "Engines on your own computer",
      "All your databases in one table",
      "Arrange the page your way",
      "Learn from your own games",
      "Save when you are ready",
      "Take the tour again",
    ];
    for (const [index, title] of titles.entries()) {
      expect(await readStep(`${index + 1} of 11`)).toBe(title);
      await browser.saveScreenshot(join(screenshots, `tour-${index + 1}.png`));
      const last = index === titles.length - 1;
      await browser.$(last ? "button=Done" : "button=Next").click();
    }
    await expect(dialogs()).toBeElementsArrayOfSize(0);
    await expect(boardTabs()).toBeElementsArrayOfSize(0);
    await expect(browser.$("main[data-files]:not([hidden])")).toBeDisplayed();
  }).timeout(60_000);

  it("goes on and back with the keyboard, and Escape ends it on the board where it began", async () => {
    await browser.$("header").$("aria/New board").click();
    await expect(boardTabs()).toBeElementsArrayOfSize(1);
    await openChoice();
    await choice().$("label=Lichess studies").click();
    await expect(choice().$("span=8 steps")).toBeDisplayed();
    await choice().$("label=ChessBase").click();
    await expect(choice().$("span=10 steps")).toBeDisplayed();
    await choice().$("label=Lichess studies").click();
    await expect(choice().$("span=9 steps")).toBeDisplayed();
    await choice().$("button=Start the tour").click();

    expect(await readStep("1 of 9")).toBe("Databases and PGN files");
    await expect(browser.$("button=Next")).toBeFocused();
    nativeKey("enter");
    expect(await readStep("2 of 9")).toBe("Search a database");
    nativeKey("right");
    expect(await readStep("3 of 9")).toBe("Your repertoire on the board");
    nativeKey("right");
    expect(await readStep("4 of 9")).toBe("Engines on your own computer");
    await expect(boardTabs()).toBeElementsArrayOfSize(2);
    await browser.$("button=Back").click();
    expect(await readStep("3 of 9")).toBe("Your repertoire on the board");
    nativeKey("escape");

    await expect(dialogs()).toBeElementsArrayOfSize(0);
    await expect(boardTabs()).toBeElementsArrayOfSize(1);
    await expect(
      browser.$('header [data-board-tab][aria-selected="true"]'),
    ).toHaveText("New game");
    await expect(menuButton()).toBeFocused();
  }).timeout(60_000);

  it("comes back to the page and the tabs from before", async () => {
    const tabs = () =>
      browser.$$('header [role="tab"]').map((tab) => tab.getText());
    await browser.$("nav").$("aria/Engines").click();
    await expect(browser.$("h1=Engines")).toBeDisplayed();
    const before = await tabs();
    await openChoice();
    await choice().$("button=Start the tour").click();
    await readStep("1 of 11");
    await expect(browser.$("main[data-files]:not([hidden])")).toBeDisplayed();
    await browser.$("button=Skip the tour").click();
    await expect(dialogs()).toBeElementsArrayOfSize(0);
    await expect(browser.$("h1=Engines")).toBeDisplayed();
    expect(await tabs()).toEqual(before);
  });

  it("lets the app close in the middle and brings no sample game back", async () => {
    using work = temporaryFolder();
    const data = join(work.path, "data");
    await withDesktopApp(data, async (app) => {
      await app.$("header").$("aria/New board").click();
      await expect(app.$("header [data-board-tab]")).toHaveText("New game");
      await app.$('header button[aria-label="Application menu"]').click();
      await app.$('[role="menuitem"][aria-label="Guided tour"]').click();
      await app.$("button=Start the tour").click();
      for (let step = 1; step < 4; step += 1)
        await app.$("button=Next").click();
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        2,
      );
    });
    await withDesktopApp(data, async (app) => {
      await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
        1,
      );
      await expect(app.$("header [data-board-tab]")).toHaveText("New game");
    });
  }).timeout(60_000);

  it("keeps its card whole in a small window", async () => {
    await browser.setWindowSize(720, 600);
    await openChoice();
    await choice().$("button=Start the tour").click();
    for (let step = 1; step <= 11; step += 1) {
      // The board and the notation fill the small window.
      await readStep(`${step} of 11`, step !== 4 && step !== 5);
      if (step < 11) nativeKey("right");
    }
    await browser.$("button=Done").click();
    await expect(dialogs()).toBeElementsArrayOfSize(0);
  }).timeout(60_000);
});
