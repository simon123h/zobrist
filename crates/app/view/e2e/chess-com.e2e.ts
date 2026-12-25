import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { play } from "./board";
import { visitPage } from "./desktop-session";
import { expectText } from "./expect-text";
import { refuseTournamentList } from "./game-export";
import { documentTab, showGamesImport } from "./library";
import { removeFolder } from "./remove-folder";

const archive = "GET /pub/player/rookexample/games/2024/02/pgn";

const archived = (
  id: number,
  white: string,
  black: string,
  result: string,
  moves: string,
) => `[Event "Live Chess"]
[Site "Chess.com"]
[Date "2024.02.03"]
[White "${white}"]
[Black "${black}"]
[Result "${result}"]
[Link "https://www.chess.com/game/live/${id}"]

${moves} ${result}
`;

const february = [
  archived(123, "RookExample", "Aster", "1-0", "1. e4 c5 2. Nf3 d6"),
  archived(456, "Birch", "RookExample", "0-1", "1. d4 d5 2. c4 e6"),
].join("\n\n");

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const collections = (app: WebdriverIO.Browser) =>
  main(app).$$('ul[aria-label="My games databases"] li');
const panel = (app: WebdriverIO.Browser) =>
  main(app).$('section[aria-label="Import from Chess.com"]');

const nameField = (app: WebdriverIO.Browser) => panel(app).$("input");
const saveButton = (app: WebdriverIO.Browser) =>
  panel(app).$("button=Save username");
const removeButton = (app: WebdriverIO.Browser) =>
  panel(app).$("button=Remove");

async function saveName(app: WebdriverIO.Browser) {
  await nameField(app).setValue("RookExample");
  await saveButton(app).click();
  await expect(removeButton(app)).toBeEnabled();
  await expect(panel(app)).toHaveText(
    expect.stringContaining("Public username rookexample, not verified"),
  );
}

async function expectCollections(app: WebdriverIO.Browser, count: number) {
  await app.$("nav").$("aria/My games").click();
  await expect(main(app).$("h1")).toHaveText("My games");
  await expect(collections(app)).toBeElementsArrayOfSize(count);
}

async function chooseFebruary(app: WebdriverIO.Browser) {
  const form = panel(app).$('form[aria-label="Public Chess.com games"]');
  await form.waitForDisplayed();
  await expect(form.$$("select")).toBeElementsArrayOfSize(2);
  for (const [position, value] of ["02", "2024"].entries()) {
    // WebDriver cannot interact with the platform's native select popup.
    await app.execute(
      `const select = arguments[0].querySelectorAll("select")[arguments[1]];
       select.value = arguments[2];
       select.dispatchEvent(new Event("change", { bubbles: true }));`,
      await form.getElement(),
      position,
      value,
    );
  }
  const chosen = await form.$$("select").map((select) => select.getValue());
  expect(chosen).toEqual(["02", "2024"]);
}

async function startImport(app: WebdriverIO.Browser) {
  const start = panel(app).$("button=Import games");
  await expect(start).toBeEnabled();
  await start.click();
}

