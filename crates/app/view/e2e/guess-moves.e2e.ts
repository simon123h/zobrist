import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { chooseBoardTool, expectMove, playExercise } from "./board";
import { openEngines } from "./engine-session";
import { pick } from "./file-picker";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { tile } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

/** 2. g4 loses three pawns. Every other move keeps the game level. It waits while there is a file hold. */
const engine = `#!/bin/sh
while read -r command; do
  case "$command" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    *g2g4) score=300; line='d7d5 f1g2' ;;
    position*) score=-20; line='b8c6' ;;
    go*) while [ -e "$0.hold" ]; do sleep 0.02; done
      echo "info depth 5 score cp $score pv $line"; echo 'bestmove e2e4' ;;
    quit) exit ;;
  esac
done
`;

describe("guessing the moves of a game", () => {
  it("hides the game, judges each move and lists the missed ones", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "guess-"));
    const program = join(work, "Tester");
    const hold = `${program}.hold`;
    const file = join(work, "ruy.pgn");
    try {
      writeFileSync(program, engine);
      chmodSync(program, 0o700);
      writeFileSync(file, "1. e4 e5 2. Nf3 {Attacks e5.} Nc6 3. Bb5 *\n");
      await openEngines(work, async (app) => {
        const main = () => app.$("main:not([hidden])");
        const panel = () => main().$('section[aria-label="Training"]');
        const verdict = () => panel().$('[role="status"]');
        const button = (name: string) => panel().$(`button=${name}`);
        const guess = () =>
          chooseBoardTool("Training", "Guess the moves…", app);
        const boardTab = () => app.$('header [role="tab"][data-board-tab]');

        await pick("File", file, app);
        await nativeClick(
          app,
          app.$("main:not([hidden]) table tbody tr"),
          "double",
        );
        await guess();
        await expect(tile("Notation", app)).not.toBeDisplayed();
        await expect(panel().$("h2")).toHaveText("White to move");
        await expect(panel().$("p=3 moves left")).toBeDisplayed();

        await playExercise(app, "white", "d2", "d4");
        await expect(verdict()).toHaveText(
          "1. d4 is not the move from the game. Try another move.",
        );
        await expect(
          panel().$("p=Open Engines to add or install a local UCI engine."),
        ).toBeDisplayed();
        await main().$("aria/Back to the game").click();
        await expect(tile("Notation", app)).toBeDisplayed();

        await app.$("nav").$("button=Engines").click();
        await pick("Engine", program, app);
        await expect(
          app.$("main:not([hidden])").$("span=Default"),
        ).toBeDisplayed();
        await boardTab().click();
        await guess();
        await playExercise(app, "white", "e2", "e4");
        await expect(panel().$("p=1... e5 was played.")).toBeDisplayed();
        await expect(verdict()).toHaveText("1. e4 is the move from the game.");

        // The training goes on after a look at another page.
        await app.$("nav").$("button=Engines").click();
        await boardTab().click();
        await expect(panel().$("p=2 moves left")).toBeDisplayed();
        await playExercise(app, "white", "b1", "c3");
        await expect(verdict()).toHaveText(
          "2. Nc3 (+0.20) is as good as the move from the game, 2. Nf3 (+0.20).",
        );
        await expect(panel().$("p=Attacks e5.")).toBeDisplayed();
        await app.saveScreenshot(join(screenshots, "guess-moves-equal.png"));
        await button("Continue").click();
        await expect(panel().$("p=The last move")).toBeDisplayed();
        await button("Hint").click();
        await expect(panel().$("p=The bishop on f1 moves.")).toBeDisplayed();
        await button("Show move").click();
        await expect(verdict()).toHaveText("The game went 3. Bb5.");
        await button("Continue").click();

        const result = () => main().$('section[aria-label="Result"]');
        await expect(result().$("h2")).toHaveText("2 of 3 moves right");
        await app.saveScreenshot(join(screenshots, "guess-moves-result.png"));
        await result().$("button=Guess again").click();
        await playExercise(app, "white", "e2", "e4");
        await expect(panel().$("p=2 moves left")).toBeDisplayed();
        await playExercise(app, "white", "g2", "g4");
        await expect(verdict()).toHaveText(
          "2. g4 is clearly worse than the move from the game. Try another move.",
        );
        await expect(panel().$("p=2. g4 d5 3. Bg2 (−3.00)")).toBeDisplayed();
        await app.saveScreenshot(join(screenshots, "guess-moves-worse.png"));
        // The pawn is back, so the move from the game can still be played. It stays a missed
        // move after a look at another page.
        await app.$("nav").$("button=Engines").click();
        await boardTab().click();
        await expect(panel().$("p=2 moves left")).toBeDisplayed();
        await playExercise(app, "white", "g1", "f3");
        await expect(panel().$("p=The last move")).toBeDisplayed();
        await playExercise(app, "white", "f1", "b5");
        await expect(result().$("h2")).toHaveText("2 of 3 moves right");
        await result().$("button=2. Nf3").click();
        await expectMove(app, "Nf3");
        await expect(tile("Notation", app).$("button=g4")).not.toExist();

        // From here on only one move of White is left.
        await guess();
        await expect(panel().$("p=The last move")).toBeDisplayed();
        await main().$("button=Start from the first move").click();
        await expect(panel().$("p=3 moves left")).toBeDisplayed();

        // The player's side is at the bottom, and the board can still be turned.
        const bottom = (side: "white" | "black") =>
          expect(main().$(`.cg-wrap.orientation-${side}`)).toBeDisplayed();
        const play = async (side: "white" | "black") =>
          app.execute(
            `arguments[0].value = arguments[1];
            arguments[0].dispatchEvent(new Event("change", { bubbles: true }));`,
            await main().$("select").getElement(),
            side,
          );
        await bottom("white");
        await chooseBoardTool("View", "Turn the board", app);
        await bottom("black");
        await play("black");
        await expect(panel().$("h2")).toHaveText("Black to move");
        await bottom("black");
        await play("white");
        await expect(panel().$("h2")).toHaveText("White to move");
        await bottom("white");

        // A verdict that comes after the player left does not bring the training back.
        writeFileSync(hold, "");
        await playExercise(app, "white", "d2", "d4");
        await expect(verdict()).toHaveText("Checking the move…");
        await main().$("aria/Back to the game").click();
        rmSync(hold);
        await app.pause(500);
        await expect(tile("Notation", app)).toBeDisplayed();
        await expect(panel()).not.toExist();
      });
    } finally {
      rmSync(hold, { force: true });
      removeFolder(work);
    }
  }).timeout(60_000);
});
