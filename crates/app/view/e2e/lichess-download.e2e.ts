import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { visitPage } from "./desktop-session";
import { answerNextPicker, pick } from "./file-picker";
import { exportOrigin, exportPaths, replyWithPlayerGames } from "./game-export";
import {
  filesAction,
  filesToolbar,
  showFiles,
  showGamesImport,
} from "./library";
import { removeFolder } from "./remove-folder";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);
const original =
  '[Event "Original"]\n[Result "*"]\n\n1. e4 {Keep my note} (1. Nf3) e5 *';
const january =
  "/api/games/user/RookExample?since=1767225600000&until=1769904000000&pgnInJson=true";

const publicGames = 'form[aria-label="Public Lichess games"]';
const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const panel = (app: WebdriverIO.Browser) =>
  main(app).$('section[aria-label="Import from Lichess"]');

async function show(app: WebdriverIO.Browser, page: "User") {
  await app.$("nav").$(`aria/${page}`).click();
  await expect(main(app).$("h1")).toHaveText(page);
}

async function openPanel(app: WebdriverIO.Browser, account: string) {
  await showGamesImport(app, "Lichess");
  await expect(panel(app).$('p[role="status"]')).toHaveText(account);
}

async function connectForDownload(app: WebdriverIO.Browser, work: string) {
  const connect = app.$("button=Connect");
  await expect(connect).toBeEnabled();
  await connect.click();
  await expect(app.$("button=Cancel")).toBeDisplayed();
  const address = new URL(
    readFileSync(
      join(
        work,
        "data",
        "io.github.echo8134.zobrist.nightly",
        "browser-addresses",
      ),
      "utf8",
    ).trim(),
  );
  await fetch(
    `${address.searchParams.get("redirect_uri")}?code=fixture-code&state=${address.searchParams.get("state")}`,
  );
  await expect(app.$('section[aria-labelledby="chess-accounts"]')).toHaveText(
    expect.stringContaining("Connected as RookExample"),
  );
}

