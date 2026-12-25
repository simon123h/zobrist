import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "@wdio/globals";
import { root, table } from "./collection-games";
import { visitPage } from "./desktop-session";
import { importPgn } from "./file-picker";
import {
  allCollections,
  closeUses,
  expectSelectedCollection,
  openUses,
  showFiles,
  useOnlyAs,
} from "./library";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { choose } from "./tiles";

const main = (app: WebdriverIO.Browser) => app.$("main:not([hidden])");
const section = (app: WebdriverIO.Browser, name: string) =>
  main(app).$(`section[aria-label="${name}"]`);
const facts = (app: WebdriverIO.Browser, name: string) =>
  main(app).$(`button[aria-label="${name}.zobrist"]`).$("[data-facts]");

describe("the databases in Files", () => {
  let work: string;
  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "zobrist-tiles-"));
  });
  afterEach(() => removeFolder(work));

  it("shows each database as a tile with its use and games, or as a list that stays chosen", async () => {
    const games = join(work, "Games.pgn");
    writeFileSync(games, "1. e4 e5 *\n\n1. d4 d5 *\n");
    const club = join(work, "Club.zobrist");
    const lines = join(work, "Lines.zobrist");
    const earlier = join(work, "Earlier.zobrist");
    await visitPage(work, "Files", async (app) => {
      await importPgn(app, games, club);
      await allCollections(app);
      await importPgn(app, games, lines);
      await allCollections(app);
      await expect(facts(app, "Club")).toHaveText("General · 2 games");
      await useOnlyAs(app, "Lines.zobrist", "White repertoire");
      await expect(facts(app, "Lines")).toHaveText(
        "White repertoire · 2 games",
      );

      await nativeClick(app, main(app).$("aria/Club.zobrist"), "right");
      await expect(
        app.$('[role="menu"][aria-label="Manage database"]'),
      ).toBeDisplayed();
      await app.keys("Escape");

      // A game that is added to a database raises its number.
      await main(app).$("aria/Lines.zobrist").click();
      await nativeClick(app, app.$(`${table} tbody td:nth-child(2)`), "double");
      await app.$("main[data-game]:not([hidden])").waitForDisplayed();
      await choose("Game", "Save as new game", app);
      const dialog = main(app).$("dialog[open]");
      await app.execute(
        `arguments[0].value = arguments[1];
        arguments[0].dispatchEvent(new Event("change", { bubbles: true }));`,
        await dialog
          .$('select[aria-label="Destination database"]')
          .getElement(),
        club,
      );
      await dialog.$("button=Add game").click();
      await expect(dialog).not.toExist();
      await allCollections(app);
      await expect(facts(app, "Club")).toHaveText("General · 3 games");

      await main(app).$("aria/List").click();
      await expect(facts(app, "Club")).toHaveText("3 games");
      await expect(section(app, "White repertoire").$("h2 span")).toHaveText(
        "1",
      );
    });

    renameSync(club, join(work, "Away.zobrist"));
    copyFileSync(
      join(root, "crates/store/tests/fixtures/version-1.zobrist"),
      earlier,
    );
    const before = readFileSync(earlier);
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    writeFileSync(
      join(profile, "databases.json"),
      JSON.stringify([club, earlier, lines]),
    );
    await visitPage(work, "Files", async (app) => {
      await expect(main(app).$("aria/List")).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      await main(app).$("aria/Tiles").click();
      await expect(facts(app, "Lines")).toHaveText(
        "White repertoire · 2 games",
      );
      // A file that is away or in an earlier format has no number and stays as it is.
      await expect(facts(app, "Club")).toHaveText("General");
      await expect(facts(app, "Earlier")).toHaveText("General");
      expect(readFileSync(earlier)).toEqual(before);
      // One column leaves the heading and its switch in their place.
      await app.setWindowSize(620, 800);
      const picture = await app.saveScreenshot(
        join(root, "target/e2e/files-databases-narrow.png"),
      );
      expect(picture.readUInt32BE(16)).toBe(620);
      const heading = section(app, "Databases").$("h2=Databases");
      const above = await heading.getLocation("y");
      const tile = await main(app).$("aria/Lines.zobrist").getLocation("y");
      expect(await heading.getSize("height")).toBeGreaterThan(0);
      expect(above).toBeLessThan(tile);
      await main(app).$("aria/Lines.zobrist").click();
      await expectSelectedCollection(app, lines);
    });
  });

  it("uses one database for several things, which every page and the next start know", async () => {
    const games = join(work, "Games.pgn");
    writeFileSync(games, "1. e4 e5 2. Nf3 *\n");
    const club = join(work, "Club.zobrist");
    const both = "Repertoire for both colours";
    const colors = ["White repertoire", "Black repertoire", both];
    const expectTicked = (app: WebdriverIO.Browser, ...names: string[]) =>
      app.waitUntil(
        async () => {
          const ticked = await app
            .$('[role="menu"][aria-label="Use as"]')
            .$$('[aria-checked="true"]')
            .map((entry) => entry.getAttribute("aria-label"));
          return ticked.join() === names.join();
        },
        { timeoutMsg: `Expected the uses ${names.join()}` },
      );
    await visitPage(work, "Files", async (app) => {
      await importPgn(app, games, club);
      await allCollections(app);
      const choices = await openUses(app, "Club.zobrist");
      await expectTicked(app, "General");
      await choices.$("aria/White repertoire").click();
      await expectTicked(app, "White repertoire");
      // The second click comes before the first is saved.
      await app.execute(`
        for (const name of ["Reference", "My games"])
          document.querySelector('[role="menu"] [aria-label="' + name + '"]').click();
      `);
      await expectTicked(app, "My games", "White repertoire", "Reference");
      await choices.$("aria/Reference").click();
      await expectTicked(app, "My games", "White repertoire");
      await closeUses(app);
      await expect(facts(app, "Club")).toHaveText(
        "My games · White repertoire · 1 game",
      );
      await expect(
        main(app).$$('button[aria-label="Club.zobrist"]'),
      ).toBeElementsArrayOfSize(1);

      await main(app).$("aria/List").click();
      for (const name of ["My games", "White repertoire"])
        await expect(section(app, name).$("aria/Club.zobrist")).toBeDisplayed();
      await main(app).$("aria/Tiles").click();

      const further = await openUses(app, "Club.zobrist");
      await further.$("aria/Black repertoire").click();
      await expectTicked(app, "My games", ...colors);
      await closeUses(app);
    });
    await visitPage(work, "Files", async (app) => {
      await expect(facts(app, "Club")).toHaveText(
        `My games · ${both} · 1 game`,
      );
      await app.$("nav").$("aria/My games").click();
      await expect(
        main(app).$('ul[aria-label="My games databases"]').$("button=Club"),
      ).toBeDisplayed();
      await app.$("nav").$("aria/Opening repertoire").click();
      const train = 'button[aria-label="Train Club.zobrist"]';
      await expect(main(app).$$(train)).toBeElementsArrayOfSize(1);
      await expect(main(app).$(train)).toBeEnabled();
      await main(app).$(train).click();
      await expect(section(app, "Training")).toHaveText(
        expect.stringContaining("3 of 3 positions left"),
      );

      await allCollections(app);
      const choices = await openUses(app, "Club.zobrist");
      await expectTicked(app, "My games", ...colors);
      await choices.$(`aria/${both}`).click();
      await expectTicked(app, "My games");
      await choices.$("aria/Reference").click();
      await expectTicked(app, "My games", "Reference");
      await choices.$("aria/General").click();
      await expectTicked(app, "General");
      await closeUses(app);
      await expect(facts(app, "Club")).toHaveText("General · 1 game");
    });
  });

  it("brings a removed database back with its use, or says that its file is away", async () => {
    const games = join(work, "Games.pgn");
    writeFileSync(games, "1. e4 e5 *\n");
    const lines = join(work, "Lines.zobrist");
    await visitPage(work, "Files", async (app) => {
      const manage = async (entry: string) => {
        await main(app).$("aria/Manage Lines.zobrist").click();
        await app.$('[role="menu"]').$(`aria/${entry}`).click();
      };
      const undo = () => main(app).$("button=Undo");
      await importPgn(app, games, lines);
      await allCollections(app);
      await useOnlyAs(app, "Lines.zobrist", "White repertoire");
      await expect(facts(app, "Lines")).toHaveText("White repertoire · 1 game");

      await manage("Remove from Files");
      await expect(main(app).$("aria/Lines.zobrist")).not.toExist();
      await expect(
        main(app).$("span=Removed Lines from Files. The file stays in place."),
      ).toBeDisplayed();
      await app.$("nav").$("aria/Tactics").click();
      await showFiles(app);
      await expect(undo()).toBeEnabled();
      await undo().click();
      await expect(facts(app, "Lines")).toHaveText("White repertoire · 1 game");
      await expect(undo()).not.toExist();

      await manage("Remove from Files");
      await expect(undo()).toBeDisplayed();
      renameSync(lines, join(work, "Away.zobrist"));
      await undo().click();
      await expect(main(app).$('p[role="status"]')).toHaveText(
        "File unavailable",
      );
      await expect(main(app).$("aria/Lines.zobrist")).not.toExist();
    });
  });
});
