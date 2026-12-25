import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "@wdio/globals";
import { play, showBoardTile } from "./board";
import { visitPage } from "./desktop-session";
import { expectText } from "./expect-text";
import { importPgn } from "./file-picker";
import { exportOrigin, exportPaths, replyWith } from "./game-export";
import { expectFilePickerReady, expectSelectedCollection } from "./library";
import { nativeKey } from "./native-key";
import { nativeClick } from "./native-pointer";
import { removeFolder } from "./remove-folder";
import { choose, menu, title } from "./tiles";

const opening = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const afterE4 = "rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1";

type Lookup = {
  service: "Explorer" | "Cloud";
  fen: string;
  response: ServerResponse;
};

/** Answers a held lookup with one move that is legal in its position. */
function answer({ service, fen, response }: Lookup) {
  const move = fen === opening ? "e2e4" : "e7e5";
  response.end(
    JSON.stringify(
      service === "Cloud"
        ? { fen, depth: 25, knodes: 800, pvs: [{ cp: 12, moves: move }] }
        : {
            white: 10,
            draws: 5,
            black: 5,
            moves: [{ uci: move, white: 8, draws: 2, black: 2 }],
            topGames: [],
          },
    ),
  );
}

describe("Lichess in a database tile", () => {
  let work: string;
  beforeEach(async () => {
    work = mkdtempSync(join(tmpdir(), "zobrist-examples-"));
    const profile = join(work, "data", "io.github.echo8134.zobrist.nightly");
    mkdirSync(profile, { recursive: true });
    writeFileSync(
      join(profile, "accounts.json"),
      JSON.stringify({
        lichess: {
          id: "rookexample",
          username: "RookExample",
          token: "fixture-only-grant",
        },
      }),
    );
    await replyWith(404);
  });
  afterEach(() => removeFolder(work));

  for (const source of ["Masters", "Online"]) {
    it(`opens a game from the ${source} sample at e4 and keeps the original board`, async () => {
      const master = source === "Masters";
      await visitPage(
        work,
        "Files",
        async (app) => {
          await app.setWindowSize(1280, 800);
          await app.$("header").$("aria/New board").click();
          await app
            .$('main:not([hidden]) button[aria-label="Cloud options"]')
            .click();
          await app
            .$('[role="menu"][aria-label="Cloud options"]')
            .$(`button=Lichess ${source}`)
            .click();
          const pane = app.$(
            `main:not([hidden]) section[aria-label="Lichess ${source}"]`,
          );
          if (master) {
            const label = '[aria-label="Filter Lichess Masters by year"]';
            await pane.$(`button${label}`).click();
            const filters = pane.$(`fieldset${label}`);
            await filters.$('input[name="since"]').setValue("2019");
            await filters.$('input[name="until"]').setValue("2020");
            await filters.$("button=Apply").click();
          } else {
            await pane.$('button[aria-label="Online filters"]').click();
            const filters = pane.$('fieldset[aria-label="Online filters"]');
            await filters.$('button[aria-label="Clear time controls"]').click();
            await expect(filters.$("button=Apply")).toBeDisabled();
            await filters.$("button=Rapid").click();
            await filters
              .$('button[aria-label="Clear average rating"]')
              .click();
            await filters.$("button=2200–2499").click();
            await filters.$("button=Apply").click();
          }
          await pane.$('button[aria-label="Play e4"]').click();
          await pane.$('button[aria-label="Show examples after e5"]').click();
          await expect(
            pane.$('button[aria-label="Games"][aria-pressed="true"]'),
          ).toBeDisplayed();
          const table = pane.$('table[aria-label="Lichess sample games"]');
          await expect(table.$$("tbody tr")).toBeElementsArrayOfSize(
            master ? 1 : 2,
          );
          await expect(table).toHaveText(master ? /Spring Open/ : /rapid/);
          expect(
            (await exportPaths()).filter(
              (path) => path.includes("/pgn/") || path.includes("/export/"),
            ),
          ).toEqual([]);
          if (master)
            expect((await exportPaths()).at(-1)).toMatch(
              /\/masters\?.*&since=2019&until=2020$/,
            );
          else
            expect((await exportPaths()).at(-1)).toMatch(
              /speeds=rapid&ratings=2200/,
            );
          const first = table.$('tbody button[aria-label^="Select Ada"]');
          if (master) {
            await first.waitForDisplayed();
            await nativeClick(app, first, "double");
          } else {
            await first.click();
            await app.keys("ArrowDown");
            await expectText(() => table.$('tr[aria-selected="true"]'), /Eve/);
            await app.keys("Enter");
          }
          await expect(
            app.$$("header [data-board-tab]"),
          ).toBeElementsArrayOfSize(2);
          await expectText(
            () => app.$('header [data-board-tab][aria-selected="true"]'),
            master ? "Ada - Ben" : "Eve - Ben",
          );
          await expectText(
            () => app.$('main:not([hidden]) button[aria-current="true"]'),
            "e4",
          );
          expect((await exportPaths()).at(-1)).toBe(
            master ? "/masters/pgn/Master01" : "/game/export/OnLine02",
          );
          if (!master) {
            await app
              .$('main:not([hidden]) button[aria-label="Previous game"]')
              .click();
            await expectText(
              () => app.$('header [data-board-tab][aria-selected="true"]'),
              "Ada - Ben",
            );
            await expectText(
              () => app.$('main:not([hidden]) button[aria-current="true"]'),
              "e4",
            );
            expect((await exportPaths()).at(-1)).toBe("/game/export/OnLine01");
          }
        },
        { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
      );
    }).timeout(60000);
  }

  it("keeps one pane for each Lichess source without Cloud access", async () => {
    await visitPage(
      work,
      "Files",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        const board = app.$("main[data-game]:not([hidden]) cg-board");
        await expect(board).toBeDisplayed();
        await app.execute(
          'arguments[0].dataset.kept = "yes"',
          await board.getElement(),
        );
        const arrow = title("Cloud options", app);
        const entry = (name: string) => menu(app).$(`button=${name}`);
        const pane = (source: string) =>
          `main:not([hidden]) section[aria-label="Lichess ${source}"]`;

        await arrow.click();
        await expect(
          entry("Zobrist Cloud is not set up on this device."),
        ).toBeDisabled();
        nativeKey("escape");
        await expect(menu(app)).not.toExist();
        await expect(arrow).toBeFocused();
        // A lookup leaves after 350 ms, so one sent too early would have arrived by then.
        await app.pause(550);
        expect(await exportPaths()).toEqual([]);

        for (const source of ["Masters", "Online", "Masters"]) {
          await nativeClick(app, arrow);
          await nativeClick(app, entry(`Lichess ${source}`));
          await expect(
            app.$(pane(source)).$('button[aria-label="Play e4"]'),
          ).toBeDisplayed();
        }
        await app.pause(550);
        for (const source of ["Masters", "Online"])
          await expect(app.$$(pane(source))).toBeElementsArrayOfSize(1);
        const paths = await exportPaths();
        expect(paths.map((path) => path.split("?")[0])).toEqual([
          "/masters",
          "/lichess",
        ]);
        await expect(board).toHaveAttribute("data-kept", "yes");
      },
      { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
    );
  }).timeout(60000);

  it("opens a sample game from below the moves without another lookup", async () => {
    await visitPage(
      work,
      "Files",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await choose("Cloud options", "Lichess Masters", app);
        const pane = app.$(
          'main:not([hidden]) section[aria-label="Lichess Masters"]',
        );
        await pane.$('button[aria-label="Play e4"]').click();
        await expect(pane.$('button[aria-label="Play e5"]')).toBeDisplayed();
        await expect(pane.$("span=Sample · 1 game")).toBeDisplayed();
        const samples = pane.$('table[aria-label="Lichess sample games"]');
        await expect(samples).toHaveText(/1-0[\s\S]*2020[\s\S]*Spring Open/);
        const looked = await exportPaths();
        expect(looked).toHaveLength(2);
        await nativeClick(
          app,
          samples.$('button[aria-label^="Select Ada"]'),
          "double",
        );
        await expect(app.$$("header [data-board-tab]")).toBeElementsArrayOfSize(
          2,
        );
        await expectText(
          () => app.$('header [data-board-tab][aria-selected="true"]'),
          "Ada - Ben",
        );
        await expectText(
          () => app.$('main:not([hidden]) button[aria-current="true"]'),
          "e4",
        );
        expect(await exportPaths()).toEqual([
          ...looked,
          "/masters/pgn/Master01",
        ]);
      },
      { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
    );
  }).timeout(60000);

  it("applies online groups and months together and resets to all games", async () => {
    await visitPage(
      work,
      "Files",
      async (app) => {
        await app.setWindowSize(1280, 800);
        await app.$("header").$("aria/New board").click();
        await app
          .$('main:not([hidden]) button[aria-label="Cloud options"]')
          .click();
        await app
          .$('[role="menu"][aria-label="Cloud options"]')
          .$("button=Lichess Online")
          .click();
        const pane = app.$(
          'main:not([hidden]) section[aria-label="Lichess Online"]',
        );
        const trigger = pane.$('button[aria-label="Online filters"]');
        const filters = pane.$('fieldset[aria-label="Online filters"]');
        await expect(pane.$('button[aria-label="Play e4"]')).toBeDisplayed();
        await trigger.click();
        await filters.$('button[aria-label="Clear time controls"]').click();
        await filters.$("button=Rapid").click();
        await filters.$("button=Blitz").click();
        await filters.$('button[aria-label="Clear average rating"]').click();
        await filters.$("button=2000–2199").click();
        await filters.$("button=2500+").click();
        await app.execute(
          `const form = arguments[0];
          form.querySelector('input[name="since"]').value = '2020-02';
          form.querySelector('input[name="until"]').value = '2020-05';`,
          await filters.getElement(),
        );
        expect(await exportPaths()).toHaveLength(1);
        await filters.$("button=Apply").click();
        await expect(pane.$('[role="status"]')).toHaveText(
          "No games match this position.",
        );
        const paths = await exportPaths();
        expect(paths).toHaveLength(2);
        expect(paths[1]).toMatch(
          /&since=2020-02&until=2020-05&speeds=blitz%2Crapid&ratings=2000%2C2500$/,
        );
        await pane
          .$('button[aria-label="Compare databases in this tile"]')
          .click();
        await app.keys("Escape");
        const comparison = app.$(
          'main:not([hidden]) section[aria-label="Database comparison"]',
        );
        await expect(comparison.$('th [role="status"]')).toHaveText("No games");
        expect((await exportPaths()).at(-1)).toBe(paths[1]);
        await comparison.$("button=Lichess Online").click();
        await expect(pane.$('[role="status"]')).toHaveText(
          "No games match this position.",
        );
        const returned = await exportPaths();
        expect(returned).toEqual([paths[0], paths[1], paths[1], paths[1]]);
        await trigger.click();
        await expect(filters.$("button=Rapid")).toHaveAttribute(
          "aria-pressed",
          "true",
        );
        await expect(filters.$("button=Bullet")).toHaveAttribute(
          "aria-pressed",
          "false",
        );
        await filters.$("button=Bullet").click();
        await app.keys("Escape");
        await trigger.click();
        await expect(filters.$("button=Bullet")).toHaveAttribute(
          "aria-pressed",
          "false",
        );
        await filters.$("button=Reset").click();
        await expect(pane.$('button[aria-label="Play e4"]')).toBeDisplayed();
        expect(await exportPaths()).toEqual([...returned, paths[0]]);
      },
      { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
    );
  }).timeout(60000);

  it("compares the position with a local collection only after choosing Lichess", async () => {
    await visitPage(
      work,
      "Files",
      async (app) => {
        const browse = join(work, "Browse.zobrist");
        await expectFilePickerReady(app);
        await importPgn(
          app,
          fileURLToPath(
            new URL("../../../cli/tests/fixtures/browse.pgn", import.meta.url),
          ),
          browse,
        );
        await expectSelectedCollection(app, browse);
        await app.$("header").$("aria/New board").click();
        await app.$('main:not([hidden]) button[aria-label="Compare"]').click();
        const pane = app.$('section[aria-label="Database comparison"]');
        await expect(
          pane.$('button[aria-label="Browse, e4, 1 game"]'),
        ).toHaveText("25%");
        expect(await exportPaths()).toEqual([]);
        await pane.$('button[aria-label="Choose comparison sources"]').click();
        await pane
          .$('label[title="Send this position to Lichess"] input')
          .click();
        await app.keys("Escape");
        await expect(
          pane.$('button[aria-label="Lichess Masters, e4, 12 games"]'),
        ).toHaveText("60%");
        const year = '[aria-label="Filter Lichess Masters by year"]';
        await pane.$(`button${year}`).click();
        const filter = pane.$(`fieldset${year}`);
        await filter.$('input[name="since"]').setValue("2020");
        await filter.$("button=Apply").click();
        await expect(pane.$(`button${year}`)).toHaveText("≥ 2020");
        await expect(
          pane.$('button[aria-label="Lichess Masters, e4, 12 games"]'),
        ).toHaveText("60%");
        expect((await exportPaths()).at(-1)).toMatch(/&since=2020$/);
        await expect(
          pane.$('button[aria-label="Filter Browse by year"]'),
        ).toHaveText("All years");
        await expect(
          pane.$('button[aria-label="Browse, e4, 1 game"]'),
        ).toHaveText("25%");
        await pane.$("button=Browse").click();
        await expect(
          app.$('select[aria-label="Reference database"]'),
        ).toHaveValue(browse);
        await expect(
          app.$('main:not([hidden]) button[aria-label="Play e4"]'),
        ).toBeDisplayed();
      },
      { ZOBRIST_TEST_EXPORT_PORT: exportOrigin().port },
    );
  }).timeout(60000);

  for (const held of ["Explorer", "Cloud"] as const) {
    it(`shows both Lichess answers for the current position after a slow ${held} reply`, async () => {
      const lookups: Lookup[] = [];
      const server = createServer((request, response) => {
        const url = new URL(request.url ?? "/", "http://127.0.0.1");
        const fen = url.searchParams.get("fen") ?? "";
        if (url.pathname === "/masters")
          lookups.push({ service: "Explorer", fen, response });
        else if (url.pathname === "/api/cloud-eval")
          lookups.push({ service: "Cloud", fen, response });
        else response.writeHead(400).end();
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      try {
        const address = server.address();
        if (!address || typeof address === "string")
          throw Error("Missing test port");
        await visitPage(
          work,
          "Files",
          async (app) => {
            async function received(count: number) {
              await app.waitUntil(() => lookups.length >= count, {
                timeoutMsg: `Expected ${count} lookups to reach Lichess`,
              });
              const lookup = lookups[count - 1];
              if (!lookup) throw Error("Missing lookup");
              return lookup;
            }
            const explorer = app.$(
              'main:not([hidden]) section[aria-label="Lichess Masters"]',
            );
            const cloud = app.$(
              'main:not([hidden]) section[aria-label="Lichess Engine"]',
            );

            await app.setWindowSize(1280, 800);
            await app.$("header").$("aria/New board").click();
            await showBoardTile("Engine", app);
            await choose("Cloud options", "Lichess Masters", app);
            let slow = await received(1);
            if (held === "Cloud") {
              answer(slow);
              await expect(
                explorer.$('button[aria-label="Play e4"]'),
              ).toBeDisplayed();
              await choose("Engine options", "Lichess Engine", app);
              slow = await received(2);
            }
            expect([slow.service, slow.fen]).toEqual([held, opening]);
            const before = lookups.length;

            // Opening a tile moves the board underneath coordinate-based clicks.
            await app.waitUntil(() =>
              app.execute<boolean, []>(
                'return !document.getAnimations().some(a => ["left", "top", "width", "height"].includes(a.transitionProperty));',
              ),
            );
            await play(app, "e2", "e4", "e4");
            if (held === "Explorer")
              await choose("Engine options", "Lichess Engine", app);
            // Both lookups become due while the slow reply keeps the site busy.
            await app.pause(550);
            expect(lookups).toHaveLength(before);
            await expect(explorer.$('[role="alert"]')).not.toExist();
            await expect(cloud.$('[role="alert"]')).not.toExist();

            answer(slow);
            const current: string[] = [];
            for (const count of [before + 1, before + 2]) {
              const lookup = await received(count);
              current.push(`${lookup.service} ${lookup.fen}`);
              answer(lookup);
            }
            expect(current.sort()).toEqual([
              `Cloud ${afterE4}`,
              `Explorer ${afterE4}`,
            ]);
            await expect(
              explorer.$('button[aria-label="Play e5"]'),
            ).toBeDisplayed();
            await expect(cloud.$("header small")).toHaveText(
              "Stored · depth 25",
            );
            await expect(cloud.$("li span")).toHaveText("1... e5");
            expect(lookups).toHaveLength(before + 2);
          },
          { ZOBRIST_TEST_EXPORT_PORT: String(address.port) },
        );
      } finally {
        server.close();
        server.closeAllConnections();
      }
    }).timeout(60000);
  }
});
