import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import {
  clickAt,
  drawnBoard,
  fromMiddleOfBoard,
  startPositionWithWhiteAtBottom,
} from "./board";
import { withDesktopApp } from "./desktop-session";
import { nativeKey } from "./native-key";
import { removeFolder } from "./remove-folder";
import { inWindow, rectangleOf, tile } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

// A release changes only the version line of the root manifest, so the expected value comes
// from there and not from a literal.
const manifest = readFileSync(
  new URL("../../../../Cargo.toml", import.meta.url),
  "utf8",
);
const version = /\[workspace\.package\][^[]*?^version = "([^"]+)"$/m.exec(
  manifest,
)?.[1];
if (version === undefined) {
  throw new Error("[workspace.package] of the root manifest sets no version");
}

// An entry and the toggle are found by the name that assistive technology reads, because a
// collapsed entry shows no text.
const toggle = (name: string) => browser.$("header").$(`aria/${name}`);
const entry = (name: string) => browser.$("nav").$(`aria/${name}`);
const entryNamesAreDisplayed = () =>
  browser.$$("nav button span").map((name) => name.isDisplayed());
const currentEntries = () =>
  browser
    .$$('nav button[aria-current="page"]')
    .map((button) => button.getComputedLabel());
const heading = () => browser.$("main:not([hidden])").$("h1");

const pageTab = () =>
  browser.$('header [role="tablist"] > :first-child [role="tab"]');
const tabs = () =>
  browser.$$('header [role="tablist"] [role="tab"][data-board-tab]');
const tab = (positionFromLeft: number) =>
  browser.$(
    `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab])) [role="tab"]`,
  );
const closeButton = (positionFromLeft: number) =>
  browser
    .$(
      `header [role="tablist"] > :nth-child(${positionFromLeft} of :has(> [data-board-tab]))`,
    )
    .$("aria/Close New game");
const plusButton = () => browser.$("header").$("aria/New board");

const turnButton = () =>
  browser.$("main:not([hidden])").$("aria/Turn the board");

async function openTabAndWait() {
  const tabsBefore = await tabs().length;
  await plusButton().click();
  await expect(tabs()).toBeElementsArrayOfSize(tabsBefore + 1);
}

const shown = async () => ({
  headings: await browser
    .$$("main:not([hidden]) h1")
    .map((heading) => heading.getText()),
  boards: await browser.$$("main[data-game] cg-board").length,
  currentEntries: await currentEntries(),
  tabsAreSelected: await tabs().map(
    async (tab) => (await tab.getAttribute("aria-selected")) === "true",
  ),
});

const startPositionWithBlackAtBottom = [
  "RNBKQBNR",
  "PPPPPPPP",
  "........",
  "........",
  "........",
  "........",
  "pppppppp",
  "rnbkqbnr",
];

const drawnCoordinates = () =>
  browser.execute(`
    const inDrawnOrder = (kind, axis) =>
      [...document.querySelectorAll("main coords." + kind + " coord")]
        .sort((one, other) => one.getBoundingClientRect()[axis] - other.getBoundingClientRect()[axis])
        .map((coordinate) => coordinate.textContent)
        .join("");
    return { fromLeft: inDrawnOrder("files", "x"), fromTop: inDrawnOrder("ranks", "y") };
  `);

type BottomSide = "white" | "black";

const offsetFromMiddleOfBoard = (square: string, bottomSide: BottomSide) =>
  fromMiddleOfBoard(square, browser, bottomSide);

async function clickSquare(square: string, bottomSide: BottomSide = "white") {
  await clickAt(
    browser.$("main[data-game] cg-board"),
    await offsetFromMiddleOfBoard(square, bottomSide),
  );
}

async function dragPiece(
  from: string,
  to: string,
  bottomSide: BottomSide = "white",
) {
  const board = browser.$("main[data-game] cg-board");
  await browser
    .action("pointer")
    .move({
      origin: board,
      ...(await offsetFromMiddleOfBoard(from, bottomSide)),
    })
    .down()
    .move({
      origin: board,
      ...(await offsetFromMiddleOfBoard(to, bottomSide)),
      duration: 100,
    })
    .up()
    .perform();
}

async function playMoves(moves: string, bottomSide: BottomSide = "white") {
  const writtenMoves = () =>
    browser.$$("main section[aria-label=Notation] ol li").length;
  let expectedMoves = await writtenMoves();
  for (const move of moves.split(" ")) {
    await clickSquare(move.slice(0, 2), bottomSide);
    await clickSquare(move.slice(2), bottomSide);
    expectedMoves += 1;
    // The other side can move only after the answer of Rust, and the written move shows it.
    await browser.waitUntil(
      async () => (await writtenMoves()) === expectedMoves,
      { interval: 10, timeoutMsg: `the notation did not get the move ${move}` },
    );
  }
}

const readNotation = `
  const notationText = (currentInBrackets) => {
    const texts = document.createTreeWalker(document.querySelector("main section[aria-label=Notation] ol"), NodeFilter.SHOW_TEXT);
    const parts = [];
    while (texts.nextNode()) {
      const text = texts.currentNode.textContent;
      const isCurrent = texts.currentNode.parentElement.hasAttribute("aria-current");
      parts.push(currentInBrackets && isCurrent ? "[" + text + "]" : text);
    }
    return parts.join(" ").replaceAll("( ", "(").replaceAll(" )", ")");
  };
`;
const markedNotation = () =>
  browser.execute(`${readNotation} return notationText(true);`);
const moveInNotation = (name: string) =>
  browser.$("main section[aria-label=Notation]").$(`aria/${name}`);

