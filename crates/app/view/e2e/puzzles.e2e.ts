import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { playExercise } from "./board";
import { root } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import { expectFilePickerReady } from "./library";
import { removeFolder } from "./remove-folder";

const book = `[White "Mate in two"]
[SetUp "1"]
[FEN "6k1/3r1ppp/8/8/8/8/5PPP/RR4K1 w - - 0 30"]

{White takes the back rank.} 30. Ra8+ (30. h3 $2) 30... Rd8 31. Rxd8# *

[White "Ada"]
[Black "Ben"]

1. e4 $2 {[%eval -0.60]} (1. d4 {[%eval 0.30]}) 1... e5 *

[Event "Endings"]
[SetUp "1"]
[FEN "4k3/3p4/8/8/8/8/8/4K3 b - - 0 40"]

40... d5 41. Kd2 d4 *
`;

describe("puzzles on the page Tactics", () => {
  it("asks for each move of the solution and answers for the other side", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-puzzles-"));
    const source = join(work, "Book.pgn");
    writeFileSync(source, book);
    const screenshots = join(root, "target/e2e");
    mkdirSync(screenshots, { recursive: true });
    try {
      await visitPage(work, "Files", async (app) => {
        await expectFilePickerReady(app);
        const puzzles = join(work, "Book.zobrist");
        await importPgn(app, source, puzzles);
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
        const panel = () => main().$('section[aria-label="Puzzle"]');
        const verdict = () => panel().$('[role="status"]');
        const pager = () => panel().$('nav[aria-label="Positions"]').$("span");
        await app.$("nav").$("button=Tactics").click();
        await expect(
          main().$("p*=Or choose a database of puzzles."),
        ).toBeDisplayed();
        await choose("Open", "Book");
        await expect(bar().$("h2")).toHaveText("Book");
        await expect(choice("Solve")).toHaveText("Puzzles");
        await expect(panel().$("h2")).toHaveText("White to move");
        await expect(panel().$("p=White takes the back rank.")).toBeDisplayed();
        await expect(pager()).toHaveText("1 of 2");
        await expect(panel().$("p*=1 game is left out")).toBeDisplayed();

        await playExercise(app, "white", "h2", "h3");
        await expect(verdict()).toHaveText(
          "30. h3 is not in the solution. Try another move.",
        );
        await playExercise(app, "white", "a1", "a8");
        await expect(verdict()).toHaveText(
          "30. Ra8+ is right. Find the next move.",
        );
        // The reply comes a moment later. Before it the rook has no move to d8.
        const backRank = () =>
          app.waitUntil(
            async () =>
              (await main().$("cg-board piece.black.rook").getLocation("y")) ===
              (await main().$("cg-board piece.black.king").getLocation("y")),
          );
        await backRank();
        await playExercise(app, "white", "a8", "d8");
        await expect(verdict()).toHaveText(
          "31. Rxd8# is right. You solved it.",
        );
        await expect(panel().$("p=30. Ra8+ Rd8 31. Rxd8#")).toBeDisplayed();
        await app.saveScreenshot(join(screenshots, "puzzle-solved.png"));

        await panel().$("button=Next position").click();
        await expect(panel().$("h2")).toHaveText("Black to move");
        await expect(panel().$("p=Endings · Game 3")).toBeDisplayed();
        // Giving up right after a move shows the end, and the late reply does not cover it.
        await playExercise(app, "black", "d7", "d5");
        await expect(verdict()).toHaveText(
          "40... d5 is right. Find the next move.",
        );
        await panel().$("button=Show solution").click();
        await expect(verdict()).toHaveText("41... d4 was the move.");
        await app.pause(900);
        const pawn = main().$("cg-board piece.black.pawn");
        const king = main().$("cg-board piece.white.king");
        const ranks =
          ((await pawn.getLocation("y")) - (await king.getLocation("y"))) /
          (await king.getSize("height"));
        expect(Math.round(ranks)).toBe(2);
        // Black plays from the bottom, so the first rank is at the top.
        const kingRank = async () => {
          const square = await king.getSize("height");
          const top = await main().$("cg-board").getLocation("y");
          return Math.round(((await king.getLocation("y")) - top) / square);
        };

        // Both were missed, so both are left.
        const last = (text: string) =>
          expect(panel().$(`p=${text}`)).toBeDisplayed();
        await panel().$("button=Start again").click();
        await expect(pager()).toHaveText("1 of 2");
        await last("You missed this one last time.");
        await playExercise(app, "white", "a1", "a8");
        await backRank();
        await playExercise(app, "white", "a8", "d8");
        await expect(verdict()).toHaveText(
          "31. Rxd8# is right. You solved it.",
        );
        await panel().$("button=Next position").click();
        await last("You missed this one last time.");
        await app.saveScreenshot(join(screenshots, "puzzle-missed.png"));
        await playExercise(app, "black", "d7", "d5");
        await app.waitUntil(async () => (await kingRank()) === 1);
        await playExercise(app, "black", "d5", "d4");
        await expect(verdict()).toHaveText("41... d4 is right. You solved it.");
        await panel().$("button=Start again").click();
        await expect(
          main().$(
            "p*=You know all 2 puzzles for now. The next one comes back on",
          ),
        ).toBeDisplayed();
        await app.saveScreenshot(join(screenshots, "puzzles-known.png"));
        await choose("Show", "All puzzles");
        await last("You solved this one last time.");
        await panel().$('button[aria-label="Skip to next position"]').click();
        await expect(panel().$("p=Endings · Game 3")).toBeDisplayed();

        await panel().$("button=Open game").click();
        await app.$("main[data-game]").waitForDisplayed();
        const move = app
          .$('main section[aria-label="Notation"] ol')
          .$("button=d5");
        await expect(move).toBeDisplayed();
        await expect(move).not.toHaveAttribute("aria-current", "true");

        await app.$('header [role="tab"][aria-label="Tactics"]').click();
        await choose("Solve", "Marked mistakes");
        await expect(main().$("p*=The game went")).toHaveText(
          "The game went 1. e4?. Find a better move.",
        );
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);
});
