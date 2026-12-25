import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { shareApp, visitPage } from "./desktop-session";
import { nativeKey } from "./native-key";
import {
  nativeClick,
  nativePointer,
  resizeUnderPointer,
} from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { inWindow } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

// A release changes only the version line of the root manifest, so the expected value comes
// from there and not from a literal.
const version = /\[workspace\.package\][^[]*?^version = "([^"]+)"$/m.exec(
  readFileSync(new URL("../../../../Cargo.toml", import.meta.url), "utf8"),
)?.[1];
if (version === undefined) {
  throw new Error("[workspace.package] of the root manifest sets no version");
}

// The one button of the Application menu stands in the header, beside the split control.
const trigger =
  'header button[aria-haspopup="menu"][aria-label="Application menu"]';
const menu = (app: WebdriverIO.Browser) =>
  app.$('header [role="menu"][aria-label="Application menu"]');
const group = (app: WebdriverIO.Browser, name: string) =>
  menu(app).$(`.//fieldset[legend="${name}"]`);
const entry = (app: WebdriverIO.Browser, name: string, entryName: string) =>
  group(app, name).$(`[role^="menuitem"][aria-label="${entryName}"]`);
/** The entries of a group of the open Application menu, with `---` for a separator. */
const listed = (app: WebdriverIO.Browser, name: string) =>
  group(app, name)
    .$$('[role="menuitem"], [role="menuitemcheckbox"], hr')
    .map(async (each) =>
      (await each.getTagName()) === "hr" ? "---" : each.getText(),
    );
const boardTabs = (app: WebdriverIO.Browser) =>
  app.$$("header [role=tab][data-board-tab]");
const plusButton = (app: WebdriverIO.Browser) =>
  app.$("header").$("aria/New board");
const heading = (app: WebdriverIO.Browser) => app.$("main:not([hidden]) h1");

async function pairBoards(app: WebdriverIO.Browser) {
  await nativeClick(
    app,
    app.$('header [data-board-tab][aria-selected="false"]'),
    "right",
  );
  await app
    .$('[role="menu"][aria-label="Tab actions"]')
    .$("aria/New split view with current tab")
    .click();
  await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();
}

const filesPane = (app: WebdriverIO.Browser, side: "Left" | "Right") =>
  app.$(`main[data-files][aria-label="${side} pane"]`);

/** Files on both sides: View splits the first Files view, and File turns the choice beside it into Files. */
async function splitFiles(app: WebdriverIO.Browser) {
  await app.$(trigger).click();
  await entry(app, "View", "Split view").click();
  await expect(app.$('main[aria-label="Choose a view"]')).toBeDisplayed();
  await app.$(trigger).click();
  await entry(app, "File", "Open…").click();
  await expect(filesPane(app, "Left")).toBeDisplayed();
  await expect(filesPane(app, "Right")).toBeDisplayed();
}