// A mark of the board counts only while it is drawn, because the board component keeps the
// element of a mark that is gone.
const game = (squares: string, bottomSide: BottomSide = "white") =>
  browser.execute(`
    ${readNotation}
    const board = document.querySelector("main[data-game] cg-board").getBoundingClientRect();
    const squareOf = (element) => {
      const { x, y } = element.getBoundingClientRect();
      const fromLeft = Math.round((x - board.x) / (board.width / 8));
      const fromTop = Math.round((y - board.y) / (board.height / 8));
      return ${bottomSide === "white"}
        ? "abcdefgh"[fromLeft] + (8 - fromTop)
        : "hgfedcba"[fromLeft] + (fromTop + 1);
    };
    const letters = { pawn: "p", knight: "n", bishop: "b", rook: "r", queen: "q", king: "k" };
    const pieces = Object.fromEntries("${squares}".split(" ").map((square) => [square, "."]));
    for (const piece of document.querySelectorAll("main[data-game] cg-board piece")) {
      const letter = letters[piece.classList[1]];
      const square = squareOf(piece);
      if (square in pieces) {
        pieces[square] = piece.classList[0] === "white" ? letter.toUpperCase() : letter;
      }
    }
    const marked = (mark) =>
      [...document.querySelectorAll("main[data-game] cg-board square." + mark)]
        .filter((square) => square.getBoundingClientRect().width > 0)
        .map(squareOf)
        .sort()
        .join(" ");
    return {
      pieces,
      lastMove: marked("last-move"),
      targets: marked("move-dest"),
      selected: marked("selected"),
      check: marked("check"),
      notation: notationText(false),
      currentMoves: [...document.querySelectorAll("main section[aria-label=Notation] [aria-current]")].map(
        (move) => move.textContent,
      ),
    };
  `);

async function expectSoon(read: () => Promise<unknown>, expected: unknown) {
  const giveUpAt = Date.now() + 3000;
  while (!isDeepStrictEqual(await read(), expected) && Date.now() < giveUpAt) {
    await browser.pause(50);
  }
  expect(await read()).toEqual(expected);
}

/** Saves a picture of the window and returns its size in pixels. */
async function screenshot(name: string) {
  const picture = await browser.saveScreenshot(`${screenshots}/${name}.png`);
  // A PNG file holds its width and its height at these two places.
  return { width: picture.readUInt32BE(16), height: picture.readUInt32BE(20) };
}

