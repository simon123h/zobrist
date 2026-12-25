import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { expectMove } from "./board";
import { makeProfile, visitPage } from "./desktop-session";
import { showGamesImport } from "./library";
import { removeFolder } from "./remove-folder";

const database = fileURLToPath(
  new URL("../../../store/tests/fixtures/version-2.zobrist", import.meta.url),
);

// These files and values are what version 0.5.0 left behind, with a made-up grant. A test that
// needs a change here breaks the update of a player.
const accounts =
  '{"lichess":{"id":"rookexample","username":"RookExample","token":"fixture-only-grant","studyRead":true}}';
const files = (work: string) => ({
  "accounts.json": accounts,
  "chess-com.json": '{"username":"knightsample"}',
  "settings.json":
    '{"pieceSet":"chessnut","boardPalette":"green","showCoordinates":true,"pieceSize":100,"highlightRepertoire":false}',
  "boards.json":
    '{"boards":[{"game":"1. e4 *\\n","place":[0],"origin":null}],"selected":0}',
  "databases.json": JSON.stringify([join(work, "Club.zobrist")]),
  "engines.json": JSON.stringify([join(work, "engine-a")]),
});

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const chosen = (app: WebdriverIO.Browser, label: string) =>
  main(app).$(`.//label[normalize-space(text())="${label}"]/input`);

describe("an update from version 0.5.0", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "zobrist-update-"));
  });
  afterEach(() => removeFolder(work));

  it("keeps the connections, settings, open games, databases and engines", async () => {
    const data = join(work, "data");
    const profile = join(data, "io.github.echo8134.zobrist.nightly");
    makeProfile(data);
    copyFileSync(database, join(work, "Club.zobrist"));
    writeFileSync(join(work, "engine-a"), "#!/bin/sh\n", { mode: 0o700 });
    for (const [name, content] of Object.entries(files(work)))
      writeFileSync(join(profile, name), content);
    // The window stores the theme itself, so only a window can write it.
    await visitPage(work, "Files", async (app) => {
      await app.execute('localStorage.setItem("zobrist.theme", "sepia")');
    });

    await visitPage(work, "User", async (app) => {
      await expect(
        main(app).$('section[aria-labelledby="chess-accounts"]'),
      ).toHaveText(expect.stringContaining("Connected as RookExample"));
      await expect(app.$("html")).toHaveAttribute("data-theme", "sepia");

      await app.$("nav").$("aria/Settings").click();
      await main(app).$("button=Board appearance").click();
      await expect(chosen(app, "Green")).toBeChecked();
      await expect(chosen(app, "Chessnut")).toBeChecked();

      await app.$("nav").$("aria/Engines").click();
      await expect(main(app).$("strong=engine-a")).toBeDisplayed();

      await showGamesImport(app, "Chess.com");
      await expect(
        main(app).$('section[aria-label="Import from Chess.com"]'),
      ).toHaveText(expect.stringContaining("knightsample"));

      await app.$("header [role=tab][data-board-tab]").click();
      await expectMove(app, "e4");

      await app.$("nav").$("aria/Files").click();
      await main(app).$("button*=Club").click();
      await expect(main(app).$("table")).toBeDisplayed();
    });
    expect(readFileSync(join(profile, "accounts.json"), "utf8")).toBe(accounts);
  }).timeout(60_000);
});
