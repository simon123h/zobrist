import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { reload } from "./board";
import { visitPage } from "./desktop-session";
import { answerNextPicker, openFile } from "./file-picker";
import {
  allCollections,
  documentTab,
  expectSelectedCollection,
  showFiles,
} from "./library";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
let app: WebdriverIO.Browser;
const main = () => app.$("main:not([hidden])");
const entry = () =>
  main().$(
    'section[aria-label="Databases"] button[aria-label="Masters.zobrist"]',
  );
const refresh = () =>
  main().$('section[aria-label="Selected database"] h2 button');
const count = () => main().$("span=2 games");

function databaseCommand(...args: string[]) {
  return execFileSync(
    join(root, "target/debug/zobrist"),
    ["database", ...args],
    { cwd: root, encoding: "utf8" },
  );
}

async function choose(path: string | null) {
  await openFile(app, path ? { path, kind: "Zobrist" } : null);
}

describe("local databases", () => {
  it("remembers verified collections and removes only the reference", async () => {
    const directory = mkdtempSync(join(tmpdir(), "zobrist-databases-"));
    const database = join(directory, "Masters.zobrist");
    const invalid = join(directory, "Invalid.zobrist");
    try {
      databaseCommand(
        "create",
        "crates/cli/tests/fixtures/clean.pgn",
        database,
      );
      writeFileSync(invalid, "invalid");
      await visitPage(directory, "Files", async (session) => {
        app = session;
        await choose(database);
        await expectSelectedCollection(app, database);
        await expect(refresh()).toBeDisplayed();
        await expect(count()).toBeDisplayed();
        const picture = await app.saveScreenshot(
          join(root, "target/e2e/databases-local.png"),
        );
        expect([picture.readUInt32BE(16), picture.readUInt32BE(20)]).toEqual([
          1280, 800,
        ]);

        await choose(database);
        await expectSelectedCollection(app, database);
        await choose(null);
        await expect(main().$("h1")).toHaveText("Files");
        await expect(documentTab(app, database)).toHaveAttribute(
          "aria-selected",
          "false",
        );
        await reload(app);
        await showFiles(app);
        const overview = main().$('section[aria-label="Databases"]');
        await main().$("aria/List").click();
        const group = overview.$('section[aria-label="General"]');
        await expect(group.$("h2")).toHaveText(/^General\s*1$/);
        await expect(group.$("h2 span")).toHaveText("1");
        await expect(
          overview.$$('button[aria-label="Masters.zobrist"]'),
        ).toBeElementsArrayOfSize(1);
        await expect(entry()).toBeEnabled();
        await nativeClick(app, entry(), "middle");
        await expect(documentTab(app, database)).toHaveAttribute(
          "aria-selected",
          "false",
        );
        await expect(entry()).toBeDisplayed();
        await documentTab(app, database).click();
        await expectSelectedCollection(app, database);
        await expect(count()).toBeDisplayed();

        await choose(invalid);
        await expect(main().$("div > p[role=status]")).toHaveText(
          "Not a zobrist database",
        );
        await expect(
          main().$('button[aria-label="Invalid.zobrist"]'),
        ).not.toExist();
        await documentTab(app, database).click();
        const moved = join(directory, "Moved.zobrist");
        renameSync(database, moved);
        await refresh().click();
        await expect(
          main().$('section[aria-label="Selected database"] p[role="status"]'),
        ).toHaveText("File unavailable");
        await expect(count()).not.toExist();
        renameSync(moved, database);
        await refresh().click();
        await expect(count()).toBeDisplayed();

        await allCollections(app);
        await expect(
          main().$('button[aria-label="Invalid.zobrist"]'),
        ).not.toExist();
        const manage = async (name: string) => {
          await main().$("aria/Manage Masters.zobrist").click();
          const command = app
            .$('[role="menu"][aria-label="Manage database"]')
            .$(`aria/${name}`);
          await expect(command).toBeDisplayed();
          return command;
        };
        const suggestion = async (name: string, destination: string | null) => {
          const command = await manage(name);
          await answerNextPicker("PickNewDatabasePath", destination, app);
          await command.click();
          await app.waitUntil(() =>
            app.execute<boolean, []>("return Boolean(window.pickerRequest)"),
          );
          return app.execute("return window.pickerRequest");
        };
        const [day] = execFileSync("date", ["+%F"], {
          encoding: "utf8",
        }).split("\n");
        const backup = join(directory, "Backup.zobrist");
        expect(await suggestion("Save backup…", backup)).toEqual({
          type: "PickNewDatabasePath",
          backup: true,
          name: `Masters backup ${day}`,
        });
        await expect(main().$(`p=Backup saved to ${backup}`)).toBeDisplayed();
        expect(existsSync(backup)).toBe(true);
        await expect(
          main().$('button[aria-label="Backup.zobrist"]'),
        ).not.toExist();
        expect(await suggestion("Make a copy…", null)).toEqual({
          type: "PickNewDatabasePath",
          backup: false,
          name: "Masters copy",
        });

        await main().$("aria/Manage Masters.zobrist").click();
        await app
          .$('[role="menu"][aria-label="Manage database"]')
          .$("button=Remove from Files")
          .click();
        await expect(entry()).not.toExist();
        await expect(documentTab(app, database)).not.toExist();
        await reload(app);
        await showFiles(app);
        await expect(main().$("h2=Open a file to get started")).toBeDisplayed();
        await expect(entry()).not.toExist();
      });
      expect(databaseCommand("info", database)).toBe("games: 2\n");
    } finally {
      removeFolder(directory);
    }
  });
});
