import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { shareApp, type Visit, visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import {
  allCollections,
  expectFilePickerReady,
  expectSelectedCollection,
} from "./library";
import { removeFolder } from "./remove-folder";
import { inWindow } from "./tiles";

export const root = fileURLToPath(new URL("../../../../", import.meta.url));
export const fixture = join(root, "crates/cli/tests/fixtures/browse.pgn");
export const table = 'main:not([hidden]) table[aria-label="Database games"]';

export async function expectNumbers(
  app: WebdriverIO.Browser,
  numbers: number[],
) {
  let actual: number[] = [];
  await app
    .waitUntil(async () => {
      actual = await inWindow<number[]>(
        app,
        `return Array.from(document.querySelectorAll(arguments[0]), cell => Number(cell.textContent))`,
        `${table} tbody tr td:first-child`,
      );
      return isDeepStrictEqual(actual, numbers);
    })
    .catch((cause: unknown) => {
      throw new Error(
        `Expected game numbers ${numbers.join(", ")}, found ${actual.join(", ") || "none"}`,
        { cause },
      );
    });
}

/** Starts an app and imports the four games of the fixture into the collection at `path`. */
export function importFixture(directory: string, path: string, visit: Visit) {
  return visitPage(directory, "Files", async (app, window) => {
    await expectFilePickerReady(app);
    await importPgn(app, fixture, path);
    await expectSelectedCollection(app, path);
    await app.$("main:not([hidden])").$("button=Browse.zobrist").click();
    await expectNumbers(app, [1, 2, 3, 4]);
    await visit(app, window);
  });
}

/**
 * Shares one app that lists Browse.zobrist, and Other.zobrist with the same games if `pair` is set.
 * Every test starts on the games of Browse.zobrist and must leave both files as they were.
 */
export function shareCollections(pair: boolean) {
  let browse = "";
  let other = "";
  const inApp = shareApp(async (visit) => {
    const directory = mkdtempSync(join(tmpdir(), "zobrist-games-"));
    browse = join(directory, "Browse.zobrist");
    other = join(directory, "Other.zobrist");
    try {
      await importFixture(directory, browse, async (app, window) => {
        if (pair) await importPgn(app, fixture, other);
        await visit(app, window);
      });
    } finally {
      removeFolder(directory);
    }
  });
  return (
    check: (
      app: WebdriverIO.Browser,
      browse: string,
      other: string,
    ) => Promise<void>,
  ) =>
    inApp(async (app) => {
      await allCollections(app);
      await app
        .$('section[aria-label="General"]')
        .$("aria/Browse.zobrist")
        .click();
      await expectSelectedCollection(app, browse);
      await expectNumbers(app, [1, 2, 3, 4]);
      await check(app, browse, other);
    });
}
