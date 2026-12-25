import { execFileSync, spawnSync } from "node:child_process";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { createZipArchiveSync, ZipEntry } from "node:zlib";
import { browser, expect } from "@wdio/globals";
import { chooseBoardTool, reload } from "./board";
import { visitPage } from "./desktop-session";
import { expectText } from "./expect-text";
import { answerNextPicker, openFile, pick } from "./file-picker";
import {
  exportOrigin,
  exportPaths,
  replyWith,
  replyWithPlayerGames,
} from "./game-export";
import {
  documentTab,
  expectCollectionsReady,
  expectFilePickerReady,
  expectSelectedCollection,
  filesAction,
  showFiles,
} from "./library";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { boardAction } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
// The test creates files only in this folder.
const work = `${screenshots}/files`;
const fixtures = fileURLToPath(
  new URL("../../../cli/tests/fixtures", import.meta.url),
);
const clean = `${fixtures}/clean.pgn`;
const cleanRows = [
  ["1", "Alpha", "Beta", "1-0", "2024.01.01", "Example"],
  ["2", "Gamma", "Delta", "0-1", "2024.01.01", "Example"],
];

const main = () => browser.$("main:not([hidden])");
const heading = () => main().$("h1");
const selection = () => main().$('section[aria-label="Selection"]');
const pathLine = (path: string) => selection().$(`p=${path}`);
const count = (text: string) => selection().$(`span=${text}`);
const button = (name: string) => main().$(`button=${name}`);
const line = () =>
  main().$(
    'section:is([aria-label="Selection"],[aria-label="Files and folders"]) p[role="status"]',
  );
const list = () => main().$('table[aria-label="PGN games"]');

const collection = () => main().$('section[aria-label="Files and folders"]');
const entry = (path: string) => collection().$(`button[title="${path}"]`);
const headCells = () => list().$$("thead th");
const rows = () => list().$$("tbody tr");
async function cellTexts() {
  const texts: string[][] = [];
  for (const row of await rows().getElements()) {
    texts.push(await row.$$("td").map((cell) => cell.getText()));
  }
  return texts;
}
const lineColor = async () => (await line().getCSSProperty("color")).parsed.hex;
const tabs = () => browser.$$('header [role="tab"][data-board-tab]');
const searchGames = () => selection().$("aria/Search games");

async function selectOption(label: string, value: string) {
  // The native select popup lives outside the web view.
  await browser.execute(
    `const select = arguments[0];
     select.value = arguments[1];
     select.dispatchEvent(new Event("change", { bubbles: true }));`,
    await main().$(`select[aria-label="${label}"]`).getElement(),
    value,
  );
}