describe("the window", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    mkdirSync(screenshots, { recursive: true });
  });

  it("opens with the top bar, the icon bar, and the Files page", async () => {
    await expect(browser.$("header > div:first-child")).toHaveText("zobrist");
    await expect(pageTab()).toHaveAttribute("aria-label", "Files");
    await expect(pageTab()).toHaveText("Files");
    await expect(pageTab()).not.toHaveAttribute("data-preview");
    await expect(heading()).toHaveText("Files");
    const actions = browser.$(
      'main:not([hidden]) [role="toolbar"][aria-label="Files"]',
    );
    await expect(actions.$("button=Open")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(actions.$("button=New")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await expect(actions.$('[role="menu"]')).not.toExist();
    await expect(
      browser.$('nav [aria-label="Home"], nav [aria-label="Databases"]'),
    ).not.toExist();
    expect(
      await browser.$$("nav button").map((button) => button.getText()),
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
    expect(await entryNamesAreDisplayed()).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(
      await browser.execute(`
        const [, lower] = document.querySelectorAll("nav > div");
        return [...lower.querySelectorAll("button")].map((button) => button.textContent);
      `),
    ).toEqual(["Feedback", "Assistant", "User", "Settings"]);
    expect(await currentEntries()).toEqual(["Files"]);
    expect(await tabs().length).toBe(0);
    await expect(pageTab()).toHaveAttribute("aria-selected", "true");
    expect(await pageTab().getLocation("x")).toBe(208 + 8);
    expect(await plusButton().getLocation("x")).toBe(
      208 + 8 + (await pageTab().getSize("width")) + 4,
    );

    expect(await screenshot("home")).toEqual({ width: 1280, height: 800 });
  });

  it("draws its text with a font that ships with the app", async () => {
    // The test code has no types of the window, so the script is a string.
    // A source that starts with a path has no host, so it is a file of the app.
    const fonts = await browser.execute(`
      return document.fonts.ready.then((faces) => ({
        loadedFamilies: [...faces]
          .filter((face) => face.status === "loaded")
          .map((face) => face.family),
        sourcesOutsideTheApp: [...document.styleSheets]
          .flatMap((sheet) => [...sheet.cssRules])
          .filter((rule) => rule instanceof CSSFontFaceRule)
          .map((rule) => rule.style.getPropertyValue("src"))
          .filter((source) => !source.startsWith('url("/assets/')),
      }));
    `);

    expect(fonts).toEqual({
      loadedFamilies: ["Inter Variable"],
      sourcesOutsideTheApp: [],
    });
  });

  it("returns from Events to Files and opens and dismisses the Files menu with the keyboard", async () => {
    await entry("Events").click();
    await expect(heading()).toHaveText("Events");
    await expect(pageTab()).toHaveAttribute("aria-label", "Events");
    await entry("Files").click();
    await expect(heading()).toHaveText("Files");
    expect(await currentEntries()).toEqual(["Files"]);
    const actions = browser.$('main:not([hidden]) [role="toolbar"]');
    const open = actions.$("button=Open");
    await browser.execute(
      'document.querySelector("main:not([hidden]) [role=toolbar] button").focus()',
    );
    await expect(open).toBeFocused();
    nativeKey("enter");
    await expect(open).toHaveAttribute("aria-expanded", "true");
    await expect(actions.$("button=Recent files & boards")).toBeDisplayed();
    await expect(actions.$("button=Paste PGN…")).toBeDisplayed();
    nativeKey("escape");
    await expect(open).toHaveAttribute("aria-expanded", "false");
    await expect(open).toBeFocused();
    await expect(actions.$('[role="menu"]')).not.toExist();
    nativeKey("enter");
    await expect(actions.$('[role="menu"]')).toBeFocused();
    nativeKey("tab");
    await expect(actions.$("button=New")).toBeFocused();
    await expect(actions.$('[role="menu"]')).not.toExist();
  });

  for (const name of [
    "Events",
    "Engines",
    "Opening repertoire",
    "My games",
    "Tactics",
    "Feedback",
    "User",
    "Settings",
    "Files",
  ]) {
    it(`shows the page ${name} after a click on its entry`, async () => {
      await entry(name).click();

      await expect(heading()).toHaveText(name);
      expect(await currentEntries()).toEqual([name]);

      await expect(pageTab()).toHaveAttribute("aria-label", name);
      await expect(pageTab()).toHaveText(name);
      await expect(pageTab()).toHaveAttribute("title", `${name} · Preview`);
      await expect(pageTab()).toHaveAttribute("aria-selected", "true");
      await expect(browser.$$('header [role="tab"]')).toBeElementsArrayOfSize(
        1,
      );
      if (name === "Events") {
        const events = browser.$('main[data-section="Events"]:not([hidden])');
        for (const control of [
          'button[aria-label="Live"]',
          'button[aria-label="Past week"]',
          'input[aria-label="Event, player or opening"]',
        ])
          await expect(events.$(control)).toBeDisplayed();
      }
    });
  }

  const feedback = (control: string) =>
    browser.$("main:not([hidden])").$(control);
  const feedbackMessage = () => feedback("textarea:not([readonly])");
  const feedbackPreview = () => feedback("textarea[readonly]");
  const feedbackDetails = () => feedback('input[type="checkbox"]');
  const copyFeedback = () => feedback("button=Copy feedback");
  const feedbackStatus = () => feedback('[role="status"]');
  const feedbackAlert = () => feedback('[role="alert"]');
  const versionDetails = `\n\nTechnical details\nApp: Zobrist desktop\nVersion: ${version}`;

  // WebKit lets a page write to the clipboard only after a real key or click.
  async function pressCopyFeedback() {
    await expect(copyFeedback()).toBeEnabled();
    await browser.execute(
      "arguments[0].focus()",
      await copyFeedback().getElement(),
    );
    await expect(copyFeedback()).toBeFocused();
    nativeKey("enter");
  }

  async function pasteOverFeedback() {
    await browser.execute(
      "arguments[0].focus(); arguments[0].select()",
      await feedbackMessage().getElement(),
    );
    await expect(feedbackMessage()).toBeFocused();
    nativeKey("paste");
  }

  it("previews feedback on its own page with and without technical details and returns to it from User", async () => {
    await entry("Feedback").click();
    await expect(heading()).toHaveText("Feedback");
    await expect(feedback("h2")).toHaveText("Beta feedback");
    await expect(feedback("p=Coming soon")).not.toExist();
    await expect(pageTab()).toHaveAttribute("aria-label", "Feedback");
    await expect(pageTab()).toHaveText("Feedback");
    await expect(pageTab()).toHaveAttribute("aria-selected", "true");
    expect(await currentEntries()).toEqual(["Feedback"]);
    await expect(entry("Feedback").$("svg.lucide-info")).toBeDisplayed();
    await expect(entry("User").$("svg.lucide-info")).not.toExist();

    await expect(feedbackMessage()).toHaveValue("");
    await expect(feedbackPreview()).toHaveValue("");
    await expect(feedbackDetails()).not.toBeSelected();
    await expect(copyFeedback()).toBeDisabled();
    await feedbackMessage().setValue("Example message.");
    await expect(feedbackPreview()).toHaveValue("Example message.");
    await expect(copyFeedback()).toBeEnabled();
    await feedbackDetails().click();
    await expect(feedbackDetails()).toBeSelected();
    await expect(feedbackPreview()).toHaveValue(
      `Example message.${versionDetails}`,
    );
    expect(await screenshot("feedback")).toEqual({ width: 1280, height: 800 });
    await feedbackDetails().click();
    await expect(feedbackDetails()).not.toBeSelected();
    await expect(feedbackPreview()).toHaveValue("Example message.");
    expect(
      await browser.execute(`
        const page = document.querySelector("main:not([hidden])");
        page.style.width = "320px";
        const overflow = page.scrollWidth - page.clientWidth;
        page.style.width = "";
        return overflow;
      `),
    ).toBe(0);

    await entry("User").click();
    await expect(heading()).toHaveText("User");
    await expect(pageTab()).toHaveAttribute("aria-label", "User");
    expect(await currentEntries()).toEqual(["User"]);
    await expect(copyFeedback()).not.toExist();

    await entry("Feedback").click();
    await expect(heading()).toHaveText("Feedback");
    await expect(feedbackMessage()).toHaveValue("Example message.");
    await expect(pageTab()).toHaveAttribute("aria-label", "Feedback");
    await expect(pageTab()).toHaveText("Feedback");
    expect(await currentEntries()).toEqual(["Feedback"]);
    await expect(browser.$$('header [role="tab"]')).toBeElementsArrayOfSize(1);
  });

  it("copies the exact feedback preview and leaves it selected when the clipboard refuses", async () => {
    await entry("Feedback").click();
    await expect(heading()).toHaveText("Feedback");
    await feedbackMessage().setValue("First example.");
    await feedbackDetails().click();
    const report = `First example.${versionDetails}`;
    await expect(feedbackPreview()).toHaveValue(report);
    await pressCopyFeedback();
    await expect(feedbackStatus()).toHaveText(
      "Copied to your clipboard. Paste it where you want to share it.",
    );
    await expect(feedbackAlert()).not.toExist();

    await pasteOverFeedback();
    await expect(feedbackMessage()).toHaveValue(report);
    await expect(feedbackStatus()).toHaveText("");
    await feedbackDetails().click();
    await expect(feedbackDetails()).not.toBeSelected();
    await expect(feedbackPreview()).toHaveValue(report);

    await feedbackMessage().setValue("Second example.");
    await expect(feedbackPreview()).toHaveValue("Second example.");
    await browser.execute(`
      Object.defineProperty(navigator.clipboard, "write", {
        configurable: true,
        value: () => Promise.reject(new DOMException("Denied", "NotAllowedError")),
      });
    `);
    try {
      await pressCopyFeedback();
      await expect(feedbackAlert()).toHaveText(
        "Could not copy your feedback to the clipboard. The preview is selected. Copy it with your usual keyboard shortcut.",
      );
      await expect(feedbackStatus()).toHaveText("");
      await expect(feedbackPreview()).toBeFocused();
      expect(
        await browser.execute(
          `
          const preview = arguments[0];
          preview.addEventListener("copy", () => { preview.dataset.copied = "true"; }, { once: true });
          return preview.value.slice(preview.selectionStart, preview.selectionEnd);
        `,
          await feedbackPreview().getElement(),
        ),
      ).toBe("Second example.");
      nativeKey("copy-selection");
      await expect(feedbackPreview()).toHaveAttribute("data-copied", "true");
    } finally {
      await browser.execute(`
        delete navigator.clipboard.write;
        delete document.querySelector("main:not([hidden]) textarea[readonly]")?.dataset.copied;
      `);
    }

    await feedbackMessage().setValue("Replace this.");
    await expect(feedbackAlert()).not.toExist();
    await pasteOverFeedback();
    await expect(feedbackMessage()).toHaveValue("Second example.");

    await feedbackMessage().setValue(" ");
    await expect(feedbackPreview()).toHaveValue("");
    await expect(copyFeedback()).toBeDisabled();
  });

  it("gives Feedback and User the title row that Settings has", async () => {
    const rows = [];
    for (const page of ["Settings", "Feedback", "User"]) {
      await entry(page).click();
      await expect(heading()).toHaveText(page);
      rows.push({
        page,
        top:
          (await heading().getLocation("y")) -
          (await browser.$("main:not([hidden])").getLocation("y")),
        height: await heading().getSize("height"),
      });
    }
    expect(rows).toEqual([
      { page: "Settings", top: 0, height: 34 },
      { page: "Feedback", top: 0, height: 34 },
      { page: "User", top: 0, height: 34 },
    ]);
  });

  it("keeps User inside its page when the window is narrow beside the sidebar", async () => {
    await entry("User").click();
    await expect(heading()).toHaveText("User");
    try {
      await browser.setWindowSize(415, 720);
      const page = () =>
        inWindow<{ width: number; left: number; scrollsSideways: boolean }>(
          browser,
          `
          const page = document.querySelector("main:not([hidden])");
          const edge = page.getBoundingClientRect();
          return {
            width: page.clientWidth,
            left: Math.min(
              ...[...page.querySelectorAll("section, section *, h2, p")]
                .filter((element) => element.getClientRects().length > 0)
                .map((element) => element.getBoundingClientRect().left - edge.left),
            ),
            scrollsSideways: page.scrollWidth > page.clientWidth,
          };
        `,
        );
      await expectSoon(async () => (await page()).width < 214, true);
      const { left, scrollsSideways } = await page();
      expect({ left, scrollsSideways }).toEqual({
        left: 4,
        scrollsSideways: false,
      });
    } finally {
      await browser.setWindowSize(1280, 800);
      await expectSoon(
        () => browser.execute("return [innerWidth, innerHeight]"),
        [1280, 800],
      );
    }
  });

  it("offers a Lichess connection while Chess.com is under construction and Zobrist sign-in is unavailable", async () => {
    await entry("User").click();
    await expectSoon(
      () => browser.$$("main:not([hidden]) h2").map((title) => title.getText()),
      ["Zobrist account", "Connected accounts", "On this device"],
    );
    await expect(
      browser.$('section[aria-labelledby="this-device"]'),
    ).toHaveText(expect.stringContaining("Local profile"));
    const zobrist = browser.$('section[aria-labelledby="zobrist-account"]');
    await expectSoon(
      () =>
        zobrist.$$("button").map(async (button) => ({
          name: await button.getText(),
          enabled: await button.isEnabled(),
        })),
      [
        { name: "Sign in with Google", enabled: false },
        { name: "Sign in with Apple", enabled: false },
        { name: "Sign in with email", enabled: false },
      ],
    );
    const accounts = browser.$('section[aria-labelledby="chess-accounts"]');
    await expect(accounts.$("span=Lichess")).toBeDisplayed();
    await expect(accounts.$("svg.lucide-chess-knight")).toBeDisplayed();
    await expect(accounts.$("button=Connect")).toBeEnabled();
    await expect(accounts.$("span=Chess.com")).toBeDisplayed();
    await expect(accounts.$("svg.lucide-globe")).toBeDisplayed();
    await expect(accounts.$("small=Under construction")).toBeDisplayed();
    await expect(accounts.$$("form, input")).toBeElementsArrayOfSize(0);
    expect(
      await accounts.$$("button").map((button) => button.getText()),
    ).toEqual(["Connect"]);
    expect(await screenshot("user")).toEqual({ width: 1280, height: 800 });
    await expect(heading()).toHaveText("User");
  });

  it("says what a connected Lichess account is for and reaches Disconnect with the keyboard", async () => {
    const { ZOBRIST_TEST_DATA: data } = process.env;
    if (!data) throw new Error("The window test needs its own data directory.");
    const accounts = join(
      data,
      "io.github.echo8134.zobrist.nightly",
      "accounts.json",
    );
    await entry("Files").click();
    writeFileSync(
      accounts,
      JSON.stringify({
        lichess: {
          id: "rookexample",
          username: "RookExample",
          token: "fixture-only-grant",
        },
      }),
      { flag: "wx", mode: 0o600 },
    );
    try {
      await entry("User").click();
      const lichess = browser.$('section[aria-labelledby="chess-accounts"]');
      const disconnect = lichess.$("button=Disconnect");
      await expect(lichess).toHaveText(
        expect.stringContaining("Connected as RookExample"),
      );
      await expect(lichess).toHaveText(
        expect.stringContaining(
          "Import your studies in Files. In My games, import your public games or download them as a PGN.",
        ),
      );
      await expect(lichess.$("form")).not.toExist();
      await browser.execute(
        `document.querySelector('nav [aria-label="Settings"]').focus()`,
      );
      nativeKey("tab");
      await expect(disconnect).toBeFocused();
    } finally {
      rmSync(accounts);
    }
  });

  it("shows on Settings the version that Rust answered", async () => {
    await entry("Settings").click();
    await browser.$("main:not([hidden])").$("button=About").click();

    await expect(
      browser.$("main:not([hidden])").$('section[aria-label="About"]').$("p"),
    ).toHaveText(`zobrist ${version}`);

    expect(await screenshot("settings")).toEqual({ width: 1280, height: 800 });
  });

  it("collapses the icon bar to a strip of icons", async () => {
    await toggle("Collapse the icon bar").click();

    await expect(browser.$("header > div:first-child")).toHaveText("");
    await expect(pageTab()).toHaveAttribute("aria-label", "Settings");
    await expect(pageTab()).toHaveText("Settings");
    expect(
      await browser.$$("nav button").map((button) => button.getComputedLabel()),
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
    expect(await entryNamesAreDisplayed()).toEqual([
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(await browser.$("nav").getSize("width")).toBe(48);
    expect(await currentEntries()).toEqual(["Settings"]);
  });

  it("opens Feedback from its icon in the collapsed bar with the keyboard", async () => {
    await expect(entry("Feedback")).toHaveAttribute("title", "Feedback");
    expect(await entry("Feedback").getComputedLabel()).toBe("Feedback");
    await expect(entry("Feedback").$("svg.lucide-info")).toBeDisplayed();
    await browser.execute(
      `document.querySelector('nav [aria-label="Feedback"]').focus()`,
    );
    await expect(entry("Feedback")).toBeFocused();
    nativeKey("enter");

    await expect(heading()).toHaveText("Feedback");
    await expect(feedbackMessage()).toBeDisplayed();
    await expect(copyFeedback()).toBeDisabled();
    await browser.execute(
      "arguments[0].focus()",
      await feedbackMessage().getElement(),
    );
    await expect(feedbackMessage()).toBeFocused();
    nativeKey("tab");
    await expect(feedbackDetails()).toBeFocused();
    nativeKey("tab");
    await expect(feedbackPreview()).toBeFocused();
    nativeKey("shift-tab");
    await expect(feedbackDetails()).toBeFocused();
    await expect(pageTab()).toHaveAttribute("aria-label", "Feedback");
    await expect(pageTab()).toHaveText("Feedback");
    expect(await currentEntries()).toEqual(["Feedback"]);
  });

  it("shows pages after clicks on their icons in the collapsed bar", async () => {
    for (const name of ["Files", "User", "Events"]) {
      await entry(name).click();

      await expect(heading()).toHaveText(name);
      expect(await currentEntries()).toEqual([name]);
    }

    expect(await screenshot("collapsed")).toEqual({ width: 1280, height: 800 });
  });

  it("opens the icon bar again and keeps the current page", async () => {
    await toggle("Open the icon bar").click();

    await expect(browser.$("header > div:first-child")).toHaveText("zobrist");
    await expect(pageTab()).toHaveAttribute("aria-label", "Events");
    await expect(pageTab()).toHaveText("Events");
    expect(await entryNamesAreDisplayed()).toEqual([
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(await browser.$("nav").getSize("width")).toBe(208);
    expect(await currentEntries()).toEqual(["Events"]);
  });

  it("opens a tab after each click on the plus button", async () => {
    await openTabAndWait();

    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true],
    });

    await openTabAndWait();

    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [false, true],
    });
    expect(await tabs().map((tab) => tab.getComputedLabel())).toEqual([
      "New game",
      "New game",
    ]);
    expect(await tab(1).getSize()).toEqual({ width: 160, height: 28 });
    expect(await tab(1).getLocation("x")).toBe(
      208 + 8 + (await pageTab().getSize("width")) + 4,
    );
    expect(await tab(2).getLocation("x")).toBe(
      208 + 8 + (await pageTab().getSize("width")) + 4 + 160 + 4,
    );
    expect(await plusButton().getLocation("x")).toBe(
      208 + 8 + (await pageTab().getSize("width")) + 4 + 2 * (160 + 4),
    );

    expect(await screenshot("tabs")).toEqual({ width: 1280, height: 800 });
  });

  it("shows a board in the start position in a tab", async () => {
    expect(await browser.$$("main[data-game] cg-board piece").length).toBe(32);
    expect(await drawnBoard()).toEqual(startPositionWithWhiteAtBottom);
    expect(await drawnCoordinates()).toEqual({
      fromLeft: "abcdefgh",
      fromTop: "87654321",
    });
  });

  it("lays out the board, the turn button below it, and the empty notation area", async () => {
    const notation = tile("Notation");
    expect(await notation.getSize("width")).toBe(569);
    expect(await notation.getLocation("x")).toBe(705);
    expect(await notation.$("ol").getText()).toBe("");

    expect(await rectangleOf("main[data-game] cg-board")).toEqual({
      x: 244.5,
      y: 228,
      width: 424,
      height: 424,
    });
    expect(await turnButton().getSize()).toEqual({ width: 28, height: 28 });
    expect(await turnButton().getLocation()).toEqual({ x: 526.5, y: 652 });

    expect(await screenshot("board")).toEqual({ width: 1280, height: 800 });
  });

  it("turns the board of the shown tab and of no other tab", async () => {
    await turnButton().click();

    expect(await drawnBoard()).toEqual(startPositionWithBlackAtBottom);
    expect(await drawnCoordinates()).toEqual({
      fromLeft: "hgfedcba",
      fromTop: "12345678",
    });

    await tab(1).click();

    expect(await drawnBoard()).toEqual(startPositionWithWhiteAtBottom);

    await tab(2).click();

    expect(await drawnBoard()).toEqual(startPositionWithBlackAtBottom);

    await turnButton().click();

    expect(await drawnBoard()).toEqual(startPositionWithWhiteAtBottom);
    expect(await drawnCoordinates()).toEqual({
      fromLeft: "abcdefgh",
      fromTop: "87654321",
    });
  });

  it("leaves a dragged piece on its square", async () => {
    await browser
      .$("main[data-game] cg-board piece.white.king")
      .dragAndDrop({ x: 0, y: -2 * (424 / 8) });

    await expectSoon(drawnBoard, startPositionWithWhiteAtBottom);
  });

  it("fits the board to the size of the window", async () => {
    const board = browser.$("main[data-game] cg-board");
    try {
      await browser.setWindowSize(900, 600);

      await expect(board).toHaveSize({ width: 248, height: 248 });
      expect(await tile("Notation").getSize("width")).toBe(364);
      expect(await drawnBoard()).toEqual(startPositionWithWhiteAtBottom);
    } finally {
      await browser.setWindowSize(1280, 800);
    }

    await expect(board).toHaveSize({ width: 424, height: 424 });
    expect(await tile("Notation").getSize("width")).toBe(569);
  });

  it("shows a page again after a click on its entry and keeps the tabs", async () => {
    await entry("Files").click();

    expect(await shown()).toEqual({
      headings: ["Files"],
      boards: 0,
      currentEntries: ["Files"],
      tabsAreSelected: [false, false],
    });
  });

  it("shows a tab again after a click on it", async () => {
    await tab(1).click();

    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true, false],
    });
  });

  it("closes the shown tab and shows the next tab, and the page after the last tab", async () => {
    await closeButton(1).click();

    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true],
    });

    await closeButton(1).click();

    expect(await shown()).toEqual({
      headings: ["Files"],
      boards: 0,
      currentEntries: ["Files"],
      tabsAreSelected: [],
    });
  });

  it("keeps the page shown when a tab closes", async () => {
    await openTabAndWait();
    await entry("Files").click();
    await closeButton(1).click();

    expect(await shown()).toEqual({
      headings: ["Files"],
      boards: 0,
      currentEntries: ["Files"],
      tabsAreSelected: [],
    });
  });

  it("keeps the shown tab when another tab closes", async () => {
    await openTabAndWait();
    await openTabAndWait();
    await openTabAndWait();
    await closeButton(1).click();

    expect((await shown()).tabsAreSelected).toEqual([false, true]);
  });

  it("shows the tab at the right of a closed tab, and without one the tab at its left", async () => {
    await openTabAndWait();
    await tab(2).click();
    expect((await shown()).tabsAreSelected).toEqual([false, true, false]);

    await closeButton(2).click();

    expect((await shown()).tabsAreSelected).toEqual([false, true]);

    await closeButton(2).click();

    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true],
    });
  });

  it("keeps the tabs over the area when the icon bar collapses", async () => {
    await toggle("Collapse the icon bar").click();

    expect(await tab(1).getLocation("x")).toBe(
      48 + 8 + (await pageTab().getSize("width")) + 4,
    );
    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true],
    });
  });

  it("opens, shows, and closes tabs while the icon bar is collapsed", async () => {
    await openTabAndWait();
    expect((await shown()).tabsAreSelected).toEqual([false, true]);

    await entry("Files").click();
    expect(await shown()).toEqual({
      headings: ["Files"],
      boards: 0,
      currentEntries: ["Files"],
      tabsAreSelected: [false, false],
    });

    await tab(1).click();
    expect(await shown()).toEqual({
      headings: [],
      boards: 1,
      currentEntries: [],
      tabsAreSelected: [true, false],
    });

    await closeButton(1).click();
    expect((await shown()).tabsAreSelected).toEqual([true]);

    await closeButton(1).click();
    expect(await shown()).toEqual({
      headings: ["Files"],
      boards: 0,
      currentEntries: ["Files"],
      tabsAreSelected: [],
    });
    expect(await plusButton().getLocation("x")).toBe(
      48 + 8 + (await pageTab().getSize("width")) + 4,
    );
  });

  it("moves a piece by dragging and by two clicks, and writes the moves", async () => {
    await toggle("Open the icon bar").click();
    await openTabAndWait();

    await dragPiece("e2", "e4");

    await expectSoon(() => game("e2 e4"), {
      pieces: { e2: ".", e4: "P" },
      lastMove: "e2 e4",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4",
      currentMoves: ["e4"],
    });

    await clickSquare("e7");

    await expectSoon(() => game("e7 e5"), {
      pieces: { e7: "p", e5: "." },
      lastMove: "e2 e4",
      targets: "e5 e6",
      selected: "e7",
      check: "",
      notation: "1. e4",
      currentMoves: ["e4"],
    });

    await clickSquare("e5");

    await expectSoon(() => game("e7 e5"), {
      pieces: { e7: ".", e5: "p" },
      lastMove: "e5 e7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5",
      currentMoves: ["e5"],
    });
  });

  it("puts a piece back after a move that is not legal", async () => {
    await dragPiece("g1", "g3");

    await expectSoon(() => game("g1 g3"), {
      pieces: { g1: "N", g3: "." },
      lastMove: "e5 e7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5",
      currentMoves: ["e5"],
    });
  });

  it("lets only the side to move pick up a piece", async () => {
    await clickSquare("d7");

    expect(await game("d7")).toEqual({
      pieces: { d7: "p" },
      lastMove: "e5 e7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5",
      currentMoves: ["e5"],
    });
  });

  it("writes the main line with its move numbers and marks the last move", async () => {
    await playMoves("g1f3");

    await expectSoon(() => game("g1 f3"), {
      pieces: { g1: ".", f3: "N" },
      lastMove: "f3 g1",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3",
      currentMoves: ["Nf3"],
    });
    await expect(
      browser.$$("main[data-game] cg-board piece.anim"),
    ).toBeElementsArrayOfSize(0);
    expect(await screenshot("moves")).toEqual({ width: 1280, height: 800 });
  });

  it("castles when the king goes two squares", async () => {
    await playMoves("b8c6 f1c4 f8c5");

    await dragPiece("e1", "g1");

    await expectSoon(() => game("e1 f1 g1 h1"), {
      pieces: { e1: ".", f1: "R", g1: "K", h1: "." },
      lastMove: "e1 g1",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O",
      currentMoves: ["O-O"],
    });
  });

  it("takes a pawn in passing", async () => {
    await openTabAndWait();
    await playMoves("e2e4 a7a6 e4e5 d7d5 e5d6");

    await expectSoon(() => game("e5 d5 d6"), {
      pieces: { e5: ".", d5: ".", d6: "P" },
      lastMove: "d6 e5",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 a6 2. e5 d5 3. exd6",
      currentMoves: ["exd6"],
    });
  });

  it("asks for the piece of a pawn that reaches the last row", async () => {
    await openTabAndWait();
    await playMoves("h2h4 g7g5 h4g5 h7h6 g5h6 a7a6 h6h7 a6a5");
    const beforeThePromotion = {
      pieces: { h7: "P", g8: "n" },
      lastMove: "a5 a6",
      targets: "",
      selected: "",
      check: "",
      notation: "1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. h7 a5",
      currentMoves: ["a5"],
    };
    const chooser = () =>
      browser.$('main section[aria-label="Board"] fieldset');
    const choices = () =>
      chooser()
        .$$("button")
        .map((button) => button.getComputedLabel());

    await dragPiece("h7", "g8");

    await expect(chooser()).toBeDisplayed();
    expect(await chooser().getComputedRole()).toBe("group");
    expect(await choices()).toEqual(["Queen", "Knight", "Rook", "Bishop"]);
    expect(await chooser().getSize()).toEqual({ width: 53, height: 4 * 53 });
    expect(
      await rectangleOf('main section[aria-label="Board"] fieldset'),
    ).toEqual({
      x: 244.5 + 6 * 53,
      y: 228,
      width: 53,
      height: 4 * 53,
    });
    expect(await chooser().$("aria/Queen").getLocation("y")).toBeLessThan(
      await chooser().$("aria/Bishop").getLocation("y"),
    );

    await browser.keys("Escape");

    await expect(chooser()).not.toBeExisting();
    await expectSoon(() => game("h7 g8"), beforeThePromotion);

    await dragPiece("h7", "g8");
    await expect(chooser()).toBeDisplayed();
    await tab(1).click();
    await tab(3).click();

    await expect(chooser()).not.toBeExisting();
    await expectSoon(() => game("h7 g8"), beforeThePromotion);

    await turnButton().click();
    await dragPiece("h7", "g8", "black");

    await expect(chooser()).toBeDisplayed();
    expect(
      await rectangleOf('main section[aria-label="Board"] fieldset'),
    ).toEqual({
      x: 244.5 + 53,
      y: 228 + 4 * 53,
      width: 53,
      height: 4 * 53,
    });
    expect(await chooser().$("aria/Queen").getLocation("y")).toBeGreaterThan(
      await chooser().$("aria/Bishop").getLocation("y"),
    );

    await chooser().$("aria/Knight").click();

    await expect(chooser()).not.toBeExisting();
    await expectSoon(() => game("h7 g8", "black"), {
      pieces: { h7: ".", g8: "N" },
      lastMove: "g8 h7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. h7 a5 5. hxg8=N",
      currentMoves: ["hxg8=N"],
    });
  });

  it("marks the king in check and takes no move after mate", async () => {
    await openTabAndWait();
    await playMoves("e2e4 e7e5 d1h5 b8c6 f1c4 g8f6 h5f7");
    const afterMate = {
      pieces: { f7: "Q", e8: "k" },
      lastMove: "f7 h5",
      targets: "",
      selected: "",
      check: "e8",
      notation: "1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7#",
      currentMoves: ["Qxf7#"],
    };

    await expectSoon(() => game("f7 e8"), afterMate);

    await clickSquare("e8");
    expect(await game("f7 e8")).toEqual(afterMate);

    await clickSquare("a1");
    expect(await game("f7 e8")).toEqual(afterMate);
  });

  it("keeps the game of each tab and takes a move on a turned board", async () => {
    await tab(1).click();

    expect(await drawnBoard()).toEqual([
      "r.bqk.nr",
      "pppp.ppp",
      "..n.....",
      "..b.p...",
      "..B.P...",
      ".....N..",
      "PPPP.PPP",
      "RNBQ.RK.",
    ]);
    expect(await game("g1")).toEqual({
      pieces: { g1: "K" },
      lastMove: "e1 g1",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O",
      currentMoves: ["O-O"],
    });

    await turnButton().click();

    expect(await drawnBoard()).toEqual([
      ".KR.QBNR",
      "PPP.PPPP",
      "..N.....",
      "...P.B..",
      "...p.b..",
      ".....n..",
      "ppp.pppp",
      "rn.kqb.r",
    ]);

    await playMoves("d7d6", "black");

    await expectSoon(() => game("d7 d6", "black"), {
      pieces: { d7: ".", d6: "p" },
      lastMove: "d6 d7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O d6",
      currentMoves: ["d6"],
    });
  });

  // Narrow the notation to fit fewer moves on a line and force its own scrollbar.
  it("lets a notation that is longer than its area scroll, and keeps the window as it is", async () => {
    await openTabAndWait();
    await playMoves(Array(15).fill("g1f3 g8f6 f3g1 f6g8").join(" "));

    try {
      await browser.setWindowSize(800, 40 + 268);

      await expect(tile("Notation")).toHaveSize({
        width: 310,
        height: 270,
      });
      expect(
        await browser.execute(`
          const scrolled = document.querySelector("main section[aria-label=Notation] ol").parentElement;
          const bar = document.querySelector("main:not([hidden]) output").parentElement;
          scrolled.scrollTop = scrolled.scrollHeight;
          return {
            heightOfThePage: document.documentElement.scrollHeight,
            notationScrolledDown: scrolled.scrollTop > 0,
            topOfTheBar: bar.getBoundingClientRect().y,
            topOfTheNotationBelowTheBar: document.querySelector("main section[aria-label=Notation]").getBoundingClientRect().y - bar.getBoundingClientRect().bottom,
          };
        `),
      ).toEqual({
        heightOfThePage: 40 + 268,
        notationScrolledDown: true,
        topOfTheBar: 40,
        topOfTheNotationBelowTheBar: 6,
      });
    } finally {
      await browser.setWindowSize(1280, 800);
    }

    await expect(browser.$("main[data-game] cg-board")).toHaveSize({
      width: 424,
      height: 424,
    });
  }).timeout(60_000);

  it("goes to a move after a click on it in the notation", async () => {
    await openTabAndWait();
    await playMoves("e2e4 e7e5 g1f3");

    expect(await moveInNotation("e4").getComputedRole()).toBe("button");
    await moveInNotation("e4").click();

    await expectSoon(() => game("e2 e4 e7 e5 g1 f3"), {
      pieces: { e2: ".", e4: "P", e7: "p", e5: ".", g1: "N", f3: "." },
      lastMove: "e2 e4",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3",
      currentMoves: ["e4"],
    });
  });

  it("walks through the game with the arrow keys, Home, and End", async () => {
    const atTheStart = {
      pieces: { e2: "P", e4: ".", e7: "p", e5: ".", g1: "N", f3: "." },
      lastMove: "",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3",
      currentMoves: [],
    };
    const afterTheLastMove = {
      pieces: { e2: ".", e4: "P", e7: ".", e5: "p", g1: ".", f3: "N" },
      lastMove: "f3 g1",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3",
      currentMoves: ["Nf3"],
    };

    await browser.keys("ArrowRight");

    await expectSoon(() => game("e2 e4 e7 e5 g1 f3"), {
      pieces: { e2: ".", e4: "P", e7: ".", e5: "p", g1: "N", f3: "." },
      lastMove: "e5 e7",
      targets: "",
      selected: "",
      check: "",
      notation: "1. e4 e5 2. Nf3",
      currentMoves: ["e5"],
    });

    await browser.keys("ArrowLeft");
    await expectSoon(markedNotation, "1. [e4] e5 2. Nf3");
    await browser.keys("ArrowLeft");

    await expectSoon(() => game("e2 e4 e7 e5 g1 f3"), atTheStart);

    await browser.keys("ArrowLeft");
    await browser.keys("End");

    await expectSoon(() => game("e2 e4 e7 e5 g1 f3"), afterTheLastMove);

    await browser.keys("ArrowRight");
    await browser.keys("ArrowLeft");

    await expectSoon(markedNotation, "1. e4 [e5] 2. Nf3");

    await browser.keys("Home");

    await expectSoon(() => game("e2 e4 e7 e5 g1 f3"), atTheStart);
  });

  it("starts a variation with a move in the middle of the game", async () => {
    await moveInNotation("e4").click();
    await expectSoon(markedNotation, "1. [e4] e5 2. Nf3");

    await playMoves("c7c5");

    await expectSoon(markedNotation, "1. e4 e5 (1... [c5]) 2. Nf3");

    await playMoves("b1c3");

    await expectSoon(markedNotation, "1. e4 e5 (1... c5 2. [Nc3]) 2. Nf3");
  });

  it("starts a variation inside a variation", async () => {
    await browser.keys("ArrowLeft");
    await expectSoon(markedNotation, "1. e4 e5 (1... [c5] 2. Nc3) 2. Nf3");

    await playMoves("g1f3");

    await expectSoon(
      markedNotation,
      "1. e4 e5 (1... c5 2. Nc3 (2. [Nf3])) 2. Nf3",
    );
    await expect(
      browser.$$("main[data-game] cg-board piece.anim"),
    ).toBeElementsArrayOfSize(0);
    expect(await screenshot("variations")).toEqual({
      width: 1280,
      height: 800,
    });

    await browser.keys("End");
    await browser.keys("ArrowLeft");

    await expectSoon(
      markedNotation,
      "1. e4 e5 (1... [c5] 2. Nc3 (2. Nf3)) 2. Nf3",
    );
  });

  it("indents the first two levels of variations below their moves", async () => {
    expect(
      await browser.execute(`
        const notation = document.querySelector("main section[aria-label=Notation] ol").getBoundingClientRect();
        const variation = document.querySelector("main section[aria-label=Notation] ol > li > span + span");
        const innerVariation = variation.querySelector("ol > li > span + span");
        const position = (written) => {
          const { x, y } = written.getBoundingClientRect();
          const move = written.previousElementSibling.getBoundingClientRect();
          return { fromLeft: x - notation.x, belowMove: y - move.bottom };
        };
        return [position(variation), position(innerVariation)];
      `),
    ).toEqual([
      { fromLeft: 16, belowMove: 5 },
      { fromLeft: 28, belowMove: 5 },
    ]);
  });

  it("goes to a move that the game has when that move is played again", async () => {
    await moveInNotation("e4").click();
    await expectSoon(
      markedNotation,
      "1. [e4] e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );

    await clickSquare("e7");
    await clickSquare("e5");

    await expectSoon(
      markedNotation,
      "1. e4 [e5] (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );
  });

  it("starts a variation of the first move", async () => {
    await browser.keys("Home");
    await expectSoon(
      markedNotation,
      "1. e4 e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );

    await playMoves("d2d4");

    await expectSoon(
      markedNotation,
      "1. e4 (1. [d4]) 1... e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );
  });

  it("takes the keys only while its tab is shown", async () => {
    await entry("Files").click();
    await browser.keys("ArrowLeft");
    await tab(6).click();

    await expectSoon(
      markedNotation,
      "1. e4 (1. [d4]) 1... e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );

    await browser.keys("ArrowLeft");

    await expectSoon(
      markedNotation,
      "1. e4 (1. d4) 1... e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );
  });

  it("leaves the keys to a field for text that has the focus", async () => {
    await browser.keys("Home");
    await expectSoon(
      markedNotation,
      "1. e4 (1. d4) 1... e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );
    await browser.execute(`
      const field = document.createElement("input");
      document.body.append(field);
      field.focus();
    `);

    await browser.keys("End");

    await browser.execute(`document.querySelector("body > input").remove();`);
    await browser.keys("ArrowRight");

    await expectSoon(
      markedNotation,
      "1. [e4] (1. d4) 1... e5 (1... c5 2. Nc3 (2. Nf3)) 2. Nf3",
    );
  });

  it("drops a waiting promotion when the game goes to another move", async () => {
    await tab(3).click();
    await browser.keys("ArrowLeft");
    await expectSoon(
      markedNotation,
      "1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. h7 [a5] 5. hxg8=N",
    );
    await dragPiece("h7", "g8", "black");
    await expect(
      browser.$('main section[aria-label="Board"] fieldset'),
    ).toBeDisplayed();

    await browser.keys("ArrowLeft");

    await expect(
      browser.$('main section[aria-label="Board"] fieldset'),
    ).not.toBeExisting();
    await expectSoon(
      markedNotation,
      "1. h4 g5 2. hxg5 h6 3. gxh6 a6 4. [h7] a5 5. hxg8=N",
    );
  });

  it("starts a key from the move that the key before it reached, also in the same moment", async () => {
    // The second key comes at once when the notation marks the move of the first key.
    await browser.execute(`
      const pressLeftArrow = () =>
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" }));
      new MutationObserver((changes, observer) => {
        observer.disconnect();
        pressLeftArrow();
      }).observe(document.querySelector("main section[aria-label=Notation]"), {
        attributes: true,
        subtree: true,
        attributeFilter: ["aria-current"],
      });
      pressLeftArrow();
    `);

    await expectSoon(
      markedNotation,
      "1. h4 g5 2. hxg5 h6 3. [gxh6] a6 4. h7 a5 5. hxg8=N",
    );
  });
});

it("starts with a collapsed sidebar until the player chooses an open one in Settings", async () => {
  mkdirSync(screenshots, { recursive: true });
  const data = mkdtempSync(join(screenshots, "sidebar-"));
  const bar = (app: WebdriverIO.Browser, name: string) =>
    app.$("header").$(`aria/${name} the icon bar`);
  const openAtStart = (app: WebdriverIO.Browser) =>
    app.$('main:not([hidden]) section[aria-label="Sidebar"] input');
  const showChoice = async (app: WebdriverIO.Browser) => {
    await app.$("nav").$("aria/Settings").click();
    await app.$("main:not([hidden])").$("button=Sidebar").click();
  };
  try {
    await withDesktopApp(data, async (app) => {
      await expect(bar(app, "Open")).toBeDisplayed();
      expect(await app.$("nav").getSize("width")).toBe(48);
      await bar(app, "Open").click();
      expect(await app.$("nav").getSize("width")).toBe(208);
    });
    await withDesktopApp(data, async (app) => {
      expect(await app.$("nav").getSize("width")).toBe(48);
      await showChoice(app);
      await expect(openAtStart(app)).not.toBeSelected();
      await openAtStart(app).click();
      await expect(openAtStart(app)).toBeSelected();
      expect(await app.$("nav").getSize("width")).toBe(48);
      await app.saveScreenshot(join(screenshots, "sidebar-setting.png"));
    });
    await withDesktopApp(data, async (app) => {
      await expect(bar(app, "Collapse")).toBeDisplayed();
      expect(await app.$("nav").getSize("width")).toBe(208);
      await showChoice(app);
      await expect(openAtStart(app)).toBeSelected();
    });
  } finally {
    removeFolder(data);
  }
}).timeout(60_000);
