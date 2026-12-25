import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { browser, expect } from "@wdio/globals";
import { drawnBoard, startPositionWithWhiteAtBottom } from "./board";
import { withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { exportOrigin, exportRequests, replyWith } from "./game-export";
import { filesAction } from "./library";
import { temporaryFolder } from "./remove-folder";
import { boardAction, tile } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const link = "https://lichess.org/Ab12Cd34";
const pgn = `[White "Aster"]
[Black "Birch"]
[Result "0-1"]

1. f3 e5 2. g4 Qh4# 0-1
`;
async function showLibrary(app: WebdriverIO.Browser = browser) {
  await app.$("nav").$("aria/Files").click();
  await filesAction(app, "Open", "Open Lichess link…");
}
const field = (app: WebdriverIO.Browser = browser) =>
  app.$("main:not([hidden])").$("aria/Lichess game link");
const open = (app: WebdriverIO.Browser = browser) =>
  app.$("main:not([hidden])").$("button=Open game link");
const tabs = (app: WebdriverIO.Browser = browser) =>
  app.$$('header [role="tab"][data-board-tab]');
const currentTab = (app: WebdriverIO.Browser = browser) =>
  app.$('header [role="tab"][data-board-tab][aria-selected="true"]');
const line = (app: WebdriverIO.Browser = browser) =>
  app.$('main:not([hidden]) section[aria-label="Lichess"] [role="status"]');

describe("opening a game link in the Library", () => {
  it("opens a second board at the starting position and replays the game", async () => {
    await browser.setWindowSize(1280, 800);
    await replyWith(200, pgn);
    await browser.$("header").$("aria/New board").click();
    await expectText(() => currentTab(), "New game");
    await showLibrary();
    await field().setValue(`${link}/black#4`);
    expect(await exportRequests()).toBe(0);
    await open().click();

    await expectText(() => currentTab(), "Aster - Birch");
    await expect(currentTab().$("span:empty")).not.toExist();
    await expect(boardAction("Save")).toBeEnabled();
    expect(await tabs().map((tab) => tab.getText())).toEqual([
      "New game",
      "Aster - Birch",
    ]);
    await expect(browser.$("main[data-game] cg-board piece")).toExist();
    expect(await drawnBoard()).toEqual(startPositionWithWhiteAtBottom);
    const notation = tile("Notation").$("ol");
    expect(await notation.$$("button").map((move) => move.getText())).toEqual([
      "f3",
      "e5",
      "g4",
      "Qh4#",
    ]);
    await notation.$("button=Qh4#").click();
    await expect(notation.$("[aria-current]")).toHaveText("Qh4#");
    await expect(currentTab().$("span:empty")).not.toExist();
    await browser.waitUntil(async () =>
      isDeepStrictEqual(await drawnBoard(), [
        "rnb.kbnr",
        "pppp.ppp",
        "........",
        "....p...",
        "......Pq",
        ".....P..",
        "PPPPP..P",
        "RNBQKBNR",
      ]),
    );
    expect(await exportRequests()).toBe(1);

    mkdirSync(screenshots, { recursive: true });
    const picture = await browser.saveScreenshot(
      `${screenshots}/open-game-link.png`,
    );
    expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
      1280, 800,
    ]);
  });

  it("keeps both tabs when a link or its export is refused", async () => {
    using work = temporaryFolder();
    // A 429 makes the whole process refuse Lichess requests for at least a minute, so it must not
    // reach the app that the spec files share.
    await withDesktopApp(
      join(work.path, "data"),
      async (app) => {
        await replyWith(200, pgn);
        await app.$("header").$("aria/New board").click();
        await expectText(() => currentTab(app), "New game");
        await showLibrary(app);
        await field(app).setValue(link);
        await open(app).click();
        await expectText(() => currentTab(app), "Aster - Birch");
        await showLibrary(app);
        for (const [url, status, body, message, requests] of [
          [
            "https://example.invalid/Ab12Cd34",
            200,
            pgn,
            "Enter a public Lichess game link.",
            0,
          ],
          [link, 404, "", "Game not found.", 1],
          [
            link,
            200,
            '[Result "*"]\n\n1. f3 *\n',
            "This game has no final result.",
            1,
          ],
          [link, 429, "", "Too many requests. Try again later.", 1],
        ] as const) {
          await replyWith(status, body);
          await field(app).setValue(url);
          await open(app).click();
          await expect(line(app)).toHaveText(message);
          expect(await tabs(app).map((tab) => tab.getText())).toEqual([
            "New game",
            "Aster - Birch",
          ]);
          expect(await exportRequests()).toBe(requests);
        }
        await open(app).click();
        await expect(open(app)).toBeEnabled();
        await expect(line(app)).toHaveText(
          "Too many requests. Try again later.",
        );
        expect(await exportRequests()).toBe(1);
      },
      { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
    );
  });

  it("closes the replayed link and the empty board without a question", async () => {
    const header = browser.$("header");
    await header.$("aria/Close Aster - Birch").click();
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await header.$("aria/Close New game").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });
});

describe("starting the app with a zobrist: link", () => {
  const start = (
    data: string,
    address: string,
    visit: (app: WebdriverIO.Browser) => Promise<void>,
  ) => withDesktopApp(data, visit, {}, "close window", "known", [address]);
  const sent = (address: string) =>
    `zobrist://game?link=${encodeURIComponent(address)}`;
  const problem = (app: WebdriverIO.Browser) => app.$('[role="alert"]');

  it("shows the sent game in front of the restored boards", async () => {
    using work = temporaryFolder();
    const data = join(work.path, "data");
    await withDesktopApp(data, async (app) => {
      await app.$("header").$("aria/New board").click();
      await expectText(() => currentTab(app), "New game");
    });
    await replyWith(200, pgn);
    await start(data, sent(link), async (app) => {
      await expectText(() => currentTab(app), "Aster - Birch");
      expect(await tabs(app).map((tab) => tab.getText())).toEqual([
        "New game",
        "Aster - Birch",
      ]);
      expect(await exportRequests()).toBe(1);
    });
  }).timeout(60_000);

  it("says why a link opens nothing and asks no other site", async () => {
    using work = temporaryFolder();
    await replyWith(200, pgn);
    await start(
      join(work.path, "data"),
      sent("https://example.invalid/Ab12Cd34"),
      async (app) => {
        await expect(problem(app)).toHaveText(
          "Could not open the game from the link. Enter a public Lichess game link.",
        );
        await expect(tabs(app)).toBeElementsArrayOfSize(0);
        expect(await exportRequests()).toBe(0);
      },
    );
  }).timeout(60_000);
});