describe("the Application menu", () => {
  const inApp = shareApp(async (visit) => {
    const work = mkdtempSync(
      fileURLToPath(new URL("../../../../target/app-menus-", import.meta.url)),
    );
    try {
      await visitPage(work, "Files", visit);
    } finally {
      removeFolder(work);
    }
  });

  function onFiles(
    description: string,
    check: (app: WebdriverIO.Browser) => Promise<void>,
  ) {
    it(description, () =>
      inApp(async (app) => {
        await expect(heading(app)).toHaveText("Files");
        await check(app);
      }),
    );
  }

  onFiles(
    "starts a board from File as the plus button does, and File leads to the control that opens files",
    async (app) => {
      // Files alone has no split to manage, so the header has this one menu button.
      expect(
        await app
          .$$('header button[aria-haspopup="menu"]')
          .map((each) => each.getAttribute("aria-label")),
      ).toEqual(["Application menu"]);
      await expect(app.$('header [role="menu"]')).not.toExist();
      // The tab strip is the top row, and the page starts right under it.
      expect(
        await inWindow<number[]>(
          app,
          `return ["header", "main:not([hidden])"].map((selector) => document.querySelector(selector).getBoundingClientRect().top);`,
        ),
      ).toEqual([0, 40]);

      await app.$(trigger).click();
      await expect(app.$(trigger)).toHaveAttribute("aria-expanded", "true");
      expect(
        await menu(app)
          .$$("legend")
          .map((each) => each.getText()),
      ).toEqual(["File", "View", "Help"]);
      await heading(app).click();
      await expect(menu(app)).not.toExist();
      await expect(app.$(trigger)).toHaveAttribute("aria-expanded", "false");

      await app.$(trigger).click();
      expect(await listed(app, "File")).toEqual(["New board", "Open…"]);
      await entry(app, "File", "New board").click();

      await expect(menu(app)).not.toExist();
      await expect(app.$("main[data-game] cg-board")).toBeDisplayed();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(1);
      await plusButton(app).click();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(2);
      expect(await boardTabs(app).map((tab) => tab.getText())).toEqual([
        "New game",
        "New game",
      ]);
      expect(
        await boardTabs(app).map((tab) => tab.getAttribute("aria-selected")),
      ).toEqual(["false", "true"]);

      await app.$(trigger).click();
      await entry(app, "File", "Open…").click();

      await expect(menu(app)).not.toExist();
      await expect(heading(app)).toHaveText("Files");
      await expect(boardTabs(app)).toBeElementsArrayOfSize(2);
      const actions = app.$(
        'main:not([hidden]) [role="toolbar"][aria-label="Files"]',
      );
      const open = actions.$("button=Open");
      await expect(open).toBeFocused();
      nativeKey("enter");
      await expect(open).toHaveAttribute("aria-expanded", "true");
      await expect(actions.$("button=Open file…")).toBeEnabled();
      await expect(actions.$("button=Open folder…")).toBeEnabled();
      nativeKey("escape");
      await expect(open).toHaveAttribute("aria-expanded", "false");
    },
  );

  onFiles(
    "goes on from File in the Files pane that has the focus",
    async (app) => {
      await splitFiles(app);
      // The view that File chose takes the focus, so its own control goes on.
      await expect(filesPane(app, "Right").$("button=Open")).toBeFocused();

      for (const side of ["Left", "Right", "Left"] as const) {
        const other = side === "Left" ? "Right" : "Left";
        await filesPane(app, side).$("button=New").click();
        await expect(filesPane(app, side)).toHaveAttribute(
          "data-focused",
          "true",
        );
        await app.$(trigger).click();
        await entry(app, "File", "Open…").click();

        await expect(filesPane(app, side).$("button=Open")).toBeFocused();
        await expect(filesPane(app, side)).toHaveAttribute(
          "data-focused",
          "true",
        );
        await expect(filesPane(app, other)).not.toHaveAttribute("data-focused");
      }
    },
  );

  onFiles("reaches Open from File in a narrow Files pane", async (app) => {
    await splitFiles(app);
    const left = filesPane(app, "Left");
    const open = left.$("button=Open");
    for (const width of [1000, 720]) {
      await resizeUnderPointer(app, width, 600);
      await left.$("button=New").click();
      await app.$(trigger).click();
      await entry(app, "File", "Open…").click();

      await expect(open).toBeFocused();
      await expect(left.$("button=Import")).toBeDisplayed();
    }
    nativeKey("enter");
    await expect(open).toHaveAttribute("aria-expanded", "true");
    await expect(left.$("button=Open file…")).toBeEnabled();
    await expect(left.$("button=Open folder…")).toBeEnabled();
    nativeKey("escape");
    await expect(open).toHaveAttribute("aria-expanded", "false");
  });

  onFiles(
    "toggles the icon bar from View in a split view, and the menus of a board act on that board alone",
    async (app) => {
      await plusButton(app).click();
      await plusButton(app).click();
      await pairBoards(app);
      const left = app.$('main[aria-label="Left pane"]');
      const right = app.$('main[aria-label="Right pane"]');
      expect(await app.$("nav").getSize("width")).toBe(208);

      await app.$(trigger).click();
      expect(await listed(app, "View")).toEqual([
        "Icon bar",
        "---",
        "Single view",
      ]);
      const iconBar = entry(app, "View", "Icon bar");
      expect(await iconBar.getComputedRole()).toBe("menuitemcheckbox");
      await expect(iconBar).toHaveAttribute("aria-checked", "true");
      await iconBar.click();

      await expect(menu(app)).not.toExist();
      await expect(app.$("header").$("aria/Open the icon bar")).toBeDisplayed();
      expect(await app.$("nav").getSize("width")).toBe(48);
      await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();

      await right.$("button=View").click();
      await right.$('[role="menu"]').$("aria/Comments").click();
      await expect(right.$('section[aria-label="Comments"]')).toBeDisplayed();
      await expect(left.$('section[aria-label="Comments"]')).not.toExist();
      await left.$("button=Layout").click();
      await left.$('[role="menu"]').$("aria/Compare below board").click();
      await expect(left.$('section[aria-label="Database"]')).toBeDisplayed();
      await expect(right.$('section[aria-label="Database"]')).not.toExist();

      await app.$(trigger).click();
      await expect(iconBar).toHaveAttribute("aria-checked", "false");
      await iconBar.click();

      await expect(
        app.$("header").$("aria/Collapse the icon bar"),
      ).toBeDisplayed();
      expect(await app.$("nav").getSize("width")).toBe(208);
      await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();
      await expect(right.$('section[aria-label="Comments"]')).toBeDisplayed();
      await expect(left.$('section[aria-label="Database"]')).toBeDisplayed();
    },
  );

  onFiles(
    "opens the menu with the keyboard, shows the shortcuts and the version from Help, and Escape returns the focus to the button",
    async (app) => {
      const help = app.$(trigger);
      await app.execute("arguments[0].focus()", await help.getElement());
      nativeKey("enter");

      await expect(help).toHaveAttribute("aria-expanded", "true");
      const versionLine = entry(app, "Help", `Version ${version}`);
      await expect(versionLine).toBeDisplayed();
      await expect(versionLine).toBeDisabled();
      expect(await listed(app, "Help")).toEqual([
        "Guided tour",
        "Keyboard shortcuts",
        "---",
        `Version ${version}`,
      ]);
      nativeKey("escape");
      await expect(help).toHaveAttribute("aria-expanded", "false");
      await expect(menu(app)).not.toExist();
      await expect(help).toBeFocused();

      nativeKey("enter");
      await expect(menu(app)).toBeFocused();
      // The arrow steps over the three headings: every stop is an entry.
      for (const [name, stop] of [
        ["File", "New board"],
        ["File", "Open…"],
        ["View", "Icon bar"],
        ["View", "Split view"],
        ["Help", "Guided tour"],
        ["Help", "Keyboard shortcuts"],
      ] as const) {
        nativeKey("down");
        await expect(entry(app, name, stop)).toBeFocused();
      }
      nativeKey("enter");

      const reference = app.$('dialog:modal[aria-label="Keyboard shortcuts"]');
      await expect(reference).toBeDisplayed();
      await expect(menu(app)).not.toExist();
      await expect(reference.$("h2=Focused board")).toBeDisplayed();
      await expect(reference.$("dt=Open game data")).toBeDisplayed();
      await expect(reference.$("kbd=F2")).toBeDisplayed();
      nativeKey("escape");
      await expect(reference).not.toExist();
      await expect(help).toBeFocused();
    },
  );

  onFiles(
    "keeps the Application menu and the split control in a narrow window while many tabs scroll",
    async (app) => {
      mkdirSync(screenshots, { recursive: true });
      for (let board = 1; board <= 4; board += 1) await plusButton(app).click();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(4);
      await pairBoards(app);
      await app.setWindowSize(720, 600);
      await app.waitUntil(
        async () => (await inWindow<number>(app, "return innerWidth;")) === 720,
        { timeoutMsg: "The window does not get narrower" },
      );

      expect(
        await inWindow<Record<string, number | boolean>>(
          app,
          `const box = (selector) => document.querySelector(selector).getBoundingClientRect();
          const header = box("header");
          const trigger = box(arguments[0]);
          const split = box('header button[aria-label="Manage split view"]');
          const tabs = document.querySelector("header [role=tablist]");
          return {
            headerTop: header.top,
            headerBottom: header.bottom,
            headerWidth: header.width,
            boardToolsTop: box("main:not([hidden]) > div:has(> output)").top,
            triggerToSplit: split.left - trigger.right,
            splitBeyondWindow: Math.max(0, split.right - innerWidth),
            tabsScroll: tabs.scrollWidth > tabs.clientWidth,
          };`,
          trigger,
        ),
      ).toEqual({
        headerTop: 0,
        headerBottom: 40,
        headerWidth: 720,
        boardToolsTop: 40,
        triggerToSplit: 4,
        splitBeyondWindow: 0,
        tabsScroll: true,
      });
      await expect(app.$('[aria-label="Pane divider"]')).toBeDisplayed();
      await expect(plusButton(app)).toBeDisplayed();

      await app.$(trigger).click();
      expect(await listed(app, "View")).toEqual([
        "Icon bar",
        "---",
        "Single view",
      ]);
      await expect(entry(app, "Help", `Version ${version}`)).toBeDisplayed();
      // The open menu hangs over the page inside the window, and nothing covers its seven entries.
      expect(
        await inWindow<boolean[]>(
          app,
          `return [...document.querySelectorAll('header [role="menu"] button')].map((entry) => {
            const { x, y, width, height } = entry.getBoundingClientRect();
            return entry.contains(document.elementFromPoint(x + width / 2, y + height / 2));
          });`,
        ),
      ).toEqual([true, true, true, true, true, true, true]);
      await app.saveScreenshot(`${screenshots}/app-menus-narrow.png`);
      await app.keys("Escape");
      await expect(menu(app)).not.toExist();
      await expect(app.$(trigger)).toBeFocused();
    },
  );

  onFiles(
    "keeps the selected last tab whole when the window narrows, and a click at the lower edge of a tab selects it",
    async (app) => {
      // How many pixels of the last tab the strip cuts off on either side.
      const lastTab = () =>
        inWindow<{ selected: boolean; cutOff: number; tabsScroll: boolean }>(
          app,
          `const tabs = document.querySelector("header [role=tablist]");
          const last = [...tabs.querySelectorAll("[data-board-tab]")].at(-1);
          const strip = tabs.getBoundingClientRect();
          const tab = last.getBoundingClientRect();
          return {
            selected: last.getAttribute("aria-selected") === "true",
            cutOff: Math.max(0, strip.left - tab.left, tab.right - strip.right),
            tabsScroll: tabs.scrollWidth > tabs.clientWidth,
          };`,
        );

      await resizeUnderPointer(app, 1440, 600);
      for (let board = 1; board <= 5; board += 1) await plusButton(app).click();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(5);
      await expect(boardTabs(app)[4]).toHaveAttribute("aria-selected", "true");
      expect(await lastTab()).toEqual({
        selected: true,
        cutOff: 0,
        tabsScroll: false,
      });

      await resizeUnderPointer(app, 720, 600);
      // The strip can follow the window a frame later.
      await app.waitUntil(async () => (await lastTab()).cutOff === 0, {
        timeout: 2000,
        timeoutMsg: "The selected tab stays outside the strip after resize",
      });
      expect(await lastTab()).toEqual({
        selected: true,
        cutOff: 0,
        tabsScroll: true,
      });

      // nativeClick scrolls its target into view and tries other points, so it would hide both faults.
      for (const place of [3, 4]) {
        const tab = await boardTabs(app)[place]?.getElement();
        if (!tab) throw new Error(`Expected a board tab at place ${place}`);
        const point = await app.execute(
          `const { x, width, bottom } = arguments[0].getBoundingClientRect();
          return [screenX + Math.floor(x + width / 2), screenY + Math.floor(bottom) - 2].join(" ");`,
          tab,
        );
        nativePointer("move", ...String(point).split(" "));
        await app.waitUntil(
          () =>
            app.execute<boolean, [WebdriverIO.Element]>(
              'return arguments[0].matches(":hover")',
              tab,
            ),
          {
            timeout: 2000,
            timeoutMsg: `Something covers the lower edge of the tab at place ${place}`,
          },
        );
        nativePointer("click", "1", "1");
        await expect(tab).toHaveAttribute("aria-selected", "true");
      }
      expect(await lastTab()).toEqual({
        selected: true,
        cutOff: 0,
        tabsScroll: true,
      });
    },
  );

  onFiles(
    "reaches the first tab with the scroll buttons, which show only while the tabs do not fit",
    async (app) => {
      const scrollButton = (side: "left" | "right") =>
        app.$("header").$(`aria/Scroll tabs ${side}`);
      // How many pixels of the tabs the strip hides on each side.
      const hidden = () =>
        inWindow<{ left: number; right: number }>(
          app,
          `const tabs = document.querySelector("header [role=tablist]");
          return {
            left: tabs.scrollLeft,
            right: tabs.scrollWidth - tabs.clientWidth - tabs.scrollLeft,
          };`,
        );

      await resizeUnderPointer(app, 1440, 600);
      for (let board = 1; board <= 5; board += 1) await plusButton(app).click();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(5);
      await expect(scrollButton("left")).not.toExist();
      await expect(scrollButton("right")).not.toExist();

      await resizeUnderPointer(app, 720, 600);
      await expect(scrollButton("right")).toBeDisplayed();
      await app.waitUntil(async () => (await hidden()).right === 0, {
        timeoutMsg: "The selected last tab does not come into view",
      });
      // Each press moves half of the strip, so four pass everything that it hides here.
      for (let press = 1; press <= 4; press += 1)
        await nativeClick(app, scrollButton("left"));
      await app.waitUntil(async () => (await hidden()).left === 0, {
        timeoutMsg: "The left scroll button does not reach the first tab",
      });
      // Scrolling selects no other tab.
      await expect(boardTabs(app)[4]).toHaveAttribute("aria-selected", "true");
      await nativeClick(app, scrollButton("right"));
      await app.waitUntil(async () => (await hidden()).left > 0, {
        timeoutMsg: "The right scroll button does not move the strip",
      });
      await nativeClick(app, scrollButton("left"));
      await app.waitUntil(async () => (await hidden()).left === 0, {
        timeoutMsg: "The left scroll button does not return to the first tab",
      });
      const first = boardTabs(app)[0];
      if (!first) throw new Error("Expected a first board tab");
      await nativeClick(app, first);
      await expect(first).toHaveAttribute("aria-selected", "true");
      await nativeClick(
        app,
        app.$(
          'header [data-board-tab][aria-selected="true"] + [aria-label^="Close "]',
        ),
      );
      await expect(boardTabs(app)).toBeElementsArrayOfSize(4);

      await resizeUnderPointer(app, 1440, 600);
      await expect(scrollButton("left")).not.toExist();
      await expect(scrollButton("right")).not.toExist();
    },
  );

  onFiles(
    "hides the scroll buttons when pairing two tabs frees just enough space",
    async (app) => {
      // Five separate tabs need 816 px. A pair removes one 4 px gap and fits in 814 px.
      await resizeUnderPointer(app, 1150, 600);
      for (let board = 1; board <= 5; board += 1) await plusButton(app).click();
      await expect(boardTabs(app)).toBeElementsArrayOfSize(5);
      const left = app.$("header").$("aria/Scroll tabs left");
      await expect(left).toBeDisplayed();
      await pairBoards(app);
      await expect(boardTabs(app)).toBeElementsArrayOfSize(5);
      await expect(left).not.toExist();
      await expect(app.$("header").$("aria/Scroll tabs right")).not.toExist();
    },
  );
});
