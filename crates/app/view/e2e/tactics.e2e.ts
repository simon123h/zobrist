import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { expectMove, playExercise } from "./board";
import { fixture, root, table } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import { documentTab, expectFilePickerReady } from "./library";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { choose as chooseEntry } from "./tiles";

/** Ada, who plays in every game, went wrong in the first two and Ben in the last. */
const analysed = `[White "Ben"]
[Black "Ada"]
[Date "2024.03.01"]

1. e4 e5 2. Nf3 d6 3. d4 Bg4 $6 {[%eval 1.20]} (3... exd4 {[%eval 0.45]} 4. Nxd4 Nf6 5. Nc3) 4. dxe5 *

[White "Ada"]
[Black "Cora"]
[Date "2025.03.02"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nd4 4. Nxe5 $2 {[%eval -1.50]} (4. Nxd4 {[%eval 0.80]} 4... exd4 5. O-O) 4... Qg5 *

[White "Ben"]
[Black "Ada"]

1. f4 $6 {[%eval -0.60]} (1. e4 {[%eval 0.30]}) 1... e5 *
`;
const longName = `Dora ${"von und zu Langenfeld ".repeat(6)}`.trim();
const later = `[White "${longName}"]
[Black "Ada"]

1. g4 $4 {[%eval -1.90]} (1. d4 {[%eval 0.20]}) 1... d5 *
`;

describe("the page Tactics", () => {
  it("asks for better moves in the marked positions of a database", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-tactics-"));
    const source = join(work, "Analysed.pgn");
    writeFileSync(source, analysed);
    const laterSource = join(work, "Later.pgn");
    writeFileSync(laterSource, later);
    const screenshots = join(root, "target/e2e");
    mkdirSync(screenshots, { recursive: true });
    try {
      await visitPage(work, "Files", async (app) => {
        await expectFilePickerReady(app);
        const marked = join(work, "Marked.zobrist");
        const plain = join(work, "Plain.zobrist");
        await importPgn(app, source, marked);
        await importPgn(app, fixture, plain);
        const other = join(work, "Later.zobrist");
        await importPgn(app, laterSource, other);
        const main = () => app.$("main:not([hidden])");
        const bar = () => main().$('[role="toolbar"][aria-label="Tactics"]');
        const choice = (menu: string) =>
          bar().$(`button[aria-label^="${menu}: "]`);
        const choose = async (menu: string, entry: string) => {
          await (menu === "Open"
            ? bar().$("button=Open")
            : choice(menu)
          ).click();
          await bar()
            .$(`[role="menu"][aria-label="${menu}"]`)
            .$(`button[aria-label="${entry}"]`)
            .click();
        };
        const panel = () => main().$('section[aria-label="Exercise"]');
        const verdict = () => panel().$('[role="status"]');
        const pager = () => panel().$('nav[aria-label="Positions"]').$("span");
        await app.$("nav").$("button=Tactics").click();
        await expect(
          main().$("p*=Choose a database with analysed games."),
        ).toBeDisplayed();
        await choose("Open", "Marked");
        await expect(choice("Mistakes by")).toHaveText("Ada");
        await expect(panel().$("h2")).toHaveText("Black to move");
        await expect(
          panel().$("p=The game went 3... Bg4?!. Find a better move."),
        ).toBeDisplayed();
        await expect(pager()).toHaveText("1 of 2");
        await expect(main().$("ul")).not.toExist();

        await playExercise(app, "black", "g8", "f6");
        await expect(verdict()).toHaveText(
          "3... Nf6 is not marked as better here. Try another move.",
        );
        // The knight is back, or it could not make this move again.
        await playExercise(app, "black", "c8", "g4");
        await expect(verdict()).toHaveText(
          "That is the move from the game. Try another one.",
        );
        await playExercise(app, "black", "g8", "f6");
        await expect(verdict()).toHaveText(
          "3... Nf6 is not marked as better here. Try another move.",
        );
        await playExercise(app, "black", "e5", "d4");
        await expect(verdict()).toHaveText("3... exd4 is right.");
        await expect(panel().$("li")).toHaveText(
          "+0.45 3... exd4 4. Nxd4 Nf6 5. Nc3",
        );
        await app.saveScreenshot(join(screenshots, "tactics-solved.png"));

        await panel().$("button=Next position").click();
        await expect(panel().$("h2")).toHaveText("White to move");
        await expect(pager()).toHaveText("2 of 2");
        await panel().$("button=Show solution").click();
        await expect(verdict()).toHaveText("4. Nxd4 was better.");
        await expect(panel().$("button=Next position")).toBeDisabled();

        await panel().$("button=Open game").click();
        await app.$("main[data-game]").waitForDisplayed();
        await expectMove(app, "Nd4");

        // The page keeps its place while the game is on the board.
        await app.$('header [role="tab"][aria-label="Tactics"]').click();
        await expect(pager()).toHaveText("2 of 2");
        await choose("Mistakes by", "Both sides");
        await expect(pager()).toHaveText("1 of 3");

        // A game that comes into the database later brings its mistake along.
        await panel().$("aria/Skip to next position").click();
        await panel().$("aria/Skip to next position").click();
        await expect(pager()).toHaveText("3 of 3");
        await documentTab(app, other).click();
        await nativeClick(
          app,
          app.$(`${table} tbody td:nth-child(2)`),
          "double",
        );
        await app.$("main[data-game]").waitForDisplayed();
        await chooseEntry("Game", "Save as new game", app);
        const dialog = main().$("dialog[open]");
        await app.execute(
          `arguments[0].value = arguments[1];
          arguments[0].dispatchEvent(new Event("change", { bubbles: true }));`,
          await dialog
            .$('select[aria-label="Destination database"]')
            .getElement(),
          marked,
        );
        await dialog.$("button=Add game").click();
        await expect(dialog).not.toExist();
        await app.$('header [role="tab"][aria-label="Tactics"]').click();
        await expect(pager()).toHaveText("3 of 4");
        await choice("Mistakes by").click();
        await expect(
          bar().$('[role="menu"]').$(`button=${longName}`),
        ).toBeDisplayed();
        await app.keys("Escape");
        await expect(choice("Mistakes by")).toBeFocused();
        await panel().$("aria/Skip to next position").click();
        await expect(
          panel().$("p=The game went 1. g4??. Find a better move."),
        ).toBeDisplayed();

        // A long name must not make a narrow page scroll sideways.
        await app.setWindowSize(420, 800);
        await app.waitUntil(
          async () => Number(await app.execute("return innerWidth;")) === 420,
        );
        await choose("Mistakes by", longName);
        await expect(pager()).toHaveText("1 of 1");
        expect(
          await app.execute(
            "return arguments[0].scrollWidth <= arguments[0].clientWidth;",
            await main().getElement(),
          ),
        ).toBe(true);
        await app.setWindowSize(1280, 800);

        await choose("Open", "Plain");
        await expect(
          main().$("p*=This database has no marked mistakes"),
        ).toHaveText(expect.stringContaining("turn on “Mark mistakes”"));
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);
});
