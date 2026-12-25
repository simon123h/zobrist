import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { expect } from "@wdio/globals";
import { expectMove } from "./board";
import { expectNumbers } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import {
  documentTab,
  expectFilePickerReady,
  expectSelectedCollection,
} from "./library";
import { nativeKey } from "./native-key";
import { temporaryFolder } from "./remove-folder";

const game = (tags: Record<string, string>, moves: string) =>
  `${Object.entries(tags)
    .map(([name, value]) => `[${name} "${value}"]`)
    .join("\n")}\n\n${moves} ${tags["Result"]}\n`;
const games = [
  game(
    { White: "Ada", Black: "Lena", Date: "2024.03.01", Result: "0-1" },
    "1. e4 c6 2. d4 d5 3. e5 Bf5 4. Nf3 e6",
  ),
  game(
    { White: "Ben", Black: "Lena", Date: "2025.03.01", Result: "1/2-1/2" },
    "1. e4 c6 2. d4 d5 3. e5 Bf5 4. h4 h5",
  ),
  game(
    { White: "Ada", Black: "Lena", Date: "2023.03.01", Result: "1-0" },
    "1. d4 d5 2. Bf4 Nf6",
  ),
  game(
    { White: "Lena", Black: "Ben", Date: "2025.04.01", Result: "1-0" },
    "1. c4 e5",
  ),
];

describe("preparing against a player", () => {
  it("finds the opponent, shows how the openings score and puts a line on the board", async () => {
    using work = temporaryFolder();
    const source = join(work.path, "Club.pgn");
    const path = join(work.path, "Club.zobrist");
    writeFileSync(source, games.join("\n"));
    await visitPage(work.path, "Files", async (app) => {
      const main = () => app.$("main:not([hidden])");
      const dialog = () => app.$("dialog:modal");
      const expectRows = (table: string, rows: string[][]) =>
        app.waitUntil(
          async () =>
            isDeepStrictEqual(
              await app.execute<string[][], [string]>(
                `return Array.from(document.querySelectorAll(arguments[0]), row => Array.from(row.cells, cell => cell.textContent))`,
                `dialog table[aria-label="${table}"]:not([aria-busy="true"]) tbody tr`,
              ),
              rows,
            ),
          { timeoutMsg: `Expected ${table} ${JSON.stringify(rows)}` },
        );
      await expectFilePickerReady(app);
      await importPgn(app, source, path);
      await expectSelectedCollection(app, path);
      await main().$("button=Club.zobrist").click();
      await expectNumbers(app, [1, 2, 3, 4]);
      expect(await main().$('[role="toolbar"]').getSize("height")).toBe(34);

      await main().$("button=Prepare").click();
      await expect(dialog().$("h2")).toHaveText("Prepare against a player");
      await expect(dialog().$("aria/Find your opponent")).toBeFocused();
      await expectRows("Players", [
        ["Lena", "4", "62.5%", "–", "2023–2025"],
        ["Ada", "2", "50%", "–", "2023–2024"],
        ["Ben", "2", "25%", "–", "2025"],
      ]);
      await app.keys("LEN");
      await expectRows("Players", [["Lena", "4", "62.5%", "–", "2023–2025"]]);
      nativeKey("enter");

      await expect(dialog().$("h2")).toHaveText("Prepare against Lena");
      await expect(dialog().$("button=You play White")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await expect(dialog().$('[role="status"]')).toHaveText(
        "3 games with Black: 1 won, 1 drawn, 1 lost. Every score is that of Lena.",
      );
      const caroKann = ["Caro-Kann Defense 1. e4 c6", "2", "75%", "2025"];
      const london = ["Queen's Pawn Game 1. d4", "1", "0%", "2023"];
      await expectRows("Openings", [caroKann, london]);
      await expectRows("Variations", [["Advance Variation", "2", "75%"]]);
      await expect(dialog().$("p=1. e4 c6 2. d4 d5 3. e5 Bf5")).toBeDisplayed();

      await dialog().$("button=You play Black").click();
      await expectRows("Openings", [
        ["English Opening 1. c4", "1", "100%", "2025"],
      ]);
      await dialog().$("button=Open on the board").click();
      await expectMove(app, "c4");
      await expect(app.$("main[data-game] .orientation-black")).toExist();
      await documentTab(app, path).click();
      await main().$("button=Prepare").click();
      await dialog().$("button=You play White").click();
      await expectRows("Openings", [caroKann, london]);
      await dialog().$("button=Open on the board").click();
      await expectMove(app, "Bf5");

      // The window comes back as it was.
      await documentTab(app, path).click();
      await main().$("button=Prepare").click();
      await dialog().$("button*=Queen's Pawn Game").click();
      await app.keys("Escape");
      await expect(dialog()).not.toExist();
      await expect(main().$("button=Prepare")).toBeFocused();
      await main().$("button=Prepare").click();
      const latest = dialog().$('section[aria-label="Queen\'s Pawn Game"]');
      await latest.$("button*=Ada – Lena").click();
      await expect(app.$("header").$("aria/Ada - Lena")).toBeDisplayed();

      await documentTab(app, path).click();
      await main().$("button=Prepare").click();
      // Until the openings are there the button is off and a click has no effect.
      await dialog().$("button=Show games").waitForEnabled();
      await dialog().$("button=Show games").click();
      await expectNumbers(app, [1, 2, 3]);
      const filters = main().$('fieldset[aria-label="Searches and filters"]');
      await filters.$("aria/Remove filter Black is Lena").click();

      // The other filters of the page also limit the preparation.
      await main().$("button*=Filter").click();
      await dialog().$("aria/From year").setValue("2025");
      await dialog().$('button[type="submit"][form]').click();
      await expectNumbers(app, [2, 4]);
      await main().$("button=Prepare").click();
      await expect(
        dialog().$("p=Only games behind the filters count: Year from 2025"),
      ).toBeDisplayed();
      await expectRows("Openings", [
        ["Caro-Kann Defense 1. e4 c6", "1", "50%", "2025"],
      ]);
      await dialog().$("button=Other player").click();
      await expectRows("Players", [
        ["Ben", "2", "25%", "–", "2025"],
        ["Lena", "2", "75%", "–", "2025"],
      ]);
      await dialog().$("button=Ben").click();
      await expect(dialog().$('[role="status"]')).toHaveText(
        "1 game with Black: 0 won, 0 drawn, 1 lost. Every score is that of Ben.",
      );
    });
  });
});