describe("downloading public games from My games", () => {
  it("appends only the chosen dates, keeps earlier states, and allows a retry", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "player-export-"));
    const study = join(work, "study.pgn");
    writeFileSync(study, original);
    const events = () =>
      Array.from(
        readFileSync(study, "utf8").matchAll(/^\[Event "([^"]+)"\]/gm),
        ([, event]) => event,
      );
    const bytes = () => readFileSync(study);
    try {
      await replyWithPlayerGames("games");
      await visitPage(
        work,
        "User",
        async (app) => {
          await app.setWindowSize(1280, 800);
          await connectForDownload(app, work);
          await expect(main(app).$(publicGames)).not.toExist();
          await openPanel(app, "Connected as RookExample");
          const account = panel(app).$('p[role="status"]');
          const form = panel(app).$(publicGames);
          const submit = form.$("button=Download games");
          const status = form.$('span[role="status"]');
          const date = (label: string) => form.$(`aria/${label}`);
          const choose = async (path: string | null) => {
            await answerNextPicker("PickPgnPath", path, app);
            await submit.click();
            await app.waitUntil(async () =>
              Boolean(await app.execute("return window.pickerRequest")),
            );
            expect(
              await app.execute("return window.pickerRequest.choice"),
            ).toBe("File");
          };
          await expect(submit).toBeDisabled();
          await date("From").setValue("2026-01-01");
          await date("To").setValue("2026-01-31");
          await expect(account).toHaveText("Connected as RookExample");
          await expect(submit).toBeEnabled();
          expect(await exportPaths()).toEqual([]);
          await choose(null);
          await expect(submit).toBeEnabled();
          expect(await exportPaths()).toEqual([]);
          expect(bytes()).toEqual(Buffer.from(original));
          await date("From").setValue("2026-02-01");
          await expect(form.$('[role="alert"]')).toHaveText(
            "From must be on or before To.",
          );
          await expect(submit).toBeDisabled();
          expect(await exportPaths()).toEqual([]);
          await date("From").setValue("2026-01-01");
          await choose(study);
          await expect(status).toHaveText(
            "RookExample: Added 2 games to study.pgn.",
          );
          expect(await exportPaths()).toEqual([january]);
          expect(bytes().subarray(0, Buffer.byteLength(original))).toEqual(
            Buffer.from(original),
          );
          expect(events()).toEqual(["Original", "January 31", "January 1"]);
          const first = bytes();
          const image = await app.saveScreenshot(
            join(screenshots, "my-games-lichess-download.png"),
          );
          expect([image.readUInt32BE(16), image.readUInt32BE(20)]).toEqual([
            1280, 800,
          ]);

          await replyWithPlayerGames("refused");
          await choose(study);
          await expect(status).toHaveText("RookExample: Player not found.");
          expect(await exportPaths()).toEqual([january]);
          expect(bytes()).toEqual(first);
          await expect(account).toHaveText("Connected as RookExample");
          await replyWithPlayerGames("empty");
          await choose(study);
          await expect(status).toHaveText(
            "RookExample: Added 0 games to study.pgn.",
          );
          expect(await exportPaths()).toEqual([january]);
          expect(bytes()).toEqual(first);
          await replyWithPlayerGames("hold");
          try {
            await answerNextPicker("PickPgnPath", study, app);
            // Deliver both clicks while the first picker answer is still pending.
            await app.execute(
              "arguments[0].click(); arguments[0].click();",
              await submit.getElement(),
            );
            await app.waitUntil(async () => (await exportPaths()).length > 0);
            await show(app, "User");
            await expect(main(app).$("button=Disconnect")).toBeDisabled();
            await expect(main(app).$(publicGames)).not.toExist();
            await app.$("nav").$("aria/Files").click();
            await show(app, "User");
            await expect(main(app).$("button=Disconnect")).toBeDisabled();
            await expect(
              main(app).$("p=Connected as RookExample"),
            ).toBeDisplayed();
            // The Import button of Files leads back to the running download.
            await showFiles(app);
            await filesToolbar(app).$("button=Import").click();
            await expect(status).toHaveText("RookExample: Downloading games…");
          } finally {
            await replyWithPlayerGames("games");
          }
          await expect(status).toHaveText(
            "RookExample: Added 2 games to study.pgn.",
          );
          const completed = bytes();
          await show(app, "User");
          const disconnect = main(app).$("button=Disconnect");
          await expect(disconnect).toBeEnabled();
          await disconnect.click();
          await expect(main(app).$("button=Connect")).toBeDisplayed();
          await openPanel(
            app,
            "No Lichess account is connected. Connect it in User, then return here.",
          );
          await expect(panel(app).$("button=Import games")).not.toExist();
          await expect(panel(app).$("button=Download games")).not.toExist();
          await expect(main(app)).not.toHaveText(
            expect.stringContaining("Added 2 games"),
          );
          expect(bytes()).toEqual(completed);
          expect(await exportPaths()).toEqual([january]);
          expect(bytes().subarray(0, first.length)).toEqual(first);
          expect(events()).toEqual([
            "Original",
            "January 31",
            "January 1",
            "January 31",
            "January 1",
          ]);

          await app.$("nav").$("aria/Files").click();
          await pick("File", study, app);
          await expect(
            app.$('section[aria-label="Selection"]').$(`p=${study}`),
          ).toBeDisplayed();
          await app.$("main:not([hidden])").$("button=Earlier states").click();
          const history = app.$('section[aria-label="Earlier states"]');
          await expect(history.$$("li")).toBeElementsArrayOfSize(2);
          await expect(history.$("aria/State 1")).toHaveText(
            expect.stringContaining(`${Buffer.byteLength(original)} bytes`),
          );
          await expect(history.$("aria/State 2")).toHaveText(
            expect.stringContaining(`${first.length} bytes`),
          );
        },
        { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
      );
    } finally {
      removeFolder(work);
    }
  });

  it("gives up a held download on a second close and keeps the original PGN", () =>
    closeHeldDownload(false));

  it("closes while a game link waits behind a held download", () =>
    closeHeldDownload(true));

  async function closeHeldDownload(openGameLink: boolean) {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "close-download-"));
    const study = join(work, "study.pgn");
    writeFileSync(study, original);
    try {
      await replyWithPlayerGames("hold");
      await visitPage(
        work,
        "User",
        async (app, window) => {
          try {
            await app.$("header").$("aria/New board").click();
            await expect(
              app.$('header [role="tab"][data-board-tab]'),
            ).toHaveText("New game");
            await app.$("nav").$("aria/User").click();
            await connectForDownload(app, work);
            await openPanel(app, "Connected as RookExample");
            const form = panel(app).$(publicGames);
            await form.$("aria/From").setValue("2026-01-01");
            await form.$("aria/To").setValue("2026-01-31");
            const download = form.$("button=Download games");
            await expect(download).toBeEnabled();
            await answerNextPicker("PickPgnPath", study, app);
            await download.click();
            await app.waitUntil(async () =>
              (await exportPaths()).includes(january),
            );

            if (openGameLink) {
              await app.$("nav").$("aria/Files").click();
              await filesAction(app, "Open", "Open Lichess link…");
              await app
                .$("aria/Lichess game link")
                .setValue("https://lichess.org/Ab12Cd34");
              await app.$("button=Open game link").click();
              await expect(
                app.$(
                  'main:not([hidden]) section[aria-label="Lichess"] [role="status"]',
                ),
              ).toHaveText("Opening game…");
              expect(await exportPaths()).toEqual([january]);
            }

            await window.close();
            await expect(
              app.$(
                "p=A download is still running. Zobrist closes when it finishes. Close again to stop it and quit.",
              ),
            ).toBeDisplayed();
            const started = performance.now();
            await window.close();
            await window.waitForExit(2000);
            expect(performance.now() - started).toBeLessThan(2000);
          } finally {
            await replyWithPlayerGames("games");
          }
        },
        { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
      );
      expect(readFileSync(study)).toEqual(Buffer.from(original));
      await visitPage(work, "Files", async (app) => {
        await expect(app.$('header [role="tab"][data-board-tab]')).toHaveText(
          "New game",
        );
        await pick("File", study, app);
        await expect(
          app.$('section[aria-label="Selection"]').$(`p=${study}`),
        ).toBeDisplayed();
        await app.$("button=Earlier states").click();
        await expect(
          app
            .$('section[aria-label="Earlier states"]')
            .$("p=No earlier states."),
        ).toBeDisplayed();
      });
    } finally {
      removeFolder(work);
    }
  }
});