describe("public Chess.com games", () => {
  let work: string;
  let collection: string;
  let server: Server;
  let port: string;
  let status: number;
  let hold: boolean;
  let requests: string[];

  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), "zobrist-chess-com-"));
    collection = join(
      work,
      "data/io.github.echo8134.zobrist.nightly/Databases",
      "Chess.com rookexample.zobrist",
    );
    status = 200;
    hold = false;
    requests = [];
    server = createServer(async (request, response) => {
      if (refuseTournamentList(request, response)) return;
      requests.push(`${request.method} ${request.url}`);
      const answer =
        request.headers.cookie || request.headers.authorization ? 400 : status;
      if (hold) await once(server, "release");
      response
        .writeHead(answer, { "Content-Type": "application/x-chess-pgn" })
        .end(answer === 200 ? february : "");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Expected a port");
    port = String(address.port);
  });
  afterEach(() => {
    server.close();
    removeFolder(work);
  });

  const visit = (
    page: string,
    check: (app: WebdriverIO.Browser) => Promise<void>,
  ) => visitPage(work, page, check, { ZOBRIST_TEST_EXPORT_PORT: port });

  it("imports a chosen month once and keeps the games after a restart and after the name is removed", async () => {
    await visit("My games", async (app) => {
      await showGamesImport(app, "Chess.com");
      await nameField(app).setValue("rook/example");
      await saveButton(app).click();
      await expect(panel(app).$('[role="alert"]')).toBeDisplayed();
      await expect(removeButton(app)).not.toExist();

      await saveName(app);
      await expect(panel(app).$("select")).toBeFocused();
      await chooseFebruary(app);
      expect(requests).toEqual([]);

      await startImport(app);
      await expect(panel(app).$("output")).toHaveText(
        "Added 2 games to Chess.com rookexample.",
      );
      expect(requests).toEqual([archive]);
      await panel(app).$("button=Open database").click();
      await expect(documentTab(app, collection)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      await expectCollections(app, 1);
    });

    const imported = readFileSync(collection);
    await visit("My games", async (app) => {
      await main(app)
        .$('ul[aria-label="My games databases"] li button')
        .click();
      await expect(documentTab(app, collection)).toHaveAttribute(
        "aria-selected",
        "true",
      );
      const details = main(app).$('section[aria-label="Selected database"]');
      await expect(details.$("span=2 games")).toBeDisplayed();
      for (const [number, title, from, to] of [
        [1, "RookExample – Aster", "e2", "e4"],
        [2, "Birch – RookExample", "d2", "d4"],
      ] as const) {
        await documentTab(app, collection).click();
        await main(app).$(`aria/Preview game ${number}`).click();
        const preview = main(app).$('aside[aria-label="Game preview"]');
        await expect(preview.$("h2")).toHaveText(title);
        await main(app).$(`aria/Preview game ${number}`).click();
        await app.keys("Enter");
        await expectText(
          () => app.$('header [data-board-tab][aria-selected="true"]'),
          title.replace("–", "-"),
        );
        await play(app, from, to, to);
      }
      expect(requests).toEqual([archive]);

      await showGamesImport(app, "Chess.com");
      await chooseFebruary(app);
      await startImport(app);
      await expect(panel(app).$("output")).toHaveText(
        "No new games. Skipped 2 games already in the database.",
      );
      expect(requests).toEqual([archive, archive]);
      expect(readFileSync(collection)).toEqual(imported);

      await removeButton(app).click();
      await expect(removeButton(app)).not.toExist();
      await expect(nameField(app)).toHaveValue("");
      await expect(nameField(app)).toBeFocused();
      await expect(panel(app).$("button=Import games")).not.toExist();
      await expectCollections(app, 1);
      expect(readFileSync(collection)).toEqual(imported);
      expect(requests).toEqual([archive, archive]);
    });
  }).timeout(180_000);

  it("adds nothing when the import is cancelled or refused, then allows a retry", async () => {
    await visit("My games", async (app) => {
      await showGamesImport(app, "Chess.com");
      await saveName(app);
      await chooseFebruary(app);
      const output = () => panel(app).$("output");

      hold = true;
      try {
        await startImport(app);
        await app.waitUntil(() => requests.length === 1);
        await panel(app).$("button=Cancel import").click();
        await expect(output()).toHaveText(
          "Import cancelled. No games were added.",
        );
      } finally {
        // The app cannot close while a request is still held.
        hold = false;
        server.emit("release");
      }

      status = 404;
      await startImport(app);
      await expect(output()).toHaveText(
        "Chess.com could not find this player or month.",
      );
      expect(existsSync(collection)).toBe(false);
      await expectCollections(app, 0);
      await showGamesImport(app, "Chess.com");

      // A game kept from the cancelled import would count as skipped here.
      status = 200;
      await startImport(app);
      await expect(output()).toHaveText(
        "Added 2 games to Chess.com rookexample.",
      );
      await expectCollections(app, 1);
      expect(requests).toEqual([archive, archive, archive]);
    });
  }).timeout(120_000);
});
