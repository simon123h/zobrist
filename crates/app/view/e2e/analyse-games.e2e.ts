import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { expectNumbers, importFixture, root, table } from "./collection-games";
import { answerNextPicker, pick } from "./file-picker";
import {
  allCollections,
  documentTab,
  expectSelectedCollection,
  useOnlyAs,
} from "./library";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { tile } from "./tiles";

/** Every position is level, except 1. e4 e5. The engine waits at 1. d4 while its gate is shut. */
const engine = `#!/bin/sh
while read -r command; do
  case "$command" in
    uci) echo uciok ;;
    isready) echo readyok ;;
    'position startpos moves e2e4') score=0; line='c7c5 g1f3' ;;
    'position startpos moves e2e4 e7e5') score=125; line='g1f3' ;;
    'position startpos moves d2d4') score=0
      while [ "$(cat "$0.gate")" = shut ]; do sleep 0.02; done ;;
    position*) score=0; line=e2e4 ;;
    go*) echo "info depth 5 score cp $score pv $line"; echo 'bestmove e2e4' ;;
    quit) exit ;;
  esac
done
`;

describe("the analysis of selected games", () => {
  it("goes on behind the window, keeps finished games after a stop and opens the result", async () => {
    const work = mkdtempSync(join(tmpdir(), "zobrist-analyse-"));
    const browse = join(work, "Browse.zobrist");
    const compared = join(work, "Compared.zobrist");
    const analysed = join(work, "Analysed.zobrist");
    const stopped = join(work, "Stopped.zobrist");
    const second = join(work, "Second.zobrist");
    const drive = join(work, "Drive");
    const lost = join(drive, "Analysed.zobrist");
    const rescued = join(work, "Rescued.zobrist");
    const program = join(work, "Tester");
    const gate = (state: "open" | "shut") =>
      writeFileSync(`${program}.gate`, state);
    const screenshots = join(root, "target/e2e");
    mkdirSync(screenshots, { recursive: true });
    writeFileSync(program, engine);
    chmodSync(program, 0o700);
    gate("shut");
    try {
      await importFixture(work, browse, async (app) => {
        const main = () => app.$("main:not([hidden])");
        const dialog = () => app.$("dialog:modal");
        const report = () => dialog().$('table[aria-label="Analysed games"]');
        const screenshot = (name: string) =>
          app.saveScreenshot(join(screenshots, `analyse-games-${name}.png`));
        async function selectForAnalysis(last: number) {
          for (const [number, shiftKey] of [
            [1, false],
            [last, true],
          ] as const)
            await app.execute(
              `arguments[0].dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: arguments[1] }))`,
              await app.$(table).$(`aria/Preview game ${number}`).getElement(),
              shiftKey,
            );
          await nativeClick(
            app,
            app.$(table).$("aria/Preview game 2"),
            "right",
          );
          const entry = app
            .$('[role="menu"][aria-label="Game actions"]')
            .$("button=Analyse selected games…");
          await expect(entry).toBeDisplayed();
          await entry.click();
        }
        async function chooseAnalysis() {
          await selectForAnalysis(3);
          await expect(dialog().$("h2")).toHaveText("Analyse 3 games");
        }

        await chooseAnalysis();
        await expect(
          dialog().$("p=Add an engine on the page Engines first."),
        ).toBeDisplayed();
        await expect(
          dialog().$("label=Evaluate every position").$("input"),
        ).toBeDisabled();
        await dialog().$("label=Find the new move").click();
        await expect(dialog().$("button=Analyse…")).toBeDisabled();
        await dialog().$("label=Find the new move").click();
        await answerNextPicker("PickNewDatabasePath", compared, app);
        await dialog().$("button=Analyse…").click();
        await expect(dialog().$("h2")).toHaveText("3 games analysed");
        expect(
          await report()
            .$$("tbody td")
            .map((cell) => cell.getText()),
        ).toEqual([
          ...["Ada", "Ben", "no earlier game"],
          ...["Cora", "Ada", "1. d4"],
          ...["Ben", "Cora", "1. Nf3"],
        ]);
        await expect(report().$("td=1. Nf3")).toHaveAttribute(
          "title",
          "New. 2 earlier games had the position before this move, the latest Cora – Ada, 2025.03.02.",
        );
        await screenshot("new-moves");
        await dialog().$("button=Close").click();
        await expect(dialog()).not.toExist();

        await app.$("nav").$("button=Engines").click();
        await pick("Engine", program, app);
        await expect(main().$("span=Default")).toBeDisplayed();

        // It holds the same games, so the new moves stay the same.
        await app.$("nav").$("button=Files").click();
        await allCollections(app);
        await useOnlyAs(app, "Compared.zobrist", "Reference");
        await expect(app.$('section[aria-label="Reference"]')).toBeDisplayed();
        await documentTab(app, browse).click();
        await expectSelectedCollection(app, browse);

        await chooseAnalysis();
        await expect(
          dialog().$("p=Tester shows how much each side lost."),
        ).toBeDisplayed();
        await expect(
          dialog().$('select[aria-label="Reference database"]'),
        ).toHaveValue(compared);
        await dialog().$("span=0.2 seconds per position").click();
        await screenshot("start");

        // A name that is taken leaves the window and its choices for another try.
        const reference = () =>
          dialog().$('select[aria-label="Reference database"]');
        await app.execute(
          `arguments[0].value = arguments[1];
          arguments[0].dispatchEvent(new Event("change", { bubbles: true }));`,
          await reference().getElement(),
          browse,
        );
        await expect(reference()).toHaveValue(browse);
        await answerNextPicker("PickNewDatabasePath", compared, app);
        await dialog().$("button=Analyse…").click();
        await expect(dialog().$('[role="alert"]')).toHaveText(
          `A file already exists at ${compared}. Choose a new file.`,
        );
        await expect(dialog().$("h2")).toHaveText("Analyse 3 games");
        await expect(reference()).toHaveValue(browse);
        await screenshot("name-taken");
        await answerNextPicker("PickNewDatabasePath", lost, app);
        await dialog().$("button=Analyse…").click();
        await expect(dialog().$('[role="alert"]')).toHaveText(
          expect.stringContaining(`Could not create ${lost}: `),
        );
        await expect(dialog().$("h2")).toHaveText("Analyse 3 games");
        await expect(reference()).toHaveValue(browse);
        await answerNextPicker("PickNewDatabasePath", analysed, app);
        await dialog().$("button=Analyse…").click();
        await expect(dialog().$('p[role="status"]')).toHaveText(
          "Game 2 of 3 · less than a minute left",
        );
        await expect(report().$$("tbody td")).toBeElementsArrayOfSize(7);
        const cells = report().$$("tbody td");
        expect(await cells.map((cell) => cell.getText())).toEqual([
          "Ada",
          "0",
          "none",
          "Ben",
          "125",
          "1\u00a0?",
          "no earlier game",
        ]);
        await screenshot("running");
        await dialog().$("button=Hide").click();
        await expect(dialog()).not.toExist();
        await expect(main().$("span*=Analysing 3 games")).toBeDisplayed();
        await screenshot("hidden");

        // A second choice waits, because only one analysis runs at a time.
        await selectForAnalysis(2);
        await expect(dialog().$("h2")).toHaveText("Analysing 3 games");
        await expect(dialog().$("p*=have not started")).toHaveText(
          "The 2 games you chose have not started, because only one analysis runs at a time. Wait here until this one ends, or stop it.",
        );
        await screenshot("second-choice");
        await dialog().$("button=Hide").click();
        await main().$("button=Show analysis").click();
        await expect(dialog().$("h2")).toHaveText("Analysing 3 games");
        await expect(dialog().$("p*=have not started")).not.toExist();
        await dialog().$("button=Hide").click();

        // Leaving the page loses nothing, because Rust keeps the analysis.
        await app.$("nav").$("button=Engines").click();
        await documentTab(app, browse).click();
        await main().$("button=Show analysis").click();
        gate("open");
        await expect(dialog().$("h2")).toHaveText("3 games analysed");
        await expect(report().$$("tbody tr")).toBeElementsArrayOfSize(3);
        await screenshot("result");
        await dialog().$("button=Open database").click();
        await expect(dialog()).not.toExist();
        await expectSelectedCollection(app, analysed);
        await expectNumbers(app, [1, 2, 3]);
        await nativeClick(app, app.$(table).$("aria/Preview game 1"), "double");
        const notation = tile("Notation", app);
        await notation.$("button*=e5").click();
        await expect(notation.$("strong=+1.25")).toBeDisplayed();
        await expect(notation.$("button*=e5")).toHaveText(
          expect.stringContaining("?"),
        );
        await notation.$("button*=c5").click();
        await expect(notation.$("strong=+0.00")).toBeDisplayed();
        await screenshot("better-line");

        await documentTab(app, analysed).click();
        await nativeClick(app, app.$(table).$("aria/Preview game 2"), "double");
        await expect(notation.$("button*=d4")).toHaveText(
          expect.stringContaining("N"),
        );
        await expect(notation.$('[role="note"]')).toHaveText(
          "New. One earlier game had the position before this move: Ada – Ben, 2024.03.01.",
        );

        await documentTab(app, browse).click();
        await expectSelectedCollection(app, browse);
        await expect(main().$("button=Show analysis")).not.toExist();
        gate("shut");
        await chooseAnalysis();
        await answerNextPicker("PickNewDatabasePath", stopped, app);
        await dialog().$("button=Analyse…").click();
        await expect(report().$$("tbody tr")).toBeElementsArrayOfSize(1);
        await dialog().$("button=Hide").click();
        await selectForAnalysis(2);
        await dialog().$("button=Stop").click();
        await expect(dialog().$("h2")).toHaveText("1 of 3 games analysed");
        expect(existsSync(stopped)).toBe(true);
        await screenshot("second-choice-next");
        await dialog().$("button=Analyse 2 games…").click();
        await expect(dialog().$("h2")).toHaveText("Analyse 2 games");
        await answerNextPicker("PickNewDatabasePath", second, app);
        await dialog().$("button=Analyse…").click();
        await expect(report().$$("tbody tr")).toBeElementsArrayOfSize(1);
        await expect(dialog().$("h2")).toHaveText("Analysing 2 games");
        await expect(dialog().$("p*=have not started")).not.toExist();
        await dialog().$("button=Hide").click();
        // This tab was open before the analysis began.
        await documentTab(app, analysed).click();
        await main().$("button=Show analysis").click();
        await dialog().$("button=Stop").click();
        await expect(dialog().$("h2")).toHaveText("1 of 2 games analysed");
        await dialog().$("button=Open database").click();
        await expectSelectedCollection(app, second);
        await expectNumbers(app, [1]);

        // A drive that goes away during the analysis takes only the chosen place with it.
        await documentTab(app, browse).click();
        await expectSelectedCollection(app, browse);
        mkdirSync(drive);
        await chooseAnalysis();
        await answerNextPicker("PickNewDatabasePath", lost, app);
        await dialog().$("button=Analyse…").click();
        await expect(report().$$("tbody tr")).toBeElementsArrayOfSize(1);
        renameSync(drive, join(work, "Unplugged"));
        gate("open");
        await expect(dialog().$("h2")).toHaveText("3 games analysed");
        await expect(dialog().$('[role="alert"]')).toHaveText(
          expect.stringContaining(`Could not create ${lost}: `),
        );
        await screenshot("unsaved");
        // Escape only hides the games, because no file holds them.
        await app.keys("Escape");
        await expect(dialog()).not.toExist();
        await expect(main().$("span*=not saved yet")).toBeDisplayed();
        await screenshot("unsaved-hidden");
        // A database opened later offers the same games.
        await allCollections(app);
        await app
          .$('section[aria-label="Reference"]')
          .$("aria/Compared.zobrist")
          .click();
        await expectSelectedCollection(app, compared);
        await expect(main().$("span*=not saved yet")).toBeDisplayed();
        await documentTab(app, browse).click();
        await expectSelectedCollection(app, browse);
        await selectForAnalysis(2);
        await expect(dialog().$("h2")).toHaveText("3 games analysed");
        await answerNextPicker("PickNewDatabasePath", rescued, app);
        await dialog().$("button=Save elsewhere…").click();
        await expect(dialog().$(`p=Saved in ${rescued}`)).toBeDisplayed();
        await screenshot("rescued");
        await dialog().$("button=Open database").click();
        await expectSelectedCollection(app, rescued);
        await expectNumbers(app, [1, 2, 3]);
      });
    } finally {
      gate("open");
      removeFolder(work);
    }
  }).timeout(90_000);
});
