import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { chooseBoardTool, expectMove, playExercise } from "./board";
import { openEngines } from "./engine-session";
import { pick } from "./file-picker";
import { removeFolder } from "./remove-folder";
import { tile } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

/** Mates after 1. f3 and 2. g4. The file mode makes it wait or fail. */
const engine = `#!/bin/sh
while read -r command; do
  echo "$command" >> "$0.commands"
  case "$command" in
    uci) echo 'id name Tester 1'
      echo 'option name UCI_LimitStrength type check default false'
      echo 'option name UCI_Elo type spin default 1320 min 1320 max 1700'
      echo uciok ;;
    isready) echo readyok ;;
    *g2g4) move=d8h4 ;;
    *f2f3) move=e7e5 ;;
    position*e7e5) move=e2e4 ;;
    position*) move=a7a6 ;;
    go*) while grep -q wait "$0.mode"; do sleep 0.02; done
      if grep -q fail "$0.mode"; then exit 1; fi
      echo "bestmove $move" ;;
    quit) exit ;;
  esac
done
`;

describe("a game against the engine", () => {
  it("answers the moves of the player until the game is over", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "engine-game-"));
    const program = join(work, "Tester");
    const mode = (name: "play" | "wait" | "fail") =>
      writeFileSync(`${program}.mode`, name);
    try {
      writeFileSync(program, engine);
      chmodSync(program, 0o700);
      mode("play");
      await openEngines(work, async (app) => {
        const main = () => app.$("main:not([hidden])");
        const bar = () =>
          main().$('section[aria-label="Game against the engine"]');
        const news = () => bar().$("p");
        const button = (name: string) => bar().$(`button=${name}`);
        const dialog = () => app.$("dialog[open]");
        const boardTabs = () => app.$$('header [role="tab"][data-board-tab]');
        const choose = (label: string, value: string) =>
          app.execute(
            `
            const [label, value] = arguments;
            const select = [...document.querySelectorAll("dialog[open] label")]
              .find((each) => each.firstChild.textContent === label)
              .querySelector("select");
            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
          `,
            label,
            value,
          );
        const begin = async () => {
          await chooseBoardTool("Training", "Play against the engine…", app);
          await expect(dialog()).toBeDisplayed();
        };

        const start = async () => {
          // The button waits for the strengths of the engine, and a click before that is lost.
          await expect(dialog().$("button=Start game")).toBeEnabled();
          await dialog().$("button=Start game").click();
        };

        await app.$("header").$("aria/New board").click();
        await begin();
        await expect(
          dialog().$("p=Open Engines to add or install a local UCI engine."),
        ).toBeDisplayed();
        await dialog().$("button=Open Engines").click();
        await pick("Engine", program, app);
        await expect(main().$("span=Default")).toBeDisplayed();
        await app.$('header [role="tab"][data-board-tab]').click();

        await begin();
        await expect(dialog().$("option=Elo 1600")).toBeExisting();
        await choose("Strength", "1400");
        await start();
        await expect(dialog()).not.toExist();
        await expect(news()).toHaveText("Your move.");
        await expect(button("Take back")).toBeDisabled();
        await expect(boardTabs()).toBeElementsArrayOfSize(1);
        await expect(tile("Board", app)).toHaveText(
          expect.stringContaining("Tester 11400"),
        );

        mode("wait");
        await playExercise(app, "white", "f2", "f3");
        await expect(news()).toHaveText("Tester 1 is thinking…");
        // The board takes no move for the engine.
        await playExercise(app, "white", "e7", "e6");
        mode("play");
        await expectMove(app, "e5");
        await expect(news()).toHaveText("Your move.");
        expect(readFileSync(`${program}.commands`, "utf8")).toContain(
          "setoption name UCI_Elo value 1400\n",
        );

        await playExercise(app, "white", "e2", "e4");
        await expectMove(app, "a6");
        await button("Take back").click();
        await expectMove(app, "e5");

        mode("fail");
        await playExercise(app, "white", "g2", "g4");
        await expect(bar().$('[role="alert"]')).toBeDisplayed();
        mode("play");
        await button("Let the engine move").click();
        await expect(news()).toHaveText("Checkmate. Black wins.");
        await expectMove(app, "Qh4#");
        await button("Take back").click();
        await expect(news()).toHaveText("Your move.");
        await expectMove(app, "e5");

        // From this position the player takes the other side, on a board of its own.
        await begin();
        await choose("You play", "black");
        await start();
        await expect(boardTabs()).toBeElementsArrayOfSize(2);
        await expectMove(app, "e4");
        await expect(news()).toHaveText("Your move.");
        await button("Resign").click();
        await expect(news()).toHaveText("You resigned. White wins.");
        await button("Analyse this game").click();
        await expect(tile("Evaluation graph", app)).toBeDisplayed();
        await button("Close").click();
        await expect(bar()).not.toExist();
      });
    } finally {
      removeFolder(work);
    }
  }).timeout(60_000);
});
