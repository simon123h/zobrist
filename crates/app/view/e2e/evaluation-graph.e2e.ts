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
import { chooseBoardTool } from "./board";
import { openEngines } from "./engine-session";
import { pick } from "./file-picker";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { tile } from "./tiles";

const screenshots = fileURLToPath(
  new URL("../../../../target/e2e", import.meta.url),
);

/** Black throws away three pawns with 1... e5. The engine waits there while there is a file hold. */
const engine = `#!/bin/sh
while read -r command; do
  case "$command" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    'position startpos moves e2e4 e7e5') score=300; line='g1f3 b8c6'
      while [ -e "$0.hold" ]; do sleep 0.02; done ;;
    position*) score=0; line='c7c5 g1f3' ;;
    go*) echo "info depth 5 score cp $score pv $line"; echo 'bestmove e2e4' ;;
    quit) exit ;;
  esac
done
`;

describe("the evaluation graph", () => {
  it("shows recorded evaluations, analyses the open game and jumps to its moves", async () => {
    mkdirSync(screenshots, { recursive: true });
    const work = mkdtempSync(join(screenshots, "graph-"));
    const program = join(work, "Tester");
    const hold = `${program}.hold`;
    const file = join(work, "opening.pgn");
    try {
      writeFileSync(program, engine);
      chmodSync(program, 0o700);
      writeFileSync(file, "1. e4 {[%eval 0.30]} e5 2. a3 *\n");
      await openEngines(work, async (app) => {
        const graph = () => tile("Evaluation graph", app);
        const move = (name: string) =>
          graph().$(`button[aria-label="${name}"]`);
        const notation = (text: string) =>
          tile("Notation", app).$("ol").$(`button=${text}`);
        const screenshot = (name: string) =>
          app.saveScreenshot(join(screenshots, `evaluation-graph-${name}.png`));

        await pick("File", file, app);
        await nativeClick(
          app,
          app.$("main:not([hidden]) table tbody tr"),
          "double",
        );
        await chooseBoardTool("Analysis", "Analyse this game…", app);
        await expect(graph()).toBeDisplayed();
        await move("1. e4 +0.30").click();
        await expect(notation("e4")).toHaveAttribute("aria-current");
        await expect(graph().$("p=1. e4 +0.30")).toBeDisplayed();
        // The board keeps its arrow keys after a click on the graph.
        await app.keys("ArrowRight");
        await expect(move("1... e5")).toHaveAttribute("aria-current", "true");

        await graph().$("button=Analyse this game").click();
        await expect(graph().$('[role="alert"]')).toHaveText(
          "Open Engines to add or install a local UCI engine.",
        );
        await app.$("nav").$("button=Engines").click();
        await pick("Engine", program, app);
        await expect(
          app.$("main:not([hidden])").$("span=Default"),
        ).toBeDisplayed();
        await app.$('header [role="tab"][data-board-tab]').click();

        writeFileSync(hold, "");
        await graph().$("button=Analyse this game").click();
        await expect(graph().$('[role="status"]')).toHaveText(
          "less than a minute left",
        );
        await screenshot("running");
        await graph().$("button=Stop").click();
        await expect(graph().$("button=Analyse this game")).toBeDisplayed();
        await expect(move("1... e5")).toBeExisting();

        // The run goes on while another page is shown, and its result waits for the board.
        await graph().$("button=Analyse this game").click();
        await expect(graph().$("button=Stop")).toBeDisplayed();
        await app.$("nav").$("button=Engines").click();
        rmSync(hold);
        await app.$('header [role="tab"][data-board-tab]').click();
        await expect(graph().$("p*=Loss per move")).toHaveText(
          "Loss per move: White 150 (1\u00a0??) · Black 300 (1\u00a0??)",
        );
        await expect(notation("e5??")).toBeDisplayed();
        await expect(notation("c5")).toBeDisplayed();
        await move("1... e5?? +3.00").click();
        await expect(notation("e5??")).toHaveAttribute("aria-current");
        await screenshot("result");

        await chooseBoardTool("Edit", "Undo", app);
        await expect(move("1... e5")).toBeExisting();
        await expect(notation("c5")).not.toExist();
      });
    } finally {
      rmSync(hold, { force: true });
      removeFolder(work);
    }
  }).timeout(60_000);
});
