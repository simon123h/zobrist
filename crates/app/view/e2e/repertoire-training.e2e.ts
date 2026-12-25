import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { playExercise } from "./board";
import { table } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import {
  allCollections,
  documentTab,
  expectCollectionsReady,
  expectFilePickerReady,
  useOnlyAs,
} from "./library";
import { removeFolder } from "./remove-folder";

const lines = `[White "Open Game"]

1. e4 e5 2. Nf3 *

[White "Queen's Pawn"]

1. d4 d5 *
`;
const start = "The start of your repertoire.";

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const panel = (app: WebdriverIO.Browser) =>
  main(app).$('section[aria-label="Training"]');
const says = (app: WebdriverIO.Browser, text: string) =>
  expect(panel(app).$('[role="status"]')).toHaveText(text);
const known = (app: WebdriverIO.Browser, start: string) =>
  expect(main(app).$('[role="status"]')).toHaveText(
    expect.stringContaining(`${start} for now. The next one comes back on`),
  );

async function asks(
  app: WebdriverIO.Browser,
  side: string,
  line: string,
  left: string,
) {
  await expect(panel(app).$(`p=${line}`)).toBeDisplayed();
  await expect(panel(app).$("h2")).toHaveText(`${side} to move`);
  await expect(panel(app).$(`p=${left} positions left`)).toBeDisplayed();
}

/** The driver's own choice changes a select without telling the view. */
const pick = (app: WebdriverIO.Browser, label: string, value: string) =>
  app.execute(
    `const select = [...document.querySelectorAll("main:not([hidden]) label")]
      .find((each) => each.firstChild.textContent === arguments[0])
      .querySelector("select");
    select.value = arguments[1];
    select.dispatchEvent(new Event("change", { bubbles: true }));`,
    label,
    value,
  );

async function train(app: WebdriverIO.Browser, role: string) {
  await allCollections(app);
  await useOnlyAs(app, "Lines.zobrist", role);
  await expect(app.$(`section[aria-label="${role}"]`)).toBeDisplayed();
  await app.$("nav").$("aria/Opening repertoire").click();
  await expectCollectionsReady(app);
  await main(app).$("aria/Train Lines.zobrist").click();
}

async function trainedAs(app: WebdriverIO.Browser, ...sides: string[]) {
  for (const [index, side] of sides.entries())
    await expect(
      app.$(`${table} tbody tr:nth-child(${index + 1}) td:last-child`),
    ).toHaveText(side);
}

