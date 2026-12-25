import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { chooseBoardTool, showBoardTile } from "./board";
import { visitPage } from "./desktop-session";
import { refuseTournamentList } from "./game-export";
import { nativePointer } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { tile } from "./tiles";

const tables = fileURLToPath(
  new URL("../../tests/fixtures/syzygy", import.meta.url),
);

describe("tablebase files on the computer", () => {
  it("answers from the chosen folder without Lichess until the player forgets it", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-tablebase-"));
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    const folder = join(work, "syzygy");
    const choice = join(profile, "tablebase-folder.json");
    try {
      mkdirSync(profile, { recursive: true });
      cpSync(tables, folder, { recursive: true });
      writeFileSync(choice, JSON.stringify(folder));
      await visitPage(work, "Settings", async (app) => {
        const page = app.$('main[data-section="Settings"]:not([hidden])');
        await page.$("button=Endgame tablebases").click();
        const settings = app.$('[aria-label="Endgame tablebases"]');
        const summary = settings.$("p=10 files · endgames with up to 3 pieces");
        await expect(summary).toBeDisplayed();
        await expect(settings).toHaveText(expect.stringContaining(folder));

        await app.$("header").$("aria/New board").click();
        await showBoardTile("Endgame tablebase", app);
        const tablebase = tile("Endgame tablebase", app);
        // Without an answer from a file, the tile offers Lichess and names it.
        await tablebase.$("button=Ask Lichess").click();
        await chooseBoardTool("Edit", "Set up position…", app);
        const board = app.$("main:not([hidden])");
        await board.$("aria/FEN").setValue("4k3/3Q4/8/8/8/8/8/K7 b - - 17 42");
        await board.$("aria/Use position").click();
        await expect(tablebase.$('[role="status"]')).toHaveText(
          "Black to move: Draw · Your tablebase files",
        );
        // Lichess stays allowed for other positions, so the player can still stop it here.
        await tablebase.$("button=Stop asking Lichess").click();
        await expect(tablebase.$("button=Stop asking Lichess")).not.toExist();
        await expect(tablebase.$("button=Ask Lichess")).not.toExist();
        await expect(tablebase.$$("tbody tr")).toBeElementsArrayOfSize(2);
        await tablebase.$("aria/Play Kf8").click();
        await expect(tablebase.$('[role="status"]')).toHaveText(
          expect.stringContaining("White to move: Win · DTZ "),
        );

        // With Settings beside the board, the tile follows the change at once.
        const points = String(
          await app.execute(
            `
          const r = arguments[0].getBoundingClientRect();
          return [screenX+r.x+r.width/2,screenY+r.y+r.height/2,screenX+innerWidth*0.8,screenY+innerHeight/2].map(Math.floor).join(" ");
        `,
            await app.$("nav").$("aria/Settings").getElement(),
          ),
        ).split(" ");
        try {
          nativePointer(
            "move",
            ...points.slice(0, 2),
            "press",
            "1",
            "move",
            ...points.slice(2),
          );
          await expect(app.$("div=Place on right")).toBeDisplayed();
        } finally {
          nativePointer("release", "1");
        }
        await page.$("button=Endgame tablebases").click();
        await expect(tablebase.$('[role="status"]')).toBeExisting();
        await settings.$("button=Stop using these files").click();
        await expect(summary).not.toExist();
        await expect(tablebase.$('[role="status"]')).not.toExist();
        await expect(tablebase.$("button=Ask Lichess")).toBeExisting();
        expect(readFileSync(choice, "utf8")).toBe("null");
      });
    } finally {
      removeFolder(work);
    }
  });

  it("downloads the tables, leaves none after a cancellation and then uses them", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-tablebase-download-"));
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    const folder = join(profile, "tablebases");
    const requests: string[] = [];
    let stalled = true;
    // The third table arrives in part until the player has cancelled once.
    const mirror = createServer((request, response) => {
      if (refuseTournamentList(request, response)) return;
      const [, name = ""] =
        /^\/tables\/standard\/3-4-5-(?:wdl|dtz)\/(\w+\.rtb[wz])$/.exec(
          request.url ?? "",
        ) ?? [];
      requests.push(request.url ?? "");
      const table = readFileSync(join(tables, name));
      response.writeHead(200, { "Content-Length": table.length });
      if (stalled && requests.length === 3)
        response.write(table.subarray(0, 40));
      else response.end(table);
    });
    mirror.listen(0, "127.0.0.1");
    await once(mirror, "listening");
    const address = mirror.address();
    if (!address || typeof address === "string") throw new Error("No port.");
    try {
      await visitPage(
        work,
        "Settings",
        async (app) => {
          const page = app.$('main[data-section="Settings"]:not([hidden])');
          await page.$("button=Endgame tablebases").click();
          const settings = app.$('[aria-label="Endgame tablebases"]');
          const download = settings.$(
            "button=Download up to 5 pieces · 0.03 MB",
          );
          await download.click();
          await expect(settings.$('[role="status"]')).toHaveText(
            expect.stringContaining("Downloading "),
          );
          await app.waitUntil(() => requests.length === 3);
          expect(readdirSync(folder)).toContain("KPvK.rtbw");
          await settings.$("aria/Cancel download").click();
          stalled = false;
          mirror.closeAllConnections();
          await expect(settings.$('[role="status"]')).not.toExist();
          await expect(download).toBeEnabled();
          expect(existsSync(folder)).toBe(false);
          await expect(settings.$('[role="alert"]')).not.toExist();

          await download.click();
          await expect(
            settings.$("p=10 files · endgames with up to 3 pieces"),
          ).toBeDisplayed();
          await expect(settings).toHaveText(expect.stringContaining(folder));
          await expect(download).not.toExist();
          expect(requests.slice(3).sort()).toEqual(
            ["B", "N", "P", "Q", "R"]
              .flatMap((piece) => [
                `/tables/standard/3-4-5-dtz/K${piece}vK.rtbz`,
                `/tables/standard/3-4-5-wdl/K${piece}vK.rtbw`,
              ])
              .sort(),
          );
        },
        { ZOBRIST_TEST_EXPORT_PORT: String(address.port) },
      );
    } finally {
      mirror.closeAllConnections();
      mirror.close();
      removeFolder(work);
    }
  });
});
