import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { withDesktopApp } from "./desktop-session";
import { expectText } from "./expect-text";
import { answerNextPicker, pick } from "./file-picker";
import { documentTab, filesAction, showRecent } from "./library";
import { expectRecent, recent } from "./recent-files";
import { temporaryFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const game = '[White "Ada"]\n[Black "Bo"]\n[Result "1-0"]\n\n1. e4 1-0\n';
const selection = (app: WebdriverIO.Browser) =>
  app.$('main:not([hidden]) section[aria-label="Selection"]');
async function showRecentFiles(app: WebdriverIO.Browser) {
  await app.$("nav").$("aria/Files").click();
  await showRecent(app);
}

describe("recent PGN files in Files", () => {
  it("opens a PGN directly from Files and leaves it in place on cancellation", async () => {
    using work = temporaryFolder();
    const path = join(work.path, "Local.pgn");
    writeFileSync(path, game);
    await withDesktopApp(join(work.path, "data"), async (app) => {
      await answerNextPicker("PickPgnPath", null, app);
      await filesAction(app, "Open", "Open folder…");
      await app.waitUntil(async () =>
        app.execute("return window.pickerRequest?.choice === 'Folder'"),
      );
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
      await pick("File", path, app);
      await expect(selection(app).$("h1")).toHaveText("Local.pgn");
      await expect(selection(app).$("td=Ada")).toBeDisplayed();
      await showRecentFiles(app);
      await expectRecent(app, [path]);
      await recent(app).$(`button[title="${path}"]`).click();
      await expect(selection(app).$(`p=${path}`)).toBeDisplayed();
    });
  });

  it("opens a pasted game once and resumes it after starting a separate position", async () => {
    using work = temporaryFolder();
    await withDesktopApp(join(work.path, "data"), async (app) => {
      const tabs = () => app.$$('header [role="tab"][data-board-tab]');
      const selected = () =>
        app.$('header [role="tab"][data-board-tab][aria-selected="true"]');
      await filesAction(app, "Open", "Paste PGN…");
      await app.$("main:not([hidden])").$("aria/PGN text").setValue(game);
      await app.$("main:not([hidden])").$("button=Open as new game").click();
      await expectText(() => selected(), "Ada - Bo");
      await expect(tabs()).toBeElementsArrayOfSize(1);
      await showRecentFiles(app);
      await filesAction(app, "New", "Set up position…");
      await expect(app.$("main[data-game]").$("aria/FEN")).toHaveValue(
        "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
      );
      await expect(tabs()).toBeElementsArrayOfSize(2);
      await showRecentFiles(app);
      const boards = app.$(
        'main:not([hidden]) section[aria-label="Open boards"]',
      );
      await expect(boards.$$("button")).toBeElementsArrayOfSize(2);
      await boards.$("li:first-child button").click();
      await expectText(() => selected(), "Ada - Bo");
      await showRecentFiles(app);
      await app.$("header").$("aria/New board").click();
      await expectText(() => selected(), "New game");
      await expect(tabs()).toBeElementsArrayOfSize(3);
    });
  });

  it("keeps User and Settings in the window while long file and game lists scroll", async () => {
    using work = temporaryFolder();
    const data = join(work.path, "data");
    const directory = join(data, "io.github.echo8134.zobrist.nightly");
    mkdirSync(directory, { recursive: true });
    const folder = join(
      work.path,
      "Regional team championships",
      "Annotated tournament games from the autumn season",
      "Open section",
    );
    mkdirSync(folder, { recursive: true });
    const paths = Array.from({ length: 10 }, (_, index) =>
      join(folder, `Round-${index + 1}.pgn`),
    );
    for (const path of paths) writeFileSync(path, `${game}\n`.repeat(32));
    writeFileSync(join(directory, "recent-files.json"), JSON.stringify(paths));

    await withDesktopApp(data, async (app) => {
      await app.setWindowSize(1280, 800);
      await showRecent(app);
      const scrollList = (lastItem: string) =>
        app.execute(
          `
          const page = document.querySelector("main:not([hidden])");
          const last = page.querySelector(arguments[0]);
          const inside = element => {
            const rect = element.getBoundingClientRect();
            return rect.height > 0 && rect.top >= 0 && rect.bottom <= innerHeight;
          };
          window.scrollTo(0, 0);
          page.scrollTop = 0;
          const user = inside(document.querySelector('nav [aria-label="User"]'));
          const settings = inside(document.querySelector('nav [aria-label="Settings"]'));
          const lastInitiallyVisible = inside(last);
          last.scrollIntoView({block:"end"});
          const lastVisibleAfterPageScroll = inside(last);
          window.scrollTo(0, document.documentElement.scrollHeight);
          return { user, settings, lastInitiallyVisible, lastVisibleAfterPageScroll,
            windowScroll: window.scrollY, viewport: [innerWidth, innerHeight] };
        `,
          lastItem,
        );

      const lastFile = recent(app).$("li:last-child button");
      await expect(lastFile.$("span")).toHaveText("Round-10.pgn");
      const library = await scrollList(
        'section[aria-label="Recent files"] li:last-child button',
      );
      await lastFile.click();
      await expect(selection(app).$$("tbody tr")).toBeElementsArrayOfSize(32);
      const files = await scrollList("tbody tr:last-child");
      const expected = {
        user: true,
        settings: true,
        lastInitiallyVisible: false,
        lastVisibleAfterPageScroll: true,
        windowScroll: 0,
        viewport: [1280, 800],
      };
      expect({ library, files }).toEqual({
        library: expected,
        files: expected,
      });
    });
  });

  it("opens the selected Final.pgn and remembers it first after quitting", async () => {
    using work = temporaryFolder();
    const club = join(work.path, "Club", "Final.pgn");
    const league = join(work.path, "League", "Final.pgn");
    mkdirSync(join(work.path, "Club"));
    mkdirSync(join(work.path, "League"));
    writeFileSync(club, game);
    writeFileSync(league, '[White "Lea"]\n\n1. d4 *\n');

    await withDesktopApp(join(work.path, "data"), async (app) => {
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
      for (const [button, picker] of [
        ["Open a file…", "PickCollectionFile"],
        ["Create a database…", "PickNewDatabasePath"],
      ] as const) {
        await answerNextPicker(picker, null, app);
        await app.$("main:not([hidden])").$(`button=${button}`).click();
        await app.waitUntil(() =>
          app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
        );
      }
      await showRecent(app);
      await expect(recent(app).$("h2")).toHaveText("Recent files");
      await expect(recent(app).$("p")).toHaveText("No recent files yet.");
      // Without an open board, the panel starts where the page does.
      expect(await recent(app).getLocation("x")).toBe(
        await app
          .$("main:not([hidden])")
          .$('.//h2[.="Open a file to get started"]/..')
          .getLocation("x"),
      );
      await app.$("nav").$("aria/Files").click();
      // The path appears before the file is open. The game row does not.
      for (const [path, white] of [
        [club, "Ada"],
        [league, "Lea"],
      ] as const) {
        await pick("File", path, app);
        await expect(selection(app).$(`p=${path}`)).toBeDisplayed();
        await expect(selection(app).$(`td=${white}`)).toBeDisplayed();
      }
      await showRecentFiles(app);
      await expectRecent(app, [league, club]);

      await recent(app).$(`button[title="${club}"]`).click();
      await expect(documentTab(app, club)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(selection(app).$("h1")).toHaveText("Final.pgn");
      await expect(selection(app).$(`p=${club}`)).toBeDisplayed();
      await expect(selection(app).$("td=Ada")).toBeDisplayed();
      await expect(selection(app).$$("tbody tr")).toBeElementsArrayOfSize(1);
      expect(
        await selection(app)
          .$$("tbody td")
          .map((cell) => cell.getText()),
      ).toEqual(["1", "Ada", "Bo", "1-0", "?", "?"]);
    });

    await withDesktopApp(join(work.path, "data"), async (app) => {
      await expect(app.$("main:not([hidden]) h1")).toHaveText("Files");
      await filesAction(app, "Open", "Open Lichess link…");
      await expect(app.$("aria/Lichess game link")).toBeDisplayed();
      await expectRecent(app, [club, league]);
      mkdirSync(screenshots, { recursive: true });
      const picture = await app.saveScreenshot(
        join(screenshots, "home-recent-files.png"),
      );
      expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
        1280, 800,
      ]);
      await app.$("nav").$("aria/Files").click();
      await app
        .$(`section[aria-label="Files and folders"] button[title="${league}"]`)
        .click();
      await expect(selection(app).$(`p=${league}`)).toBeDisplayed();
      await expect(selection(app).$("td=Lea")).toBeDisplayed();
      await showRecentFiles(app);
      await expectRecent(app, [league, club]);
    });
  }).timeout(60_000);

  it("keeps the ten latest opens in order when a recent file is missing", async () => {
    using work = temporaryFolder();
    const folder = join(work.path, "Games");
    mkdirSync(folder);
    const paths = Array.from({ length: 11 }, (_, index) =>
      join(folder, `${String(index + 1).padStart(2, "0")}.pgn`),
    );
    for (const path of paths) writeFileSync(path, game);
    await withDesktopApp(join(work.path, "data"), async (app) => {
      await app.$("nav").$("aria/Files").click();
      await pick("Folder", folder, app);
      for (const path of paths) {
        await documentTab(app, folder).click();
        await app.$(`main:not([hidden]) button[title="${path}"]`).click();
        await expect(selection(app).$(`p=${path}`)).toBeDisplayed();
        await expect(selection(app).$("td=Ada")).toBeDisplayed();
      }
      await pick("File", null, app);
      await showRecentFiles(app);
      const latest = [
        "11",
        "10",
        "09",
        "08",
        "07",
        "06",
        "05",
        "04",
        "03",
        "02",
      ].map((number) => join(folder, `${number}.pgn`));
      await expectRecent(app, latest);
      const first = join(folder, "11.pgn");
      await recent(app).$(`button[title="${first}"]`).click();
      await expect(selection(app).$(`p=${first}`)).toBeDisplayed();
      await expect(documentTab(app, first)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await showRecentFiles(app);
      const missing = join(folder, "02.pgn");
      renameSync(missing, `${missing}.moved`);
      await recent(app).$(`button[title="${missing}"]`).click();
      await expect(selection(app).$('[role="status"]')).toHaveText(
        "This file cannot be opened. No such file or directory (os error 2)",
      );
      await showRecentFiles(app);
      await expectRecent(app, latest);
    });
  }).timeout(60_000);

  it("explains how to restore a damaged list and still opens a PGN", async () => {
    using work = temporaryFolder();
    const directory = join(
      work.path,
      "data",
      "io.github.echo8134.zobrist.nightly",
    );
    const list = join(directory, "recent-files.json");
    const path = join(work.path, "Club.pgn");
    mkdirSync(directory, { recursive: true });
    writeFileSync(list, "[[");
    writeFileSync(path, game);
    await withDesktopApp(join(work.path, "data"), async (app) => {
      await showRecent(app);
      await expect(recent(app).$("p")).toHaveText(
        `Could not read the recent files list at ${list}. Your existing PGN files are untouched. Restore the list from a backup or move it aside, then reopen Files.`,
      );
      await app.$("nav").$("aria/Files").click();
      await pick("File", path, app);
      await expect(selection(app).$(`p=${path}`)).toBeDisplayed();
      await expect(selection(app).$("td=Ada")).toBeDisplayed();
    });
    expect(readFileSync(list, "utf8")).toBe("[[");
  });
});