async function open(path: string) {
  await pick("File", path);
  await expect(documentTab(browser, path)).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

/**
 * Opens a pipe on the page. Rust waits at the pipe until the returned function writes a game
 * into it, so the test decides when Rust answers. Returns when Rust waits.
 */
async function openHeldBack(path: string) {
  execFileSync("mkfifo", [path]);
  await open(path);
  // Without a reader this open fails, and with a blocking open the test could hang.
  const pipe = await browser.waitUntil(async () => {
    try {
      return openSync(path, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch {
      return false;
    }
  });
  return () => {
    writeSync(pipe, '[White "Late"]\n\n1. e4 *\n');
    closeSync(pipe);
  };
}

async function submitAndWait(
  type: "OpenGameLink" | "OpenPgnText",
  submit: string,
  whileOpening: () => Promise<void>,
) {
  await browser.execute(
    `
      const [type] = arguments;
      const original = window.fetch;
      const endpoint = window.__TAURI_INTERNALS__.convertFileSrc("answer", "ipc");
      delete window.releaseGame;
      window.fetch = async function(input, options) {
        if (String(input) === endpoint && typeof options?.body === "string" &&
            JSON.parse(options.body).request.type === type) {
          window.fetch = original;
          const response = await original.call(window, input, options);
          await new Promise(resolve => { window.releaseGame = resolve; });
          return response;
        }
        return original.call(window, input, options);
      };
    `,
    type,
  );
  await button(submit).click();
  await browser.waitUntil(() =>
    browser.execute<boolean, []>("return !!window.releaseGame"),
  );
  try {
    await whileOpening();
  } finally {
    await browser.execute("window.releaseGame()");
  }
}

describe("the PGN files page", () => {
  before(async () => {
    // Before each command the service asks a second plugin which window has the focus, and
    // the app does not carry that plugin. A window that the test chose itself turns that off.
    await browser.switchToWindow("main");
    removeFolder(work);
    mkdirSync(work, { recursive: true });
  });

  it("offers one file picker with folder and new PGN actions and has no selected file", async () => {
    await browser.$("nav").$("aria/Files").click();

    await expect(heading()).toHaveText("Files");
    const toolbar = main().$('[role="toolbar"][aria-label="Files"]');
    expect(await toolbar.getSize("height")).toBe(34);
    const open = toolbar.$("button=Open");
    const create = toolbar.$("button=New");
    expect(await open.getSize("height")).toBe(26);
    expect(await create.getSize("height")).toBe(26);
    expect(
      (await create.getLocation("x")) -
        (await open.getLocation("x")) -
        (await open.getSize("width")),
    ).toBe(2);
    await expect(
      toolbar.$('[aria-haspopup="menu"]:nth-child(1)'),
    ).toBeDisplayed();
    await expect(button("Open file…")).not.toExist();
    await open.click();
    await expect(button("Open file…")).toBeEnabled();
    await expect(button("Open folder…")).toBeEnabled();
    await expect(button("Open PGN…")).not.toExist();
    await create.click();
    await expect(button("New PGN…")).toBeEnabled();
    await expect(button("New database…")).toBeEnabled();
    await create.click();
    await expect(line()).not.toExist();
    await expect(list()).not.toExist();
    await pick("File", null);
    await expect(heading()).toHaveText("Files");
    expect(await pick("New", null)).toBeNull();
    await expect(list()).not.toExist();
  });

  it("puts the Import page in place of the files and brings them back", async () => {
    await visitPage(work, "Files", async (app) => {
      const main = app.$("main:not([hidden])");
      const toolbar = main.$('[role="toolbar"][aria-label="Files"]');
      const importing = toolbar.$("button=Import");
      const start = main.$('section[aria-label="For you today"]');
      const places = main.$('ul[aria-label="Import from"]');
      expect(await toolbar.$$("button").map((it) => it.getText())).toEqual([
        "Open",
        "New",
        "Import",
      ]);
      for (const width of [1280, 420]) {
        await app.setWindowSize(width, 720);
        await expect(start).toBeDisplayed();
        await importing.click();
        await expect(importing).toHaveAttribute("aria-pressed", "true");
        await expect(start).not.toBeDisplayed();
        // The page opens at Lichess first, and later where the player left it.
        await expect(places.$('[aria-current="true"]')).toHaveText(
          expect.stringContaining(width === 1280 ? "Lichess" : "PGN file"),
        );
        await places.$("button*=Lichess").click();
        await expect(main.$("button=Open User")).toBeDisplayed();
        await places.$("button*=PGN file").click();
        for (const name of ["Choose file…", "Change…", "Open folder"])
          await expect(main.$(`button=${name}`)).toBeDisplayed({
            withinViewport: true,
          });
        await importing.click();
        await expect(places).not.toExist();
      }
      // Files in the sidebar leads back to the files as well.
      await importing.click();
      await expect(main.$("button=Open folder")).toBeDisplayed();
      await app.$("nav").$("aria/Files").click();
      await expect(places).not.toExist();
      await importing.click();
      // The link form stands on Files, so its entry leads back there.
      await toolbar.$("button=Open").click();
      await toolbar.$('[aria-label="Open Lichess link…"]').click();
      await expect(places).not.toExist();
      await expect(main.$("aria/Lichess game link")).toBeFocused();
    });
  });

  it("lists a player's downloaded games in the order they were added", async () => {
    await browser.setWindowSize(1280, 800);
    await browser.$("nav").$("aria/Files").click();
    const study = `${work}/study.pgn`;
    const original = `[Event "Original"]
[Date "2025.12.14"]
[White "Elm"]
[Black "Ash"]
[Result "1/2-1/2"]

1. d4 {Keep my note} (1. Nf3) d5 1/2-1/2`;
    writeFileSync(study, original);
    await replyWithPlayerGames("games");
    const binary = fileURLToPath(
      new URL("../../../../target/debug/zobrist", import.meta.url),
    );
    const fixture = exportOrigin();
    const download = () => {
      const { status, stdout, stderr } = spawnSync(
        binary,
        [
          "pgn",
          "download-player",
          "RookExample",
          "--from",
          "2026-01-01",
          "--to",
          "2026-01-31",
          "study.pgn",
        ],
        {
          cwd: work,
          encoding: "utf8",
          env: {
            ZOBRIST_TEST_EXPORT_PORT: fixture.port,
            HTTPS_PROXY: fixture.origin,
          },
        },
      );
      expect({ status, stdout, stderr }).toEqual({
        status: 0,
        stdout: "games added: 2\n",
        stderr: "",
      });
    };
    download();
    const paths = await exportPaths();
    expect(paths).toHaveLength(1);
    const url = new URL(paths[0] ?? "", "http://127.0.0.1");
    expect(url.pathname).toBe("/api/games/user/RookExample");
    url.searchParams.sort();
    expect(url.search).toBe(
      "?pgnInJson=true&since=1767225600000&until=1769904000000",
    );
    expect(
      readFileSync(study).subarray(0, Buffer.byteLength(original)),
    ).toEqual(Buffer.from(original));

    await open(study);
    await expect(rows()).toBeElementsArrayOfSize(3);
    const contents = [
      ["1", "Elm", "Ash", "1/2-1/2", "2025.12.14", "Original"],
      ["2", "Birch", "RookExample", "0-1", "2026.01.31", "January 31"],
      ["3", "RookExample", "Aster", "1-0", "2026.01.01", "January 1"],
    ];
    expect(await cellTexts()).toEqual(contents);
    const picture = await browser.saveScreenshot(
      `${screenshots}/download-player-games.png`,
    );
    expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
      1280, 800,
    ]);

    download();
    await button("Refresh").click();
    await expect(rows()).toBeElementsArrayOfSize(5);
    expect(await cellTexts()).toEqual([
      ...contents,
      ["4", "Birch", "RookExample", "0-1", "2026.01.31", "January 31"],
      ["5", "RookExample", "Aster", "1-0", "2026.01.01", "January 1"],
    ]);
  });

  it("remembers a tournament folder and a separate repertoire at their original locations", async () => {
    const folder = `${work}/Tournaments`;
    const tournament = `${folder}/Club.pgn`;
    const repertoire = `${work}/Repertoire.pgn`;
    mkdirSync(folder);
    copyFileSync(clean, tournament);
    copyFileSync(clean, repertoire);
    writeFileSync(`${folder}/Notes.txt`, "Match notes");
    await pick("Folder", folder);
    await expect(documentTab(browser, folder)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(heading()).toHaveText("Tournaments");
    await expect(button("Club.pgn")).toBeDisplayed();
    await expect(button("Notes.txt")).not.toExist();
    expect(await pick("New", null)).toBe(folder);
    await expect(documentTab(browser, folder)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(button("Club.pgn")).toBeDisplayed();
    await expect(list()).not.toExist();
    await open(repertoire);
    await expect(selection().$("h1")).toHaveText("Repertoire.pgn");
    await expect(pathLine(repertoire)).toBeDisplayed();
    await pick("File", null);
    await expect(heading()).toHaveText("Files");
    await documentTab(browser, repertoire).click();
    await expect(documentTab(browser, repertoire)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await cellTexts()).toEqual(cleanRows);

    await reload();
    await browser.$("nav").$("aria/Files").click();
    await expect(entry(repertoire)).toBeDisplayed();
    await entry(folder).click();
    await expect(button("Club.pgn")).toBeDisplayed();
    await button("Club.pgn").click();
    await expect(pathLine(tournament)).toBeDisplayed();
    expect(await cellTexts()).toEqual(cleanRows);

    const picture = await browser.saveScreenshot(`${screenshots}/files.png`);
    // A PNG file holds its width and its height at these two places.
    expect({
      width: picture.readUInt32BE(16),
      height: picture.readUInt32BE(20),
    }).toEqual({ width: 1280, height: 800 });
  });

  it("creates test.pgn and updates its one game from the same tab", async () => {
    const folder = `${work}/Weekend`;
    mkdirSync(folder);
    const path = `${folder}/test.pgn`;
    const files = () => browser.$("nav").$("aria/Files").click();
    const form = () => browser.$("dialog:modal form");
    await files();
    await expect(button("New")).toBeDisplayed();
    await pick("Folder", folder);
    await expect(documentTab(browser, folder)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await pick("New", `${folder}/test`)).toBe(folder);
    await expect(documentTab(browser, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await documentTab(browser, folder).click();
    await expect(selection().$$("button=test.pgn")).toBeElementsArrayOfSize(1);
    await files();
    await expect(
      collection().$$(`button[title="${path}"]`),
    ).toBeElementsArrayOfSize(1);
    await expect(
      collection().$(
        `li:has(> div > button[title="${folder}"]) ul button[title="${path}"]`,
      ),
    ).toBeDisplayed();
    await documentTab(browser, path).click();
    await expect(selection().$("h1")).toHaveText("test.pgn");
    await expect(pathLine(path)).toBeDisplayed();
    await expect(count("0 games")).toBeDisplayed();
    await expect(list()).toBeDisplayed();
    expect(await cellTexts()).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe("");

    await browser.$("header").$("aria/New board").click();
    await chooseBoardTool("Game", "Edit game data…");
    await form().$("aria/White").setValue("Alpha");
    await browser.keys("Enter");
    await form().$("button=Close").click();
    await boardAction("Save").click();
    await form().$("aria/Save").click();
    await expect(
      browser.$('header [role="tab"][data-board-tab] span:empty'),
    ).not.toExist();
    await documentTab(browser, path).click();
    await expect(count("1 game")).toBeDisplayed();
    expect(await cellTexts()).toEqual([["1", "Alpha", "?", "*", "?", "?"]]);
    expect(readFileSync(path, "utf8")).toBe('[White "Alpha"]\n\n*\n');

    await nativeClick(browser, list().$("tbody tr"), "double");
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(
      browser.$('header [role="tab"][data-board-tab]'),
    ).toHaveAttribute("aria-selected", "true");
    await chooseBoardTool("Game", "Edit game data…");
    await form().$("aria/Black").setValue("Beta");
    await browser.keys(["Control", "s"]);
    await expect(browser.$('header [role="tab"][data-board-tab]')).toHaveText(
      "Alpha - Beta",
    );
    await expect(
      browser.$('header [role="tab"][data-board-tab] span:empty'),
    ).not.toExist();
    await form().$("button=Close").click();
    await documentTab(browser, path).click();
    await expect(count("1 game")).toBeDisplayed();
    await expect(list().$("td=Beta")).toBeDisplayed();
    expect(await cellTexts()).toEqual([["1", "Alpha", "Beta", "*", "?", "?"]]);
    expect(readFileSync(path, "utf8")).toBe(
      '[White "Alpha"]\n[Black "Beta"]\n\n*\n',
    );
    await browser.$("header").$("aria/Close Alpha - Beta").click();
  });

  it("lists the games of a file after a click on Open", async () => {
    await open(clean);

    await expect(rows()).toBeElementsArrayOfSize(2);
    expect(await headCells().map((cell) => cell.getText())).toEqual([
      "#▴",
      "White",
      "Black",
      "Result",
      "Date",
      "Event",
    ]);
    expect(await cellTexts()).toEqual(cleanRows);
    await expect(line()).not.toExist();

    await selection().$("aria/Show preview").click();
    expect(await list().getSize("width")).toBe(1280 - 208 - 19 - 19);
    expect(await headCells().map((cell) => cell.getSize("width"))).toEqual([
      48,
      expect.closeTo(810 / 3, 0),
      expect.closeTo(810 / 3, 0),
      72,
      104,
      expect.closeTo(810 / 3, 0),
    ]);
    expect(await rows().map((row) => row.getSize("height"))).toEqual([28, 28]);
    const pathBottom =
      (await pathLine(clean).getLocation("y")) +
      (await pathLine(clean).getSize("height"));
    expect((await list().getLocation("y")) - pathBottom).toBeCloseTo(4);
    const bar = selection().$('[role="toolbar"]');
    expect(await bar.getSize("height")).toBe(34);
    const search = await searchGames().getLocation("y");
    expect(search).toBeGreaterThan(await bar.getLocation("y"));
    expect(search).toBeLessThan(await pathLine(clean).getLocation("y"));
    await selection().$("aria/Show preview").click();
  });

  it("finds and opens the original game after sorting and filtering, then resumes the same list", async () => {
    const path = `${work}/search.pgn`;
    copyFileSync(clean, path);
    await open(path);
    await expect(pathLine(path)).toBeDisplayed();
    const white = list().$("button=White");
    await white.click();
    await expect(list().$('th[aria-sort="ascending"]')).toHaveText("White▴");
    await white.click();
    await expect(list().$('th[aria-sort="descending"]')).toHaveText("White▾");
    expect(await cellTexts()).toEqual([cleanRows[1], cleanRows[0]]);
    await searchGames().setValue("EXAMPLE 2024");
    await selectOption("Filter by result", "0-1");
    await expect(count("1 match")).toBeDisplayed();
    expect(await cellTexts()).toEqual([cleanRows[1]]);
    await list().$("aria/Delete game 2").click();
    await expect(browser.$("dialog:modal h2")).toHaveText(
      `Delete game 2 (Gamma - Delta) from ${path}?`,
    );
    await browser.$("dialog:modal").$("button=Cancel").click();
    await searchGames().click();
    await browser.keys("Enter");
    await expectText(
      () => browser.$('header [aria-selected="true"]'),
      "Gamma - Delta",
    );
    await documentTab(browser, path).click();
    await expect(searchGames()).toHaveValue("EXAMPLE 2024");
    expect(await cellTexts()).toEqual([cleanRows[1]]);
    await searchGames().setValue("Alpha");
    await expect(
      selection().$("p=No games match these filters."),
    ).toBeDisplayed();
    await button("Clear filters").click();
    expect(await cellTexts()).toEqual([cleanRows[1], cleanRows[0]]);
    await list().$("aria/Number").click();
    expect(await cellTexts()).toEqual(cleanRows);
    await browser.$("header").$("aria/Close Gamma - Delta").click();
    expect(readFileSync(path)).toEqual(readFileSync(clean));
  });

  it("finds new files after refresh and sorts the visible children by name", async () => {
    const folder = `${work}/Autumn`;
    mkdirSync(folder);
    copyFileSync(clean, `${folder}/Round-10.pgn`);
    await pick("Folder", folder);
    await expect(documentTab(browser, folder)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(selection()).toBeDisplayed();
    await expect(pathLine(folder)).toBeDisplayed();
    const contents = selection().$('[aria-label="Folder contents"]');
    await expect(contents.$$("button")).toBeElementsArrayOfSize(1);
    copyFileSync(clean, `${folder}/Round-2.pgn`);
    await button("Refresh").click();
    await expect(contents.$$("button")).toBeElementsArrayOfSize(2);
    await selectOption("Sort files", "descending");
    expect(await contents.$$("button").map((entry) => entry.getText())).toEqual(
      ["Round-10.pgn", "Round-2.pgn"],
    );
    await main().$("aria/Search files").setValue("ROUND-2");
    expect(await contents.$$("button").map((entry) => entry.getText())).toEqual(
      ["Round-2.pgn"],
    );
    await browser.$("nav").$("aria/Files").click();
    await documentTab(browser, folder).click();
    await expect(selection().$("aria/Search files")).toHaveValue("ROUND-2");
    await contents.$("button=Round-2.pgn").click();
    await expect(pathLine(`${folder}/Round-2.pgn`)).toBeDisplayed();
    expect(await cellTexts()).toEqual(cleanRows);
  });

  it("opens and converts a PGN of a folder from the app's own menu", async () => {
    const profile = `${work}/conversion`;
    const folder = `${profile}/Lines`;
    const source = `${folder}/Example-Lines.pgn`;
    const suggested = `${profile}/Example-Lines.zobrist`;
    const distinct = `${profile}/Chosen name.zobrist`;
    mkdirSync(folder, { recursive: true });
    copyFileSync(clean, source);
    await visitPage(profile, "Files", async (app) => {
      const shown = () => app.$("main:not([hidden])");
      const child = () =>
        shown().$(
          `section[aria-label="Files and folders"] button[title="${source}"]`,
        );
      // Each opening mounts a new menu, so a kept element would be the closed one.
      const menu = () => app.$('[role="menu"][aria-label="File actions"]');
      const names = () =>
        menu()
          .$$('[role="menuitem"]')
          .map((item) => item.getText());
      await pick("Folder", folder, app);
      await expect(documentTab(app, folder)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await showFiles(app);
      await expect(child()).toBeDisplayed();

      await app.execute(
        `window.addEventListener("contextmenu", event => {
           window.webviewMenuPrevented = event.defaultPrevented;
         }, { once: true });`,
      );
      await nativeClick(app, child(), "right");
      await expect(menu()).toBeFocused();
      expect(await names()).toEqual(["Open", "Convert to database…"]);
      expect(await app.execute("return window.webviewMenuPrevented")).toBe(
        true,
      );
      nativeKey("escape");
      await expect(menu()).not.toExist();
      await expect(child()).toBeFocused();

      nativeKey("context-menu");
      await expect(menu()).toBeFocused();
      expect(await names()).toEqual(["Open", "Convert to database…"]);
      nativeKey("down");
      await expect(menu().$("aria/Open")).toBeFocused();
      nativeKey("enter");
      await expect(documentTab(app, source)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expect(
        shown().$$('table[aria-label="PGN games"] tbody tr'),
      ).toBeElementsArrayOfSize(2);

      const convert = async (destination: string | null) => {
        await showFiles(app);
        await expectFilePickerReady(app);
        await nativeClick(app, child(), "right");
        await answerNextPicker("PickNewDatabasePath", destination, app);
        await menu().$("aria/Convert to database…").click();
        await app.waitUntil(() =>
          app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
        );
        expect(await app.execute("return window.pickerRequest")).toEqual({
          type: "PickNewDatabasePath",
          source,
        });
      };
      await convert(null);
      await expectFilePickerReady(app);
      expect(existsSync(suggested)).toBe(false);
      await expect(shown().$('section[aria-label="Databases"]')).not.toExist();

      await convert(suggested);
      await expectSelectedCollection(app, suggested);
      const saved = readFileSync(suggested);
      await convert(suggested);
      await expect(
        shown().$(
          `p=A file already exists at ${suggested}. Choose a new file.`,
        ),
      ).toBeDisplayed();
      expect(readFileSync(suggested)).toEqual(saved);
      expect(readFileSync(source)).toEqual(readFileSync(clean));

      await convert(distinct);
      await expectSelectedCollection(app, distinct);
      expect(readFileSync(suggested)).toEqual(saved);
    });
    await visitPage(profile, "Files", async (app) => {
      await expectCollectionsReady(app);
      await app
        .$('section[aria-label="Databases"]')
        .$("aria/Example-Lines.zobrist")
        .click();
      await expectSelectedCollection(app, suggested);
      await expect(
        app.$("main:not([hidden])").$("span=2 games"),
      ).toBeDisplayed();
    });
    expect(readFileSync(source)).toEqual(readFileSync(clean));
  });

  it("previews a selected game beside the list and opens it with a double-click or Enter", async () => {
    const path = `${work}/preview.pgn`;
    writeFileSync(
      path,
      '[White "Ada"]\n[Black "Ben"]\n\n1. e4 e5 *\n\n[White "Cora"]\n[Black "Dan"]\n\n1. d4 d5 *\n',
    );
    await open(path);
    const preview = () => selection().$('aside[aria-label="Game preview"]');
    await expect(preview().$("h2")).toHaveText("Ada – Ben");
    await expect(preview().$("button=e5")).toBeDisplayed();

    await rows()[1]?.click();
    await expect(preview().$("h2")).toHaveText("Cora – Dan");
    await expect(preview().$("button=d5")).toBeDisplayed();
    await expect(rows()[1]).toHaveAttribute("aria-selected", "true");
    await expect(tabs()).toBeElementsArrayOfSize(0);

    // The next game moves into the row, so the preview has to read the file again.
    await rows()[0]?.click();
    await expect(preview().$("button=e5")).toBeDisplayed();
    await list().$("aria/Delete game 1").click();
    await browser.$("dialog:modal").$("button=Delete").click();
    await expect(rows()).toBeElementsArrayOfSize(1);
    await expect(preview().$("h2")).toHaveText("Cora – Dan");
    await expect(preview().$("button=d5")).toBeDisplayed();

    await selection().$("aria/Show preview").click();
    await expect(preview()).not.toExist();
    await rows()[0]?.click();
    await browser.keys("Enter");
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await browser.$("header").$("aria/Close Cora - Dan").click();
    await documentTab(browser, path).click();
    await nativeClick(browser, list().$("tbody tr"), "double");
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await browser.$("header").$("aria/Close Cora - Dan").click();
  });

  it("keeps the list in place while a game is selected, so a double-click opens it", async () => {
    const path = `${work}/a file with a longer name.pgn`;
    copyFileSync(clean, path);
    await open(path);
    await expect(rows()).toBeElementsArrayOfSize(2);
    const moved: string[] = [];
    try {
      for (let width = 1280; width >= 760; width -= 40) {
        await browser.setWindowSize(width, 800);
        const before = await list().getLocation("y");
        await rows()[0]?.click();
        await expect(count("1 selected")).toExist();
        const after = await list().getLocation("y");
        if (after !== before) moved.push(`${width}: ${after - before}px`);
        // A new order drops the selection.
        await list().$("button=White").click();
        await expect(count("1 selected")).not.toExist();
      }
    } finally {
      await browser.setWindowSize(1280, 800);
    }
    expect(moved).toEqual([]);
  });

  it("chooses the columns of a PGN file and keeps the delete button in the last one", async () => {
    const path = `${work}/columns.pgn`;
    writeFileSync(
      path,
      '[Event "Harbor"]\n[White "Ada"]\n[Black "Ben"]\n[Result "1-0"]\n[ECO "C20"]\n[WhiteElo "2100"]\n\n1. e4 e5 1-0\n\n1. d4 *\n',
    );
    await open(path);
    const menu = () => browser.$('[role="menu"][aria-label="Game columns"]');
    const item = (name: string) =>
      menu().$(`[role="menuitemcheckbox"][aria-label="${name}"]`);
    const headings = () => headCells().map((cell) => cell.getText());
    await selection().$("aria/Choose game columns").click();
    for (const name of ["ECO", "White Elo", "Date"]) await item(name).click();
    await browser.keys("Escape");
    await expect(selection().$("aria/Choose game columns")).toBeFocused();
    expect(await headings()).toEqual([
      "#▴",
      "White",
      "Black",
      "Result",
      "Event",
      "ECO",
      "White Elo",
    ]);
    expect(await cellTexts()).toEqual([
      ["1", "Ada", "Ben", "1-0", "Harbor", "C20", "2100"],
      ["2", "?", "?", "*", "?", "–", "–"],
    ]);

    await nativeClick(browser, list().$("aria/White"), "right");
    for (const name of ["White", "Black", "Event", "ECO", "White Elo"])
      await item(name).click();
    await expect(item("Result")).toBeDisabled();
    await browser.keys("Escape");
    expect(await cellTexts()).toEqual([
      ["1", "1-0"],
      ["2", "*"],
    ]);
    await list().$("aria/Delete game 2").click();
    await browser.$("dialog:modal").$("button=Delete").click();
    await expect(rows()).toBeElementsArrayOfSize(1);
  });

  it("copies, exports and trains with the selected games in the order of the list", async () => {
    const path = `${work}/chosen.pgn`;
    const [first, second, third] = [
      '[White "Ada"]\n[Black "Ben"]\n[Result "1-0"]\n\n1. e4 e5 1-0\n',
      '[White "Cora"]\n[Black "Dan"]\n[Result "*"]\n\n1. d4 {Main.} (1. c4) 1... d5 *\n',
      '[White "Eve"]\n[Black "Finn"]\n[Result "*"]\n\n1. Nf3 *\n',
    ];
    const contents = `${first}\n${second}\n${third}`;
    writeFileSync(path, contents);
    await open(path);
    const status = () => selection().$('[role="toolbar"] span[role="status"]');
    const actions = () => selection().$("button=Actions");
    async function act(name: string) {
      await actions().click();
      const entry = browser
        .$('[role="menu"][aria-label="Actions"]')
        .$(`[role="menuitem"][aria-label="${name}"]`);
      await browser.execute("arguments[0].focus()", await entry.getElement());
      await expect(entry).toBeFocused();
      // Only real input may write to the clipboard.
      nativeKey("enter");
    }
    await expect(actions()).toBeDisabled();
    await list().$("aria/Number").click();
    await rows()[0]?.click();
    await browser.keys(["Shift", "ArrowDown"]);
    await expect(status()).toHaveText("2 selected");

    await actions().click();
    expect(
      await browser
        .$('[role="menu"][aria-label="Actions"]')
        .$$('[role="menuitem"]')
        .map((entry) => entry.getAttribute("aria-label")),
    ).toEqual([
      "Copy selected games",
      "Export selected games…",
      "Print selected games…",
      "Train with selected games…",
      "Analyse selected games…",
      "Copy selected rows",
    ]);
    await browser.keys("Escape");
    await expect(actions()).toBeFocused();

    await act("Copy selected games");
    await expect(status()).toHaveText("Copied 2 games");

    const exported = `${work}/chosen-two.pgn`;
    await answerNextPicker("PickPgnPath", exported);
    await act("Export selected games…");
    await expect(status()).toHaveText("Exported 2 games");
    expect(readFileSync(exported, "utf8")).toBe(`${third}\n${second}`);
    expect(readFileSync(path, "utf8")).toBe(contents);

    await act("Print selected games…");
    const printing = browser.$("dialog:modal");
    await expect(printing.$("h2")).toHaveText("Print 2 games");
    const titles = printing.$$('article [data-kind="players"]');
    await expect(titles).toBeElementsArrayOfSize(2);
    await expect(titles[0]).toHaveText("Eve – Finn");
    await expect(titles[1]).toHaveText("Cora – Dan");
    await printing.$("aria/Close print window").click();
    await expect(printing).not.toExist();

    await act("Analyse selected games…");
    const analysis = browser.$("dialog:modal");
    await expect(analysis.$("h2")).toHaveText("Analyse 2 games");
    await expect(
      analysis.$("p=Add a database with earlier games in Files first."),
    ).toBeDisplayed();
    await expect(
      analysis.$("label=Find the new move").$("input"),
    ).toBeDisabled();
    await expect(analysis.$("button=Analyse…")).toBeDisabled();
    await analysis.$("button=Cancel").click();
    await expect(analysis).not.toExist();

    const drill = `${work}/chosen-drill.zobrist`;
    await answerNextPicker("PickNewDatabasePath", drill);
    await act("Train with selected games…");
    await expect(status()).toHaveText(
      "Created a training database with 2 games",
    );
    expect(existsSync(drill)).toBe(true);

    const analysed = `${work}/chosen-analysed.zobrist`;
    await answerNextPicker("PickNewDatabasePath", analysed);
    await act("Analyse selected games…");
    await analysis.$("button=Analyse…").click();
    await expect(analysis.$("h2")).toHaveText("2 games analysed");
    expect(await analysis.$$("tbody td").map((cell) => cell.getText())).toEqual(
      ["Eve", "Finn", "undated", "Cora", "Dan", "undated"],
    );
    await analysis.$("button=Close").click();
    expect(existsSync(analysed)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(contents);

    writeFileSync(path, `${second}\n${contents}`);
    const late = `${work}/chosen-late.zobrist`;
    await answerNextPicker("PickNewDatabasePath", late);
    await act("Analyse selected games…");
    await analysis.$("button=Analyse…").click();
    await expect(analysis.$("h2")).toHaveText("The analysis failed");
    await expect(analysis.$('[role="alert"]')).toHaveText(
      "This file changed since the list was read. Reopen the file and choose the game again.",
    );
    expect(existsSync(late)).toBe(false);
    await analysis.$("button=Close").click();
    await act("Copy selected games");
    await expect(line()).toHaveText(
      "This file changed since the list was read. Reopen the file and choose the game again.",
    );
  });

  it("keeps a sorted PGN in front while opening two games in background tabs", async () => {
    const path = `${work}/background.pgn`;
    copyFileSync(clean, path);
    await open(path);
    await expect(rows()).toBeElementsArrayOfSize(2);
    await list().$("aria/Number").click();
    expect(await cellTexts()).toEqual([cleanRows[1], cleanRows[0]]);
    await browser.execute(
      'arguments[0].dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 }));',
      await list().$("aria/Preview game 2").getElement(),
    );
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(tabs()[0]).toHaveText("Gamma - Delta");
    await expect(documentTab(browser, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await browser.execute(
      'arguments[0].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));',
      await list().$("aria/Preview game 1").getElement(),
    );
    await browser
      .$('[role="menu"][aria-label="Game actions"]')
      .$("button=Open in background tab")
      .click();
    await expect(tabs()).toBeElementsArrayOfSize(2);
    await expect(tabs()[1]).toHaveText("Alpha - Beta");
    await expect(documentTab(browser, path)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(await cellTexts()).toEqual([cleanRows[1], cleanRows[0]]);
    await documentTab(browser, clean).click();
    expect(await cellTexts()).toEqual(cleanRows);
    await documentTab(browser, path).click();
    expect(await cellTexts()).toEqual([cleanRows[1], cleanRows[0]]);
    await browser.$("header").$("aria/Close Gamma - Delta").click();
    await browser.$("header").$("aria/Close Alpha - Beta").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
    expect(readFileSync(path)).toEqual(readFileSync(clean));
  });

  it("pages through a large PGN and searches beyond the current page", async () => {
    const path = `${work}/season.pgn`;
    writeFileSync(
      path,
      Array.from(
        { length: 101 },
        (_, index) => `[White "Player ${index + 1}"]\n\n1. e4 *\n\n`,
      ).join(""),
    );
    await open(path);
    await expect(pathLine(path)).toBeDisplayed();
    await expect(count("1–100 of 101")).toBeDisplayed();
    await expect(rows()).toBeElementsArrayOfSize(100);
    await rows()[99]?.scrollIntoView();
    await expect(rows()[99]).toBeDisplayedInViewport();
    await expect(rows()[0]).not.toBeDisplayedInViewport();
    await expect(list().$("thead").$("aria/White")).toBeDisplayedInViewport();
    // By its accessible name, a button beside 100 rows takes seconds to find.
    const turnTo = (page: "Next page" | "Previous page") =>
      selection().$(`button[aria-label="${page}"]`).click();
    await turnTo("Next page");
    await expect(count("101–101 of 101")).toBeDisplayed();
    await turnTo("Previous page");
    await expect(rows()[0]).toBeDisplayedInViewport();
    await turnTo("Next page");
    await expect(count("101–101 of 101")).toBeDisplayed();
    await documentTab(browser, clean).click();
    await expect(rows()).toBeElementsArrayOfSize(2);
    await documentTab(browser, path).click();
    await expect(count("101–101 of 101")).toBeDisplayed();
    expect(await cellTexts()).toEqual([
      ["101", "Player 101", "?", "*", "?", "?"],
    ]);
    await searchGames().setValue("Player 49");
    await expect(count("1 match")).toBeDisplayed();
    expect(await cellTexts()).toEqual([
      ["49", "Player 49", "?", "*", "?", "?"],
    ]);
    await button("Clear filters").click();
    await expect(count("1–100 of 101")).toBeDisplayed();
  });

  it("lists the games of a file selected in a folder", async () => {
    await pick("Folder", fixtures);
    await expect(documentTab(browser, fixtures)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await button("damaged.pgn").click();

    await expect(rows()).toBeElementsArrayOfSize(3);
    expect(await cellTexts()).toEqual([
      ["1", "Alpha", "Beta", "1-0", "?", "Example"],
      ["2", "Gamma", "Delta", "*", "?", "Example"],
      ["3", "Epsilon", "Zeta", "0-1", "?", "Example"],
    ]);
    await expect(line()).toHaveText("1 game has a problem.");
    expect(await lineColor()).toBe("#adbbc3");
    const path = pathLine(`${fixtures}/damaged.pgn`);
    const rowBottom =
      (await path.getLocation("y")) + (await path.getSize("height"));
    const lineTop = await line().getLocation("y");
    expect(lineTop - rowBottom).toBeCloseTo(8);
    const lineBottom = lineTop + (await line().getSize("height"));
    expect((await list().getLocation("y")) - lineBottom).toBeCloseTo(4);
  });

  it("says why a file cannot be opened and shows no list", async () => {
    await browser.$("nav").$("aria/Files").click();
    await open(clean);
    await expect(rows()).toBeElementsArrayOfSize(2);
    expect(await cellTexts()).toEqual(cleanRows);
    await open(`${work}/missing.pgn`);

    await expect(line()).toHaveText(
      "This file cannot be opened. No such file or directory (os error 2)",
    );
    expect(await lineColor()).toBe("#ff9b90");
    await expect(list()).not.toExist();
  });

  it("creates an empty file and never replaces a file", async () => {
    const created = `${work}/new.pgn`;
    await pick("New", created);
    await expect(documentTab(browser, created)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(selection()).toBeDisplayed();

    await expect(selection().$("h1")).toHaveText("new.pgn");
    await expect(pathLine(created)).toBeDisplayed();
    await expect(count("0 games")).toBeDisplayed();
    await expect(list()).toBeDisplayed();
    await expect(rows()).toBeElementsArrayOfSize(0);
    expect(readFileSync(created, "utf8")).toBe("");

    writeFileSync(created, "1. e4 *\n");
    await pick("New", created);

    await expect(line()).toHaveText("This file exists already.");
    expect(await lineColor()).toBe("#ff9b90");
    expect(readFileSync(created, "utf8")).toBe("1. e4 *\n");
  });

  it("says why a file cannot be created", async () => {
    await pick("New", `${work}/missing-folder/new.pgn`);

    await expect(line()).toHaveText(
      "This file cannot be created. No such file or directory (os error 2)",
    );
  });

  it("shows an answer that arrives after the page was left and shown again", async () => {
    const slow = `${work}/slow.pgn`;
    const letRustAnswer = await openHeldBack(slow);
    try {
      await browser.$("nav").$("aria/Engines").click();
      await expect(heading()).toHaveText("Engines");
      await documentTab(browser, slow).click();
      await expect(heading()).toHaveText("slow.pgn");
    } finally {
      letRustAnswer();
    }

    await expect(pathLine(slow)).toBeDisplayed();
    await expect(rows()).toBeElementsArrayOfSize(1);
    expect(await cellTexts()).toEqual([["1", "Late", "?", "*", "?", "?"]]);
  });

  it("opens a board while Rust still reads a file", async () => {
    const letRustAnswer = await openHeldBack(`${work}/held.pgn`);
    try {
      await browser.$("header").$("aria/New board").click();
      await expect(tabs()).toBeElementsArrayOfSize(1);
    } finally {
      // A failed test must not leave Rust at the pipe, where it would hold up every later test.
      letRustAnswer();
    }

    await documentTab(browser, `${work}/held.pgn`).click();
    await expect(rows()).toBeElementsArrayOfSize(1);
    await browser.$("header").$("aria/Close New game").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });

  it("opens a late Lichess game behind the selected file and keeps the link", async () => {
    await open(clean);
    await showFiles(browser);
    await replyWith(
      200,
      '[White "Aster"]\n[Black "Birch"]\n[Result "0-1"]\n\n1. f3 e5 2. g4 Qh4# 0-1\n',
    );
    const link = "https://lichess.org/Ab12Cd34";
    await filesAction(browser, "Open", "Open Lichess link…");
    await main().$("aria/Lichess game link").setValue(link);
    await submitAndWait("OpenGameLink", "Open game link", async () => {
      await documentTab(browser, clean).click();
      await expect(pathLine(clean)).toBeDisplayed();
    });
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(documentTab(browser, clean)).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await showFiles(browser);
    await expect(main().$("aria/Lichess game link")).toHaveValue(link);
    await main().$("aria/Close panel").click();
    await browser.$("header").$("aria/Close Aster - Birch").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });

  it("keeps the ZIP choice and the submitted PGN draft when its board opens", async () => {
    const path = `${work}/training.zip`;
    writeFileSync(
      path,
      Buffer.concat([
        ...createZipArchiveSync([
          ZipEntry.createSync("One.pgn", Buffer.from("1. e4 *")),
          ZipEntry.createSync("Two.pgn", Buffer.from("1. d4 *")),
        ]),
      ]),
    );
    await showFiles(browser);
    await filesAction(browser, "Open", "Paste PGN…");
    const text = "1. e4 c5 *";
    await main().$("aria/PGN text").setValue(text);
    const choice = () => main().$('input[value="Two.pgn"]');
    await submitAndWait("OpenPgnText", "Open as new game", async () => {
      await openFile(browser, { kind: "Zip", path });
      await choice().click();
    });
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(choice()).toBeSelected();
    await main().$("form:has(fieldset)").$("button=Cancel").click();
    await expect(main().$("aria/PGN text")).toHaveValue(text);
    await button("Cancel").click();
    await browser.$("header").$("aria/Close New game").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });

  it("keeps the focus on Open after returning to Files before a pasted game opens", async () => {
    await open(clean);
    await showFiles(browser);
    await filesAction(browser, "Open", "Paste PGN…");
    await main().$("aria/PGN text").setValue("1. d4 d5 *");
    const openMenu = () => main().$("button=Open");
    await submitAndWait("OpenPgnText", "Open as new game", async () => {
      await documentTab(browser, clean).click();
      await expect(pathLine(clean)).toBeDisplayed();
      await showFiles(browser);
      await openMenu().click();
      await browser.keys("Escape");
      await expect(openMenu()).toBeFocused();
    });
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(openMenu()).toBeFocused();
    await expect(main().$("aria/PGN text")).toHaveValue("1. d4 d5 *");
    await button("Cancel").click();
    await browser.$("header").$("aria/Close New game").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });

  it("offers to save all games of a pasted text as a database", async () => {
    const game = (white: string) =>
      `[White "${white}"]\n[Black "Ben"]\n\n1. e4 e5 *\n\n`;
    await showFiles(browser);
    await filesAction(browser, "Open", "Paste PGN…");
    await main()
      .$("aria/PGN text")
      .setValue(game("Ada") + game("Cara") + game("Eve"));
    await button("Open as new game").click();
    await expect(tabs()).toBeElementsArrayOfSize(1);
    await expect(main().$("span*=2 more games")).toBeDisplayed();
    await button("Save all 3 as a database").click();
    await expect(
      main().$("span*=Saved 3 games as “Pasted games”."),
    ).toBeDisplayed();
    await expect(tabs()).toBeElementsArrayOfSize(1);
    // The driver focuses a button after its click, which would bring the board back to the front.
    await nativeClick(browser, button("Open database"));
    for (const white of ["Ada", "Cara", "Eve"])
      await expect(main().$(`td=${white}`)).toBeDisplayed();
    await browser.$("header").$("aria/Close Pasted games").click();
    await browser.$("header").$("aria/Close Ada - Ben").click();
    await expect(tabs()).toBeElementsArrayOfSize(0);
  });

  it("keeps its file while another page and a tab are shown", async () => {
    await open(clean);
    await expect(rows()).toBeElementsArrayOfSize(2);

    await browser.$("nav").$("aria/Engines").click();
    await expect(heading()).toHaveText("Engines");
    await browser.$("header").$("aria/New board").click();
    await expect(
      browser.$('header [role="tab"][data-board-tab]'),
    ).toHaveAttribute("aria-selected", "true");
    await expect(heading()).not.toExist();
    await documentTab(browser, clean).click();

    await expect(heading()).toHaveText("clean.pgn");
    await expect(pathLine(clean)).toBeDisplayed();
    expect(await cellTexts()).toEqual(cleanRows);
  });

  it("clears the collection error after restoring the list and reopening PGN files", async () => {
    const files = () => browser.$("nav").$("aria/Files").click();
    const engines = () => browser.$("nav").$("aria/Engines").click();
    const { ZOBRIST_TEST_DATA: data } = process.env;
    const collection = `${data}/io.github.echo8134.zobrist.nightly/files.json`;
    await files();
    await open(clean);
    await expect(pathLine(clean)).toBeDisplayed();
    await expect(rows()).toBeElementsArrayOfSize(2);
    await engines();
    const original = readFileSync(collection);
    try {
      writeFileSync(collection, "[[");
      await files();
      await expect(line()).toHaveText(
        `Could not read the list of files at ${collection}. Your existing PGN files are untouched. Choose Recover file list to restore the last good copy.`,
      );
    } finally {
      writeFileSync(collection, original);
    }

    await engines();
    await files();
    await expect(heading()).toHaveText("Files");
    await expect(line()).not.toExist();
  });
});