describe("the training of an opening repertoire", () => {
  let work: string;
  let source: string;
  let database: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "zobrist-training-"));
    source = join(work, "Lines.pgn");
    database = join(work, "Lines.zobrist");
    writeFileSync(source, lines);
  });
  afterEach(() => removeFolder(work));

  it("asks for the moves of each color and brings missed ones back", async () => {
    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, database);
      const bytes = readFileSync(database);
      await train(app, "White repertoire");
      await expect(main(app).$("label*=Play")).not.toExist();

      await asks(app, "White", start, "2 of 2");
      await playExercise(app, "white", "d2", "d3");
      await says(app, "1. d3 is not in your repertoire. Try another move.");
      await playExercise(app, "white", "e2", "e4");
      await says(app, "1. e4 is right. It also has 1. d4.");
      await panel(app).$("button=Continue").click();

      await asks(app, "White", "1. e4 e5", "2 of 2");
      await panel(app).$("button=Show move").click();
      await says(app, "Your repertoire plays 2. Nf3.");
      await panel(app).$("button=Continue").click();

      // Both were missed, so both come back, and now each right move brings the next question.
      await asks(app, "White", start, "2 of 2");
      await playExercise(app, "white", "e2", "e4");
      await asks(app, "White", "1. e4 e5", "1 of 2");
      await playExercise(app, "white", "g1", "f3");
      await known(app, "You know all 2 positions");

      await main(app).$("aria/Back to the repertoires").click();
      await expect(main(app).$("aria/Train Lines.zobrist")).toBeDisplayed();
      expect(readFileSync(database).equals(bytes)).toBe(true);
    });
    // The progress outlasts the app, and the other color has its own.
    await visitPage(work, "Files", async (app) => {
      await train(app, "Repertoire for both colours");
      await asks(app, "Black", "1. e4", "2 of 4");
      const play = (value: string) => pick(app, "Play", value);
      await play("white");
      await known(app, "You know all 2 positions");
      await play("black");
      await asks(app, "Black", "1. e4", "2 of 2");
      await playExercise(app, "black", "e7", "e5");
      await asks(app, "Black", "1. d4", "1 of 2");
      await playExercise(app, "black", "d7", "d5");
      await known(app, "You know all 2 positions");
      await play("");
      await known(app, "You know all 4 positions");
    });
  }).timeout(60_000);

  it("asks a few new positions a day and keeps the chosen number", async () => {
    const pawns = [..."abcdefgh"].map((file) => [`${file}2`, `${file}3`]);
    const further = [..."abcd"].map((file) => [`${file}3`, `${file}4`]);
    const moves = [...pawns, ...further] as [string, string][];
    const reply = (to: string) => `${to[0]}${9 - Number(to[1])}`;
    const line = moves.map(([, to], i) => `${i + 1}. ${to} ${reply(to)}`);
    writeFileSync(source, `${line.join(" ")} *\n`);
    const position = (app: WebdriverIO.Browser, index: number, left: number) =>
      asks(
        app,
        "White",
        line.slice(0, index).join(" ") || start,
        `${left} of 12`,
      );

    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, database);
      await train(app, "White repertoire");
      await position(app, 0, 12);
      await pick(app, "New positions", "10");
      for (const [index, [from, to]] of moves.slice(0, 10).entries()) {
        await position(app, index, 10 - index);
        await playExercise(app, "white", from, to);
      }
      await expect(main(app).$('[role="status"]')).toHaveText(
        "You are done for today. 2 new positions wait for the next days.",
      );
      await pick(app, "New positions", "20");
      await position(app, 10, 2);
    });
    // The choice and the count of the day outlast the app.
    await visitPage(work, "Files", async (app) => {
      await train(app, "White repertoire");
      await expect(main(app).$("label*=New positions").$("select")).toHaveValue(
        "20",
      );
      await position(app, 10, 2);
      await pick(app, "New positions", "10");
      await expect(main(app).$('[role="status"]')).toHaveText(
        "You are done for today. 2 new positions wait for the next days.",
      );
    });
  }).timeout(60_000);

  it("goes through a chosen line again and again", async () => {
    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, database);
      await documentTab(app, database).click();
      await main(app).$("aria/Preview game 1").click();
      await main(app).$("button=Actions").click();
      await expect(
        app.$('[role="menu"]').$("button=Print selected games…"),
      ).toBeDisplayed();
      await expect(
        app.$('[role="menu"]').$("button=Train this line"),
      ).not.toExist();
      await app.keys("Escape");
      await train(app, "White repertoire");
      await asks(app, "White", start, "2 of 2");

      await documentTab(app, database).click();
      await main(app).$("aria/Preview game 1").click();
      await main(app).$("button=Actions").click();
      await app.$('[role="menu"]').$("button=Train this line").click();
      await expect(main(app).$("span=1 line")).toBeDisplayed();
      await expect(main(app).$("select")).not.toExist();
      const again = main(app).$("button=Start again");
      for (const _ of ["new", "known"]) {
        await asks(app, "White", start, "2 of 2");
        await playExercise(app, "white", "e2", "e4");
        await asks(app, "White", "1. e4 e5", "1 of 2");
        await playExercise(app, "white", "g1", "f3");
        await expect(main(app).$('[role="status"]')).toHaveText(
          "You went through all 2 positions.",
        );
        await again.click();
      }
      await asks(app, "White", start, "2 of 2");
      // The daily training knows the line by now.
      await main(app).$("aria/Back to the repertoires").click();
      await main(app).$("aria/Train Lines.zobrist").click();
      await known(app, "You know all 2 positions");
    });
  }).timeout(60_000);

  it("starts afresh when Files asks for another repertoire during a training", async () => {
    const other = join(work, "Other.pgn");
    writeFileSync(other, "1. c4 e5 2. Nc3 *\n");
    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, database);
      await train(app, "White repertoire");
      await asks(app, "White", start, "2 of 2");
      await main(app).$("aria/Back to the repertoires").click();
      await importPgn(app, other, join(work, "Other.zobrist"));
      await allCollections(app);
      await useOnlyAs(app, "Other.zobrist", "White repertoire");
      await app.$("nav").$("aria/Opening repertoire").click();
      await main(app).$("aria/Train Other.zobrist").click();
      await asks(app, "White", start, "2 of 2");
      await playExercise(app, "white", "c2", "c4");
      await asks(app, "White", "1. c4 e5", "1 of 2");

      await allCollections(app);
      const today = main(app).$('section[aria-label="For you today"]');
      // The start is known by now, also in the other repertoire.
      await expect(today.$("small=1 position left in Lines")).toBeDisplayed();
      await today.$("button=Train").click();
      await asks(app, "White", "1. e4 e5", "1 of 2");
      // After 1. c4 e5 the queen could not reach that square.
      await playExercise(app, "white", "d1", "h5");
      await says(app, "2. Qh5 is not in your repertoire. Try another move.");
    });
  }).timeout(60_000);

  it("trains a game only from the color that the player chose for it", async () => {
    const game = (app: WebdriverIO.Browser, number: number) =>
      main(app).$(`aria/Preview game ${number}`);
    const heading = (app: WebdriverIO.Browser) => app.$(table).$("th=Train as");

    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, database);
      const bytes = readFileSync(database);
      await train(app, "Repertoire for both colours");
      await asks(app, "White", start, "4 of 4");

      await documentTab(app, database).click();
      await expect(heading(app)).toBeDisplayed();
      await trainedAs(app, "Both", "Both");
      const choose = async (number: number, color: string) => {
        await game(app, number).click();
        await main(app).$("button=Actions").click();
        await app.$('[role="menu"]').$(`button=${color}`).click();
      };
      await choose(1, "White");
      await trainedAs(app, "White", "Both");
      await choose(1, "Both colours");
      await trainedAs(app, "Both", "Both");
      await choose(1, "White");
      await choose(2, "Black");
      await trainedAs(app, "White", "Black");
      expect(readFileSync(database).equals(bytes)).toBe(true);
    });
    await visitPage(work, "Files", async (app) => {
      await train(app, "Repertoire for both colours");
      await asks(app, "White", start, "3 of 3");
      await playExercise(app, "white", "d2", "d4");
      await says(app, "1. d4 is not in your repertoire. Try another move.");
      await main(app).$("aria/Back to the repertoires").click();
      await main(app).$("aria/Lines.zobrist").click();
      await trainedAs(app, "White", "Black");

      await train(app, "White repertoire");
      await asks(app, "White", "1. e4 e5", "2 of 2");
      await documentTab(app, database).click();
      await expect(game(app, 1)).toBeDisplayed();
      await expect(heading(app)).not.toExist();
    });
  }).timeout(60_000);

  it("shows a chosen color in every open list of the same games", async () => {
    await visitPage(work, "Files", async (app) => {
      await expectFilePickerReady(app);
      await importPgn(app, source, join(work, "Other.zobrist"));
      await importPgn(app, source, database);
      await train(app, "Repertoire for both colours");

      await documentTab(app, database).click();
      await app.$("header").$("aria/Open in split view").click();
      const picker = app.$('main[aria-label="Choose a view"]');
      await picker.$("button=New board").click();
      const left = app.$('main[aria-label="Left pane"]');
      const right = app.$('main[aria-label="Right pane"]');
      await right.$('button[aria-label="Compare"]').click();
      await right.$('button[aria-label="Show games from Lines"]').click();
      await right.$("button=All").click();
      // The column stays hidden in a narrow pane, so read it without asking what is displayed.
      const second = (pane: ReturnType<typeof app.$>) =>
        pane.$(
          'table[aria-label="Database games"] tbody tr:nth-child(2) td:last-child',
        );
      await expect(second(right)).toHaveElementProperty("textContent", "Both");

      await left.$("aria/Preview game 2").click();
      await left.$("button=Actions").click();
      await app.$('[role="menu"]').$("button=Black").click();
      await expect(second(left)).toHaveElementProperty("textContent", "Black");
      await expect(second(right)).toHaveElementProperty("textContent", "Black");
    });
  }).timeout(60_000);
});
